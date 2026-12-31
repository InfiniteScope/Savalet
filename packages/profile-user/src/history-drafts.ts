import type { UserProfileEntry } from "@savalet/contracts";
import { isHistorySource, type HistorySource } from "@savalet/contracts/agent-clients";
import type { ConversationProfileSource, ConversationProfileTurn, UpsertProfileInput } from "./index.ts";
import type { WithdrawalVeto } from "./preference-withdrawal.ts";
import { chatDigest, digest, draftEvidence, routineEvidence } from "./history-evidence.ts";
import { activityFrame, currentConversations } from "./preference-frame.ts";
import { activityChoices } from "./activity-choices.ts";
import { bindHistoryChoice, historyLifecycle } from "./history-lifecycle.ts";
export { bindHistoryChoice };

/** Opaque device-local receipts. Do not include them in the profile,
 * prompts, portable snapshots, audit records or learning status. */
export type DraftReceipt = { chat: string; turn: string; at: number; id: string; state: string; generation?: string; routine?: true };
const batches = new WeakSet<object>();

export function isHistoryRoutine(item: { key?: string; observation_count?: number }) {
  const count = item.observation_count ?? 0;
  return count >= 3 && /^routine_(?:behavior|variant)_[a-f0-9]{40}$/.test(item.key ?? "") ||
    count >= 2 && /^interest_recent_[a-f0-9]{12}$/.test(item.key ?? "") ||
    count >= 2 && /^(?:routine|response)_history_[a-f0-9]{20}$/.test(item.key ?? "");
}

export function isHistoryDraftBatch(value: object) {
  return batches.has(value);
}

// The core may reorder JSON properties on an IPC round trip. Compare the
// entire hydrated entry, including title, review state, evidence and owner.
function stamp(entry: UserProfileEntry) {
  return digest(JSON.stringify(entry, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value));
}

type Field = { activity: string; field: string; method: string };
function valueOf(text: string, field: string) {
  const value = field && text.startsWith(field) ? text.slice(field.length) : text;
  return value.trim().replace(/^我?(?:习惯于?|偏爱|偏好|喜欢|常用)(?=.{2})/, "");
}

// Only compare renderings of the same attested original field. Keep
// punctuation inside numbers or names, negation, conditions and sequence.
// Retirement always uses the stricter, original valueOf comparison.
function wording(text: string, field: string) {
  let value = text.trim().replace(/[。.!！]+$/u, "").replace(/(?<=\p{Script=Han})[啊呀嘛呢]$/u, "")
    .replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "");
  if (field && value.startsWith(field)) {
    value = value.slice(field.length).replace(/^[：:，,]\s*/u, "").replace(/^的(?=偏好|偏爱|习惯|喜欢|常用)/u, "");
  }
  return value.replace(/^我?(?:习惯于?|偏爱|偏好|喜欢|常用)(?:的是|是|为)?(?=.{2})/u, "");
}

function statement(entry: Pick<UserProfileEntry, "meta" | "label" | "value" | "category">, fields?: Field[],
    compare = valueOf): Field {
  const parts = (entry.meta?.dimension ?? entry.label ?? "").split(" · ");
  const frame = activityFrame(entry.value);
  const activity = frame?.activity ?? (entry.category === "workflow" ? parts[0] ?? "" : "");
  const method = frame?.method ?? entry.value;
  let field = parts.length === 2 && parts[0] === activity ? parts[1]! : "";
  if (fields?.length) {
    // Model axis names are display text. Recover the actual field from
    // the complete value in the original user clause. Two fields with
    // the same value cannot be disambiguated by a generated label alone.
    const aligned = fields.filter(f => f.activity === activity &&
      compare(method, f.field) === compare(f.method, f.field));
    field = aligned.length === 1 ? aligned[0]!.field : "";
  }
  return { activity, field, method };
}

