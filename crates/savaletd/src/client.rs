//! The same binary doubles as a local client. It never opens the index in client mode.
use serde_json::{Value, json};
use std::{
    error::Error,
    fs,
    io::{self, BufRead, IsTerminal, Read, Write},
    net::{SocketAddr, TcpStream},
    path::Path,
    time::Duration,
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Debug)]
pub enum Action {
    Init(String),
    Brief(String),
    Preferences(String),
    Wake,
    Status,
    Tui,
}

pub fn init(path: &Path) -> Result<()> {
    // create_dir is deliberately exclusive. Existing configurations are never edited.
    fs::create_dir(path)?;
    let root = fs::canonicalize(path)?;
    fs::create_dir(root.join("notes"))?;
    fs::create_dir(root.join("config"))?;
    fs::write(
        root.join(".gitignore"),
        ".savalet/\nconfig/savalet.local.yaml\nnotes/\n",
    )?;
    let base = root.to_str().ok_or("目录名必须是 UTF-8")?;
    #[cfg(windows)]
    let base = base
        .strip_prefix(r"\\?\")
        .unwrap_or(base)
        .replace('\\', "/");
    if base.contains(['"', '\r', '\n', '\\']) || base.starts_with("//") {
        return Err("请使用本地目录，路径不能含有引号或换行".into());
    }
    let config = root.join("config/savalet.local.yaml");
    fs::write(
        &config,
        format!(
            r#"deployment:
  mode: local
ipc:
  endpoint: http://127.0.0.1:8788/ipc/v1
storage:
  data_dir: "{base}/.savalet/data"
  sqlite_path: "{base}/.savalet/data/savalet.sqlite"
local_admin:
  enabled: true
watcher:
  enabled: true
document_parser:
  provider: disabled
embedding:
  provider: hashing
  dimensions: 256
workspaces:
  - id: notes
    name: Notes
    path: "{base}/notes"
    visibility: "ws:notes"
    default_depth: deep-index
    allow_owner_write: false
"#
        ),
    )?;
    println!(
        "已创建 {base}/config/savalet.local.yaml\n把资料放入 notes。仅向可信客户端授予 SAVALET_CORE_SCOPES=ws:notes。"
    );
    Ok(())
}

fn post(addr: SocketAddr, admin: bool, path: &str, payload: Value) -> Result<Value> {
    let env = if admin {
        "SAVALET_IPC_TOKEN"
    } else {
        "SAVALET_CORE_TOKEN"
    };
    let token = std::env::var(env).unwrap_or_default();
    if !super::core::valid_token(&token) {
        return Err(format!("请设置 {env}").into());
    }
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    stream.set_read_timeout(Some(Duration::from_secs(50)))?;
    let json = payload.to_string();
    write!(
        stream,
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Type: application/json\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{json}",
        json.len()
    )?;
    // A fixed, local axum endpoint with a single bounded JSON response, no proxies or redirects.
    const MAX: u64 = 2 * 1024 * 1024;
    let mut reply = String::new();
    stream.take(MAX + 1).read_to_string(&mut reply)?;
    let (head, body) = reply.split_once("\r\n\r\n").ok_or("无效的核心响应")?;
    let status = head
        .lines()
        .next()
        .and_then(|s| s.split_whitespace().nth(1));
    match status {
        Some("200") => (),
        Some("401") => return Err("凭据无效，请核对客户端和核心的环境变量".into()),
        Some("403") => return Err("未授权该范围".into()),
        Some("404") if admin => return Err("核心未开启 --workbench".into()),
        _ => return Err("核心请求失败，请查看守护进程日志".into()),
    }
    let len = head
        .lines()
        .filter_map(|s| s.split_once(':'))
        .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, s)| s.trim().parse::<usize>().ok());
    if reply.len() > MAX as usize || len != Some(body.len()) {
        return Err("核心响应不完整".into());
    }
    Ok(serde_json::from_str(body)?)
}

fn display(s: &str) {
    println!(
        "{}",
        s.chars()
            .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
            .collect::<String>()
    );
}

pub fn run(addr: SocketAddr, cmd: Action) -> Result<()> {
    if !addr.ip().is_loopback() || addr.port() == 0 {
        return Err("请用 --port 指定核心实际监听的回环端口".into());
    }
    match cmd {
        Action::Init(_) => unreachable!(),
        Action::Status | Action::Wake => {
            let action = if matches!(cmd, Action::Wake) {
                "wake"
            } else {
                "status"
            };
            let result = post(addr, true, "/core/v1/runtime", json!({"action": action}))?;
            display(&result.to_string());
        }
        Action::Brief(q) => {
            let result = post(addr, false, "/api/context/brief", json!({"query":q}))?;
            let text = result["rendered_markdown"].as_str().ok_or("简报不存在")?;
            display(if text.is_empty() {
                "未找到匹配资料。"
            } else {
                text
            });
        }
        Action::Preferences(q) => {
            let result = post(
                addr,
                false,
                "/mcp",
                json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"savalet_get_user_profile","arguments":{"query":q}}}),
            )?;
            if result["result"]["isError"] != false {
                return Err("无法读取偏好，请核对 user_profile 授权和查询内容".into());
            }
            display(
                result["result"]["content"][0]["text"]
                    .as_str()
                    .ok_or("偏好响应无效")?,
            );
        }
        Action::Tui => {
            let input = io::stdin();
            let prompt = input.is_terminal();
            let mut lines = input.lock().lines();
            if prompt {
                println!("Savalet  ·  输入问题查资料    :prefs 问题    :status    :wake    :quit");
            }
            loop {
                if prompt {
                    print!("知侍 › ");
                    io::stdout().flush()?;
                }
                let Some(line) = lines.next() else { break };
                let line = line?;
                let action = match line.trim() {
                    "" => continue,
                    ":quit" => break,
                    ":status" => Action::Status,
                    ":wake" => Action::Wake,
                    q if q.starts_with(":prefs ") => Action::Preferences(q[7..].trim().into()),
                    q if q.starts_with(':') => {
                        eprintln!("可用命令为 :prefs 问题、:status、:wake、:quit");
                        continue;
                    }
                    q => Action::Brief(q.into()),
                };
                if let Err(e) = run(addr, action) {
                    eprintln!("{e}");
                }
            }
        }
    }
    Ok(())
}
