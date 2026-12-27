import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Stage = "startup" | "initialize" | "ping" | "tools" | "brief" | "search" | "shutdown" | "ready";
export interface McpCheck {
  ok: boolean;
  stage: Stage;
  code: string;
  duration_ms: number;
  warning?: "SCOPE_REDUCED";
}

const failures = new Set([
  "AUTH_REQUIRED", "ACTION_FORBIDDEN", "SCOPE_FORBIDDEN", "PATH_FORBIDDEN", "INVALID_BASE_URL",
  "SQLITE_UNAVAILABLE", "SQLITE_READ_ERROR", "IPC_TIMEOUT", "IPC_NETWORK_ERROR", "IPC_HTTP_ERROR",
  "IPC_PROTOCOL_ERROR", "INVALID_ARGUMENTS", "TOOL_EXECUTION_FAILED",
  "MCP_RESTART_REQUIRED", "MCP_RUNTIME_UNAVAILABLE", "MCP_RESULT_TOO_LARGE", "SQLITE_BUSY", "RATE_LIMITED",
]);

// Desktop bundles shared chunks beside start-local.mjs. Never resolve executable code
// from the client's current project, a request parameter or a data directory.
function serverEntry() {
  const current = fileURLToPath(import.meta.url);
  const dir = dirname(current);
  if (basename(dir) === "scripts") return resolve(dir, "../apps/mcp-server/src/main.mjs");
  return resolve(dir, "../../mcp-server/src/main." + (current.endsWith(".ts") ? "ts" : "mjs"));
}

// Only the CLI inherits an explicit IPC binding. The workbench checks the independent
// stdio installation, never forwarding its own daemon credentials to an agent process.
function childEnvironment(env: NodeJS.ProcessEnv) {
  const allowed = /^(?:path|systemroot|windir|temp|tmp|tmpdir|savalet_(?:home|config|sqlite_path|deployment_mode|mcp_allowed_scopes|mcp_user_id|ipc_endpoint|ipc_token))$/i;
  return Object.fromEntries(Object.entries(env).filter(([key]) => allowed.test(key)));
}

