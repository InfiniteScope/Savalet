import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, relative, sep } from "node:path";
import type { DeploymentMode, PluginManifest, PolicyReasonCode, RequestContext, SavaletdClient, ToolResult } from "@savalet/contracts";
import type { PluginToolDefinition, SavaletPlugin } from "@savalet/plugin-host";
import {
  AuditTrail, POLICY_VERSION, checkRelativePathSafety, effectiveVisibleScopes, evaluatePolicy, redactText,
  type AuditEntry,
} from "@savalet/policy-core";

export const DESKTOP_VERIFIER_PLUGIN_ID = "desktop-verifier";
export const VERIFIER_RUN_TOOL = "verifier.run_script";
export const VERIFIER_RUNNERS = ["python", "node", "node_test", "cargo_test"] as const;

export type VerifierRunner = (typeof VERIFIER_RUNNERS)[number];

export interface VerifierRunParams {
  workspace_id: string;
  scope: string;
  runner: VerifierRunner;
  rel_path?: string;
  test_filter?: string;
  timeout_sec?: number;
  reason?: string;
  expected_sha256?: string;
}

interface VerifierExecution {
  cmd: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout_ms: number;
  signal?: AbortSignal;
}

interface VerifierOutput {
  exit_code: number | null;
  timed_out: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

type VerifierReason = PolicyReasonCode | "INVALID_ARGUMENTS" | "VERIFICATION_FAILED" | "VERIFICATION_TIMEOUT" |
  "TARGET_CHANGED" | "ABORTED";

export interface VerifierRunResult extends VerifierOutput {
  status: "success" | "failed" | "denied";
  reason_code: VerifierReason;
  duration_ms: number;
  command_preview: string;
  audit: Readonly<AuditEntry>;
}

export interface VerifierDeps {
  deployment_mode: DeploymentMode;
  desktop_host: boolean;
  resolve_workspace(workspaceId: string): { root: string; scope: string; visibility: string } | undefined;
  still_enabled?: () => boolean;
  signal?: AbortSignal;
  runner_exec?: (execution: VerifierExecution) => Promise<VerifierOutput>;
  audit?: AuditTrail;
}

export const desktopVerifierManifest: PluginManifest = {
  id: DESKTOP_VERIFIER_PLUGIN_ID,
  version: "0.1.0",
  provides: { routes: [], tools: [VERIFIER_RUN_TOOL] },
  requires: { services: [] },
  hooks: [],
};

const MAX_OUTPUT_BYTES = 16 * 1024;
const PREVIEW_CHARS = 2400;
const PREVIEW_LINES = 40;
const ENV_KEYS = [
  "PATH", "Path", "SYSTEMROOT", "SystemRoot", "COMSPEC", "ComSpec", "WINDIR",
  "HOME", "USERPROFILE", "TEMP", "TMP", "LANG", "LC_ALL",
] as const;
const NODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts"]);
const PROPERTIES = {
  workspace_id: { type: "string", description: "目标本地工作区 ID" },
  scope: { type: "string", description: "可选：工作区作用域（省略时按 workspace_id 自动解析）" },
  runner: {
    type: "string",
    enum: [...VERIFIER_RUNNERS],
    description: "白名单执行器：python(.py) / node(.js,.ts,.mjs,.cjs,.mts) / node_test / cargo_test",
  },
  rel_path: {
    type: "string",
    description: "要运行的相对脚本路径；python/node/node_test 必填，cargo_test 禁止填写",
  },
  test_filter: {
    type: "string",
    description: "仅 cargo_test 可选：测试名称过滤词（禁止以 - 开头）；其他 runner 禁止填写",
  },
  timeout_sec: { type: "number", description: "可选超时秒数（1–30，默认 15）" },
  reason: { type: "string", description: "可选：向主人说明本次运行验证的目的" },
} as const;
const fallbackAudit = new AuditTrail();

class VerifierError extends Error {
  readonly reason_code: VerifierReason;

