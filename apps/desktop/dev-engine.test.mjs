import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { desktopEnvironment } from "./dev-engine.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));

test("the default dev daemon target stays in this checkout even with LOCALAPPDATA set", () => {
  const target = join(repo, "artifacts", "build", "native", "desktop-engine");
  const executable = join(target, "debug", "savaletd");
  const env = desktopEnvironment("dev", { LOCALAPPDATA: resolve("user data") }, (_, args) => {
    assert.equal(args[args.indexOf("--target-dir") + 1], target);
    const binary = { reason: "compiler-artifact", target: { name: "savaletd", kind: ["bin"] }, executable };
    return { status: 0, stdout: JSON.stringify(binary) };
  });
  assert.equal(env.SAVALET_DESKTOP_DEV_DAEMON, executable);
});

test("test runs get distinct temp directories and clean up on failure as well as success", () => {
  const paths = new Set();
  for (const code of [0, 17]) {
    const child = spawnSync(process.execPath, [join(repo, "scripts/run-check.mjs"), "node", "-e", `
      const dir = require("node:os").tmpdir();
      require("node:fs").writeFileSync(require("node:path").join(dir, "sample"), "test");
      console.log(JSON.stringify([dir, process.env.TEMP, process.env.TMP, process.env.TMPDIR]));
      process.exitCode = ${code};
    `], { encoding: "utf8" });
    assert.equal(child.status, code, child.stderr);
    const [dir, ...vars] = JSON.parse(child.stdout);
    assert.equal(dirname(dir), join(repo, "artifacts", "tests"));
    assert.deepEqual(vars, [dir, dir, dir]);
    assert.equal(existsSync(dir), false);
    paths.add(dir);
  }
  assert.equal(paths.size, 2);
});

test("dev launches Cargo's exact savaletd artifact, even on a cached build with a custom target", () => {
  const dir = resolve("isolated dev");
  const executable = join(dir, "desktop-engine", "custom-triple", "release", "savaletd.exe");
  const env = { CARGO_TARGET_DIR: dir, SAVALET_DAEMON_PROFILE: "release", SAVALET_DESKTOP_DEV_DAEMON: "old" };
  const result = desktopEnvironment("dev", env, (command, args) => {
    assert.equal(command, "cargo");
    assert.ok(args.includes("--locked") && args.includes("--release"));
    assert.equal(args[args.indexOf("--target-dir") + 1], join(dir, "desktop-engine"));
    const binary = { reason: "compiler-artifact", target: { name: "savaletd", kind: ["bin"] }, executable, fresh: true };
    return { status: 0, stdout: [
      { ...binary, target: { name: "build-script-build", kind: ["custom-build"] }, executable: resolve("other") },
      binary, { reason: "build-finished", success: true },
    ].map(row => JSON.stringify(row)).join("\r\n") };
  });
  assert.equal(result.SAVALET_DESKTOP_DEV_DAEMON, executable);
  assert.equal(env.SAVALET_DESKTOP_DEV_DAEMON, "old");
});

test("a failed or incomplete dev build never falls back to an older binary", () => {
  for (const status of [0, 1]) {
    assert.throws(() => desktopEnvironment("dev", {}, () => ({ status, stdout: "" })), /savaletd/);
  }
});

test("standalone builds and attached cores do not build a second daemon", () => {
  const unexpected = () => assert.fail("unexpected dev build");
  for (const env of [{ SAVALET_CORE_ENDPOINT: "http://127.0.0.1:8788" }, { SAVALET_CORE_ATTACHED: "1" }]) {
    assert.equal(desktopEnvironment("dev", env, unexpected), env);
  }
  const env = {};
  assert.equal(desktopEnvironment("build", env, unexpected), env);
});
