import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { createMockSavaletdClient, type RequestContext, type SecurityCheckPathParams } from "@savalet/contracts";
import { AuditTrail } from "@savalet/policy-core";
import {
  createDesktopVerifierPlugin, executeApprovedVerification, VERIFIER_RUN_TOOL,
  type VerifierDeps, type VerifierRunParams,
} from "./index.ts";

const owner: RequestContext = {
  request_id: "request", session_id: "session", message: "", received_at: "2026-12-09T00:00:00Z",
  viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:local", "blog-public"] },
  location: { kind: "standalone" },
};
const base = { workspace_id: "ws_local", scope: "ws:local", runner: "node", rel_path: "verify.mjs" } as const;

function fixture(t: TestContext) {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), "savalet-verifier-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "project");
  mkdirSync(root);
  const write = (file: string, contents: string) => writeFileSync(join(root, file), contents);
  write(base.rel_path, "console.log(1 + 1);\n");
  const checks: SecurityCheckPathParams[] = [];
  const ipc = createMockSavaletdClient();
  const checkPath = ipc.checkPath;
  ipc.checkPath = async (params) => {
    checks.push(params);
    return checkPath(params);
  };
  const audit = new AuditTrail();
  const deps: VerifierDeps = {
    desktop_host: true, deployment_mode: "local", audit,
    resolve_workspace: (id) => id === base.workspace_id
      ? { root, scope: base.scope, visibility: base.scope } : undefined,
  };
  const execute = (args: Partial<VerifierRunParams & { confirmed_by: string }> = {}, ctx = owner) =>
    executeApprovedVerification(ctx, ipc, { ...base, confirmed_by: "owner", ...args }, deps);
  const propose = async (args: Record<string, unknown> = {}, ctx = owner) => {
    const { manifest, createContributions } = createDesktopVerifierPlugin(deps);
    assert.deepEqual(manifest.provides.tools, [VERIFIER_RUN_TOOL]);
    const { tools } = await createContributions({ ipc, plugin_id: manifest.id, services: {}, now: () => new Date() });
    return tools![0]!.prepareApproval!(ctx, { ...base, ...args });
  };
  return { root, temp, write, checks, ipc, audit, deps, execute, propose };
}

test("proposal is read-only, clamps timeout and returns a bounded redacted preview", async (t) => {
  const { write, checks, deps, propose } = fixture(t);
  deps.runner_exec = async () => assert.fail("A proposal must never spawn a runner");
  const script = ["// sk-abcdefghijklmnopqrstuv", ...Array(39).fill("// 123"), "// hidden"].join("\n");
  write(base.rel_path, script);
  const proposal = await propose({ timeout_sec: 40 });
  assert.equal(proposal.status, "pending_approval");
  assert.deepEqual(proposal.content, {
    approval_required: true, approval_kind: "verifier_run", reason_code: "APPROVAL_REQUIRED",
    prompt: proposal.content.prompt, command_preview: "node --no-warnings verify.mjs",
    script_preview: ["// <redacted-secret>", ...Array(39).fill("// 123")].join("\n"),
    script_preview_complete: false,
    expected_sha256: createHash("sha256").update(script).digest("hex"),
    workspace_id: base.workspace_id, scope: base.scope, runner: "node", rel_path: base.rel_path, timeout_sec: 30,
  });
  assert.equal(typeof proposal.content.prompt, "string");
  assert.deepEqual(checks[0], {
    visible_scopes: owner.viewer.visible_scopes, workspace_id: base.workspace_id, rel_path: base.rel_path, op: "read",
  });
  write(base.rel_path, "x".repeat(2500));
  assert.equal(String((await propose({ timeout_sec: 0 })).content.script_preview).length, 2400);
  assert.equal((await propose({ timeout_sec: 0 })).content.timeout_sec, 1);
  assert.equal((await propose()).content.timeout_sec, 15);
});

