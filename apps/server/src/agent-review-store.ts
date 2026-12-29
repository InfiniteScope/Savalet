import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { LearningClient } from "@savalet/contracts/agent-clients";
import type { DraftReceipt, ReviewMemory, ReviewStats } from "@savalet/profile-user";
import { readText, writeAtomic } from "./transfer-snapshot.ts";

const digest = (x: unknown) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const short = (x: unknown) => typeof x === "string" && /^[0-9a-f]{20}$/.test(x);
const count = (x: unknown) => typeof x === "number" && x >= 0 && Number.isSafeInteger(x) ? x : 0;

type Evidence = NonNullable<ReviewMemory["behavior"]>[number];
type StoredEvidence = Evidence & { generation: string };
// A grant can span many bounded reads. Missing chats are not evidence of a
// deletion. A replaced file, a changed visible turn or a refusal is.
export interface BehaviorScope {
  id: string;
  generations: Map<string, string | undefined>;
  proofs: Map<string, Set<string>>;
  revoked: Set<string>;
  before?: number;
  database?: string;
}

const day = 86400000;

function tickets(entries: unknown, now: number, scope?: BehaviorScope) {
  if (!scope || !digest(scope.id) || !Array.isArray(entries)) return [];
  return entries.slice(-128).flatMap(row => row && digest(row.id) &&
    count(row.at) > now - 7 * day && row.at <= now ? [{ id: row.id, at: row.at }] : []);
}

// Retirement requires re-reading a turn under the ordinary seven-day
// authorization. A longer-lived vote never extends that reader window.
function draftRows(rows: DraftReceipt[], now: number): DraftReceipt[] {
  return rows.slice(-128).flatMap(({ chat, turn, generation, id, state, at, routine }) =>
    digest(chat) && digest(turn) && digest(id) && digest(state) && count(at) >= now - 7 * day && at <= now &&
      (generation === undefined || digest(generation)) && (routine === undefined || routine === true && digest(generation))
      ? [{ chat, turn, id, state, at, ...(generation && { generation }), ...(routine && { routine }) }] : []);
}

function records(entries: unknown, now: number, scope?: BehaviorScope, restoring = false) {
  if (!scope || !digest(scope.id) || !Array.isArray(entries)) return [];
  const unique = new Map<string, StoredEvidence>();
  for (const row of entries.slice(-128)) {
    if (!row || typeof row !== "object") continue;
    const { chat, proof, method, sketch, model, at, signature, intent } = row;
    if (row.supportOnly !== undefined && (row.supportOnly !== true || !signature || !intent)) continue;
    if (row.objectDigest !== undefined && !digest(row.objectDigest)) continue;
    if (row.equivalent !== undefined && (!digest(row.equivalent) || !row.objectDigest || row.supportOnly)) continue;
    if (row.phrase !== undefined && (!digest(row.phrase) || !row.objectDigest || !signature || row.supportOnly)) continue;
    if ((signature !== undefined || intent !== undefined) && (!digest(signature) || !digest(intent))) continue;
    if (![chat, proof, method, sketch, model].every(digest) || !count(at) || at <= now - 30 * day ||
        at > now || scope.revoked.has(chat)) continue;
    const current = scope.generations.get(chat);
    const generation = restoring ? row.generation : current;
    if (!digest(generation) || scope.generations.has(chat) && current !== generation ||
        row.generation !== undefined && row.generation !== generation ||
        scope.database && scope.database !== generation) continue;
    const visible = scope.proofs.get(chat);
    if (visible && !visible.has(proof) && at >= now - 7 * day) continue;
    // A refusal referring to earlier chats can also cover sources that
    // have already rolled out of this seven-day reader window.
    if (!visible?.has(proof) && scope.before && at <= scope.before) continue;
    const key = chat + proof;
    const previous = unique.get(key);
    if (!previous || previous.at > at) unique.set(key, { chat, proof, method, sketch, model, at, generation,
      ...(digest(row.turn) && row.generation === generation && { turn: row.turn }),
      ...(row.objectDigest && { objectDigest: row.objectDigest }),
      ...(row.equivalent && { equivalent: row.equivalent }),
      ...(row.phrase && { phrase: row.phrase }),
      ...(signature && { signature, intent }), ...(row.supportOnly && { supportOnly: true }) });
  }
  return [...unique.values()].sort((a, b) => a.at - b.at);
}

