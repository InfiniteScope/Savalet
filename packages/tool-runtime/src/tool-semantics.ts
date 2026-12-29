import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { SqliteEmbeddingEndpoint } from "@savalet/contracts";
import { encodeLocalBatch, localEmbeddingUrl, MAX_EMBEDDING_DIMENSIONS, unitDot } from "@savalet/contracts/embedding";
import { redactText } from "@savalet/policy-core";
import type { ToolLabel } from "./tool-ranking.ts";

const anchors = [
  "General conversation and everyday questions. 日常闲聊与一般问答。",
  "General-purpose utility. 通用工具，未说明具体用途。",
];
const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
const batch = 24;
const labelBudget = 8 * 1024 * 1024;

type Vectors = Map<string, Float32Array>;
type Encoded = Float32Array | Int8Array;
interface SavedVector { vector: Encoded; expires: number }

// Keep the normal path lossless. For catalogs too large for the cache,
// quantize each label relative to its own peak, then restore unit length.
// Cold and hot scores use the same restored values. Queries stay Float32.
function compact(vector: Float32Array): Int8Array {
  let peak = 0;
  for (let i = 0; i < vector.length; i++) peak = Math.max(peak, Math.abs(vector[i]!));
  const packed = new Int8Array(vector.length);
  for (let i = 0; i < vector.length; i++) packed[i] = Math.round(127 * vector[i]! / peak);
  return packed;
}

function restore(vector: Encoded) {
  if (vector instanceof Float32Array) return vector;
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i]! ** 2;
  const unit = 1 / Math.sqrt(sum);
  const restored = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) restored[i] = unit * vector[i]!;
  return restored;
}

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

  get(key: string, pack = false) {
    const item = this.items.get(key);
    if (!item) return;
    this.items.delete(key);
    if (Date.now() >= item.expires) {
      this.bytes -= item.vector.byteLength;
      return;
    }
    // The catalog may have grown since a smaller menu warmed these labels.
    if (pack && item.vector instanceof Float32Array) {
      const vector = compact(item.vector);
      this.bytes -= item.vector.byteLength - vector.byteLength;
      item.vector = vector;
    }
    this.items.set(key, item);
    return restore(item.vector);
  }

  put(key: string, vector: Encoded) {
    const old = this.items.get(key);
    if (old) this.bytes -= old.vector.byteLength;
    this.items.delete(key);
    this.items.set(key, { vector, expires: Date.now() + 30 * 60_000 });
    this.bytes += vector.byteLength;
    // Allow for the two reference vectors at the maximum supported width.
    while (this.items.size > 4096 + anchors.length || this.bytes > labelBudget + anchors.length * MAX_EMBEDDING_DIMENSIONS) {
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

function sanitizedRequest(text: string) {
  return plain(text.replace(/```[\s\S]*?(?:```|$)/g, " "));
}

// Long requests often put instructions around a pasted document. Sample
// only after removing sensitive material. Keep the same total ranking
// budget and separate discontinuous spans so they cannot form a phrase.
// The full message goes to the agent independently of this projection.
function rankingText(clean: string) {
  const limit = 1800;
  if (clean.length <= limit) return clean;
  const width = Math.floor((limit - 2) / 3);
  const last = clean.length - width;
  return [0, Math.floor(last / 2), last]
    .map(start => clean.slice(start, start + width).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, ""))
    .join("；");
}

function requestText(text: string) {
  return rankingText(sanitizedRequest(text));
}

const wordBreaks = new Intl.Segmenter("und", { granularity: "word" });
const ideographic = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

// Rephrasing a subgoal often adds a verb or swaps two words. Use those
// matches as pointers into the *sanitized user request*. The extra words,
// previous messages and tool results must never be sent to an encoder.
function focusPhrase(request: string, hint: string) {
  if (!hint.trim() || hint.length > 180) return;
  const safe = sanitizedRequest(request);
  if (safe.includes(hint) && request.includes(hint)) return hint;
  const clean = rankingText(safe);
  const lower = hint.toLowerCase();
  const words = new Set(Array.from(wordBreaks.segment(lower), s => s.segment));
  let best = "", weight = 0;
  for (const clause of clean.split(/[。；;？！!?，,、]/u)) {
    let start = -1, end = -1, score = 0;
    for (const part of wordBreaks.segment(clause)) {
      if (!part.isWordLike || !/\p{L}/u.test(part.segment)) continue;
      const word = part.segment.toLowerCase();
      const east = ideographic.test(word);
      if (east ? word.length < 2 || !lower.includes(word) : word.length < 3 || !words.has(word)) continue;
      if (start < 0 || part.index - end > 8 || part.index + part.segment.length - start > 180) {
        start = part.index;
        score = 0;
      }
      end = part.index + part.segment.length;
      score += word.length * (east ? 1.5 : 1);
      if (score >= 4 && score > weight) {
        const span = clause.slice(start, end);
        if (request.includes(span)) { best = span; weight = score; }
      }
    }
  }
  return best || undefined;
}