export async function checkMcp(env: NodeJS.ProcessEnv = process.env): Promise<McpCheck> {
  const start = performance.now();
  let stage: Stage = "startup";
  const result = (code: string): McpCheck => ({
    ok: code === "OK", stage, code, duration_ms: Math.round(performance.now() - start),
  });
  if (["SAVALET_SERVER_URL", "SAVALET_CORE_ENDPOINT", "SAVALET_CORE_SCOPES", "SAVALET_CORE_TOKEN"]
    .some(key => env[key] !== undefined)) return result("ACTION_FORBIDDEN");
  try {
    return await new Promise<McpCheck>((done) => {
      const child = spawn(process.execPath, [serverEntry(), "--check-access"], {
        env: childEnvironment(env), stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
      });
      let failure: McpCheck | undefined;
      let reducedScope = false;
      function stop(code: string) {
        failure ??= result(code);
        child.stdin.destroy();
        if (!child.killed) child.kill();
      }
      const timeout = setTimeout(() => stop("TIMEOUT"), 12_000);
      child.on("error", () => stop("START_FAILED"));
      child.stdin.on("error", () => stop("EARLY_EXIT"));
      child.stdout.on("error", () => stop("EARLY_EXIT"));
      child.once("close", code => {
        clearTimeout(timeout);
        // Only this local entry in --check-access mode uses EX_NOPERM for
        // an empty effective grant, before its first protocol response.
        if (stage === "initialize" && code === 77 && (!failure || failure.code === "EARLY_EXIT")) {
          return done(result("SCOPE_FORBIDDEN"));
        }
        if (failure) return done(failure);
        if (stage !== "shutdown") return done(result("EARLY_EXIT"));
        if (code !== 0) return done(result("SHUTDOWN_FAILED"));
        stage = "ready";
        done(reducedScope ? { ...result("OK"), warning: "SCOPE_REDUCED" } : result("OK"));
      });
      const query = randomUUID().replaceAll("-", "");
      let id = 0;
      let pendingMethod = "";
      const version = "2026-07-28";
      const metadata = { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} };
      function request(step: Stage, method: string, params: object) {
        stage = step;
        pendingMethod = method;
        // Exercise both envelopes external clients send, including the plain
        // tools/call shape used after initialize by session-based clients.
        const body = method === "initialize" || method === "ping" || step === "search" ? params : { ...params, _meta: metadata };
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: body }) + "\n");
      }
      child.once("spawn", () => request("initialize", "initialize", {
        protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "savalet-doctor", version: "1" },
      }));

      function receive(line: string) {
        const frame = JSON.parse(line);
        const data = frame?.result;
        if (frame?.jsonrpc !== "2.0" || frame.id !== id) return stop("PROTOCOL_ERROR");
        if (frame.error && data === undefined && frame.error.code === -32001 &&
            frame.error.data?.code === "MCP_RESTART_REQUIRED") return stop("MCP_RESTART_REQUIRED");
        if (frame.error || !data || typeof data !== "object" || Array.isArray(data)) return stop("PROTOCOL_ERROR");
        if (stage !== "initialize" && stage !== "ping" && stage !== "search" && data.resultType !== "complete") return stop("PROTOCOL_ERROR");
        switch (stage) {
          case "initialize":
            if (data.serverInfo?.name !== "savalet" || !data.capabilities?.tools ||
                data.protocolVersion !== "2025-11-25") return stop("PROTOCOL_ERROR");
            child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
            return request("ping", "ping", {});
          case "ping":
            return request("tools", "server/discover", {});
          case "tools":
            if (pendingMethod === "server/discover") {
              if (!Array.isArray(data.supportedVersions) || !data.supportedVersions.includes(version) ||
                  !data.capabilities?.tools) return stop("PROTOCOL_ERROR");
              return request("tools", "tools/list", {});
            }
            if (!Array.isArray(data.tools) || !["savalet_brief", "savalet_search_evidence"].every(
              name => data.tools.some((t: { name?: string }) => t?.name === name))) {
              return stop("MISSING_TOOL");
            }
            reducedScope = data._meta?.["savalet.infinitescope.site/scopeReduced"] === true;
            return request("brief", "tools/call", {
              name: "savalet_brief",
              arguments: { query, mode: "lexical",
                include_profile: false, max_evidence: 1, max_chars: 500 },
            });
          case "brief":
          case "search": {
            if (data.content?.[0]?.type !== "text" || typeof data.content[0].text !== "string") return stop("PROTOCOL_ERROR");
            if (data.isError) {
              const code = JSON.parse(data.content[0].text).error;
              return stop(failures.has(code) ? code : "TOOL_EXECUTION_FAILED");
            }
            if (stage === "brief") {
              if (!Array.isArray(data.structuredContent?.evidences)) return stop("PROTOCOL_ERROR");
              return request("search", "tools/call", {
                name: "savalet_search_evidence", arguments: { query, mode: "lexical", top_k: 1 },
              });
            }
            const payload = JSON.parse(data.content[0].text);
            if (!Array.isArray(payload?.hits) || payload.hits.length !== payload.count) return stop("PROTOCOL_ERROR");
            stage = "shutdown";
            child.stdin.end();
            return;
          }
          default: return stop("PROTOCOL_ERROR");
        }
      }
      let pending = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (failure) return;
        pending += chunk;
        if (pending.length > 128 * 1024) return stop("OUTPUT_LIMIT");
        let end;
        while (!failure && (end = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, end).trim();
          pending = pending.slice(end + 1);
          if (line) try { receive(line); } catch { stop("PROTOCOL_ERROR"); }
        }
      });
    });
  } catch {
    return result("START_FAILED");
  }
}
