//! `savaletd` 配置文件解析。
//!
//! 配置文件是控制面与数据面共享的 YAML；这里只读取数据面需要的字段，
//! 其余 `server` / `llm` / `plugins` 等字段由 TypeScript 控制面使用，忽略即可。
//!
//! 路径规则：配置中的相对路径按**进程当前工作目录**解析。
//! 这与 `config/savalet.example.yaml` 里 `./eval/datasets/...` 的写法一致
//! （示例配置放在 `config/`，但路径是相对仓库根目录）。

use savalet_protocol::{
    ChunkingConfig, EmbeddingRuntime, IndexConfigureParams, ProcessingDepth, WorkspaceIndexOverride,
};
use savalet_security::{SecurityPolicy, WorkspaceRoot};
use serde::Deserialize;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use thiserror::Error;

/// 配置错误。
#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("读取配置失败 {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("解析 YAML 失败: {0}")]
    Yaml(#[from] serde_yaml::Error),
    #[error("配置无效: {0}")]
    Invalid(String),
}

/// 运行时配置（已完成校验与路径解析）。
#[derive(Debug, Clone)]
pub struct RuntimeConfig {
    pub bind_addr: SocketAddr,
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub workspaces: Vec<WorkspaceSettings>,
    pub embedding_provider: String,
    pub embedding_base_url: String,
    pub embedding_dimensions: usize,
    pub embedding_bridge_endpoint: String,
    pub managed_embedding: Option<EmbeddingRuntime>,
    pub document_parser_provider: String,
    pub document_parser_bridge_endpoint: String,
    pub document_parser_timeout_ms: u64,
    pub document_parser_max_file_mb: u64,
    pub watcher_enabled: bool,
    pub debounce_ms: u64,
    pub reconcile_interval_secs: u64,
    pub initial_index: IndexConfigureParams,
}

/// 一个受控工作区的运行时设置。
#[derive(Debug, Clone)]
pub struct WorkspaceSettings {
    pub root: WorkspaceRoot,
    pub default_depth: ProcessingDepth,
    pub allow_owner_write: bool,
}

#[derive(Debug, Default, Deserialize)]
struct FileConfig {
    #[serde(default)]
    ipc: IpcConfig,
    #[serde(default)]
    storage: StorageConfig,
    #[serde(default)]
    workspaces: Vec<WorkspaceConfig>,
    #[serde(default)]
    embedding: EmbeddingConfig,
    #[serde(default)]
    document_parser: DocumentParserFileConfig,
    #[serde(default)]
    watcher: WatcherFileConfig,
    #[serde(default)]
    rag: RagFileConfig,
}

#[derive(Debug, Default, Deserialize)]
struct RagFileConfig {
    #[serde(default)]
    chunking: ChunkingConfig,
}

#[derive(Debug, Deserialize)]
struct IpcConfig {
    #[serde(default = "default_transport")]
    transport: String,
    #[serde(default = "default_endpoint")]
    endpoint: String,
}

impl Default for IpcConfig {
    fn default() -> Self {
        Self {
            transport: default_transport(),
            endpoint: default_endpoint(),
        }
    }
}

#[derive(Debug, Deserialize)]
struct StorageConfig {
    #[serde(default)]
    data_dir: Option<String>,
    #[serde(default = "default_sqlite_path")]
    sqlite_path: String,
}

impl Default for StorageConfig {
    fn default() -> Self {
        Self {
            sqlite_path: default_sqlite_path(),
            data_dir: None,
        }
    }
}

