//! Savalet 常驻数据面守护进程（`savaletd`）。
//!
//! 本可执行入口只负责装配底层 crates 与暴露 Local IPC v1 接口，
//! 具体监听循环、SQLite 初始化与本地 IPC Server 监听由工作包 A（OpenCode）实现。

use savalet_protocol::{HealthResult, IpcResponse, IPC_PROTOCOL_VERSION};

fn main() {
    let health = IpcResponse::success(
        "boot_check",
        HealthResult {
            version: format!("0.1.0-skeleton ({IPC_PROTOCOL_VERSION})"),
            workspaces_ready: 0,
            index_queue_depth: 0,
        },
    );
    let output = serde_json::to_string_pretty(&health).expect("serialize health response");
    println!("{output}");
}
