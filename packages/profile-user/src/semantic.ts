import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import type { SqliteEmbeddingEndpoint, UserProfileEntry } from "@savalet/contracts";
import { embeddingQuotaError, prepareEmbeddingInput, validDimensions, validEmbedding } from "@savalet/contracts/embedding";
import { redactText } from "@savalet/policy-core";
import { activityTopic, products, requestSituation, teachingSubject, type PreferenceCondition, type RequestSituation } from "./preference-condition.ts";

/** Private preferences never use the cloud model or an API key. Scope and
 * lifecycle checks happen before this module sees any candidates. */
export interface SemanticMatch {
  similarity: number;
  margin: number;
  vector: Float32Array;
  /** Only present when classifying a named topic with a task-aware model. */
  subjectMargin?: number;
  classification?: { score: number; margin: number; disciplineMargin?: number };
  audienceConfirmed?: boolean;
  rawSimilarity?: number;
  sourceSimilarity?: number;
  equivalentTask?: { score: number; margin: number };
  taskEvidence?: { score: number; margin: number; lead: number };
  differentProduct?: boolean;
  sameProduct?: boolean;
  interestTopic?: number;
}
const MAX_ROWS = 32;
const MAX_CACHE = 512;
const cache = new Map<string, Float32Array>();
const background = "一般对话、无特定要求的日常问答。";
const unrelated = "查找文件、整理资料、照原文摘录或转换格式。";

// Scope the query and the latency budget to a single lookup. Identical query
// encodings are reused between stages. Instruction-aware models may need a
// different prompt for each stage but never get a second timeout budget.
// Only reusable, owner-specific descriptors go into the global vector cache.
const tasks = new WeakMap<SqliteEmbeddingEndpoint, {
  digest?: string; vector?: Float32Array; deadline?: number; failed?: boolean; nativeDimensions?: number;
}>();

export function forProfileTask(endpoint?: SqliteEmbeddingEndpoint | null): SqliteEmbeddingEndpoint | null {
  if (!endpoint || endpoint.api_key) return null;
  const task = { ...endpoint };
  tasks.set(task, {});
  return task;
}

function unit(row: number[]): Float32Array {
  const norm = Math.sqrt(row.reduce((acc, n) => acc + n * n, 0));
  if (!norm || !Number.isFinite(norm)) throw new Error("invalid vector");
  return Float32Array.from(row, n => n / norm);
}
export function similarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new Error("mixed vector dimensions");
  let score = 0;
  for (let i = 0; i < a.length; i++) score += a[i]! * b[i]!;
  return score;
}

export function localEmbeddingUrl(endpoint: SqliteEmbeddingEndpoint): URL | undefined {
  if (endpoint.api_key || !URL.canParse(endpoint.url)) return;
  const url = new URL(endpoint.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !(url.hostname === "localhost" || url.hostname === "[::1]" ||
        (isIPv4(url.hostname) && url.hostname.startsWith("127."))) ||
      !/\/(?:embeddings|api\/embed)\/?$/i.test(url.pathname)) return;
  return url;
}

