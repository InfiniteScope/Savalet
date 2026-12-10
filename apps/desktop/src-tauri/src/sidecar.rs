//! Savalet 本地一体服务（`scripts/start-local.mjs` -> `savaletd` + `server`）桌面端托管器。
//!
//! 职责：
//! - 定位工作区根目录并拉起本地服务，仅通过子进程环境变量注入 `SAVALET_DESKTOP_HOST=1`
//!   与每启动期随机桥接地址/令牌（绝不落盘）；
//! - 轮询 `127.0.0.1:<port>` `/health` 等待就绪；
//! - 桌面端关闭时清理整个子进程树，避免孤儿进程残留。

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const DEFAULT_SERVER_PORT: u16 = 8787;

#[derive(Clone)]
pub struct SidecarSupervisor {
    child: Arc<Mutex<Option<Child>>>,
    instance_id: Option<String>,
    pub server_url: String,
    pub port: u16,
}

impl SidecarSupervisor {
    pub fn start(
        bridge_url: &str,
        bridge_token: &str,
    ) -> Result<Self, String> {
        let port = std::env::var("SAVALET_SERVER_PORT")
            .ok()
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(DEFAULT_SERVER_PORT);
        let server_url = format!("http://127.0.0.1:{port}");

        // 若外部显式指定了复用已有服务（开发调试），直接跳过拉起。
        if std::env::var("SAVALET_DESKTOP_REUSE_SERVER").as_deref() == Ok("1")
            && probe_health_once(port, None)
        {
            return Ok(Self {
                child: Arc::new(Mutex::new(None)),
                instance_id: None,
                server_url,
                port,
            });
        }

        let repo_root = resolve_repo_root()?;
        let launcher = repo_root.join("scripts").join("start-local.mjs");
        if !launcher.is_file() {
            return Err(format!(
                "未找到本地启动脚本：{}（请确认在 Savalet 仓库或打包目录中运行）",
                launcher.display()
            ));
        }

        let instance_id = uuid::Uuid::new_v4().to_string();
        let mut cmd = Command::new("node");
        cmd.arg(&launcher)
            .current_dir(&repo_root)
            .env("SAVALET_SERVER_HOST", "127.0.0.1")
            .env("SAVALET_SERVER_PORT", port.to_string())
            .env("SAVALET_DESKTOP_HOST", "1")
            .env("SAVALET_DESKTOP_INSTANCE_ID", &instance_id)
            .env("SAVALET_DESKTOP_BRIDGE_URL", bridge_url)
            .env("SAVALET_DESKTOP_BRIDGE_TOKEN", bridge_token)
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let child = cmd
            .spawn()
            .map_err(|err| format!("拉起 Savalet 本地服务失败（请确认已安装 Node 22+）: {err}"))?;

        Ok(Self {
            child: Arc::new(Mutex::new(Some(child))),
            instance_id: Some(instance_id),
            server_url,
            port,
        })
    }

    pub fn wait_until_ready(&self, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let healthy = probe_health_once(self.port, self.instance_id.as_deref());
            // 若托管子进程已提前退出（例如旧的 pnpm start 占用 8787/8789 端口），立即报错而非干等超时。
            if let Some(code) = self.child_exit_code() {
                return Err(format!(
                    "本地 Savalet 服务已提前退出（退出码 {code}）。若此前开着浏览器版 `pnpm start`，请先关闭旧的 node / savaletd 进程后重试。"
                ));
            }
            if healthy {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        Err(format!("等待本地服务就绪超时（{}s）：{}", timeout.as_secs(), self.server_url))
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
            #[cfg(windows)]
            kill_windows_process_tree(child.id());
            let _ = child.kill();
            let _ = child.wait();
        }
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
    fn locates_savalet_repo_root_from_src_tauri() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let root = walk_up_for_root(&manifest_dir).expect("should find Savalet repo root");
        assert!(is_savalet_root(&root));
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
}
