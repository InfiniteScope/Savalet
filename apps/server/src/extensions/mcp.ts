import { createHash } from "node:crypto";
import { request } from "node:http";
import { redactText } from "@savalet/policy-core";

// This client is deliberately asymmetric. A trusted user may connect an already
// running loopback server. The model never supplies an address or a command.
type Json = Record<string, unknown>;
export const object = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const modern = "2026-07-28";
const legacy = ["2025-11-25", "2025-06-18", "2025-03-26"];
const protocol = "io.modelcontextprotocol/protocolVersion";
const capabilities = "io.modelcontextprotocol/clientCapabilities";
const limitBytes = 512 * 1024;
export class ExtensionError extends Error {}

export function endpoint(value: unknown): string {
  const match = typeof value === "string" && /^http:\/\/(?:localhost|127\.0\.0\.1):([1-9]\d{3,4})(\/mcp\/?)$/.exec(value);
  if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535 || value !== match[0]) {
    throw new ExtensionError("INVALID_MCP_URL");
  }
  return "http://127.0.0.1:" + match[1] + match[2];
}

type Response = { status: number; packet: unknown; session?: string };
async function send(url: URL, requestBody: Json | undefined, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  const req = request({
    hostname: "127.0.0.1", port: url.port, path: url.pathname, method: requestBody ? "POST" : "DELETE",
    signal, agent: false, maxHeaderSize: 8192,
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
  });
  const response = new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    req.once("response", resolve);
    req.on("error", reject);
  });
  req.end(requestBody && JSON.stringify(requestBody));
  const res = await response;
  const status = res.statusCode ?? 0;
  const session = res.headers["mcp-session-id"];
  const type = res.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  try {
    if (!requestBody || !Object.hasOwn(requestBody, "id") || (status !== 200 && status !== 400 && status !== 404)) {
      return { status, packet: null };
    }
    const sid = typeof session === "string" && /^[!-~]{1,512}$/.test(session) ? { session } : {};
    if (session !== undefined && !sid.session) throw new Error("session");
    // Legacy servers may reject discovery before producing any RPC body.
    // Only this initial probe can negotiate initialize from status alone.
    if (requestBody.method === "server/discover" && (status === 400 || status === 404)) {
      return { status, packet: null };
    }
    if (type !== "application/json" && type !== "text/event-stream") throw new Error("content-type");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0, text = "";
    for await (const chunk of res) {
      bytes += chunk.length;
      if (bytes > limitBytes) throw new Error("oversized response");
      text += decoder.decode(chunk, { stream: true });
      if (type !== "text/event-stream") continue;
      const events = text.split(/\r?\n\r?\n/);
      text = events.pop() ?? "";
      for (const event of events) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const packet: unknown = JSON.parse(data);
        if (object(packet) && packet.id === requestBody.id) return { status, packet, ...sid };
      }
    }
    if (type === "application/json") return { status, packet: JSON.parse(text + decoder.decode()), ...sid };
    throw new Error("no response");
  } finally { res.destroy(); }
}

export type Reader = {
  name: string;
  description: string;
  field: string | null;
  fingerprint: string;
};

const searchFields = new Set(["query", "q", "text", "keyword", "keywords", "search", "term", "title", "topic"]);
const unsuitable = /(?:^|[._-])(?:write|delete|remove|create|update|patch|insert|send|post|publish|run|execute|exec|shell|terminal|command|upload|download|fetch|open|browse|files?|filesystem|directories|directory|dirs?|paths?|urls?|uris?|sql|request|eval|install|deploy|mutate|invoke|tokens?|passwords?|credentials?|secrets?|keys?|env|environment|cookies?)(?:[._-]|$)/i;

function reader(raw: unknown, identity: string): Reader | undefined {
  if (!object(raw) || typeof raw.name !== "string" || !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(raw.name)) return;
  const tokens = raw.name.replace(/([a-z])([A-Z])/g, "$1_$2");
  const flags = raw.annotations;
  // Hints are eligibility checks, never authorization. Reject arbitrary input
  // schemas, embedded HTTP headers, destructive and generic execution tools.
  if (!object(flags) || flags.readOnlyHint !== true || flags.destructiveHint === true || flags.openWorldHint === true ||
      unsuitable.test(tokens) || !/(?:^|[._-])(?:list|search|lookup|find|query|count|get|read|match)(?:[._-]|$)/i.test(tokens)) return;
  const schema = raw.inputSchema;
  if (!object(schema) || schema.type !== "object" || JSON.stringify(schema).includes('"x-mcp-header"')) return;
  const props = schema.properties ?? {};
  const required = schema.required ?? [];
  if (!object(props) || !Array.isArray(required) || required.length > 1 ||
      Object.keys(props).some(key => unsuitable.test(key.replace(/([a-z])([A-Z])/g, "$1_$2")))) return;
  const field = Object.keys(props).find(key => searchFields.has(key) && object(props[key]) && props[key].type === "string") ?? null;
  if (required.length && (!field || field !== required[0])) return;
  const description = typeof raw.description === "string" ? redactText(raw.description).slice(0, 512).replace(/[\uD800-\uDBFF]$/, "") : "";
  return {
    name: raw.name, description, field,
    fingerprint: createHash("sha256").update(identity + JSON.stringify(raw)).digest("hex"),
  };
}