async function responseText(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      void reader.cancel().catch(() => {});
      throw new Error("oversize embedding response");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function encode(endpoint: SqliteEmbeddingEndpoint, input: string[], fetchImpl: typeof fetch, cancel?: AbortSignal): Promise<Float32Array[]> {
  const url = localEmbeddingUrl(endpoint);
  if (!url || endpoint.dimensions !== undefined && !validDimensions(endpoint.dimensions)) throw new Error("invalid local embedding endpoint");
  const task = tasks.get(endpoint);
  const now = Date.now();
  const deadline = task?.deadline ?? now + Math.min(1500, Math.max(50, endpoint.timeout_ms || 1200));
  if (task) task.deadline = deadline;
  if (deadline <= now) throw new Error("embedding deadline reached");
  const timeout = AbortSignal.timeout(deadline - now);
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
  const post = (dimensions?: number) => {
    if (Date.now() >= deadline) throw new Error("embedding deadline reached");
    signal.throwIfAborted();
    return fetchImpl(url, {
      method: "POST", redirect: "error", signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: endpoint.model, input, dimensions }),
    });
  };
  let expected = task?.nativeDimensions ?? endpoint.dimensions;
  const requested = !task?.nativeDimensions && /\/embeddings\/?$/iu.test(url.pathname) ? endpoint.dimensions : undefined;
  let response = await post(requested);
  // Some OpenAI-compatible local servers only expose their native size.
  // Both attempts and any later stage of this task share one deadline.
  if (requested && (response.status === 400 || response.status === 422) &&
      !embeddingQuotaError(await responseText(response, 8192))) {
    response = await post();
    expected = undefined;
  }
  if (!response.ok) throw new Error("embedding unavailable");
  const body = JSON.parse(await responseText(response, 8 * 1024 * 1024));
  const indexed = Array.isArray(body?.data) && body.data.some((item: { index?: number }) => item?.index !== undefined);
  const rows = body?.embeddings ?? body?.data?.slice().sort(
    (a: { index: number }, b: { index: number }) => a.index - b.index,
  ).map((item: { index?: number; embedding: unknown }, index: number) =>
    !indexed || item.index === index ? item.embedding : null);
  if (!Array.isArray(rows) || rows.length !== input.length ||
      !rows.every(row => validEmbedding(row, expected ?? rows[0]?.length))) throw new Error("invalid embedding");
  if (task && requested && expected === undefined) task.nativeDimensions = rows[0]!.length;
  return rows.map(unit);
}

/** Private history is never inserted into the cache of approved profile entries. */
export function encodeHistory(endpoint: SqliteEmbeddingEndpoint, input: string[], signal?: AbortSignal,
    authorized?: () => boolean) {
  if (!input.length || input.length > MAX_ROWS || input.some(text => !text || text.length > 320)) {
    throw new Error("invalid history batch");
  }
  return encode({ ...endpoint }, input, (url, init) => {
    // A server may reject dimensions and require a second, native-size POST.
    if (authorized && !authorized()) throw new Error("embedding permission changed");
    return fetch(url, init);
  }, signal);
}

/** Score approved descriptors against the query and the same neutral baselines
 * for both the scenario and the preference retrieval stages. */
export async function scoreProfileTargets(
  labels: readonly string[], prompt: string, userId: string, endpoint: SqliteEmbeddingEndpoint, fetchImpl = fetch,
): Promise<SemanticMatch[]> {
  return (await scoreBatch(labels, prompt, [], userId, endpoint, fetchImpl))[0] ?? [];
}

/** Only approved descriptors enter the owner-specific cache. Both the
 * complete question and its aspect probes are single-task inputs. */
export async function scorePreferenceQuestion(
  labels: string[], query: string, probes: string[], userId: string,
  endpoint: SqliteEmbeddingEndpoint, fetchImpl = fetch,
) {
  if (!userId || labels.length + probes.length > MAX_ROWS ||
      [query, ...labels, ...probes].some(s => !s || redactText(s) !== s)) return [];
  const prompt = "Instruct: Retrieve a personal preference answering the question, on the exact aspect requested.\nQuery: " + query;
  const inputs = probes.map(p => "Instruct: Retrieve a suitable answer to this question about a personal preference.\nQuery: " + p);
  return scoreBatch(labels, prompt, inputs, userId, endpoint, fetchImpl);
}

