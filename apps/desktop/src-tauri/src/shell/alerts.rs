//! Fixed, content-free notifications. The webview cannot supply a title, body or action.
use super::Shell;
use std::sync::atomic::Ordering::Relaxed;
use tauri::{AppHandle, Manager, WebviewWindow};

#[cfg(windows)]
mod popup;
#[cfg(windows)]
pub(super) use popup::dismiss as dismiss_popup;

fn needs_alert(test: bool, visible: bool, minimized: bool, focused: bool) -> bool {
    test || !visible || minimized || !focused
}

fn message(test: bool, quick: bool, english: bool) -> &'static str {
    match (test, quick, english) {
        (true, _, true) => "This is a test notification.",
        (true, _, false) => "这是一条测试提醒。",
        (_, true, true) => "Your quick reply is ready.",
        (_, true, false) => "快速提问已收到回复。",
        (_, _, true) => "Your reply is ready.",
        (_, _, false) => "回答已完成。",
    }
}

pub(crate) fn deliver(main: &WebviewWindow, action: &str) -> &'static str {
    let test = action == "test-attention";
    let quick = action == "companion-attention";
    let app = main.app_handle();
    let shell = app.state::<Shell>();
    if !test && shell.prefs().notify_on_complete == Some(false) {
        return "disabled";
    }
    let panel = quick.then(|| app.get_webview_window("companion")).flatten();
    if quick && (panel.is_none() || !shell.enabled.load(Relaxed)) {
        return "unavailable";
    }
    let source = panel.as_ref().unwrap_or(main);
    let visible = source.is_visible().unwrap_or(false);
    if !needs_alert(
        test,
        visible && (!quick || shell.expanded.load(Relaxed)),
        source.is_minimized().unwrap_or(false),
        source.is_focused().unwrap_or(false),
    ) {
        return "foreground";
    }
    let body = message(test, quick, shell.english.load(Relaxed));
    if !test && !quick {
        let app = app.clone();
        // A tray badge stays visible if the banner is silenced by the OS.
        let _ = main.run_on_main_thread(move || {
            if let Some(win) = app.get_webview_window("main") {
                if needs_alert(
                    false,
                    win.is_visible().unwrap_or(false),
                    win.is_minimized().unwrap_or(false),
                    win.is_focused().unwrap_or(false),
                ) {
                    mark_unread(&app, Some(body));
                }
            }
        });
    }
    let result = send(app, body, quick);
    // Retain the taskbar / dock indicator for quiet hours. A hidden window
    // has no taskbar entry, so that alone cannot cover minimize-to-tray.
    if visible && !test {
        let _ = source.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
    result
}

pub(crate) fn clear_unread(app: &AppHandle) {
    mark_unread(app, None);
}

fn mark_unread(app: &AppHandle, body: Option<&str>) {
    if app.state::<Shell>().unread.swap(body.is_some(), Relaxed) == body.is_some() {
        return;
    }
    if let Some(tray) = app.tray_by_id("savalet") {
        let tip = body
            .map(|label| format!("Savalet · {label}"))
            .unwrap_or_else(|| "Savalet".into());
        let _ = tray.set_tooltip(Some(tip));
        if let Some(icon) = app.default_window_icon() {
            let image = if body.is_some() {
                badged(icon)
            } else {
                icon.clone().to_owned()
            };
            let _ = tray.set_icon(Some(image));
        }
    }
}

fn badged(icon: &tauri::image::Image<'_>) -> tauri::image::Image<'static> {
    let mut pixels = icon.rgba().to_vec();
    let width = icon.width() as usize;
    let radius = (width.min(icon.height() as usize) / 5).max(1);
    for (i, pixel) in pixels.chunks_exact_mut(4).enumerate() {
        let dx = (i % width).abs_diff(width - radius);
        let dy = (i / width).abs_diff(radius);
        let d2 = dx * dx + dy * dy;
        if d2 <= radius * radius {
            pixel.copy_from_slice(if d2 * 16 <= 9 * radius * radius {
                &[0, 136, 118, 255]
            } else {
                &[255, 255, 255, 255]
            });
        }
    }
    tauri::image::Image::new_owned(pixels, icon.width(), icon.height())
}

#[cfg(windows)]
fn send(app: &AppHandle, body: &'static str, quick: bool) -> &'static str {
    let handle = app.clone();
    let open = move || {
        let app = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if quick
                && app
                    .state::<Shell>()
                    .dispatch(&app, super::Request::Expand)
                    .is_ok()
            {
                if let Some(panel) = app.get_webview_window("companion") {
                    let _ = super::notify(&panel, serde_json::json!({"action":"quick"}));
                    return;
                }
            }
            super::activate(&app, super::Target::Main, None);
        });
    };
    if app.state::<Shell>().prefs().notification_style == super::NotificationStyle::Popup {
        return popup::show(app, body, open);
    }
    // Tray balloons get an OS-generated identity per executable path. Prefer
    // our registered Start menu identity even when running from a checkout.
    let id = notification_id(&app.config().identifier);
    if !cfg!(feature = "packaged") && !registered(id) {
        return windows_tray(app, body);
    }
    let delivery = windows_toast(id, body, open);
    if delivery == "unavailable" {
        windows_tray(app, body)
    } else {
        delivery
    }
}

