import { focusExcerpt, topicTokens } from "@savalet/policy-core";
import type { EvidenceLocator } from "@savalet/contracts";

/**
 * A deep directory can consume a whole brief before a single passage fits.
 * Reserve space for quotations first. Spend the remaining space on complete
 * document IDs, then filenames, then full paths, in retrieval order.
 * Ordinals correspond to the unabridged structured evidence array.
 */
export function fitBriefCitations(
  sections: readonly { docId: string; locator: EvidenceLocator; citation: string }[],
  preamble: string, essential: string, limit: number, desiredText: number,
) {
  const refs = sections.map(({ docId, locator, citation }) => {
    const name = locator.path?.split(/[\\/]/u).at(-1);
    const start = locator.start_line;
    const line = start !== undefined ? `L${start}-L${locator.end_line ?? start}` : "";
    const id = `doc_id=${docId}`;
    return {
      id: `\n${id}${line ? " " + line : ""}\n`,
      name: name ? `\n${id} · ${name}${line ? ":" + line : ""}\n` : undefined,
      full: locator.path || !line ? `\n${citation}\n` : undefined,
    };
  });
  // At least half of a tight budget goes to actual evidence, unless all
  // short quotations fit with less. Allow a newline after each passage.
  const target = Math.min(desiredText, Math.floor((limit - essential.length) / 2));
  const minimum = refs.reduce((sum, ref) => sum + ref.id.length + 1, target);
  const prefix = preamble.length + minimum <= limit ? preamble : essential;
  const headings = refs.map((_, i) => `\n[${i + 1}] `);
  let space = limit - prefix.length - headings.reduce((sum, s) => sum + s.length + 1, 0);
  for (const field of ["id", "name", "full"] as const) {
    for (const [index, ref] of refs.entries()) {
      const next = ref[field];
      if (!next) continue;
      const cost = next.length - headings[index]!.length;
      if (space - cost >= target) {
        headings[index] = next;
        space -= cost;
      }
    }
  }
  return { prefix, headings, space };
}

function distribute(available: number, lengths: number[], weights: number[]) {
  const demands = lengths.map((length, i) => ({ index: i, length, weight: weights[i]! }))
    .sort((a, b) => a.length / a.weight - b.length / b.weight);
  const budgets = lengths.map(() => 0);
  let weight = demands.reduce((sum, s) => sum + s.weight, 0);
  for (const demand of demands) {
    const share = Math.min(available, demand.length, Math.floor(available * demand.weight / weight));
    budgets[demand.index] = share;
    available -= share;
    weight -= demand.weight;
  }
  return budgets;
}

function queryTerms(query: string) {
  const q = query.normalize("NFKC").toLowerCase();
  const literals = new Set(q.match(/[a-z0-9]+(?:[_.-][a-z0-9]+)+|\d{2,}|[\p{Script=Han}]{3,}/gu) ?? []);
  const keys = [...new Set([...literals, ...topicTokens(q)])].slice(0, 32);
  return { literals, keys };
}

function support({ literals, keys }: ReturnType<typeof queryTerms>, passages: readonly (string | undefined)[]) {
  const scores = passages.map(() => 1);
  const lower = passages.map(text => text?.toLowerCase() ?? "");
  for (const term of keys) {
    const matched = lower.map(body => {
      if (!/^[a-z0-9]/.test(term)) return body.includes(term);
      for (let i = body.indexOf(term); i >= 0; i = body.indexOf(term, i + term.length)) {
        const end = i + term.length;
        if (!/[\w-]/.test((body[i - 1] ?? "") + (body[end] ?? "")) &&
            !(body[end] === "." && /\d/.test(body[end + 1] ?? ""))) return true;
      }
      return false;
    });
    const count = matched.filter(Boolean).length;
    const weight = (literals.has(term) ? 2 : 1) * (1 + Math.log((passages.length + 1) / (count + 1)));
    matched.forEach((hit, i) => { if (hit) scores[i] = scores[i]! + weight; });
  }
  return scores;
}

/** Start from the original focus. Asking focusExcerpt for a different width
 * can select an unrelated match. Rebalance very skewed margins only when
 * all the matched terms still fit in one contiguous quotation. */
