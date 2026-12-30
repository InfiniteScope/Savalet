//! IPC v1 端到端冒烟测试：真实启动 `savaletd`，通过本地 HTTP 调用 7 个方法。
//!
//! 不使用额外 HTTP 客户端依赖：直接写标准库 TCP 请求，避免测试环境再引入
//! 一套网络栈。测试覆盖：健康检查、扫描、清单、双时态变更、检索、切片、
//! 路径校验，以及公开范围对私有内容的隔离。

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let unique = format!(
            "savaletd-ipc-{tag}-{}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        let path = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&path).unwrap();
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn write(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(path, content).unwrap();
}

fn yaml_path(path: &Path) -> String {
    format!("\"{}\"", path.display().to_string().replace('\\', "/"))
}

fn start_daemon(config_path: &Path) -> (ChildGuard, String) {
    spawn_daemon(config_path, false, None)
}

fn spawn_daemon(config_path: &Path, watch: bool, token: Option<&str>) -> (ChildGuard, String) {
    let mut command = Command::new(env!("CARGO_BIN_EXE_savaletd"));
    command.arg("--config").arg(config_path);
    if !watch {
        command.arg("--no-watch");
    }
    if let Some(token) = token {
        command.env("SAVALET_IPC_TOKEN", token);
    } else {
        command.env_remove("SAVALET_IPC_TOKEN");
    }
    let mut child = ChildGuard(
        command
            .env_remove("SAVALET_EMBED_BRIDGE_ENDPOINT")
            .stdout(Stdio::piped())
            .spawn()
            .expect("启动 savaletd 失败"),
    );
    let stdout = child.0.stdout.take().unwrap();
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(address) = line
                .strip_prefix("savaletd listening on http://")
                .and_then(|value| value.strip_suffix("/ipc/v1"))
            {
                let _ = sender.send(address.to_string());
                break;
            }
        }
    });
    let endpoint = receiver
        .recv_timeout(Duration::from_secs(10))
        .expect("savaletd 未输出监听地址");
    (child, endpoint)
}

