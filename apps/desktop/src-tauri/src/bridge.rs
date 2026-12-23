//! 受每启动期随机 Bearer 令牌保护的回环桌面宿主桥（仅绑定 `127.0.0.1:0`）。
//!
//! 仅供 Tauri 桌面端拉起的本机 `apps/server` 子进程调用：
//! - `GET /desktop/health`：桌面宿主健康确认
//! - `POST /desktop/pick-folder`：原生 OS 文件夹选择框（`rfd`）
//! - `/desktop/pty/sessions*`：`harness-dock` 多标签本地 PTY 管理

use crate::pty::{PtyManager, SpawnPtyRequest};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{delete, get, post};
use axum::{Extension, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;

mod pty_stream;

#[derive(Clone)]
pub struct BridgeState {
    pub token: Arc<String>,
    pub pty: PtyManager,
    pub window: Option<tauri::WebviewWindow>,
}

#[derive(Debug, Deserialize)]
struct OutputQuery {
    cursor: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct InputBody {
    data: String,
}

#[derive(Debug, Deserialize)]
struct ResizeBody {
    cols: u16,
    rows: u16,
}

#[derive(Debug, Serialize)]
struct PickFolderResponse {
    path: String,
    name: String,
    cancelled: bool,
    unavailable: bool,
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn authorize(headers: &HeaderMap, expected: &str) -> Result<(), (StatusCode, Json<Value>)> {
    let provided = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    if !constant_time_eq(provided.as_bytes(), expected.as_bytes()) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "DESKTOP_BRIDGE_UNAUTHORIZED" })),
        ));
    }
    Ok(())
}

async fn desktop_health(
    State(state): State<BridgeState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    authorize(&headers, &state.token)?;
    Ok(Json(json!({
        "ok": true,
        "desktop_host": true,
        "version": env!("CARGO_PKG_VERSION"),
        "platform": std::env::consts::OS,
    })))
}

async fn pick_folder(
    State(state): State<BridgeState>,
    headers: HeaderMap,
) -> Result<Json<PickFolderResponse>, (StatusCode, Json<Value>)> {
    authorize(&headers, &state.token)?;
    let picked = tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("选择 Savalet 本地目录")
            .pick_folder()
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "DIALOG_FAILED" })),
        )
    })?;

    match picked {
        Some(dir) => {
            let path = dir.to_string_lossy().into_owned();
            let name = dir
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            Ok(Json(PickFolderResponse {
                path,
                name,
                cancelled: false,
                unavailable: false,
            }))
        }
        None => Ok(Json(PickFolderResponse {
            path: String::new(),
            name: String::new(),
            cancelled: true,
            unavailable: false,
        })),
    }
}

async fn list_pty(
    State(state): State<BridgeState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    authorize(&headers, &state.token)?;
    let sessions = state.pty.list();
    Ok(Json(json!({ "sessions": sessions })))
}

async fn spawn_pty(
    State(state): State<BridgeState>,
    headers: HeaderMap,
    Json(body): Json<SpawnPtyRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    authorize(&headers, &state.token)?;
    let pty = state.pty.clone();
    let created = tokio::task::spawn_blocking(move || pty.spawn(body))
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "PTY_SPAWN_FAILED" })),
            )
        })?
        .map_err(|msg| {
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "PTY_SPAWN_FAILED", "detail": msg })),
            )
        })?;
    Ok(Json(json!({ "session": created })))
}

async fn read_pty_output(
    State(state): State<BridgeState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Query(query): Query<OutputQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    authorize(&headers, &state.token)?;
    let page = state
        .pty
        .read_output(&session_id, query.cursor.unwrap_or(0))
        .map_err(|code| {
            (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": code })),
            )
        })?;
    Ok(Json(json!(page)))
}

async fn write_pty_input(
    State(state): State<BridgeState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Json(body): Json<InputBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    authorize(&headers, &state.token)?;
    state.pty.write_input(&session_id, &body.data).map_err(|msg| {
        let status = if msg == "PTY_SESSION_NOT_FOUND" {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::BAD_REQUEST
        };
        (status, Json(json!({ "error": msg })))
    })?;
    Ok(Json(json!({ "ok": true })))
}

async fn resize_pty(
    State(state): State<BridgeState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Json(body): Json<ResizeBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    authorize(&headers, &state.token)?;
    state
        .pty
        .resize(&session_id, body.cols, body.rows)
        .map_err(|msg| {
            let status = if msg == "PTY_SESSION_NOT_FOUND" {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            };
            (status, Json(json!({ "error": msg })))
        })?;
    Ok(Json(json!({ "ok": true })))
}