// Local comparisons of individual parts of the request share the same
// bounded batch. Never store these temporary inputs in the descriptor cache.
async function scoreBatch(
  labels: readonly string[], prompt: string, probes: string[], userId: string, endpoint: SqliteEmbeddingEndpoint, fetchImpl: typeof fetch,
): Promise<SemanticMatch[][]> {
  const task = tasks.get(endpoint);
  if (!labels.length || !prompt.trim() || endpoint.api_key || task?.failed) return [];
  const texts = [...new Set([background, unrelated, ...labels])];
  // A catalog larger than the entire cache could never finish warming.
  // Retain deterministic lexical routing instead of re-encoding in a loop.
  const capacity = MAX_ROWS + 2 - probes.length;
  if (texts.length > MAX_CACHE || (!userId && texts.length > capacity)) return [];
  const key = (text: string) => createHash("sha256").update(JSON.stringify([
    userId, endpoint.url, endpoint.model, endpoint.dimensions, text,
  ])).digest("hex");
  const vectors = new Map<string, Float32Array>();
  const keys = new Map<string, string>();
  if (userId && !task?.nativeDimensions) for (const text of texts) {
    const id = key(text);
    keys.set(text, id);
    const vector = cache.get(id);
    if (vector) vectors.set(text, vector);
  }
  // Warm large catalogs incrementally. Never pick a winner from a partial set.
  const missing = texts.filter(text => !vectors.has(text)).slice(0, capacity);
  const digest = key(prompt);
  let q = task?.digest === digest ? task.vector : undefined;
  let transient: Float32Array[] = [];
  if (!q || missing.length || probes.length) {
    try {
      const fresh = await encode(endpoint, [...(q ? [] : [prompt]), ...missing, ...probes], fetchImpl);
      q ??= fresh.shift();
      if (!q) return [];
      const width = q.length;
      if (fresh.some(row => row.length !== width) || [...vectors.values()].some(row => row.length !== width))
        throw new Error("mixed vector dimensions");
      if (task) {
        task.digest = digest;
        task.vector = q;
      }
      missing.forEach((text, i) => vectors.set(text, fresh[i]!));
      transient = fresh.slice(missing.length);
    } catch (error) {
      if (task) task.failed = true;
      throw error;
    }
  }
  // A fallback vector must never populate the configured-size cache.
  if (userId && !task?.nativeDimensions && (!endpoint.dimensions || q.length === endpoint.dimensions)) for (const [text, vector] of vectors) {
    const k = keys.get(text)!;
    cache.delete(k);
    cache.set(k, vector);
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value!);
  }
  if (vectors.size !== texts.length) return [];
  return [q, ...transient].map(input => {
    const reference = Math.max(similarity(input, vectors.get(background)!), similarity(input, vectors.get(unrelated)!));
    return labels.map(label => {
      const vector = vectors.get(label)!;
      const score = similarity(input, vector);
      return { similarity: score, margin: score - reference, vector };
    });
  });
}

// A shared topic can make even opposite roles look close. Require the
// names themselves to agree under a bidirectional synonym query, and keep
// a lead over different recipients. Only descriptors are reusable.
const synonym = (phrase: string) =>
  "Instruct: Retrieve the synonym or exact translation of the given phrase.\nQuery: " + phrase;

function audienceEquivalent(observed: string, expected: string, score: SemanticMatch, agreement?: number): boolean {
  if (score.margin < 0.19) return false;
  const chinese = /\p{Script=Han}/u.test(observed);
  const bilingual = chinese !== /\p{Script=Han}/u.test(expected);
  if (score.similarity >= 0.91) return true;
  if (agreement === undefined) return score.similarity >= (bilingual ? 0.73 : 0.85);
  if (bilingual) return score.similarity >= 0.61 && agreement >= 0.58;
  if (chinese) return score.similarity >= 0.70 && agreement >= 0.61;
  return score.similarity >= 0.79 && agreement >= 0.55;
}

type Pair = { expected: string; observed: string };

// Compare only short, aligned request fragments. One input per distinct
// fragment, one reusable descriptor per condition, no extra network call.
function comparePhrases(
  pairs: (Pair | undefined)[], labels: string[], probes: string[],
) {
  const expected = [...new Set(pairs.flatMap(p => p ? [p.expected] : []))];
  const observed = [...new Set(pairs.flatMap(p => p ? [p.observed] : []))];
  const target = labels.length, input = probes.length + 1;
  if (observed.length > 3 || new Set(labels).size + expected.length + probes.length + observed.length > MAX_ROWS) return;
  labels.push(...expected);
  probes.push(...observed);
  return (batch: SemanticMatch[][], pair: Pair) =>
    batch[input + observed.indexOf(pair.observed)]?.[target + expected.indexOf(pair.expected)];
}

/** Carry the authorized bindings into scoring. Parsing the raw text again
 * would lose arguments resolved across clauses and duplicate the rule pass. */
export interface ConditionTarget {
  entry: UserProfileEntry;
  condition?: PreferenceCondition;
  request?: RequestSituation;
  fragment?: string;
  match: "direct" | "possible" | "ordinary";
}