#[test]
fn freeze_retains_the_index_and_permissions_but_excludes_all_retrieval_paths() {
    let temp = TempDir::new("freeze");
    let a = temp.path.join("a");
    let b = temp.path.join("b");
    let config = temp.path.join("config.yaml");
    write(&a.join("north.md"), "# North\nnorthwind\n");
    write(&b.join("south.md"), "# South\nsouthwind\n");
    write(
        &config,
        &format!(
            r#"ipc:
  endpoint: http://127.0.0.1:0
storage:
  sqlite_path: {}
workspaces:
  - id: a
    path: {}
    visibility: owner-private
    allow_owner_write: true
    default_depth: deep-index
  - id: b
    path: {}
    visibility: owner-private
    default_depth: deep-index
embedding:
  provider: hashing
  dimensions: 64
watcher:
  enabled: true
  debounce_ms: 100
  reconcile_interval_secs: 0
"#,
            yaml_path(&temp.path.join("catalog.db")),
            yaml_path(&a),
            yaml_path(&b)
        ),
    );
    let (guard, address) = spawn_daemon(&config, true, None);
    let get = |endpoint: &str, method: &str, params: Value| {
        ok_result(&call(endpoint, method, params)).clone()
    };
    let activity = |ep: &str| {
        get(ep, "workspace.activity", json!({"workspace_id":"a"}))["workspaces"][0].clone()
    };
    let scan = |ep: &str, background: bool| {
        call(
            ep,
            "workspace.scan",
            json!({"workspace_id":"a","mode":"incremental","background":background}),
        )
    };
    let visible = json!({"visible_scopes":["owner-private"]});
    let catalog = |ep: &str| {
        get(
            ep,
            "catalog.list",
            json!({"visible_scopes":["owner-private"],"limit":10,"offset":0}),
        )
    };
    let search = |ep: &str, query: &str| {
        get(
            ep,
            "index.search",
            json!({"visible_scopes":["owner-private"], "workspace_id":"a","mode":"lexical","query":query,"top_k":1}),
        )
    };
    let wait_hit = |ep: &str, word: &str| {
        let started = Instant::now();
        while search(ep, word)["hits"].as_array().unwrap().is_empty() {
            assert!(started.elapsed() < Duration::from_secs(6), "missing {word}");
            std::thread::sleep(Duration::from_millis(45));
        }
    };
    assert_eq!(
        activity(&address),
        json!({"workspace_id":"a","frozen":false,"auto_update":true})
    );
    assert_eq!(catalog(&address)["total"], 2);
    let doc = search(&address, "northwind")["hits"][0]["doc_id"].clone();
    assert!(doc.is_string());
    for bad in [
        json!({"workspace_id":"a"}),
        json!({"workspace_id":"a","frozen":false,"path":"b"}),
        json!({"workspace_id":"a","auto_update":null}),
        json!({"workspace_id":"a","frozen":"false"}),
    ] {
        assert_eq!(
            call(&address, "workspace.set_activity", bad)["error"]["code"],
            "INVALID_PARAMS"
        );
    }
    assert_eq!(
        call(
            &address,
            "workspace.set_activity",
            json!({"workspace_id":"missing","frozen":true})
        )["error"]["code"],
        "WORKSPACE_NOT_FOUND"
    );
    let set = |ep: &str, patch| get(ep, "workspace.set_activity", patch);
    set(&address, json!({"workspace_id":"a","auto_update":false}));
    let frozen = set(&address, json!({"workspace_id":"a","frozen":true}));
    assert_eq!(
        frozen,
        json!({"workspace_id":"a","frozen":true,"auto_update":false})
    );
    assert_eq!(catalog(&address)["total"], 1);
    assert_eq!(catalog(&address)["files"][0]["workspace_id"], "b");
    for method in ["catalog.summary", "index.embedding_status"] {
        let status = get(&address, method, visible.clone());
        assert_eq!(status["workspaces"].as_array().unwrap().len(), 1);
        assert_eq!(status["workspaces"][0]["workspace_id"], "b");
    }
    for mode in ["vector", "lexical", "hybrid"] {
        let rows = get(
            &address,
            "index.search",
            json!({"visible_scopes":["owner-private"],"mode":mode,
            "query":"northwind","top_k":10,"vector_min_score":0.0,"adjacent_chunks":2,"parent_child_enabled":true}),
        );
        assert!(
            rows["hits"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["locator"]["workspace_id"] == "b")
        );
    }
    let exact = get(
        &address,
        "index.search",
        json!({"visible_scopes":["owner-private"],"mode":"hybrid",
        "source_path":"north.md","query":"northwind","top_k":3}),
    );
    assert!(exact["hits"].as_array().unwrap().is_empty());
    let changes = get(
        &address,
        "changes.recent",
        json!({"visible_scopes":["owner-private"],"limit":20,"include_total":true}),
    );
    assert_eq!(changes["total"], 1);
    assert_eq!(changes["changes"][0]["workspace_id"], "b");
    let slice =
        json!({"visible_scopes":["owner-private"], "doc_id":doc,"start_line":1,"end_line":2});
    assert_eq!(
        call(&address, "index.slice", slice.clone())["error"]["code"],
        "DOCUMENT_UNAVAILABLE"
    );
    assert_eq!(scan(&address, false)["error"]["code"], "WORKSPACE_FROZEN");
    assert_eq!(ok_result(&scan(&address, true))["scanned_files"], 0);
    for (scope, allowed) in [("owner-private", true), ("blog-public", false)] {
        let check = get(
            &address,
            "security.check_path",
            json!({"visible_scopes":[scope],"workspace_id":"a",
            "rel_path":"other.md","op":"write_note"}),
        );
        assert_eq!(check["allowed"], allowed);
    }
    // Updating an existing write grant uses the same registration RPC as
    // adding a root. It must never re-enable scanning or thaw that root.
    for writable in [false, true] {
        let registration = get(
            &address,
            "workspace.register",
            json!({
                "workspace_id": "a", "root_path": a.to_str().unwrap(),
                "visibility": "owner-private", "default_depth": "deep-index",
                "allow_owner_write": writable
            }),
        );
        assert_eq!(registration["scanned_files"], 0);
        assert_eq!(activity(&address), frozen);
        assert_eq!(catalog(&address)["total"], 1);
        let check = get(
            &address,
            "security.check_path",
            json!({
                "visible_scopes":["owner-private"],"workspace_id":"a",
                "rel_path":"other.md","op":"write_note"
            }),
        );
        assert_eq!(check["allowed"], writable);
    }
    // Next launch starts with an empty watcher. A restored root must
    // rejoin it without restarting, leaving its neighbour untouched.
    set(&address, json!({"workspace_id":"b","frozen":true}));
    drop(guard);
    write(&a.join("missed.md"), "midnight\n");
    let (_guard, address) = spawn_daemon(&config, true, None);
    assert_eq!(activity(&address), frozen);
    assert_eq!(catalog(&address)["total"], 0);
    set(&address, json!({"workspace_id":"b","frozen":false}));
    assert_eq!(catalog(&address)["total"], 1);
    let thawed = set(&address, json!({"workspace_id":"a","frozen":false}));
    assert_eq!(thawed["auto_update"], false);
    assert_eq!(catalog(&address)["total"], 2);
    assert_eq!(
        get(&address, "index.slice", slice)["evidence"]["doc_id"],
        doc
    );
    assert_eq!(ok_result(&scan(&address, true))["scanned_files"], 0);
    assert_eq!(catalog(&address)["total"], 2);
    assert_eq!(ok_result(&scan(&address, false))["scanned_files"], 2);
    assert_eq!(catalog(&address)["total"], 3);
    set(
        &address,
        json!({"workspace_id":"a","frozen":true,"auto_update":true}),
    );
    write(&a.join("resume.md"), "sunrise\n");
    assert_eq!(
        set(&address, json!({"workspace_id":"a","frozen":false}))["auto_update"],
        true
    );
    wait_hit(&address, "sunrise");
    write(&a.join("watched.md"), "bluehour\n");
    wait_hit(&address, "bluehour");
}

