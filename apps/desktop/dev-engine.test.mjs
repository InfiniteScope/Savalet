import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import { desktopEnvironment } from "./dev-engine.mjs";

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
