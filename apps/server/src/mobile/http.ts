import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { MobileLibrary } from "./library.ts";
import type { Access } from "./library.ts";
import { PeerError } from "./library.ts";
import { phoneStream, type SendChunk } from "./stream.ts";

const MAX_BODY = 1024 * 1024;
const assets = new Map([
  ["/index.html", "text/html; charset=utf-8"],
  ["/app.css", "text/css; charset=utf-8"],
  ["/markdown.css", "text/css; charset=utf-8"],
  ...["pdf", "profile", "transfer", "agent", "insights", "offline"].map(name => [`/${name}.css`, "text/css; charset=utf-8"] as const),
  ...["app", "offline", "link", "pdf", "profile", "transfer", "agent", "insights", "signals", "capture", "library", "i18n", "sw", "knowledge", "markdown", "markdown-parser"].map(name => [`/${name}.js`, "text/javascript; charset=utf-8"] as const),
  ["/icon.svg", "image/svg+xml"], ["/icon-192.png", "image/png"], ["/icon-512.png", "image/png"],
  ["/manifest.webmanifest", "application/manifest+json"],
]);
const routes = new Set(["/api/mobile/pair", "/api/mobile/sync", "/api/mobile/revoke"]);

async function jsonBody(req: IncomingMessage) {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")
    || req.headers["content-encoding"]) throw new PeerError(400, "invalid_request");
  // Closing a socket while a bounded upload is still arriving can reset it
  // on Windows before the caller sees the 413. Discard modest overshoots
  // without buffering them. Never drain an unbounded body or parse overflow.
  const length = Number(req.headers["content-length"] ?? 0);
  const drainLimit = MAX_BODY + 64 * 1024;
  if (length > drainLimit) throw new PeerError(413, "too_large");
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > drainLimit) throw new PeerError(413, "too_large");
    if (length <= MAX_BODY && bytes <= MAX_BODY) chunks.push(chunk);
  }
  if (bytes > MAX_BODY) throw new PeerError(413, "too_large");
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
  } catch {
    throw new PeerError(400, "invalid_request");
  }
}

export type Grant = { access: Access; targetId?: string; chatTarget?: string; knowledgeIds?: string[]; autoKnowledge?: boolean; agent?: boolean; upload?: boolean; digest?: boolean; profile?: boolean };
export type Approval = (device: string, response: ServerResponse) => Promise<Access | Grant>;
type DeviceHooks = {
  relayHosts?: () => readonly string[];
  paired: (id: string, grant: Grant) => void;
  confirmed: (id: string) => void;
  revoked: (id: string) => void;
  chat: (id: string, body: unknown, response: ServerResponse, send?: SendChunk) => Promise<{ text: string }>;
  knowledge: (id: string, body: unknown, response: ServerResponse) => Promise<unknown>;
  digest?: DeviceHooks["knowledge"];
  profile?: DeviceHooks["knowledge"];
  transfer?: DeviceHooks["knowledge"];
  capabilities: (id: string) => { stream: boolean; knowledge: boolean };
};

export function mobileHandler(library: MobileLibrary, origin: () => string, approve?: Approval, hooks?: DeviceHooks) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const url = req.url === "/" ? "/index.html" : req.url ?? "";
    let stream: ReturnType<typeof phoneStream> | undefined;
    try {
      const expected = new URL(origin());
      // Match the externally configured origin exactly. Never infer it from forwarding headers.
      const { host, origin: source, "sec-fetch-site": site } = req.headers;
      if (approve && (source !== undefined || site !== undefined)) throw new PeerError(403, "forbidden");
      const previous = !!host && !!approve && hooks?.relayHosts?.().includes(host);
      if ((!previous && host !== expected.host) || (source !== undefined && source !== expected.origin)) throw new PeerError(403, "forbidden");
      const type = assets.get(url);
      if (!approve && type && req.method === "GET") {
        const asset = url === "/icon.svg" ? "../../../../assets/brand/savalet-icon-light.svg" : "../../../mobile/public" + url;
        const data = await readFile(new URL(asset, import.meta.url));
        res.writeHead(200, { "Content-Type": type }).end(data);
        return;
      }
      const chat = approve && hooks && (url === "/api/mobile/chat" || url === "/api/mobile/chat-stream");
      const knowledge = approve && hooks && url === "/api/mobile/knowledge";
      const extra = approve && (url === "/api/mobile/digest" ? hooks?.digest : url === "/api/mobile/transfer" ? hooks?.transfer : url === "/api/mobile/profile" ? hooks?.profile : undefined);
      const confirm = approve && hooks && url === "/api/mobile/confirm";
      if (req.method !== "POST" || !(routes.has(url) || chat || confirm || knowledge || extra)) throw new PeerError(404, "not_found");
      if (site !== undefined && site !== "same-origin") throw new PeerError(403, "forbidden");
      const auth = req.headers.authorization;
      if (url !== "/api/mobile/pair") library.authenticate(auth, false, url === "/api/mobile/revoke");
      const body = await jsonBody(req);
      // Each privileged transaction rechecks the credential after the async body read.
      if (res.destroyed) return;
      let result;
      if (url === "/api/mobile/pair") {
        const permission = approve ? await approve(library.validateInvite(body), res) : "append";
        if (res.destroyed) throw new PeerError(403, "denied");
        const grant = typeof permission === "string" ? { access: permission } : permission;
        const paired = library.pair(body, grant.access, !!hooks);
        hooks?.paired(paired.deviceId, grant);
        result = !hooks ? paired : { ...paired, confirmRequired: true, chat: !!grant.targetId,
          chatTarget: grant.chatTarget, capabilities: hooks.capabilities(paired.deviceId) };
      } else if (confirm) {
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length)
          throw new PeerError(400, "invalid_request");
        const id = library.authenticate(auth);
        hooks.confirmed(id);
        result = { ok: true, capabilities: hooks.capabilities(id) };
      } else if (extra && hooks) {
        result = await extra(library.authenticate(auth), body, res);
        hooks.confirmed(library.authenticate(auth));
      } else if (knowledge) {
        result = await hooks.knowledge(library.authenticate(auth), body, res);
        hooks.confirmed(library.authenticate(auth));
      } else if (chat) {
        if (url.endsWith("-stream")) stream = phoneStream(res);
        result = await hooks.chat(library.authenticate(auth), body, res, stream?.send);
        hooks.confirmed(library.authenticate(auth));
        if (stream) return stream.done(result);
      } else if (url === "/api/mobile/sync") {
        result = library.sync(body, auth);
        hooks?.confirmed(library.authenticate(auth));
      } else {
        const id = library.authenticate(auth, false, true);
        result = library.revoke(body, auth);
        hooks?.revoked(id);
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      const failure = error instanceof PeerError ? error : new PeerError(503, "unavailable");
      if (stream?.fail(failure) || res.headersSent) return;
      if (!req.complete) res.setHeader("Connection", "close");
      res.writeHead(failure.status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: failure.message }));
    }
  };
}