  constructor(reason_code: VerifierReason) {
    super(reason_code);
    this.reason_code = reason_code;
  }
}

function assertDesktopOwner(ctx: RequestContext, deps: VerifierDeps): void {
  if (ctx.viewer.role !== "owner" || deps.deployment_mode !== "local" ||
      deps.desktop_host !== true || deps.still_enabled?.() === false) {
    throw new VerifierError("ACTION_FORBIDDEN");
  }
}

function parseArgs(args: Record<string, unknown>): Omit<VerifierRunParams, "expected_sha256"> & { timeout_sec: number } {
  const { workspace_id, scope, runner, rel_path, test_filter, timeout_sec, reason } = args;
  if (Object.keys(args).some((key) => !Object.hasOwn(PROPERTIES, key)) ||
      typeof workspace_id !== "string" || !workspace_id || typeof scope !== "string" || !scope ||
      !VERIFIER_RUNNERS.some((item) => item === runner) ||
      (timeout_sec !== undefined && (typeof timeout_sec !== "number" || !Number.isFinite(timeout_sec))) ||
      (reason !== undefined && typeof reason !== "string")) {
    throw new VerifierError("INVALID_ARGUMENTS");
  }
  if (runner === "cargo_test") {
    if (rel_path !== undefined || (test_filter !== undefined &&
        (typeof test_filter !== "string" || !/^[A-Za-z0-9_:-]{1,80}$/.test(test_filter)))) {
      throw new VerifierError("INVALID_ARGUMENTS");
    }
    // Leading dashes would let the filter act as a Cargo option.
    if (typeof test_filter === "string" && test_filter.startsWith("-")) {
      throw new VerifierError("INVALID_ARGUMENTS");
    }
  } else if (typeof rel_path !== "string" || test_filter !== undefined) {
    throw new VerifierError("INVALID_ARGUMENTS");
  }
  return {
    workspace_id, scope, runner: runner as VerifierRunner,
    rel_path: typeof rel_path === "string" ? rel_path : undefined,
    test_filter: typeof test_filter === "string" ? test_filter : undefined,
    timeout_sec: Math.min(30, Math.max(1, typeof timeout_sec === "number" ? timeout_sec : 15)),
    reason: typeof reason === "string" ? reason : undefined,
  };
}

function workspaceFor(ctx: RequestContext, args: VerifierRunParams, deps: VerifierDeps) {
  const workspace = deps.resolve_workspace(args.workspace_id);
  if (!workspace || args.workspace_id === "blog-public" || workspace.visibility === "blog-public" ||
      workspace.visibility.startsWith("blog-public:") || workspace.scope === "blog-public" ||
      workspace.scope !== args.scope || !effectiveVisibleScopes(ctx).includes(args.scope)) {
    throw new VerifierError("SCOPE_FORBIDDEN");
  }
  return workspace;
}

function checkedFile(root: string, relPath: string) {
  try {
    if (!isAbsolute(root) || !lstatSync(root).isDirectory()) throw new VerifierError("PATH_FORBIDDEN");
    const cwd = realpathSync.native(root);
    if (relative(root, cwd) !== "") throw new VerifierError("PATH_FORBIDDEN");

    let path = cwd;
    const parts = relPath.split("/");
    for (const part of parts.slice(0, -1)) {
      path = join(path, part);
      if (!lstatSync(path).isDirectory()) throw new VerifierError("PATH_FORBIDDEN");
    }
    path = join(path, parts.at(-1)!);
    const info = lstatSync(path);
    if (!info.isFile() || relative(cwd, realpathSync.native(path)) !== parts.join(sep)) {
      throw new VerifierError("PATH_FORBIDDEN");
    }
    return { cwd, path, info };
  } catch {
    throw new VerifierError("PATH_FORBIDDEN");
  }
}

function scriptPreview(bytes: Buffer): string {
  // Redact before clipping, including secrets spanning the last displayed line.
  // Stop at a quoted credential or unfinished key block: a literal can span
  // multiple lines or extend past the bytes retained for this preview.
  const text = redactText(bytes.toString("utf8"), { preserve_line_breaks: true })
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/i, "<redacted-secret>")
    .replace(/\b(?:api[_-]?key|access[_-]?key|secret|password|passwd|token)["']?\s*[:=]\s*["'\x60][\s\S]*/i, "<redacted-secret>")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, "\ufffd")
    .replace(/\r(?!\n)/g, "\n")
    .slice(0, PREVIEW_CHARS)
    .replace(/[\ud800-\udbff\r]$/, "");
  // Keep original CRLF bytes and the final newline of a 40-line file.
  let lines = 0;
  for (const match of text.matchAll(/\r?\n/g)) {
    if (++lines === PREVIEW_LINES && match.index + match[0].length < text.length) return text.slice(0, match.index);
  }
  return text;
}

function readScriptSnapshot(root: string, relPath: string, includePreview = false) {
  const { path, info } = checkedFile(root, relPath);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    const current = checkedFile(root, relPath).info;
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino ||
        opened.dev !== current.dev || opened.ino !== current.ino) {
      throw new VerifierError("PATH_FORBIDDEN");
    }
    const bytes = Buffer.alloc(64 * 1024);
    const previewBytes = Buffer.alloc(includePreview ? Math.min(opened.size, PREVIEW_CHARS * 4) : 0);
    const hash = createHash("sha256");
    for (let offset = 0; offset < opened.size;) {
      const count = readSync(fd, bytes, 0, Math.min(bytes.length, opened.size - offset), offset);
      if (count === 0) throw new VerifierError("TARGET_CHANGED");
      hash.update(bytes.subarray(0, count));
      if (offset < previewBytes.length) bytes.copy(previewBytes, offset, 0, count);
      offset += count;
    }
    const latest = checkedFile(root, relPath).info;
    if (latest.dev !== opened.dev || latest.ino !== opened.ino || latest.size !== opened.size ||
        latest.mtimeMs !== opened.mtimeMs || latest.ctimeMs !== opened.ctimeMs) {
      throw new VerifierError("TARGET_CHANGED");
    }
    const preview = includePreview ? scriptPreview(previewBytes) : "";
    return {
      preview,
      complete: includePreview && opened.size === previewBytes.length && previewBytes.equals(Buffer.from(preview)),
      sha256: hash.digest("hex"),
    };
  } finally {
    closeSync(fd);
  }
}

