import { randomBytes } from "node:crypto";
import { Agent, request } from "node:http";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { installedDesktop } from "./desktop.ts";
import { corrupt, Display, enableHelp, Failure, invalid, object, remoteFailure, unavailable } from "./guard.ts";
import type { Data } from "./guard.ts";

interface Endpoint {
  origin: string;
  instance?: string;
  token?: string;
  local: boolean;
}

function loopback(address: string) {
  const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?\/?$/i.exec(address);
  if (!match || Number(match[2]) > 65535) {
    throw invalid("仅支持本机 HTTP 回环地址，例如 --server http://127.0.0.1:8787。",
      "Only HTTP loopback addresses are supported. Try --server http://127.0.0.1:8787.");
  }
  return new URL(address.toLowerCase().replace("localhost", "127.0.0.1")).origin;
}

export async function endpoint(server: string | undefined, interactive: boolean, env = process.env): Promise<Endpoint> {
  const configured = env.SAVALET_SERVER_URL ??
    (env.SAVALET_SERVER_PORT ? "http://127.0.0.1:" + env.SAVALET_SERVER_PORT : undefined);
  const local = interactive || env.SAVALET_CLI_LOCAL === "1";
  const token = env.SAVALET_OWNER_TOKEN?.trim();
  if (token && (!configured || (server !== undefined && loopback(server) !== loopback(configured)) ||
      !/^[!-~]{1,4096}$/.test(token))) {
    throw invalid("主人凭据只能用于 SAVALET_SERVER_URL 或 SAVALET_SERVER_PORT 指定的同一本机服务。请核对地址，勿将凭据交给其他 Agent。",
      "Owner credentials require a matching SAVALET_SERVER_URL or SAVALET_SERVER_PORT. Keep credentials private.");
  }
  if (server !== undefined || configured !== undefined) {
    return { origin: loopback(server ?? configured!), token, local };
  }
  const desktop = await installedDesktop().catch(() => { throw unavailable(); });
  return { origin: "http://127.0.0.1:" + (desktop?.port ?? 8787), instance: desktop?.instance, local };
}

function decode(json: string): Data {
  try { return object(JSON.parse(json)); } catch { throw corrupt(); }
}

async function json(res: IncomingMessage): Promise<Data> {
  let body = "";
  for await (const chunk of res.setEncoding("utf8")) {
    body += chunk;
    if (body.length > 4_194_304) throw corrupt();
  }
  return decode(body);
}

// Parse SSE across arbitrary TCP / UTF-8 boundaries. Bound both a partial
// line and the joined event. Do not interpret keepalives as task progress.
export async function* events(res: AsyncIterable<string>) {
  let pending = "", type = "", data = "", total = 0;
  for await (const chunk of res) {
    total += chunk.length;
    pending += chunk;
    if (total > 32_000_000 || pending.length > 4_194_304) throw corrupt();
    let end: number;
    while ((end = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, end).replace(/\r$/, "");
      pending = pending.slice(end + 1);
      if (!line) {
        if (data) yield { type, body: decode(data) };
        type = data = "";
      } else if (line.startsWith("event:")) {
        type = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data += line.slice(5) + "\n";
        if (data.length > 4_194_304) throw corrupt();
      }
    }
  }
  if (pending.trim() || data || type) throw corrupt();
}

interface Auth { cookie?: string; binding?: string }
export interface Health { service: "ready" | "degraded"; model_configured: boolean; desktop: boolean }

// One fresh, direct HTTP connection per terminal action. An unauthenticated
// health probe and all subsequent requests must use the exact same socket.
// A dying instance cannot leave a credentialed retry on a reused port.
export class Connection {
  private readonly agent = new Agent({ keepAlive: true, maxSockets: 1 });
  private socket?: Socket;
  private readonly target: Endpoint;
  private readonly auth: Auth;
  private readonly signal: AbortSignal;
  readonly display: Display;
  constructor(target: Endpoint, auth: Auth, display: Display, signal: AbortSignal) {
    this.target = target;
    this.auth = auth;
    this.signal = signal;
    this.display = display;
    this.display.hide(target.token);
  }
  close() { this.agent.destroy(); }