/** Adjacent requests compete unevenly in a single ranked list. Keep short
 * lists of numbers together, including when the surrounding text has more
 * than one sentence. The grouping budget is for ranking, never execution. */
export function toolAspects(text: string): string[] {
  const parts = requestText(text).split(/(?:[。；;？！!?]|\.(?=\s|$)|\b(?:then|and also|as well as|afterwards)\b|同时|随后|然后|另外|接着|并且)/iu)
    .map(s => s.trim()).filter(s => s.length >= 5 || (s.length >= 3 && ideographic.test(s)))
    .flatMap(sentence => {
      const clauses = sentence.split(/(?:，|、|,(?!\d)|\b(?:and|plus)\b|以及|并(?=[\p{Script=Han}]))/iu)
        .map(s => s.trim()).filter(s => (s.match(/\p{Script=Han}/gu)?.length ?? 0) >= 4 ||
          (s.match(/\p{L}{2,}/gu)?.length ?? 0) >= 3);
      return clauses.length < 2 ? [sentence] : clauses;
    });
  if (parts.length < 2) return [];
  const width = Math.ceil(parts.length / 8);
  const groups: string[] = [];
  for (let i = 0; i < parts.length; i += width) groups.push(parts.slice(i, i + width).join(" "));
  return [...new Set(groups)];
}

function probes(text: string, model: string, literalParts: boolean) {
  const clean = requestText(text);
  if (!/[\p{L}\p{N}]/u.test(clean)) return;
  const parts = toolAspects(text);
  const prefix = /(?:^|\/)qwen3-embedding(?:$|[:-])/i.test(model.trim())
    ? "Instruct: Given a user request, retrieve the tool or skill most useful for completing it.\nQuery: " : "";
  const inputs = [clean, ...parts].map(s => prefix + s);
  // A model instruction can swamp a narrow topic. Reuse the same batch
  // and combine the two readings of each part before choosing its leaders.
  const requests = [...new Set([...inputs, clean, ...(literalParts ? parts : [])])];
  const groups = requests.map(s => parts.findIndex(part => s === part || s === prefix + part));
  return { requests: requests.map(s => s.replace(/[\uD800-\uDBFF]$/, "")), groups };
}

type Leads = (related: string[], exploratory: string[]) => void;

// Below the normal match threshold, a cross-language label can still stand
// apart from the rest of the catalog. Accumulate ranks across *user* views,
// not raw cosines or votes from the model's repeated paraphrases. Never
// break a large tie by installation order. Used only for explicit browsing.
function addExploratoryRanks(pool: Map<string, number>, scores: number[], names: string[],
    mean: number, dev: number) {
  const threshold = Math.max(0.05, mean + Math.max(0.035, 1.5 * dev));
  const order = scores.flatMap((s, i) => s >= threshold ? [i] : []).sort((a, b) => scores[b]! - scores[a]!);
  const cutoff = order.length > 12 ? scores[order[12]!]! : -Infinity;
  let rank = 1;
  for (let k = 0; k < order.length && k < 12; k++) {
    const i = order[k]!;
    if (scores[i]! <= cutoff) break;
    if (k && scores[order[k - 1]!] !== scores[i]) rank = k + 1;
    const name = names[i]!;
    pool.set(name, (pool.get(name) ?? 0) + 1 / (8 + rank));
  }
}

