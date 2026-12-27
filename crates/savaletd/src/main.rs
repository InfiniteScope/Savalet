//! Savalet 常驻数据面守护进程（`savaletd`）。
//!
//! 装配 `savalet-security` / `savalet-catalog` / `savalet-index` / `savalet-watcher`，
//! 并通过本地回环 HTTP 暴露 `interface-contracts.md` 第 10 节定义的 IPC v1 方法。

mod client;
mod config;
mod core;
mod daemon;
mod extension;
mod index_activity;
mod extract;
mod personal;
mod server;

use crate::config::RuntimeConfig;
use crate::daemon::Daemon;
use savalet_index::{
    DocumentParser, EmbeddingProvider, HashingEmbedding, LoopbackHttpDocumentParser,
    LoopbackHttpEmbedding,
};
use savalet_protocol::{IndexConfigureParams, ScanMode};
use std::error::Error;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

fn main() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--extract-stdin")) {
        extract::run();
        return;
    }
    if let Err(err) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .max_blocking_threads(8)
        .enable_all()
        .build()
        .map_err(Box::<dyn Error>::from)
        .and_then(|runtime| runtime.block_on(run()))
    {
        eprintln!("savaletd: {err}");
        std::process::exit(1);
    }
}

async fn bind_ipc_listener(addr: std::net::SocketAddr) -> std::io::Result<tokio::net::TcpListener> {
    // A successful bind(0) can still be unusable by the Node Fetch client.
    const BLOCKED: &[u16] = &include!("../../../config/fetch-blocked-ports.json");
    for _ in 0..8 {
        let listener = tokio::net::TcpListener::bind(addr).await?;
        if addr.port() != 0 || !BLOCKED.contains(&listener.local_addr()?.port()) {
            return Ok(listener);
        }
    }
    Err(std::io::Error::other(
        "系统连续分配了 Fetch 不可用的 IPC 端口",
    ))
}

