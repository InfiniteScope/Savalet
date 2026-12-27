import test from "node:test";
import assert from "node:assert/strict";
import { localExtensions, type VendorPlugin } from "./client/lib/api.ts";
import { checkVendorChange, checkVendorPreview, defaultScriptName, prepareRuntimePreview, prepareVendorPreview,
  validNumericQuery, validScriptName, vendorMessage } from "./client/lib/vendor-plugin.ts";

function file(path: string, content: BlobPart = "Skill") {
  const item = new File([content], path.split("/").at(-1)!);
  return Object.defineProperty(item, "webkitRelativePath", { value: path });
}

test("folder preview reads only supported text, never opens scripts, private or unrelated files", async () => {
  const entries = [
    "savalet.plugin.json", "SKILL.md", "references/guide.txt", "skills/greet.md",
    "skills/write/SKILL.md", "skills/write/references/讲义.md", "prompts/check.md",
  ];
  const skipped = ["package-lock.json", "index.js", "index.ts", ".env", "node_modules/f/skills/code.md", "skills/write/private.md",
    "prompts/.private/secret.md", "resources/skills/hello.md", "references/data.csv", "README.md"];
  const untrusted = skipped.map(name => {
    const item = file("资料/" + name);
    item.arrayBuffer = async () => { throw new Error("unexpected read"); };
    return item;
  });
  const preview = await prepareVendorPreview([...entries.map(name => file("资料/" + name)), ...untrusted]);
  assert.equal(preview.skipped, skipped.length);
  assert.equal(preview.action.folder, "资料");
  assert.deepEqual(Object.keys(preview.action.files), entries);
  assert.equal(Object.hasOwn(preview.action, "replace"), false);
  const pi = await prepareVendorPreview([file("p/resources/skills/summary/SKILL.md"), file("p/resources/prompts/write.md"), file("p/package.json")], "old");
  assert.equal(pi.action.replace, "old");
  assert.deepEqual(Object.keys(pi.action.files), ["resources/skills/summary/SKILL.md", "resources/prompts/write.md", "package.json"]);
});

test("folder preview rejects unsafe names, duplicates, oversized, code-only or unreadable input", async () => {
  for (const path of ["root/../SKILL.md", "root//SKILL.md", "root/..\\SKILL.md", "/SKILL.md", "root/prompts/test:read.md"]) {
    await assert.rejects(prepareVendorPreview([file(path)]), /INVALID_VENDOR/);
  }
  await assert.rejects(prepareVendorPreview([file("p/skill.md"), file("p/SKILL.md")]), /INVALID_VENDOR/);
  await assert.rejects(prepareVendorPreview([file("p/SKILL.md"), file("q/settings.json")]), /INVALID_VENDOR/);
  await assert.rejects(prepareVendorPreview([file("p/SKILL.md", new Uint8Array([255]))]), /VENDOR_READ/);
  await assert.rejects(prepareVendorPreview([file("p/package.json"), file("p/index.ts")]), /NO_VENDOR_RESOURCES/);
  await assert.rejects(prepareVendorPreview([file("p/SKILL.md", "x".repeat(128 * 1024 + 1))]), /VENDOR_SIZE/);
  await assert.rejects(prepareVendorPreview(Array.from({ length: 65 }, (_, i) => file("p/prompts/" + i + ".md"))), /VENDOR_SIZE/);
  await assert.rejects(prepareVendorPreview(Array.from({ length: 3 }, (_, i) => file("p/prompts/" + i + ".md", "x".repeat(102401)))), /VENDOR_SIZE/);
});