fn http_post(endpoint: &str, body: &str) -> Value {
    http_post_path(endpoint, "/ipc/v1", body)
}

fn http_post_path(endpoint: &str, path: &str, body: &str) -> Value {
    let (status, response) = http_post_with_token(endpoint, path, body, None);
    assert_eq!(status, 200, "{response}");
    response
}

fn http_post_with_token(endpoint: &str, path: &str, body: &str, token: Option<&str>) -> (u16, Value) {
    let mut stream = TcpStream::connect(endpoint).expect("连接 savaletd 失败");
    stream
        .set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(20)))
        .unwrap();

    let auth = token.map_or_else(String::new, |token| format!("Authorization: Bearer {token}\r\n"));
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {endpoint}\r\n{auth}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).unwrap();
    stream.flush().unwrap();

    let mut response = Vec::new();
    stream.read_to_end(&mut response).unwrap();
    let text = String::from_utf8(response).expect("HTTP 响应不是 UTF-8");

    let (headers, body) = text
        .split_once("\r\n\r\n")
        .expect("HTTP 响应缺少头部分隔符");
    let status = headers.split_whitespace().nth(1).unwrap().parse().unwrap();
    (status, serde_json::from_str(body).expect("响应不是合法 JSON"))
}

fn call(endpoint: &str, method: &str, params: Value) -> Value {
    static REQUEST_ID: AtomicU64 = AtomicU64::new(0);
    let request_id = format!(
        "req_{}_{}",
        method.replace('.', "_"),
        REQUEST_ID.fetch_add(1, Ordering::Relaxed)
    );
    let body = json!({
        "protocol_version": "v1",
        "request_id": request_id,
        "method": method,
        "params": params,
    })
    .to_string();

    http_post(endpoint, &body)
}

fn ok_result(response: &Value) -> &Value {
    assert_eq!(
        response["ok"], true,
        "IPC 调用失败: {}",
        response["error"]
    );
    &response["result"]
}

#[test]
fn protected_ipc_lists_allowed_directories_and_watches_runtime_workspaces() {
    let temp = TempDir::new("directory-ipc");
    let root = temp.path.join("workspace");
    write(&root.join("notes/a.md"), "abc");
    write(&root.join("notes/b.md"), "second");
    write(&root.join(".git/config"), "ignored");
    write(&root.join("node_modules/package/index.js"), "ignored");
    write(&root.join(".env.local/nested/hidden.md"), "hidden");
    write(&root.join("secrets.json"), "{}");
    write(&temp.path.join("outside/hidden.md"), "outside");
    let outside = temp.path.join("outside");
    let link = root.join("escape");
    #[cfg(windows)]
    let _ = std::os::windows::fs::symlink_dir(outside, link);
    #[cfg(unix)]
    std::os::unix::fs::symlink(outside, link).unwrap();

    let config_path = temp.path.join("savalet.yaml");
    write(&config_path, &format!(
        "ipc:\n  endpoint: http://127.0.0.1:0\nstorage:\n  sqlite_path: {}\n\
         workspaces: []\nwatcher:\n  enabled: true\n  debounce_ms: 50\n  reconcile_interval_secs: 0\n",
        yaml_path(&temp.path.join("db.sqlite")),
    ));

    let token = "test-launch-capability";
    let (_daemon, endpoint) = spawn_daemon(&config_path, true, Some(token));
    let envelope = |method: &str, params| json!({
        "protocol_version": "v1", "request_id": "test-request", "method": method, "params": params,
    }).to_string();
    let health = envelope("system.health", json!({}));
    for path in ["/ipc/v1", "/"] {
        for provided in [None, Some("test-launch-capabilitY")] {
            let (status, response) = http_post_with_token(&endpoint, path, &health, provided);
            assert_eq!(status, 401);
            assert_eq!(response["request_id"], "test-request");
            assert_eq!(response["error"]["code"], "UNAUTHORIZED");
        }
        assert_eq!(http_post_with_token(&endpoint, path, &health, Some(token)).0, 200);
    }
    assert_eq!(http_post_with_token(&endpoint, "/ipc/v1", "{", None).0, 401);

    let call = |method, params| {
        let (status, response) = http_post_with_token(
            &endpoint, "/ipc/v1", &envelope(method, params), Some(token),
        );
        assert_eq!(status, 200, "{response}");
        response
    };
    let registered = call("workspace.register", json!({
        "workspace_id": "ws_runtime", "root_path": root, "visibility": "owner-private",
        "default_depth": "deep-index", "allow_owner_write": false,
    }));
    assert_eq!(ok_result(&registered)["workspace_id"], "ws_runtime");

    let list = |scope: &str, dir: Option<&str>, limit: Option<usize>| call(
        "workspace.list_dir",
        json!({"visible_scopes": [scope], "workspace_id": "ws_runtime", "rel_dir": dir, "limit": limit}),
    );
    let root_page = list("owner-private", None, None);
    assert_eq!(ok_result(&root_page), &json!({
        "workspace_id": "ws_runtime", "rel_dir": ".", "truncated": false,
        "entries": [{"rel_path": "notes", "name": "notes", "kind": "dir", "size_bytes": 0}],
    }));
    let notes = list("owner-private", Some("./notes/"), Some(1));
    assert_eq!(ok_result(&notes), &json!({
        "workspace_id": "ws_runtime", "rel_dir": "notes", "truncated": true,
        "entries": [{"rel_path": "notes/a.md", "name": "a.md", "kind": "file", "size_bytes": 3}],
    }));
    assert_eq!(list("blog-public", None, None)["error"]["code"], "SCOPE_FORBIDDEN");
    let original = |scope, path| call("catalog.original", json!({
        "visible_scopes": [scope], "workspace_id": "ws_runtime", "path": path,
    }));
    let bytes = original("owner-private", "notes/a.md");
    assert_eq!(ok_result(&bytes)["bytes_base64"], "YWJj");
    assert!(original("blog-public", "notes/a.md")["result"].is_null());
    assert!(original("owner-private", "../outside/hidden.md")["result"].is_null());
    assert!(original("owner-private", ".env.local/nested/hidden.md")["result"].is_null());
    for dir in ["../outside", "escape", ".git", "node_modules", ".env.local/nested", "notes/a.md"] {
        assert_eq!(
            list("owner-private", Some(dir), None)["error"]["code"], "PATH_FORBIDDEN", "{dir}"
        );
    }

    write(&root.join("notes/watch.md"), "runtime watcher");
    let catalog_params = json!({"visible_scopes": ["owner-private"], "limit": 20, "offset": 0});
    wait_for("runtime watcher scan", || {
        let catalog = call("catalog.list", catalog_params.clone());
        ok_result(&catalog)["files"].as_array().unwrap().iter().any(|file| {
            file["rel_path"] == "notes/watch.md"
        }).then_some(())
    });

    let removed = call("workspace.remove", json!({"workspace_id": "ws_runtime"}));
    assert_eq!(ok_result(&removed)["removed_files"], 3);
    assert_eq!(list("owner-private", None, None)["error"]["code"], "WORKSPACE_NOT_FOUND");
}

