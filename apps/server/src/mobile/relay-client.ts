import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { WebSocket, createWebSocketStream } from "ws";

import type { RelayConfig } from "./relay-config.ts";

// The relay has no address to dial on this machine. An authenticated control
// channel only lets it deliver opaque TLS records to the dedicated peer server.
export function connectRelay(config: RelayConfig, incoming: (stream: Duplex) => void) {
  const id = randomBytes(18).toString("base64url");
  let state: "connecting" | "online" | "retrying" | "off" = "connecting";
  let stopped = false, attempt = 0;
  let timer: NodeJS.Timeout | undefined;
  const sockets = new Set<WebSocket>();
  function open(endpoint: string) {
    const socket = new WebSocket("wss://" + config.host + "/mobile-link/v1/" + endpoint, {
      headers: { Authorization: "Bearer " + config.token }, handshakeTimeout: 8500,
      maxPayload: 65536, perMessageDeflate: false, followRedirects: false, rejectUnauthorized: true,
    });
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.terminate());
    return socket;
  }
  function register() {
    if (stopped) return;
    if (config.until && config.until <= Date.now()) return close();
    const socket = open("desktop/" + id);
    let last = Date.now();
    const ping = setInterval(() => {
      if ((config.until && config.until <= Date.now())) return close();
      if (Date.now() - last > 50_000) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) socket.ping();
    }, 20_000).unref();
    socket.on("pong", () => { last = Date.now(); });
    socket.on("message", (message, binary) => {
      if (stopped || binary || !Buffer.isBuffer(message) || message.length > 40) return socket.terminate();
      if (message.toString() === "registered") {
        state = "online";
        attempt = 0;
        return;
      }
      const ticket = /^connect ([\w-]{24})$/.exec(message.toString())?.[1];
      if (!ticket || state !== "online" || sockets.size >= 5) return;
      const data = open("accept/" + ticket);
      data.once("open", () => {
        if (stopped || socket.readyState !== WebSocket.OPEN) return data.terminate();
        // No cleartext application messages on data channels.
        const stream = createWebSocketStream(data);
        stream.on("error", () => data.terminate());
        incoming(stream);
      });
    });
    socket.once("close", () => {
      clearInterval(ping);
      if (stopped) return;
      state = "retrying";
      for (const active of sockets) active.terminate();
      const wait = Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5));
      timer = setTimeout(register, wait + Math.random() * 500).unref();
    });
  }
  function close() {
    stopped = true;
    state = "off";
    clearTimeout(timer);
    for (const socket of sockets) socket.terminate();
  }
  register();
  return { id, state: () => state, close };
}
