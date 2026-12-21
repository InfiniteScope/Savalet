import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { RequestContext } from "@savalet/contracts";
import { learningClients as clients, isHistorySource, isLearningClient as isClient, type LearningClient as Client } from "@savalet/contracts/agent-clients";
import { evaluatePolicy, type AuditTrail } from "@savalet/policy-core";
import {
  externalHistorySuggestions, type ConversationProfileSource, type UpsertProfileInput, type UserProfileService,
} from "@savalet/profile-user";
import { watchHistory } from "./agent-history-watch.ts";
import { readText, writeAtomic } from "./transfer-snapshot.ts";

export const localSuggestions = externalHistorySuggestions;
type Timer = ReturnType<typeof setTimeout>;
type Changes = Map<Client, string[][] | undefined>;
const week = 7 * 86400000;
type Consent = { since: number; handled: string[] };
type ReadStats = { sessions: number; messages: number; limited: boolean; invalid?: true; deferred?: number; distinct_messages?: number };
type Check = {
  checked: number; created: number; error?: "missing" | "unavailable";
  stats?: ReadStats; candidates?: number; unchanged?: boolean;
  last_added?: { at: number; count: number };
};
type Result = {
  client: Client; sessions?: ConversationProfileSource[]; fingerprint?: string;
  stats?: ReadStats;
  error?: "missing" | "unavailable"; unchanged?: boolean;
};
type Options = {
  home: string; dataDir: string; now: () => number; enabled: () => boolean;
  context: () => RequestContext; audit: AuditTrail; service: UserProfileService;
  hostWatch?: (clients: readonly string[]) => void;
  track: (job: Promise<unknown>) => void;
};

