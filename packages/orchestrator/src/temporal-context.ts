import type { Evidence, RequestContext } from "@savalet/contracts";
import { effectiveVisibleScopes, redactText } from "@savalet/policy-core";
import { topicTokens } from "./calibration.ts";
import { evidenceTimestamp, withTimeout } from "./shared.ts";
import type { OrchestratorDeps } from "./types.ts";

export interface TemporalEvidence extends Evidence {
  source_updated_at?: string;
  indexed_at?: string;
}

const CATALOG_TIMEOUT_MS = 350;
const SKELETON_MAX_CHARS = 600;

export async function enrichEvidenceTimestamps(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  evidences: readonly Evidence[],
): Promise<TemporalEvidence[]> {
  const scopes = effectiveVisibleScopes(ctx);
  const lookups = new Map<string, ReturnType<OrchestratorDeps["ipc"]["listCatalog"]>>();
  return Promise.all(evidences.map(async (evidence) => {
    if (evidence.source_type === "web" || !scopes.includes(evidence.visibility)) return evidence;
    const sourceVersion = evidenceTimestamp(evidence.content_version);
    const path = evidence.locator?.path;
    const workspaceId = evidence.locator?.workspace_id;
    if (!path) return sourceVersion ? { ...evidence, source_updated_at: sourceVersion } : evidence;

    const key = JSON.stringify([workspaceId, path]);
    try {
      let lookup = lookups.get(key);
      if (!lookup) {
        lookup = withTimeout(deps.ipc.listCatalog({
          visible_scopes: scopes,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          filters: { path_prefix: path },
          limit: 12,
          offset: 0,
        }), CATALOG_TIMEOUT_MS, "Evidence catalog lookup timed out");
        lookups.set(key, lookup);
      }
      const result = await lookup;
      const file = result.files.find((row) =>
        row.doc_id === evidence.doc_id && row.rel_path === path &&
        row.visibility === evidence.visibility && row.index_state !== "deleted" &&
        (!workspaceId || row.workspace_id === workspaceId) &&
        // A newer catalog row must not timestamp a snippet from an older revision.
        (!evidence.content_version || row.content_hash === evidence.content_version));
      const sourceTime = evidenceTimestamp(file?.source_updated_at) ?? sourceVersion;
      const indexTime = evidenceTimestamp(file?.indexed_at);
      return {
        ...evidence,
        ...(sourceTime ? { source_updated_at: sourceTime } : {}),
        ...(indexTime ? { indexed_at: indexTime } : {}),
      };
    } catch {
      return sourceVersion ? { ...evidence, source_updated_at: sourceVersion } : evidence;
    }
  }));
}

function revisionTopic(evidence: TemporalEvidence): string {
  return (evidence.title ?? "").normalize("NFKC").toLowerCase()
    .replace(/\b(?:v(?:er(?:sion)?)?\s*)?\d+(?:[.-]\d+)*(?:\b|$)/g, " ")
    .replace(/\b(?:draft|final|revised|revision)\b|第[一二三四五六七八九十\d]+版|修订版/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function buildTemporalVersionCue(
  evidences: readonly TemporalEvidence[],
  hasCorrection: boolean,
): string {
  const topics = evidences.map((evidence) => {
    const title = revisionTopic(evidence);
    return { title, terms: topicTokens([title, evidence.heading].join(" ")) };
  });
  const hasVersionDifference = evidences.some((left, i) => evidences.slice(i + 1).some((right, j) => {
    const leftTime = left.source_updated_at ?? evidenceTimestamp(left.content_version) ?? left.indexed_at;
    const rightTime = right.source_updated_at ?? evidenceTimestamp(right.content_version) ?? right.indexed_at;
    if (left.doc_id && left.doc_id === right.doc_id) {
      return Boolean(
        (leftTime && rightTime && leftTime !== rightTime) ||
        (left.content_version && right.content_version && left.content_version !== right.content_version),
      );
    }
    if (!leftTime || !rightTime || leftTime === rightTime) return false;
    const a = topics[i]!;
    const b = topics[i + j + 1]!;
    if (a.title.length > 0 && a.title === b.title) return true;
    const overlap = [...a.terms].filter((term) => b.terms.has(term)).length;
    return overlap >= 2 && overlap / Math.max(a.terms.size, b.terms.size) >= 0.5;
  }));
  return hasCorrection || hasVersionDifference
    ? "版本提示：优先采用来源更新时间较新的修订与适用的勘误批注，明确说明版本差异；索引时间仅供参考。"
    : "";
}

export async function buildWorkspaceSkeletonSnippet(
  ctx: RequestContext,
  deps: OrchestratorDeps,
): Promise<string> {
  const scopes = effectiveVisibleScopes(ctx);
  if (scopes.length === 0) return "";
  try {
    const { files } = await withTimeout(
      deps.ipc.listCatalog({
        visible_scopes: scopes,
        ...(ctx.location?.workspace_id ? { workspace_id: ctx.location.workspace_id } : {}),
        limit: 64, offset: 0,
      }),
      CATALOG_TIMEOUT_MS,
      "Workspace catalog lookup timed out",
    );
    const directories = new Map<string, Set<string>>();
    for (const file of files) {
      if (!scopes.includes(file.visibility) || file.index_state === "deleted" ||
          (ctx.location?.workspace_id && ctx.location.workspace_id !== file.workspace_id)) continue;
      const parts = file.rel_path.split(/[\\/]/);
      const dir = parts.length > 1 ? parts.slice(0, Math.min(parts.length - 1, 2)).join("/") : "（根目录）";
      const paths = directories.get(file.workspace_id) ?? new Set<string>();
      paths.add(dir);
      directories.set(file.workspace_id, paths);
    }
    if (directories.size === 0) return "";
    const lines = [...directories.keys()].sort().map((workspace) =>
      "- " + workspace + ": " + [...directories.get(workspace)!].sort().join("、"));
    return redactText("可见知识库的工作区与目录（抽样导航）：\n" + lines.join("\n")).slice(0, SKELETON_MAX_CHARS);
  } catch {
    return "";
  }
}
