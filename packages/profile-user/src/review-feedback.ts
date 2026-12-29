import { createHash } from "node:crypto";
import type { UserProfileEntry } from "@savalet/contracts";
import type { UpsertProfileInput } from "./index.ts";

// Keep the same owner, scope and category. The profile key and translation
// of the label can change between reviewers. The order of the instructions,
// negation, qualifications, timing, quantities and payload terms cannot.
type Choice = Pick<UpsertProfileInput, "user_id" | "scope" | "category" | "value">;

function wording(value: string) {
  const text = value.normalize("NFKC").trim().toLowerCase().replace(/[。.!！]+$/, "")
    .replace(/\s+/gu, " ");
  const parts = /^([^,]{2,64}(?:的时候|时|前|后)),\s*(.+)$/.exec(text) ??
    /^((?:for|before|after|during|when(?:ever)?|while|in|on) [^,]{2,64}),\s*(.+)$/.exec(text);
  const activity = (parts?.[1] ?? "").replace(/的时候$/, "时").replace(/^whenever /, "when ");
  const method = (parts?.[2] ?? text)
    .replace(/^我?(?:一直|通常|总是|一般|平时|一向|习惯于?|每次)(?:都会|会|都)?(?=.{2})|^i (?:(?:always|usually|normally|typically) )?/, "")
    .replace(/^(?:请|麻烦)(?:你)?(?=.{2})|^please /, "")
    .replace(/^首先/, "先").replace(/[, ]*(?:然后再?|接着|随后|再)(?=\p{Script=Han})/gu, "再")
    .replace(/^(?:优先使用|优先采用)/, "优先用").replace(/^(?:采用|使用)/, "用")
    .replace(/^(?:不要|避免|不要再|别再?|不用)(?=使用|采用|用)/, "不用")
    .replace(/^不用(?:使用|采用|用)/, "不用")
    .replace(/^(?:先)(?:列出|写出|给出|说出)/, match => match.slice(0,-1))
    .replace(/(?:,? and then|, then) /g, " then ");
  return { activity, method };
}

export function feedbackId(item: Choice) {
  const { activity, method } = wording(item.value);
  return createHash("sha256").update(JSON.stringify([item.user_id, item.scope, item.category, activity, method])).digest("hex");
}

// The pre-edit value is not recoverable from an approved entry. Retain
// only the signatures of superseded decisions, never evidence or prose.
export type ReviewCorrection = { entry_id: string; prior: string[] };

export function currentCorrections(value: unknown, entries: readonly UserProfileEntry[]): ReviewCorrection[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set(entries.filter(e => e.status !== "rejected" && e.evidence.source_session_id.startsWith("agent:"))
    .map(e => e.entry_id));
  return value.flatMap(c => {
    if (!c || !ids.delete(c.entry_id) || !Array.isArray(c.prior)) return [];
    const prior = c.prior.filter((s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)).slice(-4);
    return prior.length ? [{ entry_id: c.entry_id, prior }] : [];
  });
}

export function rememberEdit(corrections: ReviewCorrection[], from: UserProfileEntry, to: UserProfileEntry) {
  if (!from.evidence.source_session_id.startsWith("agent:") || from.status === "rejected") return;
  const index = corrections.findIndex(c => c.entry_id === from.entry_id);
  if (from.scope !== to.scope || from.category !== to.category) {
    if (index >= 0) corrections.splice(index, 1);
    return;
  }
  const previous = feedbackId(from), next = feedbackId(to);
  if (previous === next) return;
  const prior = [...(corrections[index]?.prior ?? []), previous].filter(key => key !== next).slice(-4);
  const updated = { entry_id: from.entry_id, prior };
  if (index >= 0) corrections[index] = updated;
  else corrections.push(updated);
}

// A confirmation for a complete action supports the same action in a
// narrower condition. It cannot authorize applying it or supply a missing
// observation. Never count a repeated scan or modify active entries.
export function reviewFeedback(entries: readonly UserProfileEntry[], corrections: readonly ReviewCorrection[],
    user: string) {
  const reviewed = new Set<string>();
  const accepted = new Map<string, Set<string>>();
  const prior = new Map(corrections.map(c => [c.entry_id, c.prior]));
  const dimension = (item: Choice, activity: string) => JSON.stringify([item.scope, item.category, activity]);
  for (const entry of entries) {
    if (entry.user_id !== user || entry.status === "draft") continue;
    if (!entry.evidence.source_session_id.startsWith("agent:")) {
      // An owner's own standing instruction needs no second approval
      // after a different reader reformats it. It is not another
      // observation and must never raise the confidence of a new claim.
      if (entry.status === "active" && entry.origin === "explicit" && wording(entry.value).activity) {
        reviewed.add(feedbackId(entry));
      }
      continue;
    }
    reviewed.add(feedbackId(entry));
    if (entry.status !== "active") continue;
    for (const id of prior.get(entry.entry_id) ?? []) reviewed.add(id);
    const { activity, method } = wording(entry.value);
    if (!activity || method.length < 3) continue;
    const key = dimension(entry, activity);
    if (!accepted.has(key)) accepted.set(key, new Set());
    accepted.get(key)!.add(method);
  }
  return (input: UpsertProfileInput): UpsertProfileInput | undefined => {
    if (reviewed.has(feedbackId(input))) return;
    if ((input.observation_count ?? 1) < 2) return input;
    const { activity, method } = wording(input.value);
    const clauses = method.split(/,\s*(?=仅当|只在|仅在|only (?:for|when|if) )/);
    if (clauses.length !== 2 || !accepted.get(dimension(input, activity))?.has(clauses[0]!)) return input;
    const confidence = input.confidence ?? .65;
    return { ...input, confidence: Math.max(confidence, Math.min(.9, confidence + .04)) };
  };
}
