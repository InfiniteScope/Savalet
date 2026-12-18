//! Local owner storage. Legacy JSON remains canonical, the summary database is disposable.
//! No caller-provided paths, no filenames accepted by the public endpoints.
use rusqlite::{Connection, params};
use savalet_protocol::PersonalRequest;
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
    time::UNIX_EPOCH,
};

pub struct Personal {
    dir: PathBuf,
    lock: Mutex<()>,
}
type Result<T> = std::result::Result<T, &'static str>;
const FAILURE: &str = "STORE_UNAVAILABLE";
const INVALID: &str = "INVALID_DOCUMENT";
const CONFLICT: &str = "STORE_CONFLICT";
const LIMIT: u64 = 64 * 1024 * 1024;

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        && !matches!(
            id.to_ascii_lowercase().as_str(),
            "settings" | "index" | "con" | "prn" | "aux" | "nul"
        )
        && !(id.len() == 4
            && matches!(id[..3].to_ascii_lowercase().as_str(), "com" | "lpt")
            && id.as_bytes()[3].is_ascii_digit())
}

fn document_stamp(path: &Path) -> Result<Option<String>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() && m.len() <= LIMIT => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        _ => return Err(FAILURE),
    };
    let modified = meta
        .modified()
        .map_err(|_| FAILURE)?
        .duration_since(UNIX_EPOCH)
        .map_err(|_| FAILURE)?
        .as_nanos();
    let created = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|t| t.as_nanos())
        .unwrap_or(0);
    Ok(Some(format!("{}:{modified}:{created}", meta.len())))
}

fn read(path: &Path) -> Result<(Option<String>, Option<Vec<u8>>)> {
    if document_stamp(path)?.is_none() {
        return Ok((None, None));
    }
    let raw = fs::read(path).map_err(|_| FAILURE)?;
    Ok((Some(blake3::hash(&raw).to_hex().to_string()), Some(raw)))
}

fn validate(id: Option<&str>, value: &Value) -> Result<()> {
    let valid = match id {
        Some(key) => {
            value["schema_version"] == "savalet.session.v1"
                && value["session_id"] == key
                && value["messages"].is_array()
                && value["updated_at"].is_string()
        }
        None => {
            value["entries"].is_array()
                && matches!(
                    value["schema_version"].as_str(),
                    Some("savalet.user_profile_store.v1" | "savalet.user_profile_store.v2")
                )
        }
    };
    if valid { Ok(()) } else { Err(INVALID) }
}

fn replace(path: &Path, bytes: &[u8]) -> Result<()> {
    if bytes.len() as u64 > LIMIT {
        return Err("DOCUMENT_TOO_LARGE");
    }
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| FAILURE)?;
    let tmp = path.with_extension(format!("{:032x}.tmp", u128::from_le_bytes(nonce)));
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&tmp).map_err(|_| FAILURE)?;
    let written = f.write_all(bytes).and_then(|_| f.sync_all());
    drop(f);
    if written.and_then(|_| fs::rename(&tmp, path)).is_err() {
        let _ = fs::remove_file(&tmp);
        return Err(FAILURE);
    }
    Ok(())
}

