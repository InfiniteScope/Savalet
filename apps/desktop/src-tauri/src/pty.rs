//! 基于 `portable-pty` 的多标签轻量终端会话管理器（仅 Tauri 桌面端本地宿主可用）。
//!
//! 安全边界：
//! - 只由本机受随机令牌保护的回环桥调用，且上层 `apps/server` 已做 `harness-dock` 开关与路径边界校验；
//! - 输出采用有界环形缓冲区（上限 512 块 / 256 KiB）防止长日志撑爆内存；
//! - 桌面端退出时自动终止所有残留子进程。

use chrono::Utc;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;
use uuid::Uuid;

const MAX_SESSIONS: usize = 8;
const MAX_CHUNKS_PER_SESSION: usize = 512;
const MAX_BUFFER_BYTES: usize = 256 * 1024;
const MAX_INPUT_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PtySessionInfo {
    pub session_id: String,
    pub title: String,
    pub cwd: String,
    pub preset: String,
    pub command: String,
    pub alive: bool,
    pub exit_code: Option<u32>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PtyOutputChunk {
    pub seq: u64,
    pub data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PtyOutputPage {
    pub session_id: String,
    pub chunks: Vec<PtyOutputChunk>,
    pub next_cursor: u64,
    pub first_seq: u64,
    pub dropped: bool,
    pub alive: bool,
    pub exit_code: Option<u32>,
}

#[derive(Debug, Deserialize)]
pub struct SpawnPtyRequest {
    pub cwd: String,
    pub title: Option<String>,
    pub preset: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

struct OutputBuffer {
    chunks: VecDeque<PtyOutputChunk>,
    total_bytes: usize,
    next_seq: u64,
    first_seq: u64,
    alive: bool,
    exit_code: Option<u32>,
}

impl OutputBuffer {
    fn new() -> Self {
        Self {
            chunks: VecDeque::new(),
            total_bytes: 0,
            next_seq: 1,
            first_seq: 1,
            alive: true,
            exit_code: None,
        }
    }

    fn push(&mut self, data: String) {
        if data.is_empty() {
            return;
        }
        let seq = self.next_seq;
        self.next_seq += 1;
        self.total_bytes += data.len();
        self.chunks.push_back(PtyOutputChunk { seq, data });
        while self.chunks.len() > MAX_CHUNKS_PER_SESSION || self.total_bytes > MAX_BUFFER_BYTES {
            if let Some(removed) = self.chunks.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(removed.data.len());
                self.first_seq = removed.seq + 1;
            } else {
                break;
            }
        }
    }

    fn page(&self, session_id: &str, cursor: u64) -> PtyOutputPage {
        let start = cursor.saturating_add(1).saturating_sub(self.first_seq) as usize;
        let chunks = self.chunks.iter().skip(start).cloned().collect();
        PtyOutputPage {
            session_id: session_id.to_string(),
            chunks,
            next_cursor: self.next_seq.saturating_sub(1).max(cursor),
            first_seq: self.first_seq,
            dropped: cursor.saturating_add(1) < self.first_seq,
            alive: self.alive,
            exit_code: self.exit_code,
        }
    }
}

#[derive(Default)]
struct Utf8Decoder {
    tail: Vec<u8>,
}

impl Utf8Decoder {
    fn push(&mut self, bytes: &[u8]) -> String {
        self.tail.extend_from_slice(bytes);
        let mut remaining = self.tail.as_slice();
        let mut text = String::with_capacity(remaining.len());
        while !remaining.is_empty() {
            match std::str::from_utf8(remaining) {
                Ok(valid) => {
                    text.push_str(valid);
                    remaining = &[];
                }
                Err(error) => {
                    let (valid, rest) = remaining.split_at(error.valid_up_to());
                    text.push_str(std::str::from_utf8(valid).expect("valid UTF-8 prefix"));
                    remaining = rest;
                    let Some(invalid_bytes) = error.error_len() else {
                        break;
                    };
                    text.push('\u{fffd}');
                    remaining = &remaining[invalid_bytes..];
                }
            }
        }
        let consumed = self.tail.len() - remaining.len();
        self.tail.drain(..consumed);
        text
    }

    fn finish(&mut self) -> String {
        String::from_utf8_lossy(&std::mem::take(&mut self.tail)).into_owned()
    }
}

struct PtySession {
    info: PtySessionInfo,
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    child: Box<dyn Child + Send + Sync>,
    output: Arc<Mutex<OutputBuffer>>,
    changed: watch::Sender<()>,
}

struct PtyPool {
    sessions: HashMap<String, PtySession>,
    pending_spawns: usize,
    closed: bool,
}

#[derive(Clone)]
pub struct PtyManager {
    pool: Arc<Mutex<PtyPool>>,
}

struct SpawnSlotGuard {
    pool: Arc<Mutex<PtyPool>>,
    committed: bool,
}

impl Drop for SpawnSlotGuard {
    fn drop(&mut self) {
        if !self.committed {
            let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
            guard.pending_spawns = guard.pending_spawns.saturating_sub(1);
        }
    }
}

impl Default for PtyManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            pool: Arc::new(Mutex::new(PtyPool {
                sessions: HashMap::new(),
                pending_spawns: 0,
                closed: false,
            })),
        }
    }

    pub fn list(&self) -> Vec<PtySessionInfo> {
        let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
        let mut list = Vec::with_capacity(guard.sessions.len());
        for session in guard.sessions.values_mut() {
            refresh_child_status(session);
            let buf = session.output.lock().unwrap_or_else(|e| e.into_inner());
            let mut info = session.info.clone();
            info.alive = buf.alive;
            info.exit_code = buf.exit_code;
            list.push(info);
        }
        list.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        list
    }

    pub fn spawn(&self, req: SpawnPtyRequest) -> Result<PtySessionInfo, String> {
        let cwd_path = validate_pty_cwd(&req.cwd)?;
        {
            let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
            if guard.closed {
                return Err("PTY_MANAGER_CLOSED".to_string());
            }
            if guard.sessions.len() + guard.pending_spawns >= MAX_SESSIONS {
                return Err(format!("最多同时打开 {MAX_SESSIONS} 个终端会话，请先关闭闲置标签。"));
            }
            guard.pending_spawns += 1;
        }
        let mut slot_guard = SpawnSlotGuard {
            pool: Arc::clone(&self.pool),
            committed: false,
        };

        let preset = req
            .preset
            .as_deref()
            .unwrap_or("shell")
            .trim()
            .to_lowercase();
        let (program, args, display_cmd, default_title) = resolve_preset(&preset)?;
        let cols = req.cols.unwrap_or(100).clamp(20, 512);
        let rows = req.rows.unwrap_or(24).clamp(5, 200);

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|err| format!("创建本地 PTY 失败: {err}"))?;

        let mut cmd = CommandBuilder::new(&program);
        for arg in &args {
            cmd.arg(arg);
        }
        cmd.cwd(&cwd_path);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "Savalet");
        // 不向交互终端透传桌面桥接内部密钥，避免子进程误用内部通道。
        cmd.env_remove("SAVALET_DESKTOP_HOST");
        cmd.env_remove("SAVALET_DESKTOP_PARENT_PIPE");
        #[cfg(unix)]
        if let Some(path) = terminal_path() {
            cmd.env("PATH", path);
        }
        cmd.env_remove("SAVALET_DESKTOP_BRIDGE_TOKEN");
        cmd.env_remove("SAVALET_DESKTOP_BRIDGE_URL");
        cmd.env_remove("SAVALET_IPC_TOKEN");
        cmd.env_remove("SAVALET_CORE_TOKEN");
        cmd.env_remove("SAVALET_CORE_ENDPOINT");

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|err| format!("读取 PTY 输出流失败: {err}"))?;
        let writer = Arc::new(Mutex::new(
            pair.master
                .take_writer()
                .map_err(|err| format!("获取 PTY 输入流失败: {err}"))?,
        ));

        let output = Arc::new(Mutex::new(OutputBuffer::new()));
        let (changed, _) = watch::channel(());
        let notify = changed.clone();
        let output_reader = Arc::clone(&output);
        let writer_responder = Arc::clone(&writer);
        let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
        if guard.closed {
            return Err("PTY_MANAGER_CLOSED".to_string());
        }
        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|err| format!("启动终端命令 `{program}` 失败: {err}"))?;
        drop(pair.slave);

        let reader_thread = std::thread::Builder::new()
            .name("savalet-pty-reader".to_string())
            .spawn(move || {
                let mut raw = [0u8; 4096];
                let mut probe_tail = String::new();
                let mut decoder = Utf8Decoder::default();
                loop {
                    match reader.read(&mut raw) {
                        Ok(0) | Err(_) => {
                            let mut guard = output_reader.lock().unwrap_or_else(|e| e.into_inner());
                            guard.push(decoder.finish());
                            guard.alive = false;
                            drop(guard);
                            notify.send_replace(());
                            break;
                        }
                        Ok(n) => {
                            let text = decoder.push(&raw[..n]);
                            // Once a terminal is attached it knows the real cursor position.
                            // Only answer ConPTY startup probes while there is no renderer.
                            if notify.receiver_count() > 0 {
                                probe_tail.clear();
                                if !text.is_empty() {
                                    output_reader.lock().unwrap_or_else(|e| e.into_inner()).push(text);
                                    notify.send_replace(());
                                }
                                continue;
                            }
                            let mut pending = format!("{probe_tail}{text}");
                            let mut auto_reply = Vec::new();
                            while let Some(pos) = pending.find("\u{1b}[6n") {
                                auto_reply.extend_from_slice(b"\x1b[1;1R");
                                pending = pending[pos + 4..].to_string();
                            }
                            if let Some(pos) = pending.find("\u{1b}[0c") {
                                auto_reply.extend_from_slice(b"\x1b[?1;2c");
                                pending = pending[pos + 4..].to_string();
                            } else if let Some(pos) = pending.find("\u{1b}[c") {
                                auto_reply.extend_from_slice(b"\x1b[?1;2c");
                                pending = pending[pos + 3..].to_string();
                            }
                            if !auto_reply.is_empty() {
                                if let Ok(mut w) = writer_responder.lock() {
                                    let _ = w.write_all(&auto_reply);
                                    let _ = w.flush();
                                }
                            }
                            probe_tail = pending
                                .chars()
                                .rev()
                                .take(6)
                                .collect::<String>()
                                .chars()
                                .rev()
                                .collect();
                            let cleaned = text.replace("\u{1b}[6n", "");
                            if !cleaned.is_empty() {
                                let mut guard = output_reader.lock().unwrap_or_else(|e| e.into_inner());
                                guard.push(cleaned);
                                drop(guard);
                                notify.send_replace(());
                            }
                        }
                    }
                }
            });
        if let Err(err) = reader_thread {
            let _ = terminate_child(child.as_mut());
            return Err(format!("启动终端输出读取线程失败: {err}"));
        }

        let session_id = format!("pty_{}", Uuid::new_v4().simple());
        let title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(48).collect::<String>())
            .unwrap_or_else(|| default_title.to_string());

        let info = PtySessionInfo {
            session_id: session_id.clone(),
            title,
            cwd: cwd_path.to_string_lossy().into_owned(),
            preset,
            command: display_cmd,
            alive: true,
            exit_code: None,
            created_at: Utc::now().to_rfc3339(),
        };

        guard.pending_spawns = guard.pending_spawns.saturating_sub(1);
        slot_guard.committed = true;
        guard.sessions.insert(
            session_id,
            PtySession {
                info: info.clone(),
                master: pair.master,
                writer,
                child,
                output,
                changed,
            },
        );
        Ok(info)
    }

    pub(crate) fn subscribe(
        &self,
        session_id: &str,
        cursor: u64,
    ) -> Option<(watch::Receiver<()>, PtyOutputPage)> {
        let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
        let session = guard.sessions.get_mut(session_id)?;
        refresh_child_status(session);
        // Take the snapshot and subscribe under the same lock, before any
        // live cursor/device query can be mistaken for replayed history.
        let buf = session.output.lock().unwrap_or_else(|e| e.into_inner());
        Some((session.changed.subscribe(), buf.page(session_id, cursor)))
    }

    pub fn read_output(&self, session_id: &str, cursor: u64) -> Result<PtyOutputPage, String> {
        let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
        let session = guard
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| "PTY_SESSION_NOT_FOUND".to_string())?;
        refresh_child_status(session);
        let buf = session.output.lock().unwrap_or_else(|e| e.into_inner());
        Ok(buf.page(session_id, cursor))
    }

    pub fn write_input(&self, session_id: &str, data: &str) -> Result<(), String> {
        if data.len() > MAX_INPUT_BYTES {
            return Err("输入长度超出单次 8 KiB 上限".to_string());
        }
        let writer = {
            let guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
            let session = guard
                .sessions
                .get(session_id)
                .ok_or_else(|| "PTY_SESSION_NOT_FOUND".to_string())?;
            Arc::clone(&session.writer)
        };
        let mut w = writer.lock().unwrap_or_else(|e| e.into_inner());
        w.write_all(data.as_bytes())
            .map_err(|err| format!("写入终端失败: {err}"))?;
        let _ = w.flush();
        Ok(())
    }

    pub fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
        let session = guard
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| "PTY_SESSION_NOT_FOUND".to_string())?;
        session
            .master
            .resize(PtySize {
                rows: rows.clamp(5, 200),
                cols: cols.clamp(20, 512),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|err| format!("调整终端尺寸失败: {err}"))
    }

    pub fn kill(&self, session_id: &str) -> Result<bool, String> {
        let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
        let Some(session) = guard.sessions.get_mut(session_id) else {
            return Ok(false);
        };
        terminate_child(session.child.as_mut())?;
        guard.sessions.remove(session_id);
        Ok(true)
    }

    pub fn shutdown(&self) {
        let sessions = {
            let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
            guard.closed = true;
            std::mem::take(&mut guard.sessions)
        };
        for (_, mut session) in sessions {
            let _ = terminate_child(session.child.as_mut());
        }
    }
}

