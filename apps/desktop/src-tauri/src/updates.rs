//! Only the native host can select a feed, hold verified bytes and start an installer.
use serde_json::{Value, json};
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};

const RELEASES: &str = "https://github.com/InfiniteScope/Savalet/releases/";

struct State {
    mode: String,
    settings: PathBuf,
    phase: &'static str,
    last_check: Option<Instant>,
    candidate: Option<Update>,
    received: usize,
    total: Option<u64>,
    verified: Option<Vec<u8>>,
}

pub struct Updates(Arc<Mutex<State>>);

impl Updates {
    pub fn new(app: &tauri::App) -> tauri::Result<Self> {
        let settings = app.path().app_local_data_dir()?.join("update-mode");
        let mode = fs::read_to_string(&settings)
            .ok()
            .filter(|s| matches!(s.as_str(), "manual" | "check" | "download"))
            .unwrap_or_else(|| "check".into());
        Ok(Self(Arc::new(Mutex::new(State {
            mode,
            settings,
            phase: if cfg!(feature = "packaged") {
                "idle"
            } else {
                "disabled"
            },
            last_check: None,
            candidate: None,
            received: 0,
            total: None,
            verified: None,
        }))))
    }
}

impl State {
    fn snapshot(&self, app: &AppHandle) -> Value {
        json!({
            "version": app.package_info().version.to_string(),
            "mode": self.mode, "phase": self.phase,
            "next": self.candidate.as_ref().map(|u| &u.version),
            "notes": self.candidate.as_ref().and_then(|u| u.body.as_ref()).map(|s| s.chars().take(1600).collect::<String>()),
            "received": self.received, "total": self.total,
        })
    }

    fn due(&self) -> bool {
        self.mode != "manual"
            && self
                .last_check
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(86400))
    }
}

fn allowed_asset(url: &tauri::Url, version: &str) -> bool {
    url.as_str() == format!("{RELEASES}download/v{version}/Savalet_{version}_x64-setup.exe")
}

async fn check(app: AppHandle, shared: Arc<Mutex<State>>) {
    let exiting = app.clone();
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(20))
        .on_before_exit(move || {
            exiting
                .state::<Arc<super::DesktopRuntimeState>>()
                .shutdown_all();
            exiting.cleanup_before_exit();
        })
        .build();
    let result = match updater {
        Ok(updater) => updater.check().await,
        Err(err) => Err(err),
    };
    let mut state = shared.lock().unwrap();
    match result {
        Ok(None) => state.phase = "current",
        Ok(Some(mut update)) if allowed_asset(&update.download_url, &update.version) => {
            update.timeout = Some(Duration::from_secs(900));
            state.candidate = Some(update);
            state.phase = "available";
            if state.mode == "download" {
                download(&mut state, shared.clone());
            }
        }
        _ => state.phase = "check_failed",
    }
}

fn download(state: &mut State, shared: Arc<Mutex<State>>) {
    let Some(update) = state.candidate.clone() else {
        return;
    };
    state.received = 0;
    state.total = None;
    state.phase = "downloading";
    tauri::async_runtime::spawn(async move {
        // The updater verifies the signature AND the version before returning.
        let result = update
            .download(
                |size, total| {
                    let mut state = shared.lock().unwrap();
                    state.received += size;
                    state.total = total;
                },
                || {},
            )
            .await;
        let mut state = shared.lock().unwrap();
        match result {
            Ok(bytes) => {
                state.verified = Some(bytes);
                state.phase = "ready";
            }
            Err(_) => state.phase = "download_failed",
        }
    });
}

pub fn handle(
    win: &WebviewWindow,
    action: &str,
    terminal_busy: bool,
) -> Result<Value, &'static str> {
    let app = win.app_handle();
    let shared = app.state::<Updates>().0.clone();
    let mut state = shared.lock().unwrap();
    if state.phase == "disabled" || action == "status" {
        return Ok(state.snapshot(app));
    }
    match action {
        "mode-manual" | "mode-check" | "mode-download" => {
            let mode = &action[5..];
            fs::write(&state.settings, mode).map_err(|_| "不能保存更新偏好")?;
            state.mode = mode.into();
            if mode == "download" && state.phase == "available" {
                download(&mut state, shared.clone());
            }
        }
        "auto" if !state.due() || !matches!(state.phase, "idle" | "current" | "check_failed") => {}
        "auto" | "check"
            if matches!(
                state.phase,
                "idle" | "current" | "check_failed" | "available" | "download_failed"
            ) =>
        {
            state.phase = "checking";
            state.received = 0;
            state.total = None;
            state.candidate = None;
            state.last_check = Some(Instant::now());
            tauri::async_runtime::spawn(check(app.clone(), shared.clone()));
        }
        "download" if matches!(state.phase, "available" | "download_failed") => {
            download(&mut state, shared.clone());
        }
        "install" if state.phase == "ready" => {
            if terminal_busy {
                return Err("请先结束正在运行的终端会话");
            }
            let update = state.candidate.clone().ok_or("请重新检查更新")?;
            let bytes = state.verified.take().ok_or("请重新下载更新")?;
            state.phase = "installing";
            let pending = shared.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if update.install(bytes).is_err() {
                    pending.lock().unwrap().phase = "download_failed";
                }
            });
        }
        _ => return Err("更新状态已变化，请刷新后重试"),
    }
    Ok(state.snapshot(app))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pins_installer_to_the_announced_release() {
        let valid = "https://github.com/InfiniteScope/Savalet/releases/download/v1.2.3/Savalet_1.2.3_x64-setup.exe";
        let packager = include_str!("../../../../scripts/windows/package.ps1");
        assert!(packager.contains(&format!(
            r#"$channel = "{}""#,
            RELEASES.trim_end_matches('/')
        )));
        let url = tauri::Url::parse(valid).unwrap();
        assert!(allowed_asset(&url, "1.2.3"));
        assert!(!allowed_asset(&url, "1.2.4"));
        for bad in [
            valid.replace("https:", "http:"),
            valid.replace("github.com", "github.com.example.org"),
            valid.replace("InfiniteScope", "Other"),
            valid.replace("/Savalet/", "/Other/"),
            format!("{valid}?file=other"),
        ] {
            assert!(!allowed_asset(&tauri::Url::parse(&bad).unwrap(), "1.2.3"));
        }
    }
}
