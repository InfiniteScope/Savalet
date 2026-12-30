import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { artifactDirectory } from "../artifacts.mjs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { scanCommands } from "../../apps/server/src/agent-discovery.ts";
import { distribution, bundleOptions } from "./package-unix.mjs";
import { assessDistribution, createDmg, signingOptions } from "./macos-signing.mjs";
import { buildScripts } from "./build-scripts.mjs";

test("desktop Node bundles keep the terminal lean and resolve workers from scripts/", async () => {
  // Inspect the real production graph in memory, without a Rust build or license downloads.
  const { metafile: { outputs } } = await buildScripts("runtime", "org.savalet.test");
  const files = Object.keys(outputs);
  const cli = "runtime/apps/cli/src/main.mjs";
  const offline = "runtime/apps/cli/src/index.mjs";
  const worker = "runtime/scripts/compat-worker.mjs";
  assert.equal(outputs[worker].entryPoint, "apps/server/src/extensions/compat-worker.mjs");
  assert.ok(outputs[offline].inputs["apps/cli/src/index.ts"]);
  assert.ok(outputs[cli].imports.some(i => i.path === offline && i.kind === "dynamic-import"));
  for (const input of ["apps/server/src/agent-learning.ts", "apps/server/src/doc-parser.ts", "apps/server/src/extensions/compat.ts",
    "apps/server/src/offline-translation.ts", "apps/server/src/local-extract.mjs", "apps/web-console/src/assets.ts"]) {
    const owners = files.filter(path => outputs[path].inputs[input]);
    assert.equal(owners.length, 1, input);
    assert.match(owners[0], /^runtime\/scripts\/[^/]+\.mjs$/, input);
  }

  // Follow synchronous imports only. The command and TUI chunks are loaded on demand.
  const seen = new Set();
  const loading = new Set();
  function visit(path) {
    assert.ok(!loading.has(path), "circular import at " + path);
    if (seen.has(path)) return;
    loading.add(path);
    for (const i of outputs[path].imports) if (!i.external && i.kind !== "dynamic-import") visit(i.path);
    loading.delete(path);
    seen.add(path);
  }
  visit(cli);
  assert.ok(!seen.has(worker));
  for (const path of seen) {
    assert.ok(!Object.keys(outputs[path].inputs).some(name => name.includes("quickjs")), path);
  }
  for (const name of ["command", "tui"]) {
    const entry = files.find(path => outputs[path].entryPoint === `apps/cli/src/agent/${name}.ts`);
    assert.ok(entry && !seen.has(entry), name + " must be lazy");
    visit(entry);
  }
  const inputs = [...seen].flatMap(path => Object.keys(outputs[path].inputs));
  assert.ok(inputs.includes("scripts/desktop/runtime-home.mjs"));
  for (const input of inputs) assert.doesNotMatch(input, /^(apps\/(server|mcp-server|web-console)|plugins|node_modules)\//);
  for (const path of files) visit(path);
});

test("the split ESM desktop runtime can issue a pinned mobile invitation without OpenSSL", async t => {
  const folder = mkdtempSync(join(artifactDirectory("tests"), "mobile-bundle-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  await build({
    entryPoints: ["apps/server/src/mobile/pairing.ts"], outdir: folder,
    outExtension: { ".js": ".mjs" }, platform: "node", target: "node24", format: "esm",
    bundle: true, minify: true, splitting: true,
    banner: { js: "import {createRequire as __create} from 'node:module';const require=__create(import.meta.url);" },
  });
  const { createMobilePairing } = await import(pathToFileURL(join(folder, "pairing.mjs")).href);
  const mobile = createMobilePairing(() => undefined);
  try {
    const state = await mobile.apply({ action: "start", host: "127.0.0.1" });
    assert.ok(state.running && state.qr?.size && state.invitation?.split("|")[1]?.length === 64);
  } finally {
    mobile.stop();
  }
});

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
  assert.throws(() => distribution("linux", "x64", "local"));
  const local = distribution("darwin", "arm64", "local");
  assert.equal(local.directory, "target/desktop-test");
  assert.match(local.filename, /-arm64-local\.dmg$/);
  assert.equal(distribution("darwin", "arm64").directory, "release");
});

const credentials = {
  APPLE_SIGNING_IDENTITY: "Developer ID Application: Example (AB12345678)",
  APPLE_NOTARY_PROFILE: "savalet-test",
};

test("the opt-in macOS beta never signs with personal or distribution credentials", () => {
  const env = { ...credentials, APPLE_DEVELOPMENT_IDENTITY: "00".repeat(20) };
  assert.deepEqual(signingOptions("adhoc-beta", env, () => assert.fail("Unexpected Keychain access")), { identity: "-" });
  assert.throws(() => signingOptions("beta", env), /Unknown/);
  for (const arch of ["arm64", "x64"]) {
    const beta = distribution("darwin", arch, "adhoc-beta");
    assert.equal(beta.filename, distribution("darwin", arch).filename);
    assert.equal(beta.directory, "target/macos-beta");
    assert.throws(() => distribution("linux", arch, "adhoc-beta"));
  }
});

test("macOS distribution never silently falls back to local signing", () => {
  for (const identity of [undefined, "-", "Apple Development: Example (AB12345678)", "Developer ID Installer: Example (AB12345678)"]) {
    assert.throws(() => signingOptions("release", { ...credentials, APPLE_SIGNING_IDENTITY: identity }), /Developer ID Application/);
  }
  assert.throws(() => signingOptions("release", { ...credentials, APPLE_NOTARY_PROFILE: " " }), /APPLE_NOTARY_PROFILE/);
  assert.throws(() => signingOptions("release", credentials, () => "0 valid identities found"), /not found/);
  assert.deepEqual(signingOptions("local", credentials), { identity: "-" });
});