// Cold import mirrors apps/server/src/sessions.ts and llm-gateway's estimateTokens.
// No bodies or traces cross IPC for the list view, even on the first launch.
fn summary(value: &Value) -> Result<Value> {
    let tokens = |s: &str| {
        let mut units = 0usize;
        for c in s.chars() {
            units += if c.is_ascii() { 3 } else { 8 };
        }
        units.div_ceil(12)
    };
    let turns = value["messages"].as_array().ok_or(INVALID)?;
    let checkpoints = value["checkpoints"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let last = checkpoints.last();
    let from = last
        .and_then(|c| c["covered_until_index"].as_u64())
        .map(|i| (i as usize).saturating_add(1))
        .unwrap_or(0);
    let mut active = if last.is_some() || !turns.is_empty() {
        2400
    } else {
        0
    };
    if let Some(text) = last
        .and_then(|c| c["summary"].as_str())
        .filter(|s| !s.is_empty())
    {
        active += tokens(text) + 40;
    }
    for msg in turns.iter().skip(from) {
        active += tokens(msg["text"].as_str().unwrap_or_default()) + 6;
        if let Some(refs) = msg["evidence_refs"].as_array().filter(|r| !r.is_empty()) {
            active += tokens(
                &refs
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("；"),
            ) + 8;
        }
    }
    let raw = crate::core::clean(
        turns
            .last()
            .and_then(|m| m["text"].as_str())
            .unwrap_or_default(),
    );
    let raw = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut preview = String::new();
    let mut units = 0;
    for ch in raw.chars() {
        units += ch.len_utf16();
        if units > 96 {
            preview.push('…');
            break;
        }
        preview.push(ch);
    }
    let threshold = value["auto_compact_tokens"]
        .as_i64()
        .map(|n| n.clamp(0, 2_000_000));
    Ok(json!({
        "session_id":value["session_id"],"title":value["title"].as_str().unwrap_or("新对话"),
        "created_at":value["created_at"],"updated_at":value["updated_at"],
        "partition_id":value["partition_id"].as_str(),"archived":value["archived"]==true,
        "message_count":turns.len(),"turn_count":turns.iter().filter(|m|m["role"]=="user").count(),
        "active_tokens":active,"custom_threshold":threshold,"compaction_count":checkpoints.len(),"preview":preview
    }))
}

impl Personal {
    pub fn new(dir: &Path) -> Self {
        Self {
            dir: dir.into(),
            lock: Mutex::new(()),
        }
    }

    fn index(&self) -> Result<Connection> {
        let path = self.dir.join("core-session-summaries.sqlite");
        if fs::symlink_metadata(&path).is_ok_and(|m| !m.is_file()) {
            return Err(FAILURE);
        }
        let conn = Connection::open(path).map_err(|_| FAILURE)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS summaries_v1(
          id TEXT PRIMARY KEY, stamp TEXT NOT NULL, data TEXT NOT NULL
        ) WITHOUT ROWID;",
        )
        .map_err(|_| FAILURE)?;
        Ok(conn)
    }

    fn remember(&self, id: &str, path: &Path, summary: &Value) -> Result<()> {
        if summary["session_id"] != id {
            return Err(INVALID);
        }
        let stamp = document_stamp(path)?.ok_or(CONFLICT)?;
        self.index()?
            .execute(
                "INSERT OR REPLACE INTO summaries_v1 VALUES (?1,?2,?3)",
                params![id, stamp, summary.to_string()],
            )
            .map_err(|_| FAILURE)?;
        Ok(())
    }

    pub fn handle(&self, cmd: PersonalRequest) -> Result<Value> {
        use PersonalRequest::*;
        let _guard = self.lock.lock().map_err(|_| FAILURE)?;
        let sessions = self.dir.join("sessions");
        fs::create_dir_all(&sessions).map_err(|_| FAILURE)?;
        if !fs::symlink_metadata(&sessions)
            .map_err(|_| FAILURE)?
            .is_dir()
        {
            return Err(FAILURE);
        }
        let key = match &cmd {
            List => {
                let mut index = self.index().ok();
                let tx = index.as_mut().and_then(|conn| conn.transaction().ok());
                let mut items = Vec::new();
                for entry in fs::read_dir(&sessions).map_err(|_| FAILURE)?.flatten() {
                    let name = entry.file_name();
                    let Some(id) = name
                        .to_str()
                        .and_then(|n| n.strip_suffix(".json"))
                        .filter(|s| valid_id(s))
                    else {
                        continue;
                    };
                    let Ok(Some(stamp)) = document_stamp(&entry.path()) else {
                        continue;
                    };
                    let data = tx
                        .as_ref()
                        .and_then(|conn| {
                            conn.query_row(
                                "SELECT data FROM summaries_v1 WHERE id=?1 AND stamp=?2",
                                params![id, stamp],
                                |r| r.get::<_, String>(0),
                            )
                            .ok()
                        })
                        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                        .filter(|v| v["session_id"] == id && v["updated_at"].is_string());
                    let data = if let Some(data) = data {
                        data
                    } else {
                        let path = entry.path();
                        let bytes = fs::read(&path).map_err(|_| FAILURE)?;
                        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
                            continue;
                        };
                        if validate(Some(id), &value).is_err() {
                            continue;
                        }
                        let data = summary(&value)?;
                        if let Some(db) = &tx {
                            let _ = db.execute(
                                "INSERT OR REPLACE INTO summaries_v1 VALUES (?1,?2,?3)",
                                params![id, stamp, data.to_string()],
                            );
                        }
                        data
                    };
                    items.push(json!({"id":id,"summary":data}));
                }
                if let Some(tx) = tx {
                    let _ = tx.commit();
                }
                return Ok(json!({"items":items}));
            }
            Read { key } | Save { key, .. } | DeleteSession { key, .. } => key.clone(),
        };
        let id = key.strip_prefix("session:").filter(|s| valid_id(s));
        let path = if let Some(id) = id {
            sessions.join(format!("{id}.json"))
        } else if key == "profile" {
            self.dir.join("user-profile.json")
        } else {
            return Err("INVALID_KEY");
        };
        let (rev, bytes) = read(&path)?;
        match cmd {
            Read { .. } => {
                let value = if let Some(raw) = bytes {
                    let value = serde_json::from_slice(&raw).map_err(|_| INVALID)?;
                    validate(id, &value)?;
                    value
                } else {
                    Value::Null
                };
                Ok(json!({"revision":rev,"value":value}))
            }
            Save {
                value,
                revision,
                summary,
                ..
            } => {
                if rev != revision {
                    return Err(CONFLICT);
                }
                validate(id, &value)?;
                let raw = serde_json::to_vec(&value).map_err(|_| INVALID)?;
                replace(&path, &raw)?;
                if let (Some(id), Some(summary)) = (id, summary) {
                    let _ = self.remember(id, &path, &summary);
                }
                Ok(json!({"revision":blake3::hash(&raw).to_hex().to_string()}))
            }
            DeleteSession { revision, .. } => {
                let id = id.ok_or(INVALID)?;
                if rev.as_deref() != Some(&revision) {
                    return Err(CONFLICT);
                }
                let value = serde_json::from_slice(&bytes.ok_or(CONFLICT)?).map_err(|_| INVALID)?;
                validate(Some(id), &value)?;
                fs::remove_file(path).map_err(|_| FAILURE)?;
                if let Ok(db) = self.index() {
                    let _ = db.execute("DELETE FROM summaries_v1 WHERE id=?1", [id]);
                }
                Ok(json!({"ok":true}))
            }
            List => unreachable!(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_reserved_filenames_and_traversal() {
        for id in [
            "", "settings", "INDEX", "NUL", "Com1", "../notes", "x:y", "a.json", "文a",
        ] {
            assert!(!valid_id(id));
        }
        assert!(valid_id("chat-03_07"));
    }

    #[test]
    fn cold_summary_counts_only_live_turns_and_redacts_preview() {
        let value = json!({
            "messages":[{"role":"user","text":"archived"},{"role":"assistant","text":"abcd中文","evidence_refs":["ref1"]}],
            "checkpoints":[{"covered_until_index":0,"summary":"test"}],
            "auto_compact_tokens":0
        });
        let data = summary(&value).unwrap();
        assert_eq!(data["message_count"], 2);
        assert_eq!(data["turn_count"], 1);
        assert_eq!(data["active_tokens"], 2400 + 41 + 3 + 6 + 1 + 8);
        assert_eq!(data["custom_threshold"], 0);
        assert_eq!(data["preview"], "abcd中文");
        let secret = json!({"messages":[{"role":"user","text":"key sk-1234567890123456"}]});
        assert!(
            !summary(&secret).unwrap()["preview"]
                .as_str()
                .unwrap()
                .contains("1234567890123456")
        );
    }
}
