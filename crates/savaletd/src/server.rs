//! 本地回环 HTTP 服务（Local IPC v1）。
//!
//! 默认仅暴露两个入口。--core 额外挂载独立鉴权的只读接口。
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
    core: Option<Arc<crate::core::Core>>,
}

pub async fn serve(
    daemon: Arc<Daemon>,
    listener: TcpListener,
    ipc_token: Option<String>,
    core: Option<Arc<crate::core::Core>>,
    interactive: bool,
) -> std::io::Result<()> {
    let addr = listener.local_addr()?;
    let app = Router::new()
        // `/ipc/v1` 是文档中的规范入口；根路径兼容
        // `packages/contracts` 中按 baseUrl 直接 POST 的客户端。
        .route("/ipc/v1", post(ipc_handler))
        .route("/", post(ipc_handler))
        .route("/health", get(health_handler));
    let app = if core.is_some() {
        app.route("/mcp", post(mcp))
            .route("/api/context/brief", post(brief))
            .route("/core/v1/runtime", post(runtime))
            .route(
                "/core/v1/personal",
                post(personal).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
            )
    } else {
        app
    };
    let app = app
        .with_state(ServerState {
            daemon,
            core,
            ipc_token: ipc_token.filter(|token| !token.is_empty()).map(Arc::from),
        })
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES));

    let (exit, done) = tokio::sync::oneshot::channel();
    if interactive {
        // A detached reader lets Ctrl+C shut down the HTTP server even while stdin is blocked.
        std::thread::Builder::new()
            .name("savalet-terminal".into())
            .spawn(move || {
                if let Err(err) = crate::client::run(addr, crate::client::Action::Tui) {
                    eprintln!("终端已关闭，{err}");
                }
                let _ = exit.send(());
            })?;
    }
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {},
                _ = done, if interactive => {},
            }
        })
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
        if (state.core.is_some() && headers.contains_key("origin"))
            || !provided.is_some_and(|provided| constant_time_eq(provided, token.as_bytes()))
        {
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

pub(crate) fn constant_time_eq(provided: &[u8], expected: &[u8]) -> bool {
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
    headers: HeaderMap,
) -> Result<Json<HealthResult>, (StatusCode, String)> {
    if state.core.is_some() && !admin(&state, &headers) {
        return Err((StatusCode::UNAUTHORIZED, "UNAUTHORIZED".into()));
    }
    match tokio::task::spawn_blocking(move || state.daemon.health()).await {
        Ok(Ok(health)) => Ok(Json(health)),
        Ok(Err(err)) => Err((StatusCode::INTERNAL_SERVER_ERROR, err.to_string())),
        Err(err) => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("健康检查线程失败: {err}"),
        )),
    }
}

fn authorized(headers: &HeaderMap, token: &str) -> bool {
    !headers.contains_key("origin")
        && headers
            .get(AUTHORIZATION)
            .and_then(|h| h.as_bytes().strip_prefix(b"Bearer "))
            .is_some_and(|raw| constant_time_eq(raw, token.as_bytes()))
}

fn admin(state: &ServerState, headers: &HeaderMap) -> bool {
    state
        .ipc_token
        .as_deref()
        .is_some_and(|secret| authorized(headers, secret))
}

fn private_json(status: StatusCode, value: Value) -> Response {
    (status, [("cache-control", "no-store")], Json(value)).into_response()
}

