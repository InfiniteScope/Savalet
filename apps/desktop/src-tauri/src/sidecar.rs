//! Savalet 本地一体服务（`scripts/start-local.mjs` -> `savaletd` + `server`）桌面端托管器。
//!
//! 职责：
//! - 定位工作区根目录并拉起本地服务，仅通过子进程环境变量注入 `SAVALET_DESKTOP_HOST=1`
//!   与每启动期随机桥接地址/令牌（绝不落盘）；
//! - 轮询 `127.0.0.1:<port>` `/health` 等待就绪；
//! - 桌面端关闭时清理整个子进程树，避免孤儿进程残留。

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const DEFAULT_SERVER_PORT: u16 = 8787;

#[derive(Default)]
struct StartupOutput {
    port: Option<u16>,
    failure: Option<String>,
    recent: VecDeque<String>,
    closed: bool,
}

impl StartupOutput {
    fn record(&mut self, line: &str) {
        if let Some(port) = line.strip_prefix("SAVALET_READY_PORT ") {
            self.port = port.parse().ok().filter(|port| *port != 0);
        } else if let Some(reason) = line.strip_prefix("Savalet 启动失败：") {
            self.failure = Some(reason.chars().take(800).collect());
        } else if line.starts_with("Error: ") || line.starts_with("Error [ERR_") {
            // Node can fail before the launcher runs. Its stack and version follow the cause.
            self.failure.get_or_insert_with(|| line.chars().take(800).collect());
        } else if !line.trim().is_empty() && !line.trim_start().starts_with("at ") {
            if self.recent.len() == 5 {
                self.recent.pop_front();
            }
            self.recent.push_back(line.chars().take(240).collect());
        }
    }

    fn detail(&self) -> String {
        self.failure.clone().unwrap_or_else(|| {
            self.recent.iter().map(String::as_str).collect::<Vec<_>>().join("\n")
        })
    }
}

#[derive(Clone)]
pub struct SidecarSupervisor {
    child: Arc<Mutex<Option<Child>>>,
    instance_id: Option<String>,
    reused_port: Option<u16>,
    startup: Arc<Mutex<StartupOutput>>,
    _home_lock: Option<Arc<std::fs::File>>,
}

/// 仅诊断当前进程的完整性级别，不改变宿主或子进程权限。
#[cfg(windows)]
pub(crate) fn low_integrity() -> bool {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        Security::{
            GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TOKEN_MANDATORY_LABEL,
            TOKEN_QUERY, TokenIntegrityLevel,
        },
        System::{
            SystemServices::SECURITY_MANDATORY_MEDIUM_RID,
            Threading::{GetCurrentProcess, OpenProcessToken},
        },
    };
    // SAFETY: 只查询自己的令牌。对齐缓冲区容纳标签及其 SID，查询成功前不解引用。
    unsafe {
        let mut token = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return false;
        }
        let mut buffer = [0usize; 32];
        let mut len = 0;
        let ok = GetTokenInformation(
            token, TokenIntegrityLevel, buffer.as_mut_ptr().cast(),
            std::mem::size_of_val(&buffer) as u32, &mut len,
        );
        CloseHandle(token);
        if ok == 0 {
            return false;
        }
        let sid = (*buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        let count = *GetSidSubAuthorityCount(sid);
        count > 0 && *GetSidSubAuthority(sid, u32::from(count - 1)) < SECURITY_MANDATORY_MEDIUM_RID as u32
    }
}

fn prepare_home(home: &Path) -> std::io::Result<()> {
    let config = home.join("config");
    std::fs::create_dir_all(&config)?;
    match std::fs::OpenOptions::new().write(true).create_new(true)
        .open(config.join("savalet.local.yaml"))
    {
        Ok(mut file) => file.write_all(include_bytes!("../desktop-default.yaml")),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(err) => Err(err),
    }
}