#[derive(Debug, Deserialize)]
struct WorkspaceConfig {
    id: String,
    path: String,
    visibility: String,
    #[serde(default = "default_depth")]
    default_depth: String,
    #[serde(default)]
    allow_owner_write: bool,
    #[serde(default)]
    embed_enabled: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct EmbeddingConfig {
    #[serde(default = "default_embedding_provider")]
    provider: String,
    #[serde(default)]
    base_url: String,
    #[serde(default = "default_embedding_dimensions")]
    dimensions: usize,
    #[serde(default = "default_embedding_bridge_endpoint")]
    bridge_endpoint: String,
}

impl Default for EmbeddingConfig {
    fn default() -> Self {
        Self {
            provider: default_embedding_provider(),
            base_url: String::new(),
            dimensions: default_embedding_dimensions(),
            bridge_endpoint: default_embedding_bridge_endpoint(),
        }
    }
}

#[derive(Debug, Deserialize)]
struct DocumentParserFileConfig {
    #[serde(default = "default_document_parser_provider")]
    provider: String,
    #[serde(default = "default_document_parser_bridge_endpoint")]
    bridge_endpoint: String,
    #[serde(default = "default_document_parser_timeout_ms")]
    timeout_ms: u64,
    #[serde(default = "default_document_parser_max_file_mb")]
    max_file_mb: u64,
}

impl Default for DocumentParserFileConfig {
    fn default() -> Self {
        Self {
            provider: default_document_parser_provider(),
            bridge_endpoint: default_document_parser_bridge_endpoint(),
            timeout_ms: default_document_parser_timeout_ms(),
            max_file_mb: default_document_parser_max_file_mb(),
        }
    }
}

#[derive(Debug, Deserialize)]
struct WatcherFileConfig {
    #[serde(default = "default_watcher_enabled")]
    enabled: bool,
    #[serde(default = "default_debounce_ms")]
    debounce_ms: u64,
    #[serde(default = "default_reconcile_interval_secs")]
    reconcile_interval_secs: u64,
}

impl Default for WatcherFileConfig {
    fn default() -> Self {
        Self {
            enabled: default_watcher_enabled(),
            debounce_ms: default_debounce_ms(),
            reconcile_interval_secs: default_reconcile_interval_secs(),
        }
    }
}

#[derive(Debug, Default, Deserialize)]
struct PolicyFile {
    #[serde(default)]
    ignored_dirs: Vec<String>,
    #[serde(default)]
    forbidden_file_patterns: Vec<String>,
}

fn default_transport() -> String {
    "loopback_http".to_string()
}

fn default_endpoint() -> String {
    "http://127.0.0.1:8788".to_string()
}

fn default_sqlite_path() -> String {
    "./.savalet/data/savalet.sqlite".to_string()
}

fn default_depth() -> String {
    "deep-index".to_string()
}

fn default_embedding_provider() -> String {
    "disabled".to_string()
}

fn default_embedding_dimensions() -> usize {
    256
}

fn default_embedding_bridge_endpoint() -> String {
    "http://127.0.0.1:8789/embeddings".to_string()
}

fn default_document_parser_provider() -> String {
    "builtin".to_string()
}

fn default_document_parser_bridge_endpoint() -> String {
    "http://127.0.0.1:8789/parse".to_string()
}

fn default_document_parser_timeout_ms() -> u64 {
    120_000
}

fn default_document_parser_max_file_mb() -> u64 {
    64
}

fn default_watcher_enabled() -> bool {
    true
}

fn default_debounce_ms() -> u64 {
    300
}

fn default_reconcile_interval_secs() -> u64 {
    600
}

/// 默认配置文件：优先本机配置，其次示例配置。
pub fn default_config_path() -> Option<PathBuf> {
    for candidate in [
        PathBuf::from("config/savalet.local.yaml"),
        PathBuf::from("config/savalet.example.yaml"),
    ] {
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// 加载并校验主配置。
pub fn load(
    config_path: &Path,
    port_override: Option<u16>,
) -> Result<RuntimeConfig, ConfigError> {
    let text = read_text(config_path)?;
    parse(&text, port_override)
}

fn parse(text: &str, port_override: Option<u16>) -> Result<RuntimeConfig, ConfigError> {
    let config: FileConfig = serde_yaml::from_str(text)?;

    if config.ipc.transport != "loopback_http" {
        return Err(ConfigError::Invalid(format!(
            "当前仅支持 ipc.transport = loopback_http，收到 {}",
            config.ipc.transport
        )));
    }

    let mut bind_addr = parse_endpoint(&config.ipc.endpoint)?;
    if let Some(port) = port_override {
        bind_addr.set_port(port);
    }

    let mut workspaces = Vec::with_capacity(config.workspaces.len());
    let mut initial_index = IndexConfigureParams {
        chunking: Some(config.rag.chunking.clamped()),
        ..Default::default()
    };
    let mut seen_ids = std::collections::HashSet::new();

    for workspace in config.workspaces {
        if workspace.id.trim().is_empty() {
            return Err(ConfigError::Invalid("工作区 id 不能为空".to_string()));
        }
        if !seen_ids.insert(workspace.id.clone()) {
            return Err(ConfigError::Invalid(format!(
                "工作区 id 重复: {}",
                workspace.id
            )));
        }
        if workspace.visibility.trim().is_empty() {
            return Err(ConfigError::Invalid(format!(
                "工作区 {} 的 visibility 不能为空",
                workspace.id
            )));
        }

        if workspace.embed_enabled == Some(false) {
            initial_index
                .workspace_overrides
                .push(WorkspaceIndexOverride {
                    workspace_id: workspace.id.clone(),
                    embed_enabled: Some(false),
                    chunking: None,
                });
        }
        workspaces.push(WorkspaceSettings {
            root: WorkspaceRoot {
                workspace_id: workspace.id,
                root_path: resolve_path(Path::new(&workspace.path)),
                visibility: workspace.visibility,
            },
            default_depth: parse_depth(&workspace.default_depth)?,
            allow_owner_write: workspace.allow_owner_write,
        });
    }

    if config.embedding.dimensions == 0 {
        return Err(ConfigError::Invalid(
            "embedding.dimensions 必须大于 0".to_string(),
        ));
    }

    Ok(RuntimeConfig {
        bind_addr,
        data_dir: resolve_path(Path::new(
            config
                .storage
                .data_dir
                .as_deref()
                .unwrap_or("./.savalet/data"),
        )),
        db_path: resolve_path(Path::new(&config.storage.sqlite_path)),
        workspaces,
        embedding_provider: config.embedding.provider,
        embedding_base_url: config.embedding.base_url,
        embedding_dimensions: config.embedding.dimensions,
        embedding_bridge_endpoint: config.embedding.bridge_endpoint,
        managed_embedding: None,
        document_parser_provider: config.document_parser.provider,
        document_parser_bridge_endpoint: config.document_parser.bridge_endpoint,
        document_parser_timeout_ms: config.document_parser.timeout_ms.clamp(5_000, 600_000),
        document_parser_max_file_mb: config.document_parser.max_file_mb.clamp(4, 256),
        watcher_enabled: config.watcher.enabled,
        debounce_ms: config.watcher.debounce_ms.max(50),
        reconcile_interval_secs: config.watcher.reconcile_interval_secs,
        initial_index,
    })
}

/// 判断配置的 Embedding 上游地址是否为本机回环服务（如本机 Ollama `127.0.0.1:11434`）。
pub fn is_local_embedding_base_url(raw: &str) -> bool {
    let trimmed = raw.trim().to_ascii_lowercase();
    let Some(rest) = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
    else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if let Ok(addr) = authority.parse::<SocketAddr>() {
        return addr.ip().is_loopback();
    }
    authority == "localhost"
        || authority == "[::1]"
        || authority
            .strip_prefix("localhost:")
            .is_some_and(|p| p.parse::<u16>().is_ok())
        || authority
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// 加载安全策略；配置只会在内置默认规则上追加，不会放宽。
pub fn load_policy(policy_path: Option<&Path>) -> Result<Arc<SecurityPolicy>, ConfigError> {
    let path = match policy_path {
        Some(path) => Some(path.to_path_buf()),
        None => {
            let candidate = PathBuf::from("config/policy.default.yaml");
            candidate.is_file().then_some(candidate)
        }
    };

    let Some(path) = path else {
        return Ok(Arc::new(SecurityPolicy::default()));
    };

    let text = read_text(&path)?;
    let policy: PolicyFile = serde_yaml::from_str(&text)?;
    Ok(Arc::new(SecurityPolicy::with_additional(
        policy.ignored_dirs,
        policy.forbidden_file_patterns,
    )))
}

fn read_text(path: &Path) -> Result<String, ConfigError> {
    let text = std::fs::read_to_string(path).map_err(|source| ConfigError::Io {
        path: path.display().to_string(),
        source,
    })?;
    // Windows 编辑器经常给 UTF-8 文件加 BOM；serde_yaml 会把它当成额外文档。
    Ok(text
        .strip_prefix('\u{feff}')
        .unwrap_or(&text)
        .to_string())
}

fn resolve_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    }
}

fn parse_depth(raw: &str) -> Result<ProcessingDepth, ConfigError> {
    match raw {
        "catalog-only" => Ok(ProcessingDepth::CatalogOnly),
        "metadata" => Ok(ProcessingDepth::Metadata),
        "deep-index" => Ok(ProcessingDepth::DeepIndex),
        "code-aware" => Ok(ProcessingDepth::CodeAware),
        "manifest-only" => Ok(ProcessingDepth::ManifestOnly),
        other => Err(ConfigError::Invalid(format!(
            "未知 default_depth: {other}（可选 catalog-only | metadata | deep-index | code-aware | manifest-only）"
        ))),
    }
}

fn parse_endpoint(endpoint: &str) -> Result<SocketAddr, ConfigError> {
    let rest = endpoint.strip_prefix("http://").ok_or_else(|| {
        ConfigError::Invalid(format!(
            "ipc.endpoint 必须是 http://127.0.0.1:端口，收到 {endpoint}"
        ))
    })?;
    let authority = rest.split('/').next().unwrap_or(rest);
    let (host, port) = authority.rsplit_once(':').ok_or_else(|| {
        ConfigError::Invalid(format!("ipc.endpoint 缺少端口: {endpoint}"))
    })?;
    let port: u16 = port
        .parse()
        .map_err(|_| ConfigError::Invalid(format!("ipc.endpoint 端口无效: {endpoint}")))?;

    let ip: IpAddr = if host.eq_ignore_ascii_case("localhost") {
        IpAddr::from([127, 0, 0, 1])
    } else {
        host.parse()
            .map_err(|_| ConfigError::Invalid(format!("ipc.endpoint 主机无效: {endpoint}")))?
    };

    // 本地 IPC 只允许回环地址，防止误把数据面暴露到局域网。
    if !ip.is_loopback() {
        return Err(ConfigError::Invalid(format!(
            "ipc.endpoint 必须绑定回环地址，收到 {ip}"
        )));
    }

    Ok(SocketAddr::new(ip, port))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"
ipc:
  transport: loopback_http
  endpoint: http://127.0.0.1:0
storage:
  sqlite_path: ./.savalet/data/test.sqlite
workspaces:
  - id: ws_blog_public
    name: 博客
    path: ./content
    visibility: blog-public
    default_depth: deep-index
    allow_owner_write: false
embedding:
  provider: hashing
  dimensions: 128
watcher:
  enabled: false
  debounce_ms: 30
  reconcile_interval_secs: 60
"#;

    #[test]
    fn local_embedding_limits_require_an_actual_loopback_authority() {
        for host in ["localhost:11434", "127.0.0.2:8080", "[::1]", "[::1]:1122"] {
            assert!(is_local_embedding_base_url(&format!("http://{host}/v1")));
        }
        for host in [
            "127.0.0.1.example",
            "localhost.example",
            "localhost@remote",
            "localhost:foo",
            "127.0.0.12evil",
        ] {
            assert!(!is_local_embedding_base_url(&format!("https://{host}/v1")));
        }
    }

    #[test]
    fn parses_runtime_config() {
        let config = parse(SAMPLE, None).unwrap();
        assert_eq!(config.bind_addr.port(), 0);
        assert_eq!(config.workspaces.len(), 1);
        assert_eq!(config.workspaces[0].root.workspace_id, "ws_blog_public");
        assert_eq!(config.workspaces[0].root.visibility, "blog-public");
        assert_eq!(
            config.workspaces[0].default_depth,
            ProcessingDepth::DeepIndex
        );
        assert_eq!(config.embedding_provider, "hashing");
        assert_eq!(config.embedding_dimensions, 128);
        assert!(!config.watcher_enabled);
        assert_eq!(config.debounce_ms, 50, "去抖下限被抬到 50ms");
    }

    #[test]
    fn port_override_wins() {
        let config = parse(SAMPLE, Some(9911)).unwrap();
        assert_eq!(config.bind_addr.port(), 9911);
    }

    #[test]
    fn rejects_non_loopback_endpoint() {
        let text = SAMPLE.replace("127.0.0.1:0", "0.0.0.0:8788");
        assert!(matches!(parse(&text, None), Err(ConfigError::Invalid(_))));
    }

    #[test]
    fn strips_utf8_bom_from_windows_editors() {
        let text = format!("\u{feff}{SAMPLE}");
        assert!(parse(&text, None).is_ok());
    }

    #[test]
    fn rejects_duplicate_workspace_ids() {
        let text = r#"
ipc:
  endpoint: http://127.0.0.1:0
workspaces:
  - id: ws_blog_public
    path: ./content
    visibility: blog-public
  - id: ws_blog_public
    path: ./notes
    visibility: owner-private
"#;
        let result = parse(text, None);
        assert!(matches!(result, Err(ConfigError::Invalid(_))));
    }

    #[test]
    fn unknown_embedding_provider_is_kept_for_runtime_warning() {
        let text = SAMPLE.replace("provider: hashing", "provider: remote_openai_compat");
        let config = parse(&text, None).unwrap();
        assert_eq!(config.embedding_provider, "remote_openai_compat");
    }
}
