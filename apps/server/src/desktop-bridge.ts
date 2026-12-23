import { request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { DesktopCloseMode, DesktopShellRequest, DesktopTarget } from "@savalet/contracts/desktop-shell";
import type { Duplex } from "node:stream";

export interface DesktopFolderPickResult {
  cancelled: boolean;
  path?: string;
  unavailable?: boolean;
  message?: string;
}

export interface DesktopBridgeClient {
  pickFolder(): Promise<DesktopFolderPickResult>;
  openPtyStream?(id: string, cursor: number, key: string, client: Duplex, authorized: () => boolean): void;
  request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; body?: unknown }>;
}

export const COMPANION_PLUGIN_ID = "desktop-companion";
export const HARNESS_DOCK_PLUGIN_ID = "harness-dock";
const PTY_PRESETS = new Set(["shell", "claude", "codex", "opencode", "agy", "kimi", "dsh"]);

export function createDesktopBridgeClient(env: NodeJS.ProcessEnv): DesktopBridgeClient | null {
  const url = env.SAVALET_DESKTOP_BRIDGE_URL ?? "";
  const token = env.SAVALET_DESKTOP_BRIDGE_TOKEN ?? "";
  const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(url)?.[1];
  if (env.SAVALET_DESKTOP_HOST !== "1" || !port || Number(port) > 65535 || !/^[!-~]+$/.test(token)) return null;

  async function request(
    method: "GET" | "POST" | "DELETE", path: string, body?: Record<string, unknown>, timeout = 10_000,
  ) {
    if (!path.startsWith("/desktop/") || path.includes("\\") || /[\r\n]/.test(path)) {
      throw new Error("INVALID_DESKTOP_BRIDGE_ROUTE");
    }
    const response = await fetch(url + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
      headers: {
        Authorization: "Bearer " + token,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as unknown : undefined };
  }

  return {
    request: (method, path, body) => request(method, path, body),
    openPtyStream(id, cursor, key, client, authorized) {
      if (!/^pty_[a-f0-9]{32}$/.test(id) || !Number.isSafeInteger(cursor) || cursor < 0) {
        client.destroy();
        return;
      }
      // Rebuild the handshake. Neither cookies nor caller-supplied proxy headers
      // reach the native host, and the bridge credential stays out of the WebView.
      const upstream = httpRequest(url + "/desktop/pty/sessions/" + id + "/stream?cursor=" + cursor, {
        agent: false,
        headers: { Authorization: "Bearer " + token, Connection: "Upgrade", Upgrade: "websocket",
          "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": key },
      });
      const timeout = setTimeout(() => client.destroy(), 5000);
      client.once("close", () => { clearTimeout(timeout); upstream.destroy(); });
      upstream.on("error", () => client.destroy());
      upstream.on("response", response => { response.destroy(); client.destroy(); });
      upstream.on("upgrade", (response, native, head) => {
        clearTimeout(timeout);
        const accept = response.headers["sec-websocket-accept"];
        if (client.destroyed || !authorized() || response.statusCode !== 101 || typeof accept !== "string") {
          native.destroy();
          client.destroy();
          return;
        }
        native.setNoDelay(true);
        client.once("close", () => native.destroy());
        native.on("error", () => client.destroy());
        native.once("close", () => client.end());
        client.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
          "Sec-WebSocket-Accept: " + accept + "\r\n\r\n");
        if (head.length) client.write(head);
        native.pipe(client);
        client.pipe(native);
      });
      upstream.end();
    },
    async pickFolder() {
      const { status, body } = await request("POST", "/desktop/pick-folder", undefined, 120_000);
      if (status !== 200 || !body || typeof body !== "object" || !("cancelled" in body) ||
          typeof body.cancelled !== "boolean") throw new Error("DESKTOP_FOLDER_PICK_FAILED");
      return body as DesktopFolderPickResult;
    },
  };
}

