import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { RequestContext } from "@savalet/contracts";
import { evaluatePolicy, type AuditTrail } from "@savalet/policy-core";
import {
  behaviorSuggestions, externalOptOut, externalPreference, observeStyle, safeExternalStatement,
  type ConversationProfileSource, type ProgrammaticCandidate, type UpsertProfileInput, type UserProfileService,
} from "@savalet/profile-user";
import { readText, writeAtomic } from "./transfer-snapshot.ts";

const clients = ["codex", "opencode", "dsh", "claude"] as const;
type Client = typeof clients[number];
const isClient = (value: unknown): value is Client => clients.some(client => client === value);
const week = 7 * 86400000;
type Consent = { since: number; handled: string[] };
type Check = { checked: number; created: number; error?: "missing" | "unavailable" };
type Result = {
  client: Client; sessions?: ConversationProfileSource[]; fingerprint?: string; positions?: Record<string, number>;
  error?: "missing" | "unavailable"; unchanged?: boolean;
};
type Options = {
  home: string; dataDir: string; now: () => number; enabled: () => boolean;
  context: () => RequestContext; audit: AuditTrail; service: UserProfileService;
  track: (job: Promise<unknown>) => void;
};

// Only personal statements and independently supported habits qualify.
// No topic mining, copied answers, paths, transcript IDs or LLM fallbacks.
export function localSuggestions(sessions: ConversationProfileSource[]) {
  const byKey = new Map<string, ProgrammaticCandidate>();
  // A refusal may come in the next turn or cover this entire thread.
  const safe = sessions
    .filter(session => !session.turns.some(t => t.role === "user" && externalOptOut(t.text)))
    .map(session => ({ ...session, turns: session.turns.map(turn =>
      turn.role === "assistant" || safeExternalStatement(turn.text.trim()) ? turn : { ...turn, text: "" }) }));
  const direct = new Set<string>();
  const ordered = safe.flatMap(s => s.turns).filter(t => t.role === "user" && t.text)
    .sort((a, b) => Date.parse(a.created_at!) - Date.parse(b.created_at!));
  for (const turn of ordered) {
    const text = turn.text.trim();
    const item = externalPreference(text);
    if (item && !item.key.startsWith("behavior_")) {
      direct.add(text);
      const key = item.scope + ":" + item.key;
      byKey.delete(key);
      byKey.set(key, item);
    } else if (!item && observeStyle(text, "")?.kind === "habit") {
      // Do not let a question or ambiguous self-description rejected by
      // the single-statement parser re-enter as a durable style signal.
      direct.add(text);
    }
  }
  const values = new Set([...byKey.values()].map(item => item.value));
  // Retain an empty boundary so an earlier reply cannot corroborate a later user turn.
  const indirect = safe.map(s => ({ ...s, turns: s.turns.map(t =>
    t.role === "user" && direct.has(t.text.trim()) ? { ...t, text: "" } : t) }));
  const habits = behaviorSuggestions(indirect).drafts.filter(item => !values.has(item.value));
  return [...habits, ...byKey.values()].filter(item => item.scope === "global" || /^domain:[a-z0-9_-]{2,40}$/.test(item.scope));
}

