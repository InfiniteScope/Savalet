use super::{Hotkey, Request, Shell, Target, activate};
use std::sync::atomic::Ordering::Relaxed;
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcut, GlobalShortcutExt, ShortcutState};

const LABEL: &str = "companion";
const PILL: (f64, f64) = (68., 44.);
const PANEL: (f64, f64) = (408., 484.);

#[derive(Debug, PartialEq)]
struct Rect {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
}

fn place(area: Rect, scale: f64, anchor: Option<(i32, i32)>, expanded: bool) -> Rect {
    let px = |n: f64| (n * scale).round() as i32;
    let axis = |origin: i32, span: u32, pill: f64, panel: f64, pos: Option<i32>, bottom: f64| {
        let span = span.min(i32::MAX as u32) as i32;
        let size = px(if expanded { panel } else { pill }).min(span).max(1);
        let pos = pos
            .map(|x| x.saturating_sub(origin))
            .unwrap_or(span - px(pill + bottom));
        let inset = px(4.).min(((span - size) / 2).max(0));
        let off = if expanded && pos > span / 2 {
            px(pill) - size
        } else {
            0
        };
        let desired = pos
            .saturating_add(off)
            .clamp(inset, (span - size - inset).max(inset));
        (origin.saturating_add(desired), size as u32)
    };
    let (x, w) = axis(area.x, area.w, PILL.0, PANEL.0, anchor.map(|p| p.0), 24.);
    let (y, h) = axis(area.y, area.h, PILL.1, PANEL.1, anchor.map(|p| p.1), 112.);
    Rect { x, y, w, h }
}

fn arrange(
    window: &WebviewWindow,
    anchor: Option<(i32, i32)>,
    expanded: bool,
) -> tauri::Result<()> {
    let monitor =
        anchor.and_then(|(x, y)| window.monitor_from_point(x.into(), y.into()).ok().flatten());
    let anchor = anchor.filter(|_| monitor.is_some());
    let Some(monitor) = monitor
        .or(window.primary_monitor()?)
        .or(window.current_monitor()?)
    else {
        return Ok(());
    };
    let area = monitor.work_area();
    let rect = place(
        Rect {
            x: area.position.x,
            y: area.position.y,
            w: area.size.width,
            h: area.size.height,
        },
        monitor.scale_factor(),
        anchor,
        expanded,
    );
    let target = PhysicalPosition::new(rect.x, rect.y);
    let size = PhysicalSize::new(rect.w, rect.h);
    if window.outer_position().ok() != Some(target) {
        window.set_position(target)?;
    }
    if window.inner_size().ok() != Some(size) {
        window.set_size(size)?;
    }
    Ok(())
}

fn key_name(key: Hotkey) -> Option<&'static str> {
    match (key, cfg!(target_os = "macos")) {
        (Hotkey::Off, _) => None,
        (Hotkey::Space, true) => Some("Command+Alt+Space"),
        (Hotkey::Space, false) => Some("Control+Alt+Space"),
        (Hotkey::J, true) => Some("Command+Alt+J"),
        (Hotkey::J, false) => Some("Control+Alt+J"),
    }
}

fn hide_panel(window: &WebviewWindow) -> tauri::Result<()> {
    super::hide_window(window)?;
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SW_HIDE, ShowWindow};
        // Same thread, same live HWND as show_panel below.
        unsafe {
            ShowWindow(window.hwnd()?.0, SW_HIDE);
        }
        super::tune_webview(window, false, true);
        Ok(())
    }
    #[cfg(not(windows))]
    Ok(())
}

fn show_panel(window: &WebviewWindow, expanded: bool) -> tauri::Result<()> {
    if !expanded && window.is_visible()? {
        // Relinquish focus to the previous window when closing a quick question.
        hide_panel(window)?;
    }
    window.set_focusable(expanded)?;
    if expanded {
        super::show_window(window)?;
        #[cfg(windows)]
        super::tune_webview(window, true, false);
        return window.set_focus();
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SW_SHOWNOACTIVATE, ShowWindow};
        // Tauri's show() issues SW_SHOW, which explicitly activates even a
        // WS_EX_NOACTIVATE window. Only the expanded editor may take focus.
        // SAFETY: dispatch runs on the GUI thread and owns a live webview.
        unsafe {
            ShowWindow(window.hwnd()?.0, SW_SHOWNOACTIVATE);
        }
        // A collapsed pill needs only its hit target, icon and drop handler.
        super::tune_webview(window, true, true);
    }
    #[cfg(not(windows))]
    super::show_window(window)?;
    Ok(())
}

