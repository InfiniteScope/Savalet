import { createHash, randomUUID } from "node:crypto";
import type { ProfileScenario, UserProfileEntry } from "@savalet/contracts";
import { isProfileObservation } from "@savalet/contracts/profile-observation";
import { isExplicitGlobalDirective } from "./domains.ts";
import { isLesson } from "./lessons.ts";
import { computeProfileFingerprint } from "./lifecycle.ts";
import { isStoredScenario, matchScenario, type StoredScenario } from "./scenarios.ts";
import type { MinedScenario } from "./scenario-mining.ts";

type Proposal = StoredScenario & Pick<MinedScenario, "conversations" | "documents">;
export interface ScenarioLearning {
  pending: Proposal[];
  dismissed: { user_id: string; digest: string }[];
}

const normalized = (s: string) => s.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const digest = (label: string) => createHash("sha256").update(normalized(label)).digest("hex");
const terms = (s: Pick<ProfileScenario, "label" | "keywords">) => [s.label, ...s.keywords].map(normalized);

export function isScenarioLearning(value: unknown): value is ScenarioLearning {
  const data = value as ScenarioLearning;
  return !!data && Array.isArray(data.pending) && Array.isArray(data.dismissed) &&
    data.pending.every(p => isStoredScenario(p) && /^domain:s_[a-f0-9]{32}$/.test(p.scope) &&
      Number.isSafeInteger(p.conversations) && p.conversations >= 0 &&
      Number.isSafeInteger(p.documents) && p.documents >= 0) &&
    data.dismissed.every(t => t && typeof t.user_id === "string" && /^[a-f0-9]{64}$/.test(t.digest));
}

/** Recompute from the current evidence window. Never accumulate counts across scans. */
export function refreshProposals(
  user: string, data: ScenarioLearning, scenes: ProfileScenario[], mined: readonly MinedScenario[],
): ScenarioLearning {
  const previous = new Map(data.pending.filter(p => p.user_id === user).map(p => [normalized(p.label), p]));
  const muted = new Set(data.dismissed.filter(t => t.user_id === user).map(t => t.digest));
  const covered = new Set(scenes.flatMap(terms));
  const pending = data.pending.filter(p => p.user_id !== user);
  let count = 0;
  for (const item of mined) {
    const label = normalized(item.label);
    if (covered.has(label) || muted.has(digest(label))) continue;
    const scope = previous.get(label)?.scope ?? "domain:s_" + randomUUID().replaceAll("-", "");
    const proposal = { ...item, scope, user_id: user,
      keywords: item.keywords.filter(k => !covered.has(normalized(k)) && !muted.has(digest(k))) };
    if (!isStoredScenario(proposal)) continue;
    pending.push(proposal);
    for (const term of terms(proposal)) covered.add(term);
    if (++count >= 8) break;
  }
  return { ...data, pending };
}

// An accepted or dismissed topic should not reappear when renamed, removed or rescanned.
export function settleProposals(user: string, data: ScenarioLearning, scenes: ProfileScenario[], scope?: string): ScenarioLearning {
  const used = new Set(scenes.flatMap(terms));
  const dismissed = data.dismissed.filter(t => t.user_id === user);
  const pending = data.pending.filter(p => {
    if (p.user_id !== user || (scope !== p.scope && !used.has(normalized(p.label)))) return true;
    const hash = digest(p.label);
    if (!dismissed.some(t => t.digest === hash)) dismissed.push({ user_id: user, digest: hash });
    return false;
  });
  return { pending, dismissed: [...data.dismissed.filter(t => t.user_id !== user), ...dismissed.slice(-512)] };
}

/** Use the same shortlist for the owner preview and the atomic move on acceptance.
 * Never reinterpret an explicit preference, a workspace record or a pending correction. */
export function reviewableScenarios(
  user: string, data: ScenarioLearning, scenes: ProfileScenario[], entries: UserProfileEntry[],
) {
  const proposals: ProfileScenario[] = data.pending.filter(p => p.user_id === user)
    .map(({ scope, label, keywords, conversations, documents }) => ({
      scope, label, keywords: [...keywords], custom: false, suggestion: { conversations, documents, drafts: 0 },
    }));
  const moves = new Map<string, string>();
  if (!proposals.length) return { items: scenes, moves };
  const candidates = proposals.map(p => ({ ...p, custom: true }));
  const keys = new Set<string>();
  for (const entry of entries) {
    if (entry.user_id !== user || entry.status !== "draft" || entry.origin !== "inferred" || entry.pinned ||
        entry.scope !== "global" || entry.supersedes_entry_id || isProfileObservation(entry) || isLesson(entry.key) ||
        entry.category === "terminology" || entry.category === "domain_context" || entry.category === "interest") continue;
    const text = entry.evidence.source_session_id.startsWith("agent:") ? entry.value : entry.evidence.excerpt || entry.value;
    if (isExplicitGlobalDirective(text.replace(/^我?平时/, "")) || matchScenario(text, scenes)) continue;
    const match = matchScenario(text, candidates);
    if (!match?.suggestion || keys.has(match.scope + ":" + entry.key)) continue;
    keys.add(match.scope + ":" + entry.key);
    match.suggestion.drafts++;
    moves.set(entry.entry_id, match.scope);
  }
  return { items: [...scenes, ...proposals], moves };
}

export function moveSuggestedDrafts(entries: UserProfileEntry[], user: string, moves: Map<string, string>, scope: string, now: string) {
  return entries.map(e => {
    if (e.user_id !== user || e.status !== "draft" || moves.get(e.entry_id) !== scope) return e;
    const { fingerprint } = computeProfileFingerprint({ ...e, scope });
    return { ...e, scope, fingerprint, updated_at: now };
  });
}
