//! Savalet Tauri 2 桌面端核心库。
//!
//! 负责按安全顺序启动：
//! 1. 受随机 Bearer 令牌保护的回环桌面宿主桥（原生文件夹选择器 + `portable-pty` 终端管理器）；
//! 2. 本地 Savalet 引擎（`savaletd` + `server`），将桌面桥接凭证仅注入内存环境；
//! 3. 待实际回环端口上的 `/health` 就绪后，打开 WebView2 工作台；
//! 4. 退出时自动清理所有终端会话与后台引擎进程树。

pub mod bridge;
mod external;
#[cfg(target_os = "macos")]
mod macos_titlebar;
mod shell;
pub mod pty;
pub mod sidecar;
mod update_mode;
#[cfg(windows)]
mod updates;

use crate::bridge::{RunningDesktopBridge, start_desktop_bridge};
use crate::sidecar::{resolve_repo_root, SidecarSupervisor};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::webview::PageLoadEvent;
use tauri::{Manager, Url, WebviewWindow, WebviewWindowBuilder, WindowEvent};

struct DesktopRuntimeState {
    closing: AtomicBool,
    launching: AtomicBool,
    splash_url: OnceLock<Url>,
    startup_error: Mutex<Option<String>>,
    resources: Mutex<DesktopResources>,
}

#[derive(Default)]
struct DesktopResources {
    bridge: Option<RunningDesktopBridge>,
    sidecar: Option<SidecarSupervisor>,
}

impl DesktopRuntimeState {
    fn shutdown_all(&self) {
        self.closing.store(true, Ordering::Release);
        self.stop_resources();
    }

    fn stop_resources(&self) {
        let DesktopResources { bridge, sidecar } =
            std::mem::take(&mut *self.resources.lock().unwrap_or_else(|e| e.into_inner()));
        if let Some(bridge) = bridge {
            bridge.pty.shutdown();
        }
        if let Some(sidecar) = sidecar {
            sidecar.shutdown();
        }
    }
}

fn resolve_writable_webview_dir(app: &tauri::App) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if cfg!(feature = "packaged") {
        return app.path().app_local_data_dir().ok().map(|dir| dir.join("webview2"));
    }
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

fn render_startup_error(window: &WebviewWindow, reason: &str) {
    let reason = serde_json::to_string(reason).expect("serialize startup error");
    let script = format!(
        "document.querySelector('#startup-status').hidden = true;
         document.querySelector('#startup-error-message').textContent = {reason};
         document.querySelector('#startup-error').hidden = false;"
    );
    let _ = window.eval(&script);
}

fn launch_from_splash(window: WebviewWindow, state: Arc<DesktopRuntimeState>) {
    if state.closing.load(Ordering::Acquire) || state.launching.swap(true, Ordering::AcqRel) {
        return;
    }
    state.startup_error.lock().unwrap().take();
    let _ = window.eval(
        "document.querySelector('#startup-error').hidden = true;
         document.querySelector('#startup-status').hidden = false;",
    );

    tauri::async_runtime::spawn(async move {
        if let Err(reason) = launch_workbench(&window, &state).await {
            eprintln!("[savalet-desktop] {reason}");
            let cleanup = Arc::clone(&state);
            let _ = tokio::task::spawn_blocking(move || cleanup.stop_resources()).await;
            *state.startup_error.lock().unwrap() = Some(reason.clone());
            state.launching.store(false, Ordering::Release);
            if !state.closing.load(Ordering::Acquire) {
                if let Some(splash) = state.splash_url.get() {
                    if window.url().as_ref().is_ok_and(|url| url == splash) {
                        render_startup_error(&window, &reason);
                    } else if let Err(err) = window.navigate(splash.clone()) {
                        eprintln!("[savalet-desktop] 无法返回启动页面: {err}");
                    }
                }
            }
        } else {
            state.launching.store(false, Ordering::Release);
        }
    });
}