/** Only the desktop owner may upgrade a single, already-authorized PTY. */
export function attachTerminalStreams(server: Server, bridge: DesktopBridgeClient, allowed: (req: IncomingMessage) => boolean) {
  const live = new Map<Duplex, () => boolean>();
  function closeAll() {
    for (const client of live.keys()) client.destroy();
    live.clear();
  }
  server.on("upgrade", (req, client, head) => {
    client.on("error", () => client.destroy());
    const match = /^\/api\/admin\/desktop\/pty\/sessions\/(pty_[a-f0-9]{32})\/stream\?cursor=(\d{1,16})$/.exec(req.url ?? "");
    const key = req.headers["sec-websocket-key"];
    if (!bridge.openPtyStream || !match || live.size >= 16 || head.length || req.method !== "GET" ||
        req.headers.upgrade?.toLowerCase() !== "websocket" || req.headers["sec-websocket-version"] !== "13" ||
        typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(key) ||
        !req.headers.origin || !isSameOriginDesktopRequest(req) ||
        new URL(req.headers.origin).port !== String(req.socket.localPort) || !allowed(req)) {
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    req.socket.setNoDelay(true);
    const authorized = () => allowed(req);
    live.set(client, authorized);
    client.once("close", () => live.delete(client));
    bridge.openPtyStream(match[1]!, Number(match[2]), key, client, authorized);
  });
  const recheck = setInterval(() => {
    for (const [client, authorized] of live) if (!authorized()) client.destroy();
  }, 2000);
  recheck.unref();
  server.once("close", () => clearInterval(recheck));
  return closeAll;
}

export function isSameOriginDesktopRequest(req: IncomingMessage): boolean {
  const host = req.headers.host ?? "";
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::[1-9][0-9]{0,4})?$/i.test(host)) return false;
  const source = req.headers.origin ?? req.headers.referer;
  const fetchSite = req.headers["sec-fetch-site"];
  if (fetchSite !== undefined && fetchSite !== "same-origin") return false;
  if (source !== undefined) {
    try {
      return new URL(source).origin === new URL("http://" + host).origin;
    } catch {
      return false;
    }
  }
  return fetchSite === "same-origin" ||
    (req.method === "POST" && req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() === "application/json");
}

export function isPtyPreset(value: unknown): value is string {
  return typeof value === "string" && PTY_PRESETS.has(value);
}

const closeMode = (x: unknown): x is DesktopCloseMode => x === "ask" || x === "tray" || x === "exit";
const targets: readonly DesktopTarget[] = ["main", "new_chat", "search", "discovery", "settings", "models", "plugins", "session"];

// Never forward renderer-supplied activation flags, arbitrary key combinations or URLs.
export function parseDesktopShellRequest(body: Record<string, unknown>): DesktopShellRequest | undefined {
  const only = (...keys: string[]) => Object.keys(body).every((k) => k === "action" || keys.includes(k));
  const { action, dark, english, close_mode, hotkey, notify_on_complete, notification_style, font_scale, decision, remember, target, session_id } = body;
  switch (action) {
    case "connect":
      if (only("dark", "english") && typeof dark === "boolean" && typeof english === "boolean") {
        return { action, dark, english };
      }
      break;
    case "decide":
      if (only("decision", "remember") && closeMode(decision) && typeof remember === "boolean") {
        return { action, decision, remember };
      }
      break;
    case "preferences":
      if (only("close_mode", "hotkey", "notify_on_complete", "notification_style", "font_scale") &&
          (close_mode !== undefined || hotkey !== undefined || notify_on_complete !== undefined || notification_style !== undefined || font_scale !== undefined) &&
          (font_scale === undefined || font_scale === "sm" || font_scale === "md" || font_scale === "lg" || font_scale === "xl") &&
          (notification_style === undefined || notification_style === "system" || notification_style === "popup") &&
          (notify_on_complete === undefined || typeof notify_on_complete === "boolean") &&
          (close_mode === undefined || closeMode(close_mode)) &&
          (hotkey === undefined || hotkey === "space" || hotkey === "j" || hotkey === "off")) {
        return { action, ...(close_mode && { close_mode }), ...(hotkey && { hotkey }),
          ...(font_scale && { font_scale }),
          ...(notify_on_complete !== undefined && { notify_on_complete }), ...(notification_style && { notification_style }) };
      }
      break;
    case "show": {
      const known = targets.find((t) => t === target);
      if (known && only("target", "session_id")) {
        if (known === "session") {
          if (typeof session_id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(session_id)) {
            return { action, target: known, session_id };
          }
        } else if (session_id === undefined) return { action, target: known };
      }
      break;
    }
    case "status": case "reveal": case "hide": case "reset": case "expand": case "collapse": case "drag":
      if (only()) return { action };
  }
  return undefined;
}
