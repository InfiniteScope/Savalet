//! One authenticated connection per session. The byte stream stays ordered even
//! when the UI is rendering slowly or the terminal is in a background tab.
use super::{BridgeState, OutputQuery, authorize};
use crate::pty::{PtyManager, PtyOutputPage};
use axum::{
    Json,
    extract::{
        Path, Query, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::Response,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::sync::watch;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Command {
    Input { data: String },
    Resize { cols: u16, rows: u16 },
    Ack { cursor: u64 },
}

#[derive(Serialize)]
struct OutputFrame {
    text: String,
    cursor: u64,
    dropped: bool,
    replay: bool,
    alive: bool,
    exit_code: Option<u32>,
}

pub(super) async fn open(
    State(state): State<BridgeState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<OutputQuery>,
    ws: WebSocketUpgrade,
) -> Result<Response, (StatusCode, Json<Value>)> {
    authorize(&headers, &state.token)?;
    let (changed, history) = state
        .pty
        .subscribe(&id, query.cursor.unwrap_or(0))
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(json!({"error": "PTY_SESSION_NOT_FOUND"})),
            )
        })?;
    // A JSON-escaped 8 KiB input can occupy up to 48 KiB on the wire.
    Ok(ws
        .max_message_size(52 * 1024)
        .max_frame_size(52 * 1024)
        .on_upgrade(move |socket| run(socket, state.pty, id, history, changed)))
}

async fn run(
    mut socket: WebSocket,
    pty: PtyManager,
    id: String,
    history: PtyOutputPage,
    mut changed: watch::Receiver<()>,
) {
    let mut waiting = false;
    let mut cursor = history.next_cursor;
    let mut initial = Some(history);
    let mut dirty = true;
    loop {
        // Coalesce wakeups until xterm has parsed the previous batch. Input and
        // resize still pass immediately while the output side waits for its ack.
        if dirty && !waiting {
            dirty = false;
            let replay = initial.is_some();
            let page = if let Some(page) = initial.take() {
                page
            } else {
                changed.borrow_and_update();
                let Ok(page) = pty.read_output(&id, cursor) else {
                    break;
                };
                page
            };
            if !page.chunks.is_empty() || !page.alive {
                cursor = page.next_cursor;
                let Ok(frame) = serde_json::to_string(&OutputFrame {
                    text: page.chunks.into_iter().map(|c| c.data).collect(),
                    cursor,
                    dropped: page.dropped,
                    replay,
                    alive: page.alive,
                    exit_code: page.exit_code,
                }) else {
                    break;
                };
                if socket.send(Message::Text(frame.into())).await.is_err() || !page.alive {
                    break;
                }
                waiting = true;
            }
        }
        tokio::select! {
            result = changed.changed(), if !waiting => {
                if result.is_err() { break; }
                dirty = true;
            }
            // Some Windows backends keep the read handle open after shell exit.
            _ = tokio::time::sleep(Duration::from_secs(if waiting { 30 } else { 2 })) => {
                if waiting { break; }
                dirty = true;
            }
            frame = socket.recv() => {
                let Some(Ok(message)) = frame else { break };
                let data = match message {
                    Message::Text(value) => value,
                    Message::Ping(_) | Message::Pong(_) => continue,
                    _ => break,
                };
                let Ok(command) = serde_json::from_str::<Command>(&data) else { break };
                if let Command::Ack { cursor: ack } = command {
                    if !waiting || ack != cursor { break; }
                    waiting = false;
                    continue;
                }
                let manager = pty.clone();
                let session = id.clone();
                let result = tokio::task::spawn_blocking(move || match command {
                    Command::Input { data } => manager.write_input(&session, &data),
                    Command::Resize { cols, rows } => manager.resize(&session, cols, rows),
                    Command::Ack { .. } => unreachable!(),
                }).await;
                if !matches!(result, Ok(Ok(()))) { break; }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Command;

    #[test]
    fn stream_only_accepts_typed_input_resize_and_ack() {
        for command in [
            r#"{"type":"input","data":"中文\r"}"#,
            r#"{"type":"resize","cols":90,"rows":25}"#,
            r#"{"type":"ack","cursor":17}"#,
        ] {
            assert!(serde_json::from_str::<Command>(command).is_ok());
        }
        for command in [
            r#"{"type":"spawn","cwd":"."}"#,
            r#"{"type":"input","data":"text","session_id":"other"}"#,
            r#"{"type":"resize","cols":65536,"rows":25}"#,
            r#"{"type":"ack","cursor":-1}"#,
        ] {
            assert!(serde_json::from_str::<Command>(command).is_err());
        }
    }
}