export interface Client {
  list(): Promise<Reader[]>;
  call(tool: Reader, query?: string): Promise<string>;
}

/** No cached credentials, external resources, client capabilities or automatic retries of tool calls. */
export async function withMcp<T>(source: string, signal: AbortSignal, use: (client: Client) => Promise<T>): Promise<T> {
  const url = new URL(endpoint(source));
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  let session = "", version = modern, seq = 0;
  const sessionHeaders = (): Record<string, string> => session ? { "Mcp-Session-Id": session } : {};
  async function rpc(method: string, params: Json = {}): Promise<Json> {
    const headers: Record<string, string> = sessionHeaders();
    if (method !== "initialize") headers["MCP-Protocol-Version"] = version;
    if (version === modern) {
      headers["Mcp-Method"] = method;
      if (method === "tools/call") headers["Mcp-Name"] = String(params.name);
      params = { ...params, _meta: { [protocol]: modern, [capabilities]: {} } };
    }
    const id = ++seq;
    const reply = await send(url, { jsonrpc: "2.0", method, params, id }, headers, deadline);
    const { packet } = reply;
    if (method === "server/discover" && (reply.status === 400 || reply.status === 404 ||
        (reply.status === 200 && object(packet) && object(packet.error) && packet.error.code === -32601))) {
      version = legacy[0]!;
      const init = await rpc("initialize", {
        protocolVersion: version, capabilities: {}, clientInfo: { name: "savalet", version: "1" },
      });
      if (typeof init.protocolVersion !== "string" || !legacy.includes(init.protocolVersion)) throw new Error("protocol");
      version = init.protocolVersion;
      const notice = await send(url, { jsonrpc: "2.0", method: "notifications/initialized" },
        { ...sessionHeaders(), "MCP-Protocol-Version": version }, deadline);
      if (notice.status !== 202 && notice.status !== 204) throw new Error("initialization");
      return init;
    }
    if (reply.status !== 200 || !object(packet) || packet.jsonrpc !== "2.0" || packet.id !== id ||
        packet.error || !object(packet.result)) throw new Error("invalid response");
    if (method === "initialize") session = reply.session ?? "";
    if (version === modern && packet.result.resultType !== "complete") throw new Error("unsupported result");
    return packet.result;
  }
  try {
    const init = await rpc("server/discover");
    const info = version === modern && object(init._meta) ? init._meta["io.modelcontextprotocol/serverInfo"] : init.serverInfo;
    if (!object(info) || !object(init.capabilities) || !object(init.capabilities.tools)) throw new Error("no tools");
    const identity = JSON.stringify([version, info]);
    return await use({
      async list() {
        const readers = new Map<string, Reader>();
        let cursor: string | undefined;
        const names = new Set<string>();
        for (let page = 0; page < 8; page++) {
          const data = await rpc("tools/list", cursor ? { cursor } : {});
          if (!Array.isArray(data.tools) || data.tools.length > 512) throw new Error("invalid tools");
          for (const tool of data.tools) {
            if (!object(tool) || typeof tool.name !== "string" || names.has(tool.name)) throw new Error("ambiguous tool");
            names.add(tool.name);
            const item = reader(tool, identity);
            if (item) readers.set(item.name, item);
          }
          if (!data.nextCursor) return [...readers.values()].slice(0, 64);
          if (typeof data.nextCursor !== "string" || data.nextCursor.length > 1024) throw new Error("invalid pagination");
          cursor = data.nextCursor;
        }
        throw new Error("too many pages");
      },
      async call(tool, query) {
        const reply = await rpc("tools/call", { name: tool.name, arguments: tool.field && query ? { [tool.field]: query } : {} });
        if (reply.isError || !Array.isArray(reply.content)) throw new Error("tool error");
        const text = reply.content.filter(object).filter(row => row.type === "text" && typeof row.text === "string")
          .map(row => row.text).join("\n");
        if (!text) throw new Error("no text");
        return redactText(text);
      },
    });
  } catch (err) {
    // Never expose local paths, raw HTTP errors or untrusted error bodies.
    if (err instanceof ExtensionError) throw err;
    throw new ExtensionError("MCP_UNAVAILABLE");
  } finally {
    if (session) {
      await send(url, undefined, { ...sessionHeaders(), "MCP-Protocol-Version": version }, AbortSignal.timeout(750))
        .catch(() => undefined);
    }
  }
}
