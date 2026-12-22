// Format adapters are pure. The worker alone resolves paths, enforces consent
// dates, caps reads and controls the lifetime of the returned conversation.
// [] skips an event, an empty user message breaks reply attribution, and null
// rejects an unsupported, branched or ambiguous file for the current scan.
const project = /^[^./\\:\0][^/\\:\0]{0,254}$/u;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const empty = value => value == null || (Array.isArray(value) && !value.length);
const iso = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)
  ? Date.parse(value) : NaN;

function turn(role, text, time) {
  if (!Number.isSafeInteger(time)) return [];
  if (typeof text !== "string" || (role === "user" && (/^\s*[/!?<@]/.test(text) ||
      /<(?:session_context|hook_context|system-reminder|environment_details|file_content)\b/i.test(text)))) text = "";
  return [{ role, text, time }];
}

// Never take a string from an object that also describes an attachment, a
// thought, a tool result, or an injected prompt. Do not drop qualifiers.
function plain(parts, typed = false) {
  if (!typed && typeof parts === "string") return parts;
  if (!Array.isArray(parts) || !parts.length || parts.length > 64) return "";
  for (const part of parts) {
    if (!typed && typeof part === "string") continue;
    if (typeof part?.text !== "string" || (typed && part.type !== "text") ||
        Object.keys(part).some(k => k !== "text" && !(typed && k === "type"))) return "";
  }
  return parts.map(part => typeof part === "string" ? part : part.text).join("\n");
}

function hidden(row, allowedAgent) {
  return row.synthetic || row.ignored || row.isMeta || row.isSidechain || row.hidden ||
    row.isSynthetic || (row.agentId && row.agentId !== allowedAgent) || row.subagentId || row.parentSessionId ||
    row.forkedFrom || row.parentTaskId || !empty(row.attachments) || !empty(row.images);
}

function geminiMessage(row) {
  if (!row || !["user", "gemini"].includes(row.type)) return [];
  const role = row.type === "user" ? "user" : "assistant";
  const content = plain(row.content);
  const text = (!hidden(row) && empty(row.toolCalls) && content &&
    (row.displayContent == null || plain(row.displayContent) === content)) ? content : "";
  return turn(role, text, iso(row.timestamp));
}

function gemini(row, { header, name }) {
  const info = name.endsWith(".json") ? row : header;
  if (!info || typeof info.sessionId !== "string" || !info.sessionId ||
      !name.endsWith("-" + info.sessionId.slice(0, 8) + (name.endsWith(".json") ? ".json" : ".jsonl")) ||
      !info.projectHash || !Number.isFinite(iso(info.startTime)) || hidden(info) ||
      (info.kind != null && info.kind !== "main") || info.subagentMetadata) return null;
  if (name.endsWith(".json")) {
    if (!Array.isArray(row.messages)) return null;
    return row.messages.slice(-384).flatMap(geminiMessage);
  }
  if (row?.$rewindTo != null || row?.$set?.messages || row?.$set?.subagentMetadata ||
      (row?.$set?.kind && row.$set.kind !== "main") || (row?.sessionId && row.sessionId !== info.sessionId)) return null;
  if (row?.$patch) {
    const { updates, removeIds, orderIds } = row.$patch;
    // Result-only tool patches are harmless. Changed content or ordering
    // would require rebuilding the visible transcript before attribution.
    return empty(removeIds) && empty(orderIds) && Array.isArray(updates) &&
      updates.every(update => update?.id && update.content === undefined && Array.isArray(update.toolCalls)) ? [] : null;
  }
  return geminiMessage(row);
}

function qwen(row, { name, header }) {
  if (header?.sessionId !== name.slice(0, -6) || header?.parentUuid !== null ||
      hidden(header) || row?.sessionId !== header.sessionId || !row.uuid || row.forkedFrom ||
      (row.subtype === "session_source" && row.systemPayload?.sourceType !== "cli") ||
      ["parent_session", "agent_bootstrap", "agent_launch_prompt", "rewind", "session_clear",
        "input_rejected", "managed_session_header_v1"].includes(row.subtype)) return null;
  if (row.type !== "user" && row.type !== "assistant") return [];
  const user = row.type === "user";
  const msg = row.message;
  const payload = row.systemPayload;
  let text = plain(msg?.parts);
  const steering = user && row.subtype === "mid_turn_user_message" && payload;
  if (hidden(row) || (row.subtype && !steering) || row.teammateTurn || row.backgroundTurn || row.goalContext ||
      row.externalInputKind || row.externalRecordKey || row.agentRunId || row.clientInitiatedSkills || row.toolCallResult ||
      row.provenance !== (user ? "real_user" : "assistant_output") || msg?.role !== (user ? "user" : "model") ||
      (payload && (!user || payload.mod || payload.asUser || payload.hookContext ||
        payload.hasInlineTextAttachment || payload.hasReferencedFileExpansion ||
        !empty(payload.inputAnnotations) || !empty(payload.attachmentReferences) ||
        !empty(payload.resourceLinks) || payload.displayText !== text))) text = "";
  return turn(row.type, text, iso(row.timestamp));
}

