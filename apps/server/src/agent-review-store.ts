import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { LearningClient } from "@savalet/contracts/agent-clients";
import type { ReviewMemory, ReviewStats } from "@savalet/profile-user";
import { readText, writeAtomic } from "./transfer-snapshot.ts";

const digest = (x: unknown) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const short = (x: unknown) => typeof x === "string" && /^[0-9a-f]{20}$/.test(x);
const count = (x: unknown) => typeof x === "number" && x >= 0 && Number.isSafeInteger(x) ? x : 0;

// Local only. Never include these files in a portable snapshot. A changed
// consent epoch invalidates old cursors even when deletion is interrupted.
export function createReviewStore(dataDir: string, now: () => number) {
  const path = (client: LearningClient) => join(dataDir, "agent-review-" + client + ".json");
  const ledger = join(dataDir, "agent-review-usage.json");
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
    load(client: LearningClient, epoch: string): ReviewMemory {
      const file = path(client);
      if (existsSync(file)) {
        const data = JSON.parse(readText(file, 384 * 1024));
        if (data?.epoch === epoch) {
          if (!Array.isArray(data.seen) || !data.seen.every(digest) || !Array.isArray(data.observations)) throw Error();
          const observations = data.observations.slice(-160).map((p: ReviewMemory["observations"][number]) => {
            const { slot, value, chat, proof, at } = p;
            if (!short(slot) || !short(value) || !digest(chat) || !short(proof) || !count(at)) throw Error();
            return { slot, value, chat, proof, at };
          });
          return { seen: data.seen.slice(-4096), observations };
        }
      }
      return { seen: [], observations: [] };
    },
    save(client: LearningClient, epoch: string, state: ReviewMemory) {
      writeAtomic(path(client), JSON.stringify({ epoch, ...state }));
    },
    clear(client: LearningClient) {
      const file = path(client);
      // The grant is already committed. A locked cursor is orphaned by
      // its epoch and must not turn an opt-out into a failed UI operation.
      try { if (existsSync(file)) unlinkSync(file); } catch { /* orphaned */ }
    },
  };
}
