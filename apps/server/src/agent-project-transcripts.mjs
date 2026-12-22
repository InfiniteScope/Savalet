// Both applications store transcripts below projects/<workspace>, but write
// different event envelopes. Do not accept either client's logs in the other.
const project = /^[^./\\:\0][^/\\:\0]{0,254}$/u;
const file = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.jsonl$/i;
const iso = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)
  ? Date.parse(value) : NaN;
const marked = x => !!x && (x.hidden || x.synthetic || x.isSynthetic || x.isMeta || x.ignored ||
  x.isCompactSummary || x.toolUseResult != null || x.sourceToolAssistantUUID || x.parentToolUseID ||
  x.isReplay || x.injected || x.isInjected || x.isSystemGenerated || x.isError || x.error || x.partial);
const derived = row => row.isSidechain || row.isSubagent || row.isSubAgent || row.subagentId ||
  row.agentId || row.parentSessionId || row.parent_session_id || row.parentTaskId || row.forkedFrom ||
  row.forkedFromSessionId || row.automationId || row.automationRunId || row.isAutomation ||
  /^(?:fork|branch|rollback|rewind|truncate|session_rewind|session_fork)$/.test(row.type);
const extra = row => [row?.attachments, row?.images, row?.files].some(value =>
  value != null && (!Array.isArray(value) || value.length > 0));
const injected = /<(?:session_context|hook_context|system[-_]reminder|automation_system_reminder|environment_details|previous_user_message|user_query|file_content|command-name|local-command-caveat|task-notification|teammate-message)\b/i;

// The worker also checks an explicit refusal in a user message with an
// attachment, but never uses the remaining text as positive evidence.
function event(role, text, time, blocked = false) {
  if (!Number.isSafeInteger(time)) return null;
  if (role === "user") blocked ||= /^\s*[/!?<@]/.test(text) || injected.test(text);
  return [{ role, time, text, blocked }];
}

function parts(content, type) {
  if (!Array.isArray(content) || !content.length || content.length > 64) return { text: "", mixed: true };
  const text = content.filter(part => part?.type === type && typeof part.text === "string" && !marked(part));
  return { text: text.map(part => part.text).join("\n"), mixed: text.length !== content.length };
}

function stripContext(text) {
  const wrapper = /^<(system-reminder|previous_user_message)(?:\s[^<>]{1,1024})?>[\s\S]*?<\/\1>\s*/;
  for (let i = 0; i < 8 && wrapper.test(text); i++) text = text.replace(wrapper, "");
  return text;
}

function unsupported(context) {
  context.invalid = true;
  return null;
}

// WorkBuddy bundles host text and the actual question in input_text. Never
// search for a user_query inside a reminder, previous message or tool result.
// https://github.com/volcengine/OpenViking/issues/5051
function workBuddy(row, context) {
  const { name } = context;
  if (derived(row)) return null;
  if (row.sessionId != null && row.sessionId + ".jsonl" !== name) return unsupported(context);
  if (row.type !== "message" || !["user", "assistant"].includes(row.role)) return [];
  if (row.sessionId + ".jsonl" !== name || !Number.isSafeInteger(row.timestamp)) return unsupported(context);
  const user = row.role === "user";
  const blocks = parts(row.content, user ? "input_text" : "output_text");
  if (marked(row)) return event(row.role, "", row.timestamp);
  if (!user) return event("assistant", blocks.mixed || extra(row) ? "" : blocks.text, row.timestamp);
  if (!Array.isArray(row.content) || row.content.length > 64) return unsupported(context);
  const origin = row.origin?.kind ?? row.origin;
  if (origin != null && origin !== "human" && origin !== "user") return event("user", "", row.timestamp);
  let text = blocks.text.trim();
  if (/<automation_system_reminder\b/i.test(text)) return null;
  // Drop complete host blocks at a boundary only. Treat unknown envelopes,
  // repeated questions and reminders embedded in a question as ambiguous.
  text = stripContext(text);
  const query = /^<user_query>([\s\S]*?)<\/user_query>/.exec(text);
  if (query) {
    // Ambiguous or repeated queries may still include a later opt-out.
    if (stripContext(text.slice(query[0].length).trim())) return event("user", text, row.timestamp, true);
    text = query[1].trim();
  } else if (text !== blocks.text.trim() || !origin) {
    if (text) context.invalid = true;
    return event("user", text, row.timestamp, true);
  }
  return event("user", text, row.timestamp, blocks.mixed || !!extra(row));
}

// The IDE's transcript starts with session_info. The CLI may instead start
// with the first user turn. Recent CLI builds save the original typed text in
// humanInput and add context to message.content. Never use the expanded copy.
// https://qoder.mintlify.app/extensions/hooks
// https://github.com/jazzenchen/agent-hud-open/blob/main/src/crates/agents/src/qoder/transcript.rs
function qoder(row, context) {
  const { name, header, dirNames } = context;
  if (derived(row)) return null;
  if (row.sessionId != null && row.sessionId + ".jsonl" !== name) return unsupported(context);
  if (dirNames[1] === "transcript" && (header.type !== "session_meta" ||
      header.data?.meta_type !== "session_info" || header.sessionId + ".jsonl" !== name)) return unsupported(context);
  if (row.type === "session_meta") {
    const data = row.data;
    if (data?.meta_type === "session_info") {
      if (context.hasInfo || data.content?.session_type !== "assistant" || derived(data.content)) return null;
      context.hasInfo = true;
    }
    if (["branch", "fork", "rollback", "rewind"].includes(data?.meta_type)) return null;
    return [];
  }
  const { type, message, humanInput, origin } = row;
  if (type !== "user" && type !== "assistant") return [];
  if (row.sessionId + ".jsonl" !== name || message?.role !== type) return unsupported(context);
  const time = iso(row.timestamp);
  if (!Number.isSafeInteger(time)) return unsupported(context);
  if (marked(row) || marked(message)) return event(type, "", time);
  if (type === "assistant") {
    const reply = parts(message.content, "text");
    const stop = message.stop_reason;
    return event(type, reply.mixed || (stop && !["end_turn", "stop"].includes(stop)) ? "" : reply.text, time);
  }
  if ((origin != null && (origin.kind ?? origin) !== "human") || marked(humanInput)) return event(type, "", time);
  const text = humanInput == null ? message.content : humanInput.text;
  if (typeof text !== "string") return event(type, parts(message.content, "text").text, time, true);
  const mixed = Array.isArray(message.content) && parts(message.content, "text").mixed;
  return event(type, text, time, !!(extra(row) || extra(message) || extra(humanInput) || mixed));
}

export const projectTranscripts = {
  "workbuddy-history": { root: [".workbuddy", "projects"], dirs: [project], file, type: "jsonl", decode: workBuddy },
  "qoder-history": {
    root: [".qoder", "projects"], dirs: [project, /^transcript$/], inlineDepth: 1, file,
    type: "jsonl", decode: qoder,
  },
};