async fn kill_pty(
    State(state): State<BridgeState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    authorize(&headers, &state.token)?;
    let removed = state.pty.kill(&session_id).unwrap_or(false);
    Ok(Json(json!({ "removed": removed })))
}

type WindowResponse = Result<Json<Value>, (StatusCode, Json<Value>)>;
type WindowActions = Arc<tokio::sync::Mutex<()>>;

fn authorized_window<'a>(
    state: &'a BridgeState,
    headers: &HeaderMap,
) -> Result<&'a tauri::WebviewWindow, (StatusCode, Json<Value>)> {
    authorize(headers, &state.token)?;
    state.window.as_ref().ok_or_else(|| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "DESKTOP_WINDOW_UNAVAILABLE" })),
        )
    })
}

fn window_error(err: tauri::Error) -> (StatusCode, Json<Value>) {
    eprintln!("[savalet-desktop] Window operation failed: {err}");
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({ "error": "DESKTOP_WINDOW_OPERATION_FAILED" })),
    )
}

async fn window_state(
    State(state): State<BridgeState>,
    Extension(actions): Extension<WindowActions>,
    headers: HeaderMap,
) -> WindowResponse {
    let win = authorized_window(&state, &headers)?;
    let _guard = actions.lock().await;
    let maximized = win.is_maximized().map_err(window_error)?;
    Ok(Json(json!({ "maximized": maximized })))
}

async fn window_action(
    State(state): State<BridgeState>,
    Extension(actions): Extension<WindowActions>,
    headers: HeaderMap,
    Path(action): Path<String>,
) -> WindowResponse {
    let win = authorized_window(&state, &headers)?;
    if matches!(
        action.as_str(),
        "attention" | "test-attention" | "companion-attention"
    ) {
        // Notification services can block. Never hold the window action lock while waiting.
        let win = win.clone();
        let delivery =
            tokio::task::spawn_blocking(move || crate::shell::alerts::deliver(&win, &action))
                .await
                .unwrap_or("unavailable");
        return Ok(Json(json!({
            "ok": matches!(delivery, "sent" | "popup" | "foreground" | "quiet"), "delivery": delivery
        })));
    }
    let _guard = actions.lock().await;
    match action.as_str() {
        "minimize" => win.minimize().map_err(window_error)?,
        "toggle-maximize" => {
            let maximized = !win.is_maximized().map_err(window_error)?;
            if maximized {
                win.maximize().map_err(window_error)?;
            } else {
                win.unmaximize().map_err(window_error)?;
            }
            return Ok(Json(json!({ "ok": true, "maximized": maximized })));
        }
        "close" => win.close().map_err(window_error)?,
        _ => return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "NOT_FOUND" })))),
    }
    Ok(Json(json!({ "ok": true })))
}

async fn shell_action(
    State(state): State<BridgeState>,
    headers: HeaderMap,
    Json(request): Json<crate::shell::Request>,
) -> WindowResponse {
    use tauri::Manager;
    let app = authorized_window(&state, &headers)?.app_handle().clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.clone().run_on_main_thread(move || {
        let _ = tx.send(app.state::<crate::shell::Shell>().dispatch(&app, request));
    }).map_err(window_error)?;
    rx.await.unwrap_or(Err("WINDOW_UNAVAILABLE")).map(Json).map_err(|error| {
        (StatusCode::CONFLICT, Json(json!({"error": error})))
    })
}

async fn update_action(
    State(state): State<BridgeState>,
    Path(action): Path<String>,
    headers: HeaderMap,
) -> WindowResponse {
    let win = authorized_window(&state, &headers)?;
    #[cfg(windows)]
    {
        let busy = action == "install" && state.pty.list().iter().any(|s| s.alive);
        crate::updates::handle(win, &action, busy).map(Json)
            .map_err(|message| (StatusCode::CONFLICT, Json(json!({ "error": "UPDATE_CONFLICT", "message": message }))))
    }
    #[cfg(not(windows))]
    {
        use tauri::Manager;
        let settings = win.app_handle().path().app_local_data_dir().map_err(window_error)?.join("update-mode");
        match action.as_str() {
            "mode-manual" | "mode-check" => crate::update_mode::write(&settings, &action[5..])
                .map_err(|message| (StatusCode::CONFLICT, Json(json!({"error": "UPDATE_CONFLICT", "message": message}))))?,
            "auto" | "status" | "check" => {}
            _ => return Err((StatusCode::BAD_REQUEST, Json(json!({"error": "INVALID_UPDATE_ACTION"})))),
        }
        Ok(Json(json!({
            "phase": "disabled", "version": env!("CARGO_PKG_VERSION"),
            "mode": crate::update_mode::read(&settings), "can_download": false, "installable": false,
            "platform": std::env::consts::OS, "arch": std::env::consts::ARCH,
        })))
    }
}

