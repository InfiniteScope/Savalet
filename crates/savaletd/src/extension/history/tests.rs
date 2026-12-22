use super::*;
use std::{
    io::Write,
    process::Command,
    sync::{Mutex, atomic::AtomicU64, mpsc},
    thread,
};

struct Sandbox(PathBuf);

impl Sandbox {
    fn new() -> Self {
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).unwrap();
        let dir =
            std::env::temp_dir().join(format!("savalet-watch-{:x}", u128::from_le_bytes(bytes)));
        fs::create_dir(&dir).unwrap();
        Self(dir.canonicalize().unwrap())
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn history_watches_accept_source_ids_and_only_transcript_layouts() {
    assert_eq!(
        parse_sources(r#"["dsh","dsh"]"#),
        BTreeSet::from([Source::Dsh])
    );
    for input in [
        r#"["dsh","custom"]"#,
        r#"["../private"]"#,
        "{}",
        "null",
        "[]",
    ] {
        assert!(parse_sources(input).is_empty());
    }
    for (source, good, bad) in [
        (
            Source::Codex,
            "2026/12/21/rollout-a.jsonl",
            "2026/12/21/summary.jsonl",
        ),
        (
            Source::Claude,
            "project/one.jsonl",
            "project/subagents/one.jsonl",
        ),
        (
            Source::Dsh,
            "project/session/session.v4.jsonl.zstd",
            "project/session/log.jsonl",
        ),
        (Source::Opencode, "opencode.db-wal", "opencode.db-shm"),
        (
            Source::Antigravity,
            "247c145c-5885-462f-a5c5-8b77892d0a56/.system_generated/logs/transcript.jsonl",
            "247c145c-5885-462f-a5c5-8b77892d0a56/.system_generated/logs/transcript_full.jsonl",
        ),
        (
            Source::AntigravityCli,
            "247c145c-5885-462f-a5c5-8b77892d0a56/.system_generated/logs/transcript.jsonl",
            "unknown/.system_generated/logs/transcript.jsonl",
        ),
        (
            Source::WorkbuddyHistory,
            "项目/247c145c-5885-462f-a5c5-8b77892d0a56.jsonl",
            "project/subagent/247c145c-5885-462f-a5c5-8b77892d0a56.jsonl",
        ),
        (
            Source::QoderHistory,
            "test/247c145c-5885-462f-a5c5-8b77892d0a56.jsonl",
            "test/other/247c145c-5885-462f-a5c5-8b77892d0a56.jsonl",
        ),
        (
            Source::QoderHistory,
            "test/transcript/247c145c-5885-462f-a5c5-8b77892d0a56.jsonl",
            "test/transcript/index.jsonl",
        ),
        (
            Source::GeminiCli,
            "project/chats/session-2026-04-01T13-20-a01f.json",
            "project/chats/session-other.json",
        ),
        (
            Source::QwenCode,
            "a/chats/247c145c-5885-462f-a5c5-8b77892d0a56.jsonl",
            "a/chats/log.jsonl",
        ),
        (
            Source::KimiCode,
            "project/session_247c145c-5885-462f-a5c5-8b77892d0a56/agents/main/wire.jsonl",
            "project/session_247c145c-5885-462f-a5c5-8b77892d0a56/agents/other/wire.jsonl",
        ),
        (
            Source::CopilotCli,
            "247c145c-5885-462f-a5c5-8b77892d0a56/events.jsonl",
            "session/events.jsonl",
        ),
        (
            Source::Cline,
            "test-id/test-id.messages.json",
            "test-id/debug.log",
        ),
        (
            Source::RooCode,
            "247c145c-5885-462f-a5c5-8b77892d0a56/history_item.json",
            "247c145c-5885-462f-a5c5-8b77892d0a56/api_conversation_history.json",
        ),
    ] {
        let format = layout(source);
        assert!(format.accepts(Path::new(good)), "{source:?}");
        assert!(!format.accepts(Path::new(bad)), "{source:?}");
        assert!(!format.accepts(&Path::new("..").join(good)));
    }
}

#[test]
fn read_only_sqlite_side_effects_do_not_wake_the_workbench() {
    let dir = Sandbox::new();
    let wal = dir.0.join("opencode.db-wal");
    let changed = |path| {
        let event = notify::Event::new(notify::EventKind::Any).add_path(path);
        relevant(Source::Opencode, &dir.0, &Ok(event))
    };
    fs::write(&wal, []).unwrap();
    assert!(!changed(wal.clone()));
    fs::write(&wal, "a transaction").unwrap();
    assert!(changed(wal));
    let shm = dir.0.join("opencode.db-shm");
    fs::write(&shm, "a reader").unwrap();
    assert!(!changed(shm));
}

#[test]
fn missing_folder_is_retried_without_watching_home_or_unrelated_files() {
    let dir = Sandbox::new();
    let (tx, _rx) = mpsc::channel();
    let mut watch = SourceWatch::default();
    let source = Source::Opencode;
    watch.reconcile(&dir.0, source, &tx, true);
    assert!(watch.watcher.is_none());
    let folder = dir.0.join(layout(source).folder);
    fs::create_dir_all(&folder).unwrap();
    fs::write(folder.join("opencode.db-shm"), "ignored").unwrap();
    watch.reconcile(&dir.0, source, &tx, false);
    assert!(watch.due.is_none());
    fs::write(folder.join("opencode.db-wal"), "changed").unwrap();
    watch.reconcile(&dir.0, source, &tx, false);
    assert!(watch.due.take().is_some());
    watch.reconcile(&dir.0, source, &tx, false);
    assert!(watch.due.is_none());
}

#[test]
fn never_follows_a_linked_ancestor() {
    let dir = Sandbox::new();
    let target = dir.0.join("other");
    fs::create_dir_all(target.join("sessions")).unwrap();
    let link = dir.0.join(".codex");
    #[cfg(windows)]
    if let Err(e) = std::os::windows::fs::symlink_dir(target, link) {
        if e.raw_os_error() == Some(1314) {
            return;
        }
        panic!("{e}");
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    assert!(layout(Source::Codex).roots(&dir.0).is_empty());
}

#[test]
fn native_events_ignore_noise_and_coalesce_bursts() {
    let dir = Sandbox::new();
    let folder = dir.0.join(".dsh/sessions/project/session");
    fs::create_dir_all(&folder).unwrap();
    let (tx, rx) = mpsc::channel();
    let mut watch = SourceWatch::default();
    watch.reconcile(&dir.0, Source::Dsh, &tx, true);
    assert!(watch.watcher.is_some());
    fs::write(folder.join("not-a-record.json"), "ignored").unwrap();
    assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());
    for i in 0..8 {
        fs::write(folder.join("session.v4.jsonl.zstd"), [i]).unwrap();
    }
    assert!(matches!(
        rx.recv_timeout(Duration::from_secs(5)),
        Ok(Signal::Changed(Source::Dsh))
    ));
    assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());
}

#[test]
fn supervised_workbench_sleeps_wakes_and_revokes() {
    if Command::new("node").arg("-v").output().is_err() {
        eprintln!("Node unavailable, skipping child process integration");
        return;
    }
    let dir = Sandbox::new();
    // Mirror current_dir() in production. Node's launcher does not handle
    // Windows extended-length paths as script arguments.
    let launcher = std::env::temp_dir()
        .join(dir.0.file_name().unwrap())
        .join("fixture.mjs");
    let log = dir.0.join("log");
    fs::create_dir_all(dir.0.join(".claude/projects/project")).unwrap();
    fs::write(&launcher, r#"
        import { appendFileSync } from "node:fs";
        import { createInterface } from "node:readline";
        const nonce = process.env.SAVALET_HISTORY_NONCE;
        if (!/^[a-f0-9]{32}$/.test(nonce) || process.env.SAVALET_HISTORY_HOST !== '1') process.exit(2);
        const watch = sources => console.log('SAVALET_HISTORY_WATCH '+nonce+' '+JSON.stringify(sources));
        const note = line => appendFileSync(new URL('log',import.meta.url), line+'\n');
        watch(['claude']);
        console.log('SAVALET_HISTORY_WATCH fake []');
        console.log('SAVALET_EXTENSION_READY 1024');
        note('started');
        createInterface({input:process.stdin}).on('line',line=>{
            if(line==='sleep') {
                console.log('SAVALET_HISTORY_SLEEP '+nonce);
                process.stdin.destroy();
            }
            if(line==='off') watch([]);
            note(line);
        });
    "#).unwrap();
    let (tx, rx) = mpsc::channel();
    let runner = Arc::new(Runner {
        launcher,
        config: dir.0.join("unused"),
        ipc: String::new(),
        token: String::new(),
        state: Mutex::new(None),
        history: Some(tx.clone()),
        generation: AtomicU64::new(0),
    });
    let weak = Arc::downgrade(&runner);
    let home = dir.0.clone();
    let monitor = thread::spawn(move || monitor(home, weak, rx));
    let wait = |expected: &str| {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let output = fs::read_to_string(&log).unwrap_or_default();
            if output == expected {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "expected {expected:?}, got {output:?}"
            );
            thread::sleep(Duration::from_millis(15));
        }
    };
    let tell = |cmd| {
        let mut guard = runner.state.lock().unwrap();
        writeln!(
            guard.as_mut().unwrap().child.stdin.as_mut().unwrap(),
            "{cmd}"
        )
        .unwrap();
    };
    runner.control(&RuntimeRequest::Wake, None).unwrap();
    wait("started\n");
    tx.send(Signal::Changed(Source::Claude)).unwrap();
    wait("started\nhistory claude\n");
    // Sleep exactly as another change arrives. Never signal a dead pipe.
    tell("sleep");
    tx.send(Signal::Changed(Source::Claude)).unwrap();
    wait("started\nhistory claude\nsleep\nstarted\n");
    tell("off");
    let expected = "started\nhistory claude\nsleep\nstarted\noff\n";
    wait(expected);
    tx.send(Signal::Watch(1, BTreeSet::from([Source::Claude])))
        .unwrap();
    tx.send(Signal::Changed(Source::Claude)).unwrap();
    thread::sleep(DEBOUNCE * 2);
    assert_eq!(fs::read_to_string(log).unwrap(), expected);
    tx.send(Signal::Stop).unwrap();
    monitor.join().unwrap();
}
