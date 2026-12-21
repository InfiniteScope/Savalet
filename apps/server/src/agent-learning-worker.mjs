// Local, fixed-layout readers only. Never send paths, original identifiers,
// tool results, reasoning blocks or whole transcripts back to the server.
import { closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { join, relative, isAbsolute, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";
import { zstdDecompressSync } from "node:zlib";

const { home, sources } = workerData;
const now = Date.now();
const root = realpathSync(home);
const hash = text => createHash("sha256").update(text).digest("hex");
const MiB = 1024 ** 2;
const zstdMagic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const parse = line => { try { return JSON.parse(line); } catch { return null; } };

function checked(path, directory = false) {
  const rel = relative(root, resolve(path));
  if (!rel || isAbsolute(rel) || rel.split(sep).includes("..")) throw Error();
  let current = root;
  let st;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    st = lstatSync(current);
    if (st.isSymbolicLink()) throw Error();
  }
  if (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) throw Error();
  if (relative(path, realpathSync(path))) throw Error();
  return st;
}

function names(path, directory, match) {
  const names = [];
  let dir;
  try {
    checked(path, true);
    dir = opendirSync(path);
    for (let i = 0; i < 2048; i++) {
      const item = dir.readSync();
      if (!item) break;
      if ((directory ? item.isDirectory() : item.isFile()) && match.test(item.name)) names.push(item.name);
    }
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  } finally { dir?.closeSync(); }
  return names;
}

function recentFiles(client, since) {
  const files = [];
  function add(path) {
    try {
      const st = checked(path);
      if (st.size && st.mtimeMs >= since) files.push({ path, st });
    } catch (e) { if (e.code !== "ENOENT") throw e; }
  }
  if (client === "codex") {
    const base = join(root, ".codex", "sessions");
    checked(base, true);
    // A project thread can still be active long after its creation day.
    // The seven-day cutoff is checked on both mtime and each turn itself.
    for (let day = 0; day < 30; day++) {
      const date = new Date(now);
      date.setDate(date.getDate() - day);
      const dir = join(base, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0"));
      for (const file of names(dir, false, /^rollout-.*\.jsonl$/)) add(join(dir, file));
    }
  } else {
    const dsh = client === "dsh";
    const base = dsh ? join(root, ".dsh", "sessions") : join(root, ".claude", "projects");
    checked(base, true);
    const dirs = names(base, true, /./).map(name => join(base, name));
    if (dirs.length > 256) throw Error();
    for (const dir of dirs) {
      for (const file of names(dir, dsh, dsh ? /./ : /\.jsonl$/)) {
        if (dsh) add(join(dir, file, "session.v4.jsonl.zstd"));
        else add(join(dir, file));
      }
    }
  }
  return files.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs).slice(0, client === "claude" ? 16 : 64);
}

function textOnly(content, assistant = false) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || (!assistant && content.some(c => c?.type !== "text" || c.synthetic || c.ignored))) return "";
  return content.filter(c => c?.type === "text" && typeof c.text === "string").map(c => c.text).join("\n");
}

function append(turns, role, text, time, since) {
  if (!Number.isSafeInteger(time) || time < since || time > Date.now() || typeof text !== "string") return;
  if (role === "user" && (!text.trim() || text.length > 600)) text = "";
  turns.push({ role, text: text.slice(0, role === "user" ? 600 : 1800), created_at: new Date(time).toISOString() });
  if (turns.length > 48) turns.shift();
}

