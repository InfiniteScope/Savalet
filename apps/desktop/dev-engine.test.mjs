import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { desktopEnvironment } from "./dev-engine.mjs";
import { boundIpcAddress, watchManagedDaemon } from "../../scripts/managed-daemon.mjs";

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

test("the managed daemon must announce an actual plain loopback IPC address", () => {
  for (const host of ["127.0.0.1", "[::1]", "localhost"]) {
    const address = "http://" + host + ":39729/ipc/v1";
    assert.equal(boundIpcAddress(address), address);
  }
  for (const address of [
    "invalid", "http://127.0.0.1:0/ipc/v1", "https://127.0.0.1:8777/ipc/v1",
    "http://192.0.2.1:8777/ipc/v1", "http://127.0.0.1:8777/other",
    "http://user:private@127.0.0.1:8777/ipc/v1", "http://127.0.0.1:8777/ipc/v1?private",
    "http://127.0.0.1:8777/ipc/v1#private",
  ]) {
    assert.throws(() => boundIpcAddress(address), { message: "savaletd 返回了无效的回环 IPC 地址" });
  }
});

test("a listening line alone never certifies startup when the child exits or IPC fails", async () => {
  const child = new EventEmitter();
  const watch = watchManagedDaemon(child, () => assert.fail("no live workbench yet"));
  await assert.rejects(watch.verify(async () => { throw new Error("private"); }), e =>
    e.message.includes("启动自检") && !e.message.includes("private"));
  await assert.rejects(watch.verify(async () => ({})), /启动自检/);
  const pending = watch.verify(() => new Promise(() => {}));
  child.emit("exit");
  await assert.rejects(pending, /启动期间已退出/);
  assert.throws(() => watch.ready(), /启动期间已退出/);
  child.emit("close");
});

test("a daemon exit after a healthy check but before announcing the workbench fails startup", async () => {
  const child = new EventEmitter();
  const watch = watchManagedDaemon(child, () => assert.fail("not ready yet"));
  await watch.verify(async () => ({ version: "fixture" }));
  child.exitCode = 0;
  assert.throws(() => watch.ready(), /启动期间已退出/);
});

test("only an unexpected exit of a ready managed daemon emits one disconnect diagnostic", async () => {
  for (const intentional of [true, false]) {
    const child = new EventEmitter();
    let notices = 0;
    const watch = watchManagedDaemon(child, () => { notices++; });
    await watch.verify(async () => ({ version: "fixture" }));
    watch.ready();
    if (intentional) watch.stop();
    child.emit("exit");
    child.emit("close");
    assert.equal(notices, intentional ? 0 : 1);
  }
});
