import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { SqliteEmbeddingEndpoint } from "@savalet/contracts";
import { encodeLocalBatch, localEmbeddingUrl, unitDot } from "@savalet/contracts/embedding";
import { redactText } from "@savalet/policy-core";
import type { ToolLabel } from "./tool-ranking.ts";

const anchors = [
  "General conversation and everyday questions. 日常闲聊与一般问答。",
  "General-purpose utility. 通用工具，未说明具体用途。",
];
const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
const batch = 24;

type Vectors = Map<string, Float32Array>;
interface SavedVector { vector: Float32Array; expires: number }

/** Process-local LRU of label vectors. Never store a message, a query vector,
 * a descriptor, a capability, or a reversible key here. */
export class ToolVectorCache {
  private readonly items = new Map<string, SavedVector>();
  private bytes = 0;
  private readonly jobs = new Map<string, Promise<Vectors>>();
  private readonly abort = new AbortController();
  get pending() { return this.jobs.size; }
  get signal() { return this.abort.signal; }

  async close() {
    this.abort.abort();
    await Promise.allSettled(this.jobs.values());
    this.items.clear();
    this.bytes = 0;
  }

  fill(key: string, compute: () => Promise<Vectors>) {
    let job = this.jobs.get(key);
    if (!job) {
      job = compute().finally(() => this.jobs.delete(key));
      this.jobs.set(key, job);
    }
    return job;
  }

  get size() { return this.items.size; }

  get(key: string) {
    const item = this.items.get(key);
    if (!item) return;
    this.items.delete(key);
    if (Date.now() >= item.expires) {
      this.bytes -= item.vector.byteLength;
      return;
    }
    this.items.set(key, item);
    return item.vector;
  }

  put(key: string, vector: Float32Array) {
    const old = this.items.get(key);
    if (old) this.bytes -= old.vector.byteLength;
    this.items.delete(key);
    this.items.set(key, { vector, expires: Date.now() + 30 * 60_000 });
    this.bytes += vector.byteLength;
    while (this.items.size > 4096 || this.bytes > 8 * 1024 * 1024) {
      const first = this.items.keys().next().value!;
      this.bytes -= this.items.get(first)!.vector.byteLength;
      this.items.delete(first);
    }
  }
}

export interface ToolDiscoveryOptions {
  owner: string;
  endpoint: SqliteEmbeddingEndpoint;
  cache?: ToolVectorCache;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  fetchImpl?: typeof fetch;
  /** Labels only. No names, workspace information or task text. */
  startIndex?: () => {
    progress(done: number, total: number, unit: "items"): void;
    finish(outcome: "completed" | "discard"): void;
  };
}

function plain(text: string) {
  return redactText(text, { path_label: " ", secret_label: " " })
    .replace(/\S+/gu, token => /[\\/@]/.test(token) ? " " : token)
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
}

/** Segment only the current request. Keep the full intent and its qualifiers
 * as well as separate subgoals. This text is never a tool argument. */
function requestText(text: string) {
  return plain(text.replace(/```[\s\S]*?(?:```|$)/g, " ")).slice(0, 1800);
}

function probes(text: string, model: string) {
  const clean = requestText(text);
  if (!/[\p{L}\p{N}]/u.test(clean)) return [];
  const parts = clean.split(/(?:[。；;？！!?]|\b(?:then|and also|as well as|afterwards)\b|(?:同时|随后|然后|另外|接着|并且))/iu)
    .map(s => s.trim()).filter(s => s.length >= 5);
  const selected = parts.length >= 2 ? [clean, parts[0]!, parts.at(-1)!] : [clean];
  const prefix = /(?:^|\/)qwen3-embedding(?:$|[:-])/i.test(model.trim())
    ? "Instruct: Given a user request, retrieve the tool or skill most useful for completing it.\nQuery: " : "";
  // A task instruction helps describe an action but can swamp the topic
  // in dense catalogs. Also encode the literal request in the same batch.
  return [...new Set([...selected.map(s => prefix + s), clean])].map(s => s.replace(/[\uD800-\uDBFF]$/, ""));
}

// Raw cosine alone often picks the nearest tool for a greeting. Compare with
// neutral labels in the same space and require contrast within large catalogs.
// Do not threshold away the lexical path, even for a high confidence match.
function affinity(queries: Float32Array[], docs: Float32Array[], names: string[]) {
  const best = new Map<string, number>();
  const count = names.length;
  for (const query of queries) {
    const scores = docs.map(v => unitDot(query, v));
    const neutral = Math.max(...scores.splice(count));
    const mean = scores.reduce((acc, s) => acc + s, 0) / count;
    const dev = Math.sqrt(scores.reduce((acc, s) => acc + (s - mean) ** 2, 0) / count);
    const floor = Math.max(neutral + 0.08, count >= 6 ? mean + Math.max(0.065, dev) : -1);
    const top = scores.reduce((peak, value) => Math.max(peak, value), -1);
    if (top < floor) continue;
    for (let i = 0; i < count; i++) {
      if (scores[i]! < floor) continue;
      const margin = scores[i]! - neutral;
      const lift = scores[i]! - mean;
      const strength = margin * 3 + (count >= 6 ? lift : 0);
      // A subgoal can be decisive in its own view yet have a lower raw
      // cosine than many generic matches in the full-message view.
      const relative = (scores[i]! - floor) / Math.max(top - floor, 1e-5);
      const weight = (relative + 1 - 0.8 * Math.exp(-strength)) / 2;
      best.set(names[i]!, Math.max(best.get(names[i]!) ?? 0, weight));
    }
  }
  return best;
}

