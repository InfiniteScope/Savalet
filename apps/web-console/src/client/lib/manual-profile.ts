import { HISTORY_SOURCES, JSON_AGENT_CLIENTS, PROMPT_HOOKS } from "@savalet/contracts/agent-clients";
import type { ManualProfileInput, ProfileEntry, UserProfileCategory } from "./types.ts";

export interface PreferenceForm {
  category: UserProfileCategory;
  scope: string;
  label: string;
  value: string;
  aliasFrom: string;
  aliasTo: string;
  pinned: boolean;
}

export function manualPreference(form: PreferenceForm, en = false): ManualProfileInput | null {
  const { category, scope, pinned } = form;
  const base = { category, scope, pinned, status: "active" } as const;
  if (category === "terminology") {
    const from = form.aliasFrom.trim();
    const to = form.aliasTo.trim();
    if (!from || !to) return null;
    return {
      ...base, label: `${from} → ${to}`,
      value: en ? `${from} means ${to}` : `${from} 指 ${to}`,
      meta: { alias_from: from, alias_to: to },
    };
  }
  const value = form.value.trim();
  const label = form.label.trim();
  return value ? { ...base, value, ...(label ? { label } : {}) } : null;
}

// The server upserts by scope and key. A new form must never reuse a key derived
// from a title, which could target an unrelated entry or an unreviewed draft.
export function newManualKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return "explicit_" + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

const CLIENT_NAMES = new Map<string, string>([
  ...Object.entries(HISTORY_SOURCES), ...Object.entries(PROMPT_HOOKS),
  ...JSON_AGENT_CLIENTS.map(([id, name]) => [id, name] as const),
  ["opencode", "OpenCode"], ["codex", "Codex"], ["claude-code", "Claude Code"],
  ["claude", "Claude Code"], ["dsh", "DSH"],
  ["kimi-code", "Kimi Code"], ["antigravity", "Antigravity"], ["dsh-headless", "DSH CLI"],
]);

export function profileSourceLabel(entry: ProfileEntry, en = false): string {
  const source = entry.evidence?.source_session_id;
  if (!source?.startsWith("agent:")) return "";
  const id = source.slice(6);
  if (/^mobile:[a-f0-9]{24}$/.test(id)) return en ? "Paired phone" : "已配对手机";
  if (id === "dsh-desktop" || id === "deepseek-harness") return en ? "DSH Desktop" : "DSH 桌面";
  return CLIENT_NAMES.get(id) ?? (en ? "External agent" : "外部 Agent");
}
