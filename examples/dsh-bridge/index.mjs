// Native Cordis extension. Install explicitly in a trusted DSH profile.
// This module must never be evaluated as a Savalet vendor script.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as wire from "./protocol.mjs";

const { openRequest, sealResponse, maskBridgeText } = wire;

export const name = "savalet-dsh-bridge";
export const inject = ["knowledge", "tools"];
const provider = "dsh-knowledge";
const version = "0.5.2";
const tool = "knowledge_search";
const host = "127.0.0.1";
const route = "/savalet/v1";
const limit = 4;
const fail = error => ({ ok: false, error });
const denied = () => fail("DSH_DENIED");
const unavailable = () => fail("DSH_UNAVAILABLE");
const digest = data => createHash("sha256").update(data).digest("hex");

function profileLocation(config) {
  const path = config.profileDir || process.env.DSH_PROFILE_DIR;
  if (path) {
    if (!isAbsolute(path) || /^(?:\\\\|\/\/)/.test(path)) throw Error("Expected an absolute local DSH profile directory");
    return resolve(path);
  }
  // In both installations, the owning profile is the parent of vendor or node_modules.
  let dir = dirname(fileURLToPath(import.meta.url));
  while (dir !== parse(dir).root) {
    if (["vendor", "node_modules"].includes(dir.split(/[\\/]/).at(-1))) return dirname(dir);
    dir = dirname(dir);
  }
  throw Error("Specify the DSH profile directory in profileDir");
}

function privateFile(profile, port) {
  const folder = lstatSync(profile);
  const uid = process.getuid?.();
  if (realpathSync(profile) !== profile || !folder.isDirectory() || profile === parse(profile).root ||
      (uid !== undefined && (folder.uid !== uid || (folder.mode & 0o022)))) {
    throw Error("Use a private DSH profile directory");
  }
  const file = join(profile, "savalet-bridge.pair");
  const prefix = "SVD1." + port + ".";
  let fd;
  try {
    try {
      fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (fd !== undefined) {
      const key = randomBytes(32).toString("base64url");
      writeFileSync(fd, prefix + key + "\n", "ascii");
      return key;
    }
    const prior = lstatSync(file);
    if (!prior.isFile() || prior.nlink !== 1 || prior.size > 96) throw Error();
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (stat.ino !== prior.ino || stat.dev !== prior.dev || !stat.isFile() || stat.nlink !== 1 || stat.size > 96 ||
        (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077)))) throw Error();
    const code = readFileSync(fd, "utf8").trim();
    const key = code.slice(prefix.length);
    if (!code.startsWith(prefix) || !/^[A-Za-z0-9_-]{43}$/.test(key) ||
        Buffer.from(key, "base64url").toString("base64url") !== key) throw Error();
    return key;
  } catch {
    throw Error("Invalid or inaccessible savalet-bridge.pair in the DSH profile");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function packageIdentity(profile) {
  const dir = join(profile, "node_modules", provider);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (pkg.name !== provider || pkg.version !== version) throw Error("Requires dsh-knowledge 0.5.2 in the DSH profile");
  return digest(JSON.stringify([profile, provider, version, tool, "lexical", limit,
    ...["knowledge", "tool-knowledge"].map(part => digest(readFileSync(join(dir, "lib", part, "index.js"))))]));
}

function inspect(ctx, identity) {
  const knowledge = ctx.knowledge;
  const tools = ctx.tools;
  if (tools.get(tool)?.name !== tool || typeof tools.execute !== "function") return unavailable();
  if (!knowledge.isEnabled()) return denied();
  // 0.5.2 may run the configured reranker even in lexical mode, potentially
  // transferring a query to a remote provider. Reject instead of changing DSH settings.
  if (knowledge.getConfigFor(undefined)?.rerankModel !== "") return denied();
  const scope = knowledge.enabledScope();
  const ids = knowledge.enabledBases().map(base => base.id).sort();
  if (!ids.length || !ids.every(id => typeof id === "string" && id &&
      (scope === undefined || (Array.isArray(scope) && scope.includes(id))))) return denied();
  const fingerprint = digest(JSON.stringify([identity, scope === undefined ? "all" : "selected", ids]));
  return { ok: true, ids, fingerprint, scope: scope === undefined ? "all" : "selected" };
}

const text = value => typeof value === "string"
  ? value.toWellFormed().replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim() : "";

function focusStart(safe, query, limit) {
  if (!query || safe.length <= limit) return 0;
  // Match literal phrases first. Keep offsets in the original UTF-16 text.
  const literal = query.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  const exact = safe.search(new RegExp(literal, "iu"));
  if (exact >= 0) return Math.max(0, exact - Math.floor(limit / 3));
  // Lexical search can return several separated query words. Choose one
  // contiguous span covering the most distinct words, then the smallest gap.
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu))].slice(0, 12);
  if (terms.length < 2) return 0;
  const pattern = new RegExp(terms.sort((a, b) => b.length - a.length).join("|"), "giu");
  const latest = new Map();
  let start = 0, best = 1, span = Infinity;
  for (const match of safe.matchAll(pattern)) {
    const end = match.index + match[0].length;
    latest.set(match[0].toLowerCase(), match.index);
    let count = 0, left = end;
    for (const index of latest.values()) {
      if (end - index <= limit) { count++; left = Math.min(left, index); }
    }
    const width = end - left;
    if (count > 1 && (count > best || (count === best && width < span))) {
      best = count;
      span = width;
      start = Math.max(0, left - Math.floor((limit - width) / 3));
    }
  }
  return start;
}