fn launcher_command(repo_root: &Path, home: &Path, packaged: bool) -> Result<Command, String> {
    // Tauri gives Windows resources a \\?\ prefix. Node 24 can fail in
    // realpathSync before loading the entry point. Only simplify lossless paths.
    let repo_root = dunce::simplified(repo_root);
    let home = dunce::simplified(home);
    let launcher = repo_root.join("scripts").join("start-local.mjs");
    if !launcher.is_file() {
        return Err(format!(
            "未找到本地启动脚本：{}（请确认在 Savalet 仓库或打包目录中运行）",
            launcher.display()
        ));
    }
    let mut cmd = if packaged {
        let mut cmd = Command::new(repo_root.join(if cfg!(windows) { "node.exe" } else { "node" }));
        for (key, _) in std::env::vars_os() {
            let name = key.to_string_lossy().to_ascii_uppercase();
            if name.starts_with("SAVALET_") || name.starts_with("TAURI_SIGNING_")
                || matches!(name.as_str(), "NODE_OPTIONS" | "NODE_PATH") {
                cmd.env_remove(key);
            }
        }
        cmd.env("SAVALET_PACKAGED_ROOT", repo_root)
            .env("SAVALET_HOME", home)
            .env("SAVALET_CONFIG", home.join("config").join("savalet.local.yaml"));
        cmd
    } else {
        Command::new("node")
    };
    cmd.arg(launcher).current_dir(if packaged { home } else { repo_root });
    Ok(cmd)
}

impl SidecarSupervisor {
    pub fn start(
        bridge_url: &str,
        bridge_token: &str,
        home: &Path,
        runtime: Option<PathBuf>,
    ) -> Result<Self, String> {
        let port = std::env::var("SAVALET_SERVER_PORT")
            .ok()
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(DEFAULT_SERVER_PORT);
        // 若外部显式指定了复用已有服务（开发调试），直接跳过拉起。
        let packaged = runtime.is_some();
        if !packaged && std::env::var("SAVALET_DESKTOP_REUSE_SERVER").as_deref() == Ok("1")
            && probe_health_once(port, None)
        {
            return Ok(Self {
                child: Arc::new(Mutex::new(None)),
                instance_id: None,
                reused_port: Some(port),
                startup: Arc::default(),
                _home_lock: None,
            });
        }

        let mut home_lock = None;
        let repo_root = if let Some(runtime) = runtime {
            prepare_home(home).map_err(|e| format!("无法初始化本地数据目录 {}：{e}", home.display()))?;
            let lock = std::fs::File::options().write(true).create(true).truncate(false)
                .open(home.join("desktop.lock")).map_err(|e| format!("无法锁定数据目录：{e}"))?;
            lock.try_lock().map_err(|_| "此用户的 Savalet 已在运行，请切换到已打开的窗口")?;
            home_lock = Some(Arc::new(lock));
            runtime
        } else {
            resolve_repo_root()?
        };
        let mut cmd = launcher_command(&repo_root, home, packaged)?;
        let instance_id = uuid::Uuid::new_v4().to_string();
        cmd.env("SAVALET_SERVER_HOST", "127.0.0.1")
            .env("SAVALET_DESKTOP_HOST", "1")
            .env("SAVALET_DESKTOP_INSTANCE_ID", &instance_id)
            .env("SAVALET_DESKTOP_BRIDGE_URL", bridge_url)
            .env("SAVALET_DESKTOP_BRIDGE_TOKEN", bridge_token)
            // EOF asks the launcher to release the daemon, including if the UI crashes.
            .env("SAVALET_DESKTOP_PARENT_PIPE", "1")
            .stdin(Stdio::piped())
            // The installer can exit while the restarted process is still writing startup logs.
            .stdout(if packaged { Stdio::null() } else { Stdio::inherit() })
            .stderr(Stdio::piped());

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // A private group gives a hung launcher and its children a bounded shutdown.
            cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.env("SAVALET_DESKTOP_LOW_INTEGRITY", if low_integrity() { "1" } else { "0" });
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|err| format!("无法启动 Node.js 本地服务：{err}"))?;