// Raw cosine alone often picks the nearest tool for a greeting. Compare with
// neutral labels in the same space and require contrast within large catalogs.
// Do not threshold away the lexical path, even for a high confidence match.
type ViewScores = (views: readonly ReadonlyMap<string, number>[]) => void;
function affinity(queries: Float32Array[], docs: Float32Array[], names: string[],
    alternatives: Leads | undefined, groups: readonly number[], publish?: ViewScores) {
  const best = new Map<string, number>();
  const views: Map<string, number>[] = [];
  const count = names.length;
  const nearby: string[][] = [];
  const reserve = new Map<string, number>();
  for (const [view, query] of queries.entries()) {
    const group = groups[view] ?? -1;
    const focused = publish && group >= 0 ? views[group] ??= new Map<string,number>() : undefined;
    const scores = docs.map(v => unitDot(query, v));
    const neutral = Math.max(...scores.splice(count));
    const mean = scores.reduce((acc, s) => acc + s, 0) / count;
    const dev = Math.sqrt(scores.reduce((acc, s) => acc + (s - mean) ** 2, 0) / count);
    const floor = Math.max(neutral + 0.08, count >= 6 ? mean + Math.max(0.065, dev) : -1);
    const top = scores.reduce((peak, value) => Math.max(peak, value), -1);
    // For a user-initiated tool search, keep a separate set of leads that
    // stand out in a single subgoal. They are not evidence of a match and
    // never change the first-page scores. No additional embedding request.
    if (alternatives && count >= 16) {
      if (count >= 32) addExploratoryRanks(reserve, scores, names, mean, dev);
      const threshold = Math.max(neutral + 0.025, mean + Math.max(0.035, 1.5 * dev));
      if (top >= threshold) {
        const order = scores.flatMap((s, i) => s >= threshold ? [i] : [])
          .sort((a,b) => scores[b]! - scores[a]!);
        nearby.push(order.slice(0, 8).map(i => names[i]!));
      }
    }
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
      if (focused && weight >= 0.5) focused.set(names[i]!, Math.max(focused.get(names[i]!) ?? 0, weight));
    }
  }
  if (alternatives) {
    const leads = new Set<string>();
    for (let i = 0; i < 8; i++) for (const group of nearby) if (group[i]) leads.add(group[i]!);
    const exploratory = [...reserve].sort((a, b) => b[1] - a[1]).map(([name]) => name);
    alternatives([...leads], exploratory);
  }
  if (views.length) publish?.(views);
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
  focus(request: string, hint: string) {
    return focusPhrase(request, hint);
  }

  async score(text: string, entries: readonly ToolLabel[], active: () => boolean = () => true,
      options?: { descriptionOnly?: boolean; defer?: (read: () => ReadonlyMap<string, number> | undefined) => void;
        alternatives?: Leads; aspects?: ViewScores }) {
    const { owner, endpoint, isCurrent, fetchImpl = fetch, startIndex } = this.options;
    const signal = this.options.signal ? AbortSignal.any([this.options.signal, this.cache.signal]) : this.cache.signal;
    const allowed = () => !signal?.aborted && (!isCurrent || isCurrent()) && active();
    try {
      if (!entries.length || !owner || !localEmbeddingUrl(endpoint) || !allowed()) return;
      const plan = probes(text, endpoint.model, !!options?.aspects);
      if (!plan) return;
      const { requests, groups } = plan;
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
      if (!allowed()) return;
      // A compatible endpoint can fall back to its native dimension. A
      // changed native width must not reuse incompatible warm labels.
      const dimension = queries[0]!.length;
      const space = this.space + ":" + dimension + ":";
      const ids = docs.map(s => digest(space + s));
      const pack = new Set(ids).size * dimension * Float32Array.BYTES_PER_ELEMENT > labelBudget;
      const vectors = new Map<string, Float32Array>();
      const missing = new Map<string, string>();
      ids.forEach((id, i) => {
        if (vectors.has(id) || missing.has(id)) return;
        const saved = this.cache.get(id, pack);
        if (saved) vectors.set(id, saved);
        else missing.set(id, docs[i]!);
      });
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
                const value = pack ? compact(values[j]!) : values[j]!;
                this.cache.put(key, value);
                vectors.set(key, restore(value));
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
          if (!ready) {
            // A slow initial fill can finish during model generation. Let
            // the turn check the complete cache on its next action. Never
            // block, start another job, or mutate a menu from a callback.
            if (background && options?.defer) {
              let complete = false;
              void fill.then(() => { complete = true; }, () => {});
              options.defer(() => {
                if (!complete) return;
                try {
                  if (!allowed()) return;
                  const warm = new Map<string, Float32Array>();
                  for (const id of ids) {
                    if (warm.has(id)) continue;
                    const row = this.cache.get(id);
                    if (!row) return;
                    warm.set(id, row);
                  }
                  return affinity(queries, ids.map(id => warm.get(id)!), entries.map(row => row.name),
                    options.alternatives, groups, options.aspects);
                } catch { return; }
              });
            }
            return;
          }
          for (const key of missing.keys()) vectors.set(key, ready.get(key)!);
        } finally {
          timer.abort();
        }
      }
      // Rank either the whole authorized catalog or none of it. A partial
      // fill would systematically prefer tools near the start of the list.
      if (!allowed() || Date.now() > task.deadline) return;
      return affinity(queries, ids.map(id => vectors.get(id)!), entries.map(row => row.name),
        options?.alternatives, groups, options?.aspects);
    } catch {
      return;
    }
  }
}