function kimi(row, context) {
  const { header } = context;
  if (header?.type !== "metadata" || typeof header.protocol_version !== "string" ||
      !/^1\.[0-5]$/.test(header.protocol_version) ||
      (header.min_protocol_version != null && !/^1\.[0-5]$/.test(header.min_protocol_version)) ||
      !Number.isSafeInteger(header.created_at) || hidden(header, "main") ||
      ["agent.switched", "context.undo", "context.undone", "context.clear"].includes(row?.type)) return null;
  if (row?.type === "turn.prompt" || row?.type === "turn.steer") {
    context.step = null;
    context.turnId = row.turnId;
    const text = plain(row.input, true);
    const meta = row.origin?.clientMetadata;
    const own = row.origin?.kind === "user" && !hidden(row, "main") && !row.clockOnly &&
      (!row.trigger || row.trigger === "normal") && empty(row.origin.skillActivations) &&
      (empty(meta) || (Array.isArray(meta) && meta.length === 1 && meta[0]?.display_text === text));
    return turn("user", own ? text : "", row.time);
  }
  // append_message includes transformed prompts and injected context. Only
  // a completed model step can be the reply the next user turn evaluates.
  if (row?.type !== "context.append_loop_event" || !row.event || hidden(row, "main")) return [];
  const e = row.event;
  if (e.type === "step.begin") {
    context.step = e.uuid && e.turnId != null && (context.turnId == null || e.turnId === String(context.turnId))
      ? { uuid: e.uuid, turnId: e.turnId, n: e.step, text: "" } : null;
    return [];
  }
  const step = context.step;
  if (!step || e.turnId !== step.turnId || e.step !== step.n) return [];
  if (e.type === "content.part" && e.stepUuid === step.uuid && e.part?.type === "text") {
    step.text = (step.text + plain([e.part], true)).slice(0, 1800);
  } else if (e.type === "tool.call") {
    context.step = null;
  } else if (e.type === "step.end" && e.uuid === step.uuid) {
    context.step = null;
    if (e.finishReason === "end_turn" || e.finishReason === "stop") return turn("assistant", step.text, row.time);
  }
  return [];
}

function copilot(row, { header, dirNames }) {
  if (header?.type !== "session.start" || header.parentId !== null || !header.data?.copilotVersion ||
      header.data.sessionId !== dirNames[0] || header.data.detachedFromSpawningParentSessionId ||
      hidden(header) || hidden(header.data) || header.checkpoint || header.occurredAt) return null;
  if (row?.type !== "user.message" && row?.type !== "assistant.message") return [];
  const user = row.type === "user.message";
  const data = row.data;
  if (row.agentId) return []; // a child event copied into its parent
  let text = data?.content;
  if (!data || hidden(row) || row.checkpoint || row.ephemeral || row.occurredAt ||
      hidden(data) || data.agentAuthored || data.isAutopilotContinuation || data.actorLogin ||
      data.parentAgentTaskId || data.hasSubmittedTask === false || !empty(data.nativeDocumentPathFallbackPaths) ||
      !empty(data.causalDependencies) || !empty(data.toolRequests) ||
      (data.source && data.source !== "user") || (!user && data.phase && data.phase !== "final_answer") ||
      (data.chunkCount != null && data.chunkIndex !== data.chunkCount - 1)) text = "";
  return turn(user ? "user" : "assistant", text, iso(row.timestamp));
}

function cline(doc, { name, dirNames, companion: manifest }) {
  const id = dirNames[0];
  const origin = doc.origin;
  const metadata = manifest?.metadata;
  if (doc.version !== 1 || doc.sessionId !== id || id.includes("__") || name !== id + ".messages.json" ||
      doc.agent !== "lead" || doc.taskType || hidden(doc) || !Array.isArray(doc.messages) ||
      origin?.sessionId !== id || !["cli", "desktop", "vscode"].includes(origin.source) ||
      origin.mode !== "user" || origin.trigger || origin.parentThreadId || origin.subagent ||
      manifest?.version !== 1 || manifest.session_id !== id || manifest.source !== origin.source ||
      manifest.interactive !== true || manifest.team_name || hidden(manifest) ||
      metadata?.fork || metadata?.handoff || metadata?.importedFrom || metadata?.sessionHistoryOrigin?.trigger ||
      (metadata && hidden(metadata))) return null;
  return doc.messages.slice(-384).flatMap(msg => {
    if (msg?.role !== "user" && msg?.role !== "assistant") return [];
    const meta = msg.metadata;
    const skip = hidden(msg) || (msg.agent && msg.agent !== "lead") || (msg.sessionId && msg.sessionId !== id) ||
      (meta && (hidden(meta) || meta.kind || (meta.displayRole && meta.displayRole !== msg.role) ||
        (meta.userRunSpan != null && meta.userRunSpan !== 1)));
    const text = typeof msg.content === "string" ? msg.content : plain(msg.content, true);
    const synthetic = msg.role === "user" && /^\s*(?:\[TASK RESUMPTION\]|The user approved switching to act mode\.)/i.test(text);
    return turn(msg.role, skip || synthetic ? "" : text, msg.ts);
  });
}