function expand(text: string, query: string, keys: string[], base: number, limit: number) {
  const { start } = focusExcerpt(text, query, base);
  const left = start === 0 ? 0 : start + base > text.length ? text.length - limit + 1
    : Math.max(0, Math.min(text.length - limit + 1, start - Math.floor((limit - base) / 3)));
  const endAt = (offset: number) => {
    const end = offset + limit - Number(offset > 0);
    return end < text.length ? end - 1 : text.length;
  };
  let from = left;
  const snippet = text.slice(left, endAt(left)).replaceAll("İ", "i").toLowerCase();
  let first = snippet.length, last = 0;
  for (const key of keys) {
    const pos = snippet.indexOf(key);
    if (pos < 0) continue;
    first = Math.min(first, pos);
    last = Math.max(last, snippet.lastIndexOf(key) + key.length);
  }
  const trailing = snippet.length - last;
  if (last && Math.min(first, trailing) * 3 < Math.max(first, trailing)) {
    from = Math.max(0, Math.min(text.length - limit + 1, from + Math.floor((first - trailing) / 2)));
  }
  let to = endAt(from);
  if (/[\uDC00-\uDFFF]/.test(text.charAt(from))) from++;
  if (/[\uD800-\uDBFF]/.test(text.charAt(to - 1))) to--;
  return (from ? "…" : "") + text.slice(from, to) + (to < text.length ? "…" : "");
}

/** Score already-redacted passages only. First preserve the normal allocations,
 * then use the characters saved in compact headings to complete short excerpts
 * and add context to passages that cover the most distinctive query terms. */
export function layoutBriefExcerpts(
  passages: readonly (string | undefined)[], available: number, cap: number,
  shortLookup: boolean, query: string, space: number,
) {
  const lengths = passages.map(text => Math.min(text?.length ?? cap, cap));
  const weights = passages.map((_, i) => shortLookup && i === 0 ? 2 : 1);
  const previous = distribute(available, lengths, weights);
  if (space <= available) return previous.map(budget => ({ budget, excerpt: undefined }));
  const terms = queryTerms(query);
  const scores = support(terms, passages);
  // Leave room for a readable quotation even for passages without literal
  // overlap (semantic results, transliterations and OCR substitutions).
  const floor = Math.min(96, Math.floor(space / passages.length));
  const base = previous.map((n, i) => Math.max(n, Math.min(floor, lengths[i]!)));
  const missing = lengths.map((n, i) => n - base[i]!);
  let surplus = space - base.reduce((sum, n) => sum + n, 0);
  if (surplus < 0) {
    return distribute(space, lengths, lengths.map(() => 1)).map(budget => ({ budget, excerpt: undefined }));
  }
  // Complete a passage instead of scattering a few characters over the page.
  // A passage beyond the per-source cap cannot be completed on this page.
  const finishable = passages.flatMap((text, i) => text && text.length <= cap && missing[i] && scores[i]! > 1
    ? [{ index: i, cost: missing[i]!, priority: scores[i]! * weights[i]! }] : []);
  finishable.sort((a, b) => a.cost / a.priority - b.cost / b.priority);
  for (const { index, cost } of finishable) {
    if (cost > surplus) continue;
    base[index] = lengths[index]!;
    missing[index] = 0;
    surplus -= cost;
  }
  // Share half the remainder across relevant sources. Spend the rest on
  // giving the strongest source room for a complete answer.
  const weighted = scores.map((s, i) => s * weights[i]!);
  const shared = distribute(Math.floor(surplus / 2), missing, weighted);
  const order = weighted.map((priority, i) => ({ i, priority })).sort((a, b) => b.priority - a.priority);
  for (const [i, add] of shared.entries()) {
    base[i] = base[i]! + add;
    missing[i] = missing[i]! - add;
    surplus -= add;
  }
  for (const { i } of order) {
    const extra = Math.min(surplus, missing[i]!);
    base[i] = base[i]! + extra;
    surplus -= extra;
  }
  return passages.map((text, i) => {
    const budget = base[i]!;
    const excerpt = text && text.length > budget && previous[i]! > 2 && budget > previous[i]!
      ? expand(text, query, terms.keys, previous[i]!, budget) : undefined;
    return { budget, excerpt };
  });
}