  private async send(path: string, payload?: Data, mode?: "anonymous" | "delegate" | "review"): Promise<IncomingMessage> {
    const { origin, token } = this.target;
    this.signal.throwIfAborted();
    const headers: Record<string, string> = { Accept: "application/json, text/event-stream" };
    if (mode !== "anonymous") {
      if (token) headers.Authorization = "Bearer " + token;
      else if (this.auth.cookie) headers.Cookie = this.auth.cookie;
    }
    if (payload) headers["Content-Type"] = "application/json";
    if (mode === "delegate") {
      this.auth.binding ??= randomBytes(32).toString("hex");
      this.display.hide(this.auth.binding);
      headers["X-Savalet-Tui"] = this.auth.binding;
    }
    // Do not use the process fetch dispatcher or an environment proxy.
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(origin + path, {
        agent: this.agent, method: payload ? "POST" : "GET", headers, signal: this.signal,
      }, resolve);
      req.once("error", reject);
      req.once("socket", socket => {
        if (this.socket && socket !== this.socket) { req.destroy(unavailable()); return; }
        this.socket = socket;
        req.end(payload && JSON.stringify(payload));
      });
    });
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      res.destroy();
      throw new Failure("REDIRECT_REFUSED", "已拒绝重定向，请直接使用本机工作台地址。",
        "Redirect refused. Use the local workbench address directly.", 3);
    }
    if (status !== 200 && mode !== "review") {
      const body = await json(res).catch((): Data => ({}));
      if (path === "/api/chat/stream" && payload?.work_task_id && status === 503 && body.error === "WORK_CHECK_UNAVAILABLE") {
        throw new Failure("WORK_CHECK_UNAVAILABLE",
          "本地数据服务暂时不可用，未能核对断点，未开始续做。恢复后用 /status 查看进度，再用 /resume ID 重试。",
          "Local data service unavailable. The checkpoint could not be checked and work did not resume. Once restored, check /status and retry with /resume ID.");
      }
      throw remoteFailure(this.display.text(body.error), status);
    }
    return res;
  }

  async health(): Promise<Health> {
    const data = await json(await this.send("/health", undefined, "anonymous"));
    if (data.service !== "@savalet/app-server" || data.deployment_mode !== "local" ||
        (this.target.instance && (data.desktop_host !== true || this.target.instance !== data.desktop_instance_id))) {
      throw new Failure("UNTRUSTED_SERVER", "服务或桌面实例不符。请重新启动本机工作台并核对端口。",
        "Server or desktop instance mismatch. Restart the local workbench and verify its port.", 3);
    }
    return {
      service: object(data.ipc).ok === true ? "ready" : "degraded",
      model_configured: object(data.llm).configured === true,
      desktop: data.desktop_host === true,
    };
  }

  async authorize() {
    if (!this.target.token && !this.target.local) throw new Failure("LOCAL_ACCESS_REQUIRED", enableHelp(), enableHelp("en"), 3);
    let session = await this.get("/api/auth/session");
    if (session.authenticated === false && !this.target.token && this.target.local &&
        session.deployment_mode === "local" && session.role === "guest") {
      const res = await this.send("/api/auth/local-bootstrap", undefined, "anonymous");
      session = await json(res);
      const cookie = res.headers["set-cookie"]?.[0]?.split(";")[0];
      if (!cookie || !/^savalet_owner_session=[A-Za-z0-9._-]{1,4096}$/.test(cookie)) throw corrupt();
      this.auth.cookie = cookie;
      this.display.hide(cookie.slice(cookie.indexOf("=") + 1));
    }
    if (session.deployment_mode !== "local" || session.authenticated !== true || session.role !== "owner") {
      throw remoteFailure("AUTH_REQUIRED");
    }
  }

  async get(path: string, body?: Data) { return json(await this.send(path, body)); }

  async settle(path: string, body: Data) {
    const res = await this.send(path, body, path.startsWith("/api/admin/agents/") ? "delegate" : "review");
    const reply = await json(res);
    // The notes and verifier endpoints may return a definitive failure
    // receipt with an HTTP error. Never treat that as a lost acknowledgement.
    if (res.statusCode !== 200 && !["failed", "cancelled"].includes(String(object(reply.approval_receipt).status))) {
      throw remoteFailure(this.display.text(reply.error), res.statusCode);
    }
    return reply;
  }

  async *stream(body: Data) {
    const res = await this.send("/api/chat/stream", body, body.agent_bridge === true ? "delegate" : undefined);
    if (!/^text\/event-stream(?:;|$)/i.test(res.headers["content-type"] ?? "")) {
      res.destroy();
      throw corrupt();
    }
    yield* events(res.setEncoding("utf8") as AsyncIterable<string>);
  }
}

export class Workbench {
  private readonly auth: Auth = {};
  private readonly target: Endpoint;
  readonly display = new Display();
  authenticated = false;
  constructor(target: Endpoint) { this.target = target; this.display.hide(target.token); }

  async use<T>(signal: AbortSignal, action: (conn: Connection, health: Health) => Promise<T>, publicHealth = false) {
    const conn = new Connection(this.target, this.auth, this.display, signal);
    this.authenticated = false;
    try {
      const health = await conn.health();
      if (!publicHealth) {
        await conn.authorize();
        this.authenticated = true;
      }
      return await action(conn, health);
    } catch (error) {
      if (error instanceof Failure && error.code === "AUTH_REQUIRED") this.authenticated = false;
      throw error;
    } finally {
      conn.close();
    }
  }
}
