use tauri::{LogicalPosition, Url, WebviewWindow, ipc::CapabilityBuilder};

pub(super) fn workbench_capability(url: &Url) -> CapabilityBuilder {
    CapabilityBuilder::new("macos-workbench-titlebar")
        .webview("main")
        .local(false)
        .remote(url.to_string())
        .permission("core:window:allow-start-dragging")
        .permission("core:window:allow-internal-toggle-maximize")
        .permission("allow-finish-titlebar-drag")
}

// WebKit reports mouse coordinates in points. A late mouseup must never undo
// a native drag or move the window twice. Allow one point for Retina rounding.
fn release_position(
    current: LogicalPosition<f64>,
    [x, y]: [f64; 2],
    [dx, dy]: [f64; 2],
) -> Option<LogicalPosition<f64>> {
    if (current.x - x).abs() > 1.0 || (current.y - y).abs() > 1.0 || dx.hypot(dy) < 4.0 {
        return None;
    }
    Some(LogicalPosition::new(current.x + dx, current.y + dy))
}

#[tauri::command]
pub(super) fn finish_titlebar_drag(
    window: WebviewWindow,
    origin: [f64; 2],
    delta: [f64; 2],
) -> tauri::Result<()> {
    if window.label() != "main" || window.is_fullscreen()? || window.is_maximized()? {
        return Ok(());
    }
    let current = window.outer_position()?.to_logical(window.scale_factor()?);
    let Some(target) = release_position(current, origin, delta) else {
        return Ok(());
    };
    // Keep the window controls reachable, including on displays at negative offsets.
    for monitor in window.available_monitors()? {
        let area = monitor.work_area();
        let top = area.position.to_logical::<f64>(monitor.scale_factor());
        let size = area.size.to_logical::<f64>(monitor.scale_factor());
        if (top.x..=top.x + size.width - 92.0).contains(&target.x)
            && (top.y..=top.y + size.height - 48.0).contains(&target.y)
        {
            return window.set_position(target);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::{ipc::RuntimeCapability, utils::acl::capability::CapabilityFile};

    #[test]
    fn gestures_are_scoped_to_the_main_webview_and_the_launched_port() {
        let url = Url::parse("http://127.0.0.1:52816/").unwrap();
        let CapabilityFile::Capability(cap) = workbench_capability(&url).build() else {
            panic!("expected a single title bar capability");
        };
        assert!(!cap.local);
        assert!(cap.windows.is_empty());
        assert_eq!(cap.webviews, ["main"]);
        assert_eq!(cap.remote.unwrap().urls, [url.as_str()]);
        assert_eq!(
            serde_json::to_value(cap.permissions).unwrap(),
            serde_json::json!([
                "core:window:allow-start-dragging",
                "core:window:allow-internal-toggle-maximize",
                "allow-finish-titlebar-drag"
            ])
        );
    }

    #[test]
    fn short_drags_use_points_and_never_repeat_a_native_move() {
        let current = LogicalPosition::new(-960.5, 126.0);
        let start = [-960.0, 126.0];
        let delta = [110.0, -35.0];
        let end = release_position(current, start, delta).unwrap();
        assert_eq!(end, LogicalPosition::new(-850.5, 91.0));
        assert_eq!(release_position(end, start, delta), None);
        assert_eq!(release_position(current, start, [1.0, 2.0]), None);
    }
}
