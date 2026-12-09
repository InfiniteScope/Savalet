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
use crate::sidecar::SidecarSupervisor;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Manager, WindowEvent};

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
                    supervisor.wait_until_ready(Duration::from_secs(30))
                })
                .await
                .unwrap_or(false);

                if ready {
                    if let Some(window) = handle.get_webview_window("main") {
                        if let Ok(parsed) = tauri::Url::parse(&target_url) {
                            let _ = window.navigate(parsed);
                        }
                    }
                } else {
                    eprintln!("[savalet-desktop] 等待本地服务就绪超时（30s）：{target_url}");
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
