import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { CompatDiscovery } from "./compat-discovery.ts";
import { ExtensionError } from "./mcp.ts";
import { parseVendor } from "./vendor.ts";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "compat-discovery-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const write = (key: string, content: string) => {
    const file = join(home, key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    return file;
  };
  return { home, write, service: new CompatDiscovery({ home, env: {} }) };
}

const changed = (e: unknown) => e instanceof ExtensionError && e.message === "CANDIDATE_CHANGED";
const script = 'throw new Error("never run during discovery");';
const skill = "---\nname: local-example\ndescription: A useful local example\n---\nSample instructions";

test("DSH discovers only marked packages in multiple profiles, separates code and static files", async t => {
  const { home, write, service } = fixture(t);
  const base = ".dsh/profiles/private-id/node_modules/@scope/example/";
  write(base + "package.json", JSON.stringify({ name: "@scope/example", keywords: ["dsh-plugin"], main: "./lib/index.js" }));
  write(base + "lib/index.js", script);
  write(base + "lib/private.js", "unused");
  write(base + "skills/example/SKILL.md", skill);
  write(base + "skills/example/references/one.txt", "Reference");
  write(base + "credentials.yaml", "private");
  write(base + ".env", "private");
  write(".dsh/profiles/private-id/node_modules/unrelated/package.json", '{"main":"index.js"}');
  write(".dsh/profiles/private-id/node_modules/unrelated/index.js", script);
  write(".dsh/profiles/other/vendor/demo/index.cjs", script);
  write(".dsh/skills/mine/SKILL.md", skill);
  const { candidates, truncated, skipped } = await service.scan();
  assert.equal(skipped, 0);
  assert.equal(truncated, false);
  assert.equal(candidates.length, 3);
  assert.ok(candidates.every(c => c.format === "dsh"));
  assert.ok(!JSON.stringify(candidates).includes(home));
  assert.doesNotMatch(JSON.stringify(candidates), /private-id|never run|Sample instructions/);
  const selected = candidates.find(c => c.name === "@scope/example")!;
  assert.ok(selected.skills);
  assert.equal(selected.entry, "lib/index.js");
  const snapshot = await service.read(selected.id);
  assert.equal(snapshot.source, script);
  assert.deepEqual(Object.keys(snapshot.files).sort(), [
    "package.json", "skills/example/SKILL.md", "skills/example/references/one.txt"
  ]);
  assert.equal(parseVendor(snapshot.files, snapshot.folder).resources.length, 1);
  const staticOnly = await service.read(selected.id, undefined, false);
  assert.deepEqual(staticOnly.files, snapshot.files);
  assert.ok(!("source" in staticOnly) && !("entry" in staticOnly));
});

test("DSH multiple script exports disable runtime only, keeping ordinary single-entry bundles usable", async t => {
  const { write, service } = fixture(t);
  const base = ".dsh/profiles/desktop/node_modules/";
  for (const name of ["single", "multi", "mixed"]) {
    const root = base + name + "/";
    const extra = name === "single" ? {} : { "./service": { types: "./svc.d.ts", default: "./svc.js" } };
    write(root + "package.json", JSON.stringify({
      name, keywords: ["dsh-bundle"], dsh: { bundle: {} }, main: "index.js",
      exports: {
        ".": { types: "./index.d.ts", default: "./index.js", require: "./index.cjs" },
        "./alias": "./index.js", "./package.json": "./package.json", "./style": "./style.css", ...extra
      }
    }));
    write(root + "index.js", script);
    if (name !== "single") write(root + "svc.js", script);
    if (name === "mixed") write(root + "skills/example/SKILL.md", skill);
  }
  const { candidates } = await service.scan();
  const single = candidates.find(c => c.name === "single")!;
  assert.equal(single.entry, "index.js");
  assert.equal((await service.read(single.id)).source, script);
  const multi = candidates.find(c => c.name === "multi")!;
  assert.equal(multi.reason, "MULTIPLE_ENTRIES");
  assert.equal(multi.entry, undefined);
  await assert.rejects(service.read(multi.id), changed);
  const mixed = candidates.find(c => c.name === "mixed")!;
  assert.ok(mixed.skills && !mixed.entry && mixed.reason === "MULTIPLE_ENTRIES");
  const snapshot = await service.read(mixed.id);
  assert.equal(snapshot.source, undefined);
  assert.equal(parseVendor(snapshot.files, snapshot.folder).resources.length, 1);
});

test("Pi discovers standalone code, explicitly declared extensions, prompts and skills without running code", async t => {
  const { write, service } = fixture(t);
  const pi = ".pi/agent/";
  write(pi + "extensions/standalone.ts", script);
  write(pi + "extensions/declaration/package.json", JSON.stringify({ pi: {
    extensions: ["./src/main.mjs"], skills: ["resources/skills"]
  } }));
  write(pi + "extensions/declaration/src/main.mjs", script);
  write(pi + "extensions/declaration/resources/skills/pkg/SKILL.md", skill);
  write(pi + "extensions/multi/package.json", '{"pi":{"extensions":["one.ts","two.js"]}}');
  write(pi + "extensions/multi/index.ts", script);
  write(pi + "skills/short.md", skill);
  write(pi + "skills/long/SKILL.md", skill);
  write(pi + "skills/long/index.js", script);
  write(pi + "prompts/brief.md", "Prompt");
  write(pi + "git/example.org/owner/repo/package.json", '{"pi":{"extensions":["extension.js"]}}');
  write(pi + "git/example.org/owner/repo/extension.js", script);
  const { candidates } = await service.scan();
  assert.equal(candidates.length, 7);
  assert.ok(candidates.every(c => c.format === "pi"));
  assert.equal(candidates.find(c => c.name === "declaration")?.entry, "src/main.mjs");
  assert.equal(candidates.find(c => c.name === "long")?.entry, undefined);
  for (const candidate of candidates) {
    if (candidate.name === "multi") {
      assert.equal(candidate.reason, "MULTIPLE_ENTRIES");
      await assert.rejects(service.read(candidate.id), changed);
      continue;
    }
    const snapshot = await service.read(candidate.id);
    assert.equal(snapshot.source, candidate.entry ? script : undefined);
    if (candidate.skills) assert.equal(parseVendor(snapshot.files, snapshot.folder).resources.length, 1);
  }
});