async fn runtime(
    State(state): State<ServerState>,
    headers: HeaderMap,
    Json(body): Json<savalet_protocol::RuntimeRequest>,
) -> Response {
    if !admin(&state, &headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(core) = state.core else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if let savalet_protocol::RuntimeRequest::Attach {
        config_path,
        data_dir,
        sqlite_path,
        supervised,
    } = body
    {
        // The supervised launcher connects while its parent is still waiting for readiness.
        // Never acquire the wake mutex on this path.
        return match tokio::task::spawn_blocking(move || {
            core.attach(config_path, data_dir, sqlite_path, supervised)
        })
        .await
        {
            Ok(Ok(())) => private_json(StatusCode::OK, serde_json::json!({"attached":true})),
            Ok(Err(code)) => private_json(StatusCode::CONFLICT, serde_json::json!({"error":code})),
            Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        };
    }
    if core.extension.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    match tokio::task::spawn_blocking(move || core.extension.as_ref().unwrap().control(&body)).await
    {
        Ok(Ok(data)) => private_json(StatusCode::OK, data),
        Ok(Err(code)) => private_json(StatusCode::BAD_REQUEST, serde_json::json!({"error":code})),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn brief(
    State(state): State<ServerState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let Some(core) = state.core else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !authorized(&headers, &core.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    match tokio::task::spawn_blocking(move || core.call(&state.daemon, "savalet_brief", body)).await
    {
        Ok(Ok(data)) => private_json(StatusCode::OK, data),
        Ok(Err(code)) => private_json(
            if code == "SCOPE_FORBIDDEN" {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::BAD_REQUEST
            },
            serde_json::json!({"error":code}),
        ),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn mcp(
    State(state): State<ServerState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    use serde_json::json;
    let Some(core) = state.core else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !authorized(&headers, &core.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let id = body["id"].clone();
    let error = |code: i32, message: &str| {
        private_json(
            StatusCode::OK,
            json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}),
        )
    };
    let method = body["method"].as_str().unwrap_or("");
    if body["jsonrpc"] != "2.0"
        || method.is_empty()
        || !(id.is_number() || id.is_string() || id.is_null())
    {
        return error(-32600, "Invalid request");
    }
    if body.get("id").is_none() {
        return StatusCode::ACCEPTED.into_response();
    }
    let params = &body["params"];
    let info = json!({"name":"savalet-core","version":env!("CARGO_PKG_VERSION")});
    let modern = params["_meta"].get("io.modelcontextprotocol/protocolVersion");
    if let Some(version) = modern
        && (version != "2026-07-28"
            || !params["_meta"]["io.modelcontextprotocol/clientCapabilities"].is_object())
    {
        return error(-32602, "Unsupported protocol metadata");
    }
    let mut result = match method {
        "initialize" => {
            let version = match params["protocolVersion"].as_str() {
                Some(v @ ("2024-11-05" | "2025-03-26" | "2025-06-18")) => v,
                _ => "2025-06-18",
            };
            json!({"protocolVersion":version,"serverInfo":info,"capabilities":{"tools":{"listChanged":false}}})
        }
        "server/discover" => {
            json!({"serverInfo":info,"supportedVersions":["2026-07-28","2025-06-18","2025-03-26","2024-11-05"],"capabilities":{"tools":{}}})
        }
        "ping" => json!({}),
        "tools/list" => core.tools(),
        "tools/call" => {
            let Some(name) = params["name"].as_str() else {
                return error(-32602, "Missing tool name");
            };
            let name = name.to_owned();
            let args = params["arguments"].clone();
            let reply =
                tokio::task::spawn_blocking(move || core.call(&state.daemon, &name, args)).await;
            let (text, failed) = match reply {
                Ok(Ok(Value::String(s))) => (s, false),
                Ok(Ok(v)) => (v.to_string(), false),
                Ok(Err(reason)) => (reason, true),
                Err(_) => ("INTERNAL_ERROR".to_owned(), true),
            };
            json!({"content":[{"type":"text","text":text}],"isError":failed})
        }
        _ => return error(-32601, "Method not found"),
    };
    if modern.is_some() {
        result["resultType"] = json!("complete");
        result["_meta"] = json!({"io.modelcontextprotocol/serverInfo":info})
    }
    private_json(
        StatusCode::OK,
        json!({"jsonrpc":"2.0","id":id,"result":result}),
    )
}

async fn personal(State(state): State<ServerState>, request: axum::extract::Request) -> Response {
    if !admin(&state, request.headers()) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(core) = state.core else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(bytes) = axum::body::to_bytes(request.into_body(), 64 * 1024 * 1024).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    tokio::task::spawn_blocking(move || {
        let cmd = match serde_json::from_slice(&bytes) {
            Ok(v) => v,
            Err(_) => return StatusCode::BAD_REQUEST.into_response(),
        };
        match core.personal.handle(cmd) {
            Ok(value) => private_json(StatusCode::OK, value),
            Err(code) => private_json(
                match code {
                    "STORE_CONFLICT" => StatusCode::CONFLICT,
                    "STORE_UNAVAILABLE" => StatusCode::SERVICE_UNAVAILABLE,
                    _ => StatusCode::BAD_REQUEST,
                },
                serde_json::json!({"error":code}),
            ),
        }
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}
