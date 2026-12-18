import type { IncomingMessage } from "node:http";

export interface DesktopFolderPickResult {
  cancelled: boolean;
  path?: string;
  unavailable?: boolean;
  message?: string;
}

export interface DesktopBridgeClient {
  pickFolder(): Promise<DesktopFolderPickResult>;
  request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; body?: unknown }>;
}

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
    async pickFolder() {
      const { status, body } = await request("POST", "/desktop/pick-folder", undefined, 120_000);
      if (status !== 200 || !body || typeof body !== "object" || !("cancelled" in body) ||
          typeof body.cancelled !== "boolean") throw new Error("DESKTOP_FOLDER_PICK_FAILED");
      return body as DesktopFolderPickResult;
    },
  };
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
