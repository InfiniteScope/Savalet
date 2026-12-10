//! 本地回环 HTTP 服务（Local IPC v1）。
//!
//! 只暴露两个入口：
//! - `POST /ipc/v1`：统一 JSON 信封；
//! - `GET /health`：给启动脚本与探活使用的轻量健康检查。
//!
//! 业务处理放到 `spawn_blocking`：SQLite 与文件扫描是同步阻塞操作，
//! 不能占住 tokio 的异步工作线程。

use crate::daemon::Daemon;
use axum::extract::{DefaultBodyLimit, State};
use axum::extract::rejection::JsonRejection;
use axum::http::{header::AUTHORIZATION, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use savalet_protocol::{HealthResult, IpcRequest, IpcResponse, PolicyReasonCode};
use serde_json::Value;
use std::sync::Arc;
use tokio::net::TcpListener;

const MAX_REQUEST_BYTES: usize = 1024 * 1024;

#[derive(Clone)]
struct ServerState {
    daemon: Arc<Daemon>,
    ipc_token: Option<Arc<str>>,
}

pub async fn serve(
    daemon: Arc<Daemon>,
    listener: TcpListener,
    ipc_token: Option<String>,
) -> std::io::Result<()> {
    let app = Router::new()
        // `/ipc/v1` 是文档中的规范入口；根路径兼容
        // `packages/contracts` 中按 baseUrl 直接 POST 的客户端。
        .route("/ipc/v1", post(ipc_handler))
        .route("/", post(ipc_handler))
        .route("/health", get(health_handler))
        .with_state(ServerState {
            daemon,
            ipc_token: ipc_token.filter(|token| !token.is_empty()).map(Arc::from),
        })
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES));

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
}

async fn ipc_handler(
    State(state): State<ServerState>,
    headers: HeaderMap,
    request: Result<Json<IpcRequest<Value>>, JsonRejection>,
) -> Response {
    // Both POST paths expose the same methods and require the same capability.
    if let Some(token) = state.ipc_token.as_deref() {
        let provided = headers
            .get(AUTHORIZATION)
            .and_then(|value| value.as_bytes().strip_prefix(b"Bearer "));
        if !provided.is_some_and(|provided| constant_time_eq(provided, token.as_bytes())) {
            let request_id = request.as_ref().map(|Json(request)| request.request_id.as_str());
            return (
                StatusCode::UNAUTHORIZED,
                Json(IpcResponse::<Value>::failure(
                    request_id.unwrap_or_default(),
                    "UNAUTHORIZED",
                    "缺少或无效的 IPC Bearer 令牌",
                    None,
                )),
            ).into_response();
        }
    }
    let Json(request) = match request {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let request_id = request.request_id.clone();

    match tokio::task::spawn_blocking(move || state.daemon.handle_ipc(request)).await {
        Ok(response) => Json(response),
        Err(err) => Json(IpcResponse::failure(
            request_id,
            "INTERNAL_ERROR",
            format!("IPC 处理线程失败: {err}"),
            Some(PolicyReasonCode::PolicyError),
        )),
    }.into_response()
}

fn constant_time_eq(provided: &[u8], expected: &[u8]) -> bool {
    if provided.len() != expected.len() {
        return false;
    }
    let mut difference = 0;
    for (&provided, &expected) in provided.iter().zip(expected) {
        // Keep the compiler from replacing the full comparison with an early exit.
        difference = std::hint::black_box(difference | (provided ^ expected));
    }
    difference == 0
}

async fn health_handler(
    State(state): State<ServerState>,
) -> Result<Json<HealthResult>, (StatusCode, String)> {
    match tokio::task::spawn_blocking(move || state.daemon.health()).await {
        Ok(Ok(health)) => Ok(Json(health)),
        Ok(Err(err)) => Err((StatusCode::INTERNAL_SERVER_ERROR, err.to_string())),
        Err(err) => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("健康检查线程失败: {err}"),
        )),
    }
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}
