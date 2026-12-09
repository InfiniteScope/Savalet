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
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;

#[derive(Clone)]
pub struct BridgeState {
    pub token: Arc<String>,
    pub pty: PtyManager,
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

pub fn build_bridge_router(state: BridgeState) -> Router {
    Router::new()
        .route("/desktop/health", get(desktop_health))
        .route("/desktop/pick-folder", post(pick_folder))
        .route("/desktop/pty/sessions", get(list_pty).post(spawn_pty))
        .route("/desktop/pty/sessions/{id}/output", get(read_pty_output))
        .route("/desktop/pty/sessions/{id}/input", post(write_pty_input))
        .route("/desktop/pty/sessions/{id}/resize", post(resize_pty))
        .route("/desktop/pty/sessions/{id}", delete(kill_pty))
        .with_state(state)
}

pub struct RunningDesktopBridge {
    pub url: String,
    pub token: String,
    pub pty: PtyManager,
}

pub async fn start_desktop_bridge() -> Result<RunningDesktopBridge, String> {
    let mut token_bytes = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut token_bytes);
    let token: String = token_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let pty = PtyManager::new();
    let state = BridgeState {
        token: Arc::new(token.clone()),
        pty: pty.clone(),
    };
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .map_err(|err| format!("绑定桌面回环桥失败: {err}"))?;
    let local_addr = listener
        .local_addr()
        .map_err(|err| format!("读取桌面回环桥地址失败: {err}"))?;
    let router = build_bridge_router(state);
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    Ok(RunningDesktopBridge {
        url: format!("http://127.0.0.1:{}", local_addr.port()),
        token,
        pty,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    #[tokio::test]
    async fn enforces_bearer_token_on_all_bridge_endpoints() {
        let state = BridgeState {
            token: Arc::new("secret-bridge-token".to_string()),
            pty: PtyManager::new(),
        };
        let app = build_bridge_router(state);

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