// A summary may omit the grammatical “时”. Recover it only when both
// the activity AND the field are spelled out in a single original clause.
// This display equivalence never supplies evidence for a withdrawal.
function sameSourceField(entry: Parameters<typeof statement>[0], original?: Field[]) {
  const resolved = statement(entry, original, wording);
  if (!original || resolved.field) return resolved;
  const body = entry.value.trim().replace(/^我/, "");
  const candidates = original.filter(({ activity, field, method }) =>
    body.startsWith(activity + field) && wording(body.slice(activity.length), field) === wording(method, field));
  return candidates.length === 1 ? candidates[0]! : resolved;
}

// A model can rejoin the remaining fields of an amended turn into one
// proposal. Compare each complete clause with a different surviving
// receipt, retaining negation, qualifiers, quantities and step order.
function covered(fields: string[], peers: Field[]) {
  if (fields.length < 2 || peers.length < fields.length) return false;
  return fields.every(clause => {
    const index = peers.findIndex(({ field, method }) => {
      const value = wording(method, field);
      return !!value && wording(clause, field) === value;
    });
    if (index < 0) return false;
    peers.splice(index, 1);
    return true;
  });
}

// Re-run the same local evidence rules only in an issued draft's own
// conversation. For an excluded chat only the reader can attest to an
// original turn followed by an explicit refusal of the whole conversation.
export function prepareHistoryDrafts(client: HistorySource, sessions: readonly ConversationProfileSource[],
    issued: readonly DraftReceipt[], authorize: (scope: string, action?: "withdraw_local_suggestion" | "local_suggestion") => boolean,
    refusedTurns: ReadonlySet<string> = new Set()) {
  if (!isHistorySource(client)) throw Error("Invalid history source");
  const source = "agent:" + client;
  const lifecycle = historyLifecycle(source, sessions, authorize);
  const tracked = new Set(issued.map(r => r.chat));
  const originalTurns = new Set(issued.map(r => r.turn));
  const events = new Map<string, WithdrawalVeto[]>();
  const fields = new Map<string, Field[]>();
  for (const session of sessions) {
    if (session.partition_id || !tracked.has(chatDigest(session.session_id))) continue;
    const times = session.turns.map(turn => Date.parse(turn.created_at ?? ""));
    if (times.some((time, i) => !time || i && time < times[i - 1]!)) continue;
    const retired = new Map<ConversationProfileTurn, WithdrawalVeto[]>();
    const { sessions: safe } = currentConversations([session], undefined, new Map(), retired);
    const seen = new Set<string>();
    for (const [index, turn] of (safe[0]?.turns ?? []).entries()) {
      const evidence = draftEvidence(turn);
      if (!evidence || !originalTurns.has(evidence.turn)) continue;
      if (seen.has(evidence.turn)) {
        events.delete(evidence.turn);
        fields.delete(evidence.turn);
      } else {
        if (retired.has(turn)) events.set(evidence.turn, retired.get(turn)!);
        const choices = activityChoices(session.turns[index]!.text)
          .filter(c => c.explicit).map(c => statement(c.item)).filter(c => c.field);
        if (choices.length) fields.set(evidence.turn, choices);
      }
      seen.add(evidence.turn);
    }
  }
  const refused = (r: DraftReceipt) => !!r.generation && refusedTurns.has(r.turn);
  const pending = issued.filter(r => refused(r) || events.has(r.turn));
  const turnByState = new Map(issued.filter(r => !r.routine).map(r => [r.state, r.turn]));
  const reconsider = new Set(pending.map(r => r.id));
  const withdrawn = new Set<string>();
  const retiredStates = new Set<string>();
  const add = new Map<UpsertProfileInput, Omit<DraftReceipt, "state">>();
  const routines = new Map<UpsertProfileInput, Omit<DraftReceipt, "state">[]>();
  const created: DraftReceipt[] = [];
  const batch = Object.freeze({
    source, reconsider, withdrawn,
    lifecycle, hasLifecycleEvents: lifecycle.hasEvents, hasHistoryChoice: lifecycle.bound,
    track(input: UpsertProfileInput, item: object, id: string) {
      // The local, no-model extractor also creates explicitly grounded
      // multi-field decisions. Reuse its literal clauses, not its key alone.
      if (/^routine_choice_[a-f0-9]{16}$/.test(input.key ?? "") && draftEvidence(item)) {
        const { activity, field, method } = statement(input);
        if (activity && field) bindHistoryChoice(item, { topic: activity, field,
          value: valueOf(method, field).replace(/[。.!！]+$/u, "") }, item);
      }
      lifecycle.track(input, item);
      const witnesses = routineEvidence(item);
      if (witnesses && isHistoryRoutine(input)) {
        routines.set(input, witnesses.map(w => ({ ...w, id, routine: true })));
        return;
      }
      const evidence = draftEvidence(item);
      if (evidence && (input.observation_count ?? 1) === 1) add.set(input, { ...evidence, id });
    },
    // Both callbacks run under the profile mutation lock. Only an actual
    // insertion gets a receipt. Re-scanning an older draft cannot claim it.
    inserted(input: UpsertProfileInput, entry: UserProfileEntry) {
      const witnesses = routines.get(input);
      if (witnesses && isHistoryRoutine(entry)) {
        const state = stamp(entry);
        // Receipts belong to the newly issued draft, not to the oldest
        // vote. A receipt alone can never prove a refusal.
        const at = Date.parse(entry.created_at);
        for (const witness of witnesses) created.push({ ...witness, state, at });
        return;
      }
      const local = lifecycle.proof(input);
      const receipt = add.get(input) ?? (local && { ...local, id: digest([input.scope, input.key, input.value]) });
      if (receipt) {
        const state = stamp(entry);
        created.push({ ...receipt, state });
        turnByState.set(state, receipt.turn);
      }
    },
    redundant(input: UpsertProfileInput, scope: string, entries: readonly UserProfileEntry[]) {
      const receipt = add.get(input);
      if (!receipt) return false;
      const original = fields.get(receipt.turn);
      // A later review may restore the field name in a previously
      // shortened method. Require both renderings to resolve uniquely
      // to the same user clause, not merely a shared word or model axis.
      const single = original ? sameSourceField(input, original) : undefined;
      const frame = single?.field ? single : activityFrame(input.value);
      if (!frame) return false;
      const parts = frame.method.split(/[，,；;、]/).map(s => s.trim()).filter(Boolean);
      if (parts.length < 2 && !single?.field) return false;
      const peers = entries.filter(entry => entry.user_id === input.user_id && entry.scope === scope &&
        entry.category === input.category && entry.evidence.source_session_id === source &&
        turnByState.get(stamp(entry)) === receipt.turn)
        .map(entry => sameSourceField(entry, original)).filter(s => s.activity === frame.activity);
      if (single?.field) return peers.some(peer => peer.field === single.field &&
        wording(peer.method, peer.field) === wording(single.method, single.field));
      return covered(parts, peers);
    },
    withdraw(entry: UserProfileEntry) {
      const state = stamp(entry);
      const receipt = pending.find(r => {
        if (r.state !== state || (r.routine ? !r.generation || !isHistoryRoutine(entry) : entry.observation_count !== 1)) return false;
        if (refused(r)) return true;
        const { activity, field, method } = statement(entry, fields.get(r.turn));
        return events.get(r.turn)?.some(test => test(activity, field, method));
      });
      if (!receipt) return false;
      if (!authorize(entry.scope)) return false;
      withdrawn.add(receipt.id);
      retiredStates.add(state);
      return true;
    },
    receipts(previous: readonly DraftReceipt[]) {
      return [...previous.filter(r => !retiredStates.has(r.state)), ...created].slice(-128);
    },
  });
  batches.add(batch);
  return batch;
}

export type HistoryDraftBatch = ReturnType<typeof prepareHistoryDrafts>;