impl Shell {
    pub(super) fn configure_hotkey(&self, app: &AppHandle) {
        let mut registered = self.registered.lock().unwrap_or_else(|e| e.into_inner());
        let desired = if self.enabled.load(Relaxed) {
            self.prefs().hotkey
        } else {
            Hotkey::Off
        };
        if *registered == Some(desired) {
            return;
        }
        if let Some(old) = registered.take().and_then(key_name) {
            let _ = app.global_shortcut().unregister(old);
        }
        let Some(key) = key_name(desired) else { return };
        // Do not start an OS shortcut listener for users who leave this plugin disabled.
        if app.try_state::<GlobalShortcut<tauri::Wry>>().is_none()
            && app
                .plugin(tauri_plugin_global_shortcut::Builder::new().build())
                .is_err()
        {
            return;
        }
        let bound = app.global_shortcut().on_shortcut(key, |app, _, event| {
            if event.state == ShortcutState::Pressed {
                let app = app.clone();
                let _ = app.clone().run_on_main_thread(move || {
                    let shell = app.state::<Shell>();
                    let focused = shell.expanded.load(Relaxed)
                        && app
                            .get_webview_window(LABEL)
                            .is_some_and(|w| w.is_focused().unwrap_or(false));
                    let _ = shell.dispatch(
                        &app,
                        if focused {
                            Request::Collapse
                        } else {
                            Request::Expand
                        },
                    );
                });
            }
        });
        if bound.is_ok() {
            *registered = Some(desired);
        }
    }

    fn ensure_window(&self, app: &AppHandle) -> Result<WebviewWindow, &'static str> {
        if let Some(window) = app.get_webview_window(LABEL) {
            return Ok(window);
        }
        let origin = self
            .origin
            .lock()
            .unwrap()
            .clone()
            .ok_or("WINDOW_UNAVAILABLE")?;
        let mut builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(origin.clone()))
            .title("Savalet · 随手记")
            .inner_size(PILL.0, PILL.1)
            .decorations(false)
            .resizable(false)
            .visible(false)
            .focused(false)
            .focusable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .shadow(false)
            .accept_first_mouse(true)
            // A dropped document is an HTML File. No native path is exposed.
            .disable_drag_drop_handler()
            .initialization_script(
                "Object.defineProperty(window,'__SAVALET_COMPANION__',{value:true});window.addEventListener('contextmenu',e=>e.preventDefault(),true);"
            )
            .on_navigation(move |url| url == &origin)
            .on_new_window(|url, _| {
                if crate::external::public_web_link(&url) {
                    tauri::async_runtime::spawn_blocking(move || crate::external::open(&url));
                }
                tauri::webview::NewWindowResponse::Deny
            });
        #[cfg(not(target_os = "macos"))]
        {
            builder = builder.transparent(true);
        }
        if let Some(dir) = &self.data_dir {
            builder = builder.data_directory(dir.clone());
        }
        builder.build().map_err(|e| {
            eprintln!("[savalet-desktop] Companion: {e}");
            "COMPANION_UNAVAILABLE"
        })
    }

    pub(super) fn set_enabled(
        &self,
        app: &AppHandle,
        enabled: bool,
        user_change: bool,
    ) -> Result<(), &'static str> {
        if !enabled {
            self.enabled.store(false, Relaxed);
            self.configure_hotkey(app);
            self.expanded.store(false, Relaxed);
            if let Some(window) = app.get_webview_window(LABEL) {
                let _ = hide_panel(&window);
                window.destroy().map_err(|_| "WINDOW_UNAVAILABLE")?;
            }
            return Ok(());
        }
        if user_change && self.prefs().hidden {
            self.persist(|p| p.hidden = false)?;
        }
        let prefs = self.prefs();
        if !prefs.hidden && app.get_webview_window(LABEL).is_none() {
            let window = self.ensure_window(app)?;
            arrange(&window, prefs.anchor, false).map_err(|_| "WINDOW_UNAVAILABLE")?;
            show_panel(&window, false).map_err(|_| "WINDOW_UNAVAILABLE")?;
        }
        self.enabled.store(true, Relaxed);
        self.configure_hotkey(app);
        Ok(())
    }

    pub(super) fn companion(&self, app: &AppHandle, request: Request) -> Result<(), &'static str> {
        if !self.enabled.load(Relaxed) {
            return Err("PLUGIN_DISABLED");
        }
        if let Request::Show { target, session_id } = request {
            if matches!(target, Target::Session)
                && !session_id.as_deref().is_some_and(|id| {
                    !id.is_empty()
                        && id.len() <= 128
                        && id
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || "-_".contains(c))
                })
            {
                return Err("INVALID_ARGUMENTS");
            }
            if self.expanded.load(Relaxed) {
                self.companion(app, Request::Collapse)?;
            }
            activate(app, target, session_id);
            return Ok(());
        }
        let window = self.ensure_window(app)?;
        let err = |_| "WINDOW_UNAVAILABLE";
        match request {
            Request::Hide => {
                hide_panel(&window).map_err(err)?;
                self.expanded.store(false, Relaxed);
                self.persist(|p| p.hidden = true)?;
            }
            Request::Drag if !self.expanded.load(Relaxed) => {
                window.start_dragging().map_err(err)?;
            }
            Request::Expand | Request::Reveal | Request::Collapse | Request::Reset => {
                let expanded = matches!(request, Request::Expand);
                let reset = matches!(request, Request::Reset);
                // A hidden capsule can be summoned as a shortcut-only panel.
                if matches!(request, Request::Collapse) && self.prefs().hidden {
                    self.expanded.store(false, Relaxed);
                    return hide_panel(&window).map_err(err);
                }
                if reset || (!expanded && self.prefs().hidden) {
                    self.persist(|p| {
                        p.hidden = false;
                        if reset {
                            p.anchor = None;
                        }
                    })?;
                }
                let anchor = self.prefs().anchor;
                self.expanded.store(expanded, Relaxed);
                arrange(&window, anchor, expanded).map_err(err)?;
                show_panel(&window, expanded).map_err(err)?;
            }
            _ => return Err("INVALID_ARGUMENTS"),
        }
        Ok(())
    }
}

