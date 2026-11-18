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
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use savalet_protocol::{HealthResult, IpcRequest, IpcResponse, PolicyReasonCode};
use serde_json::Value;
use std::sync::Arc;
use tokio::net::TcpListener;

const MAX_REQUEST_BYTES: usize = 1024 * 1024;

pub async fn serve(daemon: Arc<Daemon>, listener: TcpListener) -> std::io::Result<()> {
    let app = Router::new()
        // `/ipc/v1` 是文档中的规范入口；根路径兼容
        // `packages/contracts` 中按 baseUrl 直接 POST 的客户端。
        .route("/ipc/v1", post(ipc_handler))
        .route("/", post(ipc_handler))
        .route("/health", get(health_handler))
        .with_state(daemon)
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES));

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
}

async fn ipc_handler(
    State(daemon): State<Arc<Daemon>>,
    Json(request): Json<IpcRequest<Value>>,
) -> Json<IpcResponse<Value>> {
    let request_id = request.request_id.clone();

    match tokio::task::spawn_blocking(move || daemon.handle_ipc(request)).await {
        Ok(response) => Json(response),
        Err(err) => Json(IpcResponse::failure(
            request_id,
            "INTERNAL_ERROR",
            format!("IPC 处理线程失败: {err}"),
            Some(PolicyReasonCode::PolicyError),
        )),
    }
}

async fn health_handler(
    State(daemon): State<Arc<Daemon>>,
) -> Result<Json<HealthResult>, (StatusCode, String)> {
    match tokio::task::spawn_blocking(move || daemon.health()).await {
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
