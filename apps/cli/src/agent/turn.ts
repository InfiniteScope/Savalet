import { code, corrupt, count, list, message, object, remoteFailure, sessionId } from "./guard.ts";
import type { Data, Display } from "./guard.ts";
import type { Connection } from "./transport.ts";

export interface Scope { workspace_id?: string; partition_id?: string }
export interface Turn extends Scope {
  session_id?: string;
  prompt: string;
  propose?: boolean;
  delegate?: boolean;
  checkpoint?: { id: string; strict: boolean; revision?: string };
}

export type Progress =
  | { type: "start"; session_id: string }
  | { type: "route"; route: string }
  | { type: "tool_start"; step: number; tool: string }
  | { type: "tool_end"; step: number; tool: string; status: string; duration_ms: number }
  | { type: "delta"; text: string };

const stages = new Set(["running", "approval", "paused", "verifying", "completed", "rolling_back", "rolled_back", "conflict"]);
export function taskSummary(task: Data, session: string) {
  if (typeof task.id !== "string" || !/^work_[a-f0-9]{32}$/.test(task.id) ||
      sessionId(task.session_id) !== session || !stages.has(code(task.stage))) throw corrupt();
  const revision = typeof task.resume_revision === "string" && /^[a-f0-9]{64}$/.test(task.resume_revision);
  return {
    id: task.id, stage: code(task.stage), read_count: count(task.read_count),
    file_count: Array.isArray(task.files) ? task.files.length : 0,
    verification: ["none", "bytes", "passed", "failed"].includes(code(task.verification)) ? code(task.verification) : "none",
    can_resume: task.can_resume === true && task.requires_auto === false && task.reason !== "CANCELLED" &&
      (revision || (task.resume_revision === undefined && task.stage !== "approval")) &&
      (task.stage === "paused" || task.stage === "rolled_back" || task.stage === "approval") &&
      Array.isArray(task.attachment_ids) && task.attachment_ids.length === 0,
  };
}

export async function tasks(conn: Connection, session: string) {
  const body = await conn.get("/api/admin/work-tasks?session_id=" + encodeURIComponent(session));
  if (!Array.isArray(body.tasks)) throw corrupt();
  return list(body.tasks).map(task => ({ raw: task, summary: taskSummary(task, session) }));
}

// Never print an unfinished ASCII word: API keys, client credentials and
// absolute paths can span many delta events. Hold suspicious lines until LF.
// The final reviewed answer, which may supersede drafts, is authoritative.
function previews(display: Display, emit: (event: Progress) => void) {
  let tail = "";
  let scanAt = 0;
  return (text: string, final = false) => {
    tail += text;
    if (tail.length > 1_048_576) throw corrupt();
    const newline = text.lastIndexOf("\n");
    let cut = final ? tail.length : newline < 0 ? 0 : tail.length - text.length + newline + 1;
    if (!final && cut === 0 && tail.length >= scanAt) {
      let end = tail.length;
      while (end && tail.charCodeAt(end - 1) >= 33 && tail.charCodeAt(end - 1) <= 126) end--;
      const candidate = tail.slice(0, end);
      if (!/[\\/:=\x1b]|bearer|password|token|secret|api[_-]?key/i.test(candidate)) cut = end;
      scanAt = Math.max(tail.length + 32, tail.length * 2);
    }
    if (cut) {
      const safe = display.text(tail.slice(0, cut));
      if (safe) emit({ type: "delta", text: safe });
      tail = tail.slice(cut);
      scanAt = 0;
    }
  };
}

// A retry notice alone says nothing about the final result. Keep partial text
// available, but never send an incomplete answer to a caller as a success.
const failed = new Set([
  "LLM_ERROR", "LLM_GATEWAY_NOT_CONFIGURED", "EMPTY_MODEL_RESPONSE", "OUTPUT_TRUNCATED",
  "BUDGET_EXHAUSTED", "TOOL_CALL_LIMIT_REACHED", "TOOL_FAILED_REPEATED", "TOOL_DENIED_REPEATED",
  "WORK_INTERRUPTED", "WORK_WRITE_FAILED", "WORK_INCOMPLETE", "WORK_ROLLED_BACK", "WORK_CONFLICT",
  "WORK_SOURCE_GAP", "WORK_TEST_EDIT_PENDING", "WORK_REVIEW_PENDING", "WORK_COMPARISON_UNAVAILABLE",
  "UNSUPPORTED_COMPLETION", "WRITE_READBACK_MISMATCH", "NO_WRITE_RECEIPT", "TIMEOUT", "ABORTED",
  "READ_ONLY_TURN", "TESTS_PENDING",
]);