// Save a settled position once, never write preferences on every pointer event.
pub(crate) fn moved(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if !shell.enabled.load(Relaxed) || shell.expanded.load(Relaxed) {
        return;
    }
    if shell.moves.fetch_add(1, Relaxed) != 0 {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut revision = 1;
        let state = app.state::<Shell>();
        // One task per drag, regardless of pointer sampling frequency.
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(280)).await;
            match state.moves.compare_exchange(revision, 0, Relaxed, Relaxed) {
                Ok(_) => break,
                Err(next) => revision = next,
            }
        }
        let _ = app.clone().run_on_main_thread(move || {
            let state = app.state::<Shell>();
            if state.expanded.load(Relaxed)
                || !state.enabled.load(Relaxed)
                || state.moves.load(Relaxed) != 0
            {
                return;
            }
            let Some(window) = app.get_webview_window(LABEL) else {
                return;
            };
            if !window.is_visible().unwrap_or(false) {
                return;
            }
            let Ok(p) = window.outer_position() else {
                return;
            };
            if state.prefs().anchor != Some((p.x, p.y)) {
                let _ = state.persist(|prefs| prefs.anchor = Some((p.x, p.y)));
                let _ = arrange(&window, Some((p.x, p.y)), false);
            }
            // A native drag may have activated the handle. Give keyboard focus back.
            #[cfg(windows)]
            if window.is_focused().unwrap_or(false) {
                let _ = show_panel(&window, false);
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn area() -> Rect {
        Rect {
            x: -1920,
            y: 0,
            w: 1920,
            h: 1040,
        }
    }

    #[test]
    fn panel_keeps_the_nearest_corner_on_a_second_monitor() {
        let pill = place(area(), 1.25, None, false);
        let pane = place(area(), 1.25, Some((pill.x, pill.y)), true);
        assert_eq!(pill.x + pill.w as i32, pane.x + pane.w as i32);
        assert_eq!(pill.y + pill.h as i32, pane.y + pane.h as i32);
        let left = place(area(), 1., Some((-1890, 45)), true);
        assert_eq!((left.x, left.y), (-1890, 45));
    }

    #[test]
    fn restored_panel_cannot_end_up_outside_the_work_area() {
        for anchor in [(i32::MAX, i32::MIN), (-5000, 2200), (0, 0), (-1700, 880)] {
            for expanded in [true, false] {
                let rect = place(area(), 2.5, Some(anchor), expanded);
                assert!(rect.x >= -1920 && rect.x + rect.w as i32 <= 0);
                assert!(rect.y >= 0 && rect.y + rect.h as i32 <= 1040);
            }
        }
    }
}