async fn run() -> Result<(), Box<dyn Error>> {
    let args = parse_args(std::env::args().skip(1))?;

    if args.help {
        print_help();
        return Ok(());
    }
    if args.version {
        println!("savaletd {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }

    if let Some(client::Action::Init(path)) = &args.action {
        return client::init(std::path::Path::new(path));
    }
    let config_path = args
        .config
        .clone()
        .or_else(config::default_config_path)
        .ok_or("找不到配置文件；请用 --config 指定，或创建 config/savalet.local.yaml")?;

    let mut runtime = config::load(&config_path, args.port)?;
    if let Some(cmd) = args.action {
        return client::run(runtime.bind_addr, cmd);
    }
    if args.workbench && !args.core {
        return Err("--workbench 仅与 --core 同用".into());
    }
    if args.core {
        core::configure(&mut runtime)?;
    }
    if args.index_stdin {
        read_initial_index(&mut runtime.initial_index, std::io::stdin().lock())?;
    }
    if let Some(raw) = std::env::var_os("SAVALET_EMBED_RUNTIME") {
        runtime.managed_embedding = Some(serde_json::from_str(
            raw.to_str().ok_or("向量运行配置必须是 UTF-8")?,
        )?);
        // Managed instances use only the launcher's actual listener, never a
        // YAML default port which might belong to another local service.
        runtime.embedding_bridge_endpoint =
            std::env::var("SAVALET_EMBED_BRIDGE_ENDPOINT").unwrap_or_default();
    }
    if args.no_watch {
        runtime.watcher_enabled = false;
    }

    let policy = config::load_policy(args.policy.as_deref())?;
    let embedder = build_embedder(&runtime)?;
    let parser = build_document_parser(&runtime)?;
    let mut ipc_token = match std::env::var("SAVALET_IPC_TOKEN") {
        Ok(token) => Some(token),
        Err(std::env::VarError::NotPresent) => None,
        Err(std::env::VarError::NotUnicode(_)) => return Err("SAVALET_IPC_TOKEN 必须是 UTF-8".into()),
    };

    // 先绑定端口拿到实际地址（支持 port=0 的测试场景），再初始化数据库与索引。
    let listener = match bind_ipc_listener(runtime.bind_addr).await {
        #[cfg(windows)]
        Err(err)
            if err.raw_os_error() == Some(10013)
                && runtime.bind_addr.port() == 8788
                && std::env::var("SAVALET_LOCAL_IPC_PORT_FALLBACK").as_deref() == Ok("1") =>
        {
            let mut addr = runtime.bind_addr;
            addr.set_port(0);
            eprintln!("savaletd: Windows 拒绝绑定 {}，改用系统分配的回环端口", runtime.bind_addr);
            bind_ipc_listener(addr).await?
        }
        result => result?,
    };
    let bound = listener.local_addr()?;
    let core = if args.core {
        Some(Arc::new(core::Core::new(
            &runtime,
            &mut ipc_token,
            bound,
            &config_path,
            args.workbench,
        )?))
    } else {
        None
    };

    let vectors_enabled = embedder.is_some() || runtime.managed_embedding.is_some();
    let daemon = Arc::new(Daemon::new_with_parser(
        &runtime,
        Arc::clone(&policy),
        embedder,
        parser,
    )?);

    // 启动脚本与集成测试依赖这一行拿到真实端口。
    println!("savaletd listening on http://{bound}/ipc/v1");
    std::io::stdout().flush()?;
    start_startup_reconcile(Arc::clone(&daemon));

    let watcher = runtime
        .watcher_enabled
        .then(|| start_watcher(&daemon, policy, &runtime))
        .flatten();
    start_reconciler(Arc::clone(&daemon), &runtime);
    if vectors_enabled {
        let weak = Arc::downgrade(&daemon);
        tokio::spawn(async move {
            let idle = Duration::from_secs(15);
            loop {
                tokio::time::sleep(idle).await;
                let Some(daemon) = weak.upgrade() else { break };
                daemon.release_idle_vector_pages(idle);
            }
        });
    }

    let result = server::serve(daemon, listener, ipc_token, core, args.interactive).await;
    if let Some(watcher) = watcher {
        watcher.stop();
    }
    result?;
    Ok(())
}

fn read_initial_index(
    target: &mut IndexConfigureParams,
    reader: impl Read,
) -> Result<(), Box<dyn Error>> {
    const LIMIT: u64 = 4 * 1024 * 1024;
    let mut bytes = Vec::new();
    reader.take(LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() > LIMIT as usize {
        return Err("初始索引设置过大".into());
    }
    let patch: IndexConfigureParams = serde_json::from_slice(&bytes)?;
    // Only allow chunking and opt-outs. Never re-enable a directory disabled in YAML.
    if patch.embedding.is_some()
        || patch
            .workspace_overrides
            .iter()
            .any(|row| row.embed_enabled == Some(true) || row.workspace_id.trim().is_empty())
    {
        return Err("初始索引设置仅支持分块规则和关闭目录向量".into());
    }
    if patch.chunking.is_some() {
        target.chunking = patch.chunking;
    }
    target.workspace_overrides.extend(patch.workspace_overrides);
    Ok(())
}

fn start_startup_reconcile(daemon: Arc<Daemon>) {
    if daemon.deferred_startup_workspaces().is_empty() {
        return;
    }
    if let Err(err) = std::thread::Builder::new()
        .name("savalet-startup-reconcile".to_string())
        .spawn(move || daemon.scan_on_start(daemon.deferred_startup_workspaces()))
    {
        eprintln!("savaletd: 无法启动增量对账线程：{err}");
    }
}

fn start_watcher(
    daemon: &Arc<Daemon>,
    policy: Arc<savalet_security::SecurityPolicy>,
    runtime: &RuntimeConfig,
) -> Option<Arc<savalet_watcher::WatcherHandle>> {
    match savalet_watcher::start_watcher(
        daemon.workspace_roots(),
        policy,
        runtime.debounce_ms,
    ) {
        Ok(handle) => {
            for warning in handle.watch_errors() {
                eprintln!("savaletd: 文件监听警告：{warning}");
            }

            let handle = Arc::new(handle);
            let consumer = Arc::clone(&handle);
            let weak_daemon = Arc::downgrade(daemon);
            let result = std::thread::Builder::new()
                .name("savalet-watcher-consumer".to_string())
                .spawn(move || {
                    while let Some(event) = consumer.recv() {
                        let Some(daemon) = weak_daemon.upgrade() else {
                            break;
                        };
                        // 监听只负责标脏；真正扫描与索引在这里串行执行。
                        if let Err(err) = daemon.scan_workspace(
                            &event.workspace_id,
                            ScanMode::Incremental,
                        ) {
                            eprintln!(
                                "savaletd: 监听事件触发扫描失败 {}: {err}",
                                event.workspace_id
                            );
                        }
                    }
                });

            if let Err(err) = result {
                eprintln!("savaletd: 无法启动监听消费线程：{err}");
                return None;
            }
            daemon.attach_watcher(Arc::clone(&handle));
            Some(handle)
        }
        Err(err) => {
            eprintln!("savaletd: 文件监听未启动，将依赖手动/定期对账：{err}");
            None
        }
    }
}

fn start_reconciler(daemon: Arc<Daemon>, runtime: &RuntimeConfig) {
    if runtime.reconcile_interval_secs == 0 {
        return;
    }

    let interval = Duration::from_secs(runtime.reconcile_interval_secs);

    let result = std::thread::Builder::new()
        .name("savalet-reconciler".to_string())
        .spawn(move || loop {
            std::thread::sleep(interval);
            let workspace_ids = daemon.workspace_ids();
            for workspace_id in &workspace_ids {
                // 定期增量对账兜住监听漏事件；跳过已标 skipped/indexed 的未变更文件，避免重复派发全量重扫。
                if let Err(err) = daemon.scan_workspace(workspace_id, ScanMode::Incremental) {
                    eprintln!("savaletd: 定期对账失败 {workspace_id}: {err}");
                }
            }
        });

    if let Err(err) = result {
        eprintln!("savaletd: 无法启动定期对账线程：{err}");
    }
}

fn build_embedder(
    runtime: &RuntimeConfig,
) -> Result<Option<Arc<dyn EmbeddingProvider>>, Box<dyn Error>> {
    if let Some(profile) = &runtime.managed_embedding {
        return Ok(daemon::managed_provider(
            profile,
            &runtime.embedding_bridge_endpoint,
        )?);
    }
    match runtime.embedding_provider.to_lowercase().as_str() {
        "" | "disabled" => Ok(None),
        "hashing" => Ok(Some(Arc::new(HashingEmbedding::new(
            runtime.embedding_dimensions,
        )?))),
        "remote_openai_compat" | "loopback_http" | "bridge" => {
            let endpoint = std::env::var("SAVALET_EMBED_BRIDGE_ENDPOINT")
                .ok()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| runtime.embedding_bridge_endpoint.clone());
            Ok(Some(Arc::new(LoopbackHttpEmbedding::new(
                &endpoint,
                runtime.embedding_dimensions,
            )?)))
        }
        other => {
            eprintln!(
                "savaletd: embedding provider `{other}` 未在 Rust 数据面实现，降级为纯词法检索；\
                 如需本地验证混合检索可配置 provider: hashing，或通过 loopback bridge 接入 remote_openai_compat"
            );
            Ok(None)
        }
    }
}

fn build_document_parser(
    runtime: &RuntimeConfig,
) -> Result<Option<Arc<dyn DocumentParser>>, Box<dyn Error>> {
    let provider = runtime.document_parser_provider.trim().to_lowercase();
    if provider == "disabled" || provider == "off" || provider == "none" {
        return Ok(None);
    }

    let endpoint = std::env::var("SAVALET_PARSE_BRIDGE_ENDPOINT")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| runtime.document_parser_bridge_endpoint.clone());
    let fingerprint = std::env::var("SAVALET_DOCUMENT_PARSER_FINGERPRINT")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| {
            let effective = if provider.is_empty() {
                "builtin"
            } else {
                provider.as_str()
            };
            format!("{effective}:v1")
        });

    let parser = LoopbackHttpDocumentParser::new(&endpoint)?
        .with_fingerprint(fingerprint)
        .with_timeout(Duration::from_millis(runtime.document_parser_timeout_ms));
    Ok(Some(Arc::new(parser)))
}