// The dev runtime appends ".dev" for single-instance isolation. Only the
// notification sender maps back to the registered Start menu shortcut.
#[cfg(windows)]
fn notification_id(runtime_id: &str) -> &str {
    runtime_id.strip_suffix(".dev").unwrap_or(runtime_id)
}

#[cfg(windows)]
fn registered(id: &str) -> bool {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize},
        UI::Shell::SHParseDisplayName,
    };
    let name: Vec<u16> = format!("shell:AppsFolder\\{id}\0").encode_utf16().collect();
    let mut item = null_mut();
    // SAFETY: this is a fixed app ID from tauri.conf.json. Balance every
    // successful COM init on this worker, including S_FALSE, and free the PIDL.
    unsafe {
        let init = CoInitializeEx(null(), COINIT_MULTITHREADED as u32);
        let result = SHParseDisplayName(name.as_ptr(), null_mut(), &mut item, 0, null_mut());
        let exists = result >= 0 && !item.is_null();
        CoTaskMemFree(item.cast());
        if init >= 0 {
            CoUninitialize();
        }
        exists
    }
}

#[cfg(windows)]
fn windows_toast(id: &str, body: &'static str, open: impl Fn() + Send + 'static) -> &'static str {
    use tauri_winrt_notification::Toast;
    use windows::UI::Notifications::{NotificationSetting, ToastNotificationManager};

    let setting = ToastNotificationManager::CreateToastNotifierWithId(&id.into())
        .and_then(|notifier| notifier.Setting());
    if setting.is_ok_and(|value| value != NotificationSetting::Enabled) {
        return "blocked";
    }
    let toast = Toast::new(id)
        .title("Savalet")
        .text1(body)
        .on_activated(move |_| {
            open();
            Ok(())
        });
    if toast.show().is_ok() {
        "sent"
    } else {
        "unavailable"
    }
}

