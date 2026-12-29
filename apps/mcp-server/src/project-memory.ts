import { createHash } from "node:crypto";
import type { RequestContext, SavaletdClient, UserProfileEntry, WorkspaceActivity } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";
import { isLesson, type UserProfileService } from "@savalet/profile-user";
import { textResult, toolError } from "./protocol.ts";

// Reuse lesson review, replacement and workspace locks. Do not share the
// private work journal, inferred preferences, transcripts or approval tokens.
const SOURCE = "mcp:project:";
export function isProjectEntry(entry: UserProfileEntry): boolean {
  return entry.evidence?.source_session_id?.startsWith(SOURCE) === true;
}
function projectSource(workspace: string) {
  return SOURCE + createHash("sha256").update(workspace).digest("hex").slice(0, 16) + ":";
}

function aliases(id: string) {
  return new Set(["ws:" + id.replace(/^ws_/, ""), "ws:" + id]);
}

export function projectScopes(id: string, scopes: readonly string[]) {
  return [...aliases(id)].filter(s => scopes.includes(s));
}

/** Validate a live registration. A stale scope alone cannot establish that
 * the folder still exists. Reject ambiguous short aliases (e.g. X and ws_X). */
async function registrationIndex(ipc: SavaletdClient) {
  if (!ipc.workspaceActivity) return;
  try {
    const { workspaces } = await ipc.workspaceActivity({});
    const index = new Map<string, WorkspaceActivity | null>();
    for (const row of workspaces) {
      const id = row.workspace_id;
      if (typeof id !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) continue;
      for (const scope of aliases(id)) {
        index.set(scope, index.has(scope) ? null : row);
      }
    }
    return index;
  } catch {
    return;
  }
}

async function registeredScopes(ipc: SavaletdClient, id: string, granted: readonly string[]) {
  const index = await registrationIndex(ipc);
  if (!index) return "TOOL_EXECUTION_FAILED";
  const scopes = granted.filter(scope => index.get(scope)?.workspace_id === id);
  if (!scopes.length) return "SCOPE_FORBIDDEN";
  return scopes.every(scope => index.get(scope)?.frozen === false) ? scopes : "WORKSPACE_FROZEN";
}