function roo(doc, { dirNames, companion: task }) {
  // Roo renders the initial prompt and model answers with the same "text"
  // discriminator. Cross-check the original task instead of guessing.
  if (!Array.isArray(doc) || !doc.length || task?.id !== dirNames[0] || task.rootTaskId || hidden(task) ||
      typeof task.task !== "string" || doc[0]?.type !== "say" || doc[0].say !== "text" ||
      doc[0].text !== task.task) return null;
  return doc.slice(-384).flatMap(msg => {
    if (msg?.type !== "say" || !["text", "user_feedback", "completion_result"].includes(msg.say)) return [];
    const user = msg === doc[0] || msg.say === "user_feedback";
    return turn(user ? "user" : "assistant", hidden(msg) || msg.partial ? "" : msg.text, msg.ts);
  });
}

// Only the request envelope is a user's statement. The metadata following
// it can contain workspace paths, open editors and unrelated selections.
// Do not parse transcript_full, planner thoughts, injected tasks or tools.
function antigravity(row, { header }) {
  if (!Number.isSafeInteger(row.step_index) || row.step_index < 0 ||
      !["SYSTEM_MESSAGE", "USER_INPUT", "CHECKPOINT"].includes(header?.type) ||
      row.parentSessionId || row.subagentId || row.forkedFrom) return null;
  if (row.type !== "USER_INPUT" || row.source !== "USER_EXPLICIT") return [];
  if (typeof row.content !== "string") return null;
  const request = /^\s*<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(row.content);
  const time = iso(row.created_at);
  if (!request || !Number.isSafeInteger(time)) return null;
  const tail = row.content.slice(request[0].length);
  const unique = !/<\/?USER_REQUEST>/.test(request[1] + tail);
  const clean = unique && !/<\/?[a-z_]/i.test(request[1]) && row.status === "DONE" &&
    !hidden(row) && empty(row.media) && empty(row.truncated_fields) &&
    /^\s*(?:<ADDITIONAL_METADATA>[\s\S]*<\/ADDITIONAL_METADATA>\s*)?(?:<USER_SETTINGS_CHANGE>[\s\S]*<\/USER_SETTINGS_CHANGE>\s*)?$/.test(tail);
  // Even a turn excluded from learning can carry a request to opt out.
  // A blocked event is only checked for refusal, never retained as evidence.
  if (!clean) return [{ role: "user", text: unique ? request[1] : row.content, time, blocked: true }];
  return turn("user", request[1].trim(), time);
}

function antigravityLayout(folder) {
  return { root: [".gemini", folder, "brain"], dirs: [uuid, /^\.system_generated$/, /^logs$/],
    file: /^transcript\.jsonl$/, type: "jsonl", decode: antigravity };
}

export const historyFormats = {
  antigravity: antigravityLayout("antigravity"),
  "antigravity-cli": antigravityLayout("antigravity-cli"),
  "gemini-cli": {
    root: [".gemini", "tmp"], dirs: [project, /^chats$/],
    file: /^session-\d{4}-\d\d-\d\dT\d\d-\d\d-(?:\d+-)?[a-zA-Z0-9_-]{1,8}\.jsonl?$/,
    type: "jsonl", decode: gemini,
  },
  "qwen-code": {
    root: [".qwen", "projects"], dirs: [project, /^chats$/],
    file: /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.jsonl$/i,
    type: "jsonl", decode: qwen,
  },
  "kimi-code": {
    root: [".kimi-code", "sessions"],
    dirs: [project, /^(?:session_)?[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i, /^agents$/, /^main$/],
    file: /^wire\.jsonl$/, type: "jsonl", decode: kimi,
  },
  "copilot-cli": {
    root: [".copilot", "session-state"], dirs: [uuid],
    file: /^events\.jsonl$/, type: "jsonl", incremental: true, decode: copilot,
  },
  cline: {
    root: [".cline", "data", "sessions"], dirs: [/^[a-zA-Z0-9_-]{1,128}$/],
    file: /^[a-zA-Z0-9_-]{1,128}\.messages\.json$/, type: "json", companion: "{id}.json", decode: cline,
  },
  "roo-code": {
    root: [".vscode-mock", "global-storage", "tasks"], dirs: [uuid],
    file: /^ui_messages\.json$/, type: "json", companion: "history_item.json", decode: roo,
  },
};