/** One per owner turn, passed only already-authorized labels. No tool code,
 * model call for generation, tool output or prior messages are involved. */
export class ToolDiscovery {
  private readonly options: ToolDiscoveryOptions;
  private readonly cache: ToolVectorCache;
  private readonly space: string;
  private readonly queries = new Map<string, Promise<Float32Array[]>>();

  constructor(options: ToolDiscoveryOptions) {
    this.options = { ...options, endpoint: { ...options.endpoint } };
    this.cache = options.cache ?? new ToolVectorCache();
    const { url, model, dimensions, weights_revision } = options.endpoint;
    this.space = digest(JSON.stringify([options.owner, url, model, dimensions, ...(weights_revision ? [weights_revision] : [])]));
  }

  /** A substring of a URL, key or code block isn't a separate user request. */
  includesPhrase(request: string, phrase: string) {
    return !!phrase.trim() && request.includes(phrase) && requestText(request).includes(phrase);
  }

  async score(text: string, entries: readonly ToolLabel[], active: () => boolean = () => true,
      options?: { descriptionOnly?: boolean }) {
    const { owner, endpoint, isCurrent, fetchImpl = fetch, startIndex } = this.options;
    const signal = this.options.signal ? AbortSignal.any([this.options.signal, this.cache.signal]) : this.cache.signal;
    const allowed = () => !signal?.aborted && (!isCurrent || isCurrent()) && active();
    try {
      if (!entries.length || !owner || !localEmbeddingUrl(endpoint) || !allowed()) return;
      const requests = probes(text, endpoint.model);
      if (!requests.length) return;
      const timeout = Math.min(1500, Math.max(50, endpoint.timeout_ms || 1200));
      const task = { deadline: Date.now() + timeout };
      const encode = (input: string[], budget = task) => encodeLocalBatch(endpoint, input, (url, options) => {
        if (!allowed()) throw new Error("tool catalog changed");
        return fetchImpl(url, options);
      }, signal, budget);
      // Service aliases are local routing IDs. A reader installed on many
      // servers should have the same meaning and share one cached vector.
      const labels = entries.map(row => {
        const purpose = plain(row.description.slice(0, 768));
        if (!purpose) return plain(row.name);
        return options?.descriptionOnly ? purpose : purpose + " (" + plain(row.name) + ")";
      });
      const docs = [...labels, ...anchors];
      const ids = docs.map(s => digest(this.space + s));
      const vectors = new Map<string, Float32Array>();
      const missing = new Map<string, string>();
      ids.forEach((id, i) => {
        const saved = this.cache.get(id);
        if (saved) vectors.set(id, saved);
        else missing.set(id, docs[i]!);
      });
      // Multiple catalogs generally share one request embedding. Keep a small
      // turn-local memo, independent of the label cache.
      const key = digest(JSON.stringify(requests));
      let embedding = this.queries.get(key);
      if (!embedding) {
        embedding = encode(requests);
        this.queries.set(key, embedding);
        if (this.queries.size > 4) this.queries.delete(this.queries.keys().next().value!);
        void embedding.catch(() => this.queries.delete(key));
      }
      const queries = await embedding;
      if (missing.size && allowed()) {
        // One fill per authorized catalog, even with concurrent windows.
        // Only the descriptions may keep warming after this foreground wait.
        const id = digest(ids.join("|"));
        const background = !!this.options.cache && missing.size > batch;
        const fill = this.cache.fill(id, async () => {
          const activity = background ? startIndex?.() : undefined;
          let complete = false;
          const pending = [...missing];
          const end = background ? Date.now() + 45_000 : task.deadline;
          try {
            activity?.progress(0, pending.length, "items");
            for (let offset = 0; offset < pending.length; offset += batch) {
              if (!allowed()) throw new Error("tool catalog changed");
              const group = pending.slice(offset, offset + batch);
              const values = await encode(group.map(([, s]) => s), {
                ...task, deadline: Math.min(end, Date.now() + timeout),
              });
              if (!allowed() || values.some(v => v.length !== queries[0]!.length)) throw new Error("catalog invalidated");
              group.forEach(([key], j) => {
                this.cache.put(key, values[j]!);
                vectors.set(key, values[j]!);
              });
              activity?.progress(offset + group.length, pending.length, "items");
            }
            complete = true;
            return vectors;
          } finally {
            activity?.finish(complete ? "completed" : "discard");
          }
        });
        const timer = new AbortController();
        try {
          const wait = Math.min(task.deadline - Date.now(), background ? 700 : timeout);
          const ready = await Promise.race([fill, delay(Math.max(0, wait), undefined, {
            signal: AbortSignal.any([timer.signal, signal]),
          })]);
          if (!ready) return;
          for (const key of missing.keys()) vectors.set(key, ready.get(key)!);
        } finally {
          timer.abort();
        }
      }
      // Rank either the whole authorized catalog or none of it. A partial
      // fill would systematically prefer tools near the start of the list.
      if (!allowed() || Date.now() > task.deadline) return;
      return affinity(queries, ids.map(id => vectors.get(id)!), entries.map(row => row.name));
    } catch {
      return;
    }
  }
}