fn wait_for<T>(description: &str, mut check: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(result) = check() {
            return result;
        }
        assert!(Instant::now() < deadline, "timed out waiting for {description}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn accept_embedding(listener: &TcpListener) -> TcpStream {
    wait_for("reconciliation to request an embedding", || {
        match listener.accept() {
            Ok((stream, _)) => Some(stream),
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => None,
            Err(err) => panic!("embedding listener failed: {err}"),
        }
    })
}

fn finish_embedding(mut stream: TcpStream) {
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut reader = BufReader::new(&mut stream);
    let mut content_length = 0;
    loop {
        let mut line = String::new();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0);
        if line == "\r\n" {
            break;
        }
        if let Some(length) = line.strip_prefix("Content-Length: ") {
            content_length = length.trim().parse().unwrap();
        }
    }
    let mut request = vec![0; content_length];
    reader.read_exact(&mut request).unwrap();
    let payload: Value = serde_json::from_slice(&request).unwrap();
    assert_eq!(payload["purpose"], "document");
    let inputs = payload["input"]
        .as_array()
        .expect("two files should share one batch");
    assert_eq!(inputs.len(), 2);
    for expected in ["freshaddition", "revisedcontent"] {
        assert!(
            inputs
                .iter()
                .any(|v| v.as_str().unwrap().contains(expected))
        );
    }
    let body = r#"{"data":[{"index":1,"embedding":[1.0,0.0]},{"index":0,"embedding":[0.0,1.0]}]}"#;
    write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    ).unwrap();
}