function decodeEvent(client, row, turns, since, thread) {
  if (!row) return;
  if (client === "codex") {
    const p = row.payload;
    if (row.type !== "event_msg") return;
    if (p?.type === "user_message") {
      const skip = p.images?.length || p.local_images?.length || p.text_elements?.length;
      append(turns, "user", skip ? "" : p.message, Date.parse(row.timestamp), since);
    } else if (p?.type === "agent_message" && p.phase !== "commentary") {
      append(turns, "assistant", p.message, Date.parse(row.timestamp), since);
    } else if (p?.type === "item_completed" && (!thread || thread === p.thread_id)) {
      // Newer rollouts record completed items. Never fall back to response_item
      // as it also contains injected context and replayed instructions.
      const item = p.item;
      const at = p.completed_at_ms ?? Date.parse(row.timestamp);
      if (item?.type === "UserMessage") {
        const plain = Array.isArray(item.content) && item.content.every(c => c?.type === "text" && !c.text_elements?.length);
        append(turns, "user", plain ? textOnly(item.content) : "", at, since);
      } else if (item?.type === "AgentMessage" && item.phase === "final_answer" && Array.isArray(item.content)) {
        const reply = item.content.filter(c => c?.type === "Text" && typeof c.text === "string").map(c => c.text).join("\n");
        append(turns, "assistant", reply, at, since);
      }
    }
  } else if (client === "dsh") {
    const d = row.data;
    if (row.type === "user/message") {
      const own = d?.source?.kind === "user" && d.role === "user";
      append(turns, "user", own ? textOnly(d.content) : "", row.time, since);
    } else if (row.type === "assistant/message" && d?.message?.source?.kind === "model") {
      append(turns, "assistant", textOnly(d.message.content, true), row.time, since);
    }
  } else if (!row.isSidechain && row.message?.role === row.type) {
    if (row.type === "user") {
      const skip = row.isMeta || row.isCompactSummary || row.toolUseResult || row.sourceToolAssistantUUID || row.parentToolUseID;
      append(turns, "user", skip ? "" : textOnly(row.message.content), Date.parse(row.timestamp), since);
    } else if (row.type === "assistant") append(turns, "assistant", textOnly(row.message.content, true), Date.parse(row.timestamp), since);
  }
}

function fileTurns(client, { path, st }, since, budget, previousSize) {
  const turns = [];
  const fd = openSync(path, "r");
  try {
    const actual = fstatSync(fd);
    if (actual.dev !== st.dev || actual.ino !== st.ino || actual.nlink !== 1) throw Error();
    function read(start, size) {
      const buf = Buffer.alloc(size);
      return buf.subarray(0, readSync(fd, buf, 0, size, start));
    }
    let thread;
    if (client === "codex") {
      let head = read(0, Math.min(32 * 1024, st.size));
      if (head.indexOf(10) < 0 && head.length < st.size) head = read(0, Math.min(256 * 1024, st.size));
      const end = head.indexOf(10);
      if (end < 0) return [];
      const header = parse(head.subarray(0, end).toString());
      const p = header?.payload;
      if (header?.type !== "session_meta" || !p || (p.source && typeof p.source === "object") ||
          (p.thread_source && p.thread_source !== "user") || p.forked_from_id || p.parent_thread_id ||
          p.attached_thread || (p.session_id && p.id && p.session_id !== p.id)) return [];
      thread = p.id;
    }
    // A large tool result often separates the user request from the tail.
    // Sample the start on first discovery as well as on later appends.
    // Leave room for other active threads when several rollouts are huge.
    const appended = previousSize != null && previousSize < st.size;
    const from = appended ? Math.max(0, previousSize - 65536) : 0;
    const largeRollout = client === "codex" && !appended && st.size > 4 * MiB;
    const tail = largeRollout ? 768 * 1024 : 4 * MiB;
    const prefixLimit = largeRollout ? 256 * 1024 : MiB;
    if (client !== "dsh" && st.size - from > tail && budget.input > prefixLimit) {
      const prefix = read(from, prefixLimit);
      budget.input -= prefix.length;
      const begin = from ? prefix.indexOf(10) + 1 : 0;
      // If the windows overlap, include the complete line crossing the
      // boundary once. The tail always discards its first partial line.
      const overlap = from + prefix.length - (st.size - Math.min(tail, budget.input));
      const boundary = overlap > 0 ? prefix.indexOf(10, prefix.length - overlap) : -1;
      const lines = prefix.subarray(begin, boundary >= 0 ? boundary + 1 : undefined).toString().split("\n");
      lines.pop();
      for (const line of lines) {
        if (line && line.length < 65536) decodeEvent(client, parse(line), turns, since, thread);
      }
      // A reply in the skipped gap could change which answer was adopted.
      if (boundary < 0 && turns.at(-1)?.role === "assistant") turns.pop();
    }
    const size = Math.min(st.size, tail, budget.input);
    budget.input -= size;
    const start = st.size - size;
    const chunk = read(start, size);

    let data = chunk;
    if (client === "dsh") {
      const head = start ? read(0, Math.min(65536, st.size)) : chunk;
      const frame = head.indexOf(zstdMagic, 4);
      const header = parse(zstdDecompressSync(frame < 0 ? head : head.subarray(0, frame), { maxOutputLength: 65536 }).toString().split("\n")[0]);
      if (header?.type !== "session" || header.delegationDepth !== 0 || header.isSeeded) return [];
      const frames = [];
      // Each appended event has its own zstd frame. Node decodes one at a time.
      let end = chunk.length;
      for (let i = 0; end >= 4 && i < 512 && budget.output > 0; i++) {
        const offset = chunk.lastIndexOf(zstdMagic, end - 4);
        if (offset < 0) break;
        try {
          const decoded = zstdDecompressSync(chunk.subarray(offset, end), { maxOutputLength: Math.min(budget.output, 512 * 1024) });
          budget.output -= decoded.length;
          frames.push(decoded.toString());
        } catch { /* partial final frame or oversized tool output */ }
        end = offset;
      }
      data = frames.reverse().join("\n");
    } else {
      if (start) data = data.subarray(data.indexOf(10) + 1);
    }
    for (const line of data.toString().split("\n")) {
      if (line && line.length < 65536) decodeEvent(client, parse(line), turns, since, thread);
    }
    return turns;
  } finally { closeSync(fd); }
}

