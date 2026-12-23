//! Optional Windows reminder. One short-lived, non-activating native window,
//! no WebView, polling or background worker. All HWNDs stay on the UI thread.
use super::Shell;
use crate::shell::NotificationStyle;
use std::{
    cell::RefCell,
    ptr::{null, null_mut},
    sync::{OnceLock, atomic::Ordering::Relaxed, mpsc},
    time::Duration,
};
use tauri::{AppHandle, Manager};
use windows_sys::{
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
        Graphics::Gdi::*,
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Shell::{QUNS_ACCEPTS_NOTIFICATIONS, SHQueryUserNotificationState},
            WindowsAndMessaging::*,
        },
    },
    core::w,
};

const CLASS: *const u16 = w!("Savalet.CompletionReminder");
const LIFETIME: u32 = 6500;

struct Notice {
    hwnd: HWND,
    body: &'static str,
    dark: bool,
    scale: f64,
    open: Box<dyn FnOnce()>,
}
thread_local! {
    static CURRENT: RefCell<Option<Notice>> = const { RefCell::new(None) };
}

pub(crate) fn dismiss() {
    let old = CURRENT.take();
    if let Some(old) = old {
        // SAFETY: only this thread creates and owns the registered window.
        unsafe {
            DestroyWindow(old.hwnd);
        }
    }
}

pub(super) fn show(
    app: &AppHandle,
    body: &'static str,
    open: impl FnOnce() + Send + 'static,
) -> &'static str {
    let handle = app.clone();
    let (tx, rx) = mpsc::sync_channel(1);
    let result = app.run_on_main_thread(move || {
        let shell = handle.state::<Shell>();
        let prefs = shell.prefs();
        let result = if prefs.notification_style != NotificationStyle::Popup
            || prefs.notify_on_complete == Some(false)
        {
            "disabled"
        } else if let Ok(Some(monitor)) = handle.primary_monitor() {
            let area = monitor.work_area();
            display(
                body,
                shell.dark.load(Relaxed),
                monitor.scale_factor(),
                (
                    area.position.x,
                    area.position.y,
                    area.size.width as i32,
                    area.size.height as i32,
                ),
                Box::new(open),
            )
        } else {
            "unavailable"
        };
        let _ = tx.send(result);
    });
    if result.is_err() {
        return "unavailable";
    }
    rx.recv_timeout(Duration::from_secs(3))
        .unwrap_or("unavailable")
}

fn display(
    body: &'static str,
    dark: bool,
    scale: f64,
    (x, y, w, h): (i32, i32, i32, i32),
    open: Box<dyn FnOnce()>,
) -> &'static str {
    static REGISTERED: OnceLock<bool> = OnceLock::new();
    let px = |v: i32| (v as f64 * scale).round() as i32;
    let width = px(328).min(w);
    let height = px(84).min(h);
    let left = x + (w - width - px(18)).max(0);
    let top = y + (h - height - px(18)).max(0);
    let title: Vec<u16> = format!("Savalet · {body}\0").encode_utf16().collect();
    // SAFETY: all string buffers live through their calls. The window class
    // and procedure live for this process. The OS owns a successful region.
    unsafe {
        let mut state = 0;
        if SHQueryUserNotificationState(&mut state) < 0 {
            return "unavailable";
        }
        if state != QUNS_ACCEPTS_NOTIFICATIONS {
            return "quiet";
        }
        let module = GetModuleHandleW(null());
        if !*REGISTERED.get_or_init(|| {
            RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(window_proc),
                hInstance: module,
                hCursor: LoadCursorW(null_mut(), IDC_HAND),
                lpszClassName: CLASS,
                ..Default::default()
            }) != 0
        }) {
            return "unavailable";
        }
        dismiss();
        let hwnd = CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            CLASS,
            title.as_ptr(),
            WS_POPUP,
            left,
            top,
            width,
            height,
            null_mut(),
            null_mut(),
            module,
            null(),
        );
        if hwnd.is_null() {
            return "unavailable";
        }
        let region = CreateRoundRectRgn(0, 0, width + 1, height + 1, px(22), px(22));
        if !region.is_null() && SetWindowRgn(hwnd, region, 0) == 0 {
            DeleteObject(region);
        }
        CURRENT.set(Some(Notice {
            hwnd,
            body,
            dark,
            scale,
            open,
        }));
        if SetTimer(hwnd, 1, LIFETIME, None) == 0 {
            dismiss();
            return "unavailable";
        }
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        UpdateWindow(hwnd);
        if IsWindowVisible(hwnd) == 0 {
            dismiss();
            return "unavailable";
        }
    }
    "popup"
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    let current = CURRENT.with_borrow(|v| {
        v.as_ref()
            .filter(|n| n.hwnd == hwnd)
            .map(|n| (n.scale, n.dark, n.body))
    });
    // SAFETY: the OS supplied this window. Do not hold a RefCell borrow
    // across re-entrant calls, e.g. DestroyWindow sends WM_NCDESTROY.
    unsafe {
        if let Some((scale, dark, body)) = current {
            match msg {
                WM_MOUSEACTIVATE => return MA_NOACTIVATE as LRESULT,
                WM_PAINT => {
                    paint(hwnd, scale, dark, body);
                    return 0;
                }
                WM_TIMER | WM_CLOSE | WM_LBUTTONUP => {
                    let mut rect = RECT::default();
                    GetClientRect(hwnd, &mut rect);
                    let activate = msg == WM_LBUTTONUP
                        && (l as i16 as i32) < rect.right - (44.0 * scale) as i32;
                    if let Some(notice) = CURRENT.take() {
                        DestroyWindow(hwnd);
                        if activate {
                            (notice.open)();
                        }
                    }
                    return 0;
                }
                WM_NCDESTROY => {
                    CURRENT.take();
                }
                _ => {}
            }
        }
        DefWindowProcW(hwnd, msg, w, l)
    }
}