fn terminate_child(child: &mut dyn Child) -> Result<(), String> {
    #[cfg(windows)]
    if let Some(pid) = child.process_id() {
        crate::sidecar::kill_windows_process_tree(pid);
    }
    let kill_result = child.kill();
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return Ok(()),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            Ok(None) => {
                return Err(kill_result.err().map_or_else(
                    || "等待终端退出超时".to_string(),
                    |err| format!("停止终端失败: {err}"),
                ));
            }
            Err(err) => return Err(format!("检查终端退出状态失败: {err}")),
        }
    }
}

fn refresh_child_status(session: &mut PtySession) {
    if let Ok(Some(status)) = session.child.try_wait() {
        let mut buf = session.output.lock().unwrap_or_else(|e| e.into_inner());
        buf.alive = false;
        buf.exit_code = Some(status.exit_code());
    }
}

fn validate_pty_cwd(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("无效的工作目录路径".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_dir() {
        return Err("目标工作目录不存在".to_string());
    }
    // 保留真实路径检查，仅在安全等价时移除 Windows 扩展路径前缀，兼容 PowerShell。
    let canonical = dunce::canonicalize(path).map_err(|_| "无法解析目标工作目录".to_string())?;
    if canonical.parent().is_none() {
        return Err("禁止直接在磁盘或文件系统根目录启动终端".to_string());
    }
    Ok(canonical)
}

#[cfg(unix)]
fn terminal_path() -> Option<std::ffi::OsString> {
    // Finder and desktop launchers do not read interactive shell startup files.
    // Keep the user's current order and append actual per-user tool directories.
    let mut paths: Vec<_> = std::env::var_os("PATH")
        .map(|raw| std::env::split_paths(&raw).collect())
        .unwrap_or_default();
    let mut add = |path: PathBuf| {
        if path.is_dir() && !paths.contains(&path) {
            paths.push(path);
        }
    };
    for path in ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"] {
        add(path.into());
    }
    if let Some(home) = std::env::home_dir() {
        for path in [".local/bin", ".kimi-code/bin", ".opencode/bin", ".cargo/bin",
            ".bun/bin", ".volta/bin", ".local/share/pnpm", "Library/pnpm", "bin"] {
            add(home.join(path));
        }
    }
    std::env::join_paths(paths).ok()
}