#[derive(Debug, Default)]
struct Args {
    action: Option<client::Action>,
    interactive: bool,
    core: bool,
    workbench: bool,
    config: Option<PathBuf>,
    policy: Option<PathBuf>,
    port: Option<u16>,
    no_watch: bool,
    index_stdin: bool,
    help: bool,
    version: bool,
}

fn parse_args<I>(args: I) -> Result<Args, String>
where
    I: IntoIterator<Item = String>,
{
    let mut parsed = Args::default();
    let mut iter = args.into_iter();

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--init-core" | "--brief" | "--prefs" | "--status" | "--wake" | "--tui" => {
                use client::Action;
                if parsed.action.is_some() {
                    return Err("请一次只指定一个命令".into());
                }
                let mut value = || {
                    iter.next()
                        .filter(|s| !s.trim().is_empty())
                        .ok_or_else(|| format!("{arg} 缺少参数"))
                };
                parsed.action = Some(match arg.as_str() {
                    "--init-core" => Action::Init(value()?),
                    "--brief" => Action::Brief(value()?),
                    "--prefs" => Action::Preferences(value()?),
                    "--status" => Action::Status,
                    "--wake" => Action::Wake,
                    _ => Action::Tui,
                });
            }
            "--core" => parsed.core = true,
            "--workbench" => parsed.workbench = true,
            "--config" => {
                parsed.config = Some(PathBuf::from(
                    iter.next().ok_or("--config 缺少路径参数")?,
                ));
            }
            "--policy" => {
                parsed.policy = Some(PathBuf::from(
                    iter.next().ok_or("--policy 缺少路径参数")?,
                ));
            }
            "--port" => {
                let value = iter.next().ok_or("--port 缺少端口参数")?;
                parsed.port = Some(
                    value
                        .parse()
                        .map_err(|_| format!("--port 端口无效: {value}"))?,
                );
            }
            "--no-watch" => parsed.no_watch = true,
            "--index-stdin" => parsed.index_stdin = true,
            "--help" | "-h" => parsed.help = true,
            "--version" | "-V" => parsed.version = true,
            other => return Err(format!("未知参数: {other}（使用 --help 查看用法）")),
        }
    }

    if parsed.core && matches!(parsed.action, Some(client::Action::Tui)) {
        parsed.interactive = true;
        parsed.action = None;
    }
    if parsed.action.is_some()
        && (parsed.core
            || parsed.workbench
            || parsed.index_stdin
            || parsed.no_watch
            || parsed.policy.is_some())
    {
        return Err("客户端命令和服务端选项不能混用".into());
    }
    if parsed.core && parsed.index_stdin {
        return Err("--core 从本地存储加载索引配置，不接受 --index-stdin".into());
    }
    Ok(parsed)
}

