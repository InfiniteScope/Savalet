import { createHash, randomUUID } from "node:crypto";
import type { WorkspaceConfig } from "../config.ts";
import type { AccessManager } from "./device-access.ts";
import { PeerError } from "./library.ts";
import type { MobileKnowledge } from "./knowledge.ts";

type Target = { workspaceId: string; docId: string; version: string };
type Proposal = {
  id: string; deviceId: string; deviceName: string; folder: string; title: string; text: string;
  mode: "create" | "update"; createdAt: number;
};
type Receipt = { id: string; title: string; mode: Proposal["mode"]; label: string; status: "pending" | "saved" | "rejected" | "conflict"; createdAt: number };
type Transfer = {
  digest: string; nonce: string; workspaceId: string; target?: Target; receipt: Receipt;
  proposal?: Proposal; saving?: boolean;
};
export type MobileWrite = (input: {
  workspace: WorkspaceConfig; path: string; text: string; update?: Target; valid: () => boolean;
}) => Promise<"saved" | "conflict" | "failed">;

const validId = (id: unknown): id is string => typeof id === "string" && /^[\w.:-]{1,160}$/.test(id);
const invalid = () => new PeerError(400, "invalid_request");
const changed = () => new PeerError(403, "knowledge_changed");
const conflict = () => new PeerError(409, "document_changed");

// The handset can propose text, never a path or a write. Only a separate
// local owner decision can commit exactly the bytes shown in the preview.
export function mobileTransfers(access: AccessManager, library: MobileKnowledge | undefined, write?: MobileWrite) {
  const sessions = new Map<string, Map<string, Transfer>>();
  function enable(id: string, enabled: boolean) {
    if (!enabled || !write) sessions.delete(id);
    else if (!sessions.has(id)) sessions.set(id, new Map());
  }
  function check(device: string, workspaceId: string) {
    const ws = library?.resolveWorkspace?.(workspaceId);
    if (!ws?.allow_owner_write || !access.ids(device).includes(workspaceId)) throw changed();
    return ws;
  }
  // A filename alone does not prove provenance. Only this device's approved
  // creates under the same live folder grant unlock the revision entry.
  function canRevise(device: string, workspaceId: string, path: string) {
    return access.ids(device).includes(workspaceId) &&
      [...(sessions.get(device)?.values() ?? [])].some(row =>
        !row.target && row.receipt.status === "saved" && row.workspaceId === workspaceId && row.receipt.title === path);
  }
  async function verify(device: string, workspaceId: string, target?: Target) {
    const scope = access.scope(device);
    const result = await scope.query(target ? { op: "read", ...target } : { op: "list" }, AbortSignal.timeout(12_000));
    if (!target) {
      if (!("workspaces" in result) || !result.workspaces.some(w => w.id === workspaceId)) throw changed();
    } else if (!("item" in result) || result.item.workspaceId !== workspaceId || result.item.docId !== target.docId ||
      result.item.version !== target.version || !canRevise(device, workspaceId, result.item.path)) throw conflict();
    return { scope, path: "item" in result ? result.item.path : undefined };
  }
  async function query(device: string, deviceName: string, input: unknown) {
    const entries = sessions.get(device);
    if (!entries) throw new PeerError(403, "upload_disabled");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid();
    const { op, workspaceId, docId, version, nonce, text } = input as Record<string, unknown>;
    if (op === "status" && Object.keys(input).length === 1) {
      const ids = access.ids(device);
      return { receipts: [...entries.values()].filter(t => ids.includes(t.workspaceId)).map(t => t.receipt).reverse().slice(0, 50) };
    }
    if (op !== "submit" || !validId(workspaceId) || !validId(nonce) ||
      typeof text !== "string" || !text.trim() || text.length > 8192 || text.includes("\0") || !text.isWellFormed()) throw invalid();
    const update = docId !== undefined || version !== undefined;
    if (Object.keys(input).length !== (update ? 6 : 4) || (update && !(validId(docId) && validId(version)))) throw invalid();
    const target = update ? { workspaceId, docId: docId as string, version: version as string } : undefined;
    const digest = createHash("sha256").update(JSON.stringify([workspaceId, target, text])).digest("hex");
    const existing = () => {
      const old = entries.get(nonce);
      if (old && old.digest !== digest) throw new PeerError(409, "id_conflict");
      return old?.receipt;
    };
    const ws = check(device, workspaceId);
    const previous = existing();
    if (previous) return { receipt: previous };
    const { scope, path } = await verify(device, workspaceId, target);
    scope.current();
    if (sessions.get(device) !== entries || check(device, workspaceId) !== ws) throw changed();
    const duplicate = existing();
    if (duplicate) return { receipt: duplicate };
    if (entries.size >= 500 || [...entries.values()].filter(t => t.proposal).length >= 10)
      throw new PeerError(429, "busy");
    const id = randomUUID(), createdAt = Date.now();
    const title = path ?? ("Mobile-" + id + ".md");
    const label = Array.from(text.trim().split(/\r?\n/, 1)[0]!).slice(0, 48).join("");
    const receipt: Receipt = { id, title, label, mode: target ? "update" : "create", createdAt, status: "pending" };
    entries.set(nonce, { nonce, digest, target, workspaceId, receipt,
      proposal: { id, deviceId: device, deviceName, folder: ws.name, title, mode: target ? "update" : "create", text, createdAt } });
    return { receipt };
  }

  function pending() {
    return [...sessions.values()].flatMap(rows => [...rows.values()].flatMap(t => t.proposal ? [t.proposal] : []));
  }
  async function decide(id: string, allow: boolean, valid: () => boolean) {
    const proposal = pending().find(t => t.id === id);
    if (!proposal || !write || !valid()) return "stale";
    const device = proposal.deviceId;
    const entries = sessions.get(device)!;
    const row = [...entries.values()].find(t => t.proposal === proposal)!;
    if (row.saving) return "busy";
    if (!allow) { row.receipt.status = "rejected"; delete row.proposal; return "ok"; }
    row.saving = true;
    try {
      const ws = check(device, row.workspaceId);
      const { scope, path } = await verify(device, row.workspaceId, row.target);
      if (row.target && path !== proposal.title) throw conflict();
      const live = () => {
        try {
          scope.current();
          return valid() && sessions.get(device) === entries && check(device, row.workspaceId) === ws;
        } catch { return false; }
      };
      if (!live()) return "stale";
      const status = await write({ workspace: ws, path: proposal.title, text: proposal.text, update: row.target, valid: live });
      if (status === "failed") return status;
      row.receipt.status = status;
      delete row.proposal;
      return status === "saved" ? "ok" : "conflict";
    } catch (e) {
      if (e instanceof PeerError && (e.status === 409 || e.status === 404)) {
        row.receipt.status = "conflict";
        delete row.proposal;
        return "conflict";
      }
      return "failed";
    } finally { row.saving = false; }
  }
  return {
    query, pending, decide, enable, canRevise, enabled: (device: string) => sessions.has(device),
    revoke(device: string) { sessions.delete(device); },
    prune(device: string, ids: string[]) {
      const records = sessions.get(device);
      if (records) for (const [nonce, row] of records) {
        if (!ids.includes(row.workspaceId)) records.delete(nonce);
      }
    },
    close() { sessions.clear(); },
  };
}