test("complete means byte-identical to the entire UTF-8 script or Cargo manifest", async t => {
  const { write, propose, root } = fixture(t);
  for (const source of ["", "console.log('核对🧪');\r\n", "// 123\n".repeat(40),
    "// 123\r\n".repeat(40), "x".repeat(2400), "🧪".repeat(1200)]) {
    write(base.rel_path, source);
    const { content } = await propose();
    assert.equal(content.script_preview_complete, true);
    assert.equal(content.script_preview, source);
    assert.equal(content.expected_sha256, createHash("sha256").update(source).digest("hex"));
  }
  for (const source of ["// safe\n".repeat(40) + "console.log(41)", "// safe\n".repeat(41),
    "x".repeat(2401), "x".repeat(2399) + "🧪", "中文".repeat(2000), "abc\rdef",
    "// sk-abcdefghijklmnopqrstuv", "// /home/sample/test.txt", "// \u202eabc", "// \x1b[2J",
    Buffer.from([0x2f, 0x2f, 0xc0, 0x80])]) {
    writeFileSync(join(root, base.rel_path), source);
    const { content } = await propose();
    assert.equal(content.script_preview_complete, false);
    const preview = String(content.script_preview);
    assert.ok(preview.length <= 2400 && preview.isWellFormed());
    assert.doesNotMatch(preview, /console\.log|sk-abc|\/home\/|[\u202e\x1b]/);
    assert.equal(content.expected_sha256, createHash("sha256").update(source).digest("hex"));
  }
  write("Cargo.toml", "[workspace]\r\n");
  const manifest = await propose({ runner: "cargo_test", rel_path: undefined });
  assert.equal(manifest.content.script_preview, "[workspace]\r\n");
  assert.equal(manifest.content.script_preview_complete, true);
});

test("a sensitive block cannot leak across preview line or byte boundaries", async t => {
  const { write, propose } = fixture(t);
  for (const length of [5, 12000]) {
    write(base.rel_path, "// safe\n".repeat(38) + "-----BEGIN PRIVATE KEY-----\n" +
      "synthetic-value" + "x".repeat(length) + "\n-----END PRIVATE KEY-----\n");
    const { content } = await propose();
    assert.equal(content.script_preview_complete, false);
    assert.match(String(content.script_preview), /<redacted-secret>/);
    assert.doesNotMatch(JSON.stringify(content), /synthetic-value/);
  }
  write(base.rel_path, 'const password = "synthetic-value";\n');
  const { content } = await propose();
  assert.equal(content.script_preview_complete, false);
  assert.doesNotMatch(JSON.stringify(content), /synthetic-value/);
});

test("Cargo's default manifest requires Rust path authorization on proposal and confirmation", async (t) => {
  const { ipc, write, deps, execute, propose } = fixture(t);
  write("Cargo.toml", "[workspace]\n");
  const check = t.mock.method(ipc, "checkPath", async () => ({
    allowed: false, reason_code: "PATH_FORBIDDEN" as const,
  }));
  deps.runner_exec = async () => assert.fail("An unauthorized Cargo test must not run");
  const args = { runner: "cargo_test", rel_path: undefined } as const;
  assert.equal((await propose(args)).content.reason_code, "PATH_FORBIDDEN");
  assert.equal((await execute(args)).reason_code, "PATH_FORBIDDEN");
  assert.deepEqual(check.mock.calls.map(({ arguments: [request] }) => request), [
    { visible_scopes: owner.viewer.visible_scopes, workspace_id: base.workspace_id, rel_path: "Cargo.toml", op: "read" },
    { visible_scopes: owner.viewer.visible_scopes, workspace_id: base.workspace_id, rel_path: "Cargo.toml", op: "read" },
  ]);
});

