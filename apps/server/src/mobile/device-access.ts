import type { ServerResponse } from "node:http";
import type { MobileKnowledge } from "./knowledge.ts";
import { PeerError } from "./library.ts";

type Permission = { ids: string[]; lifetime: AbortController; active: number; requests: number[] };

// Requests hold a reference to a single grant. A scope edit invalidates all
// its in-flight reads, even if a directory is later granted again.
export function deviceAccess(library?: MobileKnowledge, prune?: (id: string, kept: string[]) => void) {
  const permissions = new Map<string, Permission>();
  const spaces = () => library?.workspaces() ?? [];
  function revoke(id: string) {
    const grant = permissions.get(id);
    permissions.delete(id);
    grant?.lifetime.abort();
  }
  function available(ids: string[]) {
    if (!ids.length) return [];
    const visible = new Set(spaces().map(row => row.id));
    return ids.filter(key => visible.has(key));
  }
  function check(ids: unknown): ids is string[] {
    return Array.isArray(ids) && ids.length <= 512 && new Set(ids).size === ids.length &&
      ids.every(v => typeof v === "string" && v.length > 0 && v.length <= 256) && available(ids).length === ids.length;
  }
  function set(id: string, ids: string[]) {
    revoke(id);
    if (ids.length) permissions.set(id, { ids: [...ids], lifetime: new AbortController(), active: 0, requests: [] });
  }
  // A removed registration invalidates outstanding requests. Keep the remaining
  // directories usable without silently restoring a later registration.
  function reconcile(id: string) {
    const old = permissions.get(id);
    if (!old) return;
    const ids = available(old.ids);
    if (ids.length === old.ids.length) return old;
    prune?.(id, ids);
    set(id, ids);
    return permissions.get(id);
  }
  function scope(id: string) {
    const grant = reconcile(id);
    if (!grant || !library) throw new PeerError(403, "knowledge_disabled");
    const current = () => {
      if (permissions.get(id) !== grant || grant.lifetime.signal.aborted ||
          available(grant.ids).length !== grant.ids.length) throw new PeerError(403, "knowledge_changed");
    };
    current();
    return {
      current, signal: grant.lifetime.signal,
      async query(body: unknown, signal: AbortSignal) {
        current();
        const now = Date.now();
        grant.requests = grant.requests.filter(time => now - time < 60_000);
        if (grant.active >= 3 || grant.requests.length >= 180) throw new PeerError(429, "busy");
        grant.requests.push(now);
        grant.active++;
        try {
          const value = await library.query([...grant.ids], body, AbortSignal.any([signal, grant.lifetime.signal]));
          current();
          if (signal.aborted) throw new PeerError(503, "unavailable");
          return value;
        } finally { grant.active--; }
      },
    };
  }
  async function query(id: string, body: unknown, response: ServerResponse) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    response.once("close", abort);
    try {
      return await scope(id).query(body, AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]));
    } finally { response.off("close", abort); }
  }
  return {
    scope, check, set, revoke, spaces, query,
    ids: (id: string) => [...(reconcile(id)?.ids ?? [])],
    close() { for (const key of permissions.keys()) revoke(key); },
  };
}
export type AccessManager = ReturnType<typeof deviceAccess>;