#[cfg(windows)]
fn windows_tray<R: tauri::Runtime>(app: &AppHandle<R>, body: &'static str) -> &'static str {
    if let Some(icon) = app.tray_by_id("savalet") {
        if icon
            .with_inner_tray_icon(move |tray| tray_alert(tray.window_handle(), body))
            .unwrap_or(false)
        {
            return "sent";
        }
    }
    if crate::sidecar::low_integrity() {
        "restricted"
    } else {
        "unavailable"
    }
}

#[cfg(windows)]
fn tray_alert(hwnd: windows_sys::Win32::Foundation::HWND, body: &str) -> bool {
    use windows_sys::Win32::UI::Shell::{
        NIF_INFO, NIIF_INFO, NIIF_RESPECT_QUIET_TIME, NIM_MODIFY, NOTIFYICONDATAW,
        Shell_NotifyIconW,
    };
    let mut info = NOTIFYICONDATAW {
        cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uFlags: NIF_INFO,
        dwInfoFlags: NIIF_INFO | NIIF_RESPECT_QUIET_TIME,
        ..Default::default()
    };
    for (dst, value) in info.szInfoTitle.iter_mut().zip("Savalet".encode_utf16()) {
        *dst = value;
    }
    for (dst, value) in info.szInfo.iter_mut().zip(body.encode_utf16()) {
        *dst = value;
    }
    // tray-icon uses a dedicated HWND and a private serial starting at 1.
    // Only Savalet's single tray icon can match that handle. NIM_MODIFY never
    // creates an icon. Stop on first success to avoid duplicate deliveries.
    (1..=8).any(|serial| {
        info.uID = serial;
        // SAFETY: called on the tray owner thread while the tray and HWND are
        // alive. The strings are fixed, shorter than their zero-filled buffers.
        unsafe { Shell_NotifyIconW(NIM_MODIFY, &info) != 0 }
    })
}

#[cfg(unix)]
fn send(_app: &AppHandle, body: &str, _quick: bool) -> &'static str {
    #[cfg(target_os = "macos")]
    {
        let _ = notify_rust::set_application(_app.config().identifier.as_str());
    }
    let result = notify_rust::Notification::new()
        .appname("Savalet")
        .summary("Savalet")
        .body(body)
        .show();
    if result.is_ok() {
        "sent"
    } else {
        "unavailable"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_visible_focused_window_suppresses_an_automatic_alert() {
        assert!(!needs_alert(false, true, false, true));
        assert!(needs_alert(false, true, false, false));
        assert!(needs_alert(false, true, true, true));
        assert!(needs_alert(false, false, false, true));
        assert!(needs_alert(true, true, false, true));
    }

    #[test]
    fn alerts_use_fixed_localized_copy() {
        assert_eq!(message(false, false, true), "Your reply is ready.");
        assert_eq!(message(false, true, false), "快速提问已收到回复。");
        assert_eq!(message(true, false, false), "这是一条测试提醒。");
    }

    #[test]
    fn unread_badge_leaves_the_original_icon_untouched() {
        let original = tauri::image::Image::new_owned(vec![0; 16 * 16 * 4], 16, 16);
        let badge = badged(&original);
        assert_eq!(original.rgba(), vec![0; 16 * 16 * 4]);
        assert_eq!(&badge.rgba()[..32], &[0; 32]);
        let center = (3 * 16 + 13) * 4;
        assert_eq!(&badge.rgba()[center..center + 4], &[0, 136, 118, 255]);
    }

    #[cfg(windows)]
    #[test]
    fn development_and_installed_builds_resolve_the_same_notification_sender() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let id = config["identifier"].as_str().unwrap();
        assert_eq!(notification_id(id), id);
        assert_eq!(notification_id(&format!("{id}.dev")), id);
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "Uses an isolated hidden WebView2 and shows a real completion popup"]
    fn windows_background_completion() {
        use crate::shell::{NotificationStyle, Preferences, shell_at};
        use std::sync::mpsc;
        use std::time::Duration;

        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("desktop.json");
        let webview = tmp.path().join("webview");
        Preferences {
            notification_style: NotificationStyle::Popup,
            notify_on_complete: Some(true),
            ..Preferences::default()
        }
        .save(&path)
        .unwrap();
        let (tx, rx) = mpsc::channel();
        let mut context = tauri::generate_context!();
        context
            .config_mut()
            .identifier
            .push_str(".notification-test");
        let app = tauri::Builder::default()
            .any_thread()
            .manage(shell_at(path, Some(webview.clone())))
            .setup(move |app| {
                let window =
                    tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                        .data_directory(webview)
                        .visible(false)
                        .focused(false)
                        .build()?;
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let result = deliver(&window, "attention");
                    let _ = tx.send((result, window.is_visible().ok()));
                    std::thread::sleep(Duration::from_millis(6800));
                    handle.exit(0);
                });
                Ok(())
            })
            .build(context)
            .unwrap();
        assert_eq!(app.run_return(|_, _| {}), 0);
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(1)).unwrap(),
            ("popup", Some(false))
        );
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "Sends one real Windows test alert with a temporary tray icon"]
    fn windows_test_notification() {
        let app = tauri::test::mock_app();
        let _icon = tauri::tray::TrayIconBuilder::with_id("savalet")
            .icon(tauri::image::Image::new_owned(
                vec![96; 16 * 16 * 4],
                16,
                16,
            ))
            .tooltip("Savalet")
            .build(&app)
            .unwrap();
        let status = windows_tray(app.handle(), message(true, false, false));
        assert_eq!(status, "sent");
        std::thread::sleep(std::time::Duration::from_secs(3));
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "Requires the installed Windows shortcut and sends one test toast"]
    fn windows_installed_notification() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let runtime = format!("{}.dev", config["identifier"].as_str().unwrap());
        let id = notification_id(&runtime);
        assert!(
            registered(id),
            "Windows has no Savalet Start menu registration"
        );
        assert!(!registered(
            "io.infinitescope.savalet.missing-test-identity"
        ));
        let status = windows_toast(id, message(true, false, false), || {});
        assert_eq!(status, "sent");
        std::thread::sleep(std::time::Duration::from_secs(3));
    }
}