// A migrated OpenCode database can retain all three stale v1 tables. Never
// replay the old copy when the new layout is present, even during migration.
function openCodeSessions(db, since) {
  const legacy = ["session", "message", "part"];
  const modern = ["session_v2", "session_message", "session_part"];
  const tables = db.prepare(`
    SELECT name, type, rootpage FROM sqlite_schema
    WHERE name IN ('session','message','part','session_v2','session_message','session_part')
  `).all();
  const v2 = tables.some(t => modern.includes(t.name));
  const layout = v2 ? modern : legacy;
  if (!layout.every(name => tables.some(t => t.name === name && t.type === "table" && t.rootpage > 0))) throw Error();
  const [session, message, part] = layout;
  function columns(table) {
    const fields = db.prepare(`PRAGMA table_xinfo(${table})`).all();
    if (fields.some(c => c.hidden || c.name.toLowerCase() === "rowid")) throw Error();
    return new Set(fields.map(c => c.name.toLowerCase()));
  }
  const scopedPart = columns(part).has("session_id");
  const fork = columns(session).has("fork_session_id");
  columns(message);
  if (v2 && (!scopedPart || !fork)) throw Error();

  // Never run a per-message table scan or sort on a multi-GB client store.
  function lookup(sql, column) {
    const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all("");
    if (plan.length !== 1 || !plan[0].detail.startsWith("SEARCH ") || !plan[0].detail.includes("(" + column + "=?")) throw Error();
    return db.prepare(sql);
  }
  const rootSession = lookup(`SELECT 1 FROM ${session} WHERE id=? AND parent_id IS NULL${fork ? " AND fork_session_id IS NULL" : ""}`, "id");
  const parts = lookup(`
    SELECT ${scopedPart ? "session_id," : ""} ${v2 ? "CASE WHEN type='text' THEN substr(data,1,8192) END" : "substr(data,1,8192)"} AS data
    FROM ${part} WHERE message_id=? ORDER BY ${v2 ? "ordinal" : "id"} LIMIT 8
  `, "message_id");
  function readText(row, assistant) {
    const rows = parts.all(row.id);
    if (!rows.length || rows.length === 8 || (scopedPart && rows.some(r => r.session_id !== row.session_id))) return "";
    const blocks = rows.map(r => parse(r.data));
    return textOnly(blocks.filter(b => !assistant || (!b?.synthetic && !b?.ignored)), assistant);
  }

  // Bound the tail before filtering. rowid is indexed on both layouts.
  const rows = db.prepare(`
    SELECT id, session_id, time_created, ${v2 ? "type," : ""} data
    FROM (
      SELECT rowid, id, session_id, time_created,
        ${v2 ? "type, CASE WHEN type IN ('user','assistant') THEN substr(data,1,16384) END" : "substr(data,1,16384)"} AS data
      FROM ${message} ORDER BY rowid DESC LIMIT 384
    )
    WHERE time_created BETWEEN ? AND ? ORDER BY time_created, rowid
  `).all(since, Date.now());
  const sessions = new Map();
  const answers = new Map();
  for (const row of rows) {
    const meta = parse(row.data);
    const kind = v2 ? row.type : meta?.role;
    if (v2 && kind === "idle") continue;
    const answer = answers.get(row.session_id);
    answers.delete(row.session_id);
    if (!meta || meta.synthetic || meta.ignored || meta.agent === "compaction" || (meta.role && meta.role !== kind)) continue;
    if (typeof row.session_id !== "string" || typeof row.id !== "string") continue;
    // A reinserted message can have a recent row time and an older original time.
    const original = meta.time?.created;
    if (original !== undefined && (!Number.isSafeInteger(original) || original < since || original > Date.now())) continue;
    if (kind === "assistant") {
      if (!v2 || meta.finish === "stop") answers.set(row.session_id, row);
      continue;
    }
    if (kind !== "user" || !rootSession.get(row.session_id)) continue;
    // v2 stores user text on the message itself, with separate rows only
    // for assistant output. Never treat attached files as part of a request.
    if (v2 && meta.files !== undefined && (!Array.isArray(meta.files) || meta.files.length)) continue;
    const text = v2 ? meta.text : readText(row, false);
    if (typeof text !== "string" || !text.trim()) continue;
    const turns = sessions.get(row.session_id) ?? [];
    if (answer) append(turns, "assistant", readText(answer, true), answer.time_created, since);
    append(turns, "user", text, row.time_created, since);
    sessions.delete(row.session_id);
    sessions.set(row.session_id, turns);
  }
  return Array.from(sessions, ([key, turns]) => ({ session_id: hash(key), title: "", turns })).slice(-64);
}