export function createAgentLearning(options: Options) {
  const file = join(options.dataDir, "agent-learning.json");
  const consent = new Map<Client, Consent>();
  const fingerprints = new Map<Client, string>();
  const offsets = new Map<Client, Record<string, number>>();
  const results = new Map<Client, Check>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastActivity = 0;
  let worker: Worker | undefined;
  let running: Promise<void> | undefined;
  let version = 0;
  let stopped = false;
  let rerun = false;

  // Device-local permission is deliberately excluded from backup and import.
  if (options.enabled() && existsSync(file)) {
    try {
      const state = JSON.parse(readText(file, 128 * 1024));
      for (const client of clients) {
        const item = state?.[client];
        if (Number.isSafeInteger(item?.since) && item.since > 0 && item.since <= options.now() &&
            Array.isArray(item.handled) && item.handled.every((s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s))) {
          consent.set(client, { since: item.since, handled: item.handled.slice(-128) });
        }
      }
    } catch { consent.clear(); }
  }
  function save() {
    mkdirSync(options.dataDir, { recursive: true });
    writeAtomic(file, JSON.stringify(Object.fromEntries(consent)));
  }
  function cancel() {
    version++;
    clearTimeout(timer);
    timer = undefined;
    rerun = false;
    if (worker) void worker.terminate();
  }
  // A second workbench may revoke authorization while this one is running.
  // Never continue with stale grants or overwrite a newer opt-out.
  function authorized() {
    if (!consent.size) return false;
    try {
      const disk = JSON.parse(readText(file, 128 * 1024));
      if (clients.every(client => consent.get(client)?.since === disk[client]?.since)) return true;
    } catch { /* A missing or unreadable grant fails closed. */ }
    cancel();
    consent.clear();
    fingerprints.clear();
    offsets.clear();
    results.clear();
    return false;
  }
  function checkSources() {
    const sources = [...consent].map(([client, state]) =>
      ({ client, since: state.since, prior: fingerprints.get(client), offsets: offsets.get(client) }));
    return new Promise<Map<Client, Result>>((resolve, reject) => {
      const messages = new Map<Client, Result>();
      const reader = new Worker(new URL("./agent-learning-worker.mjs", import.meta.url), {
        workerData: { home: options.home, sources }, resourceLimits: { maxOldGenerationSizeMb: 96 },
      });
      worker = reader;
      const timeout = setTimeout(() => { void reader.terminate(); }, 6000);
      reader.on("message", (value: Result) => { if (isClient(value.client)) messages.set(value.client, value); });
      reader.once("error", reject);
      reader.once("exit", () => {
        clearTimeout(timeout);
        if (worker === reader) worker = undefined;
        resolve(messages);
      });
    });
  }
  async function collect(manual: boolean) {
    const current = version;
    const valid = () => current === version && options.enabled() && !stopped;
    const now = options.now();
    const ctx = { ...options.context(), session_id: "mcp:local-history" };
    const access = evaluatePolicy(ctx, "profile.user.write", { scope: "global" });
    if (!valid() || !access.allowed || ctx.viewer.role !== "owner") return;
    if (!authorized()) return;
    const records = await checkSources().catch(() => new Map<Client, Result>());
    for (const [client, state] of consent) {
      if (!valid()) return;
      const data = records.get(client);
      const check: Check = { checked: now, created: 0 };
      if (data?.unchanged) {
        if (manual || !results.has(client) || results.get(client)?.error) results.set(client, check);
        continue;
      }
      if (!data?.sessions || !data.fingerprint) {
        results.set(client, { ...check, error: data?.error ?? "unavailable" });
        continue;
      }
      try {
        if (data.sessions.length) lastActivity = options.now();
        const candidates = localSuggestions(data.sessions);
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
              excerpt: "本机对话 · " + (item.key.startsWith("behavior_") ? item.excerpt : "本人明确表达的偏好"),
            });
            known.add(id);
          }
          if (!options.service.proposeFromLocalHistory) throw Error();
          check.created = (await options.service.proposeFromLocalHistory(ctx, inputs, () => valid() && authorized())).length;
          if (!valid() || !authorized()) return;
          state.handled = [...known].slice(-128);
          save();
        }
        fingerprints.set(client, data.fingerprint);
        if (data.positions) offsets.set(client, data.positions);
        results.set(client, check);
      } catch { results.set(client, { ...check, error: "unavailable" }); }
    }
  }
  function scan(manual = false): Promise<void> {
    if (stopped || !consent.size || !options.enabled()) return Promise.resolve();
    if (running) return running;
    clearTimeout(timer);
    timer = undefined;
    const epoch = version;
    running = collect(manual).catch(() => {
      if (epoch === version) for (const client of consent.keys()) {
        results.set(client, { checked: options.now(), created: 0, error: "unavailable" });
      }
    }).finally(() => {
      running = undefined;
      if (rerun) { rerun = false; void scan(); }
      else if (!stopped && options.enabled() && consent.size) {
        const delay = options.now() - lastActivity < 60000 ? 3500 : 15000;
        timer = setTimeout(() => { void scan(); }, delay);
        timer.unref();
      }
    });
    options.track(running);
    return running;
  }
  function start() {
    if (stopped || !consent.size || !options.enabled() || timer) return;
    lastActivity = options.now();
    if (running) rerun = true;
    else void scan();
  }
  return {
    start, scan,
    get pending() { return !!running; },
    get active() { return consent.size > 0 && options.enabled() && !stopped; },
    status() {
      return {
        available: options.enabled(), running: !!running,
        clients: clients.map(client => {
          const state = consent.get(client);
          return { client, enabled: !!state, ...(state ? { since: state.since, ...results.get(client) } : {}) };
        }),
      };
    },
    configure(client: unknown, enabled: unknown, recent: unknown) {
      if (!isClient(client) || typeof enabled !== "boolean" || typeof recent !== "boolean" ||
          (enabled && !options.enabled()) || (!enabled && recent) || stopped) return false;
      if (consent.size && !authorized()) return false;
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
      offsets.delete(client);
      results.delete(client);
      start();
      return true;
    },
    revokeAll() {
      cancel();
      consent.clear();
      fingerprints.clear();
      offsets.clear();
      results.clear();
      if (existsSync(file)) save();
    },
    close() { stopped = true; cancel(); },
  };
}
