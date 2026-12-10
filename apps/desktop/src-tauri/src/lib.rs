//! Savalet Tauri 2 桌面端核心库。
//!
//! 负责按安全顺序启动：
//! 1. 受随机 Bearer 令牌保护的回环桌面宿主桥（原生文件夹选择器 + `portable-pty` 终端管理器）；
//! 2. 本地 Savalet 引擎（`savaletd` + `server`），将桌面桥接凭证仅注入内存环境；
//! 3. 待 `/health` 就绪后，将原生 WebView2 窗口平滑切换至 `http://127.0.0.1:8787/`；
//! 4. 退出时自动清理所有终端会话与后台引擎进程树。

pub mod bridge;
pub mod pty;
pub mod sidecar;

use crate::bridge::start_desktop_bridge;
use crate::pty::PtyManager;
use crate::sidecar::{resolve_repo_root, SidecarSupervisor};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Manager, WebviewWindowBuilder, WindowEvent};

struct DesktopRuntimeState {
    pty: Mutex<Option<PtyManager>>,
    sidecar: Mutex<Option<SidecarSupervisor>>,
}

impl DesktopRuntimeState {
    fn shutdown_all(&self) {
        if let Some(pty) = self.pty.lock().unwrap_or_else(|e| e.into_inner()).take() {
            pty.kill_all();
        }
        if let Some(sidecar) = self
            .sidecar
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            sidecar.shutdown();
        }
    }
}

fn resolve_writable_webview_dir(app: &tauri::App) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(repo_root) = resolve_repo_root() {
        candidates.push(repo_root.join(".savalet").join("webview2"));
    }
    if let Ok(local_data) = app.path().app_local_data_dir() {
        candidates.push(local_data);
    }
    candidates.push(std::env::temp_dir().join("savalet-webview2"));

    for dir in candidates {
        if std::fs::create_dir_all(&dir).is_ok() {
            let probe = dir.join(".savalet-write-probe");
            if std::fs::write(&probe, b"ok").is_ok() {
                let _ = std::fs::remove_file(&probe);
                return Some(dir);
            }
        }
    }
    None
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let runtime_state = Arc::new(DesktopRuntimeState {
        pty: Mutex::new(None),
        sidecar: Mutex::new(None),
    });
    let setup_state = Arc::clone(&runtime_state);
    let close_state = Arc::clone(&runtime_state);

    tauri::Builder::default()
        .setup(move |app| {
            // 显式选择确认可写的 WebView2 数据目录（优先 <repo>/.savalet/webview2），
            // 避免部分 Windows 环境下 AppData\Local ACL 限制触发 os error 5。
            if let Some(win_cfg) = app.config().app.windows.first().cloned() {
                let mut builder = WebviewWindowBuilder::from_config(app.handle(), &win_cfg)?;
                if let Some(data_dir) = resolve_writable_webview_dir(app) {
                    builder = builder.data_directory(data_dir);
                }
                builder.build()?;
            }

            let handle = app.handle().clone();
            let state = Arc::clone(&setup_state);
            tauri::async_runtime::spawn(async move {
                let bridge = match start_desktop_bridge().await {
                    Ok(b) => b,
                    Err(err) => {
                        eprintln!("[savalet-desktop] 启动回环桌面桥失败: {err}");
                        return;
                    }
                };
                *state.pty.lock().unwrap_or_else(|e| e.into_inner()) = Some(bridge.pty.clone());

                let supervisor = match SidecarSupervisor::start(&bridge.url, &bridge.token) {
                    Ok(s) => s,
                    Err(err) => {
                        eprintln!("[savalet-desktop] 启动本地 Savalet 引擎失败: {err}");
                        return;
                    }
                };
                let target_url = supervisor.server_url.clone();
                *state.sidecar.lock().unwrap_or_else(|e| e.into_inner()) = Some(supervisor.clone());

                let ready = tokio::task::spawn_blocking(move || {
                    supervisor.wait_until_ready(Duration::from_secs(60))
                })
                .await
                .unwrap_or_else(|_| Err("等待本地服务线程异常中止".to_string()));

                match ready {
                    Ok(()) => {
                        if let Some(window) = handle.get_webview_window("main") {
                            if let Ok(parsed) = tauri::Url::parse(&target_url) {
                                let _ = window.navigate(parsed);
                            }
                        }
                    }
                    Err(reason) => {
                        eprintln!("[savalet-desktop] {reason}");
                        if let Some(window) = handle.get_webview_window("main") {
                            let safe_json = serde_json::to_string(&reason).unwrap_or_else(|_| "\"启动失败\"".to_string());
                            let script = format!(
                                "document.querySelectorAll('.splash p').forEach(el => {{ el.textContent = {safe_json}; }});"
                            );
                            let _ = window.eval(&script);
                        }
                    }
                }
            });
            Ok(())
        })
        .on_window_event(move |_window, event| {
            if matches!(event, WindowEvent::Destroyed) {
                close_state.shutdown_all();
            }
        })
        .run(tauri::generate_context!())
        .expect("启动 Savalet 桌面端失败");

    runtime_state.shutdown_all();
}
