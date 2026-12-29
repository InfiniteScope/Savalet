// Local, fixed-layout readers only. Never send paths, original identifiers,
// tool results, reasoning blocks or whole transcripts back to the server.
import { closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { adjacentUserSpans, earlierRefusal, externalOptOut, unfinishedFragment, wholeConversationRefusal, withoutEarlierRefusals } from "@savalet/profile-user/external-opt-out";
import { companionName, historyLayout, matchesHistoryPath } from "./agent-history-registry.mjs";
import { defaultRoots } from "./agent-history-locations.mjs";
import { join, basename, dirname, extname, relative, isAbsolute, resolve, sep, parse as parsePath } from "node:path";
import { createHash } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";

const { home, sources } = workerData;
// One-shot reader diagnosis for tests. Fail closed rather than returning
// normal transcripts to a caller expecting only aggregate counts.
const diagnostics = workerData.diagnostics === true;
if (diagnostics && (process.env.NODE_ENV !== "test" || workerData.reuse ||
    sources.length !== 1 || sources[0].client !== "codex")) throw Error("Invalid history diagnostics");
const counts = diagnostics ? Object.create(null) : undefined;
function count(reason) {
  if (counts) counts[reason] = (counts[reason] ?? 0) + 1;
}
const latest = (a, b) => b.st.mtimeMs - a.st.mtimeMs || a.path.localeCompare(b.path);
const root = realpathSync(home);
const hash = text => createHash("sha256").update(text).digest("hex");
const MiB = 1024 ** 2;
const autoBudget = 12 * MiB;
const deepBudget = 2048 * MiB;
const zstdMagic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const parse = line => { try { return JSON.parse(line); } catch { return null; } };

// The parent assigns roots from the host environment only after checking
// the location bound to the grant. Jobs run serially on this worker.
let bases = [];
function inside(base, path) {
  const diff = relative(base, path);
  return !isAbsolute(diff) && diff.split(sep)[0] !== "..";
}
function checked(path, directory = false) {
  const base = bases.find(dir => inside(dir, path) ||
    (dirname(path) === dirname(dir) && /^workbuddy\.db(?:-shm|-wal|-journal)?$/.test(basename(path))));
  if (!base) throw Error();
  const start = inside(root, base) ? root : parsePath(base).root;
  const rel = relative(start, resolve(path));
  if (!rel || isAbsolute(rel) || rel.split(sep).includes("..")) throw Error();
  let current = start;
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

function names(path, directory, match, onLimit) {
  const names = [];
  let dir;
  try {
    checked(path, true);
    dir = opendirSync(path);
    for (let i = 0; i < 2048; i++) {
      const item = dir.readSync();
      if (!item) return names;
      if ((directory ? item.isDirectory() : item.isFile()) && match.test(item.name)) names.push(item.name);
    }
    if (onLimit && dir.readSync()) onLimit();
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  } finally { dir?.closeSync(); }
  return names;
}

function recentFiles(client, since, base, onLimit) {
  const files = [];
  function add(path) {
    try {
      const st = checked(path);
      if (st.size && st.mtimeMs >= since) files.push({ path, st, base });
    } catch (e) { if (e.code !== "ENOENT") throw e; }
  }
  const spec = historyLayout(client);
  checked(base, true);
  const codex = client === "codex";
  let dirs = 0, inspected = 0;
  function visit(dir, depth) {
    if (++dirs > 4096 || files.length > 8192) return false;
    if (depth === spec.dirs.length || depth === spec.inlineDepth) {
      for (const file of names(dir, false, spec.file, onLimit)) {
        if (codex && ++inspected > 8192) return false;
        add(join(dir, file));
      }
    }
    if (depth < spec.dirs.length) {
      const children = names(dir, true, spec.dirs[depth], onLimit);
      // A Codex folder dates the thread's creation, not its last turn.
      // Visit actual folders newest first. File mtime and each turn
      // still have to qualify, even for a reactivated old thread.
      if (codex) children.sort().reverse();
      for (const child of children) {
        if (!visit(join(dir, child), depth + 1)) return false;
      }
    }
    return true;
  }
  if (!visit(base, 0)) {
    if (!codex) throw Error();
    onLimit();
  }
  return files.sort(latest);
}

function textOnly(content, assistant = false) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = content.filter(c => c?.type === "text" && typeof c.text === "string" &&
    (assistant || (!c.synthetic && !c.ignored))).map(c => c.text);
  // A mixed user message cannot establish a preference. An explicit refusal
  // in its own typed text still vetoes the conversation via append().
  if (!assistant && parts.length !== content.length) {
    const typed = parts.join(" ");
    return externalOptOut(typed) ? typed : "";
  }
  return parts.join("\n");
}

// Only the independent text of a confirmed user event is eligible. A local
// image path, URL or image description is never conversation text. A mention,
// skill expansion, tool or unknown block can change what the user actually said.
function appendCodexUser(turns, content, time, since) {
  if (!Array.isArray(content)) return append(turns, "user", "", time, since);
  let blocked = content.length > 64;
  const parts = [];
  for (const block of content) {
    if (block?.type === "image" || block?.type === "local_image") continue;
    if (block?.type !== "text" || block.synthetic || block.ignored || typeof block.text !== "string") {
      blocked = true;
      continue;
    }
    if (block.text_elements != null && (!Array.isArray(block.text_elements) || block.text_elements.length)) blocked = true;
    parts.push(block.text);
  }
  append(turns, "user", parts.join("\n"), time, since, blocked);
}

const readable = turns => turns?.some(t => t.role === "user" && t.text);
function summarize(sessions, limited, invalid = false) {
  let messages = 0;
  const distinct = new Set();
  for (const { turns } of sessions) {
    for (const turn of turns) if (turn.role === "user" && turn.text.trim()) {
      messages++;
      distinct.add(turn.text.trim());
    }
  }
  return { sessions, stats: { sessions: sessions.length, messages, limited: limited || invalid, ...(invalid && { invalid }),
    ...(messages > distinct.size && { distinct_messages: distinct.size }) } };
}

// The review store retains anonymous weak observations from earlier scans.
// A newly excluded thread must not corroborate a subsequent observation.
// Pass only hashed identities, never the refusal or path.
function allowedHistory(sessions, refusals, blocked, limited, invalid, refusedTurns, pendingTurns) {
  const allowed = withoutEarlierRefusals(sessions, refusals);
  const kept = new Set(allowed);
  const removed = sessions.filter(s => !kept.has(s)).map(s => s.session_id);
  const invalidated = [...new Set([...blocked, ...removed].map(hash))];
  const earlierCutoff = refusals.reduce((at, item) => Math.max(at, item.time), 0);
  return { ...summarize(allowed, limited, invalid), ...(invalidated.length ? { invalidated } : {}),
    ...(earlierCutoff && { earlierCutoff }),
    ...(refusedTurns.length && { refusedTurns }), ...(pendingTurns.length && { pendingTurns }) };
}

// Preserve a refusal across the retained window and partial appends. Never
// forward the refusal or an excluded conversation outside this worker.
const excluded = new WeakSet();
const earlier = new WeakMap();
const incomplete = new WeakMap();
const expanded = new WeakSet();
const turnLimit = turns => expanded.has(turns) ? 256 : 48;
const fileIdentity = (st, headerKey) => hash(JSON.stringify([st.dev, st.ino, st.birthtimeMs, headerKey]));
const identity = new WeakMap();
const withdrawn = new WeakMap();

// Match identifyHistoryTurn in history-evidence.ts. A refusal alone, a
// partial turn, ambiguous timestamps or another chat cannot retire a draft.
function turnProofs(turns, time, end = turns.length) {
  const source = identity.get(turns);
  if (!source || !turns.length) return;
  const { chat, generation } = source;
  const proofs = new Set();
  let previous = 0;
  for (let i = 0; i < end; i++) {
    const turn = turns[i];
    const at = Date.parse(turn.created_at);
    if (!at || at < previous || at >= time) return;
    previous = at;
    if (turn.role !== "user" || !turn.text) continue;
    const digest = hash(JSON.stringify([chat, generation, at, turn.text]));
    if (proofs.has(digest)) return;
    proofs.add(digest);
  }
  if (proofs.size) return [...proofs];
}

// The first half can already exclude the thread. Keep a grammatical
// slot, not the verb or its object. A pending slot never authorizes a write.
function pendingObject(text, previous) {
  if (wholeConversationRefusal(text + " this conversation", previous)) return "object";
  if (wholeConversationRefusal(text + " from this conversation", previous)) return "source";
  if (wholeConversationRefusal(text + "这段对话", previous)) return "zh";
}
function completesObject(slot, text) {
  const action = slot === "zh" ? "不要保存" : slot === "source" ? "Do not save anything " : "Do not save ";
  return wholeConversationRefusal(action + text);
}

// Keep one cutoff for "all earlier chats" and every later, distinct request
// about the previous chat. A repeated refusal can refer to a different chat.
function rememberRefusal(turns, scope, time) {
  const events = earlier.get(turns) ?? [];
  if (events.some(item => item.scope === "all" ? item.time >= time : scope === "previous" && item.time === time)) return;
  const kept = scope === "all" ? events.filter(item => item.time > time) : events;
  // Bound work on unusually large transcripts. Do not silently drop a veto.
  if (kept.length >= 384) throw Error("History refusal limit");
  earlier.set(turns, [...kept, { scope, time }]);
}

function checkRefusal(turns, role, text, time, blocked) {
  const pending = incomplete.get(turns);
  incomplete.delete(turns);
  if (role !== "user" || !text.trim()) return;
  let refused = externalOptOut(text);
  let whole = !blocked && refused && wholeConversationRefusal(text, turns.at(-1));
  let first = turns.length;
  const continuation = !blocked && excluded.has(turns) && text.length <= 96;
  if (continuation && pending?.negation) {
    refused ||= externalOptOut((pending.negation === "zh" ? "不要" : "do not ") + text);
  }
  let scope = refused || continuation ? earlierRefusal(text) : undefined;
  if (continuation && pending) {
    if (pending.refused && scope) refused = true;
    if (refused && !scope) scope = pending.scope;
    if (pending.proofs && pending.slot && !scope && time >= pending.time && time - pending.time <= 45_000 &&
        completesObject(pending.slot, text)) {
      withdrawn.set(turns, pending.proofs);
      return;
    }
  }
  // Scan short, adjacent suffixes before dropping turns from the reader
  // window. Never join across a speaker, blank, omitted turn or sentence.
  if (!blocked && turns.length && !(refused && scope)) {
    for (const { text: combined, start } of adjacentUserSpans(turns, turns.length, text)) {
      if (!externalOptOut(combined)) continue;
      refused = true;
      const from = Date.parse(turns[start].created_at);
      if (!whole && time >= from && time - from <= 45_000 && wholeConversationRefusal(combined, turns[start - 1])) {
        whole = true;
        first = start;
      }
      scope = earlierRefusal(combined);
      if (scope) break;
    }
  }
  // If the first fragment alone vetoes the thread ("不要记录"), retain
  // only an unfinished decision, never that fragment's text. This allows
  // the next append ("上次对话") to specify the object of the same veto.
  if (!blocked && !(refused && scope) && (refused || continuation) && unfinishedFragment(text)) {
    const negation = /^(?:请)?(?:不要|别|禁止|不准|不许|勿)$/.test(text.trim()) ? "zh" :
      /^(?:please )?(?:do not|don['’]t|never)$/i.test(text.trim()) ? "en" : undefined;
    const slot = refused && !whole && turns.length && pendingObject(text, turns.at(-1));
    if (refused || scope || negation) incomplete.set(turns, { refused, scope, negation, time,
      ...(slot && { slot, proofs: turnProofs(turns, time) }) });
  }
  if (!refused) return;
  count("refusals");
  const proofs = whole && !scope && turnProofs(turns, first < turns.length ? Date.parse(turns[first].created_at) : time, first);
  if (proofs) withdrawn.set(turns, proofs);
  turns.length = 0;
  excluded.add(turns);
  if (scope) rememberRefusal(turns, scope, time);
}

function append(turns, role, text, time, since, blocked = false) {
  if (!Number.isSafeInteger(time) || time < since || time > Date.now() || typeof text !== "string") {
    if (role === "user") count(typeof text !== "string" ? "invalidText" : "outsideWindow");
    return;
  }
  checkRefusal(turns, role, text, time, blocked);
  if (excluded.has(turns)) return;
  if (counts && role === "user") count(blocked ? "annotationsOrMixed" : !text.trim() ? "empty" :
    text.length > 600 ? "overLength" : "readableBeforeTrim");
  if (role === "user" && (blocked || !text.trim() || text.length > 600)) text = "";
  text = text.slice(0, role === "user" ? 600 : 1800);
  if (expanded.has(turns)) {
    // Only the final answer immediately preceding feedback can support it.
    if (role === "assistant" && turns.at(-1)?.role === "assistant") turns.pop();
    text = Buffer.from(text).toString(); // do not pin a large JSON source string
  }
  turns.push({ role, text, created_at: new Date(time).toISOString() });
  if (turns.length > turnLimit(turns)) {
    const first = turns.shift();
    if (first.role === "user" && first.text) count("trimmedUsers");
  }
}

function decodeEvent(client, row, turns, since, thread) {
  if (!row) return;
  if (client === "codex") {
    const p = row.payload;
    if (counts && row.type === "event_msg" && (p?.type === "user_message" ||
        p?.type === "item_completed" && p.item?.type === "UserMessage")) {
      count("userEvents");
      if (thread && p.thread_id !== thread && (p.thread_id || p.type === "item_completed")) count("differentThread");
      if (p.synthetic || p.ignored || p.item?.synthetic || p.item?.ignored) count("ignored");
    }
    if (row.type !== "event_msg" || p?.synthetic || p?.ignored || (p?.thread_id && thread && thread !== p.thread_id)) return;
    if (p?.type === "user_message") {
      append(turns, "user", p.message, Date.parse(row.timestamp), since,
        p.text_elements != null && (!Array.isArray(p.text_elements) || p.text_elements.length > 0));
    } else if (p?.type === "agent_message" && (p.phase == null || p.phase === "final_answer")) {
      append(turns, "assistant", p.message, Date.parse(row.timestamp), since);
    } else if (p?.type === "item_completed" && (!thread || thread === p.thread_id)) {
      // Newer rollouts record completed items. Never fall back to response_item
      // as it also contains injected context and replayed instructions.
      const item = p.item;
      const recorded = Date.parse(row.timestamp);
      const at = p.completed_at_ms ?? recorded;
      if (item?.synthetic || item?.ignored) return;
      if (row.timestamp != null && !(recorded >= since && recorded <= Date.now())) {
        if (item?.type === "UserMessage") count("outsideWindow");
        return;
      }
      if (item?.type === "UserMessage") {
        appendCodexUser(turns, item.content, at, since);
      } else if (item?.type === "AgentMessage" && item.phase === "final_answer" && Array.isArray(item.content)) {
        const reply = item.content.filter(c => c?.type === "Text" && !c.synthetic && !c.ignored && typeof c.text === "string")
          .map(c => c.text).join("\n");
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
  } else if (client === "claude" && !row.isSidechain && row.message?.role === row.type) {
    if (row.type === "user") {
      const skip = row.isMeta || row.isCompactSummary || row.toolUseResult || row.sourceToolAssistantUUID || row.parentToolUseID;
      append(turns, "user", skip ? "" : textOnly(row.message.content), Date.parse(row.timestamp), since);
    } else if (row.type === "assistant") append(turns, "assistant", textOnly(row.message.content, true), Date.parse(row.timestamp), since);
  }
}

// Only skip an oversized row when its envelope establishes a non-user
// origin before the large value. A discriminator after the value, or a
// nested "type" in that value, cannot prove this was not a refusal.
const codexMetadata = new Set(["response_item", "turn_context", "compacted", "token_usage_record", "world_state",
  "inter_agent_communication_metadata"]);

function excludedCodexHeader(p) {
  return (p.source && typeof p.source === "object") ||
    (p.thread_source && p.thread_source !== "user") || p.forked_from_id || p.parent_thread_id ||
    p.attached_thread || (p.session_id && p.id && p.session_id !== p.id);
}

// Child metadata normally precedes a long base-instructions string. A
// complete JSON prefix can rule out a thread cheaply, never authorize it.
// Anything ambiguous still goes through the complete header parser below.
function excludedCodexPrefix(prefix) {
  const text = prefix.toString();
  const boundary = text.search(/,\s*"base_instructions"\s*:/);
  if (boundary < 0) return false;
  const head = parse(text.slice(0, boundary) + "}}");
  return head?.type === "session_meta" && Object.keys(head).at(-1) === "payload" &&
    head.payload && excludedCodexHeader(head.payload);
}

function safeLargeCodexRow(head) {
  const envelope = /^\s*\{\s*(?:"timestamp"\s*:\s*"[\dTZ:+.-]+"\s*,\s*)?(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"(\w+)"\s*,\s*/.exec(head);
  if (!envelope) return false;
  if (codexMetadata.has(envelope[1])) return true;
  if (envelope[1] !== "event_msg") return false;
  const payload = /^"payload"\s*:\s*\{\s*"type"\s*:\s*"(\w+)"\s*,\s*/.exec(head.slice(envelope[0].length));
  if (!payload) return false;
  if (["tool_result", "exec_command_end", "exec_command_begin", "turn_diff", "patch_apply_begin", "patch_apply_end",
    "mcp_tool_call_end", "agent_reasoning", "token_count", "image_generation_end"].includes(payload[1])) return true;
  if (!["item_started", "item_completed"].includes(payload[1])) return false;
  const item = head.slice(envelope[0].length + payload[0].length);
  const block = /^(?:(?:"(?:thread_id|turn_id)"\s*:\s*"[\w-]+"|"(?:started|completed)_at_ms"\s*:\s*\d+)\s*,\s*)*"item"\s*:\s*\{\s*"type"\s*:\s*"(\w+)"/.exec(item);
  return !!block && ["CommandExecution", "FileChange", "McpToolCall", "DynamicToolCall", "FunctionCallOutput",
    "SubAgentActivity", "HookPrompt", "Reasoning", "WebSearch",
    "ImageView", "ImageGeneration", "CollabAgentToolCall", "ContextCompaction", "Extension"].includes(block[1]);
}

function checkDeadline(deadline) {
  if (performance.now() >= deadline) throw Error("History read timed out");
}

// Keep at most a single bounded record across chunks. Never concatenate
// or JSON-parse an image or giant tool row.
function streamTranscript(read, from, size, deadline, inspect) {
  let cursor = from;
  let prefix = Buffer.alloc(0);
  let oversized = false;
  while (from < size) {
    checkDeadline(deadline);
    const chunk = read(from, Math.min(MiB, size - from));
    let pos = 0;
    while (pos < chunk.length) {
      const newline = chunk.indexOf(10, pos);
      const end = newline < 0 ? chunk.length : newline;
      const length = prefix.length + end - pos;
      if (!oversized) {
        const part = chunk.subarray(pos, Math.min(pos + 65536 - prefix.length, end));
        prefix = prefix.length ? Buffer.concat([prefix, part]) : part;
        oversized = length >= 65536;
      }
      if (newline < 0 && from + end < size) break;
      const complete = inspect(oversized ? prefix.subarray(0, 4096).toString() : prefix.toString(), oversized, newline < 0);
      if (newline < 0) {
        if (complete) cursor = undefined;
        break;
      }
      pos = newline + 1;
      cursor = from + pos;
      prefix = Buffer.alloc(0);
      oversized = false;
    }
    from += chunk.length;
  }
  return cursor;
}

function fileTurns(client, { path, st, companion, base }, since, budget, cached) {
  const spec = historyLayout(client);
  const fd = openSync(path, "r");
  let turns = [];
  let refused = false;
  let limited = false;
  let invalid = false;
  let cursor;
  let anchor;
  try {
    const actual = fstatSync(fd);
    if (actual.dev !== st.dev || actual.ino !== st.ino || actual.nlink !== 1) throw Error();
    // While another large transcript was being scanned an active log may
    // have grown. Never pair the stale size with a newly opened descriptor.
    if (actual.size !== st.size || actual.mtimeMs !== st.mtimeMs) return { unstable: true };
    function read(start, size) {
      if (size < 0 || size > budget.input) throw Error();
      const buf = Buffer.alloc(size);
      const n = readSync(fd, buf, 0, size, start);
      if (n !== size) throw Error();
      budget.input -= n;
      return buf;
    }
    const endHash = end => hash(read(Math.max(0, end - 1024), Math.min(end, 1024)));
    const extension = extname(path);
    const json = spec.type === "json" || extension === ".json";
    const custom = typeof spec.decode === "function";
    const context = { base, size: st.size, name: basename(path), dirNames: relative(base, dirname(path)).split(sep), header: null };
    const transcript = client === "antigravity" || client === "antigravity-cli";
    if (custom && !transcript && !spec.incremental && st.size > Math.min(4 * MiB, budget.input - 384 * 1024)) return { limited: true };
    if (spec.companion) {
      if (!companion || !companion.st.size) return {};
      if (companion.st.size > 65536) return { limited: true };
      const meta = openSync(companion.path, "r");
      try {
        const info = fstatSync(meta);
        if (info.ino !== companion.st.ino || info.dev !== companion.st.dev || info.nlink !== 1 ||
            info.size !== companion.st.size || info.mtimeMs !== companion.st.mtimeMs) return {};
        const data = Buffer.alloc(info.size);
        budget.input -= info.size;
        if (readSync(meta, data, 0, info.size, 0) !== info.size) return {};
        context.companion = parse(data.toString());
        if (!context.companion) return { invalid: true };
      } finally { closeSync(meta); }
    }
    const consume = row => {
      if (!row || refused) return;
      if (client === "codex") {
        if (row.type === "session_meta") { invalid = true; refused = true; turns.length = 0; return; }
        if (row.type === "event_msg" ? typeof row.payload?.type !== "string" : !codexMetadata.has(row.type)) invalid = true;
      }
      if (custom) {
        const output = spec.decode(row, context);
        if (context.invalid) invalid = true;
        if (output === null) { refused = true; turns = []; return; }
        for (const event of output) {
          if (event.role === "user" || event.role === "assistant") append(turns, event.role, event.text, event.time, since, event.blocked);
        }
      } else decodeEvent(client, row, turns, since, context.header?.payload?.id);
    };
    let headerKey;
    function identify() {
      identity.set(turns, { chat: hash(hash(path)), generation: fileIdentity(st, headerKey) });
    }
    if (json) {
      if (!custom || st.size > Math.min(4 * MiB, budget.input)) return { limited: true };
      const doc = parse(read(0, st.size).toString());
      if (client === "roo-code" ? !Array.isArray(doc) : !Array.isArray(doc?.messages)) return { invalid: true };
      identify();
      consume(doc);
      return { turns, invalid, limited: (Array.isArray(doc) ? doc : doc?.messages)?.length > 384 };
    }
    let headerEnd;
    if (client === "codex" || custom) {
      let head = read(0, Math.min((client === "codex" ? 2 : 32) * 1024, st.size));
      if (client === "codex" && head.indexOf(10) < 0 && head.length < st.size) {
        if (excludedCodexPrefix(head)) {
          count("excludedHeader");
          return { excludedHeader: true };
        }
        head = Buffer.concat([head, read(head.length, Math.min(32 * 1024, st.size) - head.length)]);
      }
      if (head.indexOf(10) < 0 && head.length < st.size) head = read(0, Math.min(256 * 1024, st.size));
      const end = head.indexOf(10);
      if (end < 0 && (client === "codex" || head.length !== st.size)) return { invalid: true };
      const first = end < 0 ? head : head.subarray(0, end);
      const header = parse(first.toString());
      if (!header || typeof header !== "object" || Array.isArray(header)) return { invalid: true };
      context.header = header;
      headerKey = hash(first);
      if (client === "codex") {
        headerEnd = end + 1;
        const p = header?.payload;
        if (header.type !== "session_meta" || !p || typeof p !== "object" || Array.isArray(p)) return { invalid: true };
        if (excludedCodexHeader(p)) {
          count("excludedHeader");
          return { excludedHeader: true };
        }
      }
    }
    // Check identity and the previous byte boundary. Truncation, rotation or
    // an in-place rewrite must never join a reply to another conversation.
    const resume = (!budget.deep || cached?.deep) && cached?.cursor > 0 && cached.size < st.size && cached.ino === st.ino &&
      cached.birth === st.birthtimeMs && cached.headerKey === headerKey &&
      (!custom || spec.incremental === true) && cached.anchor === endHash(cached.cursor);
    let from = headerEnd ?? 0;
    if (resume) {
      from = cached.cursor;
      limited = cached.limited;
      invalid = cached.invalid === true;
      turns = cached.turns.filter(t => Date.parse(t.created_at) >= since);
      if (excluded.has(cached.turns)) excluded.add(turns);
      if (earlier.has(cached.turns)) earlier.set(turns, earlier.get(cached.turns));
      const fragment = incomplete.get(cached.turns);
      if (fragment?.time >= since) incomplete.set(turns, fragment);
      if (expanded.has(cached.turns)) expanded.add(turns);
    }
    identify();
    const tail = 4 * MiB;
    const prefixLimit = MiB;
    const separate = () => {
      // Never attribute a response, a task, or a correction across a gap.
      limited = true;
      incomplete.delete(turns);
      while (turns.at(-1)?.role === "assistant") turns.pop();
      const before = turns.at(-1);
      if (before?.text) append(turns, "user", "", Date.parse(before.created_at), since);
    };
    const inspect = (line, oversized, pending) => {
      if (oversized && transcript) {
        // Never cross an unreadable user turn or an opt-out. The short
        // transcript normally contains only bounded records.
        refused = true;
        limited = true;
        return false;
      }
      if (oversized && (!custom || spec.incremental)) {
        if (client !== "codex") separate();
        else if (!safeLargeCodexRow(line.slice(0, 4096))) {
          count("unverifiedLargeRow");
          turns.length = 0;
          excluded.add(turns);
          limited = true;
        }
        return false;
      }
      if (!line.trim()) return false;
      const row = parse(line);
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        // The writer may still be appending the last line. Retry it from
        // the last newline without marking the whole file as damaged.
        if (!pending || (custom && !spec.incremental)) {
          turns.length = 0;
          excluded.add(turns);
          invalid = true;
        }
        return false;
      }
      consume(row);
      return true;
    };
    const lines = (data, pending = false) => {
      const rows = data.toString().split("\n");
      for (const [i, line] of rows.entries()) inspect(line, Buffer.byteLength(line) >= 65536, pending && i === rows.length - 1);
    };
    const stream = client === "codex" && (budget.deep || (resume && cached.deep));
    if (transcript) {
      if (st.size > budget.input - 1024) return { limited: true };
      streamTranscript(read, 0, st.size, budget.deadline, inspect);
    } else if (client === "codex") {
      // A gap, even between two images, can contain a refusal. Don't send
      // part of a thread for analysis while the middle is still unverified.
      if (st.size - from > budget.input - 1024) return { limited: true, deferred: true };
      if (stream) expanded.add(turns);
      cursor = streamTranscript(read, from, st.size, budget.deadline, inspect);
    } else if (client === "dsh") {
      const head = read(0, Math.min(65536, st.size));
      const frame = head.indexOf(zstdMagic, 4);
      const header = parse(zstdDecompressSync(frame < 0 ? head : head.subarray(0, frame), { maxOutputLength: 65536 }).toString().split("\n")[0]);
      if (header?.type !== "session") return { invalid: true };
      if (header.delegationDepth !== 0 || header.isSeeded) return {};
      const size = Math.min(st.size - from, tail, budget.input - 1024);
      const start = st.size - size;
      const chunk = read(start, size);
      if (start > from || (resume && chunk.indexOf(zstdMagic) > 0)) {
        turns.length = 0;
        incomplete.delete(turns);
        limited = true;
      }
      else if (resume) cursor = from;
      const frames = [];
      let end = chunk.length;
      for (let i = 0; end >= 4 && i < 512 && budget.output > 0; i++) {
        const offset = chunk.lastIndexOf(zstdMagic, end - 4);
        if (offset < 0) break;
        try {
          const decoded = zstdDecompressSync(chunk.subarray(offset, end), { maxOutputLength: Math.min(budget.output, 512 * 1024) });
          budget.output -= decoded.length;
          // Node's zstd reader can return an empty buffer or a prefix on
          // truncated input instead of throwing. Only commit whole records.
          if (!decoded.length || (decoded.at(-1) !== 10 &&
              !parse(decoded.subarray(decoded.lastIndexOf(10) + 1).toString()))) throw Error("Incomplete record");
          frames.push(decoded);
          if (frames.length === 1) cursor = start + end;
        } catch {
          // An incomplete last frame is retried. Never pair a reply with a
          // user turn across an oversized or unreadable intervening frame.
          if (frames.length) { turns.length = 0; incomplete.delete(turns); limited = true; break; }
        }
        end = offset;
      }
      if (end > 0 && (frames.length >= 512 || !budget.output)) limited = true;
      for (const frame of frames.reverse()) lines(frame);
    } else {
      if (st.size - from > tail) {
        const prefix = read(from, Math.min(prefixLimit, Math.max(0, budget.input - 65536)));
        const stop = prefix.lastIndexOf(10);
        if (stop >= 0) {
          lines(prefix.subarray(0, stop + 1));
          from += stop + 1;
        }
      }
      const size = Math.min(st.size - from, tail, budget.input - 1024);
      const start = st.size - size;
      let chunk = read(start, size);
      if (start > from) {
        separate();
        const newline = chunk.indexOf(10);
        chunk = newline < 0 ? Buffer.alloc(0) : chunk.subarray(newline + 1);
      }
      const stop = chunk.lastIndexOf(10);
      if (stop >= 0) cursor = st.size - (chunk.length - stop - 1);
      else if (start === from) cursor = from;
      // A final line without a delimiter may still be in flight. If it is a
      // complete record include it now but re-read the window on the next write.
      if (stop !== chunk.length - 1 && chunk.length - stop - 1 < 65536 && parse(chunk.subarray(stop + 1).toString())) cursor = undefined;
      lines(chunk, true);
    }
    if (refused) return { invalid };
    if (cursor) anchor = endHash(cursor);
    return { turns, cursor, anchor, headerKey, limited, invalid, deep: stream, resumed: !!resume };
  } finally { closeSync(fd); }
}

// A migrated OpenCode database can retain all three stale v1 tables. Never
// replay the old copy when the new layout is present, even during migration.
function openCodeSessions(db, since, historyIdentity) {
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
  let limited = false;
  let invalid = false;
  function readText(row, assistant) {
    const rows = parts.all(row.id);
    if (rows.length === 8 || rows.some(r => r.data?.length === 8192)) limited = true;
    if (rows.length === 8) return assistant ? "" : null;
    if (!rows.length || (scopedPart && rows.some(r => r.session_id !== row.session_id))) return "";
    const blocks = rows.map(r => parse(r.data));
    if (!assistant && blocks.some(b => !b || typeof b !== "object")) { invalid = true; return null; }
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
  const gaps = new WeakMap();
  const rejected = new Set();
  const reject = id => { sessions.delete(id); rejected.add(id); };
  if (rows.length === 384) limited = true;
  for (const row of rows) {
    if (typeof row.session_id !== "string" || typeof row.id !== "string" || rejected.has(row.session_id)) continue;
    if (row.data?.length === 16384) limited = true;
    const meta = parse(row.data);
    const kind = v2 ? row.type : meta?.role;
    if (v2 && kind === "idle") continue;
    const answer = answers.get(row.session_id);
    answers.delete(row.session_id);
    // Skipped records must also end an unfinished opt-out. In particular an
    // excluded thread has no remaining user text to mark the boundary.
    const previous = sessions.get(row.session_id);
    const gap = () => {
      if (!previous) return;
      incomplete.delete(previous);
      gaps.set(previous, kind === "user" ? "user" : "assistant");
    };
    if (kind !== "user") gap();
    if (v2 && kind !== "user" && kind !== "assistant") continue;
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
      // A truncated record can hide a refusal, including one followed by a
      // very large attachment. Keep the SQL read bounds and veto the thread.
      invalid = true;
      if (!v2 || kind === "user") reject(row.session_id);
      continue;
    }
    if (meta.synthetic || meta.ignored || meta.agent === "compaction" || (meta.role && meta.role !== kind)) {
      gap();
      continue;
    }
    // A reinserted message can have a recent row time and an older original time.
    const original = meta.time?.created;
    if (original !== undefined && (!Number.isSafeInteger(original) || original < since || original > Date.now())) {
      gap();
      continue;
    }
    if (kind === "assistant") {
      if (!meta.error && (meta.finish === "stop" || (!v2 && meta.finish == null))) answers.set(row.session_id, row);
      continue;
    }
    if (kind !== "user" || !rootSession.get(row.session_id)) continue;
    // v2 stores user text on the message itself, with separate rows only
    // for assistant output. Never treat attached files as part of a request.
    const blocked = v2 && meta.files !== undefined && (!Array.isArray(meta.files) || meta.files.length);
    const text = v2 ? meta.text : readText(row, false);
    if (typeof text !== "string") { invalid = true; reject(row.session_id); continue; }
    if (!text.trim() || (blocked && !externalOptOut(text))) {
      gap();
      continue;
    }
    const turns = previous ?? [];
    if (!previous) identity.set(turns, { chat: hash(hash(row.session_id)), generation: historyIdentity });
    if (gaps.has(turns) && !answer && turns.at(-1)?.text) append(turns, gaps.get(turns), "", row.time_created, since);
    gaps.delete(turns);
    if (answer) append(turns, "assistant", readText(answer, true), answer.time_created, since);
    append(turns, "user", text, row.time_created, since, blocked);
    sessions.delete(row.session_id);
    sessions.set(row.session_id, turns);
  }
  const sources = Array.from(sessions, ([key, turns]) => ({ session_id: hash(key), history_identity: historyIdentity, title: "", turns }))
    .filter(s => readable(s.turns));
  const refusals = [...sessions.values()].flatMap(turns => earlier.get(turns) ?? []);
  const blocked = [...sessions].filter(([, turns]) => excluded.has(turns)).map(([key]) => hash(key));
  const proofs = invalid || limited ? [] : [...sessions.values()].flatMap(turns => withdrawn.get(turns) ?? []);
  const pending = invalid || limited ? [] : [...sessions.values()].flatMap(turns => incomplete.get(turns)?.proofs ?? []);
  return allowedHistory(sources.slice(-64), refusals, blocked,
    limited || sources.length > 64 || sources.some(s => s.turns.length >= 48), invalid, proofs, pending);
}

async function openCode(since, prior) {
  const path = join(bases[0], "opencode.db");
  const stamps = [];
  let historyIdentity;
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      const st = checked(path + suffix);
      if (!suffix) historyIdentity = hash(JSON.stringify([path, st.dev, st.ino, st.birthtimeMs]));
      if (suffix !== "-shm") stamps.push([suffix, st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs]);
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
    const result = openCodeSessions(db, since, historyIdentity);
    if (result.refusedTurns) {
      const current = checked(path);
      if (historyIdentity !== hash(JSON.stringify([path, current.dev, current.ino, current.birthtimeMs]))) throw Error();
    }
    return { fingerprint, database: historyIdentity, ...result };
  } finally { db.close(); }
}

// WorkBuddy can retain JSONL after the owner deletes a session or switches
// accounts. If its local metadata catalog exists, only read transcripts
// listed for one unambiguous account. Never use a title, cwd, config,
// message body or path from this catalog. Standalone transcripts have no DB.
async function workBuddyFiles(base, files) {
  if (!files.length) return files;
  const path = join(dirname(base), "workbuddy.db");
  const optional = suffix => {
    try { return checked(path + suffix); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  };
  const main = optional(""), wal = optional("-wal"), shm = optional("-shm"), journal = optional("-journal");
  if (!main && !wal && !shm && !journal) return files;
  if (!main || !main.size || journal?.size || (wal?.size && !shm?.size)) throw Error();
  const { DatabaseSync } = await import("node:sqlite");
  // Without an active WAL, immutable prevents SQLite creating journal files.
  // An active WAL may contain the latest deletion, so do not ignore it.
  const db = new DatabaseSync(pathToFileURL(path).href + (wal?.size ? "?mode=ro" : "?mode=ro&immutable=1"),
    { readOnly: true, allowExtension: false });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=100; BEGIN");
    const table = db.prepare("SELECT name FROM sqlite_schema WHERE name='sessions' AND type='table' AND rootpage>0").get();
    if (!table) throw Error();
    const cols = db.prepare("PRAGMA table_xinfo(sessions)").all();
    if (cols.some(col => col.hidden)) throw Error();
    const names = new Set(cols.map(col => col.name.toLowerCase()));
    if (!["user_id", "id", "deleted_at"].every(col => names.has(col))) throw Error();
    const account = db.prepare("SELECT COUNT(*) n, COUNT(DISTINCT user_id) owners, COUNT(NULLIF(user_id,'')) owned FROM (SELECT user_id FROM sessions LIMIT 8193)").get();
    if (account.n > 8192 || account.owners > 1 || account.owned !== account.n) throw Error();
    const conditions = ["(deleted_at IS NULL OR deleted_at=-1)"];
    if (names.has("transport")) conditions.push("COALESCE(transport,'') <> 'cloud'");
    if (names.has("is_playground")) conditions.push("COALESCE(is_playground,0)=0");
    for (const col of ["automation_id", "automation_run_id", "parent_session_id", "parent_id"]) {
      if (names.has(col)) conditions.push("NULLIF(" + col + ",'') IS NULL");
    }
    const eligibility = db.prepare("SELECT 1 FROM sessions WHERE id=? AND " + conditions.join(" AND "));
    return files.filter(f => eligibility.get(basename(f.path, ".jsonl")));
  } finally { db.close(); }
}

// Only the short-lived worker holds the hot set. It is never serialized to
// storage and is destroyed on revocation, failed authorization or idle timeout.
const caches = new Map();
async function collect({ client, since, prior, paths, deep: requested }) {
  const spec = historyLayout(client);
  if (!Number.isSafeInteger(since) || since < 1) throw Error();
  bases = workerData.locations?.[client] ?? defaultRoots(root, client);
  const cutoff = Math.max(since, Date.now() - 7 * 86400000);
  if (client === "opencode") return openCode(cutoff, prior);
  const deep = client === "codex" && requested === true;
  const deadline = deep ? performance.now() + 25000 : Infinity;
  const cache = caches.get(client);
  // A failed write must not suppress a retry as "no new turns".
  const warm = cache?.since === since && cache.fingerprint === prior ? cache.files : undefined;
  const maxFiles = client === "claude" ? 16 : 64;
  const maxSessions = client === "dsh" ? 64 : 16;
  let limited = false;
  let invalid = false;
  let files;
  if (!deep && bases.length === 1 && client !== "workbuddy-history" && warm && paths?.length && paths.length <= 16 && paths.every(parts => matchesHistoryPath(spec, parts))) {
    const updated = new Map([...warm].map(([path, row]) => [path, { path, st: row.st, base: bases[0] }]));
    for (const parts of paths) {
      const path = join(bases[0], ...parts);
      try {
        const st = checked(path);
        if (st.size && st.mtimeMs >= cutoff) updated.set(path, { path, st, base: bases[0] });
        else updated.delete(path);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
        updated.delete(path);
      }
    }
    files = [...updated.values()].filter(f => f.st.mtimeMs >= cutoff).sort(latest);
    limited = cache.limited;
  } else {
    files = [];
    let found = false;
    for (const base of bases) {
      try {
        const recent = recentFiles(client, cutoff, base, () => { limited = true; });
        if (client === "workbuddy-history") {
          if (recent.length > maxFiles) { recent.length = maxFiles; limited = true; }
          files.push(...await workBuddyFiles(base, recent));
        } else files.push(...recent);
        found = true;
      } catch (e) { if (e.code !== "ENOENT") throw e; }
    }
    if (!found) throw Object.assign(Error(), { code: "ENOENT" });
    files.sort(latest);
  }
  if (client === "qoder-history" || client === "workbuddy-history") {
    // A project move or an IDE mirror can leave multiple copies. Do not
    // count the same conversation twice as independent evidence.
    const unique = new Set();
    files = files.filter(file => {
      const name = basename(file.path).toLowerCase();
      if (unique.has(name)) return false;
      unique.add(name);
      return true;
    });
  }
  // Parallel Codex runs can write dozens of child logs per user turn.
  // Let verified child headers yield their place, while bounding total
  // probes, cached metadata and bytes independently of the owner quota.
  const maxCandidates = client === "codex" ? 8 * maxFiles : maxFiles;
  if (files.length > maxCandidates) { files.length = maxCandidates; limited = true; }
  if (counts) counts.files = files.length;
  const stamp = st => [st.ino, st.size, st.mtimeMs, st.ctimeMs];
  if (spec.companion) for (const file of files) {
    const path = join(dirname(file.path), companionName(spec, basename(dirname(file.path))));
    try { file.companion = { path, st: checked(path) }; }
    catch (err) { if (err.code !== "ENOENT") throw err; file.companion = undefined; }
  }
  const base = hash(JSON.stringify([since, files.map(({ path, st, companion }) =>
    [path, ...stamp(st), ...(companion ? stamp(companion.st) : [])])]));
  const full = hash("deep/" + base);
  if (prior === full || (!deep && prior === base)) return { unchanged: true };
  const sessions = [];
  const next = new Map();
  const total = deep ? deepBudget : autoBudget;
  const budget = { input: total, output: autoBudget, deep, deadline };
  const proofs = [];
  let changed = false;
  let deferred = 0;
  let considered = 0;
  for (const file of files) {
    checkDeadline(deadline);
    if (considered === maxFiles || sessions.length === maxSessions) { limited = true; break; }
    const { st, path } = file;
    const previous = warm?.get(path);
    let row = previous;
    const metadata = file.companion && stamp(file.companion.st).join("/");
    if (!previous || (deep && !previous.deep) || previous.metadata !== metadata || previous.st.ino !== st.ino || previous.st.size !== st.size ||
        previous.st.mtimeMs !== st.mtimeMs || previous.st.ctimeMs !== st.ctimeMs) {
      if (budget.input < 512 * 1024 || !budget.output) {
        limited = true;
        if (client === "codex") deferred++;
        continue;
      }
      let result = fileTurns(client, file, cutoff, budget, previous);
      if (result.unstable) {
        const fresh = checked(path);
        if (fresh.ino !== st.ino || fresh.dev !== st.dev || fresh.nlink !== 1) throw Error();
        if (!fresh.size || fresh.mtimeMs < cutoff) continue;
        file.st = fresh;
        result = fileTurns(client, file, cutoff, budget);
        if (result.unstable) { count("unstable"); limited = true; continue; }
      }
      if (withdrawn.has(result.turns) && !result.invalid && !result.limited) {
        // A matching append anchor alone cannot prove the old turn still
        // exists. Re-read it under the same budget before retiring anything.
        const proof = result.resumed
          ? budget.input > file.st.size + 512 * 1024 ? fileTurns(client, file, cutoff, budget) : undefined
          : result;
        if (proof && !proof.invalid && !proof.limited && withdrawn.has(proof.turns)) {
          const actual = checked(path);
          if (fileIdentity(actual, proof.headerKey) === fileIdentity(file.st, result.headerKey) &&
              actual.size === file.st.size && actual.mtimeMs === file.st.mtimeMs && actual.ctimeMs === file.st.ctimeMs) {
            proofs.push(...withdrawn.get(proof.turns));
          }
        }
      }
      row = { path, st: file.st, metadata, ...result, size: file.st.size, birth: file.st.birthtimeMs, ino: file.st.ino };
      if (row.headerKey !== previous?.headerKey || row.ino !== previous?.ino || row.birth !== previous?.birth ||
          JSON.stringify(row.turns ?? []) !== JSON.stringify(previous?.turns ?? []) ||
          withdrawn.has(row.turns) || !!incomplete.get(row.turns)?.proofs !== !!incomplete.get(previous?.turns)?.proofs ||
          excluded.has(row.turns) !== excluded.has(previous?.turns) ||
          JSON.stringify(earlier.get(row.turns)) !== JSON.stringify(earlier.get(previous?.turns))) changed = true;
    }
    next.set(path, row);
    if (!row.excludedHeader) considered++;
    if (row.invalid) count("invalidFile");
    if (row.deferred) deferred++;
    if (row.invalid) invalid = true;
    if (row.limited || row.turns?.length >= turnLimit(row.turns)) limited = true;
    const turns = row.turns?.filter(t => Date.parse(t.created_at) >= cutoff);
    if (readable(turns)) {
      // Keep an unanswered final reply only in the short-lived cursor cache.
      if (row.deep && turns.at(-1).role === "assistant") turns.pop();
      // Keep legacy review cursors stable while preventing a replacement
      // file at the same path from claiming a previous draft's evidence.
      sessions.push({ session_id: hash(path), history_identity: fileIdentity(row.st, row.headerKey), title: "", turns });
    }
  }
  checkDeadline(deadline);
  const fingerprint = deep || (warm && cache.deep && !deferred && [...next.values()].every(r => !r.turns || r.deep)) ? full : base;
  if (workerData.reuse) caches.set(client, { since, fingerprint, files: next, limited, invalid, deferred, deep: fingerprint === full });
  // A tool-only append need not cause a full re-analysis.
  const noChange = warm && !changed && cache.limited === limited && cache.invalid === invalid && cache.deferred === deferred &&
    (!deep || cache.deep) && [...warm.keys()].every(path => next.has(path));
  const refusals = [...next.values()].flatMap(row => earlier.get(row.turns) ?? []);
  const blocked = [...next].filter(([, row]) => excluded.has(row.turns)).map(([path]) => hash(path));
  const pending = [...next.values()].flatMap(row => row.invalid || row.limited ? [] : incomplete.get(row.turns)?.proofs ?? []);
  const result = allowedHistory(sessions, refusals, blocked, limited, invalid, proofs, pending);
  if (counts) {
    counts.considered = considered;
    counts.removedByEarlierRefusals = sessions.length - result.sessions.length;
  }
  // A known transcript rewritten to empty must lose its evidence. Files
  // outside the bounded scan are intentionally not considered removed.
  const emptyChats = [...next].filter(([, row]) => !row.limited && !readable(row.turns))
    .map(([path]) => hash(hash(path)));
  if (emptyChats.length) result.emptyChats = emptyChats;
  if (deferred) result.stats.deferred = deferred;
  return { fingerprint, ...result, ...(noChange ? { sessions: [], unchanged: true } : {}),
    bytes: total - budget.input };
}

async function run(batch) {
  for (const source of batch) {
    try {
      const result = await collect(source);
      parentPort.postMessage(diagnostics ? { stats: result.stats, counts } : { client: source.client, ...result });
    } catch (error) {
      caches.delete(source.client);
      parentPort.postMessage({ client: source.client, error: error?.code === "ENOENT" ? "missing" : "unavailable" });
    }
  }
  if (workerData.reuse) parentPort.postMessage({ done: true });
}

if (workerData.reuse) parentPort.on("message", run);
await run(sources);
