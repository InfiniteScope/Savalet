import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanCommands } from "../../apps/server/src/agent-discovery.ts";
import { distribution, bundleOptions } from "./package-unix.mjs";

test("macOS and Linux use the matching native runtime and an architecture-specific filename", () => {
  for (const arch of ["x64", "arm64"]) {
    for (const platform of ["darwin", "linux"]) {
      const mac = platform === "darwin";
      const { filename, format } = distribution(platform, arch);
      assert.equal(format, mac ? "dmg" : "deb");
      assert.ok(filename.endsWith(arch + "." + format));
      const options = bundleOptions(mac, "/a b/runtime", "/icons");
      assert.deepEqual(options.bundle.resources, { "/a b/runtime/": "runtime/" });
      assert.equal(!!options.bundle.macOS, mac);
      assert.equal(!!options.bundle.linux, !mac);
    }
  }
  assert.throws(() => distribution("linux", "ia32"));
  assert.throws(() => distribution("win32", "x64"));
});

test("scan Agent CLIs installed for a user outside the inherited GUI PATH", t => {
  const home = mkdtempSync(join(tmpdir(), "savalet-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [platform, folder] of [["darwin", "Library/pnpm"], ["linux", ".local/share/pnpm"]]) {
    const dir = join(home, folder);
    const file = join(dir, "opencode");
    mkdirSync(dir, { recursive: true });
    const scan = () => scanCommands({ platform, home_dir: home }, ["opencode"]).get("opencode");
    assert.equal(scan(), undefined);
    writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    assert.equal(scan(), file);
    rmSync(file);
    assert.equal(scan(), undefined);
  }
});