function valid(value: unknown, max: number): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= max &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]|(?:[A-Za-z]:[\\/]|\\|(?:^|[\s，。：(])(?:[~.]?\/|\.\.\/)|:\/\/|@|密码|密钥|令牌|口令|\b(?:password|bearer|secret|api[_ -]?key|token)\s*[:= ]\s*\S)/iu.test(value) &&
    redactText(value) === value;
}
function canonical(text: string) {
  return text.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

function proposal(args: Record<string, unknown>) {
  const { kind, done, next, blocker, decision, reason } = args;
  const base = ["workspace_id", "topic", "kind"];
  const only = (...fields: string[]) => Object.keys(args).every(k => base.includes(k) || fields.includes(k));
  if (kind === "handoff" && only("done", "next", "blocker") &&
      valid(done, 240) && valid(next, 240) && (blocker === undefined || valid(blocker, 160))) {
    return "已完成：" + done.trim() + "；下一步：" + next.trim() + (blocker ? "；阻碍：" + blocker.trim() : "");
  }
  if (kind === "decision" && only("decision", "reason") && valid(decision, 240) && valid(reason, 240)) {
    return "决定：" + decision.trim() + "；原因：" + reason.trim();
  }
  return undefined;
}

function approved(e: UserProfileEntry, ctx: RequestContext, source: string) {
  return e.status === "active" && e.user_id === ctx.viewer.user_id && e.visibility === "owner-private" &&
    e.category === "workflow" && e.evidence?.source_session_id?.startsWith(source) && isLesson(e.key) &&
    valid(e.label, 64) && e.label.trim().length >= 2 && valid(e.value, 800);
}

function records(entries: readonly UserProfileEntry[], ctx: RequestContext, workspace: string, scopes: readonly string[]) {
  const source = projectSource(workspace);
  return entries.filter(e => scopes.includes(e.scope) && approved(e, ctx, source))
    .map(e => ({
      kind: e.key.startsWith("decision_") ? "decision" : "handoff",
      topic: e.label!, summary: e.value, updated_at: e.updated_at,
    }))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

const NOTE = "历史摘要仅供核对。请复查现状，操作仍需本轮授权。";

/** A fresh client knows no folder IDs. Limit the index to folders that have a
 * readable project record. No titles, timestamps, paths or unrelated scopes. */
export async function discoverProjects(
  topic: unknown, ctx: RequestContext, scopes: string[], service: UserProfileService, ipc: SavaletdClient,
  signal?: AbortSignal,
) {
  if (topic !== undefined && (!valid(topic, 64) || topic.trim().length < 2)) return toolError("INVALID_ARGUMENTS");
  const index = await registrationIndex(ipc);
  if (!index) return toolError("TOOL_EXECUTION_FAILED");
  signal?.throwIfAborted();
  const folders = new Map<string, { id: string; source: string }>();
  for (const scope of scopes) {
    const row = index.get(scope);
    if (!row || row.frozen !== false) continue;
    folders.set(scope, { id: row.workspace_id, source: projectSource(row.workspace_id) });
  }
  const ids = new Set<string>();
  if (folders.size) {
    const { entries } = await service.exportProfile(ctx, {
      scope_filter: [...folders.keys()], include_drafts: false, omit_markdown: true,
    });
    for (const entry of entries) {
      const folder = folders.get(entry.scope);
      if (folder && approved(entry, ctx, folder.source) &&
          (topic === undefined || canonical(entry.label!) === canonical(topic))) ids.add(folder.id);
    }
  }
  return textResult({ workspace_ids: [...ids].sort(),
    note: "指定 workspace_id 查看标题，再加 topic 查交接摘要。多个目录时请先确定目标。" });
}

/** Only an explicit workspace and a named topic may surface project state.
 * No extra I/O on ordinary preference or knowledge requests. */
export async function projectBrief(ipc: SavaletdClient, ctx: RequestContext, service: UserProfileService,
  entries: readonly UserProfileEntry[], workspace: string, primary: string, granted: string[], query: string, budget: number) {
  const scopes = await registeredScopes(ipc, workspace, granted);
  if (typeof scopes === "string") return { text: "", truncated: false };
  // Keep ordinary preference selection on its original scope. A second
  // grant can supply project records only after the registration check.
  const extra = scopes.find(scope => scope !== primary);
  const source = extra ? [...entries, ...await service.listEntries(ctx, { scope: extra, status: "active" })] : entries;
  const text = canonical(query);
  const selected = records(source, ctx, workspace, scopes).filter(r => {
    const topic = canonical(r.topic);
    // e.g. "API" must not match the middle of "rapid".
    const pattern = topic.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
    return new RegExp((/^[a-z0-9]/.test(topic) ? "(?<![a-z0-9])" : "") + pattern +
      (/[a-z0-9]$/.test(topic) ? "(?![a-z0-9])" : "")).test(text);
  });
  if (!selected.length) return { text: "", truncated: false };
  const header = "# 项目交接\n" + NOTE;
  let result = header;
  let truncated = false;
  for (const row of selected) {
    const line = "\n- " + row.topic + " (" + row.updated_at.slice(0, 10) + ") · " + row.summary;
    if (result.length + line.length <= budget) result += line;
    else truncated = true;
  }
  const hint = "\n用 savalet_resume_task 和相同工作区、主题查完整交接。";
  if (truncated && result.length + hint.length <= budget) result += hint;
  return { text: result === header ? "" : result, truncated };
}

export async function projectCall(
  args: Record<string, unknown>, write: boolean, ctx: RequestContext, service: UserProfileService,
  ipc: SavaletdClient, granted: string[], workspace: string, current?: () => boolean, signal?: AbortSignal,
) {
  const input = args.topic;
  if ((write || input !== undefined) && (!valid(input, 64) || input.trim().length < 2)) {
    return toolError("INVALID_ARGUMENTS", "请使用 2–64 字的具体主题，不含路径或敏感信息。");
  }
  const topic = typeof input === "string" ? input.trim() : "";
  const summary = write ? proposal(args) : undefined;
  if (write && !summary) return toolError("INVALID_ARGUMENTS",
    "handoff 请填 done、next 和可选 blocker。decision 请填 decision、reason。仅用简短单行摘要。");
  const scopes = await registeredScopes(ipc, workspace, granted);
  if (typeof scopes === "string") return toolError(scopes);
  signal?.throwIfAborted();
  if (current && !current()) return toolError("MCP_RESTART_REQUIRED");
  if (summary) {
    const key = (args.kind === "decision" ? "decision_" : "episode_") + createHash("sha256")
      .update(JSON.stringify([workspace, canonical(topic)])).digest("hex").slice(0, 12);
    // A client with only the full alias may have created this topic.
    // Preserve its original review, rejection and replacement history.
    let scope = scopes[0]!;
    if (scopes.length > 1) {
      for (const candidate of scopes) {
        const existing = await service.listEntries(ctx, { scope: candidate });
        if (existing.some(entry => entry.key === key)) {
          scope = candidate;
          break;
        }
      }
      signal?.throwIfAborted();
      if (current && !current()) return toolError("MCP_RESTART_REQUIRED");
    }
    const saved = await service.upsertEntry(ctx, {
      user_id: ctx.viewer.user_id, scope, label: topic, category: "workflow", key, value: summary,
      origin: "inferred", source_session_id: projectSource(workspace) + ctx.request_id,
      excerpt: "外部 Agent 提交的项目摘要 · " + topic,
    });
    if (saved.status === "rejected") return textResult({ status: "rejected", pending_review: false });
    if (saved.value !== summary || !isProjectEntry(saved)) {
      return textResult({ status: "unchanged", pending_review: false, note: "已有待审或受保护的同主题记录，未覆盖。请在用户画像中核对。" });
    }
    return textResult({ status: saved.status, pending_review: saved.status === "draft",
      note: saved.status === "draft" ? "已提交到用户画像 → 待审建议。主人采纳后才能接续。" : "相同摘要已生效。" });
  }
  const { entries } = await service.exportProfile(ctx, {
    scope_filter: scopes, include_drafts: false, omit_markdown: true,
  });
  const rows = records(entries, ctx, workspace, scopes);
  if (topic) return textResult({ note: NOTE, records: rows.filter(r => canonical(r.topic) === canonical(topic)) });
  return textResult({ note: "用 topic 查询对应摘要。", topics: rows.slice(0, 12).map(({ topic, kind, updated_at }) =>
    ({ topic, kind, updated_at })), truncated: rows.length > 12 });
}
