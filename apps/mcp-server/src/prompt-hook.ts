import { randomUUID } from "node:crypto";
import { promptGrant } from "@savalet/contracts/agent-consent";
import { isPromptHook, type PromptHook } from "@savalet/contracts/agent-clients";
import type { RequestContext } from "@savalet/contracts";
import { loadMcpEnvOptions } from "./config.ts";

const hasData = (value: unknown) => value != null && (!Array.isArray(value) || value.length > 0);

export function promptInput(id: PromptHook, input: unknown): string | undefined {
  if (!isPromptHook(id) || !input || typeof input !== "object" || Array.isArray(input)) return;
  const row = input as Record<string, unknown>;
  if (row.isSidechain || row.subagent_id || row.parent_session_id || row.synthetic || row.isMeta ||
      row.agent_type === "subagent" || row.is_subagent || row.is_synthetic ||
      row.role && row.role !== "user" || ["attachments", "files", "images", "tool_input", "tool_result"].some(k => hasData(row[k]))) return;
  let text: unknown;
  if (id === "windsurf") {
    if (row.agent_action_name !== "pre_user_prompt" || row.hook_event_name) return;
    const info = row.tool_info as Record<string, unknown> | undefined;
    if (hasData(info?.attachments) || hasData(info?.images)) return;
    text = info?.user_prompt;
  } else {
    if (row.hook_event_name !== (id === "cursor" ? "beforeSubmitPrompt" : "UserPromptSubmit")) return;
    text = row.prompt;
  }
  if (typeof text !== "string" || text.length > 600 || /^\s*[/!@<>]/.test(text) || /[\n\r]/.test(text)) return;
  return text.trim() || undefined;
}

// A hook is a one-way local input. Never print the prompt, reveal profile
// entries or advise the host to block or change a user's message.
export async function submitPrompt(id: PromptHook, stdin: AsyncIterable<Uint8Array>,
  env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const { profile_storage_path: path, user_id } = loadMcpEnvOptions(env);
  if (!path || !isPromptHook(id)) return false;
  const since = promptGrant(path, id);
  if (!since) return false;
  const buffers: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    size += chunk.length;
    if (size > 32768) return false;
    buffers.push(chunk);
  }
  let input: unknown;
  try { input = JSON.parse(Buffer.concat(buffers).toString()); }
  catch { return false; }
  const text = promptInput(id, input);
  if (!text) return false;
  const { externalTurnStatement, externalPreference, createUserProfileService } = await import("@savalet/profile-user");
  const candidate = externalPreference(externalTurnStatement(text));
  if (!candidate || (candidate.scope !== "global" && !/^domain:[a-z0-9_-]{2,40}$/.test(candidate.scope))) return false;
  const ctx: RequestContext = {
    request_id: "hook_" + randomUUID(), session_id: "mcp:local-history", message: "",
    viewer: { user_id, role: "owner", visible_scopes: ["user_profile", "global", candidate.scope] },
    received_at: new Date().toISOString(), location: { kind: "local" },
  };
  const { evaluatePolicy } = await import("@savalet/policy-core");
  const valid = () => promptGrant(path, id) === since && evaluatePolicy(ctx, "profile.user.write", { scope: candidate.scope }).allowed;
  if (!valid()) return false;
  const service = createUserProfileService({ storage_path: path });
  const drafts = await service.proposeFromLocalHistory?.(ctx, [{
    user_id, scope: candidate.scope, key: candidate.key, label: candidate.label, meta: candidate.meta,
    value: candidate.value, category: candidate.category, origin: "inferred", confidence: 0.6,
    source_session_id: "agent:" + id, excerpt: "本机消息事件 · 本人明确表达的偏好",
  }], valid);
  return !!drafts?.length;
}
