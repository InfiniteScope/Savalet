import type { ProfileScenario, ScenarioChange, SqliteEmbeddingEndpoint, UserProfileEntry } from "@savalet/contracts";
import { randomUUID } from "node:crypto";
import { redactText } from "@savalet/policy-core";
import { getDomainShortLabel, isDomainScope } from "./domains.ts";
import { scoreProfileTargets } from "./semantic.ts";
import { declinesTaskProfile } from "./task-profile.ts";

export type { ProfileScenario, ScenarioChange } from "@savalet/contracts";

export type StoredScenario = Pick<ProfileScenario, "scope" | "label" | "keywords"> & { user_id: string };

function normalize(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

// These names can appear in prompt headings. Only plain, single-line labels are allowed.
const validText = (value: unknown): value is string => typeof value === "string" &&
  value === value.trim() && redactText(value) === value && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .+_&·#()/-]{0,31}$/u.test(value.normalize("NFKC")) &&
  !/^(?:global|all|全局通用|全部场景|工作区|sk[-_].{10,}|gh[pousr]_.{10,})$/iu.test(normalize(value));

export function isStoredScenario(item: unknown): item is StoredScenario {
  if (!item || typeof item !== "object") return false;
  const s = item as StoredScenario;
  return typeof s.user_id === "string" && !!s.user_id && typeof s.scope === "string" && isDomainScope(s.scope) &&
    validText(s.label) && Array.isArray(s.keywords) && s.keywords.length <= 12 &&
    s.keywords.every(k => validText(k) && [...normalize(k)].length >= 2);
}

export function scenarioList(user: string, stored: readonly StoredScenario[], entries: readonly UserProfileEntry[]): ProfileScenario[] {
  const result = new Map<string, ProfileScenario>();
  for (const { user_id, scope, label, keywords } of stored) {
    if (user_id === user) result.set(scope, { scope, label, keywords: [...keywords], custom: true });
  }
  for (const entry of entries) {
    if (entry.user_id !== user || !isDomainScope(entry.scope) || entry.status === "rejected" || result.has(entry.scope)) continue;
    result.set(entry.scope, { scope: entry.scope, label: getDomainShortLabel(entry.scope), keywords: [], custom: false });
  }
  return [...result.values()];
}

export function changeScenarios(user: string, stored: StoredScenario[], entries: UserProfileEntry[],
  change: Exclude<ScenarioChange, { action: "accept" | "dismiss" }>, acceptedScope?: string): StoredScenario[] | string {
  const list = scenarioList(user, stored, entries);
  if (!change || !["create", "update", "delete"].includes(change.action)) return "未知的操作";
  const scope = change.action === "create" ? acceptedScope ?? "domain:s_" + randomUUID().replaceAll("-", "") : change.scope;
  const existing = list.find(s => s.scope === scope);
  if (change.action === "create" && existing) return "场景已存在，请刷新后再试";
  if (change.action !== "create" && !existing) return "场景不存在，请刷新后再试";
  const rest = stored.filter(s => s.user_id !== user || s.scope !== scope);
  if (change.action === "delete") {
    if (entries.some(e => e.user_id === user && e.scope === scope && e.status !== "rejected")) {
      return "请先将这个场景里的偏好移到其他范围，或移除这些偏好";
    }
    return rest;
  }
  if (!existing?.custom && stored.filter(s => s.user_id === user).length >= 128) return "已达到 128 个自定义场景的上限";
  if (typeof change.label !== "string" || (change.keywords !== undefined && !Array.isArray(change.keywords))) return "名称或关键词格式有误";
  const label = change.label.trim();
  const keywords = (change.keywords ?? existing?.keywords ?? []).map(k => typeof k === "string" ? k.trim() : "");
  const item = { user_id: user, scope, label, keywords };
  if (!isStoredScenario(item)) return "名称限 1–32 字，关键词最多 12 个，每个 2–32 字。请使用文字、数字和常用符号";
  if (list.some(s => s.scope !== scope && normalize(s.label) === normalize(label))) return "这个场景名称已经存在";
  const seen = new Set([normalize(label)]);
  item.keywords = keywords.filter(k => !seen.has(normalize(k)) && seen.add(normalize(k)));
  return [...rest, item];
}

const negation = /(?:不要|不需要|无需|不谈|不聊|不涉及|不使用|不用|不参考|不考虑|不讨论|别用|别提|别参考|排除|忽略|无关|不是|跳过|\b(?:not|without|ignore|exclude|avoid|don't use|do not use)\b)/u;
const beforeExclusion = new RegExp(negation.source +
  String.raw`(?:再|用|聊|谈|提|使用|讨论|参考|考虑|提到|套用|与|关于|我的|\s+(?:about|using|the|my|any|in|for)|[\s“「"])*$`, "u");

function mention(text: string, term: string): -1 | 0 | 1 {
  if ([...term].length < 2) return 0;
  let hit = false;
  for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + 1)) {
    const before = text.slice(Math.max(0, i - 32), i);
    if (/[a-z0-9_]$/.test(before) && /^[a-z0-9_]/.test(term)) continue;
    if (/[a-z0-9_]$/.test(term) && /[a-z0-9_]/.test(text[i + term.length] ?? "")) continue;
    if (beforeExclusion.test(before)) return -1;
    if (/^\s*[”」"]?(?:无关|不相关|没关系)/u.test(text.slice(i + term.length))) return -1;
    hit = true;
  }
  return hit ? 1 : 0;
}

/** null means an explicit exclusion or an unresolved tie. Only undefined
 * permits semantic retrieval or a legacy classifier as a fallback. */
function literalScenario(text: string, scenarios: readonly ProfileScenario[]): ProfileScenario | null | undefined {
  let winner: ProfileScenario | undefined;
  let best = 0;
  let veto = false;
  for (const scenario of scenarios) {
    if (!scenario.custom) continue;
    let score = 0;
    for (const name of [scenario.label, ...scenario.keywords]) {
      const term = normalize(name);
      const hit = mention(text, term);
      if (hit < 0) {
        veto = true;
        score = 0;
        break;
      }
      if (hit) score = Math.max(score, [...term].length);
    }
    if (score > best) {
      winner = scenario;
      best = score;
    } else if (score === best) winner = undefined;
  }
  return best || veto ? winner ?? null : undefined;
}

/** Deterministic for draft collection and owner review. */
export function matchScenario(query: string, scenarios: readonly ProfileScenario[], fallback?: string | null): ProfileScenario | undefined {
  const literal = literalScenario(normalize(query), scenarios);
  if (literal !== undefined) return literal ?? undefined;
  return scenarios.find(s => !s.custom && !s.suggestion && s.scope === fallback);
}

/** Callers supply only active owner scopes. No profile entries, excerpts or
 * source documents are needed to recognize a paraphrase of a scenario. */
export async function resolveScenario(
  query: string, scenarios: readonly ProfileScenario[], fallback: string | null,
  endpoint?: SqliteEmbeddingEndpoint | null, fetchImpl = fetch, userId = "",
): Promise<ProfileScenario | undefined> {
  const text = normalize(query);
  if (!text || declinesTaskProfile(text) || /(?:别|不要|不必|不用|忽略|禁用)(?:再)?(?:使?用|套用|匹配|参考)?(?:任何|我的|个人|已有)?场景/.test(text)) return;
  const available = scenarios.filter(s => !s.suggestion && isDomainScope(s.scope));
  const direct = literalScenario(text, available);
  if (direct !== undefined) return direct ?? undefined;
  const legacy = available.find(s => !s.custom && s.scope === fallback);
  const candidates = available.filter(s => s.custom);
  if (!endpoint || !candidates.length || query.length > 1200 || text.length < 4 ||
      redactText(query) !== query || negation.test(text) ||
      /(?:翻译|原样|照抄|逐字|转换格式|(?:查找|找出|搜索|找一下).{0,30}(?:文[件档]|资料|合同|原文|记录)|\b(?:translate|verbatim|transcribe)\b)/u.test(text)) return legacy;

  try {
    const targets = candidates.map(s => [s.label, ...s.keywords].join("、"));
    // The query convention for Qwen document retrieval asks for passages that
    // answer a question. Here the targets are short titles of activities.
    const instruct = /(?:^|\/)qwen3-embedding(?:$|[:-])/i.test(endpoint.model.trim());
    const prompt = instruct
      ? "Instruct: 将这条请求归类到一个具体的活动或领域。只选择用户直接提问的活动，不要匹配同类的其他活动。\nQuery: " + query.trim()
      : query.trim();
    const matches = await scoreProfileTargets(targets, prompt, userId, endpoint, fetchImpl);
    const [first, second] = matches.map((match, i) => ({ ...match, scene: candidates[i]! }))
      .sort((a, b) => b.similarity - a.similarity);
    if (!first) return legacy;
    // Instruction-guided classification also raises scores for adjacent
    // activities. Demand a distinct lead over both neutral and competing cues.
    const strong = instruct
      ? first.similarity >= 0.6 && first.margin >= 0.15
      : first.similarity >= 0.58 && first.margin >= 0.1;
    if (!strong && (instruct || first.similarity < 0.5 || first.margin < 0.2)) return legacy;
    if (second && first.similarity - second.similarity < (strong ? 0.08 : 0.1)) return;
    return first.scene;
  } catch {
    return legacy;
  }
}
