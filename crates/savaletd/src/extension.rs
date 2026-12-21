//! One optional workbench process per core. Commands, argv and cwd are never supplied by HTTP.
mod history;

use savalet_protocol::AgentHistorySource;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Write},
    net::SocketAddr,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

pub struct Extension {
    runner: Arc<Runner>,
}

struct Runner {
    launcher: PathBuf,
    config: PathBuf,
    ipc: String,
    token: String,
    state: Mutex<Option<Running>>,
    history: Option<mpsc::Sender<history::Signal>>,
    generation: AtomicU64,
}

struct Running {
    child: Child,
    port: u16,
    closing: Arc<AtomicBool>,
}

impl Drop for Running {
    fn drop(&mut self) {
        // EOF requests graceful shutdown even if the parent is interrupted.
        drop(self.child.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.child.try_wait().ok().flatten().is_none() {
            if Instant::now() > deadline {
                let _ = self.child.kill();
                let _ = self.child.wait();
                break;
            }
            thread::sleep(Duration::from_millis(40));
        }
    }
}

impl Extension {
    pub fn new(config: &Path, addr: SocketAddr, token: &str) -> Result<Self, String> {
        let launcher = std::env::current_dir()
            .map_err(|_| "无法定位工作台目录")?
            .join("scripts/start-local.mjs");
        if !launcher.is_file() {
            return Err("--workbench 要求从已安装工作台的 Savalet 根目录启动".into());
        }
        let (history, events) = mpsc::channel();
        let home = std::env::home_dir().and_then(|p| p.canonicalize().ok());
        let runner = Arc::new(Runner {
            launcher,
            config: config.canonicalize().map_err(|_| "无法读取配置路径")?,
            ipc: format!("http://{addr}/ipc/v1"),
            token: token.into(),
            state: Mutex::new(None),
            history: home.as_ref().map(|_| history),
            generation: AtomicU64::new(0),
        });
        if let Some(home) = home {
            let weak = Arc::downgrade(&runner);
            thread::Builder::new()
                .name("agent-history".into())
                .spawn(move || history::monitor(home, weak, events))
                .map_err(|_| "无法启动对话事件监听线程")?;
        }
        Ok(Self { runner })
    }

    pub fn control(&self, body: &savalet_protocol::RuntimeRequest) -> Result<Value, &'static str> {
        self.runner.control(body, None)
    }
}

impl Drop for Extension {
    fn drop(&mut self) {
        if let Some(tx) = &self.runner.history {
            let _ = tx.send(history::Signal::Stop);
        }
    }
}

impl Runner {
    fn control(
        &self,
        body: &savalet_protocol::RuntimeRequest,
        history: Option<AgentHistorySource>,
    ) -> Result<Value, &'static str> {
        let mut guard = self.state.lock().map_err(|_| "RUNTIME_UNAVAILABLE")?;
        if let Some(r) = guard.as_mut()
            && (r.closing.load(Ordering::Acquire)
                || r.child
                    .try_wait()
                    .map_err(|_| "RUNTIME_UNAVAILABLE")?
                    .is_some())
        {
            guard.take();
        }
        match body {
            savalet_protocol::RuntimeRequest::Wake => {
                if let Some(r) = guard.as_mut() {
                    let input = r.child.stdin.as_mut().ok_or("RUNTIME_EXITING")?;
                    if let Some(source) = history {
                        let id = serde_json::to_value(source).map_err(|_| "RUNTIME_UNAVAILABLE")?;
                        let id = id.as_str().ok_or("RUNTIME_UNAVAILABLE")?;
                        writeln!(input, "history {id}").map_err(|_| "RUNTIME_EXITING")?;
                    } else {
                        writeln!(input, "wake").map_err(|_| "RUNTIME_EXITING")?;
                    }
                } else {
                    *guard = Some(self.start()?);
                }
            }
            savalet_protocol::RuntimeRequest::Status => {}
            savalet_protocol::RuntimeRequest::Attach { .. } => return Err("INVALID_ARGUMENTS"),
        }
        Ok(match guard.as_ref() {
            Some(r) => {
                json!({"running":true,"pid":r.child.id(),"url":format!("http://127.0.0.1:{}",r.port)})
            }
            None => json!({"running":false}),
        })
    }

    fn start(&self) -> Result<Running, &'static str> {
        let mut command = Command::new("node");
        command
            .env_remove("SAVALET_HISTORY_HOST")
            .env_remove("SAVALET_HISTORY_NONCE");
        // stdout also carries ordinary logs. A line inside pasted or
        // model-generated text must never grant a new directory watch.
        let nonce = if self.history.is_some() {
            let mut bytes = [0u8; 16];
            getrandom::fill(&mut bytes).map_err(|_| "RUNTIME_UNAVAILABLE")?;
            let nonce = format!("{:032x}", u128::from_le_bytes(bytes));
            command
                .env("SAVALET_HISTORY_HOST", "1")
                .env("SAVALET_HISTORY_NONCE", &nonce);
            nonce
        } else {
            String::new()
        };
        command
            .arg(&self.launcher)
            .env("SAVALET_CONFIG", &self.config)
            .env("SAVALET_CORE_ATTACHED", "1")
            .env("SAVALET_IPC_ENDPOINT", &self.ipc)
            .env("SAVALET_IPC_TOKEN", &self.token)
            .env_remove("SAVALET_CORE_TOKEN")
            .env_remove("SAVALET_CORE_SCOPES")
            .env_remove("SAVALET_CORE_ENDPOINT")
            .env_remove("SAVALET_DESKTOP_HOST")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut running = Running {
            child: command.spawn().map_err(|_| "NODE_START_FAILED")?,
            port: 0,
            closing: Arc::new(AtomicBool::new(false)),
        };
        let closing = Arc::clone(&running.closing);
        let generation = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        let history = self.history.clone();
        let stdout = running.child.stdout.take().ok_or("RUNTIME_UNAVAILABLE")?;
        let (tx, rx) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let sleep = format!("SAVALET_HISTORY_SLEEP {nonce}");
            let watch = format!("SAVALET_HISTORY_WATCH {nonce} ");
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Some(port) = line
                    .strip_prefix("SAVALET_EXTENSION_READY ")
                    .and_then(|s| s.parse::<u16>().ok())
                {
                    let _ = tx.try_send(port);
                } else if let Some(history) = &history {
                    if line == sleep {
                        closing.store(true, Ordering::Release);
                        let _ = history.send(history::Signal::Sleeping(generation));
                    } else if let Some(json) = line.strip_prefix(&watch) {
                        // Never retain stale grants on a malformed update.
                        let sources = history::parse_sources(json);
                        let _ = history.send(history::Signal::Watch(generation, sources));
                    }
                }
            }
        });
        running.port = rx
            .recv_timeout(Duration::from_secs(45))
            .map_err(|_| "WORKBENCH_START_FAILED")?;
        if running.port == 0 {
            return Err("INVALID_WORKBENCH_PORT");
        }
        Ok(running)
    }
}
