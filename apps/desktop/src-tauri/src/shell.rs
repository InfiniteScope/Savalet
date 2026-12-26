//! Native-only preferences and window lifecycle. The web UI never receives a
//! bridge token or a path to the settings file. macOS title bar gestures are
//! handled separately and have no access to shell preferences.
pub(crate) mod alerts;
mod companion;
pub(crate) use companion::moved;
mod tray;

use crate::{DesktopRuntimeState, resolve_repo_root};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Manager, WebviewWindow};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CloseMode {
    #[default]
    Ask,
    Tray,
    Exit,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Hotkey {
    #[default]
    Space,
    J,
    Off,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationStyle {
    #[default]
    System,
    Popup,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FontScale {
    Sm,
    Md,
    Lg,
    Xl,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default)]
struct Preferences {
    close_mode: CloseMode,
    hotkey: Hotkey,
    // None retains an existing webview choice until the first native save.
    notify_on_complete: Option<bool>,
    font_scale: Option<FontScale>,
    notification_style: NotificationStyle,
    hidden: bool,
    // Physical pixels so that a removed display or a scale change can be detected.
    anchor: Option<(i32, i32)>,
}

impl Preferences {
    fn load(path: &Path) -> Self {
        std::fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        let result = (|| {
            file.write_all(&serde_json::to_vec(self)?)?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&tmp, path)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(tmp);
        }
        result
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Target {
    Main,
    NewChat,
    Search,
    Discovery,
    Settings,
    Models,
    Plugins,
    Session,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Connect {
        enabled: bool,
        dark: bool,
        english: bool,
    },
    Plugin {
        enabled: bool,
    },
    Status,
    Preferences {
        close_mode: Option<CloseMode>,
        hotkey: Option<Hotkey>,
        notify_on_complete: Option<bool>,
        font_scale: Option<FontScale>,
        notification_style: Option<NotificationStyle>,
    },
    Decide {
        decision: CloseMode,
        remember: bool,
    },
    Show {
        target: Target,
        session_id: Option<String>,
    },
    Reveal,
    Hide,
    Expand,
    Collapse,
    Drag,
    Reset,
}

pub struct Shell {
    path: PathBuf,
    data_dir: Option<PathBuf>,
    preferences: Mutex<Preferences>,
    pub(super) origin: Mutex<Option<tauri::Url>>,
    menu: OnceLock<tray::Tray>,
    unread: AtomicBool,
    ready: AtomicBool,
    #[cfg(windows)]
    background: AtomicBool,
    asking: AtomicBool,
    english: AtomicBool,
    dark: AtomicBool,
    enabled: AtomicBool,
    expanded: AtomicBool,
    moves: std::sync::atomic::AtomicU64,
    registered: Mutex<Option<Hotkey>>,
}

fn effective_mode(mode: CloseMode, ready: bool, can_restore: bool) -> CloseMode {
    if ready && can_restore {
        mode
    } else {
        CloseMode::Exit
    }
}

pub fn install(app: &tauri::App, data_dir: Option<PathBuf>) -> tauri::Result<()> {
    let mut root = app.path().app_local_data_dir()?;
    if !cfg!(feature = "packaged") {
        if let Ok(repo) = resolve_repo_root() {
            root = repo.join(".savalet");
        }
    }
    let path = root.join("desktop.json");
    app.manage(shell_at(path, data_dir));
    match tray::Tray::create(app.handle()) {
        Ok(menu) => {
            let _ = app.state::<Shell>().menu.set(menu);
        }
        Err(err) => eprintln!("[savalet-desktop] Tray unavailable: {err}"),
    }
    Ok(())
}

fn shell_at(path: PathBuf, data_dir: Option<PathBuf>) -> Shell {
    Shell {
        preferences: Mutex::new(Preferences::load(&path)),
        path,
        data_dir,
        origin: Mutex::new(None),
        menu: OnceLock::new(),
        unread: AtomicBool::new(false),
        ready: AtomicBool::new(false),
        #[cfg(windows)]
        background: AtomicBool::new(false),
        asking: AtomicBool::new(false),
        english: AtomicBool::new(false),
        dark: AtomicBool::new(false),
        enabled: AtomicBool::new(false),
        expanded: AtomicBool::new(false),
        moves: std::sync::atomic::AtomicU64::new(0),
        registered: Mutex::default(),
    }
}

fn notify(window: &WebviewWindow, data: Value) -> tauri::Result<()> {
    window.eval(format!(
        "window.dispatchEvent(new CustomEvent('savalet:shell',{{detail:{data}}}))"
    ))
}

// On Linux tao queues visibility changes for a later event-loop iteration,
// but focus and the bridge snapshot consult GTK immediately. These calls
// already run on the UI thread. Make the change before either can observe it.
fn show_window(window: &WebviewWindow) -> tauri::Result<()> {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::WidgetExt;
        window.gtk_window()?.show_all();
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    window.show()
}

fn hide_window(window: &WebviewWindow) -> tauri::Result<()> {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::WidgetExt;
        window.gtk_window()?.hide();
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    window.hide()
}

// Hiding the parent HWND alone leaves document.hidden false in WebView2.
// Keep scripts and streams alive, while letting WebView2 stop drawing and
// reclaim caches. Restore normal memory priority before returning to work.
#[cfg(windows)]
pub fn sync_visibility(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let shell = app.state::<Shell>();
    let hidden = window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(true);
    if shell.background.swap(hidden, Relaxed) == hidden {
        return;
    }
    tune_webview(&window, !hidden, hidden);
}

#[cfg(windows)]
fn tune_webview(window: &WebviewWindow, visible: bool, low_memory: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2_19,
    };
    use windows_core::Interface;

    // The callback always executes on the thread that owns the controller.
    let _ = window.with_webview(move |platform| unsafe {
        let controller = platform.controller();
        let _ = controller.SetIsVisible(visible);
        if let Ok(view) = controller
            .CoreWebView2()
            .and_then(|v| v.cast::<ICoreWebView2_19>())
        {
            let level = if low_memory {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            };
            let _ = view.SetMemoryUsageTargetLevel(level);
        }
    });
}

pub fn activate(app: &AppHandle, target: Target, session_id: Option<String>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    let _ = show_window(&window);
    #[cfg(windows)]
    sync_visibility(app);
    let _ = window.set_focus();
    if !matches!(target, Target::Main) {
        let _ = notify(
            &window,
            json!({"action":"open","target":target,"session_id":session_id}),
        );
    }
}

pub fn quit(app: &AppHandle) {
    let state = Arc::clone(&app.state::<Arc<DesktopRuntimeState>>());
    if state
        .closing
        .swap(true, std::sync::atomic::Ordering::AcqRel)
    {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Let the bridge return its final reply before stopping the server.
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let _ = tokio::task::spawn_blocking(move || state.shutdown_all()).await;
        app.exit(0);
    });
}

pub fn close_main(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    match effective_mode(
        shell.prefs().close_mode,
        shell.ready.load(Relaxed),
        shell.menu.get().is_some(),
    ) {
        CloseMode::Exit => quit(app),
        CloseMode::Tray => {
            if hide_window(&window).is_err() {
                let _ = window.minimize();
            }
            #[cfg(windows)]
            sync_visibility(app);
        }
        CloseMode::Ask => {
            shell.asking.store(true, Relaxed);
            // Repeated close requests just bring the same, cancellable dialog forward.
            activate(app, Target::Main, None);
            if notify(&window, json!({"action":"closing"})).is_err() {
                shell.asking.store(false, Relaxed);
            }
        }
    }
}

impl Shell {
    fn prefs(&self) -> Preferences {
        self.preferences
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn persist(&self, change: impl FnOnce(&mut Preferences)) -> Result<(), &'static str> {
        let mut guard = self.preferences.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = guard.clone();
        change(&mut next);
        next.save(&self.path)
            .map_err(|_| "DESKTOP_PREFERENCES_FAILED")?;
        *guard = next;
        Ok(())
    }

    fn snapshot(&self, app: &AppHandle) -> Value {
        let preferences = self.prefs();
        let visible = app
            .get_webview_window("companion")
            .is_some_and(|w| w.is_visible().unwrap_or(false));
        json!({
            "close_mode": preferences.close_mode, "tray_available": self.menu.get().is_some(),
            "hotkey": preferences.hotkey,
            "notify_on_complete": preferences.notify_on_complete,
            "font_scale": preferences.font_scale,
            "notification_style": cfg!(windows).then_some(preferences.notification_style),
            "hotkey_active": self.registered.lock().unwrap_or_else(|e| e.into_inner()).is_some(),
            "companion_enabled": self.enabled.load(Relaxed),
            "companion_visible": visible, "expanded": self.expanded.load(Relaxed),
            "english": self.english.load(Relaxed), "dark": self.dark.load(Relaxed),
            "mac": cfg!(target_os = "macos"), "asking": self.asking.load(Relaxed)
        })
    }

    fn changed(&self, app: &AppHandle) -> Value {
        let state = self.snapshot(app);
        if let Some(menu) = self.menu.get() {
            menu.update(
                self.english.load(Relaxed),
                self.enabled.load(Relaxed),
                state["companion_visible"] == true,
            );
        }
        let event = json!({"action":"changed","state":state});
        for label in ["main", "companion"] {
            if let Some(window) = app.get_webview_window(label) {
                let _ = notify(&window, event.clone());
            }
        }
        state
    }

    // All window changes are serialized on Tauri's UI thread.
    pub fn dispatch(&self, app: &AppHandle, request: Request) -> Result<Value, &'static str> {
        match request {
            Request::Connect {
                enabled,
                dark,
                english,
            } => {
                self.english.store(english, Relaxed);
                self.dark.store(dark, Relaxed);
                self.ready.store(true, Relaxed);
                // Startup remains usable if the optional companion cannot be created.
                if self.set_enabled(app, enabled, false).is_err() {
                    eprintln!("[savalet-desktop] Cannot restore the companion window");
                }
            }
            Request::Plugin { enabled } => self.set_enabled(app, enabled, true)?,
            Request::Status => return Ok(self.snapshot(app)),
            Request::Preferences {
                close_mode,
                hotkey,
                notify_on_complete,
                font_scale,
                notification_style,
            } => {
                if notification_style.is_some() && !cfg!(windows) {
                    return Err("NOTIFICATION_STYLE_UNAVAILABLE");
                }
                if close_mode == Some(CloseMode::Tray) && self.menu.get().is_none() {
                    return Err("TRAY_UNAVAILABLE");
                }
                self.persist(|prefs| {
                    if let Some(mode) = close_mode {
                        prefs.close_mode = mode;
                    }
                    if let Some(key) = hotkey {
                        prefs.hotkey = key;
                    }
                    if let Some(enabled) = notify_on_complete {
                        prefs.notify_on_complete = Some(enabled);
                    }
                    if let Some(scale) = font_scale {
                        prefs.font_scale = Some(scale);
                    }
                    if let Some(style) = notification_style {
                        prefs.notification_style = style;
                    }
                })?;
                #[cfg(windows)]
                if notify_on_complete == Some(false)
                    || notification_style == Some(NotificationStyle::System)
                {
                    alerts::dismiss_popup();
                }
                if hotkey.is_some() {
                    self.configure_hotkey(app);
                }
            }
            Request::Decide { decision, remember } => {
                if !self.asking.load(Relaxed) {
                    return Err("CLOSE_NOT_PENDING");
                }
                if remember && decision != CloseMode::Ask {
                    self.persist(|p| p.close_mode = decision)?;
                }
                match decision {
                    CloseMode::Ask => {}
                    CloseMode::Exit => quit(app),
                    CloseMode::Tray => {
                        let main = app.get_webview_window("main").ok_or("WINDOW_UNAVAILABLE")?;
                        hide_window(&main).map_err(|_| "WINDOW_UNAVAILABLE")?;
                        #[cfg(windows)]
                        sync_visibility(app);
                    }
                }
                self.asking.store(false, Relaxed);
            }
            request => self.companion(app, request)?,
        }
        Ok(self.changed(app))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_mode_never_strands_a_hidden_workbench() {
        for mode in [CloseMode::Ask, CloseMode::Tray, CloseMode::Exit] {
            assert_eq!(effective_mode(mode, false, true), CloseMode::Exit);
            assert_eq!(effective_mode(mode, true, false), CloseMode::Exit);
            assert_eq!(effective_mode(mode, true, true), mode);
        }
        assert_eq!(Preferences::default().close_mode, CloseMode::Ask);
    }

    #[test]
    fn settings_survive_a_restart_and_invalid_files_fall_back_to_ask() {
        let dir = std::env::temp_dir().join(format!("savalet-shell-{}", uuid::Uuid::new_v4()));
        let path = dir.join("desktop.json");
        let mut prefs = Preferences {
            close_mode: CloseMode::Tray,
            ..Default::default()
        };
        prefs.save(&path).unwrap();
        assert_eq!(Preferences::load(&path).close_mode, CloseMode::Tray);
        assert_eq!(Preferences::load(&path).notify_on_complete, None);
        assert_eq!(Preferences::load(&path).font_scale, None);
        for scale in [FontScale::Sm, FontScale::Md, FontScale::Lg, FontScale::Xl] {
            prefs.font_scale = Some(scale);
            prefs.save(&path).unwrap();
            assert_eq!(Preferences::load(&path).font_scale, Some(scale));
        }
        assert_eq!(
            Preferences::load(&path).notification_style,
            NotificationStyle::System
        );
        prefs.notification_style = NotificationStyle::Popup;
        for value in [true, false] {
            prefs.notify_on_complete = Some(value);
            prefs.save(&path).unwrap();
            assert_eq!(Preferences::load(&path).notify_on_complete, Some(value));
            assert_eq!(
                Preferences::load(&path).notification_style,
                NotificationStyle::Popup
            );
        }
        prefs.close_mode = CloseMode::Exit;
        prefs.save(&path).unwrap();
        assert_eq!(Preferences::load(&path).close_mode, CloseMode::Exit);
        std::fs::write(&path, b"{").unwrap();
        assert_eq!(Preferences::load(&path).close_mode, CloseMode::Ask);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn strict_shell_actions_never_accept_arbitrary_urls_or_key_combinations() {
        for bad in [
            json!({"action":"show","target":"file:///secret"}),
            json!({"action":"preferences","hotkey":"Alt+F4"}),
            json!({"action":"preferences","notification_style":"both"}),
            json!({"action":"preferences","font_scale":"large"}),
            json!({"action":"decide","decision":"delete","remember":true}),
        ] {
            assert!(serde_json::from_value::<Request>(bad).is_err());
        }
    }
}