#[cfg(unix)]
fn interactive_shell() -> String {
    std::env::var("SHELL").ok().filter(|s| {
        let path = Path::new(s);
        path.is_absolute() && path.is_file()
    }).unwrap_or_else(|| {
        if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/sh" }.to_owned()
    })
}

fn resolve_preset(preset: &str) -> Result<(String, Vec<String>, String, &'static str), String> {
    #[cfg(windows)]
    let default_shell = (
        "powershell.exe".to_string(),
        vec!["-NoLogo".to_string()],
        "powershell.exe".to_string(),
        "PowerShell",
    );
    #[cfg(not(windows))]
    let default_shell = {
        let sh = interactive_shell();
        let label = match Path::new(&sh).file_name().and_then(|s| s.to_str()) {
            Some("zsh") => "zsh",
            Some("bash") => "bash",
            Some("fish") => "fish",
            _ => "Shell",
        };
        (sh.clone(), vec![], sh, label)
    };

    match preset {
        "" | "shell" => Ok(default_shell),
        "claude" => Ok(wrap_cli_preset("claude", "Claude Code")),
        "codex" => Ok(wrap_cli_preset("codex", "Codex")),
        "opencode" => Ok(wrap_cli_preset("opencode", "OpenCode")),
        "agy" => Ok(wrap_cli_preset("agy", "Antigravity")),
        "kimi" => Ok(wrap_cli_preset("kimi", "Kimi Code")),
        "dsh" => Ok(wrap_cli_preset("dsh", "DeepSeek Harness")),
        _ => Err(format!("不支持的终端预设: {preset}")),
    }
}