export async function matchConditions(
  candidates: readonly ConditionTarget[], query: string, endpoint: SqliteEmbeddingEndpoint, fetchImpl = fetch,
): Promise<Map<ConditionTarget, SemanticMatch>> {
  const result = new Map<ConditionTarget, SemanticMatch>();
  if (!candidates.length || !query.trim() || redactText(query) !== query) return result;
  const groups = Map.groupBy(candidates, row => row.fragment ?? query);
  const plans = [...groups].map(([part, rows]) => conditionPlan(rows, part, endpoint, result));
  // Several clauses share one bounded batch. Preserve the separation of
  // reusable descriptors and one-shot request fragments even on a text hit.
  const labels = [...new Set(plans.flatMap(plan => plan.labels))];
  const inputs = [...new Set(plans.flatMap(plan => [plan.prompt, ...plan.probes]))];
  if (inputs.length > MAX_ROWS || [...labels, ...inputs].some(s => !s || redactText(s) !== s)) return result;
  const scores = await scoreBatch(labels, inputs[0]!, inputs.slice(1), candidates[0]!.entry.user_id, endpoint, fetchImpl);
  if (scores.length !== inputs.length) return result;
  const columns = new Map(labels.map((label, i) => [label, i]));
  for (const plan of plans) {
    const indices = plan.labels.map(label => columns.get(label)!);
    const batch = [plan.prompt, ...plan.probes].map(input => {
      const row = scores[inputs.indexOf(input)]!;
      return indices.map(i => ({ ...row[i]! }));
    });
    plan.evaluate(batch);
  }
  return result;
}

