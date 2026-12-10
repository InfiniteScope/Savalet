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
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Manager, WebviewWindowBuilder, WindowEvent};

struct DesktopRuntimeState {
    closing: AtomicBool,
    resources: Mutex<DesktopResources>,
}

#[derive(Default)]
struct DesktopResources {
    pty: Option<PtyManager>,
    sidecar: Option<SidecarSupervisor>,
}

impl DesktopRuntimeState {
    fn shutdown_all(&self) {
        self.closing.store(true, Ordering::Release);
        let DesktopResources { pty, sidecar } =
            std::mem::take(&mut *self.resources.lock().unwrap_or_else(|e| e.into_inner()));
        if let Some(pty) = pty {
            pty.shutdown();
        }
        if let Some(sidecar) = sidecar {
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
        closing: AtomicBool::new(false),
        resources: Mutex::new(DesktopResources::default()),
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
            let window = app.get_webview_window("main");
            let state = Arc::clone(&setup_state);
            tauri::async_runtime::spawn(async move {
                let bridge = match start_desktop_bridge(window).await {
                    Ok(b) => b,
                    Err(err) => {
                        eprintln!("[savalet-desktop] 启动回环桌面桥失败: {err}");
                        return;
                    }
                };
                let supervisor = {
                    let mut resources = state.resources.lock().unwrap_or_else(|e| e.into_inner());
                    if state.closing.load(Ordering::Acquire) {
                        return;
                    }
                    resources.pty = Some(bridge.pty.clone());
                    match SidecarSupervisor::start(&bridge.url, &bridge.token) {
                        Ok(supervisor) => {
                            resources.sidecar = Some(supervisor.clone());
                            supervisor
                        }
                        Err(err) => {
                            eprintln!("[savalet-desktop] 启动本地 Savalet 引擎失败: {err}");
                            return;
                        }
                    }
                };
                let target_url = supervisor.server_url.clone();

                let ready = tokio::task::spawn_blocking(move || {
                    supervisor.wait_until_ready(Duration::from_secs(60))
                })
                .await
                .unwrap_or_else(|_| Err("等待本地服务线程异常中止".to_string()));

                if state.closing.load(Ordering::Acquire) {
                    return;
                }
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
        .on_window_event(move |window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    if !close_state.closing.swap(true, Ordering::AcqRel) {
                        let state = Arc::clone(&close_state);
                        let window = window.clone();
                        tauri::async_runtime::spawn(async move {
                            // Give the loopback proxy time to deliver the close response.
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            let _ = tokio::task::spawn_blocking(move || state.shutdown_all()).await;
                            let _ = window.destroy();
                        });
                    }
                }
                WindowEvent::Destroyed => close_state.shutdown_all(),
                _ => {}
            }
        })
        .run(tauri::generate_context!())
        .expect("启动 Savalet 桌面端失败");

    runtime_state.shutdown_all();
}
