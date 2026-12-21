import { isProfileObservation, isTopicSpecificGlobal, profileDisplayText } from "@savalet/contracts/profile-observation";
import { profileSourceLabel } from "./manual-profile.ts";
import type { ProfileEntry } from "./types.ts";

export type ProfileTab = "active" | "draft" | "context";

// Match the review-batch API and the profile service's 30-day recent-interest window.
export const REVIEW_LIMIT = 100;

export function interestDaysLeft(entry: ProfileEntry, now = Date.now()): number | null {
  if (entry.category !== "interest" || entry.pinned || !entry.key.startsWith("interest_recent_")) return null;
  const elapsed = now - Date.parse(entry.last_seen_at ?? entry.updated_at ?? "");
  return Number.isFinite(elapsed) ? Math.min(30, Math.max(0, Math.ceil(30 - elapsed / 86_400_000))) : 0;
}

export function profileTab(entry: ProfileEntry): ProfileTab | "ignored" {
  if (entry.status === "rejected") return "ignored";
  if (entry.status === "draft") return "draft";
  return isProfileObservation(entry) || interestDaysLeft(entry) === 0 ? "context" : "active";
}

export function isManualEntry(entry: ProfileEntry): boolean {
  return entry.origin === "explicit" || entry.origin === "manual" ||
    entry.evidence?.source_session_id === "manual_webui";
}

/** Only flag clear questions from old automatically generated keys for human review. */
export function isLegacyQuestion(entry: ProfileEntry): boolean {
  if (entry.status !== "active" || entry.origin !== "inferred" || isManualEntry(entry) || entry.pinned ||
      isProfileObservation(entry) || entry.evidence?.source_session_id?.startsWith("agent:")) return false;
  if (!/^(inferred|communication|coding_style|interest|workflow|constraint)_[0-9a-f]{6,16}$/i.test(entry.key)) return false;
  const value = entry.value.trim();
  return /[？?]$/.test(value) && !/偏好|我希望|习惯|请先|喜欢|以后|默认|帮我|不要|[。！!]/.test(value) &&
    /^(?:请问|如何|为什么|怎么|哪些|有什么|什么是)|(?:有哪些|有什么|是什么|怎么办|吗|呢)[？?]$/.test(value);
}

/** Source filters use the same safe client names as the badges, never raw session IDs. */
export function preferenceSource(entry: ProfileEntry, en = false): { key: string; label: string } {
  const agent = profileSourceLabel(entry, true);
  if (agent) return { key: "agent:" + agent, label: profileSourceLabel(entry, en) };
  if (isManualEntry(entry)) return { key: "manual", label: en ? "Manual" : "手动设定" };
  switch (entry.evidence?.source_session_id) {
    case "knowledge_synthesis": return { key: "library", label: en ? "Library" : "知识库" };
    case "conversation_synthesis": return { key: "chat", label: en ? "Chats" : "对话归纳" };
    default: return { key: "learned", label: en ? "Learned" : "自动归纳" };
  }
}

export interface ProfileFilters {
  scope: string;
  source: string;
  category: string;
  search: string;
}

export function matchesProfileFilter(
  entry: ProfileEntry,
  filters: ProfileFilters,
  labels: { en: boolean; category: string; scope: string },
): boolean {
  const { scope, category, source, search } = filters;
  if (category && category !== entry.category) return false;
  if (scope && scope !== "all") {
    if (entry.scope !== scope && entry.scope !== "global") return false;
    if (scope.startsWith("domain:") && isTopicSpecificGlobal(entry) && !isProfileObservation(entry)) return false;
  }
  const from = preferenceSource(entry, labels.en);
  if (source && source !== from.key) return false;
  const query = search.trim().toLowerCase();
  if (!query) return true;
  return [
    from.label, labels.category, labels.scope, profileDisplayText(entry), entry.value, entry.label, entry.key,
    entry.meta?.alias_from, entry.meta?.alias_to,
  ].some(value => value?.toLowerCase().includes(query));
}

/** Only act on unchanged records that are still visible after a search or background refresh. */
export function selectedEntries(rows: readonly ProfileEntry[], selection: ReadonlyMap<string, ProfileEntry>): string[] {
  return rows.filter(entry => {
    const old = selection.get(entry.entry_id);
    return old && old.status === entry.status && old.updated_at === entry.updated_at &&
      old.value === entry.value && old.scope === entry.scope && old.category === entry.category &&
      old.label === entry.label && old.supersedes_entry_id === entry.supersedes_entry_id &&
      old.evidence?.source_session_id === entry.evidence?.source_session_id &&
      old.evidence?.excerpt === entry.evidence?.excerpt;
  }).map(entry => entry.entry_id);
}

export function selectedSuggestions(rows: readonly ProfileEntry[], selection: ReadonlyMap<string, ProfileEntry>): string[] {
  return selectedEntries(rows.filter(entry => entry.status === "draft"), selection);
}