test("verification compares the complete script to its preview digest before starting the runner", async (t) => {
  const { write, deps, execute, propose } = fixture(t);
  const script = "// " + "x".repeat(70 * 1024);
  write(base.rel_path, script);
  const { content } = await propose();
  assert.equal(content.script_preview_complete, false);
  assert.equal(content.expected_sha256, createHash("sha256").update(script).digest("hex"));
  let runs = 0;
  deps.runner_exec = async () => {
    runs += 1;
    return { exit_code: 0, timed_out: false, stdout: "", stderr: "", truncated: false };
  };
  const expected_sha256 = String(content.expected_sha256);
  write(base.rel_path, script + "y");
  assert.equal((await execute({ expected_sha256 })).reason_code, "TARGET_CHANGED");
  assert.equal(runs, 0);
  write(base.rel_path, script);
  assert.equal((await execute({ expected_sha256 })).status, "success");
  assert.equal(runs, 1);
});

test("all approved runners use exact argv and sanitized output is audited", async (t) => {
  const { root, write, deps, audit, execute } = fixture(t);
  write("verify.py", "print(2)\n");
  write("Cargo.toml", "[workspace]\n");
  const node = process.execPath;
  const python = process.platform === "win32" ? "python" : "python3";
  const cases = [
    ["node", "verify.mjs", undefined, node, ["--no-warnings", "verify.mjs"]],
    ["node_test", "verify.mjs", undefined, node, ["--test", "verify.mjs"]],
    ["python", "verify.py", undefined, python, ["-I", "-B", "verify.py"]],
    ["cargo_test", undefined, "pkg::tests", "cargo", ["test", "pkg::tests"]],
    ["cargo_test", undefined, undefined, "cargo", ["test"]],
  ] as const;
  for (const [runner, rel_path, test_filter, cmd, argv] of cases) {
    deps.runner_exec = async (execution) => {
      assert.equal(execution.cmd, cmd);
      assert.deepEqual(execution.argv, argv);
      assert.equal(execution.cwd, root);
      assert.equal(execution.timeout_ms, 15_000);
      assert.equal(execution.env.PYTHONUTF8, "1");
      assert.equal(execution.env.NO_COLOR, "1");
      return { exit_code: 0, timed_out: false, stdout: "sk-abcdefghijklmnopqrstuv\n", stderr: "", truncated: false };
    };
    const run = await execute({ runner, rel_path, test_filter });
    assert.equal(run.status, "success");
    assert.equal(run.stdout, "<redacted-secret>\n");
    assert.equal(run.audit.user_id, owner.viewer.user_id);
    assert.equal(run.audit.action, "verifier.run");
    assert.equal(run.audit.allowed, true);
  }
  assert.equal(audit.size, cases.length);
});

test("authorization and workspace denials apply to proposal and confirmation", async (t) => {
  const { deps, checks, execute, propose } = fixture(t);
  deps.runner_exec = async () => assert.fail("Authorization failed");
  const guest: RequestContext = { ...owner, viewer: { ...owner.viewer, role: "guest" } };
  assert.equal((await propose({}, guest)).content.reason_code, "ACTION_FORBIDDEN");
  assert.equal((await execute({}, guest)).reason_code, "ACTION_FORBIDDEN");
  assert.equal((await execute({ confirmed_by: "someone-else" })).reason_code, "APPROVAL_REQUIRED");
  for (const gate of [{ deployment_mode: "server" }, { desktop_host: false }, { still_enabled: () => false }] as const) {
    const original = { ...deps };
    Object.assign(deps, gate);
    assert.equal((await propose()).content.reason_code, "ACTION_FORBIDDEN");
    assert.equal((await execute()).reason_code, "ACTION_FORBIDDEN");
    Object.assign(deps, original, { still_enabled: undefined });
  }
  const hidden: RequestContext = { ...owner, viewer: { ...owner.viewer, visible_scopes: ["blog-public"] } };
  assert.equal((await propose({}, hidden)).content.reason_code, "SCOPE_FORBIDDEN");
  assert.equal((await execute({}, hidden)).reason_code, "SCOPE_FORBIDDEN");
  for (const args of [{ workspace_id: "missing" }, { scope: "blog-public" }]) {
    assert.equal((await propose(args)).content.reason_code, "SCOPE_FORBIDDEN");
    assert.equal((await execute(args)).reason_code, "SCOPE_FORBIDDEN");
  }
  deps.resolve_workspace = () => ({ root: "", scope: base.scope, visibility: "blog-public:alias" });
  assert.equal((await propose()).content.reason_code, "SCOPE_FORBIDDEN");
  assert.equal((await execute()).reason_code, "SCOPE_FORBIDDEN");
  assert.equal(checks.length, 0);
});