fn paint(hwnd: HWND, scale: f64, dark: bool, body: &str) {
    let px = |v: i32| (v as f64 * scale).round() as i32;
    let (paper, text, accent, edge) = if dark {
        (0x292625, 0xf8f6f4, 0xc3d47d, 0x504947)
    } else {
        (0xffffff, 0x2b2721, 0x645f08, 0xdedbd7)
    };
    // SAFETY: paint only during WM_PAINT. Brushes are removed after filling,
    // fonts after restoring the original object. Colors use COLORREF (BGR).
    unsafe {
        let mut state = PAINTSTRUCT::default();
        let dc = BeginPaint(hwnd, &mut state);
        if dc.is_null() {
            return;
        }
        let mut area = RECT::default();
        GetClientRect(hwnd, &mut area);
        let fill = |rect: RECT, color| {
            let brush = CreateSolidBrush(color);
            FillRect(dc, &rect, brush);
            DeleteObject(brush);
        };
        fill(area, edge);
        fill(
            RECT {
                left: 1,
                top: 1,
                right: area.right - 1,
                bottom: area.bottom - 1,
            },
            paper,
        );
        fill(
            RECT {
                left: px(16),
                top: px(20),
                right: px(19),
                bottom: px(64),
            },
            accent,
        );
        SetBkMode(dc, TRANSPARENT as i32);
        let line = |value: &str, left, top, right, size, weight, color| {
            let font = CreateFontW(
                -px(size),
                0,
                0,
                0,
                weight,
                0,
                0,
                0,
                DEFAULT_CHARSET as u32,
                0,
                0,
                CLEARTYPE_QUALITY as u32,
                0,
                w!("Segoe UI"),
            );
            let old = SelectObject(dc, font);
            SetTextColor(dc, color);
            let mut rect = RECT {
                left,
                top,
                right,
                bottom: top + px(24),
            };
            let label = value.encode_utf16().collect::<Vec<_>>();
            DrawTextW(
                dc,
                label.as_ptr(),
                label.len() as i32,
                &mut rect,
                DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX,
            );
            SelectObject(dc, old);
            DeleteObject(font);
        };
        line(
            "Savalet",
            px(31),
            px(15),
            area.right - px(45),
            15,
            600,
            accent,
        );
        line(body, px(31), px(43), area.right - px(45), 14, 400, text);
        line("×", area.right - px(30), px(13), area.right, 20, 400, text);
        EndPaint(hwnd, &state);
    }
}

#[cfg(test)]
#[test]
#[ignore = "Shows one non-activating popup on an interactive Windows desktop"]
fn windows_visible_popup() {
    use std::time::Instant;
    use windows_sys::Win32::Foundation::POINT;
    // SAFETY: this thread owns the test window and its message loop, and
    // samples only our fixed accent stripe, never another window's contents.
    unsafe {
        let monitor = MonitorFromPoint(POINT::default(), MONITOR_DEFAULTTOPRIMARY);
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        assert_ne!(GetMonitorInfoW(monitor, &mut info), 0);
        let area = info.rcWork;
        let status = display(
            super::message(true, false, false),
            false,
            1.0,
            (
                area.left,
                area.top,
                area.right - area.left,
                area.bottom - area.top,
            ),
            Box::new(|| {}),
        );
        assert_eq!(status, "popup");
        let hwnd = CURRENT.with_borrow(|v| v.as_ref().unwrap().hwnd);
        let start = Instant::now();
        let mut checked = false;
        while IsWindow(hwnd) != 0 && start.elapsed() < Duration::from_secs(9) {
            let mut msg = MSG::default();
            while PeekMessageW(&mut msg, hwnd, 0, 0, PM_REMOVE) != 0 {
                DispatchMessageW(&msg);
            }
            if !checked && start.elapsed() > Duration::from_millis(400) {
                assert_ne!(GetForegroundWindow(), hwnd);
                let mut rect = RECT::default();
                assert_ne!(GetWindowRect(hwnd, &mut rect), 0);
                assert!(
                    rect.left >= area.left
                        && rect.right <= area.right
                        && rect.bottom <= area.bottom
                );
                assert_eq!(
                    WindowFromPoint(POINT {
                        x: rect.left + 17,
                        y: rect.top + 40
                    }),
                    hwnd
                );
                let dc = GetDC(hwnd);
                let pixel = GetPixel(dc, 17, 40);
                ReleaseDC(hwnd, dc);
                assert_eq!(pixel, 0x645f08);
                checked = true;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        assert!(checked);
        assert_eq!(IsWindow(hwnd), 0);
        assert!(CURRENT.with_borrow(Option::is_none));
    }
}
