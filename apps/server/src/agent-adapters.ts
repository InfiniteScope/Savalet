import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, statSync, type BigIntStats } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { redactText } from "@savalet/policy-core";
import { pathsOverlap, workspacePathKey } from "./local-directory.ts";

export const AGENT_TIMEOUT_SEC = 90;
export const AGENTS = ["pi", "opencode"] as const;
export type Agent = typeof AGENTS[number];
const windows = process.platform === "win32";
const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_RESPONSE = 8000;
const credentials = new Map([
  ["anthropic", "ANTHROPIC_API_KEY"], ["openai", "OPENAI_API_KEY"],
  ["deepseek", "DEEPSEEK_API_KEY"], ["openrouter", "OPENROUTER_API_KEY"],
  ["opencode", "OPENCODE_API_KEY"],
]);

// The executable, provider, model and credentials come exclusively from the
// local service's startup environment. Never resolve from PATH or a workspace.
export interface Adapter {
  agent: Agent;
  model: string;
  path: string;
  key: string;
  variable: string;
  stamp: string;
}

function launcherStamp(path: string, model: string, key: string, info: BigIntStats) {
  return createHash("sha256").update(JSON.stringify([
    path, model, key, String(info.dev), String(info.ino), String(info.size), String(info.ctimeNs), String(info.mtimeNs),
  ])).digest("hex");
}

export async function adapterFor(
  agent: Agent, env: NodeJS.ProcessEnv, roots: readonly string[], forbidden: readonly string[],
): Promise<Adapter | undefined> {
  const prefix = "SAVALET_AGENT_" + agent.toUpperCase();
  const path = env[prefix + "_PATH"], model = env[prefix + "_MODEL"], key = env[prefix + "_KEY"];
  if (!path || !isAbsolute(path) || /[\x00-\x1f"<>|]/.test(path) ||
      (windows && (!/^[A-Za-z]:[\\/]/.test(path) || path.slice(2).includes(":"))) ||
      !model || !/^(?:[a-z]+|openrouter\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47})\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(model) ||
      !key || !/^[!-~]{8,1024}$/.test(key) || forbidden.includes(key) ||
      redactText(model) !== model || model.includes(key) || forbidden.some(secret => model.includes(secret))) return;
  const provider = model.split("/")[0]!;
  const variable = credentials.get(provider);
  if (!variable || (agent === "pi" && provider === "opencode")) return;
  if (agent === "pi" ? !/[\\/]dist[\\/](?:bundle[\\/])?cli\.js$/.test(path)
    : basename(path) !== (windows ? "opencode.exe" : "opencode")) return;
  try {
    const canonical = await realpath(path);
    if (workspacePathKey(canonical) !== workspacePathKey(resolve(path)) ||
        roots.some(root => pathsOverlap(canonical, root))) return;
    const info = await stat(canonical, { bigint: true });
    if (!info.isFile() || (!windows && agent === "opencode" && !(info.mode & 0o111n))) return;
    const stamp = launcherStamp(canonical, model, key, info);
    return { agent, model, path: canonical, key, variable, stamp };
  } catch { return; }
}

export function plainTask(value: unknown, secrets: readonly string[]): value is string {
  // Reject file references, command syntax and invisible control/format
  // characters. An altered/redacted preview must never authorize other bytes.
  return typeof value === "string" && value.trim().length > 0 && value.length <= 4000 &&
    !/[@\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}]|^\s*[!/]|savalet[_-](?:owner|agent|session)/imu.test(value) &&
    redactText(value) === value && !secrets.some(secret => secret.length > 0 && value.includes(secret));
}

export function cleanText(value: string): string {
  return redactText(stripVTControlCharacters(value).replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}]/gu, "")).trim();
}

export function launch(adapter: Adapter, home: string, temp: string) {
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "local"),
    XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache"),
    TEMP: temp, TMP: temp, TMPDIR: temp, PATH: join(home, "bin"), NO_COLOR: "1", TERM: "dumb",
    LANG: "C.UTF-8", [adapter.variable]: adapter.key,
    ...(windows ? { SystemRoot: process.env.SystemRoot, ProgramData: join(home, "programdata") } : {}),
  };
  // Node otherwise propagates this variable even with an explicit env.
  Object.defineProperty(env, "NODE_V8_COVERAGE", { value: undefined });
  const split = adapter.model.indexOf("/");
  const provider = adapter.model.slice(0, split), model = adapter.model.slice(split + 1);
  if (adapter.agent === "pi") {
    env.PI_CODING_AGENT_DIR = join(home, ".pi", "agent");
    return {
      file: process.execPath,
      args: [adapter.path, "-p", "--no-session", "--no-tools", "--no-extensions", "--no-mcp",
        "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes", "--offline",
        "--provider", provider, "--model", model],
      env,
    };
  }
  // OpenCode 2.x defaults to a shared server, project discovery and a broad
  // allow rule. Deny at both layers, including configuration-sourced plugins.
  Object.assign(env, {
    OPENCODE_CONFIG_PROJECT_DISABLE: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_FILEWATCHER: "1", OPENCODE_DISABLE_FFF: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      update: "disable", share: "disabled", snapshots: false, automations: false,
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
      policies: [
        ...["tool.use", "integration.connect", "integration.use", "mcp.use", "skill.use", "plugin.use",
          "websearch.use", "provider.use"].map(action => ({ action, resource: "*", effect: "deny" })),
        // OpenCode resolves a provider key through its built-in integration.
        // Keep other integrations and account-specific routes denied.
        { action: "integration.use", resource: provider, effect: "allow" },
        { action: "provider.use", resource: provider, effect: "allow" },
      ],
    }),
  });
  return { file: adapter.path, args: ["--standalone", "run", "--format", "json", "--model", adapter.model], env };
}

