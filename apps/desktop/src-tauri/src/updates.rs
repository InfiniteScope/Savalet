//! Only the native host can select a feed, hold verified bytes and start an installer.
mod transport;

use semver::Version;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_updater::{Error as UpdateError, Update, UpdaterExt};

const RELEASES: &str = "https://github.com/InfiniteScope/Savalet/releases/";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Issue {
    Network,
    Manifest,
    Signature,
    Download,
    Install,
    Save,
}

fn install_issue(error: &UpdateError) -> Issue {
    match error {
        UpdateError::Minisign(_)
        | UpdateError::Base64(_)
        | UpdateError::SignatureUtf8(_)
        | UpdateError::SignedVersionMismatch { .. }
        | UpdateError::MissingSignedVersion => Issue::Signature,
        _ => Issue::Install,
    }
}

struct State {
    mode: String,
    settings: PathBuf,
    beta: bool,
    phase: &'static str,
    issue: Option<Issue>,
    last_check: Option<Instant>,
    candidate: Option<Update>,
    saved_version: Option<String>,
    received: usize,
    total: Option<u64>,
    verified: Option<Vec<u8>>,
}

pub struct Updates(Arc<Mutex<State>>);

pub fn configure_dev(config: &mut tauri::Config) {
    config.plugins.0.insert(
        "updater".into(),
        json!({
            "endpoints": [transport::BETA],
            "pubkey": include_str!("../updater.pub").trim(),
            "requireSignedVersion": true,
        }),
    );
}

fn beta_channel(config: &tauri::Config) -> bool {
    config
        .plugins
        .0
        .get("updater")
        .and_then(|plugin| plugin["endpoints"][0].as_str())
        == Some(transport::BETA)
}