async function validateRun(
  ctx: RequestContext, ipc: Pick<SavaletdClient, "checkPath">, input: Record<string, unknown>, deps: VerifierDeps,
) {
  assertDesktopOwner(ctx, deps);
  const args = parseArgs(input);
  const workspace = workspaceFor(ctx, args, deps);
  const policy = evaluatePolicy(ctx, "verifier.run", { scope: args.scope, rel_path: args.rel_path });
  if (policy.reason_code !== "APPROVAL_REQUIRED") throw new VerifierError(policy.reason_code);
  let file = "Cargo.toml";
  if (args.rel_path !== undefined) {
    const pathCheck = checkRelativePathSafety(args.rel_path);
    if (!pathCheck.allowed || !pathCheck.normalized) throw new VerifierError("PATH_FORBIDDEN");
    file = pathCheck.normalized;
    // Node's test runner treats its arguments as glob patterns.
    if ((args.runner === "node_test" && /[*?[\]{}()]/.test(file)) ||
        !(args.runner === "python" ? extname(file) === ".py" : NODE_EXTENSIONS.has(extname(file)))) {
      throw new VerifierError("INVALID_ARGUMENTS");
    }
  }
  const checked = await ipc.checkPath({
    visible_scopes: effectiveVisibleScopes(ctx), workspace_id: args.workspace_id, rel_path: file, op: "read",
  });
  if (!checked.allowed) throw new VerifierError(checked.reason_code);
  if (checked.resolved_rel_path !== undefined && checked.resolved_rel_path.replaceAll("\\", "/") !== file) {
    throw new VerifierError("PATH_FORBIDDEN");
  }
  assertDesktopOwner(ctx, deps);
  if (workspaceFor(ctx, args, deps).root !== workspace.root) throw new VerifierError("PATH_FORBIDDEN");
  const { cwd } = checkedFile(workspace.root, file);
  return { args, cwd, file };
}

function commandFor(runner: VerifierRunner, file: string, filter?: string) {
  // Preserve a literal path when a file name starts with an option or glob prefix.
  const path = /^[-!#]/.test(file) ? "./" + file : file;
  switch (runner) {
    case "python": {
      const cmd = process.platform === "win32" ? "python" : "python3";
      return { cmd, label: cmd, argv: ["-I", "-B", path] };
    }
    case "node":
      return { cmd: process.execPath, label: "node", argv: ["--no-warnings", path] };
    case "node_test":
      return { cmd: process.execPath, label: "node", argv: ["--test", path] };
    case "cargo_test":
      return { cmd: "cargo", label: "cargo", argv: filter ? ["test", filter] : ["test"] };
  }
}

function commandPreview(command: ReturnType<typeof commandFor>): string {
  return redactText([command.label, ...command.argv.map((arg) => /\s|"|\\/.test(arg) ? JSON.stringify(arg) : arg)].join(" "));
}

function sanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), { PYTHONUTF8: "1", NO_COLOR: "1" });
  for (const key of ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  // Node forwards this variable by default. An own undefined value prevents inheritance.
  Object.defineProperty(env, "NODE_V8_COVERAGE", { value: undefined });
  return env;
}

function outputBuffer() {
  const bytes = Buffer.alloc(MAX_OUTPUT_BYTES);
  let size = 0;
  let truncated = false;
  return {
    append(chunk: Buffer) {
      const copied = chunk.copy(bytes, size);
      size += copied;
      truncated ||= copied < chunk.length;
    },
    text: () => bytes.toString("utf8", 0, size),
    truncated: () => truncated,
  };
}

function resolveSystemBinary(cmd: string, workspaceCwd: string, env: NodeJS.ProcessEnv): string {
  if (isAbsolute(cmd)) return cmd;
  const pathEnv = env.PATH ?? env.Path ?? "";
  const cwdLower = process.platform === "win32" ? workspaceCwd.toLowerCase() : workspaceCwd;
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir || !isAbsolute(dir)) continue;
    let realDir: string;
    try {
      realDir = realpathSync.native(dir);
    } catch {
      continue;
    }
    const dirCmp = process.platform === "win32" ? realDir.toLowerCase() : realDir;
    // Never execute an interpreter or build tool located inside the target workspace directory.
    if (dirCmp === cwdLower || dirCmp.startsWith(`${cwdLower}${sep}`)) continue;
    for (const ext of exts) {
      const candidate = join(realDir, `${cmd}${ext}`);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // continue searching PATH
      }
    }
  }
  throw new Error(`EXECUTABLE_NOT_FOUND:${cmd}`);
}

