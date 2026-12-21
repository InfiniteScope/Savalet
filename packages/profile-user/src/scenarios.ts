import type { ProfileScenario, ScenarioChange, UserProfileEntry } from "@savalet/contracts";
import { randomUUID } from "node:crypto";
import { redactText } from "@savalet/policy-core";
import { getDomainShortLabel, isDomainScope } from "./domains.ts";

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

export function changeScenarios(user: string, stored: StoredScenario[], entries: UserProfileEntry[], change: ScenarioChange): StoredScenario[] | string {
  const list = scenarioList(user, stored, entries);
  if (!change || !["create", "update", "delete"].includes(change.action)) return "未知的操作";
  const scope = change.action === "create" ? "domain:s_" + randomUUID().replaceAll("-", "") : change.scope;
  const existing = list.find(s => s.scope === scope);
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

function mentions(text: string, term: string): boolean {
  if ([...term].length < 2) return false;
  for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + 1)) {
    const before = text.slice(Math.max(0, i - 16), i);
    if (/[a-z0-9_]$/.test(before) && /^[a-z0-9_]/.test(term)) continue;
    if (/[a-z0-9_]$/.test(term) && /[a-z0-9_]/.test(text[i + term.length] ?? "")) continue;
    if (/(?:不要|不谈|不聊|不涉及|不用|不考虑|别用|排除|忽略|无关|不是|\bnot|\bwithout)\s*$/u.test(before)) continue;
    if (/^(?:无关|不相关)/u.test(text.slice(i + term.length))) continue;
    return true;
  }
  return false;
}

/** User-defined names and literal keywords take precedence. A tie is deliberately not broken by insertion order. */
export function matchScenario(query: string, scenarios: readonly ProfileScenario[], fallback?: string | null): ProfileScenario | undefined {
  const text = normalize(query);
  let winner: ProfileScenario | undefined;
  let best = 0;
  for (const scenario of scenarios) {
    if (!scenario.custom) continue;
    let score = 0;
    for (const name of [scenario.label, ...scenario.keywords]) {
      const term = normalize(name);
      if (mentions(text, term)) score = Math.max(score, [...term].length);
    }
    if (score > best) {
      winner = scenario;
      best = score;
    } else if (score === best) winner = undefined;
  }
  if (best) return winner;
  return scenarios.find(s => !s.custom && s.scope === fallback);
}