async fn launch_workbench(window: &WebviewWindow, state: &DesktopRuntimeState) -> Result<(), String> {
    let bridge = start_desktop_bridge(Some(window.clone()))
        .await
        .map_err(|err| format!("启动回环桌面桥失败: {err}"))?;
    let supervisor = {
        let mut resources = state.resources.lock().unwrap_or_else(|e| e.into_inner());
        if state.closing.load(Ordering::Acquire) {
            return Ok(());
        }
        let home = window.path().app_local_data_dir()
            .map_err(|err| format!("无法获取用户数据目录：{err}"))?;
        let runtime = if cfg!(feature = "packaged") {
            let app = window.app_handle();
            let resources = tauri::utils::platform::resource_dir(app.package_info(), &app.env())
                .map_err(|err| format!("无法定位安装资源，请从应用安装目录启动：{err}"))?;
            Some(resources.join("runtime"))
        } else {
            None
        };
        let supervisor = SidecarSupervisor::start(&bridge.url, &bridge.token, &home, runtime)
            .map_err(|err| format!("启动本地 Savalet 引擎失败: {err}"))?;
        resources.bridge = Some(bridge);
        resources.sidecar = Some(supervisor.clone());
        supervisor
    };
    let port = tokio::task::spawn_blocking(move || supervisor.wait_until_ready(Duration::from_secs(60)))
        .await
        .map_err(|err| format!("等待本地服务线程异常中止: {err}"))??;
    if state.closing.load(Ordering::Acquire) {
        return Ok(());
    }
    let target = Url::parse(&format!("http://127.0.0.1:{port}/"))
        .map_err(|err| format!("本地工作台地址无效: {err}"))?;
    // The HTTP workbench doesn't inherit the splash page's local capabilities.
    #[cfg(target_os = "macos")]
    window
        .add_capability(macos_titlebar::workbench_capability(&target))
        .map_err(|err| format!("无法启用窗口拖动: {err}"))?;
    *window.state::<shell::Shell>().origin.lock().unwrap() = Some(target.clone());
    open_workbench(window, target).await
}

#[cfg(not(windows))]
async fn open_workbench(window: &WebviewWindow, target: Url) -> Result<(), String> {
    window
        .navigate(target)
        .map_err(|err| format!("打开本地工作台失败: {err}"))
}

#[cfg(windows)]
async fn open_workbench(window: &WebviewWindow, target: Url) -> Result<(), String> {
    use tokio::sync::oneshot;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_WEB_ERROR_STATUS, COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED,
    };
    use webview2_com::NavigationCompletedEventHandler;

    let (installed, installation) = oneshot::channel();
    let (completed, completion) = oneshot::channel();
    // WebView2 exposes the actual page load result through its completion event.
    window
        .with_webview(move |platform| {
            let mut completed = Some(completed);
            let handler = NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut success = Default::default();
                    let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                    // This callback runs on the WebView2 controller's UI thread.
                    unsafe {
                        args.IsSuccess(&mut success)?;
                        args.WebErrorStatus(&mut status)?;
                    }
                    if status != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED {
                        if let Some(completed) = completed.take() {
                            let result = if success.as_bool() {
                                Ok(())
                            } else {
                                Err(format!("打开本地工作台失败 (WebView2 {})", status.0))
                            };
                            let _ = completed.send(result);
                        }
                    }
                }
                Ok(())
            }));
            // with_webview runs on the UI thread which owns the controller.
            let result = unsafe {
                platform.controller().CoreWebView2().and_then(|webview| {
                    let mut token = 0;
                    webview.add_NavigationCompleted(&handler, &mut token)?;
                    if installed.send(token).is_err() {
                        webview.remove_NavigationCompleted(token)?;
                    }
                    Ok(())
                })
            };
            if let Err(err) = result {
                eprintln!("[savalet-desktop] 无法监听 WebView2 导航: {err}");
            }
        })
        .map_err(|err| format!("初始化工作台导航失败: {err}"))?;

    let token = tokio::time::timeout(Duration::from_secs(5), installation)
        .await
        .map_err(|_| "等待 WebView2 导航初始化超时".to_string())?
        .map_err(|_| "无法监听 WebView2 导航".to_string())?;
    let result = match window.navigate(target) {
        Ok(()) => tokio::time::timeout(Duration::from_secs(15), completion)
            .await
            .map_err(|_| "打开本地工作台超时".to_string())
            .and_then(|result| result.map_err(|_| "工作台导航中止".to_string()))
            .and_then(|result| result),
        Err(err) => Err(format!("打开本地工作台失败: {err}")),
    };
    let _ = window.with_webview(move |platform| unsafe {
        if let Ok(webview) = platform.controller().CoreWebView2() {
            let _ = webview.remove_NavigationCompleted(token);
        }
    });
    result
}