function macFixture(t, status = "Accepted") {
  const scratch = mkdtempSync(join(artifactDirectory("tests"), "Savalet 签名 "));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const app = join(scratch, "Savalet.app");
  const runtime = join(app, "Contents/Resources/runtime");
  mkdirSync(join(runtime, "node_modules"), { recursive: true });
  writeFileSync(join(runtime, "node_modules/canvas.node"), "");
  const calls = [];
  const execute = (...args) => {
    calls.push(args);
    if (args[1] === "find-identity") return '"' + credentials.APPLE_SIGNING_IDENTITY + '"';
    if (args[1] === "notarytool") return JSON.stringify({ status, id: "submission" });
  };
  const signing = signingOptions("release", credentials, execute);
  return { scratch, app, runtime, calls, execute, signing };
}

test("macOS signs inside out, staples before imaging and checks both Gatekeeper policies", t => {
  const { scratch, app, runtime, calls, execute, signing } = macFixture(t);
  const image = createDmg(app, scratch, "Savalet.dmg", signing, execute);
  assessDistribution(image, app, signing, execute);
  const signatures = calls.filter(args => args.includes("--sign"));
  assert.deepEqual(signatures.map(args => args.at(-1)),
    [join(runtime, "node"), join(runtime, "savaletd"), join(runtime, "node_modules/canvas.node"), app, image]);
  assert.ok(signatures.every(args => args.includes("--timestamp") && args.includes(credentials.APPLE_SIGNING_IDENTITY)));
  assert.deepEqual(signatures.filter(args => args.includes("--entitlements")), [signatures[0]]);
  assert.ok(signatures.slice(0, -1).every(args => args.includes("runtime")));
  const checks = calls.filter(args => args.includes("--verify"));
  assert.ok(checks.every(args => args.some(arg => arg.includes('subject.OU] = "AB12345678"'))));
  const submits = calls.filter(args => args[1] === "notarytool");
  assert.deepEqual(submits.map(args => args[3]), [join(scratch, "Savalet.zip"), image]);
  assert.ok(submits.every(args => args.includes("--wait") && args.includes(credentials.APPLE_NOTARY_PROFILE)));
  assert.deepEqual(calls.filter(args => args[2] === "staple").map(args => args[3]), [app, image]);
  assert.ok(calls.findIndex(args => args[2] === "staple") < calls.findIndex(args => args[1] === "create"));
  assert.deepEqual(calls.filter(args => args.includes("--assess")).map(args => [args[3], args.at(-1)]),
    [["open", image], ["execute", app]]);
});

test("a rejected notarization prevents packaging, while local builds never contact Apple", t => {
  const { scratch, app, calls, execute, signing } = macFixture(t, "Invalid");
  assert.throws(() => createDmg(app, scratch, "bad.dmg", signing, execute), /Invalid.*submission/);
  assert.ok(!calls.some(args => args[2] === "staple" || args[1] === "create"));
  calls.length = 0;
  const local = signingOptions("local", credentials);
  const image = createDmg(app, scratch, "local.dmg", local, execute);
  assessDistribution(image, app, local, execute);
  assert.ok(!calls.some(args => args[0].endsWith("xcrun") || args[0].endsWith("spctl")));
  const signed = calls.filter(args => args.includes("--sign"));
  assert.ok(signed.every(args => args.includes("--timestamp=none")));
  assert.deepEqual(signed.slice(0, -1).filter(args => !args.includes("runtime")).map(args => args.at(-1)),
    [join(app, "Contents/Resources/runtime/node")]);
});

test("a local development certificate keeps Node hardened without starting notarization", t => {
  const { scratch, app, calls, execute } = macFixture(t);
  const fingerprint = "A0".repeat(20);
  const env = { ...credentials, APPLE_DEVELOPMENT_IDENTITY: fingerprint };
  assert.throws(() => signingOptions("local", env, () => ""), /Apple Development/);
  const signing = signingOptions("local", env, () => fingerprint + ' "Apple Development: Example"');
  createDmg(app, scratch, "dev.dmg", signing, execute);
  const signed = calls.filter(args => args.includes("--sign"));
  assert.ok(signed.every(args => args.includes(fingerprint)));
  assert.ok(signed.slice(0, -1).every(args => args.includes("runtime")));
  assert.ok(!calls.some(args => args[0].endsWith("xcrun")));
});

test("a rejected disk image or Gatekeeper assessment fails the distribution", t => {
  const { app, scratch, calls, execute, signing } = macFixture(t);
  const rejectImage = (...args) => args[1] === "notarytool" && args[3].endsWith(".dmg")
    ? JSON.stringify({ status: "Invalid", id: "disk-image" }) : execute(...args);
  assert.throws(() => createDmg(app, scratch, "bad.dmg", signing, rejectImage), /Invalid.*disk-image/);
  assert.deepEqual(calls.filter(args => args[2] === "staple").map(args => args[3]), [app]);
  for (const policy of ["open", "execute"]) {
    assert.throws(() => assessDistribution("test.dmg", app, signing, (...args) => {
      if (args[1] === "--assess" && args[3] === policy) throw Error("Gatekeeper rejected");
      return execute(...args);
    }), /Gatekeeper rejected/);
  }
});

test("scan Agent CLIs installed for a user outside the inherited GUI PATH", t => {
  const home = mkdtempSync(join(artifactDirectory("tests"), "savalet-cli-"));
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