pub fn build_bridge_router(state: BridgeState) -> Router {
    Router::new()
        .route("/desktop/health", get(desktop_health))
        .route("/desktop/pick-folder", post(pick_folder))
        .route("/desktop/shell", post(shell_action))
        .route("/desktop/window/state", get(window_state))
        .route("/desktop/window/{action}", post(window_action))
        .route("/desktop/update/{action}", post(update_action))
        .route_layer(Extension(WindowActions::default()))
        .route("/desktop/pty/sessions", get(list_pty).post(spawn_pty))
        .route("/desktop/pty/sessions/{id}/output", get(read_pty_output))
        .route("/desktop/pty/sessions/{id}/stream", get(pty_stream::open))
        .route("/desktop/pty/sessions/{id}/input", post(write_pty_input))
        .route("/desktop/pty/sessions/{id}/resize", post(resize_pty))
        .route("/desktop/pty/sessions/{id}", delete(kill_pty))
        .with_state(state)
}

pub struct RunningDesktopBridge {
    pub url: String,
    pub token: String,
    pub pty: PtyManager,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for RunningDesktopBridge {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn bind_desktop_listener() -> Result<(TcpListener, SocketAddr), String> {
    // The desktop bridge is called from Node Fetch, just like the IPC server.
    const BLOCKED: &[u16] = &include!("../../../../config/fetch-blocked-ports.json");
    for _ in 0..8 {
        let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
            .await
            .map_err(|err| format!("绑定桌面回环桥失败: {err}"))?;
        let addr = listener
            .local_addr()
            .map_err(|err| format!("读取桌面回环桥地址失败: {err}"))?;
        if !BLOCKED.contains(&addr.port()) {
            return Ok((listener, addr));
        }
    }
    Err("系统连续分配了 Fetch 不可用的桌面桥端口".into())
}

pub async fn start_desktop_bridge(
    window: Option<tauri::WebviewWindow>,
) -> Result<RunningDesktopBridge, String> {
    let mut token_bytes = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut token_bytes);
    let token: String = token_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let pty = PtyManager::new();
    let state = BridgeState {
        token: Arc::new(token.clone()),
        pty: pty.clone(),
        window,
    };
    let (listener, local_addr) = bind_desktop_listener().await?;
    let router = build_bridge_router(state);
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    Ok(RunningDesktopBridge {
        url: format!("http://127.0.0.1:{}", local_addr.port()),
        token,
        pty,
        task,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    #[tokio::test]
    async fn desktop_listener_keeps_the_usable_loopback_socket_open() {
        let (listener, addr) = bind_desktop_listener().await.unwrap();
        assert_eq!(addr, listener.local_addr().unwrap());
        assert!(addr.ip().is_loopback());
        assert!(addr.port() > 0);
        let stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        assert_eq!(stream.peer_addr().unwrap(), addr);
    }

    #[tokio::test]
    async fn enforces_bearer_token_on_all_bridge_endpoints() {
        let state = BridgeState {
            token: Arc::new("secret-bridge-token".to_string()),
            pty: PtyManager::new(),
            window: None,
        };
        let app = build_bridge_router(state);

        for (method, path) in [
            ("GET", "/desktop/window/state"),
            ("POST", "/desktop/window/minimize"),
            ("POST", "/desktop/window/toggle-maximize"),
            ("POST", "/desktop/window/close"),
            ("POST", "/desktop/window/attention"),
            ("POST", "/desktop/window/test-attention"),
            ("POST", "/desktop/window/companion-attention"),
            ("POST", "/desktop/update/install"),
            ("POST", "/desktop/shell"),
        ] {
            for (token, expected) in [
                ("Bearer wrong-token", StatusCode::UNAUTHORIZED),
                ("Bearer secret-bridge-token", StatusCode::SERVICE_UNAVAILABLE),
            ] {
                let response = app
                    .clone()
                    .oneshot(
                        Request::builder()
                            .method(method)
                            .uri(path)
                            .header("authorization", token)
                            .header("content-type", "application/json")
                            .body(if path == "/desktop/shell" {
                                Body::from(r#"{"action":"status"}"#)
                            } else { Body::empty() })
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(response.status(), expected);
            }
        }

        // 缺少令牌 -> 401
        let unauth = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/desktop/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        // 错误令牌 -> 401
        let wrong = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/desktop/pty/sessions")
                    .header("authorization", "Bearer wrong-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);

        // 正确令牌 -> 200
        let ok = app
            .oneshot(
                Request::builder()
                    .uri("/desktop/health")
                    .header("authorization", "Bearer secret-bridge-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
    }
}