function visibleWindow(raw, display, limit, query = "") {
  if (!raw || raw.length > 128 * 1024) return;
  const safe = maskBridgeText(raw);
  const start = Math.min(Math.max(0, safe.length - limit), focusStart(safe, query, limit));
  for (let at of start ? [start, 0] : [0]) {
    if (/[\uDC00-\uDFFF]/.test(safe[at])) at++;
    let end = Math.min(at + limit, safe.length);
    if (/[\uD800-\uDBFF]/.test(safe[end - 1])) end--;
    if (raw[at] === " ") at++;
    if (raw[end - 1] === " ") end--;
    // The host may omit evidence even when it leaves the structured hit
    // intact. Only publish a single contiguous span also visible in DSH.
    if (display.includes(raw.slice(at, end))) return { value: safe.slice(at, end), truncated: at > 0 || end < raw.length };
  }
}

function project(result, scope, query) {
  if (result?.isError !== false) return denied();
  const data = result.value;
  if (!data || data.query !== query || data.mode !== "lexical" || data.reranked !== false ||
      data.retrieval?.vector?.attempted !== false || data.retrieval?.lexical?.succeeded !== true ||
      !Array.isArray(data.hits) || data.hits.length > limit) return fail("DSH_FAILED");
  // Respect host-side content filters even when a plugin left the structured
  // value intact. Do not recover a suppressed excerpt from the raw result.
  if (!Array.isArray(result.content)) return denied();
  const display = text(result.content.filter(item => item?.type === "text")
    .map(item => item.text).join(" ")).slice(0, 128 * 1024);
  const hits = [];
  for (const hit of data.hits) {
    if (!scope.includes(hit?.baseId)) return denied();
    if (!Number.isFinite(hit.score) || hit.score <= 0) continue;
    const title = visibleWindow(text(hit.documentTitle).replace(/\[/g, "(").replace(/\]/g, ")"), display, 120);
    const excerpt = visibleWindow(text(hit.text), display, 600, query);
    if (!title || !excerpt) continue;
    const truncated = title.truncated || excerpt.truncated;
    hits.push({ title: title.value, excerpt: excerpt.value,
      ...(truncated || title.value.length === 120 || excerpt.value.length === 600 ? { truncated } : {}) });
  }
  return { ok: true, hits };
}

