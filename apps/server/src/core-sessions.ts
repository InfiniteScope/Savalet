import type { CoreClient } from "@savalet/contracts";
import { createSessionQueue } from "./session-queue.ts";
import { historySources } from "./workspace-activity.ts";
import {
  assertValidSessionId, createSessionStore, SessionStoreError,
  type PersistedSession, type SessionStore, type SessionStoreOptions, type SessionSummaryItem,
} from "./sessions.ts";

type AsyncSessions = {
  [K in keyof SessionStore]: K extends "getSettings" | "updateSettings" | "listSessions" | "flushIndex"
    ? SessionStore[K] : (...args: Parameters<SessionStore[K]>) => Promise<Awaited<ReturnType<SessionStore[K]>>>;
};
type Snapshot = SessionSummaryItem & { custom_threshold: number | null };

/** Keep the same projection/compaction rules as embedded mode. Only Rust persists documents.
 * Each operation receives a private working copy. A stale write (including a late LLM
 * compaction) cannot overwrite a newer document or resurrect a deleted conversation. */
export async function createCoreSessions(options: SessionStoreOptions, core: CoreClient): Promise<AsyncSessions> {
  const settings = createSessionStore({ ...options, settings_only: true });
  const summaries = new Map<string, Snapshot>();
  const recent = new Map<string, PersistedSession & { cached_sources: Set<string | null> }>();
  const build = (value?: PersistedSession | null) => {
    const store = createSessionStore({ ...options, persist: false,
      ...(value ? { initial_session: value } : {}) });
    store.updateSettings(settings.getSettings());
    return store;
  };
  const key = (id: string) => `session:${assertValidSessionId(id)}` as const;
  const read = (id: string) => core.read<PersistedSession>(key(id));
  // Only short read/modify/save pairs queue here. Different sessions, model
  // calls and compaction work stay parallel. Rust still checks every revision.
  const writes = createSessionQueue();
  const write = <T>(id: string, action: () => Promise<T>) => writes.run(key(id), action);
  const snapshot = (store: SessionStore, session: PersistedSession): Snapshot => ({
    ...store.listSessions({ include_archived: true })[0]!, custom_threshold: session.auto_compact_tokens ?? null,
  });
  const ordered = () => [...summaries.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const rememberRecent = (s: PersistedSession) => {
    // The profile generator sees only a bounded tail, never the full evidence or tool traces.
    recent.delete(s.session_id);
    if (s.archived) return;
    // Preserve provenance, not private evidence text, across the bounded cache.
    const cached_sources = new Set<string | null>();
    for (const message of s.messages) {
      for (const id of historySources(message)) cached_sources.add(id);
    }
    recent.set(s.session_id, {
      ...s, cached_sources, checkpoints: [], title: s.messages.some(m => m.exclude_from_profile) ? "" : s.title,
      messages: s.messages.slice(-24).map(m => ({
        id: m.id, created_at: m.created_at, role: m.role, text: m.exclude_from_profile ? "" : m.text.slice(0, 1200),
        ...(m.exclude_from_profile ? { exclude_from_profile: true } : {}),
        ...(m.route ? { route: m.route } : {}),
        ...(m.evidence_refs ? { evidence_refs: m.evidence_refs.slice(0, 12) } : {}),
      })),
    });
    while (recent.size > 30) recent.delete(recent.keys().next().value!);
  };
  for (const { id, summary } of (await core.list<Snapshot>()).items) {
    if (summary?.session_id === id && typeof summary.updated_at === "string") summaries.set(id, summary);
  }
  async function save(store: SessionStore, value: PersistedSession, revision: string | null) {
    const summary = snapshot(store, value);
    try {
      await core.save(key(value.session_id), revision, value, summary);
    } catch (error) {
      if (error instanceof Error && error.message === "STORE_CONFLICT") {
        throw new SessionStoreError(409, "SESSION_CONFLICT", "会话已更新，请重新打开");
      }
      throw error;
    }
    summaries.set(value.session_id, summary);
    rememberRecent(value);
  }

  const sessions: AsyncSessions = {
    getSettings: settings.getSettings, updateSettings: settings.updateSettings, flushIndex() {},
    listSessions(opts) {
      const threshold = settings.getSettings().auto_compact_tokens;
      return ordered().filter(s => opts?.only_archived ? s.archived : !s.archived || opts?.include_archived)
        .map(({ custom_threshold, ...s }) => ({ ...s, threshold_tokens: custom_threshold ?? threshold }));
    },
    async recentSessions(limit) {
      const result: PersistedSession[] = [];
      for (const s of ordered()) {
        if (s.archived) continue;
        if (result.length >= limit) break;
        if (!recent.has(s.session_id)) {
          const { value } = await read(s.session_id);
          if (value && summaries.get(s.session_id) === s) rememberRecent(value);
        }
        const item = recent.get(s.session_id);
        if (item && !item.archived) result.push(item);
      }
      return result;
    },
    async getSession(id) {
      const { value } = await read(id);
      return value ? build(value).getSession(id) : null;
    },
    async createSession(input) {
      const store = build();
      const result = store.createSession(input);
      await write(result.session.session_id, () => save(store, result.session, null));
      return result;
    },
    async ensureSession(id, defaults) {
      return write(id, async () => {
        const { value } = await read(id);
        if (value) return value;
        const store = build();
        const session = store.ensureSession(id, defaults);
        await save(store, session, null);
        return session;
      });
    },
    async updateSession(id, patch) {
      return write(id, async () => {
        const { value, revision } = await read(id);
        const store = build(value);
        const result = store.updateSession(id, patch);
        await save(store, result.session, revision);
        return result;
      });
    },
    async deleteSession(id) {
      const valid = assertValidSessionId(id);
      return write(valid, async () => {
        const { revision } = await read(valid);
        if (!revision) return false;
        await core.deleteSession(valid, revision);
        summaries.delete(valid);
        recent.delete(valid);
        return true;
      });
    },
    async projectContext(id, pending, start) {
      return build(await sessions.ensureSession(id)).projectContext(id, pending, start);
    },
    async recordExchange(id, exchange) {
      return write(id, async () => {
        const { value, revision } = await read(id);
        const store = build(value);
        const result = store.recordExchange(id, exchange);
        await save(store, result.session, revision);
        return result;
      });
    },
    async settleApproval(id, ...args) {
      return write(id, async () => {
        const { value, revision } = await read(id);
        if (!value) return;
        const store = build(value);
        const result = store.settleApproval(id, ...args);
        if (result) await save(store, store.getSession(id)!.session, revision);
        return result;
      });
    },
    async compactSession(id, opts) {
      const { value, revision } = await read(id);
      const store = build(value);
      const result = await store.compactSession(id, opts);
      if (result.compacted) await write(id, () => save(store, result.session, revision));
      return result;
    },
    async exportMarkdown(id) {
      return build((await read(id)).value).exportMarkdown(id);
    },
  };
  return sessions;
}

export type WorkbenchSessions = SessionStore | AsyncSessions;