async function killProcessTree(pid: number | undefined, env: NodeJS.ProcessEnv): Promise<void> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    const sysRoot = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
    const taskkill = join(sysRoot, "System32", "taskkill.exe");
    try {
      const killer = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], {
        env,
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try { killer.kill(); } catch { /* Best effort. */ }
          finish();
        }, 2000);
        killer.once("error", finish);
        killer.once("close", finish);
      });
    } catch {
      // fallback to direct child.kill below
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ignore if not a process group leader
  }
}

function spawnVerification({ cmd, argv, cwd, env, timeout_ms, signal }: VerifierExecution): Promise<VerifierOutput> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new VerifierError("ABORTED"));
      return;
    }
    let resolvedCmd: string;
    try {
      resolvedCmd = resolveSystemBinary(cmd, cwd, env);
    } catch (error) {
      reject(error);
      return;
    }
    const child = spawn(resolvedCmd, argv, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = outputBuffer();
    const stderr = outputBuffer();
    let timedOut = false;
    let stopping: Promise<void> | undefined;
    child.stdout.on("data", stdout.append);
    child.stderr.on("data", stderr.append);
    const stop = () => {
      stopping ??= (async () => {
        // Give taskkill time to identify the descendants while the parent still exists.
        await killProcessTree(child.pid, env);
        try { child.kill("SIGKILL"); } catch { /* Best effort. */ }
        child.stdout.destroy();
        child.stderr.destroy();
      })();
    };
    const timer = setTimeout(() => {
      if (stopping) return;
      timedOut = true;
      stop();
    }, timeout_ms);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    };
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", async (exit_code) => {
      cleanup();
      await stopping;
      resolve({
        exit_code: stopping ? null : exit_code, timed_out: timedOut, stdout: stdout.text(), stderr: stderr.text(),
        truncated: stdout.truncated() || stderr.truncated(),
      });
    });
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
  });
}

