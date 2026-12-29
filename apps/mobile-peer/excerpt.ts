import { randomInt } from "node:crypto";
import { resolve } from "node:path";
import { createLocalKnowledgeClient } from "@savalet/contracts";
import { loadAppConfig, ownerVisibleScopes } from "@savalet/app-server/config";

// Only loaded for an explicitly selected workspace in the local PC console.
// No HTTP route accepts a query, path, workspace ID or approval.
export async function localExcerpt(workspace: string, query: string) {
  const env = process.env;
  if (env.SAVALET_MCP_ALLOWED_SCOPES !== undefined || (env.SAVALET_MCP_USER_ID ?? "owner") !== "owner")
    throw new Error("Restricted caller");
  const cwd = resolve(env.SAVALET_HOME?.trim() || process.cwd());
  const { config } = loadAppConfig({ cwd, env });
  const current = config.workspaces.find(w => w.id === workspace);
  if (config.deployment.mode !== "local" || !current || !current.visibility.startsWith("ws:"))
    throw new Error("Unavailable workspace");
  const allowed = ownerVisibleScopes(config);
  const scopes = [...new Set([current.visibility, "ws:" + current.id, "ws:" + current.id.replace(/^ws_/, "")])]
    .filter(s => allowed.includes(s));
  const ipc = createLocalKnowledgeClient({
    env, deployment: config.deployment.mode, ipc_endpoint: config.ipc.endpoint,
    sqlite_path: resolve(cwd, config.storage.sqlite_path), embedding: null,
  });
  const active = async () => {
    const state = await ipc.workspaceActivity?.({ workspace_id: workspace });
    if (!state?.workspaces.some(w => w.workspace_id === workspace && w.frozen === false))
      throw new Error("Cannot verify activity");
  };
  await active();
  const { hits } = await ipc.searchIndex({
    workspace_id: workspace, visible_scopes: scopes, mode: "lexical", top_k: 1, query, adjacent_chunks: 0,
  });
  const hit = hits[0];
  if (!hit) return;
  if (!scopes.includes(hit.visibility) || hit.locator.workspace_id !== workspace ||
      !["article", "code", "note"].includes(hit.source_type) || !hit.doc_id || !hit.content_version ||
      !hit.text.trim() || hit.text.length > 8192 || !hit.text.isWellFormed() ||
      /[\p{Cf}\p{Zl}\p{Zp}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(hit.text))
    throw new Error("Unsafe excerpt");
  await active();
  return { source: JSON.stringify([workspace, hit.visibility, hit.doc_id, hit.content_version, hit.evidence_id]), text: hit.text };
}

export function excerptApproval(workspace: string, add: (text: string) => string, read = localExcerpt, now = Date.now) {
  type Proposal = { source: string; text: string; query: string; id: string; expires: number };
  let pending: Proposal | undefined;
  let sequence = 0;
  return async (command: "find" | "share" | "discard", input: string) => {
    const turn = ++sequence;
    const previous = pending;
    pending = undefined;
    if (command === "discard") return "已取消 Discarded";
    const value = input.trim();
    const changed = "本次未分享，请重新预览。Not shared. Preview again.";
    try {
      if (command === "find") {
        if (!value || value.length > 500) return "find <1–500 characters>";
        const excerpt = await read(workspace, value);
        if (turn !== sequence) return changed;
        if (!excerpt) return "没有匹配内容 No match";
        const id = String(randomInt(100000, 1000000));
        pending = { ...excerpt, query: value, id, expires: now() + 60_000 };
        return "仅本机预览 Local preview\n" + JSON.stringify(excerpt.text) +
          "\n共享原文给本次服务所有当前及之后配对的设备，无法远程擦除。确认内容适合分发后，60 秒内输入 share " +
          id + " 或 discard。All current and future devices in this session can keep a copy.";
      }
      if (!previous || previous.expires <= now() || previous.id !== value) return changed;
      const fresh = await read(workspace, previous.query);
      if (sequence !== turn || previous.expires <= now() || fresh?.source !== previous.source ||
          fresh.text !== previous.text) return changed;
      return "已分享 Shared " + add(fresh.text);
    } catch {
      return "未分享。请核对本机目录权限、冻结状态及摘录长度。Not shared. Check workspace, freeze status and excerpt length.";
    }
  };
}
