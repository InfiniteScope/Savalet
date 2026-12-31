import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { RequestContext, SqliteEmbeddingEndpoint } from "@savalet/contracts";
import type { LlmGateway } from "@savalet/llm-gateway";
import { learningClients as clients, historySources, type HistorySource, isHistorySource, isLearningClient as isClient, type LearningClient as Client } from "@savalet/contracts/agent-clients";
import { evaluatePolicy, type AuditTrail } from "@savalet/policy-core";
import {
  behaviorDecision, behaviorProof, externalHistorySuggestions, historyDigest, historyWindow, prepareHistoryDrafts,
  reviewHistory, type ReviewMemory, type ReviewStats,
  type ConversationProfileSource, type UpsertProfileInput, type UserProfileService,
} from "@savalet/profile-user";
import { historyLocation } from "./agent-history-locations.mjs";
import { watchHistory } from "./agent-history-watch.ts";
import type { Activity, BackgroundTasks } from "./background-tasks.ts";
import { createReviewStore, type BehaviorScope } from "./agent-review-store.ts";
import { readText, writeAtomic } from "./transfer-snapshot.ts";

export const localSuggestions = externalHistorySuggestions;
type Timer = ReturnType<typeof setTimeout>;
type Changes = Map<Client, string[][] | undefined>;
const week = 7 * 86400000;
type Review = {
  mode: "light" | "hybrid" | "deep"; model_id: string; epoch: string; review_version?: 2;
  // Compact modes share extraction, not permission to review new questions.
  extraction_epoch?: string;
};
const extractionEpoch = (review: Review) => review.extraction_epoch ?? review.epoch;
// No version means the old, narrower history-only grant. Unknown versions
// must never acquire a new meaning during migration or downgrade.
function reviewMode(mode: unknown, version: unknown): mode is Review["mode"] {
  if (version === 2) return mode === "light" || mode === "hybrid" || mode === "deep";
  return version === undefined && (mode === "hybrid" || mode === "deep");
}
type Consent = { location_id?: string; source_epoch?: string; since: number; handled: string[]; review?: Review };
type Model = {
  route?: "simple" | "default" | "config" | "preference"; id: string; host: string; label: string; gateway: LlmGateway;
  behaviorEmbedding?: () => SqliteEmbeddingEndpoint | null;
};
type ReadStats = { sessions: number; messages: number; limited: boolean; invalid?: true; deferred?: number; distinct_messages?: number };
type Check = {
  checked: number; created: number; error?: "missing" | "unavailable";
  stats?: ReadStats; candidates?: number; unchanged?: boolean;
  model_error?: "unavailable" | "invalid" | "limited" | "rejected"; pending_messages?: number;
  last_added?: { at: number; count: number };
};
type Result = {
  client: Client; sessions?: ConversationProfileSource[]; fingerprint?: string;
  invalidated?: string[]; refusedTurns?: string[]; pendingTurns?: string[];
  earlierCutoff?: number; database?: string; emptyChats?: string[];
  stats?: ReadStats;
  error?: "missing" | "unavailable"; unchanged?: boolean;
};
type Options = {
  home: string; dataDir: string; now: () => number; enabled: () => boolean;
  context: () => RequestContext; audit: AuditTrail; service: UserProfileService;
  locationEnv?: Record<string, string | undefined>;
  hostWatch?: (clients: readonly string[]) => void;
  model?: () => Model | undefined;
  background?: BackgroundTasks;
  track: (job: Promise<unknown>) => void;
};

