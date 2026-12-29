import type { Evidence, IndexSearchParams, SavaletdClient } from "./types.ts";
import { exactReference, orderEvidence } from "./evidence-order.ts";
import { ipcDenialCode } from "./http-client.ts";
import { planSearch, querySupport, orderBySupport, lexicalSupport } from "./query-plan.ts";

type Plan = ReturnType<typeof planSearch>;
type Goal = { text: string; plan: Plan };
const marker = /^(?:[-*•]\s+|\d{1,2}[.)、](?!\d)\s*|[①-⑳]\s*|[（(]\d{1,2}[)）]\s*)/u;
const sharedConstraint = /[\\/@\x60]|仅限|只能|只看|不得|排除|忽略|不要|除了|上述|前者|后者|同上|该文|其中|以上|与此|前一|后一|同一|这[份篇本项个]|这些(?!问题)|该[项份章篇]|其余|它|前面|前述|\b(?:only|except|exclude|not|ignore|previous|latter|former|above|same|it|its|they|their|them|those|that one|based on|according to)\b/iu;
const question = /[?？]$|什么|哪[些里个种]|何时|怎样|怎么|如何|多少|能否|是否|为何|[吗呢]$|\b(?:what|why|how|which|when|where|who)\b/iu;
const depends = /[:：]|^(?:那么|如果|对于|根据|依据|在.+中|再|还有|以及|和|那|而|(?:if|and|or|for|in|then|using|within)\b)/iu;

// Interpret a complete, short list from the request. A prose heading with
// a shared subject, source, or restriction is not safe to drop.
export function listGoals(query: string): Goal[] {
  if (query.length > 1200 || !/[\n;；?？]/u.test(query) || sharedConstraint.test(query)) return [];
  const lines = query.trim().split(/[\n;；]|(?<=[?？])\s*(?![?？])/u).map(s => s.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const start = lines[0]!.search(/[:：]\s*(?=\d+[.)、]|[①-⑳]|[（(]\d+[)）])/u);
  if (start >= 0) {
    const head = lines.shift()!;
    lines.unshift(head.slice(0,start), head.slice(start+1).trim());
  }
  if (!marker.test(lines[0] ?? "") && (marker.test(lines[1] ?? "") || /[:：]$/u.test(lines[0]!))) {
    const preface = lines.shift() ?? "";
    const rest = preface.replace(/(?:请|帮我|从|根据|知识库|资料|查找|检索|回答|以下|下列|这些|问题|各项|逐项|分别|给出|列出|注明|核对|查证|说明|指出|标注|找不到|没有|时|出处|原文|依据|来源|并|附上|[一二三四五六两2-6]个)|\b(?:please|answer|check|verify|these|the|following|questions|separately|and|cite|your|sources|each|give|references)\b|[\s,，。:：.!！、]/giu, "");
    if (rest) return [];
  }
  if (lines.length < 2 || lines.length > 6) return [];
  const marked = lines.every(l => marker.test(l));
  // For plain prose, require independent questions. Do not turn a narrative,
  // a source restriction or a quoted question into a second search.
  if (!marked && lines.some(l => marker.test(l) || !question.test(l) || depends.test(l))) return [];
  const goals: Goal[] = [];
  for (const line of lines) {
    const text = line.replace(marker, "").trim();
    if (!text || text.length > 500 || exactReference(text.replace(/[?？]$/u, ""))) return [];
    // Never split a quoted question at internal punctuation.
    if (/[《“"「『》”」』]/u.test(text.replace(/[《“"「『][^》”"」』]*[》”"」』]/gu, ""))) return [];
    const plan = planSearch(text, []);
    if (plan.terms.length < (marked ? 1 : 2)) return [];
    if (!goals.some(g => g.text === text)) goals.push({ text, plan });
  }
  return goals.length > 1 ? goals : [];
}