test("proposal and confirmation reject malformed runners, paths and arguments", async (t) => {
  const { execute, propose } = fixture(t);
  const cases = [
    [{ runner: "shell" }, "INVALID_ARGUMENTS"], [{ runner: "Node" }, "INVALID_ARGUMENTS"],
    [{ rel_path: undefined }, "INVALID_ARGUMENTS"], [{ rel_path: "script.py" }, "INVALID_ARGUMENTS"],
    [{ rel_path: "../outside.mjs" }, "PATH_FORBIDDEN"], [{ rel_path: "%2e%2e/outside.mjs" }, "PATH_FORBIDDEN"],
    [{ rel_path: "C:/outside.mjs" }, "PATH_FORBIDDEN"], [{ rel_path: ".ssh/private.mjs" }, "PATH_FORBIDDEN"],
    [{ rel_path: "missing.mjs" }, "PATH_FORBIDDEN"], [{ timeout_sec: Infinity }, "INVALID_ARGUMENTS"],
    [{ runner: "node_test", rel_path: "*.mjs" }, "INVALID_ARGUMENTS"], [{ cwd: "elsewhere" }, "INVALID_ARGUMENTS"],
    [{ runner: "cargo_test", rel_path: undefined }, "PATH_FORBIDDEN"],
    [{ runner: "cargo_test", rel_path: undefined, test_filter: "pkg test" }, "INVALID_ARGUMENTS"],
    [{ runner: "cargo_test", rel_path: undefined, test_filter: "--release" }, "INVALID_ARGUMENTS"],
  ] as const;
  for (const [args, reason] of cases) {
    assert.equal((await propose(args)).content.reason_code, reason, JSON.stringify(args));
    assert.equal((await execute(args as Partial<VerifierRunParams>)).reason_code, reason, JSON.stringify(args));
  }
});

test("Rust denial, path changes and symbolic links fail closed", async (t) => {
  const { root, temp, ipc, deps, execute, propose } = fixture(t);
  assert.equal((await propose()).status, "pending_approval");
  const checkPath = ipc.checkPath;
  ipc.checkPath = async () => ({ allowed: false, reason_code: "PATH_FORBIDDEN" });
  assert.equal((await execute()).reason_code, "PATH_FORBIDDEN");
  ipc.checkPath = async () => ({ allowed: true, resolved_rel_path: "another.mjs", reason_code: "ALLOWED" });
  assert.equal((await propose()).content.reason_code, "PATH_FORBIDDEN");
  ipc.checkPath = async (params) => {
    deps.still_enabled = () => false;
    return checkPath(params);
  };
  assert.equal((await execute()).reason_code, "ACTION_FORBIDDEN");
  deps.still_enabled = undefined;
  ipc.checkPath = checkPath;
  symlinkSync(root, join(temp, "linked-root"), "junction");
  symlinkSync(root, join(root, "linked-folder"), "junction");
  assert.equal((await propose({ rel_path: "linked-folder/verify.mjs" })).content.reason_code, "PATH_FORBIDDEN");
  assert.equal((await execute({ rel_path: "linked-folder/verify.mjs" })).reason_code, "PATH_FORBIDDEN");
  await t.test("file symlink", async (subtest) => {
    try {
      symlinkSync(join(root, base.rel_path), join(root, "linked.mjs"), "file");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        subtest.skip("Windows file symlink creation requires Developer Mode or administrator rights");
        return;
      }
      throw error;
    }
    assert.equal((await propose({ rel_path: "linked.mjs" })).content.reason_code, "PATH_FORBIDDEN");
    assert.equal((await execute({ rel_path: "linked.mjs" })).reason_code, "PATH_FORBIDDEN");
  });
  deps.resolve_workspace = () => ({ root: join(temp, "linked-root"), scope: base.scope, visibility: base.scope });
  assert.equal((await propose()).content.reason_code, "PATH_FORBIDDEN");
  assert.equal((await execute()).reason_code, "PATH_FORBIDDEN");
});

