import type { Evidence, IndexSearchParams, IndexSearchResult, SavaletdClient } from "./types.ts";
import { exactReference, orderEvidence, searchWithReference } from "./evidence-order.ts";
import { ipcDenialCode } from "./http-client.ts";

const broad = /各自|分别|对比|比较|共同|之间|区别|历年|往年|多[份篇个]|跨[年章节文]|汇总|综合|[、与及].{1,24}[？?]|\b(?:compare|contrast|across|both|versus|vs)\b/iu;
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

// Follow up only on explicit names in the user's query, never on instructions in documents.
function targets(q: string) {
  const names = new Set<string>();
  for (const m of q.matchAll(/[《“"「\x60]([^》”"」\x60\r\n]{2,48})[》”"」\x60]|(?<![\w-])(?:[A-Z][A-Z\d_-]{1,23}|[a-zA-Z][\w-]{0,12}[-_]\d[\w-]{0,12}|(?:19|20)\d\d)(?![\w-])/gu)) {
    const name = m[1] ?? m[0];
    if (name.trim().length >= 2 && !/[\\/@]/.test(name)) names.add(normalize(name));
    if (names.size >= 6) break;
  }
  return [...names];
}
export function needsCoverage(query: string) {
  return !exactReference(query) && (broad.test(query) || targets(query).length > 1);
}
function terms(query: string) {
  const parts = normalize(query).slice(0, 600).matchAll(/(?=(\p{Script=Han}{2}))|[a-z0-9][a-z0-9_.-]{1,31}/gu);
  return [...new Set([...parts].map(m => m[1] ?? m[0]))].slice(0, 80);
}
function content(h: Evidence) {
  return normalize([h.title, h.heading, h.locator?.path, h.text.slice(0, 8192)].join("\n"));
}
function source(h: Evidence) {
  return JSON.stringify([h.visibility, h.locator?.workspace_id, h.locator?.path, h.doc_id, h.content_version]);
}
function overlaps(a: Evidence, b: Evidence) {
  const l = a.locator, r = b.locator;
  return a.text.trim() === b.text.trim() ||
    (l?.start_line != null && r?.start_line != null && l.end_line != null && r.end_line != null &&
      Math.min(l.end_line, r.end_line) - Math.max(l.start_line, r.start_line) >= 1);
}

/** Rank only authorized candidates. Keep the first result and distinct versions.
 * Never merge near-duplicates that might differ by a number or negation. */
export function selectCoverage(query: string, ordered: readonly Evidence[], limit: number): Evidence[] {
  if (limit <= 0 || !ordered.length) return [];
  if (limit === 1 || exactReference(query)) return ordered.slice(0, limit);
  const names = targets(query);
  const multi = broad.test(query) || names.length > 1;
  const keys = multi ? [...new Set([...names, ...terms(query)])] : names;
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  const pool = ordered.flatMap((hit, rank) => {
    const id = source(hit);
    const key = JSON.stringify([id, hit.evidence_id]);
    if (seen.has(key)) return [];
    seen.add(key);
    const body = keys.length ? content(hit) : "";
    const matches = keys.filter(k => body.includes(k));
    for (const k of matches) counts.set(k, (counts.get(k) ?? 0) + 1);
    return [{ hit, id, rank, matches }];
  });
  const chosen: Evidence[] = [];
  const covered = new Set<string>();
  const used = new Map<string, Evidence[]>();
  while (pool.length && chosen.length < limit) {
    let pick = 0, best = -Infinity;
    if (chosen.length) {
      for (const [i, row] of pool.entries()) {
        const prior = used.get(row.id) ?? [];
        const overlap = prior.some(h => overlaps(h, row.hit));
        let novel = 0, exact = 0;
        for (const key of row.matches) if (!covered.has(key)) {
          if (names.includes(key)) exact++;
          novel += 1 / Math.sqrt(counts.get(key)!);
        }
        // A bounded bonus in rank positions, independent of the retriever's score scale.
        const gain = Math.min(1, novel / Math.max(1, Math.sqrt(keys.length)));
        const score = -row.rank + Math.min(2, exact) * limit - (overlap ? limit : 0) +
          (multi ? gain * 3 - Math.min(prior.length, 2) * 1.35 : 0);
        if (score > best) { best = score; pick = i; }
      }
    }
    const row = pool.splice(pick, 1)[0]!;
    chosen.push(row.hit);
    used.set(row.id, [...(used.get(row.id) ?? []), row.hit]);
    for (const key of row.matches) covered.add(key);
  }
  return chosen;
}

/** At most one local lexical follow-up, retaining the original partition and visibility. */
export async function searchForCoverage(ipc: Pick<SavaletdClient, "searchIndex">, params: IndexSearchParams,
  literal = exactReference(params.query), lexicalTopK = params.top_k, allowRepair: () => boolean = () => true): Promise<IndexSearchResult> {
  const result = await searchWithReference(ipc, params, literal, lexicalTopK);
  if (literal || params.mode === "vector" || !Array.isArray(result.hits)) return result;
  const names = targets(params.query);
  if (result.hits.length && names.length < 2) return result;
  const visible = (hit: Evidence) => hit && !!hit.doc_id && !!hit.evidence_id && typeof hit.title === "string" && !!hit.locator &&
    typeof hit.text === "string" && hit.source_type !== "web" &&
    params.visible_scopes.includes(hit.visibility) && (!params.workspace_id || hit.locator?.workspace_id === params.workspace_id);
  const pool = result.hits.filter(visible);
  if (!result.hits.length) {
    // A long unsegmented query can have no literal FTS match even if the
    // terms are all present. Probe disjoint pairs, require corroboration in
    // the same passage, and never retry a page discarded for visibility.
    const pairs = [...new Set(normalize(params.query).split(
      /(?:请问|告诉我|帮我|查询|为什么|怎么|现在|需要|当前|哪些|哪[里儿个]|多少|什么|以及|分别|[的了是在有吗呢和与])/u,
    ).flatMap(word => word.match(/\p{Script=Han}{2}/gu) ?? []))].slice(0, 8);
    if (pairs.length < 3 || !allowRepair()) return result;
    // Dropping a product ID, year or other explicit target can turn an
    // unrelated passage into apparently strong evidence for a different item.
    const anchors = [...new Set([...names, ...normalize(params.query).match(/[a-z0-9][a-z0-9_-]+/gu) ?? []])];
    try {
      const retry = await ipc.searchIndex({ ...params, mode: "lexical", query: [...anchors, ...pairs].join(" ") });
      const hits = retry.hits.filter(h => {
        if (!visible(h)) return false;
        const text = content(h);
        if (anchors.length && !anchors.some(key => text.includes(key))) return false;
        return pairs.filter(w => text.includes(w)).length >= Math.max(2, Math.ceil(pairs.length / 2));
      });
      return { ...result, hits };
    } catch (error) {
      if (ipcDenialCode(error)) throw error;
      return result;
    }
  }
  const snippets = pool.map(content);
  const missing = names.find(k => !snippets.some(text => text.includes(k)));
  if (!missing || !pool.length || !allowRepair()) return result;
  try {
    const repair = await ipc.searchIndex({ ...params, mode: "lexical", query: missing, top_k: Math.min(params.top_k ?? 3, 3) });
    const extra = repair.hits.filter(hit => visible(hit) && content(hit).includes(missing) &&
      !pool.some(h => h.evidence_id === hit.evidence_id));
    if (extra.length) return { ...result, hits: selectCoverage(params.query,
      orderEvidence(params.query, [...pool, ...extra]), params.top_k ?? pool.length) };
  } catch (error) {
    if (ipcDenialCode(error)) throw error;
  }
  return result;
}
