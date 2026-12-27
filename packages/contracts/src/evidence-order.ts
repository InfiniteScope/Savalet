import type { Evidence, IndexSearchParams, IndexSearchResult, SavaletdClient } from "./types.ts";
import { ipcDenialCode } from "./http-client.ts";
import { sourceMatches, sourcePath, sourceReference } from "./source-reference.ts";

/** A literal filename or reference, never a natural-language question containing an ID. */
export function exactReference(query: string): string | undefined {
  const source = sourceReference(query);
  if (source) return source.path.replace(/[A-Z]/g, c => c.toLowerCase());
  const value = query.trim().replace(/^[\x60"“《]|[\x60"”》]$/gu, "");
  if (value.length > 150 || /\s/u.test(value)) return;
  return /^(?:[\p{L}\p{N}_.-]+\.[a-z][a-z0-9]{0,8}|(?=[\w.-]*\d)[a-z][\w]*[-_][\w.-]+)$/iu.test(value)
    ? value.toLowerCase() : undefined;
}

export function containsReference(hit: Evidence, literal: string): boolean {
  if (literal.includes("/")) return sourceMatches(hit, literal);
  const path = hit.locator?.path?.split(/[/\\]/).pop();
  return [path, hit.title].some(v => v?.toLowerCase() === literal) ||
    hit.text.toLowerCase().split(/[^\p{L}\p{N}._-]+/u).includes(literal);
}

function version(hit: Evidence): number {
  // Only use explicit status metadata near the heading, not mtime or a model score.
  const header = (hit.title + "\n" + hit.text.slice(0, 160)).replace(/supersedes [\w.-]+/gi, "");
  if (/(?:现行版本|当前生效|现行有效|current version|status\s*[:：]\s*active)/i.test(header)) return 1;
  if (/(?:已废止|已作废|已被.{1,20}替代|\bsuperseded\b|\bobsolete\b)/i.test(header)) return -1;
  return 0;
}

/** Order already authorized candidates. Promote explicit replacements within a family
 * while preserving unrelated ranks and keeping the old evidence for comparison. */
export function orderEvidence(query: string, hits: readonly Evidence[]): Evidence[] {
  const result = [...hits];
  const literal = exactReference(query);
  if (literal) return result.sort((a,b) => Number(containsReference(b,literal)) - Number(containsReference(a,literal)));
  if (/历史|之前版本|旧版|原版|废止|对比|historical|original version|previous|compare/iu.test(query)) return result;
  const states = hits.map(version);
  if (!states.includes(1) || !states.includes(-1)) return result;
  const family = (hit: Evidence) => {
    const title = hit.text.match(/^#\s+([^\n]+)/)?.[1] ?? hit.title;
    return title.slice(0, 160).toLowerCase().replace(/\.[a-z]+$/, "")
      .replace(/v?\d+(?:\.\d+)*$/, "").replace(/[ ()（）_-]+$/g, "")
      .replace(/(?:旧案|旧版|修订版?|现行版?|原版)$/, "").trim();
  };
  for (let i=0; i<hits.length; i++) {
    if (states[i] !== -1) continue;
    const key = family(hits[i]!);
    if (key.length < 2) continue;
    const swap = hits.findIndex((hit,j) => j > i && states[j] === 1 &&
      hit.visibility === hits[i]!.visibility && hit.locator.workspace_id === hits[i]!.locator.workspace_id &&
      family(hit) === key);
    if (swap < 0) continue;
    [result[i], result[swap]] = [result[swap]!, result[i]!];
    states[swap] = 0;
  }
  return result;
}

/** A named document narrows retrieval. Other literal identifiers are only
 * ranking hints, so a miss can still fall back to the original hybrid query. */
export async function searchWithReference(
  ipc: Pick<SavaletdClient, "searchIndex">,
  params: IndexSearchParams,
  literal = exactReference(params.query),
  lexicalTopK = params.top_k,
): Promise<IndexSearchResult> {
  const source = params.source_path !== undefined ? { path: sourcePath(params.source_path), topic: params.query }
    : sourceReference(params.query) ?? (literal ? sourceReference(literal) : undefined);
  if (source) {
    const { path, topic } = source;
    if (!path || !params.visible_scopes.length) return { hits: [] };
    // A vector-only request is still vector-only. For a document lookup,
    // search the current authorized chunks, even if none names its file.
    const lookup: IndexSearchParams = { ...params };
    // At the index layer source_path selects a lexical lookup. An explicit
    // vector-only call must keep using the caller's vector query instead.
    if (params.mode === "vector") delete lookup.source_path;
    else Object.assign(lookup, { query: topic || path, source_path: path, mode: "lexical" });
    const page = await ipc.searchIndex(lookup);
    // Old daemons and custom adapters may ignore the optional path. In
    // particular, a cross-reference in a different file is not its body.
    return { ...page, hits: page.hits.filter(hit => sourceMatches(hit, path) &&
      params.visible_scopes.includes(hit.visibility) &&
      (!params.workspace_id || params.workspace_id === hit.locator.workspace_id)) };
  }
  if (literal && params.mode === "hybrid") {
    const exact = await ipc.searchIndex({ ...params, mode: "lexical", top_k: lexicalTopK }).catch(error => {
      if (ipcDenialCode(error)) throw error;
      return undefined;
    });
    if (Array.isArray(exact?.hits) && exact.hits.some(hit =>
        hit?.source_type !== "web" && params.visible_scopes.includes(hit?.visibility) &&
        (!params.workspace_id || params.workspace_id === hit?.locator?.workspace_id) &&
        typeof hit?.text === "string" && typeof hit.title === "string" && containsReference(hit, literal))) {
      return exact;
    }
  }
  return ipc.searchIndex(params);
}