test("server roots can be overridden, but never scan the home directory as an agent root", async t => {
  const { home, write } = fixture(t);
  write(".pi/agent/extensions/default.ts", script);
  write(".dsh/vendor/default.js", script);
  write("custom pi/extensions/脚本.ts", script);
  write("custom dsh/profiles/headless/vendor/foo/index.js", script);
  write("specific/vendor/extra/index.js", script);
  write("extensions/home.ts", script);
  const env = {
    DSH_HOME: join(home, "custom dsh"), PI_CODING_AGENT_DIR: join(home, "custom pi"),
    DSH_PROFILE_DIR: join(home, "specific")
  };
  const result = await new CompatDiscovery({ home, env }).scan();
  assert.deepEqual(result.candidates.map(c => c.name).sort(), ["extra", "foo", "脚本.ts"]);
  const blocked = new CompatDiscovery({ home, env: { DSH_HOME: "..", PI_CODING_AGENT_DIR: home } });
  assert.deepEqual((await blocked.scan()).candidates, []);
});

test("read requires a short-lived, unchanged, instance-bound server ticket and respects aborts", async t => {
  const { home, write, service } = fixture(t);
  const path = ".pi/agent/extensions/sample.ts";
  write(path, script);
  let now = 0;
  const scanner = new CompatDiscovery({ home, env: {}, now: () => now });
  const id = (await scanner.scan()).candidates[0]!.id;
  await assert.rejects(service.read(id), changed);
  await assert.rejects(scanner.read(join(home, path)), changed);
  await assert.rejects(scanner.read(id, AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(scanner.scan(AbortSignal.abort()), { name: "AbortError" });
  write(path, "updated()");
  await assert.rejects(scanner.read(id), changed);
  const fresh = (await scanner.scan()).candidates[0]!.id;
  assert.equal((await scanner.read(fresh)).source, "updated()");
  const latest = (await scanner.scan()).candidates[0]!.id;
  await assert.rejects(scanner.read(fresh), changed);
  now += 5 * 60 * 1000;
  await assert.rejects(scanner.read(latest), changed);
});

test("rejects directory junctions, hardlinks, manifest traversal and post-scan directory replacement", async t => {
  const { home, write, service } = fixture(t);
  const secret = write("private/index.js", "not a plugin");
  const root = ".dsh/vendor/";
  write(root + "escape/package.json", '{"main":"../../../private/index.js"}');
  write(root + "linked/package.json", '{"main":"lib/index.js"}');
  write(root + "replace/lib/index.js", script);
  write(root + "replace/package.json", '{"main":"lib/index.js"}');
  const junction = (key: string) => symlinkSync(dirname(secret), join(home, root, key), "junction");
  junction("linked/lib");
  junction("redirect");
  linkSync(secret, join(home, root, "hardlink.js"));
  const { candidates, skipped } = await service.scan();
  assert.ok(skipped >= 3);
  assert.equal(candidates.find(c => c.name === "escape")?.reason, "UNSUPPORTED");
  const available = candidates.filter(c => !c.reason);
  assert.deepEqual(available.map(c => c.name), ["replace"]);
  rmSync(join(home, root, "replace/lib"), { recursive: true });
  junction("replace/lib");
  await assert.rejects(service.read(available[0]!.id), changed);
});

test("discovery remains bounded and rejects excessive source sizes", async t => {
  const { write, service } = fixture(t);
  write(".pi/agent/extensions/large.ts", "x".repeat(128 * 1024 + 1));
  const first = await service.scan();
  assert.equal(first.candidates.length, 0);
  assert.equal(first.skipped, 1);
  for (let i = 0; i < 110; i++) write(".pi/agent/extensions/file-" + i + ".ts", script);
  const result = await service.scan();
  assert.equal(result.truncated, true);
  assert.equal(result.candidates.length, 96);
});

test("an unusable script does not remove a valid static import or silently select another script", async t => {
  const { write, service } = fixture(t);
  write(".dsh/vendor/doc-tool/index.ts", "x".repeat(128 * 1024 + 1));
  write(".dsh/vendor/doc-tool/index.js", script);
  write(".dsh/vendor/doc-tool/SKILL.md", skill);
  const { candidates, skipped } = await service.scan();
  assert.equal(skipped, 1);
  const candidate = candidates[0]!;
  assert.ok(candidate.skills && !candidate.entry);
  assert.deepEqual((await service.read(candidate.id)).files, { "SKILL.md": skill });
});
