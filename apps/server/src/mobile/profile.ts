import { createHash, randomUUID } from "node:crypto";
import { USER_PROFILE_CATEGORIES, type RequestContext, type UserProfileCategory } from "@savalet/contracts";
import { isProfileObservation } from "@savalet/contracts/profile-observation";
import { confirmedInterestTopics, isCurrentInterest, UserProfileError, type MobileProfileChange, type UserProfileService } from "@savalet/profile-user";
import { OWNER_USER_ID } from "../context.ts";
import { PeerError } from "./library.ts";

const PAGE = 20;
function check(condition: unknown): asserts condition {
  if (!condition) throw new PeerError(400, "invalid_request");
}

function field(value: unknown, limit: number): string {
  check(typeof value === "string" && value.length <= limit && value.isWellFormed() && !value.includes("\0"));
  return value.trim();
}

function parse(body: unknown) {
  check(body && typeof body === "object" && !Array.isArray(body));
  const row = body as Record<string, unknown>;
  const only = (...fields: string[]) => check(Object.keys(row).every(k => k === "op" || fields.includes(k)));
  if (row.op === "topics") { only(); return { op: "topics" as const }; }
  if (row.op === "list") {
    only("status", "offset", "q");
    const status = row.status === undefined ? "active" : row.status;
    const offset = row.offset === undefined ? 0 : row.offset;
    check(status === "active" || status === "draft");
    check(typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0);
    return { op: "list" as const, status, offset, q: field(row.q === undefined ? "" : row.q, 100).toLowerCase() };
  }
  const reference = () => {
    const id = field(row.id, 128);
    const version = field(row.version, 64);
    check(id && version);
    return { id, version };
  };
  if (row.op === "withdraw") {
    only("id", "version");
    return { op: "withdraw" as const, ...reference() };
  }
  check(row.op === "propose");
  only("id", "version", "category", "label", "value");
  const category = row.category as UserProfileCategory;
  check(USER_PROFILE_CATEGORIES.includes(category));
  const value = field(row.value, 800);
  const label = row.label === undefined ? "" : field(row.label, 80);
  check(value);
  return {
    op: "propose" as const, category, value, ...(label ? { label } : {}),
    ...(row.id !== undefined || row.version !== undefined ? reference() : {}),
  } satisfies MobileProfileChange;
}

// Only the authenticated, explicitly granted phone route supplies a device
// and a revocable signal. The phone never chooses an owner, source or scope.
export function createMobileProfile(resolve: () => UserProfileService | undefined) {
  async function query(deviceId: string, body: unknown, signal: AbortSignal, hasProfileGrant: () => boolean) {
    const service = resolve();
    const authorized = () => !!deviceId && !signal.aborted && hasProfileGrant?.() === true;
    if (!authorized()) throw new PeerError(403, "profile_disabled");
    if (!service) throw new PeerError(503, "profile_unavailable");
    const live = () => authorized() && resolve() === service;
    // The paired-device grant permits one logical profile scope only. The
    // service receives no workspace scope, even on a phone with library access.
    const scope = "global";
    const source = "mobile:" + createHash("sha256").update(deviceId).digest("hex").slice(0, 24);
    const ctx: RequestContext = {
      request_id: randomUUID(), session_id: "mcp:" + source, message: "", received_at: new Date().toISOString(),
      viewer: { role: "owner", user_id: OWNER_USER_ID, visible_scopes: [scope] }, location: { kind: "local" },
    };
    const input = parse(body);
    try {
      if (input.op !== "list" && input.op !== "topics") {
        if (!service.proposeFromMobile) throw new PeerError(503, "profile_unavailable");
        await service.proposeFromMobile(ctx, input, live);
        if (!live()) throw new PeerError(403, "profile_disabled");
        return { ok: true as const };
      }
      const entries = await service.listEntries(ctx, { scope });
      if (!live()) throw new PeerError(403, "profile_disabled");
      const now = Date.now();
      const visible = entries.filter(e => {
        if (e.user_id !== OWNER_USER_ID || e.scope !== scope || e.visibility !== "owner-private") return false;
        // Keep the desktop distinction between preferences and private
        // observations derived from reading habits or workspace contents.
        if (e.status === "active") return !isProfileObservation(e) && isCurrentInterest(e, now);
        return e.status === "draft" && e.origin === "inferred" && !e.pinned &&
          e.evidence.source_session_id === "agent:" + source;
      });
      if (input.op === "topics") {
        // Never project evidence, rejected drafts, inferred observations or other scopes.
        return { topics: [...new Set(visible.filter(e => e.status === "active" && e.category === "interest")
          .flatMap(e => confirmedInterestTopics(e, now)))].slice(0, 24) };
      }
      const active = visible.filter(e => e.status === "active").length;
      const matches = visible.filter(e => e.status === input.status && (!input.q ||
        (e.label ?? "").toLowerCase().includes(input.q) || e.value.toLowerCase().includes(input.q)));
      matches.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updated_at.localeCompare(a.updated_at));
      const end = input.offset + PAGE;
      return {
        active, drafts: visible.length - active, ...(end < matches.length ? { next: end } : {}),
        entries: matches.slice(input.offset, end).map(e => ({
          id: e.entry_id, category: e.category, value: e.value, ...(e.label ? { label: e.label } : {}),
          pinned: !!e.pinned, status: e.status, version: e.updated_at,
        })),
      };
    } catch (error) {
      if (!live()) throw new PeerError(403, "profile_disabled");
      if (error instanceof PeerError) throw error;
      if (error instanceof UserProfileError) {
        if (error.code === "INVALID_STATE") throw new PeerError(409, "profile_changed");
        if (error.code === "VALIDATION_ERROR") throw new PeerError(400, "invalid_request");
        if (error.code !== "STORAGE_ERROR") throw new PeerError(403, "profile_disabled");
      }
      throw new PeerError(503, "profile_unavailable");
    }
  }
  return { query };
}