export function createAgentLearning(options: Options) {
  const file = join(options.dataDir, "agent-learning.json");
  const store = createReviewStore(options.dataDir, options.now);
  const flush = new Map<Client, Timer>();
  const deadlines = new WeakMap<Timer, number>();
  const ready = new Set<Client>();
  let controller: AbortController | undefined;
  const queryReviews = new Map<AbortController, { client: Client; modelId: string }>();
  function target() {
    try { return options.enabled() && !stopped ? options.model?.() : undefined; }
    catch { return undefined; }
  }
  function sameMode(client: Client, mode: unknown, modelId: unknown, reviewVersion: unknown) {
    const review = consent.get(client)?.review;
    return !review ? mode === undefined && modelId === undefined && reviewVersion === undefined :
      mode === review.mode && reviewVersion === review.review_version && modelId === review.model_id && modelId === target()?.id;
  }
  // This default never grants access. Keep it separate so changing it cannot
  // rewrite another workbench's grants, scan cursors or prompt hook permissions.
  const defaultsFile = join(options.dataDir, "agent-learning-defaults.json");
  function recentDefault() {
    if (!options.enabled() || !existsSync(defaultsFile)) return false;
    try { return JSON.parse(readText(defaultsFile, 1024))?.recent === true; }
    catch { return false; }
  }
  function saveDefault(recent: boolean) {
    mkdirSync(options.dataDir, { recursive: true });
    writeAtomic(defaultsFile, JSON.stringify({ recent }));
  }
  const consent = new Map<Client, Consent>();
  const fingerprints = new Map<Client, string>();
  const retryVectors = new Set<Client>();
  // Only names of reviewed clients travel over the supervisor pipe. For a
  // relocated client keep this workbench awake and watch its approved roots.
  const locations = new Map(historySources.map(id => [id, historyLocation(options.home, id, options.locationEnv ?? {})]));
  function readable(client: Client): client is HistorySource {
    if (!isHistorySource(client)) return false;
    const location = locations.get(client)!;
    return !location.invalid && consent.get(client)?.location_id === location.id;
  }
  // No endpoint, user id or source path is persisted. A new grant, owner,
  // source or either model makes the old sketches ineligible for reuse.
  function behaviorId(client: Client, state: Consent) {
    try {
      const model = target();
      if (!state.review || !readable(client) || !model || model.id !== state.review.model_id) return;
      const endpoint = model.behaviorEmbedding?.();
      if (!endpoint || endpoint.api_key) return;
      const viewer = options.context().viewer;
      if (viewer.role !== "owner") return;
      return historyDigest(JSON.stringify([client, viewer.user_id, state.location_id, state.source_epoch,
        extractionEpoch(state.review), model.id, endpoint.url, endpoint.model, endpoint.dimensions,
        ...(endpoint.weights_revision ? [endpoint.weights_revision] : [])]));
    } catch { return; }
  }
  function binding(client: Client, state: Consent, data?: Result): BehaviorScope | undefined {
    const id = behaviorId(client, state);
    if (!id) return;
    const scope: BehaviorScope = {
      id, generations: new Map(), proofs: new Map(), revoked: new Set([...(data?.invalidated ?? []), ...(data?.emptyChats ?? [])]),
      database: data?.database, before: data?.earlierCutoff,
    };
    for (const s of data?.sessions ?? []) {
      const chat = historyDigest(s.session_id);
      scope.generations.set(chat, s.history_identity);
      scope.proofs.set(chat, new Set());
    }
    return scope;
  }
  let recheckBinding: (() => void) | undefined;
  // Settings changes can happen while a worker is idle or a result is
  // waiting to acquire the profile lock. Invalidate both cases immediately.
  function settingsChanged() {
    if (queryReviews.size) {
      const id = target()?.id;
      for (const [request, grant] of queryReviews) if (grant.modelId !== id) request.abort();
    }
    if (!authorized()) return;
    recheckBinding?.();
    for (const [client, state] of consent) if (state.review) {
      try { store.load(client, extractionEpoch(state.review), binding(client, state)); }
      catch { /* rechecked on the next read, even when the transcript is unchanged */ }
    }
  }
  const readers = () => [...consent.keys()].filter(readable);
  const localWatch = (id: HistorySource) => !options.hostWatch || !!locations.get(id)?.id;
  const watches = new Map<Client, () => void>();
  const dirty: Changes = new Map();
  let batch: Timer | undefined;
  let idle: Timer | undefined;
  const results = new Map<Client, Check>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let worker: Worker | undefined;
  let running: Promise<void> | undefined;
  let version = 0;
  let stopped = false;
  let rerun = false;

  // Device-local permission is deliberately excluded from backup and import.
  function loadGrants(): Map<Client, Consent> | undefined {
    const grants = new Map<Client, Consent>();
    if (!existsSync(file)) return grants;
    try {
      const state = JSON.parse(readText(file, 128 * 1024));
      if (!state || typeof state !== "object" || Array.isArray(state)) return;
      for (const client of clients) {
        const item = state?.[client];
        if (Number.isSafeInteger(item?.since) && item.since > 0 && item.since <= options.now() &&
            Array.isArray(item.handled) && item.handled.every((s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s))) {
          const grant: Consent = { since: item.since, handled: item.handled.slice(-128) };
          if (isHistorySource(client) && typeof item.source_epoch === "string" && /^[0-9a-f-]{36}$/.test(item.source_epoch)) {
            grant.source_epoch = item.source_epoch;
          }
          if (item.location_id !== undefined) {
            if (typeof item.location_id !== "string" || !/^[a-f0-9]{64}$/.test(item.location_id)) continue;
            grant.location_id = item.location_id;
          }
          // Never combine conflicting grants, or treat a stripped version as
          // legacy approval for sharing the old, wider assistant context.
          const r = item.review_v2 !== undefined
            ? (item.review === undefined && item.review_v2?.review_version === 2 && item.review_v2)
            : (item.review?.review_version === undefined && item.review);
          if (r && isHistorySource(client) && reviewMode(r.mode, r.review_version) &&
              typeof r.model_id === "string" && /^[0-9a-f]{64}$/.test(r.model_id) &&
              typeof r.epoch === "string" && /^[0-9a-f-]{36}$/.test(r.epoch)) {
            grant.review = { mode: r.mode, model_id: r.model_id, epoch: r.epoch };
            if (r.review_version === 2) {
              grant.review.review_version = 2;
              if (typeof r.extraction_epoch === "string" && /^[0-9a-f-]{36}$/.test(r.extraction_epoch)) {
                grant.review.extraction_epoch = r.extraction_epoch;
              }
            }
          }
          grants.set(client, grant);
        }
      }
      return grants;
    } catch { return; }
  }
  if (options.enabled()) for (const [client, grant] of loadGrants() ?? []) consent.set(client, grant);
  function save() {
    mkdirSync(options.dataDir, { recursive: true });
    // An older installation only knows "review". On downgrade it must fall
    // back to local processing instead of sending a different set of messages.
    const grants = Object.fromEntries(Array.from(consent, ([client, grant]) => {
      const { review, ...local } = grant;
      return [client, review?.review_version === 2 ? { ...local, review_v2: review } : grant];
    }));
    writeAtomic(file, JSON.stringify(grants));
  }
  function releaseWorker() {
    clearTimeout(idle);
    if (worker) void worker.terminate();
    worker = undefined;
  }
  function cancel(changed?: readonly Client[]) {
    version++;
    for (const [request, grant] of queryReviews) if (!changed || changed.includes(grant.client)) request.abort();
    controller?.abort();
    for (const [client, handle] of flush) {
      clearTimeout(handle);
      fingerprints.delete(client);
    }
    for (const client of ready) fingerprints.delete(client);
    flush.clear();
    ready.clear();
    clearTimeout(timer);
    clearTimeout(batch);
    batch = timer = undefined;
    rerun = false;
    dirty.clear();
    releaseWorker();
    for (const stop of watches.values()) stop();
    watches.clear();
  }
  // A second workbench may revoke authorization while this one is running.
  // Never continue with stale grants or overwrite a newer opt-out.
  function refreshGrants() {
    const disk = loadGrants();
    const changed = clients.filter(client => consent.get(client)?.since !== disk?.get(client)?.since ||
      consent.get(client)?.location_id !== disk?.get(client)?.location_id ||
      consent.get(client)?.source_epoch !== disk?.get(client)?.source_epoch ||
      JSON.stringify(consent.get(client)?.review) !== JSON.stringify(disk?.get(client)?.review));
    if (!changed.length) {
      // Another process may have proposed drafts since the last read.
      for (const [client, grant] of disk ?? []) consent.get(client)!.handled = grant.handled;
      return disk ? "current" : "unavailable";
    }
    cancel(changed);
    consent.clear();
    for (const client of changed) {
      fingerprints.delete(client);
      results.delete(client);
    }
    if (disk) for (const [client, grant] of disk) consent.set(client, grant);
    // A change discovered inside collect() must invalidate that job first.
    // Resubscribe to untouched clients after the current stack unwinds.
    if (readers().length) queueMicrotask(start);
    else options.hostWatch?.([]);
    return disk ? "changed" : "unavailable";
  }
  function authorized() {
    return !stopped && options.enabled() && refreshGrants() === "current" && !!consent.size;
  }
  function scheduleReview(client: Client, delay = 45000) {
    const at = Date.now() + delay;
    const existing = flush.get(client);
    if (existing) {
      if ((deadlines.get(existing) ?? 0) <= at) return;
      clearTimeout(existing);
    }
    const handle = setTimeout(() => {
      flush.delete(client);
      ready.add(client);
      fingerprints.delete(client);
      notify(client);
    }, delay);
    handle.unref();
    deadlines.set(handle, at);
    flush.set(client, handle);
  }

  // Coalesce from the first event to avoid starving a continuously growing log.
  // Only locally produced file hints may reach the worker. Host signals carry an id.
  function notify(id: string, path?: string[][]) {
    if (!isHistorySource(id) || !readable(id) || stopped || !options.enabled() || !consent.has(id)) return;
    const prev = dirty.get(id);
    if (!path || (dirty.has(id) && !prev) || (prev?.length ?? 0) >= 16) dirty.set(id, undefined);
    else dirty.set(id, [...(prev ?? []), ...path]);
    if (!batch) {
      batch = setTimeout(() => {
        batch = undefined;
        if (!running) void scan(false, true);
      }, options.hostWatch ? 20 : 220);
      batch.unref();
    }
  }
  function attach() {
    for (const id of readers()) {
      if (!localWatch(id) || watches.has(id)) continue;
      const close = watchHistory(options.home, id, locations.get(id)!.roots!, path => notify(id, path && [path]), rescan => {
        watches.delete(id);
        if (rescan) notify(id);
      });
      if (close) watches.set(id, close);
    }
  }
  function checkSources(changes?: Changes, deep = false, task?: Activity) {
    const sources = [...consent].filter(([client]) => readable(client) && (!changes || changes.has(client)))
      .map(([client, state]) => ({ client, since: state.since, prior: ready.has(client) ? undefined : fingerprints.get(client), paths: changes?.get(client), deep: deep && client === "codex" }));
    task?.progress(0, sources.length, "clients");
    return new Promise<Map<Client, Result>>((resolve, reject) => {
      const messages = new Map<Client, Result>();
      clearTimeout(idle);
      const reuse = !!worker;
      const reader = worker ??= new Worker(new URL("./agent-learning-worker.mjs", import.meta.url), {
        workerData: { home: options.home, sources, reuse: true,
          locations: Object.fromEntries(readers().filter(id => locations.get(id)!.id)
            .map(id => [id, locations.get(id)!.roots])),
        }, resourceLimits: { maxOldGenerationSizeMb: 96 },
      });
      const timeout = setTimeout(() => { void reader.terminate(); }, deep ? 45000 : 6000);
      const fail = (err: Error) => { finish(false); reject(err); };
      const exit = () => { finish(false); resolve(messages); };
      const message = (value: Result & { done?: boolean }) => {
        if (value.done) { finish(true); resolve(messages); }
        else if (isClient(value.client)) {
          messages.set(value.client, value);
          task?.progress(messages.size, sources.length, "clients");
        }
      };
      function finish(keep: boolean) {
        clearTimeout(timeout);
        reader.off("message", message).off("error", fail).off("exit", exit);
        if (worker !== reader) return;
        if (keep) {
          idle = setTimeout(releaseWorker, 45000);
          idle.unref();
        } else worker = undefined;
      }
      reader.on("message", message).once("error", fail).once("exit", exit);
      if (!reuse) {
        reader.on("error", () => { if (worker === reader) worker = undefined; });
        reader.once("exit", () => { if (worker === reader) worker = undefined; });
      } else reader.postMessage(sources);
    });
  }
  async function collect(manual: boolean, changes?: Changes, deep = false) {
    const current = version;
    const valid = () => current === version && options.enabled() && !stopped;
    const now = options.now();
    const ctx = { ...options.context(), session_id: "mcp:local-history" };
    const access = evaluatePolicy(ctx, "profile.user.write", { scope: "global" });
    if (!valid() || !access.allowed || ctx.viewer.role !== "owner") return;
    if (!authorized()) return;
    attach();
    const guard = deep ? setInterval(() => {
      if (current === version) authorized();
    }, 500) : undefined;
    const read = options.background?.start("agent_learning");
    const records = await checkSources(changes, deep, read).catch(() => new Map<Client, Result>()).finally(() => clearInterval(guard));
    const incomplete = [...consent.keys()].some(client => readable(client) && (!changes || changes.has(client))
      && (!records.has(client) || records.get(client)?.error === "unavailable"));
    read?.finish(!valid() ? "discard" : incomplete ? "failed" : "completed");
    if (!valid() || !authorized()) return;
    for (const [client, state] of consent) {
      if (!valid()) return;
      if (!readable(client) || (changes && !changes.has(client))) continue;
      const data = records.get(client);
      const previous = results.get(client);
      const check: Check = { checked: now, created: 0, ...(previous?.last_added && { last_added: previous.last_added }) };
      const review = state.review;
      const scope = review ? binding(client, state, data) : undefined;
      if (review && (data?.unchanged || !data?.sessions || !data.fingerprint)) {
        try { store.load(client, extractionEpoch(review), scope); }
        catch { /* never use unreadable state */ }
      }
      if (data?.unchanged) {
        if (data.fingerprint) fingerprints.set(client, data.fingerprint);
        if (manual || !previous || previous.error) {
          results.set(client, { ...previous, ...check, unchanged: true });
        }
        continue;
      }
      if (!data?.sessions || !data.fingerprint) {
        fingerprints.delete(client);
        results.set(client, { ...check, ...(deep && previous?.stats && { stats: previous.stats }),
          error: data?.error ?? "unavailable" });
        continue;
      }
      try {
        let memory: ReviewMemory | undefined;
        const fallback = () => localSuggestions(data.sessions!, review ? "review-fallback" : "local").slice(-12);
        let candidates: ReturnType<typeof localSuggestions> = [];
        const authorizedTarget = () => {
          if (!valid() || !authorized() || !review) return;
          const current = target();
          return current?.id === review.model_id ? current : undefined;
        };
        let invalidated = false;
        recheckBinding = () => {
          if (scope && scope.id !== behaviorId(client, state)) {
            invalidated = true;
            controller?.abort();
          }
        };
        const canSend = () => !invalidated && !!authorizedTarget();
        if (review) {
          // Removal does not require a working model. Apply it before
          // coalescing the next batch, including a scan with no new text.
          const windowMode = review.review_version === 2 || review.mode === "deep" ? "deep" : "hybrid";
          const window = historyWindow(data.sessions, windowMode, undefined, scope ? row => !!behaviorDecision(row) : undefined);
          const blocked = new Set(data.invalidated);
          if (scope) {
            for (const chat of window.invalidated) scope.revoked.add(chat);
            for (const row of [...window.rows, ...window.localOnly]) scope.proofs.get(row.session)?.add(behaviorProof(row.sample.user));
          }
          const cached = store.load(client, extractionEpoch(review), scope);
          if ((blocked.size || window.invalidated.length) && valid() && authorized()) {
            const observations = cached.observations.filter(row => !blocked.has(row.chat) && window.retains(row));
            if (observations.length < cached.observations.length) {
              cached.observations = observations;
              store.save(client, extractionEpoch(review), cached, scope);
            }
          }
          if (manual || ready.has(client)) {
            ready.delete(client);
            clearTimeout(flush.get(client));
            flush.delete(client);
          } else {
            const seen = new Set(cached.seen);
            const fresh = window.rows.filter(r => !seen.has(r.fingerprint));
            const count = fresh.length;
            if (count > 0 && count < 15 && canSend()) {
              check.pending_messages = count;
              // Let isolated, explicit corrections settle without waiting for a
              // full batch. Keep the longer coalescing window for weak signals.
              const correction = fresh.some(row => /撤回|从今|今后|以后|不再|\b(?:from now on|no longer|scratch that)\b/i.test(row.sample.user));
              scheduleReview(client, correction ? 6000 : 45000);
            }
          }
          const model = authorizedTarget();
          if (!model) {
            check.model_error = "unavailable";
            candidates = fallback();
          }
          else if (!check.pending_messages) {
            clearTimeout(flush.get(client));
            flush.delete(client);
            const request = controller = new AbortController();
            const guard = setInterval(() => { if (!canSend()) request.abort(); }, 350);
            const task = options.background?.start("agent_review");
            let reviewed = false;
            try {
              const result = await reviewHistory(data.sessions, {
                mode: windowMode, ...(review.review_version === 2 && { preferenceMode: review.mode }),
                model: model.gateway, signal: request.signal, authorized: canSend,
                // Recheck the client grant, route and current vector setting at each stage.
                ...(scope && { behaviorEmbedding: () => authorizedTarget()?.behaviorEmbedding?.() }),
                // Complete this one-off long-read snapshot in place. Reopening
                // it automatically would exceed the normal reader's grant.
                maxBatches: deep ? 16 : 4,
                memory: cached, now, onUsage: stats => store.add(stats),
              });
              recheckBinding();
              if (invalidated && valid() && authorized()) store.load(client, extractionEpoch(review));
              if (!canSend() || request.signal.aborted) return;
              memory = result.memory;
              check.pending_messages = result.pending;
              check.model_error = result.error;
              reviewed = !result.error || result.error === "limited" || result.error === "rejected";
              if (result.error === "limited" && !deep) scheduleReview(client);
              if (!result.error || result.error === "limited" || result.error === "rejected") candidates = result.drafts;
              else candidates = [...result.drafts, ...fallback()];
            } finally {
              task?.finish(request.signal.aborted || !valid() ? "discard" : reviewed ? "completed" : "failed");
              clearInterval(guard);
              controller = undefined;
            }
          }
        } else candidates = fallback();
        if (!valid() || !authorized()) return;
        const canCommit = memory ? () => canSend() && (!scope || scope.id === behaviorId(client, state)) :
          () => valid() && authorized();
        check.stats = data.stats ?? {
          sessions: data.sessions.filter(s => s.turns.some(t => t.role === "user" && t.text)).length,
          messages: data.sessions.reduce((n, s) => n + s.turns.filter(t => t.role === "user" && t.text).length, 0),
          limited: false,
        };
        check.candidates = candidates.length;
        const known = new Set(state.handled);
        const issued = () => state.source_epoch ? store.loadDrafts(client, state.source_epoch) : [];
        const blocked = new Set(data.invalidated);
        const generations = new Map(data.sessions.map(s => [createHash("sha256").update(s.session_id).digest("hex"), s.history_identity]));
        const sameGeneration = (r: { chat: string; generation?: string; routine?: true }) =>
          (!r.routine || !!r.generation && (!data.database || data.database === r.generation)) &&
          (!r.generation || !generations.has(r.chat) || generations.get(r.chat) === r.generation);
        const previousReceipts = issued();
        const receipts = previousReceipts.filter(sameGeneration);
        const proofs = new Set(data.refusedTurns);
        const pending = new Set(data.pendingTurns);
        const refusedTurns = new Set(receipts.filter(r => r.generation && blocked.has(r.chat) && proofs.has(r.turn)).map(r => r.turn));
        const updates = prepareHistoryDrafts(client, data.sessions, receipts, (scope, action = "withdraw_local_suggestion") => {
          const decision = evaluatePolicy(ctx, "profile.user.write", { scope });
          options.audit.record(ctx, "profile.user.write", { action, mode: client, scope }, decision);
          return decision.allowed;
        }, refusedTurns);
        // Bound the window before deduplication. Even a huge backlog must
        // settle after one pass, not cycle through old or blocked entries.
        const changes = candidates.map(item => ({
          item, id: createHash("sha256").update(JSON.stringify([item.scope, item.key, item.value])).digest("hex"),
        })).filter(entry => !known.has(entry.id) || updates.reconsider.has(entry.id) || updates.hasHistoryChoice(entry.item));
        if (changes.length || updates.reconsider.size || updates.hasLifecycleEvents) {
          const inputs: UpsertProfileInput[] = [];
          const attempted: string[] = [];
          for (const { item, id } of changes) {
            if (!valid()) return;
            const decision = evaluatePolicy(ctx, "profile.user.write", { scope: item.scope });
            options.audit.record(ctx, "profile.user.write", { action: "local_suggestion", mode: client, scope: item.scope }, decision);
            if (!decision.allowed) continue;
            inputs.push({
              user_id: ctx.viewer.user_id, scope: item.scope, category: item.category,
              key: item.key, value: item.value, origin: "inferred", confidence: item.confidence,
              ...(item.observation_count && { observation_count: item.observation_count }),
              ...(item.label ? { label: item.label } : {}), ...(item.meta ? { meta: item.meta } : {}),
              source_session_id: "agent:" + client,
              excerpt: "本机对话 · " + item.excerpt,
            });
            updates.track(inputs.at(-1)!, item, id);
            attempted.push(id);
          }
          if (!options.service.proposeFromLocalHistory) throw Error();
          check.created = (await options.service.proposeFromLocalHistory(ctx, inputs, canCommit, updates)).length;
          if (!canCommit()) return;
          if (check.created) check.last_added = { at: now, count: check.created };
          state.handled = [...new Set([...state.handled.filter(id => !updates.withdrawn.has(id)), ...attempted])].slice(-128);
          state.source_epoch ??= randomUUID();
          save();
        }
        if (state.source_epoch && (check.created || updates.withdrawn.size || blocked.size || receipts.length !== previousReceipts.length)) {
          // Re-read after the profile lock to retain other workbenches'
          // receipts. Never adopt an older draft on a failed or partial scan.
          // A split refusal has already stopped learning. Keep only the
          // matching opaque receipts while its object is still unspecified.
          store.saveDrafts(client, state.source_epoch, updates.receipts(issued().filter(r =>
            sameGeneration(r) && (!blocked.has(r.chat) || r.generation && pending.has(r.turn)))));
        }
        if (memory && review && canCommit()) {
          store.save(client, extractionEpoch(review), memory, scope);
          if (memory.pendingBehavior?.length) retryVectors.add(client);
          else retryVectors.delete(client);
          if (check.created) store.add(undefined, check.created);
        }
        fingerprints.set(client, data.fingerprint);
        results.set(client, check);
      } catch {
        if (!valid()) return;
        fingerprints.delete(client);
        results.set(client, { ...check, error: "unavailable" });
      } finally {
        recheckBinding = undefined;
      }
    }
  }
  function scan(manual = false, targeted = false, deep = false): Promise<void> {
    if (stopped || !readers().length || !options.enabled()) return Promise.resolve();
    if (running) {
      const epoch = version;
      return manual ? running.then(() => epoch === version ? scan(true, false, deep) : undefined) : running;
    }
    if (manual) for (const [client, state] of consent) {
      if (state.review && (!deep || client === "codex") &&
          (results.get(client)?.model_error === "unavailable" || results.get(client)?.model_error === "invalid" ||
            results.get(client)?.pending_messages || retryVectors.has(client))) fingerprints.delete(client);
    }
    clearTimeout(batch);
    batch = undefined;
    const changes: Changes | undefined = deep ? new Map([["codex", undefined]]) : targeted ? new Map(dirty) : undefined;
    if (deep) dirty.delete("codex");
    else dirty.clear();
    const epoch = version;
    if (!targeted) clearTimeout(timer);
    running = collect(manual, changes, deep).catch(() => {
      if (epoch === version) for (const client of changes?.keys() ?? readers()) {
        fingerprints.delete(client);
        results.set(client, { checked: options.now(), created: 0, error: "unavailable" });
      }
    }).finally(() => {
      running = undefined;
      if (stopped || !options.enabled() || !readers().length) return;
      if (rerun) { rerun = false; void scan(); return; }
      if (!targeted) {
        // A slow reconciliation catches dropped events, missing roots and rotations.
        const delay = watches.size < readers().filter(localWatch).length ? 60000 : 300000;
        timer = setTimeout(() => { timer = undefined; if (running) rerun = true; else void scan(); }, delay);
        timer.unref();
      }
      if (dirty.size && !batch) void scan(false, true);
    });
    options.track(running);
    return running;
  }
  function start() {
    if (stopped) return;
    for (const [client, state] of consent) if (state.review && !readable(client)) {
      try { store.load(client, extractionEpoch(state.review)); } catch { /* location remains disabled */ }
    }
    options.hostWatch?.(options.enabled() ? readers().filter(id => !localWatch(id)) : []);
    if (!readers().length || !options.enabled() || timer) return;
    if (running) rerun = true;
    else void scan();
  }
  return {
    start, scan, settingsChanged, notify: (id: string) => notify(id),
    get blocksSleep() { return this.pending || !!batch || !!dirty.size || !!flush.size || (this.active && readers().some(localWatch)); },
    get usesModel() { return [...consent.values()].some(state => !!state.review); },
    get pending() { return !!running; },
    get active() { return readers().length > 0 && options.enabled() && !stopped; },
    // The caller restricts candidates to this source. Resolve the live grant
    // again before sending, even if the model call was queued in another task.
    preferenceReview(client: string) {
      if (!isHistorySource(client) || !authorized() || !readable(client)) return;
      const review = consent.get(client)?.review;
      if (review?.review_version !== 2 || review.mode === "light") return;
      const viewer = options.context().viewer;
      if (viewer.role !== "owner" || target()?.id !== review.model_id) return;
      const resolve = () => {
        if (!authorized() || !readable(client)) return;
        const current = consent.get(client)?.review;
        if (current?.review_version !== 2 || current.epoch !== review.epoch || current.mode !== review.mode ||
            current.model_id !== review.model_id) return;
        const owner = options.context().viewer;
        if (owner.role !== "owner" || owner.user_id !== viewer.user_id) return;
        const model = target();
        return model?.id === review.model_id ? model : undefined;
      };
      const gateway: LlmGateway = {
        async generate(envelope, budget, request) {
          const model = resolve();
          if (!model) throw Error("Preference review authorization changed");
          const active = new AbortController();
          const signal = request?.signal ? AbortSignal.any([request.signal, active.signal]) : active.signal;
          signal.throwIfAborted();
          queryReviews.set(active, { client, modelId: review.model_id });
          // Same-process changes abort immediately. Check for another workbench
          // revoking its grant only while a remote review is actually pending.
          const guard = setInterval(() => { if (!resolve()) active.abort(); }, 500);
          try {
            const reply = await model.gateway.generate(envelope, budget, { ...request, signal });
            signal.throwIfAborted();
            if (!resolve()) throw Error("Preference review authorization changed");
            return reply;
          } finally {
            clearInterval(guard);
            queryReviews.delete(active);
          }
        },
      };
      return {
        mode: review.mode, epoch: review.epoch, modelId: review.model_id, gateway,
        authorized: () => !!resolve(), onUsage: (stats: ReviewStats) => store.add(stats),
      };
    },
    deepReadCodex(mode?: unknown, modelId?: unknown, reviewVersion?: unknown) {
      if (stopped || !options.enabled() || !consent.has("codex") || !readable("codex") || running || !authorized() ||
          !sameMode("codex", mode, modelId, reviewVersion)) return false;
      void scan(true, false, true);
      return true;
    },
    status() {
      if (!stopped && options.enabled()) refreshGrants();
      const model = target();
      return {
        ...(model && { model: { id: model.id, host: model.host, label: model.label, route: model.route } }),
        ...(options.enabled() && { usage: store.usage() }),
        available: options.enabled(), running: !!running, recent_default: recentDefault(),
        clients: clients.map(client => {
          const state = consent.get(client);
          const location = isHistorySource(client) ? locations.get(client) : undefined;
          return { client, enabled: !!state,
            ...(location?.id && { location_id: location.id, directories: location.roots }),
            ...(location?.invalid && { invalid_location: location.name }),
            ...(location && state && !readable(client) && { location_changed: true }),
            ...(state ? {
            ...(isHistorySource(client) && { mode: state.review?.mode ?? "local",
              ...(state.review && !state.review.review_version && { legacy_mode: true }),
              model_changed: !!state.review && model?.id !== state.review.model_id }),
            since: state.since, can_backfill: isHistorySource(client) && state.since > options.now() - week,
            ...results.get(client),
          } : {}) };
        }),
      };
    },
    setMode(client: unknown, mode: unknown, modelId: unknown, since: unknown, reviewVersion?: unknown) {
      if (!isClient(client) || !isHistorySource(client) || !authorized()) return false;
      const current = consent.get(client);
      if (!current) return false;
      if (!readable(client)) return false;
      const next: Consent = { since: current.since, handled: current.handled, location_id: current.location_id,
        source_epoch: current.source_epoch };
      if (mode !== "local") {
        if (since !== current.since || !reviewMode(mode, reviewVersion) ||
            typeof modelId !== "string" || target()?.id !== modelId) return false;
        const prior = current.review;
        if (prior?.mode === mode && prior.model_id === modelId && prior.review_version === reviewVersion) return true;
        next.review = { mode, model_id: modelId, epoch: randomUUID() };
        if (reviewVersion === 2) {
          next.review.review_version = 2;
          if (prior?.review_version === 2 && prior.model_id === modelId) next.review.extraction_epoch = extractionEpoch(prior);
        }
      } else if (!current.review) return true;
      cancel([client]);
      consent.set(client, next);
      try { save(); }
      catch (error) { consent.set(client, current); start(); throw error; }
      fingerprints.delete(client);
      results.delete(client);
      if (!next.review?.extraction_epoch) store.clear(client);
      start();
      return true;
    },
    setRecentDefault(recent: boolean) {
      if (stopped || !options.enabled()) return false;
      saveDefault(recent);
      return true;
    },
    // Widen only this existing grant, never all sources or a prompt hook.
    backfill(client: unknown, mode?: unknown, modelId?: unknown, reviewVersion?: unknown) {
      if (!isClient(client) || !isHistorySource(client) || stopped || !options.enabled() || !authorized()) return false;
      const current = consent.get(client);
      const since = options.now() - week;
      if (!current || !readable(client) || current.since <= since || !sameMode(client, mode, modelId, reviewVersion)) return false;
      cancel([client]);
      consent.set(client, { ...current, since });
      try { save(); }
      catch (error) { consent.set(client, current); start(); throw error; }
      fingerprints.delete(client);
      results.delete(client);
      start();
      return true;
    },
    configure(client: unknown, enabled: unknown, recent: unknown, locationId?: unknown) {
      if (!isClient(client) || typeof enabled !== "boolean" || typeof recent !== "boolean" ||
          (enabled && !options.enabled()) || ((!enabled || !isHistorySource(client)) && recent) || stopped) return false;
      const location = isHistorySource(client) ? locations.get(client) : undefined;
      if (enabled && (location?.invalid || location?.id !== locationId)) return false;
      const previous = consent.get(client)?.since;
      if (refreshGrants() === "unavailable" || consent.get(client)?.since !== previous) return false;
      const old = consent.get(client);
      if (!!old === enabled) return !recent;
      cancel([client]);
      if (enabled) consent.set(client, { location_id: location?.id, since: options.now() - (recent ? week : 0), handled: [],
        ...(isHistorySource(client) && { source_epoch: randomUUID() }) });
      else consent.delete(client);
      try { save(); }
      catch (error) {
        if (old) consent.set(client, old);
        else consent.delete(client);
        start();
        throw error;
      }
      fingerprints.delete(client);
      results.delete(client);
      if (!enabled) store.clear(client, true);
      start();
      return true;
    },
    revokeAll() {
      cancel();
      consent.clear();
      fingerprints.clear();
      options.hostWatch?.([]);
      results.clear();
      if (existsSync(file)) save();
      if (existsSync(defaultsFile)) saveDefault(false);
      for (const client of clients) store.clear(client, true);
    },
    close() { stopped = true; cancel(); },
  };
}