export function readOutput(agent: Agent, output: string) {
  if (agent === "pi") return output;
  let text = "";
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === "text" && typeof event.part?.text === "string") text += event.part.text;
    else if (!["step_start", "step_finish", "reasoning", "retry"].includes(event.type)) return "";
  }
  return text;
}

async function killTree(pid: number) {
  if (!windows) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* Already gone. */ }
    return;
  }
  const root = process.env.SystemRoot ?? "C:\\Windows";
  const killer = spawn(join(root, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
    shell: false, windowsHide: true, stdio: "ignore", env: { SystemRoot: root }, timeout: 2000,
  });
  await new Promise<void>(done => killer.once("close", () => done()).once("error", () => done()));
}

export type ExternalOutput =
  | { status: "success"; text: string; truncated: boolean }
  | { status: "failed" | "cancelled"; reason: "TIMEOUT" | "ABORTED" | "OUTPUT_LIMIT" | "AGENT_FAILED" };

async function collect(
  adapter: Adapter, input: string, home: string, cwd: string, temp: string, signal: AbortSignal,
): Promise<ExternalOutput> {
  const { file, args, env } = launch(adapter, home, temp);
  signal.throwIfAborted();
  const child = spawn(file, args, {
    cwd, env, shell: false, windowsHide: true, detached: !windows, stdio: ["pipe", "pipe", "pipe"],
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let stopped: Promise<ExternalOutput> | undefined;
  const stop = (reason: "TIMEOUT" | "ABORTED" | "OUTPUT_LIMIT" | "AGENT_FAILED") => {
    stopped ??= (async () => {
      if (child.pid && child.exitCode === null) await killTree(child.pid).catch(() => {});
      try { child.kill("SIGKILL"); } catch { /* Already gone. */ }
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      return { status: reason === "ABORTED" ? "cancelled" : "failed", reason } as const;
    })();
  };
  const onAbort = () => stop("ABORTED");
  signal.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(() => stop("TIMEOUT"), AGENT_TIMEOUT_SEC * 1000);
  try {
    const code = await new Promise<number | null>(finish => {
      child.once("error", () => finish(null));
      child.once("close", finish);
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("error", () => stop("AGENT_FAILED"));
        stream.on("data", (data: Buffer) => {
          size += data.length;
          if (size > MAX_OUTPUT_BYTES) stop("OUTPUT_LIMIT");
          else if (stream === child.stdout) chunks.push(data);
        });
      }
      child.stdin.on("error", () => stop("AGENT_FAILED"));
      child.stdin.end(input, "utf8");
    });
    if (stopped) return await stopped;
    if (code !== 0) return { status: "failed", reason: "AGENT_FAILED" };
    const raw = readOutput(adapter.agent, new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    const text = cleanText(raw.replaceAll(adapter.key, "<redacted-secret>")).replaceAll(adapter.key, "<redacted-secret>");
    if (!text) return { status: "failed", reason: "AGENT_FAILED" };
    return { status: "success", text: text.slice(0, MAX_RESPONSE), truncated: text.length > MAX_RESPONSE };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
  }
}

export async function runAgent(
  adapter: Adapter, task: string, signal: AbortSignal, roots: readonly string[],
  authorize?: (home: string) => Promise<boolean>,
): Promise<ExternalOutput> {
  let home: string | undefined;
  try {
    signal.throwIfAborted();
    const base = await realpath(tmpdir());
    if (roots.some(root => {
      const path = relative(root, base);
      return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
    })) throw new Error("WORKSPACE_OVERLAP");
    home = await mkdtemp(join(base, "savalet-agent-"));
    if (roots.some(root => pathsOverlap(home!, root))) throw new Error("WORKSPACE_OVERLAP");
    const cwd = join(home, "work"), temp = join(home, "tmp");
    await mkdir(cwd, { mode: 0o700 });
    await mkdir(temp, { mode: 0o700 });
    if (authorize && !await authorize(home)) throw new Error("APPROVAL_INVALID");
    // File/dir preparation and the Core session read can both yield. Recheck
    // the actual launcher after those waits, immediately before spawn().
    signal.throwIfAborted();
    const path = realpathSync.native(adapter.path);
    if (launcherStamp(path, adapter.model, adapter.key, statSync(path, { bigint: true })) !== adapter.stamp) {
      throw new Error("LAUNCHER_CHANGED");
    }
    return await collect(adapter, task, home, cwd, temp, signal);
  } catch {
    return signal.aborted ? { status: "cancelled", reason: "ABORTED" } : { status: "failed", reason: "AGENT_FAILED" };
  } finally {
    if (home) await rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