export function createAgentLearning(options: Options) {
  const file = join(options.dataDir, "agent-learning.json");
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
  const readers = () => [...consent.keys()].filter(isHistorySource);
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
          grants.set(client, { since: item.since, handled: item.handled.slice(-128) });
        }
      }
      return grants;
    } catch { return; }
  }
  if (options.enabled()) for (const [client, grant] of loadGrants() ?? []) consent.set(client, grant);
  function save() {
    mkdirSync(options.dataDir, { recursive: true });
    writeAtomic(file, JSON.stringify(Object.fromEntries(consent)));
  }
  function releaseWorker() {
    clearTimeout(idle);
    if (worker) void worker.terminate();
    worker = undefined;
  }
  function cancel() {
    version++;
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
    const changed = clients.filter(client => consent.get(client)?.since !== disk?.get(client)?.since);
    if (!changed.length) {
      // Another process may have proposed drafts since the last read.
      for (const [client, grant] of disk ?? []) consent.get(client)!.handled = grant.handled;
      return disk ? "current" : "unavailable";
    }
    cancel();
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

  // Coalesce from the first event to avoid starving a continuously growing log.
  // Only locally produced file hints may reach the worker. Host signals carry an id.
  function notify(id: string, path?: string[][]) {
    if (!isHistorySource(id) || stopped || !options.enabled() || !consent.has(id)) return;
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
    if (options.hostWatch) return;
    for (const id of readers()) {
      if (watches.has(id)) continue;
      const close = watchHistory(options.home, id, path => notify(id, path && [path]), rescan => {
        watches.delete(id);
        if (rescan) notify(id);
      });
      if (close) watches.set(id, close);
    }
  }
  function checkSources(changes?: Changes, deep = false) {
    const sources = [...consent].filter(([client]) => isHistorySource(client) && (!changes || changes.has(client)))
      .map(([client, state]) => ({ client, since: state.since, prior: fingerprints.get(client), paths: changes?.get(client), deep: deep && client === "codex" }));
    return new Promise<Map<Client, Result>>((resolve, reject) => {
      const messages = new Map<Client, Result>();
      clearTimeout(idle);
      const reuse = !!worker;
      const reader = worker ??= new Worker(new URL("./agent-learning-worker.mjs", import.meta.url), {
        workerData: { home: options.home, sources, reuse: true }, resourceLimits: { maxOldGenerationSizeMb: 96 },
      });
      const timeout = setTimeout(() => { void reader.terminate(); }, deep ? 45000 : 6000);
      const fail = (err: Error) => { finish(false); reject(err); };
      const exit = () => { finish(false); resolve(messages); };
      const message = (value: Result & { done?: boolean }) => {
        if (value.done) { finish(true); resolve(messages); }
        else if (isClient(value.client)) messages.set(value.client, value);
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
    const records = await checkSources(changes, deep).catch(() => new Map<Client, Result>()).finally(() => clearInterval(guard));
    if (!valid() || !authorized()) return;
    for (const [client, state] of consent) {
      if (!valid()) return;
      if (!isHistorySource(client) || (changes && !changes.has(client))) continue;
      const data = records.get(client);
      const previous = results.get(client);
      const check: Check = { checked: now, created: 0, ...(previous?.last_added && { last_added: previous.last_added }) };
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
        const candidates = localSuggestions(data.sessions);
        check.stats = data.stats ?? {
          sessions: data.sessions.filter(s => s.turns.some(t => t.role === "user" && t.text)).length,
          messages: data.sessions.reduce((n, s) => n + s.turns.filter(t => t.role === "user" && t.text).length, 0),
          limited: false,
        };
        check.candidates = candidates.length;
        const known = new Set(state.handled);
        // Bound the window before deduplication. Even a huge backlog must
        // settle after one pass, not cycle through old or blocked entries.
        const changes = candidates.slice(-12).map(item => ({
          item, id: createHash("sha256").update(JSON.stringify([item.scope, item.key, item.value])).digest("hex"),
        })).filter(entry => !known.has(entry.id));
        if (changes.length) {
          const inputs: UpsertProfileInput[] = [];
          for (const { item, id } of changes) {
            if (!valid()) return;
            const decision = evaluatePolicy(ctx, "profile.user.write", { scope: item.scope });
            options.audit.record(ctx, "profile.user.write", { action: "local_suggestion", mode: client, scope: item.scope }, decision);
            if (!decision.allowed) continue;
            inputs.push({
              user_id: ctx.viewer.user_id, scope: item.scope, category: item.category,
              key: item.key, value: item.value, origin: "inferred", confidence: 0.6,
              ...(item.label ? { label: item.label } : {}), ...(item.meta ? { meta: item.meta } : {}),
              source_session_id: "agent:" + client,
              excerpt: "本机对话 · " + item.excerpt,
            });
            known.add(id);
          }
          if (!options.service.proposeFromLocalHistory) throw Error();
          check.created = (await options.service.proposeFromLocalHistory(ctx, inputs, () => valid() && authorized())).length;
          if (!valid() || !authorized()) return;
          if (check.created) check.last_added = { at: now, count: check.created };
          state.handled = [...new Set([...state.handled, ...known])].slice(-128);
          save();
        }
        fingerprints.set(client, data.fingerprint);
        results.set(client, check);
      } catch {
        if (!valid()) return;
        fingerprints.delete(client);
        results.set(client, { ...check, error: "unavailable" });
      }
    }
  }
  function scan(manual = false, targeted = false, deep = false): Promise<void> {
    if (stopped || !readers().length || !options.enabled()) return Promise.resolve();
    if (running) {
      const epoch = version;
      return manual ? running.then(() => epoch === version ? scan(true, false, deep) : undefined) : running;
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
        const delay = !options.hostWatch && watches.size < readers().length ? 60000 : 300000;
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
    options.hostWatch?.(options.enabled() ? readers() : []);
    if (!readers().length || !options.enabled() || timer) return;
    if (running) rerun = true;
    else void scan();
  }
  return {
    start, scan, notify: (id: string) => notify(id),
    get blocksSleep() { return this.pending || !!batch || !!dirty.size || (!options.hostWatch && this.active); },
    get pending() { return !!running; },
    get active() { return readers().length > 0 && options.enabled() && !stopped; },
    deepReadCodex() {
      if (stopped || !options.enabled() || !consent.has("codex") || running || !authorized()) return false;
      void scan(true, false, true);
      return true;
    },
    status() {
      if (!stopped && options.enabled()) refreshGrants();
      return {
        available: options.enabled(), running: !!running, recent_default: recentDefault(),
        clients: clients.map(client => {
          const state = consent.get(client);
          return { client, enabled: !!state, ...(state ? {
            since: state.since, can_backfill: isHistorySource(client) && state.since > options.now() - week,
            ...results.get(client),
          } : {}) };
        }),
      };
    },
    setRecentDefault(recent: boolean) {
      if (stopped || !options.enabled()) return false;
      saveDefault(recent);
      return true;
    },
    // Widen only this existing grant, never all sources or a prompt hook.
    backfill(client: unknown) {
      if (!isClient(client) || !isHistorySource(client) || stopped || !options.enabled() || !authorized()) return false;
      const current = consent.get(client);
      const since = options.now() - week;
      if (!current || current.since <= since) return false;
      cancel();
      consent.set(client, { since, handled: current.handled });
      try { save(); }
      catch (error) { consent.set(client, current); start(); throw error; }
      fingerprints.delete(client);
      results.delete(client);
      start();
      return true;
    },
    configure(client: unknown, enabled: unknown, recent: unknown) {
      if (!isClient(client) || typeof enabled !== "boolean" || typeof recent !== "boolean" ||
          (enabled && !options.enabled()) || ((!enabled || !isHistorySource(client)) && recent) || stopped) return false;
      const previous = consent.get(client)?.since;
      if (refreshGrants() === "unavailable" || consent.get(client)?.since !== previous) return false;
      const old = consent.get(client);
      if (!!old === enabled) return !recent;
      cancel();
      if (enabled) consent.set(client, { since: options.now() - (recent ? week : 0), handled: [] });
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
    },
    close() { stopped = true; cancel(); },
  };
}
