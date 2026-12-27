import { request } from "node:http";
import { redactText } from "@savalet/policy-core";
import * as wire from "../../../../examples/dsh-bridge/protocol.mjs";
import type { Search } from "../../../../examples/dsh-bridge/protocol.mjs";
import { ExtensionError, object } from "./mcp.ts";

// This is not an arbitrary RPC client. No caller controls the host, path,
// method, headers, search mode, result count or choice of DSH tool.
interface Peer { port: number; key: string }
export interface DshBridge extends Peer {
  kind: "dsh";
  id: string;
  name: "DSH";
  enabled: boolean;
  provider: "dsh-knowledge";
  version: string;
  tool: "knowledge_search";
  fingerprint: string;
  base_count?: number;
  scope?: "all" | "selected";
}
const fail = (code: string): never => { throw new ExtensionError(code); };
const isKey = (key: unknown): key is string =>
  typeof key === "string" && /^[\w-]{43}$/.test(key) && Buffer.from(key, "base64url").toString("base64url") === key;
const validPort = (port: unknown): port is number =>
  typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65535;
const version = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][a-z0-9.+-]{1,42})?$/i;
type DshInfo = Pick<DshBridge, "provider" | "version" | "tool" | "fingerprint" | "scope" | "base_count">;
function metadata(value: Record<string, unknown>): DshInfo | undefined {
  const { provider, version: release, tool, fingerprint } = value;
  if (provider !== "dsh-knowledge" || tool !== "knowledge_search" || typeof release !== "string" ||
      !version.test(release) || typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) return;
  const { scope, base_count } = value;
  const info = { provider, version: release, tool, fingerprint } as const;
  if (scope === undefined && base_count === undefined) return info;
  if ((scope !== "all" && scope !== "selected") || typeof base_count !== "number" ||
      !Number.isSafeInteger(base_count) || base_count < 1) return;
  return { ...info, scope, base_count } as const;
}
export function validDsh(entry: Record<string, unknown>) {
  return entry.name === "DSH" && validPort(entry.port) && isKey(entry.key) && !!metadata(entry);
}

async function call({ port, key }: Peer, params: Search, signal: AbortSignal) {
  // A partially upgraded local runtime must not start an unmasked request.
  // Old remote bridges continue to speak the same authenticated wire format.
  if (typeof wire.maskBridgeText !== "function") return fail("DSH_UNAVAILABLE");
  const { id, body } = wire.sealRequest(params, key);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(params.action === "info" ? 2500 : 5000)]);
  try {
    const res = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1", port, method: "POST", path: "/savalet/v1", signal: deadline,
        agent: false, maxHeaderSize: 4096,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      }, resolve);
      req.on("error", reject);
      req.end(body);
    });
    try {
      if (res.statusCode === 401 || res.statusCode === 403) return fail("DSH_AUTH_FAILED");
      if (res.statusCode === 429) return fail("DSH_BUSY");
      if (res.statusCode !== 200 || res.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
        return fail("DSH_UNAVAILABLE");
      }
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of res) {
        if ((size += chunk.length) > 65536) return fail("DSH_FAILED");
        chunks.push(chunk);
      }
      let result: unknown;
      try { result = wire.openResponse(Buffer.concat(chunks).toString("utf8"), key, id); }
      catch { return fail("DSH_AUTH_FAILED"); }
      if (!object(result)) return fail("DSH_FAILED");
      if (result.ok === true) return result;
      const error = result.error;
      return fail(typeof error === "string" && ["DSH_BUSY", "DSH_DENIED", "DSH_CHANGED", "DSH_UNAVAILABLE"].includes(error)
        ? error : "DSH_FAILED");
    } finally { res.destroy(); }
  } catch (error) {
    if (signal.aborted) return fail("EXTENSION_REVOKED");
    if (error instanceof ExtensionError) throw error;
    return fail("DSH_UNAVAILABLE");
  }
}

export async function previewDsh(pair: unknown, signal: AbortSignal) {
  const match = typeof pair === "string" && /^SVD1\.([1-9]\d{3,4})\.([\w-]{43})$/.exec(pair.trim());
  if (!match || !validPort(Number(match[1])) || !isKey(match[2])) return fail("DSH_PAIR_INVALID");
  const peer = { port: Number(match[1]), key: match[2] };
  const info = metadata(await call(peer, { action: "info" }, signal));
  if (!info) return fail("DSH_CHANGED");
  return { ...peer, ...info };
}

export async function verifyGrant(item: DshBridge, signal: AbortSignal) {
  // The user may spend several minutes reading the preview while DSH's
  // scope changes. Never silently accept a different set of knowledge bases.
  const live = metadata(await call(item, { action: "info" }, signal));
  if (!live || live.fingerprint !== item.fingerprint || live.version !== item.version ||
      live.scope !== item.scope || live.base_count !== item.base_count) fail("DSH_CHANGED");
}

export function dshQuery(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 180 &&
    !/[\p{Cc}\p{Cf}\\/@]|SVD1\.|\.\./u.test(value) && redactText(value) === value;
}

function boundedText(value: string, limit: number) {
  const clean = redactText(wire.maskBridgeText(value.toWellFormed()));
  const end = /[\uD800-\uDBFF]/.test(clean[limit - 1] ?? "") ? limit - 1 : limit;
  return { value: clean.slice(0, end), truncated: clean.length > end || !value.isWellFormed() };
}

export async function searchDsh(peer: DshBridge, query: unknown, signal: AbortSignal) {
  if (!dshQuery(query)) return fail("INVALID_ARGUMENTS");
  const result = await call(peer, { action: "search", query, fingerprint: peer.fingerprint }, signal);
  if (!Array.isArray(result.hits) || result.hits.length > 4) return fail("DSH_FAILED");
  return result.hits.map((hit: unknown) => {
    if (!object(hit) || typeof hit.title !== "string" || typeof hit.excerpt !== "string" ||
        !hit.excerpt.trim()) return fail("DSH_FAILED");
    // Older bridges omit the clipping flag and may cut an emoji in half.
    // Treat a full-size unmarked field conservatively as a partial result.
    const title = boundedText(hit.title, 120);
    const excerpt = boundedText(hit.excerpt, 600);
    const truncated = title.truncated || excerpt.truncated || hit.truncated === true ||
      (hit.truncated !== false && (hit.title.length >= 120 || hit.excerpt.length >= 600));
    // No locators, source URLs, metadata, IDs or raw IPC structures.
    return { title: title.value, excerpt: excerpt.value, ...(truncated ? { truncated: true } : {}) };
  });
}