        let startup = Arc::new(Mutex::new(StartupOutput::default()));
        let reader_startup = Arc::clone(&startup);
        let stderr = child.stderr.take().expect("piped sidecar stderr");
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).split(b'\n').map_while(Result::ok) {
                let decoded = String::from_utf8_lossy(&line);
                let line = decoded.trim_end();
                if !line.starts_with("SAVALET_READY_PORT ") {
                    eprintln!("{line}");
                }
                reader_startup.lock().unwrap_or_else(|e| e.into_inner()).record(line);
            }
            reader_startup.lock().unwrap_or_else(|e| e.into_inner()).closed = true;
        });

        Ok(Self {
            child: Arc::new(Mutex::new(Some(child))),
            instance_id: Some(instance_id),
            reused_port: None,
            startup,
            _home_lock: home_lock,
        })
    }

    pub fn wait_until_ready(&self, timeout: Duration) -> Result<u16, String> {
        if let Some(port) = self.reused_port {
            return Ok(port);
        }
        let deadline = Instant::now() + timeout;
        let mut exit_seen_at = None;
        while Instant::now() < deadline {
            if let Some(code) = self.child_exit_code() {
                let output = self.startup.lock().unwrap_or_else(|e| e.into_inner());
                let exit_seen_at = exit_seen_at.get_or_insert_with(Instant::now);
                // 进程退出后给管道一点时间读到最后的错误输出。
                if output.closed || exit_seen_at.elapsed() >= Duration::from_millis(300) {
                    let message = format!("本地 Savalet 服务已提前退出（退出码 {code}）");
                    return Err(with_startup_detail(message, &output.detail()));
                }
            } else {
                let port = self.startup.lock().unwrap_or_else(|e| e.into_inner()).port;
                if let Some(port) = port {
                    if probe_health_once(port, self.instance_id.as_deref()) {
                        return Ok(port);
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let output = self.startup.lock().unwrap_or_else(|e| e.into_inner());
        let message = format!("等待本地服务就绪超时（{}s）", timeout.as_secs());
        Err(with_startup_detail(message, &output.detail()))
    }

    fn child_exit_code(&self) -> Option<i32> {
        let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
        self.instance_id.as_ref()?;
        let Some(child) = guard.as_mut() else {
            return Some(-1);
        };
        match child.try_wait() {
            Ok(Some(status)) => Some(status.code().unwrap_or(-1)),
            Ok(None) => None,
            Err(_) => Some(-1),
        }
    }

    pub fn shutdown(&self) {
        let child = self.child.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(mut child) = child {
            drop(child.stdin.take());
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                    _ => break,
                }
            }
            #[cfg(windows)]
            kill_windows_process_tree(child.id());
            #[cfg(unix)]
            if let Ok(pid) = i32::try_from(child.id()) {
                // SAFETY: this unreaped child is the leader of the group created at spawn.
                if pid > 1 && matches!(child.try_wait(), Ok(None)) {
                    unsafe { libc::kill(-pid, libc::SIGKILL); }
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn with_startup_detail(message: String, detail: &str) -> String {
    if detail.is_empty() {
        message
    } else {
        format!("{message}\n{detail}")
    }
}

#[cfg(windows)]
pub(crate) fn kill_windows_process_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

pub fn resolve_repo_root() -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("SAVALET_ROOT") {
        let path = PathBuf::from(explicit);
        if is_savalet_root(&path) {
            return Ok(path);
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        if let Some(found) = walk_up_for_root(&cwd) {
            return Ok(found);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            if let Some(found) = walk_up_for_root(parent) {
                return Ok(found);
            }
        }
    }
    Err("无法定位 Savalet 项目根目录，可通过环境变量 SAVALET_ROOT 指定。".to_string())
}

fn walk_up_for_root(start: &Path) -> Option<PathBuf> {
    let mut current = Some(start);
    while let Some(dir) = current {
        if is_savalet_root(dir) {
            return Some(dir.to_path_buf());
        }
        current = dir.parent();
    }
    None
}

fn is_savalet_root(dir: &Path) -> bool {
    dir.join("scripts").join("start-local.mjs").is_file() && dir.join("Cargo.toml").is_file()
}

fn probe_health_once(port: u16, instance_id: Option<&str>) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    // 必须读完 headers + body（Node http 往往分两个 TCP 包发送），限制 16 KiB 上限防止异常大包。
    let mut buf = Vec::with_capacity(1024);
    let _ = stream.take(16 * 1024).read_to_end(&mut buf);
    is_desktop_health(&String::from_utf8_lossy(&buf), instance_id)
}

fn is_desktop_health(response: &str, instance_id: Option<&str>) -> bool {
    let Some((headers, body)) = response.split_once("\r\n\r\n") else {
        return false;
    };
    if !headers.starts_with("HTTP/1.1 200 ") && !headers.starts_with("HTTP/1.0 200 ") {
        return false;
    }
    let Ok(health) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    health["desktop_host"].as_bool() == Some(true)
        && health["ipc"]["ok"].as_bool() == Some(true)
        && instance_id.is_none_or(|id| health["desktop_instance_id"].as_str() == Some(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_run_does_not_replace_an_existing_config() {
        let home = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        prepare_home(&home).unwrap();
        let config = home.join("config/savalet.local.yaml");
        let initial = std::fs::read_to_string(&config).unwrap();
        assert!(initial.contains("workspaces: []"));
        std::fs::write(&config, "# user settings").unwrap();
        prepare_home(&home).unwrap();
        assert_eq!(std::fs::read_to_string(&config).unwrap(), "# user settings");
        std::fs::remove_file(config).unwrap();
        std::fs::remove_dir(home.join("config")).unwrap();
        std::fs::remove_dir(home).unwrap();
    }

    #[test]
    fn locates_savalet_repo_root_from_src_tauri() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let root = walk_up_for_root(&manifest_dir).expect("should find Savalet repo root");
        assert!(is_savalet_root(&root));
    }

    #[cfg(windows)]
    #[test]
    fn node_receives_regular_drive_paths_for_canonical_windows_resources() {
        let root = walk_up_for_root(Path::new(env!("CARGO_MANIFEST_DIR"))).unwrap();
        // Match Tauri's resource_dir, including the extended-length prefix.
        let canonical = std::fs::canonicalize(root).unwrap();
        let expected = dunce::simplified(&canonical);
        let home = Path::new(r"\\?\C:\Users\Sample User\本地资料");
        let packaged = launcher_command(&canonical, home, true).unwrap();
        let launcher = expected.join(r"scripts\start-local.mjs");
        assert_eq!(packaged.get_program(), expected.join("node.exe"));
        assert_eq!(packaged.get_args().collect::<Vec<_>>(), [launcher.as_os_str()]);
        let cwd = Path::new(r"C:\Users\Sample User\本地资料");
        assert_eq!(packaged.get_current_dir(), Some(cwd));
        for (key, path) in [
            ("SAVALET_PACKAGED_ROOT", expected.to_path_buf()),
            ("SAVALET_HOME", cwd.to_path_buf()),
            ("SAVALET_CONFIG", cwd.join(r"config\savalet.local.yaml")),
        ] {
            let value = packaged.get_envs().find(|(name, _)| *name == key).unwrap().1;
            assert_eq!(value, Some(path.as_os_str()), "{key}");
        }
        let dev = launcher_command(&canonical, home, false).unwrap();
        assert_eq!(dev.get_program(), "node");
        assert_eq!(dev.get_current_dir(), Some(expected));
        assert_eq!(dev.get_args().collect::<Vec<_>>(), [launcher.as_os_str()]);
    }

    #[test]
    fn owned_sidecar_requires_the_current_desktop_instance() {
        let response = |body: &str| format!("HTTP/1.1 200 OK\r\n\r\n{body}");
        let good = response(r#"{"desktop_host":true,"desktop_instance_id":"current","ipc":{"ok":true}}"#);
        assert!(is_desktop_health(&good, Some("current")));
        assert!(!is_desktop_health(&good, Some("previous")));
        let old = response(r#"{"desktop_host":true,"ipc":{"ok":true}}"#);
        assert!(!is_desktop_health(&old, Some("current")));
        assert!(is_desktop_health(&old, None));
        let browser = response(r#"{"desktop_host":false,"desktop_instance_id":"current","ipc":{"ok":true}}"#);
        assert!(!is_desktop_health(&browser, Some("current")));
        for ipc in ["{}", r#"{"ok":false}"#, r#"{"ok":"true"}"#] {
            let unhealthy = response(&format!(
                r#"{{"desktop_host":true,"desktop_instance_id":"current","ipc":{ipc}}}"#
            ));
            assert!(!is_desktop_health(&unhealthy, Some("current")));
        }
    }

    #[test]
    fn reads_assigned_port_and_keeps_the_actual_startup_failure() {
        let mut output = StartupOutput::default();
        output.record("SAVALET_READY_PORT 0");
        assert_eq!(output.port, None);
        output.record("SAVALET_READY_PORT 49720");
        assert_eq!(output.port, Some(49720));
        output.record("Savalet 启动失败：启动工作台 HTTP 服务失败：listen EADDRINUSE 127.0.0.1:18787");
        output.record("正在停止 Savalet 服务…");
        assert_eq!(
            output.detail(),
            "启动工作台 HTTP 服务失败：listen EADDRINUSE 127.0.0.1:18787"
        );
    }

    #[test]
    fn node_loader_error_survives_stack_and_trailing_metadata() {
        let mut output = StartupOutput::default();
        let cause = "Error: EISDIR: illegal operation on a directory, lstat 'D:'";
        for line in [
            "node:fs:2734", cause, "    at Object.realpathSync (node:fs:2734:25)",
            "  errno: -4068,", "  code: 'EISDIR',", "  syscall: 'lstat',",
            "  path: 'D:'", "}", "Node.js v24.15.0",
        ] {
            output.record(line);
        }
        assert_eq!(output.detail(), cause);
        output.record("Savalet 启动失败：配置文件无法读取");
        assert_eq!(output.detail(), "配置文件无法读取");
    }
}
