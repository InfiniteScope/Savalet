// Both runners use their own loopback IPC, an isolated data directory and
// synthetic or explicitly supplied files. Never inherit an owner or provider token.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createHttpSavaletdClient, type SavaletdClient } from "@savalet/contracts";

const root = resolve(import.meta.dirname, "../..");

// Windows may have target/release/savaletd.exe open in the running desktop app.
export function evaluationBinary(explicit?: string): string {
  const override = explicit ?? process.env.SAVALET_EVAL_BIN;
  return override ? resolve(override) : join(root, "target", "release", process.platform === "win32" ? "savaletd.exe" : "savaletd");
}

interface EvaluationOptions {
  executable?: string;
  dir: string;
  configPath: string;
  scope: { visible_scopes: string[]; workspace_id: string };
  expected: number;
  upstreamFailures?: () => number;
}

export async function withEvaluationIndex(
  options: EvaluationOptions, evaluate: (client: SavaletdClient, indexMs: number) => Promise<void>,
) {
  const { dir, configPath, scope, expected } = options;
  const bin = evaluationBinary(options.executable);
  let daemon: ReturnType<typeof spawn> | undefined;
  try {
    const token = randomUUID();
    const started = performance.now();
    const child = spawn(resolve(bin), ["--config", configPath, "--policy", join(root, "config/policy.default.yaml"),
      "--port", "0", "--no-watch"], {
      cwd: dir, windowsHide: true, env: {
        SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, TMPDIR: dir,
        SAVALET_IPC_TOKEN: token,
      },
    });
    daemon = child;
    let error = "";
    child.stderr.on("data", (chunk) => { error = (error + chunk).slice(-1024); });
    const endpoint = await new Promise<string>((res, rej) => {
      const timer = setTimeout(() => rej(new Error("Startup timeout: " + error)), 60_000);
      child.once("error", (err) => { clearTimeout(timer); rej(err); });
      child.once("exit", () => { clearTimeout(timer); rej(new Error("Daemon exited: " + error)); });
      let out = "", ready = false;
      child.stdout.on("data", (buf) => {
        if (ready) return;
        out = (out + buf).slice(-2048);
        const match = /savaletd listening on (http:\/\/127\.0\.0\.1:\d+\/ipc\/v1)/.exec(out);
        if (match) { clearTimeout(timer); ready = true; res(match[1]!); }
      });
    });
    const client = createHttpSavaletdClient(endpoint, { auth_token: token, timeout_ms: 60_000 });
    let last = -1, progressAt = started, nextCheck = started + 2000;
    while (true) {
      const { total } = await client.listCatalog({ ...scope, filters: { index_state: "indexed" }, limit: 1, offset: 0 });
      if (total === expected) break;
      const failures = options.upstreamFailures?.() ?? 0;
      if (total !== last) {
        progressAt = performance.now();
        last = total;
      }
      if (total > expected || failures || performance.now() - progressAt > 90_000 || performance.now() - started > 1_800_000) {
        throw new Error(`Incomplete index: ${total}/${expected} with ${failures} upstream failures. ${error}`);
      }
      if (performance.now() >= nextCheck) {
        nextCheck = performance.now() + 2000;
        for (const index_state of ["skipped", "failed"] as const) {
          const bad = await client.listCatalog({ ...scope, filters: { index_state }, limit: 1, offset: 0 });
          if (bad.total) throw new Error(`${bad.total} documents ${index_state} during indexing`);
        }
      }
      await delay(150);
    }
    await evaluate(client, Math.round(performance.now() - started));
  } finally {
    if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon, "exit");
      daemon.kill();
      await exited;
    }
  }
}