test("authorization requires a complete preview for the specific plugin and replacement", () => {
  const resource = { name: "intro", kind: "skill" as const, description: "Intro", body: "Hello", references: ["references/a.txt"], files: { "references/a.txt": "A" } };
  const plugin: VendorPlugin = { kind: "vendor", id: "new", name: "Intro", description: "Intro", enabled: true, format: "skills",
    package_id: "intro", resources: [resource], warnings: [], version: "1.1", folder: "Intro" };
  const target = { ...plugin, id: "old", enabled: false };
  const update = { ...plugin, enabled: target.enabled, replaces: target.id };
  checkVendorPreview(plugin);
  checkVendorPreview(update, target);
  assert.throws(() => checkVendorPreview(update), /VENDOR_MISMATCH/);
  assert.throws(() => checkVendorPreview(plugin, target), /VENDOR_MISMATCH/);
  assert.throws(() => checkVendorPreview({ ...update, package_id: "other" }, target), /VENDOR_MISMATCH/);
  assert.throws(() => checkVendorPreview({ ...plugin, resources: [{ ...resource, files: {} }] }), /INVALID_VENDOR/);
  assert.throws(() => checkVendorPreview({ ...plugin, resources: [{ ...resource, body: "" }] }), /INVALID_VENDOR/);
  assert.throws(() => checkVendorPreview({ ...plugin, resources: [] }), /INVALID_VENDOR/);
  const grant = { action: "grant", id: plugin.id, confirm: true } as const;
  checkVendorChange([update], grant, update);
  assert.throws(() => checkVendorChange([target, update], grant, update), /VENDOR_CHANGED/);
  assert.throws(() => checkVendorChange([plugin], grant, update), /VENDOR_CHANGED/);
  assert.throws(() => checkVendorChange([target], { action: "remove", id: "old" }), /VENDOR_CHANGED/);
  assert.throws(() => checkVendorChange([target], { action: "toggle", id: "old", enabled: true }), /VENDOR_CHANGED/);
});

test("vendor lifecycle uses the authenticated extension endpoint and grants only a preview ID", async t => {
  const requests: RequestInit[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/api/admin/extensions");
    assert.equal(init.credentials, "same-origin");
    requests.push(init);
    return Response.json({ entries: [] });
  });
  const { action } = await prepareVendorPreview([file("p/prompts/hello.md")], "old");
  await localExtensions();
  await localExtensions(action);
  await localExtensions({ action: "grant", id: "new", confirm: true });
  await localExtensions({ action: "show", id: "new" });
  await localExtensions({ action: "toggle", id: "new", enabled: false });
  await localExtensions({ action: "remove", id: "new" });
  assert.deepEqual(requests.map(item => item.method ?? "GET"), ["GET", "POST", "POST", "POST", "POST", "POST"]);
  assert.deepEqual(JSON.parse(String(requests[2].body)), { action: "grant", id: "new", confirm: true });
});

test("single scripts use explicit source and name and never include a local path", async () => {
  for (const suffix of ["ts", "js", "mjs", "cjs"]) {
    const source = file("private-folder/index." + suffix, "// Fixture");
    assert.equal(defaultScriptName(source, "pi"), "pi-index");
    assert.equal(defaultScriptName(source, "dsh"), "dsh-index");
    assert.deepEqual(await prepareRuntimePreview(source, "pi", " my-version ", "old"), {
      action: "preview_runtime", entry: "index." + suffix, folder: "my-version", source: "// Fixture", format: "pi", replace: "old",
    });
  }
  assert.ok(validScriptName("我的插件"));
  for (const name of [" ", ".", "..", "bad/folder", "bad\\folder", "x:y", "x\u202ey", "y".repeat(129)]) {
    assert.ok(!validScriptName(name));
    await assert.rejects(prepareRuntimePreview(file("index.ts"), "dsh", name), /INVALID_VENDOR/);
  }
  const huge = file("index.ts", new Uint8Array(128 * 1024 + 1));
  huge.arrayBuffer = async () => { throw new Error("unexpected read"); };
  await assert.rejects(prepareRuntimePreview(huge, "dsh", "demo"), /SCRIPT_SIZE/);
  await assert.rejects(prepareRuntimePreview(file("index.js", new Uint8Array([0xff])), "pi", "demo"), /VENDOR_READ/);
  await assert.rejects(prepareRuntimePreview(file("index.ts", "\0"), "pi", "demo"), /VENDOR_READ/);
  await assert.rejects(prepareRuntimePreview(file("index.html"), "pi", "demo"), /SCRIPT_NAME/);
});