impl Updates {
    pub fn new(app: &tauri::App) -> tauri::Result<Self> {
        let settings = app.path().app_local_data_dir()?.join("update-mode");
        let mode = crate::update_mode::read(&settings);
        Ok(Self(Arc::new(Mutex::new(State {
            mode,
            settings,
            beta: beta_channel(app.config()),
            issue: None,
            phase: "idle",
            last_check: None,
            candidate: None,
            saved_version: None,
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
            "platform": std::env::consts::OS, "arch": std::env::consts::ARCH,
            "mode": self.mode, "phase": self.phase,
            "installable": cfg!(feature = "packaged"), "can_download": true,
            "issue": self.issue, "channel": if self.beta { "beta" } else { "stable" },
            "next": self.candidate.as_ref().map(|u| &u.version),
            "notes": self.candidate.as_ref().and_then(|u| u.body.as_ref()).map(|s| s.chars().take(1600).collect::<String>()),
            "received": self.received, "total": self.total,
        })
    }

    fn due(&self) -> bool {
        let interval = if self.phase == "check_failed" {
            900
        } else {
            86400
        };
        self.mode != "manual"
            && self
                .last_check
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(interval))
    }

    fn failed(&mut self, phase: &'static str, issue: Issue) {
        self.phase = phase;
        self.issue = Some(issue);
        self.verified = None;
        if phase == "check_failed" {
            self.candidate = None;
        }
    }
}

fn allowed_asset(url: &tauri::Url, version: &str) -> bool {
    url.as_str() == format!("{RELEASES}download/v{version}/Savalet_{version}_x64-setup.exe")
}

async fn check_for_update<R: tauri::Runtime>(
    app: &AppHandle<R>,
    beta: bool,
    known: Option<Version>,
) -> Result<Option<Update>, Issue> {
    let exiting = app.clone();
    let updater = app
        .updater_builder()
        .on_before_exit(move || {
            exiting
                .state::<Arc<super::DesktopRuntimeState>>()
                .shutdown_all();
            exiting.cleanup_before_exit();
        })
        .build()
        .map_err(|_| Issue::Manifest)?;
    let json = transport::manifest(beta, &app.package_info().version, known.as_ref()).await?;
    // Native restore applies the installed version comparator and requires a
    // version-bound signature even when using an alternative manifest source.
    updater.restore_update(json).map_err(|_| Issue::Manifest)
}

async fn check(app: AppHandle, shared: Arc<Mutex<State>>) {
    let (beta, known) = {
        let state = shared.lock().unwrap();
        (
            state.beta,
            state
                .candidate
                .as_ref()
                .and_then(|u| Version::parse(&u.version).ok()),
        )
    };
    let result = check_for_update(&app, beta, known).await;
    let mut state = shared.lock().unwrap();
    match result {
        Ok(None) => {
            state.candidate = None;
            state.phase = "current";
        }
        Ok(Some(update)) if allowed_asset(&update.download_url, &update.version) => {
            let saved = state.saved_version.as_ref() == Some(&update.version);
            state.candidate = Some(update);
            state.phase = if saved { "saved" } else { "available" };
            if !saved && state.mode == "download" {
                download(&mut state, shared.clone());
            }
        }
        Ok(Some(_)) => state.failed("check_failed", Issue::Manifest),
        Err(issue) => state.failed("check_failed", issue),
    }
}

fn download(state: &mut State, shared: Arc<Mutex<State>>) {
    let Some(update) = state.candidate.clone() else {
        return;
    };
    state.received = 0;
    state.total = None;
    state.phase = "downloading";
    state.issue = None;
    tauri::async_runtime::spawn(async move {
        let result = transport::download(&update, |received, total| {
            let mut state = shared.lock().unwrap();
            state.received = received;
            state.total = total;
        })
        .await;
        let mut state = shared.lock().unwrap();
        match result {
            Ok(bytes) => {
                state.verified = Some(bytes);
                state.phase = "ready";
            }
            Err(issue) => state.failed("download_failed", issue),
        }
    });
}

// Development builds may export a verified installer to a user-picked folder.
// Neither the filename nor the destination is supplied by the WebView.
fn save_verified(dir: &Path, version: &Version, bytes: &[u8]) -> std::io::Result<()> {
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    temp.write_all(bytes)?;
    temp.flush()?;
    temp.persist_noclobber(dir.join(format!("Savalet_{version}_x64-setup.exe")))?;
    Ok(())
}

pub fn handle(
    win: &WebviewWindow,
    action: &str,
    terminal_busy: bool,
) -> Result<Value, &'static str> {
    let app = win.app_handle();
    let shared = app.state::<Updates>().0.clone();
    let mut state = shared.lock().unwrap();
    if action == "status" {
        return Ok(state.snapshot(app));
    }
    match action {
        "mode-manual" | "mode-check" | "mode-download" => {
            let mode = &action[5..];
            crate::update_mode::write(&state.settings, mode)?;
            state.mode = mode.into();
            if mode == "download" && state.phase == "available" {
                download(&mut state, shared.clone());
            }
        }
        "auto"
            if !state.due()
                || !matches!(state.phase, "idle" | "current" | "saved" | "check_failed") => {}
        "auto" | "check"
            if matches!(
                state.phase,
                "idle" | "current" | "check_failed" | "available" | "download_failed" | "saved"
            ) =>
        {
            state.phase = "checking";
            state.received = 0;
            state.total = None;
            state.issue = None;
            state.last_check = Some(Instant::now());
            tauri::async_runtime::spawn(check(app.clone(), shared.clone()));
        }
        "download"
            if matches!(state.phase, "available" | "download_failed")
                && state.issue != Some(Issue::Signature) =>
        {
            download(&mut state, shared.clone());
        }
        "save" if !cfg!(feature = "packaged") && state.phase == "ready" => {
            let version = state
                .candidate
                .as_ref()
                .and_then(|u| Version::parse(&u.version).ok())
                .ok_or("请重新检查更新")?;
            let bytes = state.verified.take().ok_or("请重新下载更新")?;
            state.phase = "saving";
            state.issue = None;
            let pending = shared.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let result = rfd::FileDialog::new()
                    .set_title("选择安装包保存目录")
                    .pick_folder()
                    .map(|dir| save_verified(&dir, &version, &bytes));
                let mut state = pending.lock().unwrap();
                match result {
                    Some(Ok(())) => {
                        state.phase = "saved";
                        state.saved_version = Some(version.to_string());
                    }
                    other => {
                        state.phase = "ready";
                        state.verified = Some(bytes);
                        state.issue = other.map(|_| Issue::Save);
                    }
                }
            });
        }
        "install" if cfg!(feature = "packaged") && state.phase == "ready" => {
            if terminal_busy {
                return Err("请先结束正在运行的终端会话");
            }
            let update = state.candidate.clone().ok_or("请重新检查更新")?;
            let bytes = state.verified.take().ok_or("请重新下载更新")?;
            state.phase = "installing";
            let pending = shared.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(error) = update.install(bytes) {
                    pending
                        .lock()
                        .unwrap()
                        .failed("download_failed", install_issue(&error));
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
    fn saves_the_verified_bytes_without_overwriting_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let version = Version::new(1, 2, 3);
        save_verified(dir.path(), &version, b"original").unwrap();
        assert!(save_verified(dir.path(), &version, b"replacement").is_err());
        let file = dir.path().join("Savalet_1.2.3_x64-setup.exe");
        assert_eq!(std::fs::read(file).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn failure_clears_bytes_and_shortens_only_automatic_check_backoff() {
        let mut state = State {
            mode: "check".into(),
            settings: PathBuf::new(),
            beta: true,
            phase: "current",
            issue: None,
            last_check: Some(Instant::now() - Duration::from_secs(901)),
            candidate: None,
            saved_version: None,
            received: 0,
            total: None,
            verified: Some(vec![1, 2]),
        };
        assert!(!state.due());
        state.failed("check_failed", Issue::Network);
        assert!(state.verified.is_none());
        assert!(state.due());
        state.last_check = Some(Instant::now());
        assert!(!state.due());
        state.mode = "manual".into();
        state.last_check = None;
        assert!(!state.due());
        assert_eq!(
            install_issue(&UpdateError::MissingSignedVersion),
            Issue::Signature
        );
        assert_eq!(install_issue(&UpdateError::TempDirNotFound), Issue::Install);
    }

    // Explicit opt-in, ~one Windows installer of traffic. No filesystem writes or installation.
    #[tokio::test]
    #[ignore = "checks the live GitHub channel and downloads the signed Windows installer"]
    async fn verify_live_beta_without_installing() {
        let feed: Value =
            serde_json::from_str(include_str!("../../../../updates/windows-beta.json")).unwrap();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        let installed: Version = std::env::var("SAVALET_TEST_FROM")
            .unwrap_or_else(|_| "0.0.0".into())
            .parse()
            .unwrap();
        context.package_info_mut().version = installed.clone();
        configure_dev(context.config_mut());
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap();
        assert!(beta_channel(app.config()));
        let result = check_for_update(app.handle(), beta_channel(app.config()), None)
            .await
            .unwrap();
        if feed["version"] == installed.to_string() {
            assert!(result.is_none());
            println!("{installed} is current");
            return;
        }
        let update = result.unwrap();
        assert_eq!(update.raw_json, feed, "live feed differs from the checkout");
        assert!(Version::parse(&update.version).unwrap() > installed);
        let bytes = transport::download(&update, |_, _| {}).await.unwrap();
        println!(
            "{} -> {} verified ({} bytes)",
            installed,
            update.version,
            bytes.len()
        );
        assert!(update.verify(&bytes[1..]).is_err());
        let mut mismatch = update.clone();
        mismatch.version = "0.0.0".into();
        assert!(matches!(
            mismatch.verify(&bytes),
            Err(UpdateError::SignedVersionMismatch { .. })
        ));
        let current = Version::parse(&update.version).unwrap();
        assert_eq!(
            transport::manifest(true, &current, None).await.unwrap(),
            feed
        );
    }

    #[test]
    fn pins_installer_to_the_announced_release() {
        let valid = "https://github.com/InfiniteScope/Savalet/releases/download/v1.2.3/Savalet_1.2.3_x64-setup.exe";
        let packager = include_str!("../../../../scripts/windows/package.ps1");
        assert!(packager.contains(transport::BETA));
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