#[test]
fn warm_restart_serves_cached_searches_before_reconciliation_finishes() {
    let temp = TempDir::new("warm-start");
    let root = temp.path.join("notes");
    let config_path = temp.path.join("savalet.yaml");
    let config = format!(
        r#"ipc:
  transport: loopback_http
  endpoint: http://127.0.0.1:0
storage:
  sqlite_path: {sqlite}
workspaces:
  - id: ws_notes
    path: {root}
    visibility: owner-private
    default_depth: deep-index
embedding:
  provider: disabled
  dimensions: 2
watcher:
  enabled: false
  reconcile_interval_secs: 0
"#,
        sqlite = yaml_path(&temp.path.join("data/savalet.sqlite")),
        root = yaml_path(&root),
    );
    let search = |endpoint: &str, query: &str| {
        let response = call(endpoint, "index.search", json!({
            "visible_scopes": ["owner-private"], "mode": "lexical", "query": query, "top_k": 5,
        }));
        ok_result(&response)["hits"].as_array().unwrap().len()
    };

    write(&config_path, &config);
    write(&root.join("cached.md"), "# evergreen\n");
    write(&root.join("edited.md"), "# originaltext\n");
    write(&root.join("removed.md"), "# obsoletecontent\n");
    let (cold, endpoint) = start_daemon(&config_path);
    assert_eq!(search(&endpoint, "evergreen"), 1);
    assert_eq!(search(&endpoint, "originaltext"), 1);
    assert_eq!(search(&endpoint, "obsoletecontent"), 1);
    drop(cold);

    write(&root.join("added.md"), "# freshaddition\n");
    write(&root.join("edited.md"), "# revisedcontent\n");
    std::fs::remove_file(root.join("removed.md")).unwrap();
    let embedding = TcpListener::bind("127.0.0.1:0").unwrap();
    embedding.set_nonblocking(true).unwrap();
    write(&config_path, &config.replace(
        "provider: disabled",
        &format!("provider: loopback_http\n  bridge_endpoint: http://{}/embed", embedding.local_addr().unwrap()),
    ));
    let (_warm, endpoint) = start_daemon(&config_path);
    let blocked_embedding = accept_embedding(&embedding);
    assert_eq!(search(&endpoint, "evergreen"), 1);
    let health = call(&endpoint, "system.health", json!({}));
    assert_eq!(ok_result(&health)["workspaces_ready"], 1);

    finish_embedding(blocked_embedding);
    wait_for("added and modified files to become searchable", || {
        (search(&endpoint, "freshaddition") == 1 && search(&endpoint, "revisedcontent") == 1).then_some(())
    });
    assert_eq!(search(&endpoint, "originaltext"), 0);
    assert_eq!(search(&endpoint, "obsoletecontent"), 0);
}