function conditionPlan(
  rows: readonly ConditionTarget[], query: string, endpoint: SqliteEmbeddingEndpoint,
  result: Map<ConditionTarget, SemanticMatch>,
) {
  const fullQuery = query.trim().slice(0, 1200);
  const request = rows.find(row => row.request)?.request ?? requestSituation(query);
  const candidates = rows.map(row => row.entry);
  const conditions = rows.map(row => row.condition);
  const task = request.source || request.audience && conditions.some(c => c?.audience) ? request.task.slice(0, 1200) : fullQuery;
  const instruction = (purpose: string, input = task) => "Instruct: " + purpose + "\nQuery: " + input;
  const targets = candidates.map((entry, i) => {
    const cue = conditions[i];
    if (cue?.teaching) return teachingSubject(cue.teaching);
    if (cue) return cue.task.replace(/^(?:撰写|编写|起草|草拟)/u, "写");
    if (entry.category === "interest") return entry.value.trim().slice(0, 280);
    return [entry.label, entry.value].filter(Boolean).join(" ").slice(0, 280);
  });
  const qwen = /(?:^|\/)qwen3-embedding(?:$|[:-])/i.test(endpoint.model.trim());
  const needsEvidence = rows.map(row => row.match === "possible");
  // An unrelated candidate must not change the instruction or controls
  // used for another category. Encode only the query views actually needed.
  const classify = qwen && conditions.some((c, i) => c?.teaching && needsEvidence[i]);
  const interests = candidates.filter(c => c.category === "interest").length;
  const compareInterests = qwen && interests > 1;
  const interestPrompt = compareInterests
    ? instruction("Identify the specific topic, activity or field of this question.", fullQuery)
    : prepareEmbeddingInput(fullQuery, "query", endpoint.model);
  const subjectPrompt = instruction("Identify the academic discipline or topic required to understand the user question, matching it to a relevant subject.");
  const workflows = candidates.some((c, i) => c.category !== "interest" && !conditions[i]?.teaching);
  const prompt = workflows || !(classify || interests) ? prepareEmbeddingInput(task, "query", endpoint.model)
    : classify ? subjectPrompt : interestPrompt;
  const roles = qwen && request.roleText ? [...new Set(conditions.flatMap(c => c?.roleText ? [c.roleText] : []))] : [];
  const probes: string[] = [];
  const subjectIndex = classify && subjectPrompt !== prompt ? probes.push(subjectPrompt) : 0;
  const interestIndex = interests && interestPrompt !== prompt ? probes.push(interestPrompt) : 0;
  const personalIndex = compareInterests ? probes.push(instruction(
    "Given a user question, retrieve a personal fact about the user that could help answer their question.", fullQuery)) : -1;
  const compareRole = request.roleText && roles.some(r => r !== request.roleText);
  const roleIndex = compareRole ? probes.push(request.roleText!) : -1;
  const chinese = (s: string) => /\p{Script=Han}/u.test(s);
  const activities = conditions.map((c, i) => qwen && needsEvidence[i] && !c?.teaching ? c : undefined);
  const crossLanguage = activities.map(c => c && chinese(c.task) !== chinese(task));
  const bilingual = crossLanguage.some(Boolean);
  const taskCount = new Set(targets.filter((_, i) => activities[i])).size;
  const compareRaw = taskCount > 0 && (taskCount === 1 || request.source.length >= 2 || bilingual);
  const rawIndex = compareRaw ? probes.push(task) : -1;
  const sourceIndex = compareRaw && request.source.length >= 2 ? probes.push(request.source) : -1;
  const equivalentIndex = bilingual ? probes.push(instruction("Retrieve the equivalent task description in another language.")) : -1;
  const lesson = classify && !!request.audience;
  const topicIndex = classify ? probes.push(instruction(lesson
    ? "Identify the school subject or academic discipline of the following lesson."
    : "Given a question, classify the academic subject needed to answer it.")) : -1;
  const labels = [...targets, ...(compareRole ? roles : [])];
  const reverseOffset = labels.length;
  const aliasIndex = compareRole && new Set(labels).size + roles.length + probes.length + 1 + Number(classify) <= MAX_ROWS
    ? probes.push(synonym(request.roleText!)) : -1;
  if (aliasIndex >= 0) labels.push(...roles.map(synonym));
  const subjectControl = classify ? labels.push("原理、概念与知识点。") - 1 : -1;
  const disciplineControl = lesson ? labels.push("学科") - 1 : -1;
  // Compare uncertain activities with two alternatives derived solely from
  // their approved topic. Keep optional contrasts within one complete batch.
  const topics = activities.map((c, i) => c && !crossLanguage[i] ? activityTopic(c.task) : undefined);
  const distinctTopics = [...new Set(topics.filter((t): t is string => !!t))];
  const items = activities.map(c => c && products(c, request));
  const headScore = comparePhrases(items.map(p => p?.heads), labels, probes);
  const productScore = comparePhrases(items.map(p => p?.phrase), labels, probes);
  const referenceOffset = labels.length;
  const compareTopics = distinctTopics.length && new Set(labels).size + probes.length + 1 + 2 * distinctTopics.length <= MAX_ROWS;
  const intentIndex = compareTopics ? probes.push(instruction(
    "Identify the task requested by the user. Find a matching action and intended output.")) : -1;
  if (compareTopics) for (const topic of distinctTopics) labels.push("关于" + topic + "的问题", "查找已有的" + topic);
  return { labels, prompt, probes, evaluate };

  function evaluate(batch: SemanticMatch[][]) {
    const matches = batch[0]!;
    const baseline = batch[subjectIndex]![subjectControl];
    const roleScores = batch[roleIndex]?.slice(targets.length, targets.length + roles.length);
    const confirmed = new Set<string>();
    if (request.roleText && roleScores) {
      // A related role can be a strong topical neighbour while failing the
      // independent synonym check. Only plausible aliases compete for a lead.
      const aliases = roleScores.flatMap((score, i) => {
        const agreement = aliasIndex < 0 ? undefined : (
          batch[aliasIndex]![targets.length + i]!.similarity + batch[roleIndex]![reverseOffset + i]!.similarity
        ) / 2;
        return audienceEquivalent(request.roleText!, roles[i]!, score, agreement) ? [{ name: roles[i]!, score }] : [];
      }).sort((a, b) => b.score.similarity - a.score.similarity);
      const best = aliases[0]?.score;
      if (best) {
        const near = (score: SemanticMatch) => score === best || similarity(score.vector, best.vector) >= 0.91;
        const other = aliases.find(r => !near(r.score))?.score.similarity ?? 0;
        for (const { name, score } of aliases) if (near(score) && score.similarity - other >= 0.07) confirmed.add(name);
      }
    }
    candidates.forEach((candidate, i) => {
      if (candidate.category === "interest") {
        const interest = batch[interestIndex]![i]!;
        const topic = batch[personalIndex]?.[i];
        if (topic) interest.interestTopic = topic.similarity;
        result.set(rows[i]!, interest);
        return;
      }
      const cue = conditions[i];
      const match = cue?.teaching ? batch[subjectIndex]![i]! : matches[i]!;
      if (baseline && cue?.teaching) match.subjectMargin = match.similarity - baseline.similarity;
      const classification = batch[topicIndex]?.[i];
      if (classification && cue?.teaching) {
        match.classification = { score: classification.similarity, margin: classification.margin };
        const control = batch[topicIndex]?.[disciplineControl];
        if (control) match.classification.disciplineMargin = classification.similarity - control.similarity;
      }
      if (cue?.roleText) match.audienceConfirmed = confirmed.has(cue.roleText);
      const raw = batch[rawIndex]?.[i];
      if (raw) match.rawSimilarity = raw.similarity;
      const source = batch[sourceIndex]?.[i];
      if (source) match.sourceSimilarity = source.similarity;
      const equivalent = batch[equivalentIndex]?.[i];
      if (equivalent && crossLanguage[i]) match.equivalentTask = { score: equivalent.similarity, margin: equivalent.margin };
      const item = items[i];
      if (item) {
        const phrase = productScore?.(batch, item.phrase);
        const head = item.heads && headScore?.(batch, item.heads);
        // An identical task verb or wrapper can inflate scores for unrelated
        // products. Compare the complete arguments directly. An overlapping
        // noun phrase also needs agreement on the remaining words.
        // A plan or a retrospective can describe an event in full or
        // refer to just one phase. Keep the independent action comparison.
        const event = cue?.operation?.family === "plan" && request.operation?.family === "plan" ||
          cue?.operation?.word === "复盘" && request.operation?.word === "复盘";
        if (phrase && phrase.margin >= 0.10) {
          const sameScript = chinese(item.phrase.expected) === chinese(item.phrase.observed);
          match.sameProduct = phrase.similarity >= (sameScript ? 0.79 : 0.73);
          // A translation has a lower similarity even for the right
          // product. Require basic relevance before the translation check.
          match.differentProduct = !event && phrase.similarity < (sameScript ? 0.70 : 0.58);
        }
        if (phrase && equivalent && crossLanguage[i] && !event && !item.heads &&
            chinese(item.phrase.expected) !== chinese(item.phrase.observed)) {
          // A nominalized action such as "a review of X" needs support
          // from the whole task as well as the name of its product.
          if ((cue?.operation?.product || request.operation?.product) && phrase.similarity >= 0.58 &&
              equivalent.similarity >= 0.65 && equivalent.margin >= 0.10 && (raw?.similarity ?? 0) >= 0.61) match.sameProduct = true;
          if (phrase.margin >= 0.10 && phrase.similarity < 0.61 && equivalent.similarity < 0.65) match.differentProduct = true;
        }
        if (item.heads) {
          // An isolated noun can look generic next to a full-sentence
          // baseline. Combine it with the whole phrase, which preserves
          // both the common context and the distinguishing words.
          // When a task noun might itself describe an action, a shared
          // topic cannot disambiguate the two products. Require the same
          // agreement on the noun itself as on a complete product name.
          const nominal = cue?.operation?.product || request.operation?.product;
          const balanced = phrase && head && phrase.margin >= 0.10 && head.similarity >= (nominal ? 0.79 : 0.62) &&
            (2 * phrase.similarity + head.similarity) / 3 >= 0.79;
          const supported = balanced ||
            request.operation?.family === "plan" && match.sameProduct && head && head.similarity >= 0.62 && head.margin >= 0.19;
          match.sameProduct = !!supported;
          match.differentProduct = !supported && (!head || head.margin < 0.19 || head.similarity < 0.70 ||
            !!phrase && phrase.margin >= 0.10 && phrase.similarity >= 0.79);
        }
      }
      const topic = topics[i];
      const intent = batch[intentIndex];
      if (topic && intent) {
        const at = referenceOffset + 2 * distinctTopics.indexOf(topic);
        const control = Math.max(intent[at]!.similarity, intent[at + 1]!.similarity);
        const evidence = intent[i]!;
        match.taskEvidence = { score: evidence.similarity, margin: evidence.margin, lead: evidence.similarity - control };
      }
      result.set(rows[i]!, match);
    });
  }
}
