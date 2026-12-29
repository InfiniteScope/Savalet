import type { Evidence, IndexSearchParams, IndexSearchResult, SavaletdClient } from "./types.ts";
import { exactReference, orderEvidence, searchWithReference } from "./evidence-order.ts";
import { ipcDenialCode } from "./http-client.ts";
import { fillGoals, goalLeads, listGoals } from "./evidence-goals.ts";
import { acronymProbe, contextProbe, planSearch, querySupport, orderBySupport, corroborated, weakCoverage, containsTerm, scanAlternative, lexicalSupport } from "./query-plan.ts";

export const APPROXIMATE_MATCH_NOTE = "部分结果来自近似拼写。请核对原文中的实际写法，说明差异，不能据此认定对象相同。";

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
  return !exactReference(query) && (broad.test(query) || targets(query).length > 1 || listGoals(query).length > 1);
}

/** A wider local window lets Work compare more candidate passages
 * without increasing the number of passages exposed to the model. */
export function searchCandidateCount(query: string, limit: number, mode: IndexSearchParams["mode"]) {
  if (mode === "vector" || exactReference(query)) return limit;
  if (needsCoverage(query) || planSearch(query, []).terms.length >= 3) {
    return Math.max(limit, Math.min(30, Math.max(8, limit * 2)));
  }
  return limit;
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
  const leads = goalLeads(listGoals(query), ordered);
  const multi = broad.test(query) || names.length > 1;
  const keys = multi ? [...new Set([...names, ...terms(query)])] : names;
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  const passages = new Map<string, Evidence[]>();
  const pool = ordered.flatMap((hit, rank) => {
    const id = source(hit);
    const key = JSON.stringify([id, hit.evidence_id]);
    if (seen.has(key)) return [];
    seen.add(key);
    // Adjacent windows can expose one identical passage under multiple IDs.
    // Do not collapse copies from another source, version or line range.
    const prior = passages.get(id) ?? [];
    if (hit.locator.start_line != null && hit.locator.end_line != null &&
      prior.some(p => p.locator.start_line === hit.locator.start_line && p.locator.end_line === hit.locator.end_line &&
        p.text === hit.text && p.heading === hit.heading &&
        p.context_before === hit.context_before && p.context_after === hit.context_after)) return [];
    prior.push(hit);
    passages.set(id, prior);
    const body = keys.length ? content(hit) : "";
    const matches = keys.filter(k => containsTerm(body, k));
    for (const k of matches) counts.set(k, (counts.get(k) ?? 0) + 1);
    return [{ hit, id, rank, matches }];
  });
  const chosen: Evidence[] = [];
  const covered = new Set<string>();
  const used = new Map<string, Evidence[]>();
  while (pool.length && chosen.length < limit) {
    let pick = 0, best = -Infinity;
    const priority = pool.findIndex(row => leads.has(row.hit));
    if (priority >= 0) pick = priority;
    else if (chosen.length) {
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

/** One lexical repair for ordinary questions, at most one per explicit list item. */
export async function searchForCoverage(ipc: Pick<SavaletdClient, "searchIndex">, params: IndexSearchParams,
  literal = exactReference(params.query), lexicalTopK = params.top_k, allowRepair: () => boolean = () => true,
  onApproximate?: () => void): Promise<IndexSearchResult> {
  const result = await searchWithReference(ipc, params, literal, lexicalTopK);
  if (literal || params.source_path !== undefined || params.mode === "vector" || !Array.isArray(result.hits)) return result;
  const visible = (hit: Evidence) => hit && !!hit.doc_id && !!hit.evidence_id && typeof hit.title === "string" && !!hit.locator &&
    typeof hit.text === "string" && hit.source_type !== "web" &&
    params.visible_scopes.includes(hit.visibility) && (!params.workspace_id || hit.locator?.workspace_id === params.workspace_id);
  const pool = result.hits.filter(visible);
  // Do not treat a rejected page as a miss. The caller validates the original
  // response and remains responsible for its final visibility check.
  if (pool.length !== result.hits.length) return result;
  const goals = listGoals(params.query);
  if (goals.length && allowRepair()) {
    return { ...result, hits: await fillGoals(goals, ipc, params, pool, visible, allowRepair) };
  }
  const plan = planSearch(params.query, pool);
  const rows = pool.map(hit => querySupport(plan, hit));
  function ranked(search: typeof plan) {
    const supported = params.mode === "lexical" && !search.corrected ? lexicalSupport(search, rows) : undefined;
    return orderBySupport(search, rows).filter(hit => !supported || supported.has(hit));
  }
  const baseline = { ...result, hits: ranked(plan) };
  if (plan.corrected && rows.length) onApproximate?.();
  const names = targets(params.query);
  const snippets = names.length >= 2 ? pool.map(content) : [];
  const missing = snippets.length ? names.find(k => !snippets.some(text => containsTerm(text, k))) : undefined;
  // Group peers, not qualifiers. "Compare NX-7 in 2023 and 2024" still
  // requires NX-7 when the second year is absent from the initial page.
  const year = (term: string) => /^(19|20)\d\d$/.test(term);
  const parallel = broad.test(params.query) || /(?:[、与和]|\band\b)/iu.test(params.query);
  const required = missing ? [...new Set([missing, ...plan.pins.filter(p =>
    !parallel || year(p) !== year(missing) || !names.includes(p))])] : [];
  const scan = scanAlternative(params.query, plan, rows);
  const acronym = !scan && !missing && params.mode === "hybrid" && onApproximate
    ? acronymProbe(params.query,plan,rows) : undefined;
  const context = !scan && !acronym && !missing && params.mode === "hybrid" && onApproximate
    ? contextProbe(params.query, plan, rows) : undefined;
  const probe = scan?.probe ?? acronym?.probe ?? context?.probe ?? (missing ? required.join(" ") : plan.probe);
  if (probe.length > 500) return baseline;
  if (!probe || (!scan && !acronym && !context && !missing && !weakCoverage(plan, rows)) || !allowRepair()) return baseline;

  try {
    // Retrieve a wider *local* candidate window for multi-concept queries.
    // No extra embedding, and only the original requested limit may leave.
    const room = plan.terms.length >= 4 ? 36 : 8;
    const repair = await ipc.searchIndex({ ...params, mode: "lexical", query: probe,
      top_k: missing && !scan ? Math.min(params.top_k, 3) : Math.max(Math.min(params.top_k, 36), room) });
    const extra = repair.hits.filter(visible);
    let ranking = plan;
    let supported: ReadonlySet<Evidence> | undefined;
    if (context) {
      const corrected = planSearch(params.query, [...pool, ...extra]);
      // Only the absent word may change. Never promote results based on
      // the other words alone when that word still has no support.
      const replacement = corrected.terms.find(t => !plan.terms.includes(t));
      if (corrected.corrected && (!replacement || corrected.terms.includes(context.word))) return baseline;
      const term = replacement ?? context.word;
      supported = new Set(extra.filter(hit => {
        const row = querySupport(corrected, hit);
        return row.inBody.includes(term) && row.together >= 3 && corroborated(corrected, row);
      }));
      if (!supported.size) return baseline;
      if (corrected.corrected) ranking = { ...corrected, terms: [term, ...corrected.terms.filter(t => t !== term)] };
    } else if (acronym) {
      // Prefer a literal found on the second page. Do not substitute when
      // there is an exact result, or when alternatives disagree.
      if (!extra.some(hit => querySupport(plan,hit).pins)) {
        const alternative = acronym.resolve([...pool, ...extra]);
        if (!alternative) return baseline;
        ranking = alternative.plan;
        supported = alternative.supported;
      }
    } else if (scan && !extra.some(hit => querySupport(plan,hit).pins === plan.pins.length)) {
      // The requested spelling has priority, including in a retry.
      const credible = scan.variants.filter(option => [...pool, ...extra].some(hit => {
        const row = querySupport(option, hit);
        return row.inBody.includes(option.terms[0]!) && row.body >= 2 && corroborated(option, row);
      }));
      if (credible.length !== 1) return baseline;
      ranking = credible[0]!;
    }
    const alternative = ranking !== plan;
    if (alternative) {
      rows.splice(0, rows.length, ...pool.map(hit => querySupport(ranking, hit)));
    }
    const seen = new Set(pool.map(h => h.evidence_id));
    for (const hit of extra) {
      if (seen.has(hit.evidence_id) || (supported && !supported.has(hit))) continue;
      const row = querySupport(ranking, hit);
      if (alternative && (!row.inBody.includes(ranking.terms[0]!) || row.body < (acronym ? 3 : 2))) continue;
      if (!scan && missing ? !required.every(k => containsTerm(content(hit), k)) : !corroborated(ranking, row)) continue;
      seen.add(hit.evidence_id);
      rows.push(row);
    }
    if (rows.length === pool.length && !alternative) return baseline;
    const cap = params.max_chunks_per_doc ?? 0;
    const counts = new Map<string, number>();
    const merged = orderEvidence(params.query, ranked(ranking)).filter(hit => {
      if (!cap) return true;
      const key = source(hit);
      const n = counts.get(key) ?? 0;
      counts.set(key, n + 1);
      return n < cap;
    });
    const hits = selectCoverage(params.query, merged, params.top_k ?? merged.length);
    if (hits.length && alternative) onApproximate?.();
    return { ...result, hits };
  } catch (error) {
    if (ipcDenialCode(error) || (error instanceof Error && error.name === "AbortError")) throw error;
    return baseline;
  }
}
