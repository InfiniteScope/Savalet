// Optional, standalone rendezvous service. No desktop code or data storage.
// Each channel joins one authorized desktop to a mobile TLS client. There is
// no destination parameter, socket dialer, file store or application key.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { WebSocketServer, WebSocket } from "ws";

const MiB = 1024 * 1024;
const MAX_FRAME = 64 * 1024;
const CHANNEL = /^\/mobile-link\/v1\/(desktop|phone|accept)\/([A-Za-z0-9_-]{24})$/;

export function createRelay(token, { limit = 128 * MiB, linkLimit = 3 * MiB, expires = Infinity } = {}) {
  if (!/^[a-zA-Z0-9_-]{43}$/.test(token) || !(expires > Date.now())) throw Error("Invalid relay configuration");
  const expected = Buffer.from("Bearer " + token);
  const hub = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });
  const rooms = new Map();
  const waiting = new Map();
  const alive = new Set();
  const stats = { links: 0, bytes: 0, denied: 0 };
  let windowStart = Date.now(), attempts = 0;
  const http = createServer({ headersTimeout: 5000, requestTimeout: 8000, maxHeaderSize: 4096 },
    (_req, res) => res.writeHead(404).end());
  http.maxConnections = 32;
  http.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    function reject(status = 403) {
      stats.denied++;
      socket.end("HTTP/1.1 " + status + " Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }
    if (Date.now() - windowStart >= 60_000) { windowStart = Date.now(); attempts = 0; }
    if (++attempts > 240 || Date.now() >= expires || stats.bytes >= limit || hub.clients.size >= 24)
      return reject(429);
    const match = CHANNEL.exec(req.url);
    if (!match || req.method !== "GET" || req.headers.origin !== undefined || req.headers["sec-websocket-protocol"])
      return reject();
    const [, role, id] = match;
    if (role !== "phone") {
      const auth = Buffer.from(req.headers.authorization ?? "");
      if (auth.length !== expected.length || !timingSafeEqual(expected, auth)) return reject();
    }
    const room = rooms.get(id);
    const pending = waiting.get(id);
    if (role === "desktop" && (room || rooms.size >= 4)) return reject(409);
    if (role === "phone" && (!room || room.control.readyState !== WebSocket.OPEN || room.links.size >= 4)) return reject(404);
    if (role === "accept" && (!pending || pending.phone.readyState !== WebSocket.OPEN)) return reject(404);
    hub.handleUpgrade(req, socket, head, ws => {
      ws.on("error", () => ws.terminate());
      alive.add(ws);
      ws.on("pong", () => alive.add(ws));
      ws.once("close", () => alive.delete(ws));
      if (role === "desktop") {
        const entry = { control: ws, links: new Set() };
        rooms.set(id, entry);
        ws.once("message", () => ws.terminate());
        ws.once("close", () => {
          rooms.delete(id);
          for (const link of entry.links) link.close();
        });
        ws.send("registered");
        return;
      }
      if (role === "phone") {
        const ticket = randomBytes(18).toString("base64url");
        let bytes = 0, closed = false;
        const timer = setTimeout(close, 10_000);
        const link = { phone: ws, desktop: null, close, attach };
        function close() {
          if (closed) return;
          closed = true;
          clearTimeout(timer);
          waiting.delete(ticket);
          room.links.delete(link);
          for (const end of [ws, link.desktop]) {
            if (end?.readyState === WebSocket.OPEN) end.close();
          }
        }
        function forward(to, data, binary) {
          if (closed) return;
          if (!binary || !data.length || to?.readyState !== WebSocket.OPEN ||
              (bytes += data.length) > linkLimit || stats.bytes + data.length > limit ||
              to.bufferedAmount > MiB || Date.now() >= expires) return close();
          stats.bytes += data.length;
          to.send(data, { binary: true });
        }
        function attach(desktop) {
          waiting.delete(ticket);
          clearTimeout(timer);
          const lifetime = setTimeout(close, 120_000);
          lifetime.unref();
          desktop.once("close", () => { clearTimeout(lifetime); close(); });
          link.desktop = desktop;
          desktop.on("message", (data, binary) => forward(ws, data, binary));
          stats.links++;
          ws.send("ready");
        }
        waiting.set(ticket, link);
        room.links.add(link);
        ws.once("close", close);
        ws.on("message", (data, binary) => forward(link.desktop, data, binary));
        room.control.send("connect " + ticket);
        return;
      }
      pending.attach(ws);
    });
  });
  const heartbeat = setInterval(() => {
    for (const ws of hub.clients) {
      if (!alive.delete(ws) || Date.now() >= expires) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.ping();
    }
  }, 25_000);
  heartbeat.unref();
  return {
    http, stats,
    close() {
      clearInterval(heartbeat);
      for (const ws of hub.clients) ws.terminate();
      hub.close();
      http.close();
      http.closeAllConnections();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const expires = Number(process.env.RELAY_UNTIL || Infinity);
  const service = createRelay(process.env.RELAY_TOKEN, { expires });
  service.http.listen(18797, "127.0.0.1");
  const stop = () => service.close();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  // Node clamps delays above 2^31-1 ms to 1 ms. Long grants need more than one timer.
  function expire() {
    const remaining = expires - Date.now();
    if (remaining <= 0) stop();
    else setTimeout(expire, Math.min(remaining, 2_147_483_647)).unref();
  }
  if (Number.isFinite(expires)) expire();
  // Aggregate counts only, never log URLs, addresses, tokens or messages.
  setInterval(() => console.log(JSON.stringify(service.stats)), 60_000).unref();
}