fn print_help() {
    println!(
        "savaletd {} — Savalet 本地数据面守护进程\n\
         \n\
         用法: savaletd [选项]\n\
           --core            只读 MCP 与 Context API（需要 SAVALET_CORE_TOKEN）\n\
           --workbench       允许本机管理端按需唤起工作台（仅 --core）\n\
           --init-core <目录>  创建独立配置及只读笔记目录（目录须不存在）\n\
           --brief <问题>    查询资料和来源\n\
           --prefs <问题>    查询已授权的相关偏好\n\
           --tui             连接交互式终端，与 --core 同用可在当前终端托管核心\n\
           --status          查询工作台状态\n\
           --wake            唤起工作台并输出访问地址\n\
         \n\
         选项:\n\
           --config <路径>   主配置文件（默认 config/savalet.local.yaml，其次示例配置）\n\
           --policy <路径>   安全策略文件（默认 config/policy.default.yaml）\n\
           --port <端口>     覆盖 ipc.endpoint 中的端口，0 表示随机可用端口\n\
           --no-watch        关闭 OS 文件监听，仅保留手动/定期对账\n\
           --index-stdin     在扫描前从标准输入读取分块规则及目录向量停用设置\n\
           -h, --help        显示帮助\n\
           -V, --version     显示版本",
        env!("CARGO_PKG_VERSION")
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_policy_only_accepts_chunking_and_exclusions() {
        assert!(
            parse_args(["--index-stdin".to_owned()])
                .unwrap()
                .index_stdin
        );
        let mut settings = IndexConfigureParams::default();
        let input = br#"{"chunking":{"chunk_size_chars":600},"workspace_overrides":[{"workspace_id":"a","embed_enabled":false}]}"#;
        read_initial_index(&mut settings, input.as_slice()).unwrap();
        assert_eq!(settings.chunking.as_ref().unwrap().chunk_size_chars, 600);
        assert_eq!(settings.workspace_overrides[0].embed_enabled, Some(false));
        let before = settings.clone();
        for invalid in [
            r#"{"workspace_overrides":[{"workspace_id":"a","embed_enabled":true}]}"#,
            r#"{"workspace_overrides":[{"workspace_id":" ","embed_enabled":false}]}"#,
            r#"{"embedding":{"mode":"disabled"}}"#,
            "{",
        ] {
            assert!(read_initial_index(&mut settings, invalid.as_bytes()).is_err());
            assert_eq!(settings, before);
        }
    }

    #[tokio::test]
    async fn binding_a_busy_explicit_port_does_not_silently_change_it() {
        let listener = bind_ipc_listener("127.0.0.1:0".parse().unwrap())
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        assert!(addr.ip().is_loopback());
        assert_ne!(addr.port(), 0);
        assert!(bind_ipc_listener(addr).await.is_err());
    }

    #[test]
    fn parses_cli_flags() {
        let args = parse_args(
            vec![
                "--config".to_string(),
                "a.yaml".to_string(),
                "--policy".to_string(),
                "p.yaml".to_string(),
                "--port".to_string(),
                "0".to_string(),
                "--no-watch".to_string(),
            ],
        )
        .unwrap();

        assert_eq!(args.config.unwrap(), PathBuf::from("a.yaml"));
        assert_eq!(args.policy.unwrap(), PathBuf::from("p.yaml"));
        assert_eq!(args.port, Some(0));
        assert!(args.no_watch);
    }

    #[test]
    fn rejects_unknown_flag() {
        assert!(parse_args(vec!["--nope".to_string()]).is_err());
    }
}
