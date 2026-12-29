import type { Evidence, IndexSearchParams, SavaletdClient } from "./types.ts";
import { exactReference, orderEvidence } from "./evidence-order.ts";
import { ipcDenialCode } from "./http-client.ts";
import { planSearch, querySupport, orderBySupport } from "./query-plan.ts";

type Plan = ReturnType<typeof planSearch>;
type Goal = { text: string; plan: Plan };
const marker = /^(?:[-*•]\s+|\d{1,2}[.)、](?!\d)\s*|[①-⑳]\s*|[（(]\d{1,2}[)）]\s*)/u;
const sharedConstraint = /[\\/@\x60]|仅限|只能|只看|不得|排除|忽略|不要|除了|上述|前者|后者|同上|该文|其中|以上|与此|\b(?:only|except|exclude|not|ignore|previous|latter|former|above|that same)\b/iu;

// Interpret a complete, short list from the request. A prose heading with
// a shared subject, source, or restriction is not safe to drop.
export function listGoals(query: string): Goal[] {
  if (query.length > 1200 || !/[\n;；]/u.test(query) || sharedConstraint.test(query)) return [];
  const lines = query.trim().split(/\r?\n|[;；]\s*(?=\d+[.)、]|[①-⑳]|[（(]\d+[)）])/u).map(s => s.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const start = lines[0]!.search(/[:：]\s*(?=\d+[.)、]|[①-⑳]|[（(]\d+[)）])/u);
  if (start >= 0) {
    const head = lines.shift()!;
    lines.unshift(head.slice(0,start), head.slice(start+1).trim());
  }
  if (!marker.test(lines[0] ?? "")) {
    const preface = lines.shift() ?? "";
    const rest = preface.replace(/(?:请|帮我|从|根据|知识库|资料|查找|检索|回答|以下|下列|这些|问题|各项|逐项|分别|给出|列出|注明|核对|查证|说明|指出|标注|找不到|没有|时|出处|原文|依据|来源|并|附上|[一二三四五六两2-6]个)|\b(?:please|answer|check|verify|these|the|following|questions|separately|and|cite|your|sources|each|give|references)\b|[\s,，。:：.!！、]/giu, "");
    if (rest) return [];
  }
  if (lines.length < 2 || lines.length > 6 || !lines.every(l => marker.test(l))) return [];
  const goals: Goal[] = [];
  for (const line of lines) {
    const text = line.replace(marker, "").trim();
    if (!text || text.length > 500 || exactReference(text) || /(?:^|\s)(?:it|they|their|them)\b|它|该项|前面|前述/iu.test(text)) return [];
    const plan = planSearch(text, []);
    if (!plan.terms.length) return [];
    if (!goals.some(g => g.text === text)) goals.push({ text, plan });
  }
  return goals.length > 1 ? goals : [];
}

function supported(goal: Goal, hits: readonly Evidence[]) {
  const { plan, text } = goal;
  const rows = hits.map(hit => querySupport(plan, hit)).filter(row =>
    row.pins === plan.pins.length && row.body > 0 &&
    row.matched >= Math.min(plan.terms.length, Math.max(2, Math.ceil(plan.terms.length / 3))));
  return orderEvidence(text, orderBySupport(plan, rows));
}

// One leading passage per supported question before filling remaining
// slots. Re-evaluate after caller-side authorization and deduplication.
export function goalLeads(goals: Goal[], hits: readonly Evidence[]) {
  const leads = new Set<Evidence>();
  for (const goal of goals) {
    const ranked = supported(goal, hits);
    // A passage can already cover the next item. Do not use another
    // question's slot merely to repeat that evidence.
    const lead = ranked[0];
    if (lead) leads.add(lead);
  }
  return leads;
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
      return row.body === goal.plan.terms.length;
    })) continue;
    if (!allow()) break;
    try {
      const page = await ipc.searchIndex({ ...params, mode: "lexical",
        query: goal.plan.probe || goal.text, top_k: Math.max(4, Math.min(12, params.top_k)) });
      if (!Array.isArray(page.hits) || !page.hits.every(visible)) continue;
      const ranked = supported(goal, page.hits);
      // A weak match gets one chance to represent a missing topic. More
      // slots require nearby facts, not just a shared directory or title.
      for (const [i, hit] of ranked.slice(0, Math.ceil(params.top_k / goals.length)).entries()) {
        if (i > 0 && querySupport(goal.plan, hit).together < Math.max(2, Math.ceil(goal.plan.terms.length / 2))) continue;
        if (!union.has(hit.evidence_id)) union.set(hit.evidence_id, hit);
      }
    } catch (error) {
      if (ipcDenialCode(error) || (error instanceof Error && error.name === "AbortError")) throw error;
      break;
    }
  }
  const pool = [...union.values()];
  const leads = goalLeads(goals, pool);
  const counts = new Map<string, number>();
  return [...leads, ...pool.filter(hit => !leads.has(hit))].filter(hit => {
    if (!params.max_chunks_per_doc) return true;
    const key = JSON.stringify([hit.visibility, hit.locator.workspace_id, hit.doc_id, hit.content_version]);
    const n = counts.get(key) ?? 0;
    counts.set(key, n + 1);
    return n < params.max_chunks_per_doc;
  }).slice(0, params.top_k);
}