function dispatcher(ctx, identity) {
  let current;
  // The original plugin's guard and every other DSH policy still run. The bridge's
  // extra guard only narrows its own single call, including changes during approval.
  ctx.tools.guard(exec => {
    if (!current || exec.callId !== current.id) return;
    const state = inspect(ctx, identity);
    const args = exec.arguments;
    if (exec.name !== tool || !state.ok || state.fingerprint !== current.fingerprint ||
        !args || Object.keys(args).length !== 3 || args.query !== current.query ||
        args.mode !== "lexical" || args.topK !== limit) return "DSH bridge access revoked";
    current.guarded = true;
  });
  return async (request, signal) => {
    if (current) return fail("DSH_BUSY");
    const state = inspect(ctx, identity);
    if (!state.ok) return state;
    const allowed = request.action === "info" ? ["action", "time", "id"] : ["action", "time", "id", "query", "fingerprint"];
    if (!Object.keys(request).every(key => allowed.includes(key))) return denied();
    const { fingerprint } = state;
    if (request.action === "info") return { ok: true, provider, version, tool, fingerprint,
      scope: state.scope, base_count: state.ids.length };
    if (request.fingerprint !== fingerprint) return fail("DSH_CHANGED");
    const query = request.query;
    if (typeof query !== "string" || !query.trim() || query.length > 180 ||
        /[\p{Cc}\p{Cf}\\/@]|SVD1\.|\.\./u.test(query)) return denied();
    const id = randomUUID();
    current = { id, query: query.trim(), fingerprint, guarded: false };
    try {
      const args = { query: query.trim(), mode: "lexical", topK: limit };
      const batch = await ctx.tools.execute({
        calls: [{ type: "tool-call", name: tool, id, arguments: JSON.stringify(args) }], signal,
      });
      if (signal.aborted || !current.guarded || batch?.results?.length !== 1 ||
          batch.results[0].callId !== id) return denied();
      if (inspect(ctx, identity).fingerprint !== fingerprint) return fail("DSH_CHANGED");
      return project(batch.results[0].result, state.ids, args.query);
    } finally {
      current = undefined;
    }
  };
}

function listener(port, key, dispatch, shutdown) {
  const recent = new Map();
  const started = Date.now();
  return async (req, res) => {
    const reject = (status = 401) => { res.writeHead(status, { Connection: "close" }); res.end(); };
    const headers = req.headers;
    if (req.socket.remoteAddress !== host || headers.host !== host + ":" + port ||
        req.url !== route || req.method !== "POST" || headers["content-type"] !== "application/json" ||
        Object.keys(headers).some(k => k.startsWith("sec-fetch-") ||
          ["origin", "referer", "transfer-encoding", "content-encoding", "expect", "upgrade"].includes(k)) ||
        !/^\d{1,4}$/.test(headers["content-length"] ?? "") || +headers["content-length"] > 4096) return reject();
    let request;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      request = openRequest(Buffer.concat(chunks).toString("utf8"), key);
      const now = Date.now();
      for (const [id, until] of recent) if (until < now) recent.delete(id);
      if (request.time < started || recent.has(request.id)) return reject();
      // Keep unexpired IDs. Only a fresh, authenticated request may learn
      // the bridge is at capacity. The Savalet client maps 429 to DSH_BUSY.
      if (recent.size >= 180) return reject(429);
      recent.set(request.id, now + 61_000);
    } catch { return reject(); }
    if (res.destroyed || shutdown.aborted) return;
    const cancel = new AbortController();
    res.once("close", () => cancel.abort());
    const signal = AbortSignal.any([shutdown, cancel.signal, AbortSignal.timeout(4_000)]);
    let value;
    try { value = await dispatch(request, signal); }
    catch { value = unavailable(); }
    if (res.destroyed) return;
    let body = sealResponse(value, key, request.id);
    if (Buffer.byteLength(body) > 65536) body = sealResponse(fail("DSH_FAILED"), key, request.id);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" });
    res.end(body);
  };
}

export async function apply(ctx, config = {}) {
  if (typeof maskBridgeText !== "function") throw Error("Update both savalet-dsh-bridge index.mjs and protocol.mjs");
  const port = config.port ?? 39871;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error("Invalid port");
  const profile = profileLocation(config);
  const identity = packageIdentity(profile);
  const key = privateFile(profile, port);
  const cancel = new AbortController();
  const dispatch = dispatcher(ctx, identity);
  const handle = listener(port, key, dispatch, cancel.signal);
  const server = createServer({ maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 5000 },
    (req, res) => { handle(req, res).catch(() => res.destroy()); });
  server.maxConnections = 8;
  server.on("checkContinue", (_req, res) => { res.writeHead(401, { Connection: "close" }); res.end(); });
  server.setTimeout(5_000, socket => socket.destroy());
  ctx.effect(() => () => {
    cancel.abort();
    server.closeAllConnections();
    server.close();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port, exclusive: true }, resolve);
  });
}
