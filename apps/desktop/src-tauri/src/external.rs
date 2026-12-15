use tauri::Url;

pub fn public_web_link(url: &Url) -> bool {
    matches!(url.scheme(), "https" | "http")
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str().is_some_and(|host| {
            let host = host.trim_end_matches('.');
            host.contains('.')
                && !host.starts_with('[')
                && !host.ends_with(".localhost")
                && host.parse::<std::net::IpAddr>().is_err()
        })
}

#[cfg(windows)]
pub fn open(url: &Url) {
    use std::ptr::null;
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let link: Vec<u16> = url.as_str().encode_utf16().chain([0]).collect();
    // Pass the URL as a single document to the system handler, without a command interpreter.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            windows_sys::core::w!("open"),
            link.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize <= 32 {
        eprintln!("Cannot open the default browser ({})", result as isize);
    }
}

#[cfg(not(windows))]
pub fn open(url: &Url) {
    let program = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    if let Err(error) = std::process::Command::new(program).arg(url.as_str()).status() {
        eprintln!("Cannot open the default browser: {error}");
    }
}

#[test]
fn browser_targets_are_web_documents_only() {
    for href in [
        "https://arxiv.org/abs/2601.12345",
        "https://github.blog/news/",
    ] {
        assert!(public_web_link(&Url::parse(href).unwrap()));
    }
    for href in [
        "javascript:alert(1)",
        "file:///C:/tmp",
        "https://user@a.com/",
        "http://127.0.0.1:1234",
        "https://tauri.localhost.",
        "https://tauri.localhost",
        "data:text/html,hello",
    ] {
        assert!(!public_web_link(&Url::parse(href).unwrap()));
    }
}