// Configuration is in logical pixels. Respect taskbars and display scaling before
// Tauri centers the window, including when the usual minimum no longer fits.
fn fit_axis(desired: &mut f64, minimum: &mut Option<f64>, pixels: u32, scale: f64) {
    if pixels == 0 || !scale.is_finite() || scale <= 0.0 {
        return;
    }
    let available = (f64::from(pixels) / scale).floor().max(1.0);
    let min = minimum.unwrap_or(1.0).min(available);
    *desired = desired.min(available - 32.0).max(min);
    *minimum = minimum.map(|_| min);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let runtime_state = Arc::new(DesktopRuntimeState {
        closing: AtomicBool::new(false),
        launching: AtomicBool::new(false),
        splash_url: OnceLock::new(),
        startup_error: Mutex::new(None),
        resources: Mutex::new(DesktopResources::default()),
    });
    let setup_state = Arc::clone(&runtime_state);

    let mut context = tauri::generate_context!();
    if !cfg!(feature = "packaged") {
        // A development instance must never wake up the installed copy, or vice versa.
        context.config_mut().identifier.push_str(".dev");
        #[cfg(windows)]
        updates::configure_dev(context.config_mut());
    }
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            shell::activate(app, shell::Target::Main, None);
        }))
        .manage(Arc::clone(&runtime_state));
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(target_os = "macos")]
    let builder =
        builder.invoke_handler(tauri::generate_handler![macos_titlebar::finish_titlebar_drag]);
    builder
        .setup(move |app| {
            #[cfg(windows)]
            app.manage(updates::Updates::new(app)?);
            // 显式选择确认可写的 WebView2 数据目录（优先 <repo>/.savalet/webview2），
            // 避免部分 Windows 环境下 AppData\Local ACL 限制触发 os error 5。
            if let Some(mut win_cfg) = app.config().app.windows.first().cloned() {
                if let Ok(Some(monitor)) = app.primary_monitor() {
                    let area = monitor.work_area().size;
                    let scale = monitor.scale_factor();
                    fit_axis(&mut win_cfg.width, &mut win_cfg.min_width, area.width, scale);
                    fit_axis(&mut win_cfg.height, &mut win_cfg.min_height, area.height, scale);
                }
                let mut builder = WebviewWindowBuilder::from_config(app.handle(), &win_cfg)?;
                #[cfg(target_os = "macos")]
                {
                    // Keep the NSWindow frame, continuous corners and native buttons.
                    // The workbench and splash share one 48 pt title bar.
                    builder = builder
                        .decorations(true)
                        .title_bar_style(tauri::TitleBarStyle::Overlay)
                        .hidden_title(true)
                        .traffic_light_position(tauri::LogicalPosition::new(16.0, 26.0))
                        .initialization_script(include_str!("macos_titlebar.js"));
                }
                let data = resolve_writable_webview_dir(app);
                shell::install(app, data.clone())?;
                if let Some(data_dir) = data {
                    builder = builder.data_directory(data_dir);
                }
                let navigation = Arc::clone(&setup_state);
                let handle = app.handle().clone();
                let page_load = Arc::clone(&setup_state);
                builder
                    // UI hint only. Suppress the browser menu even while the shell is loading.
                    .initialization_script(
                        r#"Object.defineProperty(window, "__SAVALET_WEBVIEW__", { value: true });
                           window.addEventListener("contextmenu", e => e.preventDefault(), true);"#,
                    )
                    .on_new_window(|url, _| {
                        if external::public_web_link(&url) {
                            tauri::async_runtime::spawn_blocking(move || external::open(&url));
                        }
                        tauri::webview::NewWindowResponse::Deny
                    })
                    .on_navigation(move |url| {
                        let is_splash = matches!(
                            (url.scheme(), url.host_str()),
                            ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
                        ) && matches!(url.path(), "" | "/" | "/index.html");
                        if !is_splash {
                            let shell = handle.state::<shell::Shell>();
                            let origin = shell.origin.lock().unwrap();
                            // Only navigate the privileged window to our current local workbench.
                            return origin.as_ref().is_some_and(|base| url.origin() == base.origin()
                                && url.path() == "/" && url.query().is_none());
                        }
                        let action = match url.query() {
                            Some("splash=retry") => "retry",
                            Some("splash=close") => "close",
                            _ => return true,
                        };
                        let mut source = url.clone();
                        source.set_query(None);
                        if navigation.splash_url.get() != Some(&source) {
                            return true;
                        }
                        if let Some(window) = handle.get_webview_window("main") {
                            let state = Arc::clone(&navigation);
                            tauri::async_runtime::spawn(async move {
                                if window.url().ok().as_ref() != Some(&source) {
                                    return;
                                }
                                if action == "close" {
                                    let _ = window.close();
                                } else {
                                    let can_retry = state.startup_error.lock().unwrap().is_some();
                                    if can_retry {
                                        launch_from_splash(window, state);
                                    }
                                }
                            });
                        }
                        false
                    })
                    .on_page_load(move |window, page| {
                        if page.event() != PageLoadEvent::Finished
                            || !matches!(
                                (page.url().scheme(), page.url().host_str()),
                                ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
                            )
                        {
                            return;
                        }
                        if page_load.splash_url.set(page.url().clone()).is_ok() {
                            launch_from_splash(window, Arc::clone(&page_load));
                        } else if page_load.splash_url.get() == Some(page.url()) {
                            if let Some(reason) = page_load.startup_error.lock().unwrap().as_deref() {
                                render_startup_error(&window, reason);
                            }
                        }
                    })
                    .build()?;
            }
            Ok(())
        })
        .on_window_event(move |window, event| {
            let app = window.app_handle();
            if window.label() == "main" && matches!(event, WindowEvent::Focused(true)) {
                shell::alerts::clear_unread(app);
            }
            match (window.label(), event) {
                #[cfg(windows)]
                ("main", WindowEvent::Resized(_) | WindowEvent::Focused(_)) => {
                    shell::sync_visibility(app);
                }
                ("main", WindowEvent::CloseRequested { api, .. }) => {
                    api.prevent_close();
                    shell::close_main(app);
                }
                ("companion", WindowEvent::CloseRequested { api, .. }) => {
                    api.prevent_close();
                    let _ = app.state::<shell::Shell>().dispatch(app, shell::Request::Hide);
                }
                ("companion", WindowEvent::Moved(_)) => shell::moved(app),
                _ => {}
            }
        })
        .build(context)
        .expect("启动 Savalet 桌面端失败")
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => shell::activate(app, shell::Target::Main, None),
            tauri::RunEvent::Exit => app.state::<Arc<DesktopRuntimeState>>().shutdown_all(),
            _ => {}
        });

    runtime_state.shutdown_all();
}

#[cfg(test)]
mod workbench_size_tests {
    use super::fit_axis;

    #[test]
    fn fits_laptop_work_area_without_enlarging_on_big_screens() {
        for (pixels, scale, expected, min) in [
            (720, 1.25, 544.0, 520.0),
            (810, 1.5, 520.0, 520.0),
            (1000, 2.0, 500.0, 500.0),
            (2160, 1.5, 900.0, 520.0),
            (0, 1.0, 900.0, 520.0),
        ] {
            let mut height = 900.0;
            let mut minimum = Some(520.0);
            fit_axis(&mut height, &mut minimum, pixels, scale);
            assert_eq!((height, minimum), (expected, Some(min)));
        }
    }
}