#[test]
fn ipc_smoke_covers_contract_methods_and_scope_isolation() {
    let temp = TempDir::new("smoke");
    let public_root = temp.path.join("public");
    let private_root = temp.path.join("private");
    let data_root = temp.path.join("data");

    let article = public_root.join("content/tarjan.md");
    write(
        &article,
        "---\ntitle: Tarjan\ndate: 2026-10-12\nupdated: 2026-10-30T08:00:00+08:00\n---\n\
         # Tarjan 算法\n\n\
         Tarjan 算法用于求有向图的强连通分量。\n\
         它通过一次 DFS 维护 dfn 与 low 数组。\n\
         当 low[v] == dfn[u] 时弹出栈顶形成分量。\n\
         本段包含英文 Tarjan strongly connected components。\n\
         第六行用于切片测试。\n\
         第七行。\n\
         第八行结束。\n",
    );
    write(
        &private_root.join("notes/secret.md"),
        "# 私有笔记\n这是只属于主人的秘密内容，公开访客绝不能检索到。\n",
    );
    // 敏感文件不应被收录；security.check_path 必须拒绝。
    write(&public_root.join(".env"), "SECRET=1\n");

    let config_path = temp.path.join("savalet.yaml");
    let config = format!(
        r#"ipc:
  transport: loopback_http
  endpoint: http://127.0.0.1:0
storage:
  sqlite_path: {sqlite}
workspaces:
  - id: ws_public
    path: {public}
    visibility: blog-public
    default_depth: deep-index
    allow_owner_write: false
  - id: ws_private
    path: {private}
    visibility: owner-private
    default_depth: deep-index
    allow_owner_write: true
embedding:
  provider: hashing
  dimensions: 128
watcher:
  enabled: false
  reconcile_interval_secs: 0
"#,
        sqlite = yaml_path(&data_root.join("savalet.sqlite")),
        public = yaml_path(&public_root),
        private = yaml_path(&private_root),
    );
    write(&config_path, &config);

    let (_guard, endpoint) = start_daemon(&config_path);

    // 1. system.health
    let health = call(&endpoint, "system.health", json!({}));
    let health = ok_result(&health);
    assert_eq!(health["workspaces_ready"], 2);
    assert_eq!(health["index_queue_depth"], 0);
    assert_eq!(health["version"], env!("CARGO_PKG_VERSION"));

    // Activity is an ephemeral counter snapshot, never catalog contents.
    let activity = call(&endpoint, "index.activity", json!({}));
    let activity = ok_result(&activity);
    assert!(activity["jobs"].is_array());
    assert!(!activity.to_string().contains("ws_private"));
    assert!(!activity.to_string().contains("ws_public"));

    // 2. workspace.scan（启动时已扫描，增量应为 0 变更）
    let scan = call(
        &endpoint,
        "workspace.scan",
        json!({"workspace_id": "ws_public", "mode": "incremental"}),
    );
    let scan = ok_result(&scan);
    assert!(scan["scanned_files"].as_u64().unwrap() >= 1);
    assert_eq!(scan["changes_count"], 0);
    assert_eq!(scan["dirty_dirs"], json!([]));

    // 全量对账入口：内容未变时不应产生变更记录。
    let full_scan = call(
        &endpoint,
        "workspace.scan",
        json!({"workspace_id": "ws_public", "mode": "full"}),
    );
    assert_eq!(ok_result(&full_scan)["changes_count"], 0);

    // 3. catalog.list：公开范围只能看到公开文件
    let catalog = call(
        &endpoint,
        "catalog.list",
        json!({"visible_scopes": ["blog-public"], "limit": 10, "offset": 0}),
    );
    let catalog = ok_result(&catalog);
    assert_eq!(catalog["total"], 1);
    assert_eq!(catalog["files"][0]["rel_path"], "content/tarjan.md");
    assert_eq!(catalog["files"][0]["visibility"], "blog-public");
    assert_eq!(catalog["files"][0]["index_state"], "indexed");
    for (needle, total) in [("NT\\Tarjan", 1), ("tar_an", 0), ("%", 0), ("secret", 0)] {
        let page = call(
            &endpoint,
            "catalog.list",
            json!({
                "visible_scopes": ["blog-public"], "limit": 1, "offset": 0,
                "filters": { "path_prefix": "CONTENT/", "name_contains": needle },
            }),
        );
        assert_eq!(ok_result(&page)["total"], total, "{needle}");
    }

    // 4. changes.recent：双时态字段
    let changes = call(
        &endpoint,
        "changes.recent",
        json!({"visible_scopes": ["blog-public"], "limit": 10}),
    );
    let changes = ok_result(&changes);
    assert_eq!(changes["changes"].as_array().unwrap().len(), 1);
    assert_eq!(changes["changes"][0]["change_type"], "added");
    assert_eq!(
        changes["changes"][0]["source_time"],
        "2026-10-30T00:00:00Z"
    );
    assert!(changes["changes"][0]["detected_at"]
        .as_str()
        .unwrap()
        .ends_with('Z'));
    assert_eq!(changes["pending_count"], 0);

    // 5. index.search：公开范围可检索，私有内容不可见
    let search = call(
        &endpoint,
        "index.search",
        json!({
            "visible_scopes": ["blog-public"],
            "query": "Tarjan",
            "mode": "hybrid",
            "top_k": 5
        }),
    );
    let search = ok_result(&search);
    let hits = search["hits"].as_array().unwrap();
    assert!(!hits.is_empty());
    assert!(hits.iter().all(|hit| hit["visibility"] == "blog-public"));
    let public_doc_id = hits[0]["doc_id"].as_str().unwrap().to_string();
    assert!(hits[0]["evidence_id"]
        .as_str()
        .unwrap()
        .starts_with("ev_"));
    assert_eq!(hits[0]["locator"]["path"], "content/tarjan.md");

    // The filename is not present in the text. A source filter can narrow
    // an authorized search, never name a path for the daemon to open.
    for name in ["tarjan.md", "content/tarjan.md", "missing.md", "../tarjan.md"] {
        let response = call(&endpoint, "index.search", json!({
            "visible_scopes": ["blog-public"],
            "source_path": name,
            "query": "nonexistent-word",
            "mode": "hybrid",
            "top_k": 1,
            "include_diagnostics": true
        }));
        let result = ok_result(&response);
        if matches!(name, "tarjan.md" | "content/tarjan.md") {
            assert_eq!(result["hits"][0]["doc_id"], public_doc_id);
            assert_eq!(result["diagnostics"]["effective_mode"], "lexical");
        } else {
            assert_eq!(result["hits"], json!([]));
        }
    }

    let hidden = call(
        &endpoint,
        "index.search",
        json!({
            "visible_scopes": ["blog-public"],
            "query": "秘密",
            "mode": "lexical",
            "top_k": 5
        }),
    );
    assert_eq!(ok_result(&hidden)["hits"], json!([]));

    let private_hits = call(
        &endpoint,
        "index.search",
        json!({
            "visible_scopes": ["owner-private"],
            "query": "秘密",
            "mode": "lexical",
            "top_k": 5
        }),
    );
    let private_hits = ok_result(&private_hits);
    let private_hits = private_hits["hits"].as_array().unwrap();
    assert!(!private_hits.is_empty());
    let private_doc_id = private_hits[0]["doc_id"].as_str().unwrap().to_string();

    // 6. index.slice：精确行段与续读游标
    let slice = call(
        &endpoint,
        "index.slice",
        json!({
            "visible_scopes": ["blog-public"],
            "doc_id": public_doc_id,
            "start_line": 9,
            "end_line": 11
        }),
    );
    let slice = ok_result(&slice);
    assert_eq!(slice["evidence"]["locator"]["start_line"], 9);
    assert_eq!(slice["evidence"]["locator"]["end_line"], 11);
    assert_eq!(slice["next_cursor"], "line:12");
    assert_eq!(slice["truncated"], false);
    assert!(slice["evidence"]["text"]
        .as_str()
        .unwrap()
        .contains("strongly connected components"));

    // 私有文档在公开范围下必须被拒绝，且不泄露路径。
    let denied_slice = call(
        &endpoint,
        "index.slice",
        json!({
            "visible_scopes": ["blog-public"],
            "doc_id": private_doc_id,
            "start_line": 1,
            "end_line": 2
        }),
    );
    assert_eq!(denied_slice["ok"], false);
    assert_eq!(denied_slice["error"]["reason_code"], "SCOPE_FORBIDDEN");

    // 7. security.check_path：穿越、敏感文件、写入限制
    let traversal = call(
        &endpoint,
        "security.check_path",
        json!({
            "visible_scopes": ["blog-public"],
            "workspace_id": "ws_public",
            "rel_path": "../outside.md",
            "op": "read"
        }),
    );
    let traversal = ok_result(&traversal);
    assert_eq!(traversal["allowed"], false);
    assert_eq!(traversal["reason_code"], "PATH_FORBIDDEN");

    let env = call(
        &endpoint,
        "security.check_path",
        json!({
            "visible_scopes": ["blog-public"],
            "workspace_id": "ws_public",
            "rel_path": ".env",
            "op": "read"
        }),
    );
    assert_eq!(ok_result(&env)["reason_code"], "PATH_FORBIDDEN");

    let missing = call(
        &endpoint,
        "security.check_path",
        json!({
            "visible_scopes": ["blog-public"],
            "workspace_id": "ws_public",
            "rel_path": "content/no-such-file.md",
            "op": "read"
        }),
    );
    assert_eq!(ok_result(&missing)["allowed"], false);
    assert_eq!(ok_result(&missing)["reason_code"], "PATH_NOT_FOUND");

    let normal = call(
        &endpoint,
        "security.check_path",
        json!({
            "visible_scopes": ["blog-public"],
            "workspace_id": "ws_public",
            "rel_path": "content/tarjan.md",
            "op": "read"
        }),
    );
    assert_eq!(ok_result(&normal)["allowed"], true);

    let public_write = call(
        &endpoint,
        "security.check_path",
        json!({
            "visible_scopes": ["blog-public"],
            "workspace_id": "ws_public",
            "rel_path": "notes/new.md",
            "op": "write_note"
        }),
    );
    assert_eq!(ok_result(&public_write)["reason_code"], "PATH_FORBIDDEN");

    let private_write = call(
        &endpoint,
        "security.check_path",
        json!({
            "visible_scopes": ["owner-private"],
            "workspace_id": "ws_private",
            "rel_path": "notes/new.md",
            "op": "write_note"
        }),
    );
    assert_eq!(ok_result(&private_write)["allowed"], true);

    // An explicit exclusion survives both scan modes without changing the original.
    let private_list = |filters: Value| {
        let result = call(&endpoint, "catalog.list", json!({
            "visible_scopes": ["owner-private"], "workspace_id": "ws_private",
            "limit": 10, "offset": 0, "filters": filters,
        }));
        ok_result(&result).clone()
    };
    let file = &private_list(json!({}))["files"][0];
    let mut change = json!({
        "workspace_id": "ws_private", "visible_scopes": ["owner-private"],
        "file_id": file["file_id"], "doc_id": private_doc_id,
        "rel_path": "notes/secret.md", "excluded": true,
    });
    for (field, value) in [
        ("workspace_id", json!("ws_public")), ("rel_path", json!("notes/old.md")),
        ("visible_scopes", json!(["blog-public"])), ("doc_id", json!(public_doc_id)),
        ("file_id", json!("stale")),
    ] {
        let mut invalid = change.clone();
        invalid[field] = value;
        assert_eq!(call(&endpoint, "catalog.set_excluded", invalid)["error"]["code"], "DOCUMENT_UNAVAILABLE");
    }
    let original = std::fs::read(private_root.join("notes/secret.md")).unwrap();
    let result = call(&endpoint, "catalog.set_excluded", change.clone());
    assert_eq!(ok_result(&result), &json!({"excluded": true, "in_catalog": false}));
    for mode in ["incremental", "full"] {
        ok_result(&call(&endpoint, "workspace.scan", json!({"workspace_id":"ws_private", "mode":mode})));
        assert_eq!(private_list(json!({}))["total"], 0);
        assert_eq!(private_list(json!({"index_state":"deleted"}))["files"][0]["doc_id"], private_doc_id);
        assert_eq!(std::fs::read(private_root.join("notes/secret.md")).unwrap(), original);
        let result = call(&endpoint, "index.search", json!({
            "visible_scopes": ["owner-private"], "query": "秘密", "mode": "hybrid", "top_k": 5,
        }));
        assert_eq!(ok_result(&result)["hits"], json!([]));
        let slice = call(&endpoint, "index.slice", json!({
            "visible_scopes": ["owner-private"], "doc_id": private_doc_id, "start_line": 1, "end_line": 2,
        }));
        assert_eq!(slice["error"]["code"], "DOCUMENT_UNAVAILABLE");
    }
    change["excluded"] = json!(false);
    let restored = call(&endpoint, "catalog.set_excluded", change);
    assert_eq!(ok_result(&restored), &json!({"excluded": false, "in_catalog": true}));
    assert_eq!(private_list(json!({"index_state":"deleted"}))["total"], 0);
    assert_eq!(private_list(json!({}))["files"][0]["index_state"], "indexed");

    // 生命周期：修改 -> 重新扫描 -> 新关键词可检索；删除 -> 不再命中。
    write(
        &article,
        "---\ntitle: Tarjan\ndate: 2026-10-12\nupdated: 2026-11-02T00:00:00+08:00\n---\n\
         # Tarjan 算法\n\n\
         Tarjan 算法用于求有向图的强连通分量。\n\
         新增关键词 zetauniquetoken 用于验证增量索引。\n\
         当 low[v] == dfn[u] 时弹出栈顶形成分量。\n",
    );
    let rescan = call(
        &endpoint,
        "workspace.scan",
        json!({"workspace_id": "ws_public", "mode": "incremental"}),
    );
    assert_eq!(ok_result(&rescan)["changes_count"], 1);

    let modified_changes = call(
        &endpoint,
        "changes.recent",
        json!({"visible_scopes": ["blog-public"], "limit": 10}),
    );
    let modified_changes = ok_result(&modified_changes);
    assert_eq!(modified_changes["changes"][0]["change_type"], "modified");
    assert_eq!(
        modified_changes["changes"][0]["source_time"],
        "2026-11-01T16:00:00Z"
    );

    let new_token = call(
        &endpoint,
        "index.search",
        json!({
            "visible_scopes": ["blog-public"],
            "query": "zetauniquetoken",
            "mode": "lexical",
            "top_k": 5
        }),
    );
    assert!(!ok_result(&new_token)["hits"]
        .as_array()
        .unwrap()
        .is_empty());

    std::fs::remove_file(&article).unwrap();
    let deleted_scan = call(
        &endpoint,
        "workspace.scan",
        json!({"workspace_id": "ws_public", "mode": "incremental"}),
    );
    assert_eq!(ok_result(&deleted_scan)["changes_count"], 1);

    let after_delete = call(
        &endpoint,
        "index.search",
        json!({
            "visible_scopes": ["blog-public"],
            "query": "Tarjan",
            "mode": "lexical",
            "top_k": 5
        }),
    );
    assert_eq!(ok_result(&after_delete)["hits"], json!([]));

    let work_root = temp.path.join("work-only");
    write(&work_root.join("project.md"), "# catalogonlyuniquetoken\n");
    let register_work_folder = |depth: &str| {
        let response = call(
            &endpoint,
            "workspace.register",
            json!({
                "workspace_id": "ws_work_only",
                "root_path": work_root.to_str().unwrap(),
                "visibility": "ws:work-only",
                "default_depth": depth,
                "allow_owner_write": true,
            }),
        );
        assert_eq!(ok_result(&response)["scanned_files"], 1);
    };
    let search_work_folder = |mode: &str| {
        let response = call(
            &endpoint,
            "index.search",
            json!({
                "visible_scopes": ["ws:work-only"],
                "query": "catalogonlyuniquetoken",
                "mode": mode,
                "top_k": 5,
            }),
        );
        ok_result(&response)["hits"].as_array().unwrap().len()
    };
    register_work_folder("catalog-only");
    let work_catalog = call(
        &endpoint,
        "catalog.list",
        json!({
            "visible_scopes": ["ws:work-only"], "workspace_id": "ws_work_only",
            "limit": 10, "offset": 0,
        }),
    );
    assert_eq!(ok_result(&work_catalog)["files"][0]["index_state"], "skipped");
    let direct_read = call(
        &endpoint,
        "security.check_path",
        json!({
            "visible_scopes": ["ws:work-only"],
            "workspace_id": "ws_work_only",
            "rel_path": "project.md",
            "op": "read",
        }),
    );
    assert_eq!(ok_result(&direct_read)["allowed"], true);
    assert_eq!(search_work_folder("lexical"), 0);
    assert_eq!(search_work_folder("vector"), 0);
    register_work_folder("deep-index");
    assert!(search_work_folder("lexical") > 0);
    assert!(search_work_folder("vector") > 0);
    register_work_folder("catalog-only");
    assert_eq!(search_work_folder("lexical"), 0);
    assert_eq!(search_work_folder("vector"), 0);

    // 协议与错误分支
    let bad_version = http_post(
        &endpoint,
        &json!({
            "protocol_version": "v0",
            "request_id": "req_bad",
            "method": "system.health",
            "params": {}
        })
        .to_string(),
    );
    assert_eq!(bad_version["ok"], false);
    assert_eq!(bad_version["error"]["code"], "PROTOCOL_VERSION_MISMATCH");

    let unknown = call(&endpoint, "system.unknown", json!({}));
    assert_eq!(unknown["ok"], false);
    assert_eq!(unknown["error"]["code"], "METHOD_NOT_FOUND");

    // 兼容 packages/contracts 的 HTTP 客户端：它按 baseUrl 直接 POST 根路径。
    let root_path_response = http_post_path(
        &endpoint,
        "/",
        &json!({
            "protocol_version": "v1",
            "request_id": "req_root_path",
            "method": "system.health",
            "params": {}
        })
        .to_string(),
    );
    assert_eq!(root_path_response["ok"], true);
    assert_eq!(root_path_response["request_id"], "req_root_path");
}
