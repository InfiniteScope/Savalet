use super::{Request, Shell, Target, activate, quit};
use std::sync::atomic::Ordering::Relaxed;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

pub(super) struct Tray {
    items: Vec<MenuItem<Wry>>,
}

const ITEMS: [(&str, &str, &str); 8] = [
    ("restore", "打开 Savalet", "Open Savalet"),
    ("quick", "快速提问", "Quick question"),
    ("new", "新建对话", "New chat"),
    ("search", "搜索对话", "Search chats"),
    ("discovery", "发现", "Discover"),
    ("float", "显示悬浮窗", "Show companion"),
    ("settings", "设置", "Settings"),
    ("quit", "退出 Savalet", "Quit Savalet"),
];

// Some GNOME installations accept AppIndicator registration but display no
// icons. Only offer to hide the last window if an actual watcher is present.
#[cfg(target_os = "linux")]
fn has_watcher() -> bool {
    let Ok(conn) = zbus::blocking::Connection::session() else {
        return false;
    };
    let Ok(proxy) = zbus::blocking::fdo::DBusProxy::new(&conn) else {
        return false;
    };
    let Ok(name) = "org.kde.StatusNotifierWatcher".try_into() else {
        return false;
    };
    proxy.name_has_owner(name).unwrap_or(false)
}

impl Tray {
    pub(super) fn create(app: &AppHandle) -> Result<Self, Box<dyn std::error::Error>> {
        #[cfg(target_os = "linux")]
        if !has_watcher() {
            return Err("No StatusNotifierWatcher".into());
        }

        let menu = Menu::new(app)?;
        let mut items = Vec::new();
        for (id, title, _) in ITEMS {
            if matches!(id, "quick" | "float" | "quit") {
                menu.append(&PredefinedMenuItem::separator(app)?)?;
            }
            let item = MenuItem::with_id(
                app,
                id,
                title,
                matches!(id, "restore" | "quit"),
                None::<&str>,
            )?;
            menu.append(&item)?;
            items.push(item);
        }
        let icon = app.default_window_icon().ok_or("Missing app icon")?.clone();
        TrayIconBuilder::with_id("savalet")
            .icon(icon)
            .tooltip("Savalet")
            .menu(&menu)
            .show_menu_on_left_click(!cfg!(windows))
            .on_tray_icon_event(|icon, event| {
                if cfg!(windows)
                    && matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    )
                {
                    activate(icon.app_handle(), Target::Main, None);
                }
            })
            .on_menu_event(|app, event| {
                let state = app.state::<Shell>();
                match event.id().as_ref() {
                    "restore" => activate(app, Target::Main, None),
                    "new" => activate(app, Target::NewChat, None),
                    "search" => activate(app, Target::Search, None),
                    "discovery" => activate(app, Target::Discovery, None),
                    "settings" => activate(app, Target::Settings, None),
                    "quit" => quit(app),
                    "quick" | "float" if state.enabled.load(Relaxed) => {
                        let request = if event.id().as_ref() == "quick" {
                            Request::Expand
                        } else if app
                            .get_webview_window("companion")
                            .is_some_and(|w| w.is_visible().unwrap_or(false))
                        {
                            Request::Hide
                        } else {
                            Request::Reveal
                        };
                        if state.dispatch(app, request).is_err() {
                            activate(app, Target::Plugins, None);
                        } else if event.id().as_ref() == "quick" {
                            // Restore the question tab without erasing a note in progress.
                            if let Some(panel) = app.get_webview_window("companion") {
                                let _ = super::notify(&panel, serde_json::json!({"action":"quick"}));
                            }
                        }
                    }
                    _ => {}
                }
            })
            .build(app)?;
        Ok(Self { items })
    }

    pub(super) fn update(&self, english: bool, enabled: bool, visible: bool) {
        for (item, (id, zh, en)) in self.items.iter().zip(ITEMS) {
            let text = if id == "float" && visible {
                if english {
                    "Hide companion"
                } else {
                    "隐藏悬浮窗"
                }
            } else if english {
                en
            } else {
                zh
            };
            if item.text().as_deref().ok() != Some(text) {
                let _ = item.set_text(text);
            }
            let active = !matches!(id, "quick" | "float") || enabled;
            if item.is_enabled().ok() != Some(active) {
                let _ = item.set_enabled(active);
            }
        }
    }
}