fn wrap_cli_preset(binary: &str, label: &'static str) -> (String, Vec<String>, String, &'static str) {
    #[cfg(windows)]
    {
        // 通过交互式 PowerShell 启动目标 CLI；若本机未安装则给出清晰提示而不立即闪退窗口。
        let init_cmd = format!(
            "if (Get-Command {binary} -ErrorAction SilentlyContinue) {{ {binary} }} else {{ Write-Host '[Savalet] 未在 PATH 中找到 {binary}，当前已停留在交互终端，可自行输入命令。' -ForegroundColor Yellow }}"
        );
        (
            "powershell.exe".to_string(),
            vec!["-NoLogo".to_string(), "-NoExit".to_string(), "-Command".to_string(), init_cmd],
            binary.to_string(),
            label,
        )
    }
    #[cfg(not(windows))]
    {
        // Only our fixed preset names enter this POSIX command. An arbitrary login
        // shell (including fish) is passed as an argument, never parsed as code.
        let init_cmd = format!(
            "if command -v {binary} >/dev/null 2>&1; then exec {binary}; fi; echo '[Savalet] 未找到 {binary}，已停留在交互终端。'; exec \"$1\""
        );
        (
            "/bin/sh".to_string(),
            vec!["-c".to_string(), init_cmd, "savalet".into(), interactive_shell()],
            binary.to_string(),
            label,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn preserves_utf8_characters_split_across_reads() {
        let mut decoder = Utf8Decoder::default();
        let bytes = "中🦀".as_bytes();
        assert_eq!(decoder.push(&bytes[..2]), "");
        assert_eq!(decoder.push(&bytes[2..6]), "中");
        assert_eq!(decoder.push(&bytes[6..]), "🦀");
        assert_eq!(decoder.push(&[0xff, b'x', 0xe4]), "�x");
        assert_eq!(decoder.finish(), "�");
    }

    #[test]
    fn reports_the_first_retained_sequence_after_eviction() {
        let mut buffer = OutputBuffer::new();
        buffer.push("initial".to_string());
        assert!(!buffer.page("session", 0).dropped);
        for _ in 0..MAX_CHUNKS_PER_SESSION {
            buffer.push("chunk".to_string());
        }
        let page = buffer.page("session", 0);
        assert!(page.dropped);
        assert_eq!(page.first_seq, 2);
        assert!(!buffer.page("session", 1).dropped);
        assert_eq!(page.first_seq, page.chunks[0].seq);
        assert!(!buffer.page("session", page.next_cursor).dropped);
    }

    #[test]
    fn rejects_invalid_and_root_cwd() {
        assert!(validate_pty_cwd("").is_err());
        #[cfg(windows)]
        assert!(validate_pty_cwd("C:\\").is_err());
        #[cfg(not(windows))]
        assert!(validate_pty_cwd("/").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn terminal_presets_only_use_known_commands_and_pass_the_shell_as_an_argument() {
        let (sh, args, name, _) = resolve_preset("opencode").unwrap();
        assert_eq!(sh, "/bin/sh");
        assert_eq!(name, "opencode");
        assert_eq!(args.last().unwrap(), &interactive_shell());
        assert!(args[1].contains("exec \"$1\""));
        assert!(resolve_preset("other; break").is_err());
    }

    #[test]
    fn spawns_real_pty_writes_command_reads_output_and_kills() {
        let manager = PtyManager::new();
        let cwd = std::env::current_dir().unwrap();
        let session = manager
            .spawn(SpawnPtyRequest {
                cwd: cwd.to_string_lossy().into_owned(),
                title: Some("Smoke".to_string()),
                preset: Some("shell".to_string()),
                cols: Some(90),
                rows: Some(24),
            })
            .expect("should spawn local shell PTY");

        assert_eq!(session.title, "Smoke");
        assert!(manager.list().iter().any(|s| s.session_id == session.session_id));

        manager
            .resize(&session.session_id, 110, 30)
            .expect("resize should succeed");
        manager
            .write_input(&session.session_id, "echo SAVALET_PTY_OK\r\n")
            .expect("write should succeed");

        let deadline = Instant::now() + Duration::from_secs(12);
        let mut cursor = 0u64;
        let mut collected = String::new();
        while Instant::now() < deadline {
            let page = manager.read_output(&session.session_id, cursor).unwrap();
            cursor = page.next_cursor;
            for chunk in page.chunks {
                collected.push_str(&chunk.data);
            }
            if collected.contains("SAVALET_PTY_OK") {
                break;
            }
            std::thread::sleep(Duration::from_millis(80));
        }
        assert!(
            collected.contains("SAVALET_PTY_OK"),
            "expected PTY echo output, got: {collected:?}"
        );

        assert!(manager.kill(&session.session_id).unwrap());
        assert!(manager.list().is_empty());
    }
}
