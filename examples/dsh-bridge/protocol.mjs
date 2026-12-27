// Shared by the standalone DSH extension and Savalet. Built-ins only.
// The loopback port is not an identity. Never send the pairing secret or
// unprotected search terms to the listener, even after a successful probe.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function secret(key) {
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(key)) throw Error("Invalid pairing key");
  const bytes = Buffer.from(key, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== key) throw Error("Invalid pairing key");
  return bytes;
}

function seal(value, key, purpose) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret(key), nonce);
  cipher.setAAD(Buffer.from("Savalet/DSH/v1/" + purpose));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return JSON.stringify({ packet: Buffer.concat([nonce, data, cipher.getAuthTag()]).toString("base64url") });
}

function open(body, key, purpose, limit) {
  if (typeof body !== "string" || body.length > limit) throw Error("Invalid envelope");
  const { packet } = JSON.parse(body);
  if (typeof packet !== "string" || !/^[a-zA-Z0-9_-]+$/.test(packet)) throw Error("Invalid packet");
  const raw = Buffer.from(packet, "base64url");
  if (raw.length < 30) throw Error("Incomplete packet");
  const decipher = createDecipheriv("aes-256-gcm", secret(key), raw.subarray(0, 12));
  decipher.setAAD(Buffer.from("Savalet/DSH/v1/" + purpose));
  decipher.setAuthTag(raw.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString("utf8"));
}

export function sealRequest(params, key) {
  const id = randomBytes(16).toString("hex");
  return { id, body: seal({ ...params, id, time: Date.now() }, key, "request") };
}

export function openRequest(body, key) {
  const value = open(body, key, "request", 4096);
  if (typeof value.id !== "string" || !/^[a-f0-9]{32}$/.test(value.id) ||
      !Number.isSafeInteger(value.time) || Math.abs(value.time - Date.now()) > 30_000 ||
      !["info", "search"].includes(value.action)) throw Error("Invalid request");
  return value;
}

export function sealResponse(value, key, id) {
  return seal(value, key, "reply/" + id);
}

export function openResponse(body, key, id) {
  return open(body, key, "reply/" + id, 65536);
}

// This standalone vendor plugin cannot import Savalet packages. Suppress
// credential and path spans *before* clipping can separate them from their
// prefixes. Keep UTF-16 offsets for the exact host display check in the plugin.
export function maskBridgeText(value) {
  const cover = match => "*".repeat(match.length);
  return value
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, cover)
    .replace(/SVD1\.\d{4,5}\.[\w-]{43}|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[\w-]{35}\b/g, cover)
    .replace(/\b(?:sk-|(?:sk|rk)_(?:live|test)_|github_pat_|gh[pousr]_|glpat-|xox[baprs]-|hf_|npm_)[\w-]{8,}/gi, cover)
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, cover)
    .replace(/\b(?:Bearer|Basic)\s+[\w.~+\/=-]{8,}/gi, cover)
    // Match quoted JSON keys and keep escaped delimiters inside the value.
    .replace(/\b(?:api[_-]?key|access[_-]?key|private[_-]?key|(?:client[_-]?)?secret|password|passwd|authorization|(?:(?:auth|id|access|refresh)[_-]?)?token)\b["'\x60]?\s*[:=]\s*(?:"(?:\\.|[^"\\])*(?:"|\\?$)|'(?:\\.|[^'\\])*(?:'|\\?$)|\x60(?:\\.|[^\x60\\])*(?:\x60|\\?$)|[^\s,;"'\x60<>]+)/gi, cover)
    .replace(/(["'\x60])(?:file:\/\/|[a-z]:[\\/]|\\\\|~[\\/]|\/(?:home|Users|root|var|etc|tmp|opt|mnt|srv|usr|private|Volumes|System|Library)\/)[^"'\x60]*\1/gi, cover)
    // Unquoted paths can contain spaces. Keep the whole path masked even
    // when the drive or home prefix falls outside the returned window.
    .replace(/(?:file:\/\/|\b[a-z]:[\\/]|\\\\|~[\\/]|\/(?:home|Users|root|var|etc|tmp|opt|mnt|srv|usr|private|Volumes|System|Library)\/)[^"'\x60<>，。；;]*?(?:\.[a-z0-9]{1,12}(?=\s|$)|(?=["'\x60<>，。；;]|$))/gi, cover);
}