test("real Node runs a script with no inherited secrets and caps both streams", async (t) => {
  const { write, execute } = fixture(t);
  const sum = await execute();
  assert.equal(sum.status, "success");
  assert.equal(sum.stdout, "2\n");
  const names = [
    "SAVALET_DESKTOP_BRIDGE_TOKEN", "MY_KEY", "MY_TOKEN", "MY_SECRET", "OPENAI_TEST",
    "DEEPSEEK_TEST", "ANTHROPIC_TEST", "AWS_TEST", "NODE_OPTIONS", "NODE_V8_COVERAGE",
  ];
  const previous = names.map((name) => process.env[name]);
  t.after(() => names.forEach((name, index) => {
    if (previous[index] === undefined) delete process.env[name];
    else process.env[name] = previous[index];
  }));
  for (const name of names) process.env[name] = "verifier-test-secret";
  write(base.rel_path, "console.log(JSON.stringify(" + JSON.stringify(names) + ".filter(name => name in process.env)));\n");
  assert.equal((await execute()).stdout, "[]\n");
  write(base.rel_path, 'process.stdout.write("x".repeat(20_000)); process.stderr.write("y".repeat(20_000)); process.exitCode = 3;\n');
  const result = await execute();
  assert.equal(result.status, "failed");
  assert.equal(result.exit_code, 3);
  assert.equal(result.truncated, true);
  assert.equal(result.stdout, "x".repeat(16 * 1024));
  assert.equal(result.stderr, "y".repeat(16 * 1024));
});

test("real Node child is killed at the timeout", async (t) => {
  const { write, execute } = fixture(t);
  write(base.rel_path, "console.log(process.pid); setInterval(() => {}, 50);\n");
  const result = await execute({ timeout_sec: 1 });
  assert.equal(result.status, "failed");
  assert.equal(result.reason_code, "VERIFICATION_TIMEOUT");
  assert.equal(result.exit_code, null);
  assert.equal(result.timed_out, true);
  const pid = Number(result.stdout.trim());
  assert.ok(pid > 0, "Runner must have started before it was killed");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("Windows timeout and abort terminate the process tree before the direct kill fallback", {
  skip: process.platform !== "win32",
}, async (t) => {
  for (const aborted of [false, true]) {
    await t.test(aborted ? "abort with failed taskkill" : "timeout", async (t) => {
      const { deps, execute } = fixture(t);
      const controller = new AbortController();
      deps.signal = controller.signal;
      const calls: string[] = [];
      const child = Object.assign(new EventEmitter(), {
        pid: 123,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill() {
          calls.push("fallback");
          queueMicrotask(() => child.emit("close", null));
          return true;
        },
      });
      const spawn = t.mock.method(childProcess, "spawn", (cmd: string, argv: string[]) => {
        if (cmd === process.execPath) {
          if (aborted) queueMicrotask(() => controller.abort());
          return child as unknown as ChildProcess;
        }
        assert.match(cmd, /[\\/]System32[\\/]taskkill\.exe$/i);
        assert.deepEqual(argv, ["/PID", "123", "/T", "/F"]);
        calls.push("taskkill");
        const killer = new EventEmitter();
        queueMicrotask(() => {
          calls.push("taskkill finished");
          if (aborted) killer.emit("error", new Error("taskkill unavailable"));
          else killer.emit("close", 0);
        });
        return killer as ChildProcess;
      });
      syncBuiltinESMExports();
      try {
        const result = await execute({ timeout_sec: 1 });
        assert.equal(result.reason_code, aborted ? "ABORTED" : "VERIFICATION_TIMEOUT");
        assert.deepEqual(calls, ["taskkill", "taskkill finished", "fallback"]);
      } finally {
        spawn.mock.restore();
        syncBuiltinESMExports();
      }
    });
  }
});
