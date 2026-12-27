import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { OwnerSessionPayload } from "./auth.ts";

const registry = ".session-revocations";
const markerPattern = /^(\d{1,16})-[a-f0-9]{64}\.revoked$/;

// Only verified, unexpired sessions reach this store. A marker has no payload:
// its presence is the revocation, so concurrent writers never replace a list.
function marker(session: OwnerSessionPayload) {
  return session.exp + "-" + createHash("sha256").update(session.sid).digest("hex") + ".revoked";
}

function directory(data: string, create: boolean) {
  // macOS exposes its system temporary directory through the /var alias.
  const base = process.platform === "darwin" && data.startsWith("/var/") ? "/private" + data : data;
  const root = parse(base).root;
  if (!isAbsolute(base) || resolve(base) !== base || root === base || !relative(homedir(), base) ||
      /^(?:\\\\|\/\/)/.test(base) || /[\x00-\x1f]/.test(base) || (process.platform === "win32" && base.slice(2).includes(":"))) {
    throw new Error("Invalid session storage directory");
  }
  let cursor = root;
  for (const part of [...base.slice(root.length).split(sep), registry]) {
    cursor = join(cursor, part);
    let info = lstatSync(cursor, { throwIfNoEntry: false });
    if (!info) {
      if (!create) return;
      try { mkdirSync(cursor, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      info = lstatSync(cursor);
    }
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid session storage directory");
  }
  return cursor;
}

function present(path: string) {
  const item = lstatSync(path, { throwIfNoEntry: false });
  if (!item) return false;
  if (!item.isFile() || item.nlink !== 1 || item.size !== 0) throw new Error("Invalid revocation marker");
  return true;
}

// Stream the directory off the request path. Remove only our own expired
// markers. Another process may be cleaning the same ones.
async function prune(data: string, dir: string, now: number) {
  for await (const item of await opendir(dir)) {
    const match = markerPattern.exec(item.name);
    if (!match || Number(match[1]) > now || !item.isFile()) continue;
    if (directory(data, false) !== dir) return;
    const path = join(dir, item.name);
    try { if (present(path)) unlinkSync(path); } catch { /* Retry on a later sweep. */ }
  }
}

export function createSessionRevocations(data: string | undefined, now: () => number) {
  const transient = new Map<string, number>();
  let seenRegistry = false;
  let sweepAfter = 0;
  function maintain(dir?: string) {
    if (dir) seenRegistry = true;
    const seconds = Math.floor(now() / 1000);
    if (seconds < sweepAfter) return;
    sweepAfter = seconds + 3600;
    for (const [key, exp] of transient) if (exp <= seconds) transient.delete(key);
    if (data && dir) void prune(data, dir, seconds).catch(() => { /* Cleanup is optional. */ });
  }

  return {
    status(session: OwnerSessionPayload) {
      const key = marker(session);
      if (transient.has(key)) return "revoked";
      if (!data) return "active";
      try {
        const dir = directory(data, false);
        // Missing before the first logout is normal. Losing a previously seen
        // registry, e.g. when a volume goes offline, requires a retry.
        if (!dir) return seenRegistry ? "unavailable" : "active";
        maintain(dir);
        return present(join(dir, key)) ? "revoked" : "active";
      } catch {
        return "unavailable";
      }
    },
    revoke(session: OwnerSessionPayload) {
      const key = marker(session);
      if (!data) {
        maintain();
        transient.set(key, session.exp);
        return true;
      }
      try {
        const dir = directory(data, !seenRegistry);
        if (!dir) return false;
        const path = join(dir, key);
        try { writeFileSync(path, "", { flag: "wx", mode: 0o600, flush: true }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        if (directory(data, false) !== dir || !present(path)) return false;
        maintain(dir);
        return true;
      } catch {
        return false;
      }
    },
  };
}