function supported(goal: Goal, hits: readonly Evidence[], lexical = false, keep?: Set<Evidence>) {
  const { plan, text } = goal;
  const rows = hits.map(hit => querySupport(plan, hit));
  const credible = lexical ? lexicalSupport(plan, rows) : undefined;
  if (keep) for (const row of rows) {
    if (credible ? credible.has(row.hit) : row.body > 0) keep.add(row.hit);
  }
  const matches = rows.filter(row => (!credible || credible.has(row.hit)) &&
    row.pins === plan.pins.length && row.body > 0 &&
    row.matched >= Math.min(plan.terms.length, Math.max(2, Math.ceil(plan.terms.length / 3))));
  const ordered = orderBySupport(plan, matches);
  // Shared chapter titles can inflate matched even when the body only
  // contains one generic word. Such a hit should not take the sole lead
  // slot from a passage that supports two or more nearby terms.
  const direct = new Set(matches.filter(r => r.direct >= 2 || (plan.terms.length === 1 && !r.cue)).map(r => r.hit));
  const i = ordered.findIndex(h => direct.has(h));
  if (i > 0) ordered.unshift(...ordered.splice(i, 1));
  return { ordered: orderEvidence(text, ordered), direct };
}

// One leading passage per supported question before filling remaining
// slots. Re-evaluate after caller-side authorization and deduplication.
export function goalLeads(goals: Goal[], hits: readonly Evidence[], keep?: Set<Evidence>) {
  const strong = new Set<Evidence>();
  const indirect = new Set<Evidence>();
  for (const goal of goals) {
    const { ordered, direct } = supported(goal, hits, !!keep, keep);
    // A passage can already cover the next item. Do not use another
    // question's slot merely to repeat that evidence.
    const lead = ordered[0];
    if (lead) (direct.has(lead) ? strong : indirect).add(lead);
  }
  // Respect a strong first result from the original query even when
  // it answers a later question. Indirect leads fill subsequent slots.
  const first = hits[0];
  const front = first && strong.has(first) ? [first] : [];
  return new Set([...front, ...strong, ...indirect]);
}

export async function fillGoals(goals: Goal[], ipc: Pick<SavaletdClient, "searchIndex">,
  params: IndexSearchParams, original: Evidence[], visible: (hit: Evidence) => boolean,
  allow: () => boolean) {
  const union = new Map(original.map(hit => [hit.evidence_id, hit]));
  // Keep the original hybrid or lexical result. Only missing or weak goals
  // can spend another local lookup. Never multiply embedding requests.
  for (const goal of goals) {
    if (original.some(hit => {
      const row = querySupport(goal.plan, hit);
      return !row.cue && row.body === goal.plan.terms.length &&
        (row.body === 1 || row.direct === row.body);
    })) continue;
    if (!allow()) break;
    try {
      const page = await ipc.searchIndex({ ...params, mode: "lexical",
        query: goal.plan.probe || goal.text, top_k: Math.max(4, Math.min(12, params.top_k)) });
      if (!Array.isArray(page.hits) || !page.hits.every(visible)) continue;
      const { ordered } = supported(goal, page.hits, true);
      // A weak match gets one chance to represent a missing topic. More
      // slots require nearby facts, not just a shared directory or title.
      for (const [i, hit] of ordered.slice(0, Math.ceil(params.top_k / goals.length)).entries()) {
        if (i > 0 && querySupport(goal.plan, hit).direct < Math.max(2, Math.ceil(goal.plan.terms.length / 2))) continue;
        if (!union.has(hit.evidence_id)) union.set(hit.evidence_id, hit);
      }
    } catch (error) {
      if (ipcDenialCode(error) || (error instanceof Error && error.name === "AbortError")) throw error;
      break;
    }
  }
  const pool = [...union.values()];
  // Judge the initial mixed-topic page and the individual follow-ups by
  // the same criteria. Matching one word from each of two different
  // questions does not answer either. Preserve the initial fallback if
  // no item has enough support. Hybrid search may contain paraphrases.
  const keep = params.mode === "lexical" ? new Set<Evidence>() : undefined;
  const leads = goalLeads(goals, pool, keep);
  // Once each supported item has its lead, keep the original fused
  // order. A weaker second answer to one item must not displace a
  // partial or complementary result from the original page.
  const counts = new Map<string, number>();
  const rest = pool.filter(hit => !leads.has(hit) && (!leads.size || !keep?.size || keep.has(hit)));
  return [...leads, ...rest].filter(hit => {
    if (!params.max_chunks_per_doc) return true;
    const key = JSON.stringify([hit.visibility, hit.locator.workspace_id, hit.doc_id, hit.content_version]);
    const n = counts.get(key) ?? 0;
    counts.set(key, n + 1);
    return n < params.max_chunks_per_doc;
  }).slice(0, params.top_k);
}