async function openCode(since, prior) {
  const path = join(root, ".local", "share", "opencode", "opencode.db");
  const stamps = [];
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      const st = checked(path + suffix);
      if (suffix !== "-shm") stamps.push([st.size, st.mtimeMs]);
    } catch (e) {
      if (!suffix || e.code !== "ENOENT") throw e;
    }
  }
  const fingerprint = hash(JSON.stringify(stamps));
  if (prior === fingerprint) return { unchanged: true };
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=100");
    db.exec("BEGIN");
    return { fingerprint, sessions: openCodeSessions(db, since) };
  } finally { db.close(); }
}

async function collect({ client, since, prior, offsets }) {
  const cutoff = Math.max(since, now - 7 * 86400000);
  if (client === "opencode") return openCode(cutoff, prior);
  const files = recentFiles(client, cutoff);
  const fingerprint = hash(JSON.stringify(files.map(({ path, st }) => [path, st.size, st.mtimeMs])));
  if (prior === fingerprint) return { unchanged: true };
  const sessions = [];
  const positions = {};
  const budget = { input: 12 * MiB, output: 12 * MiB };
  for (const file of files) {
    if (!budget.input || !budget.output || sessions.length >= (client === "dsh" ? 64 : 16)) break;
    const key = hash(file.path);
    const turns = fileTurns(client, file, cutoff, budget, offsets?.[key] ?? 0);
    positions[key] = file.st.size;
    if (turns.length) sessions.push({ session_id: key, title: "", turns });
  }
  return { fingerprint, sessions, positions };
}

for (const source of sources) {
  try {
    parentPort.postMessage({ client: source.client, ...await collect(source) });
  } catch (error) {
    parentPort.postMessage({ client: source.client, error: error?.code === "ENOENT" ? "missing" : "unavailable" });
  }
}
