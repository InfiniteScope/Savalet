/** Owner-only Rust storage. Never reuse a capability supplied by an MCP/HTTP caller. */
export type PersonalKey = "profile" | `session:${string}`;
export type PersonalRequest =
  | { op: "list" }
  | { op: "read"; key: PersonalKey }
  | { op: "save"; key: PersonalKey; revision: string | null; value: unknown; summary?: unknown }
  | { op: "delete_session"; key: PersonalKey; revision: string };

export type CoreAttachment = { config_path: string; data_dir: string; sqlite_path: string; supervised: boolean };
export type RuntimeRequest = { action: "wake" | "status" } | ({ action: "attach" } & CoreAttachment);

export interface CoreRuntimeState {
  running: boolean;
  pid?: number;
  url?: string;
}

export interface CoreDocument<T> { revision: string | null; value: T | null }

export function createCoreClient(endpoint: string, internalToken: string) {
  const uri = new URL(endpoint);
  if (uri.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(uri.hostname) ||
      uri.username || uri.password || uri.search || uri.hash || !["/ipc/v1", "/"].includes(uri.pathname) ||
      !/^[!-~]{32,256}$/.test(internalToken)) throw new Error("核心地址或内部凭据不合法");
  async function call<T>(route: "runtime" | "personal", body: PersonalRequest | RuntimeRequest): Promise<T> {
    const res = await fetch(uri.origin + "/core/v1/" + route, {
      method: "POST", redirect: "error", headers: {
        authorization: "Bearer " + internalToken, "content-type": "application/json",
      }, body: JSON.stringify(body), signal: AbortSignal.timeout(route === "runtime" ? 50_000 : 20_000),
    });
    if (!res.ok) {
      const code = await res.json().then(v => v?.error).catch(() => null);
      throw new Error(typeof code === "string" && /^[A-Z_]+$/.test(code) ? code : "CORE_HTTP_" + res.status);
    }
    return res.json() as Promise<T>;
  }
  return {
    attach: (config: CoreAttachment) => call<{ attached: true }>("runtime", { ...config, action: "attach" }),
    runtime: (action: "wake" | "status") => call<CoreRuntimeState>("runtime", { action }),
    list: <T>() => call<{ items: Array<{ id: string; summary: T | null }> }>("personal", { op: "list" }),
    read: <T>(key: PersonalKey) => call<CoreDocument<T>>("personal", { op: "read", key }),
    save: (key: PersonalKey, revision: string | null, value: unknown, summary?: unknown) =>
      call<{ revision: string }>("personal", { op: "save", key, revision, value, summary }),
    deleteSession: (id: string, revision: string) =>
      call("personal", { op: "delete_session", key: `session:${id}`, revision }),
  };
}

export type CoreClient = ReturnType<typeof createCoreClient>;