export async function executeApprovedVerification(
  ctx: RequestContext, ipc: Pick<SavaletdClient, "checkPath">,
  params: VerifierRunParams & { confirmed_by: string }, deps: VerifierDeps,
): Promise<VerifierRunResult> {
  const start = performance.now();
  const { confirmed_by, expected_sha256, ...input } = params;
  const audit = deps.audit ?? fallbackAudit;
  const target = { scope: input.scope, rel_path: input.rel_path };
  let command_preview = "";
  let approved = false;
  const complete = (
    status: VerifierRunResult["status"], reason_code: VerifierReason,
    output: VerifierOutput = { exit_code: null, timed_out: false, stdout: "", stderr: "", truncated: false },
  ): VerifierRunResult => ({
    ...output, status, reason_code, command_preview, duration_ms: Math.round(performance.now() - start),
    audit: audit.record(ctx, "verifier.run", target, {
      allowed: approved,
      reason_code: approved ? "ALLOWED" : reason_code === "INVALID_ARGUMENTS" ||
          reason_code === "VERIFICATION_FAILED" || reason_code === "VERIFICATION_TIMEOUT" ||
          reason_code === "TARGET_CHANGED" || reason_code === "ABORTED" ? "POLICY_ERROR" : reason_code,
      policy_version: POLICY_VERSION,
    }),
  });
  try {
    assertDesktopOwner(ctx, deps);
    if (!confirmed_by || confirmed_by !== ctx.viewer.user_id) throw new VerifierError("APPROVAL_REQUIRED");
    if (expected_sha256 !== undefined &&
        (typeof expected_sha256 !== "string" || !/^[a-fA-F0-9]{64}$/.test(expected_sha256))) {
      throw new VerifierError("INVALID_ARGUMENTS");
    }
    if (deps.signal?.aborted) throw new VerifierError("ABORTED");
    const { args, cwd, file } = await validateRun(ctx, ipc, input, deps);
    const command = commandFor(args.runner, file, args.test_filter);
    command_preview = commandPreview(command);
    if (deps.signal?.aborted) throw new VerifierError("ABORTED");
    if (expected_sha256 !== undefined &&
        readScriptSnapshot(cwd, file).sha256 !== expected_sha256.toLowerCase()) {
      throw new VerifierError("TARGET_CHANGED");
    }
    approved = true;
    const output = await (deps.runner_exec ?? spawnVerification)({
      cmd: command.cmd, argv: command.argv, cwd, env: sanitizedEnv(), timeout_ms: args.timeout_sec * 1000,
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    if (deps.signal?.aborted && !output.timed_out) return complete("failed", "ABORTED");
    const stdout = Buffer.from(redactText(output.stdout));
    const stderr = Buffer.from(redactText(output.stderr));
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    const success = output.exit_code === 0 && !output.timed_out;
    return complete(success ? "success" : "failed",
      success ? "ALLOWED" : output.timed_out ? "VERIFICATION_TIMEOUT" : "VERIFICATION_FAILED", {
        ...output,
        stdout: decoder.decode(stdout.subarray(0, MAX_OUTPUT_BYTES), { stream: true }),
        stderr: decoder.decode(stderr.subarray(0, MAX_OUTPUT_BYTES), { stream: true }),
        truncated: output.truncated || stdout.length > MAX_OUTPUT_BYTES || stderr.length > MAX_OUTPUT_BYTES,
      });
  } catch (error) {
    return approved ? complete("failed", deps.signal?.aborted ? "ABORTED" : "VERIFICATION_FAILED")
      : complete("denied", error instanceof VerifierError ? error.reason_code : "POLICY_ERROR");
  }
}

export function createDesktopVerifierPlugin(deps: VerifierDeps): SavaletPlugin {
  return {
    manifest: desktopVerifierManifest,
    createContributions({ ipc }) {
      function result(status: ToolResult["status"], content: ToolResult["content"]): ToolResult {
        return { call_id: "", status, content, evidence_ids: [], truncated: false };
      }
      const tool: PluginToolDefinition = {
        name: VERIFIER_RUN_TOOL,
        action: "verifier.run",
        description:
          "在本地桌面工作区发起受控白名单脚本/测试验证（python/node/node_test 必须传 rel_path 且不能传 test_filter；cargo_test 不能传 rel_path，可选传 test_filter）。每次必须由主人手动确认后才执行。",
        parameters: {
          type: "object", properties: PROPERTIES,
          required: ["workspace_id", "runner"], additionalProperties: false,
        },
        resolveTarget: () => ({ owner_only: true }),
        async prepareApproval(ctx, input) {
          if (!ipc) return result("denied", { reason_code: "POLICY_ERROR" });
          try {
            const effectiveInput =
              (input.scope === undefined || input.scope === "") && typeof input.workspace_id === "string"
                ? { ...input, scope: deps.resolve_workspace(input.workspace_id)?.scope ?? "" }
                : input;
            const { args, cwd, file } = await validateRun(ctx, ipc, effectiveInput, deps);
            const { preview, complete, sha256 } = readScriptSnapshot(cwd, file, true);
            return result("pending_approval", {
              approval_required: true,
              approval_kind: "verifier_run",
              reason_code: "APPROVAL_REQUIRED",
              prompt: "请检查目标脚本或项目是否可信，再确认本次验证。程序将以当前系统用户权限运行。",
              command_preview: commandPreview(commandFor(args.runner, file, args.test_filter)),
              script_preview: preview,
              script_preview_complete: complete,
              expected_sha256: sha256,
              workspace_id: args.workspace_id,
              scope: args.scope,
              runner: args.runner,
              ...(args.rel_path !== undefined ? { rel_path: file } : {}),
              ...(args.test_filter !== undefined ? { test_filter: args.test_filter } : {}),
              timeout_sec: args.timeout_sec,
            });
          } catch (error) {
            const reason_code = error instanceof VerifierError ? error.reason_code : "POLICY_ERROR";
            return result(reason_code === "INVALID_ARGUMENTS" ? "failed" : "denied", { reason_code });
          }
        },
        async execute() {
          return result("denied", { reason_code: "APPROVAL_REQUIRED" });
        },
      };
      return { tools: [tool] };
    },
  };
}
