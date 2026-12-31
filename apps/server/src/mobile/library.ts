import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { trustStore, TRUST_TTL } from "./trust.ts";

const PAGE = 20;
const CAPACITY = 4096;
export const PAIR_TTL = 5 * 60_000;
export const DEVICE_TTL = 7 * 24 * 60 * 60_000;
const digest = (value: string) => createHash("sha256").update(value).digest();
export type Note = { id: string; text: string; createdAt: string };
export type Access = "read" | "append";

export class PeerError extends Error {
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new PeerError(400, "invalid_request");
}

// No workspace IDs, file paths, identity assertions or permission flags on the wire.
function fields<const T extends string>(body: unknown, ...keys: T[]): asserts body is Record<T, unknown> {
  check(body && typeof body === "object" && !Array.isArray(body)
    && Object.keys(body).length === keys.length && keys.every(k => Object.hasOwn(body, k)));
}

function note(row: unknown): Note {
  fields(row, "id", "text", "createdAt");
  const { id, text, createdAt } = row;
  check(typeof id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(id));
  check(typeof text === "string" && text.length <= 8192 && text.trim() && !text.includes("\0") && text.isWellFormed());
  check(typeof createdAt === "string" && createdAt.length === 24
    && Number.isFinite(Date.parse(createdAt)) && new Date(createdAt).toISOString() === createdAt);
  return { id, text, createdAt };
}

// Private, synthetic, append-only library. Never opens a Savalet index or a user workspace.
export function openLibrary(path = ":memory:", now = Date.now, remembered = false) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA trusted_schema=OFF;
    PRAGMA foreign_keys=ON;
    PRAGMA temp_store=MEMORY;
    -- One desktop owner. Keep commit durability without recreating a journal for every note.
    PRAGMA locking_mode=EXCLUSIVE;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS library (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, tokenHash BLOB UNIQUE NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS revocations (
      device TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE, hash BLOB UNIQUE NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS notes (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, text TEXT NOT NULL, createdAt TEXT NOT NULL
    ) STRICT;
  `);
  db.prepare("INSERT OR IGNORE INTO library VALUES(1, ?)").run(randomUUID());
  const libraryId = String(db.prepare("SELECT id FROM library").get()!.id);
  const byId = db.prepare("SELECT id,text,createdAt FROM notes WHERE id=?");
  const insert = db.prepare("INSERT INTO notes(id,text,createdAt) VALUES(?,?,?)");
  const head = db.prepare("SELECT coalesce(max(seq), 0) AS cursor FROM notes");
  const page = db.prepare("SELECT id,text,createdAt FROM notes WHERE seq>? ORDER BY seq LIMIT ?");
  // Pre-existing browser demo grants already included append. New native
  // devices have no access until the owner chooses a permission on the PC.
  if (!db.prepare("PRAGMA table_info(devices)").all().some(row => row.name === "access"))
    db.exec("ALTER TABLE devices ADD COLUMN access TEXT NOT NULL DEFAULT 'append' CHECK(access IN ('read','append'))");
  const device = db.prepare("SELECT id,access FROM devices WHERE tokenHash=? AND expires>?");
  const self = db.prepare("SELECT id FROM devices JOIN revocations ON revocations.device=devices.id WHERE hash=? AND expires>?");
  const remove = db.prepare("DELETE FROM devices WHERE id=?");
  let invite: { hash: Buffer; expires: number } | undefined;

  function transaction<T>(write: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function issueCode() {
    const code = randomBytes(18).toString("base64url");
    invite = { hash: digest(code), expires: now() + PAIR_TTL };
    return code;
  }

  function validateInvite(body: unknown) {
    fields(body, "code", "deviceName");
    const { code, deviceName } = body;
    check(typeof deviceName === "string" && deviceName.trim() && deviceName.length <= 64
      && deviceName.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(deviceName));
    if (!invite || invite.expires <= now() || typeof code !== "string" || !timingSafeEqual(invite.hash, digest(code))) {
      throw new PeerError(401, "unauthorized");
    }
    return deviceName.trim();
  }

  function pair(body: unknown, access: Access = "append", scopedRevocation = false) {
    const deviceName = validateInvite(body);
    check(access === "read" || access === "append");
    const deviceId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const revokeToken = scopedRevocation ? randomBytes(32).toString("base64url") : undefined;
    transaction(() => {
      db.prepare("DELETE FROM devices WHERE expires<=?").run(now());
      if (Number(db.prepare("SELECT count(*) AS n FROM devices").get()!.n) >= 16) {
        throw new PeerError(507, "storage_full");
      }
      db.prepare("INSERT INTO devices (id,name,tokenHash,expires,access) VALUES(?,?,?,?,?)")
        .run(deviceId, deviceName, digest(token), now() + (remembered ? TRUST_TTL : DEVICE_TTL), access);
      if (revokeToken) db.prepare("INSERT INTO revocations VALUES(?,?)").run(deviceId, digest(revokeToken));
    });
    invite = undefined;
    return { deviceId, token, ...(revokeToken && { revokeToken }), scope: "mobile-demo", libraryId, access };
  }

  function authenticate(authorization?: string, write = false, revokeOnly = false) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? "")?.[1];
    const row = token && (device.get(digest(token), now()) ??
      (revokeOnly && !write && self.get(digest(token), now())));
    if (!row) throw new PeerError(401, "unauthorized");
    if (write && row.access !== "append") throw new PeerError(403, "read_only");
    return String(row.id);
  }

  function append(change: Note) {
    const existing = byId.get(change.id);
    if (existing) {
      if (existing.text !== change.text || existing.createdAt !== change.createdAt) throw new PeerError(409, "id_conflict");
      return;
    }
    if (Number(head.get()!.cursor) >= CAPACITY) throw new PeerError(507, "storage_full");
    insert.run(change.id, change.text, change.createdAt);
  }

  function sync(body: unknown, authorization?: string) {
    return transaction(() => {
      authenticate(authorization);
      fields(body, "cursor", "changes");
      const { cursor, changes } = body;
      check(typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor >= 0);
      check(Array.isArray(changes) && changes.length <= PAGE);
      if (changes.length) authenticate(authorization, true);
      if (cursor > Number(head.get()!.cursor)) throw new PeerError(409, "invalid_cursor");
      for (const change of changes) append(note(change));
      // Rows are never removed. Only acknowledge the returned contiguous prefix.
      const rows = page.all(cursor, PAGE + 1);
      const returned = rows.slice(0, PAGE);
      return { cursor: cursor + returned.length, changes: returned, hasMore: rows.length > PAGE };
    });
  }

  function revoke(body: unknown, authorization?: string) {
    return transaction(() => {
      const id = authenticate(authorization, false, true);
      fields(body);
      remove.run(id);
      return { ok: true };
    });
  }

  return {
    libraryId, issueCode, validateInvite, pair, sync, revoke, authenticate,
    trust: remembered ? trustStore(db) : undefined,
    cancelCode() { invite = undefined; },
    devices: () => db.prepare("SELECT id,name,expires,access FROM devices WHERE expires>? ORDER BY expires").all(now()),
    revokeDevice: (id: string) => remove.run(id).changes === 1,
    add(text: string) {
      const item = note({ id: randomUUID(), text, createdAt: new Date(now()).toISOString() });
      transaction(() => append(item));
      return item.id;
    },
    list: () => db.prepare("SELECT id, createdAt FROM notes ORDER BY seq DESC LIMIT 20").all(),
    read: (id: string) => byId.get(id)?.text as string | undefined,
    close: () => db.close(),
  };
}

export type MobileLibrary = ReturnType<typeof openLibrary>;