export async function turn(conn: Connection, input: Turn, emit: (event: Progress) => void) {
  const { display } = conn;
  const request = {
    message: message(input.prompt), interaction_mode: "work",
    permission_mode: input.propose && !input.delegate ? "controlled_write" : "read_only",
    agent_bridge: input.delegate ? true : undefined,
    session_id: input.session_id, workspace_id: input.workspace_id, partition_id: input.partition_id,
    work_task_id: input.checkpoint?.id, strict_grounding: input.checkpoint?.strict,
    work_task_revision: input.checkpoint?.revision,
  };
  const preview = previews(display, emit);
  const steps = new Map<unknown, number>();
  let session = "", toolCount = 0, pending = false;
  for await (const { type, body } of conn.stream(request)) {
    if (type === "error") throw remoteFailure(display.text(body.reason_code));
    if (type === "compacted") continue;
    if (type === "start") {
      if (session || body.role !== "owner") throw remoteFailure("AUTH_REQUIRED");
      session = sessionId(body.session_id);
      if (session !== display.text(session) || (input.session_id && input.session_id !== session)) throw corrupt();
      emit({ type, session_id: session });
      continue;
    }
    if (!session) throw corrupt();
    if (type === "route") {
      emit({ type, route: code(display.text(body.route), "work") });
    } else if (type === "tool_start" || type === "tool_end") {
      const tool = code(display.text(body.tool_name), "tool");
      if (type === "tool_start") {
        steps.set(body.call_id, ++toolCount);
        emit({ type, step: toolCount, tool });
      } else {
        const status = code(display.text(body.status), "unknown");
        pending ||= status === "pending_approval";
        emit({ type, tool, step: steps.get(body.call_id) ?? ++toolCount, status, duration_ms: count(body.duration_ms) });
        steps.delete(body.call_id);
      }
    } else if (type === "delta") {
      if (typeof body.text !== "string") throw corrupt();
      // After a tool requests approval the server may replay the notice
      // in chunks. Show the complete, localized notice with its review data.
      if (!pending) preview(body.text);
    } else if (type === "approval") {
      pending = true;
    } else if (type === "done") {
      const answer = object(body.answer);
      if (typeof answer.text !== "string" || !Array.isArray(answer.warnings) ||
          (body.interaction_mode !== undefined && body.interaction_mode !== "work")) throw corrupt();
      preview("", true);
      const warnings = answer.warnings.map(value => code(display.text(value).split(":")[0])).filter(Boolean);
      // A tool may have emitted pending_approval before the orchestrator
      // failed. A failed turn cannot issue an actionable proposal.
      const aborted = warnings.includes("ORCHESTRATOR_ERROR");
      const approvals = aborted ? [] : list(body.approvals);
      const task = body.work_task ? taskSummary(object(body.work_task), session) : undefined;
      pending ||= approvals.length > 0 || warnings.includes("APPROVAL_REQUIRED") || task?.stage === "approval";
      const usage = object(answer.usage);
      const status = aborted ? "incomplete" : pending ? "approval_required" :
        warnings.some(w => failed.has(w)) || answer.warnings.includes("TOOL_ARGS_INVALID:unstructured") ||
        !answer.text.trim() || (task && task.stage !== "completed") ? "incomplete" : "completed";
      return {
        // Only this projection is public. Never forward raw events, arguments,
        // proposal ids, file lists, profile hints, hidden reasoning or traces.
        result: {
          type: "done", session_id: session, status, text: display.text(answer.text), warnings,
          route: code(display.text(answer.route), "work"), tool_count: toolCount, task,
          usage: { model_calls: count(usage.model_calls), input_tokens: count(usage.input_tokens),
            output_tokens: count(usage.output_tokens), latency_ms: count(usage.latency_ms) },
        },
        proposals: input.propose || input.delegate ? approvals : [],
      };
    }
  }
  throw corrupt();
}