// Local only. Never include these files in a portable snapshot. A changed
// consent epoch invalidates old cursors even when deletion is interrupted.
export function createReviewStore(dataDir: string, now: () => number) {
  const path = (client: LearningClient) => join(dataDir, "agent-review-" + client + ".json");
  const receipts = (client: LearningClient) => join(dataDir, "agent-drafts-" + client + ".json");
  const ledger = join(dataDir, "agent-review-usage.json");
  function save(client: LearningClient, epoch: string, state: ReviewMemory, scope?: BehaviorScope) {
    // Explicit projection keeps dynamic data such as snippets or model replies
    // out of this store even if a caller adds fields to a runtime object.
    const behavior = records(state.behavior, now(), scope);
    const retry = tickets(state.pendingBehavior, now(), scope);
    const seen = state.seen.filter(digest).slice(-4096);
    const observations = state.observations.slice(-160).flatMap(({ slot, value, chat, proof, at }) =>
      short(slot) && short(value) && digest(chat) && short(proof) && count(at) ? [{ slot, value, chat, proof, at }] : []);
    writeAtomic(path(client), JSON.stringify({ epoch, seen, observations,
      ...(behavior.length && { behavior }), ...(retry.length && { pending_behavior: retry }),
      ...((behavior.length || retry.length) && { behavior_scope: scope!.id }) }));
  }
  let pending: ReturnType<typeof persisted> | undefined;
  function persisted() {
    const month = new Date(now()).toISOString().slice(0, 7);
    const summary = { month, requests: 0, input_tokens: 0, output_tokens: 0, analyzed: 0, suggestions: 0 };
    if (existsSync(ledger)) {
      try {
        const log = JSON.parse(readText(ledger, 2048));
        if (log.month === month) {
          for (const field of ["requests","input_tokens","output_tokens","analyzed","suggestions"] as const)
            summary[field] = count(log[field]);
        }
      } catch { /* unavailable accounting does not grant access */ }
    }
    return summary;
  }
  function usage() {
    const total = persisted();
    if (pending?.month === total.month) {
      for (const k of ["requests","input_tokens","output_tokens","analyzed","suggestions"] as const)
        total[k] += pending[k];
    }
    return total;
  }
  return {
    usage,
    add(stats?: ReviewStats, suggestions = 0) {
      const month = new Date(now()).toISOString().slice(0, 7);
      if (pending?.month !== month) pending = { month, requests: 0, input_tokens: 0, output_tokens: 0, analyzed: 0, suggestions: 0 };
      for (const field of ["requests","input_tokens","output_tokens","analyzed"] as const) pending[field] += count(stats?.[field]);
      pending.suggestions += count(suggestions);
      // A locked usage file must not turn a completed request into a paid retry.
      try {
        writeAtomic(ledger, JSON.stringify(usage()));
        pending = undefined;
      } catch { /* retry the aggregate on the next update */ }
    },
    load(client: LearningClient, epoch: string, scope?: BehaviorScope): ReviewMemory {
      const file = path(client);
      if (existsSync(file)) {
        // 4096 cursors, 160 observations, 128 attested votes and 128 vector retries.
        const data = JSON.parse(readText(file, 448 * 1024));
        if (data?.epoch === epoch) {
          if (!Array.isArray(data.seen) || !data.seen.every(digest) || !Array.isArray(data.observations)) throw Error();
          const observations = data.observations.slice(-160).map((p: ReviewMemory["observations"][number]) => {
            const { slot, value, chat, proof, at } = p;
            if (!short(slot) || !short(value) || !digest(chat) || !short(proof) || !count(at)) throw Error();
            return { slot, value, chat, proof, at };
          });
          const stored = records(data.behavior_scope === scope?.id ? data.behavior : undefined, now(), scope, true);
          const memory: ReviewMemory = { seen: data.seen.slice(-4096), observations };
          const retry = tickets(data.behavior_scope === scope?.id ? data.pending_behavior : undefined, now(), scope);
          if (retry.length) memory.pendingBehavior = retry;
          if (scope) memory.behavior = stored.map(({ generation, ...entry }) => {
            scope.generations.set(entry.chat, generation);
            return entry.turn ? { ...entry, generation } : entry;
          });
          // Prune immediately on expiry / withdrawal even if no new text
          // qualifies for review or the review model is no longer available.
          if (JSON.stringify(stored.length ? stored : undefined) !== JSON.stringify(data.behavior) ||
              JSON.stringify(memory.pendingBehavior) !== JSON.stringify(data.pending_behavior) ||
              data.behavior_scope !== undefined && !stored.length && !retry.length) save(client, epoch, memory, scope);
          return memory;
        }
      }
      return { seen: [], observations: [], ...(scope && { behavior: [] }) };
    },
    save,
    // Local and reviewed proposals share the source grant, independently
    // of permission to send text to a model. Legacy or invalid caches
    // cannot authorize the withdrawal of even a single existing entry.
    loadDrafts(client: LearningClient, epoch: string): DraftReceipt[] {
      const file = receipts(client);
      try {
        if (!existsSync(file)) return [];
        const data = JSON.parse(readText(file, 64 * 1024));
        if (data?.epoch !== epoch || !Array.isArray(data.rows)) return [];
        return draftRows(data.rows, now());
      } catch { return []; }
    },
    saveDrafts(client: LearningClient, epoch: string, rows: DraftReceipt[]) {
      writeAtomic(receipts(client), JSON.stringify({ epoch, rows: draftRows(rows, now()) }));
    },
    clear(client: LearningClient, revoke = false) {
      const file = path(client);
      // The grant is already committed. A locked cursor is orphaned by
      // its epoch and must not turn an opt-out into a failed UI operation.
      try { if (existsSync(file)) unlinkSync(file); } catch { /* orphaned */ }
      if (revoke) {
        try { if (existsSync(receipts(client))) unlinkSync(receipts(client)); } catch { /* orphaned */ }
      }
    },
  };
}