test("a runtime grant must match the preview hash and selected tools in the saved snapshot", () => {
  const first = { name: "report", field: null, description: "Report" };
  const second = { name: "lookup", field: "query", description: "Lookup" };
  const runtime = { entry: "index.js", hash: "a".repeat(64), tools: [first, second] };
  const plugin: VendorPlugin = { kind: "vendor", id: "new", name: "Demo", enabled: true, format: "dsh",
    package_id: "demo", resources: [], warnings: [], description: "Demo", version: "1.0.0", folder: "demo", runtime };
  const saved = { ...plugin, runtime: { ...runtime, tools: [second] } };
  const grant = { action: "grant", id: plugin.id, confirm: true, tools: ["lookup"] } as const;
  checkVendorPreview(plugin);
  for (const tools of [[], [first, first]]) {
    assert.throws(() => checkVendorPreview({ ...plugin, runtime: { ...runtime, tools } }), /INVALID_VENDOR/);
  }
  const selection = { ...grant, tools: [...grant.tools] };
  checkVendorChange([saved], selection, plugin);
  for (const changed of [runtime, { ...runtime, tools: [first] }, { ...saved.runtime, hash: "b".repeat(64) },
    { ...runtime, tools: [{ ...second, field: "other" }] }]) {
    assert.throws(() => checkVendorChange([{ ...saved, runtime: changed }], selection, plugin), /VENDOR_CHANGED/);
  }
});

test("numeric tool input accepts finite values and rejects duplicate or undeclared fields", () => {
  const tool = { name: "demo", description: "", field: "json", numeric_fields: ["x", "y"], required_fields: ["x"] };
  for (const input of ['{"x":1}', ' {"x":-0.5,"y":1.5} ', '{"x":0}']) assert.ok(validNumericQuery(tool, input));
  assert.ok(validNumericQuery({ ...tool, required_fields: [] }, "{}"));
  for (const input of ["", "{}", "1", "[]", '{"x":1,"x":3}', '{"y":1}', '{"x":"2"}', '{"x":1,"z":0}',
    '{"x":1e99}', '{"x":1e999}', '{"x":false}', '{"x":[1]}', '{"x":\n1}']) assert.ok(!validNumericQuery(tool, input), input);
});

test("local discovery and runtime actions never resend code with grants or manual calls", async t => {
  const inputs: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/api/admin/extensions");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.method, "POST");
    inputs.push(JSON.parse(String(init.body)));
    return Response.json({ entries: [] });
  });
  await localExtensions({ action: "scan_plugins" });
  await localExtensions({ action: "preview_candidate", id: "one" });
  await localExtensions({ action: "preview_runtime", id: "two", replace: "old" });
  await localExtensions({ action: "grant", id: "new", confirm: true, tools: ["lookup"] });
  await localExtensions({ action: "test_runtime", id: "new", tool: "lookup", query: "API" });
  assert.deepEqual(inputs, [
    { action: "scan_plugins" }, { action: "preview_candidate", id: "one" },
    { action: "preview_runtime", id: "two", replace: "old" }, { action: "grant", id: "new", confirm: true, tools: ["lookup"] },
    { action: "test_runtime", id: "new", tool: "lookup", query: "API" },
  ]);
});

test("warnings and recovery messages are bilingual and do not reflect server text", () => {
  for (const code of ["VENDOR_CHANGED", "PREVIEW_EXPIRED", "NO_VENDOR_RESOURCES", "SKIPPED_RESTRICTED", "STATIC_ONLY", "PROMPT_LITERAL",
    "UNSUPPORTED", "MULTIPLE_ENTRIES", "CANDIDATE_CHANGED", "COMPAT_TIMEOUT", "COMPAT_BUSY", "COMPAT_UNSUPPORTED", "COMPAT_UNAVAILABLE",
    "COMPAT_FAILED", "PLUGIN_COMMAND_INVALID", "PLUGIN_UNAVAILABLE", "INVALID_ARGUMENTS", "SCRIPT_NAME", "SCRIPT_SIZE"]) {
    assert.notEqual(vendorMessage(code, true), vendorMessage("UNKNOWN", true));
    assert.match(vendorMessage(code, false), /\p{Script=Han}/u);
    assert.doesNotMatch(vendorMessage(code, true), /\p{Script=Han}/u);
  }
  assert.doesNotMatch(vendorMessage("private-token", true), /private-token/);
});
