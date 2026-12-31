import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Grant } from "./http.ts";

export const TRUST_TTL = 90 * 86400_000;
export const SERVICE_NAME = "peer.savalet.invalid";

export type Listener = {
  cert: string; private: string; deadline: number;
  automatic: boolean; host: string; port: number; autoStart: boolean;
  relayHost?: string; relayId?: string; issued: string[];
  handles: [string, string][];
};
export type TrustedDevice = {
  grant: Grant; lastSeenAt: number; transport: "direct" | "relay";
};

// Do not touch storage until a user chooses to remember this computer.
// The SQLite file includes the TLS identity. Keep it in a private app
// directory, never a workspace, a sync export or a generic settings file.
export function trustPath(data: string, create = false): string | undefined {
  const dir = join(data, ".mobile");
  const path = join(dir, "paired.sqlite");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info && !create) return;
  if (!info?.isDirectory() || process.platform !== "win32" && (info.mode & 0o077)) throw new Error("Invalid pairing storage");
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    if (!create) return;
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  }
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1 || process.platform !== "win32" && (file.mode & 0o077)))
      throw new Error("Invalid pairing storage");
  }
  return path;
}

export function trustStore(db: DatabaseSync) {
  // The same exclusive database commits the token hash and its associated
  // permissions. Crashes during pairing cannot turn a delivery into consent.
  db.exec("PRAGMA secure_delete=ON");
  db.exec('CREATE TABLE IF NOT EXISTS listener (id INTEGER PRIMARY KEY CHECK (id=1), state TEXT NOT NULL) STRICT');
  db.exec('CREATE TABLE IF NOT EXISTS trusted (device TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE, state TEXT NOT NULL) STRICT');
  function discardPending() {
    db.exec("DELETE FROM devices WHERE NOT EXISTS(SELECT 1 FROM trusted WHERE device=devices.id)");
  }
  discardPending();
  function forget() {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DELETE FROM devices; DELETE FROM listener; DELETE FROM notes");
      db.prepare("UPDATE library SET id=? WHERE singleton=1").run(randomUUID());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  function read(): Listener | undefined {
    const raw = db.prepare("SELECT state FROM listener WHERE id=1").get()?.state;
    if (raw === undefined) return;
    const state = JSON.parse(String(raw)) as Listener;
    if (!Number.isSafeInteger(state.deadline) || state.deadline > Date.now() + TRUST_TTL + 60_000 ||
        typeof state.autoStart !== "boolean" || typeof state.automatic !== "boolean" ||
        typeof state.cert !== "string" || typeof state.private !== "string" ||
        typeof state.host !== "string" || !Array.isArray(state.handles) ||
        !Number.isInteger(state.port) || state.port < 1 || state.port > 65535 ||
        !Array.isArray(state.issued) || state.issued.some(v => typeof v !== "string" || !/^[\d.]+:\d+$/.test(v)) ||
        state.relayId && !/^[A-Za-z0-9_-]{24}$/.test(state.relayId)) throw new Error("Invalid mobile identity");
    return state;
  }
  function devices() {
    const map = new Map<string, TrustedDevice>();
    const rows = db.prepare("SELECT device,state FROM trusted JOIN devices ON device=devices.id WHERE expires>?").all(Date.now());
    for (const row of rows) {
      const record = JSON.parse(String(row.state)) as TrustedDevice;
      const g = record.grant;
      if (!Number.isSafeInteger(record.lastSeenAt) || !["direct", "relay"].includes(record.transport) ||
          !Array.isArray(g.knowledgeIds) || g.knowledgeIds.length > 512 || !g.knowledgeIds.every(id => typeof id === "string") ||
          g.targetId !== undefined && typeof g.targetId !== "string") throw new Error("Invalid remembered grant");
      map.set(String(row.device), record);
    }
    return map;
  }
  return {
    read, devices, discardPending, forget,
    save(state: Listener) {
      db.prepare("INSERT OR REPLACE INTO listener VALUES(1,?)").run(JSON.stringify(state));
    },
    confirm(id: string, record: TrustedDevice) {
      db.prepare("INSERT OR REPLACE INTO trusted VALUES(?,?)").run(id, JSON.stringify(record));
    },
  };
}
