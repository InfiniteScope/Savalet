import { createHash } from "node:crypto";
import { findFirefoxParts, readFirefoxPart } from "./firefox-translation.ts";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMockSavaletdClient } from "@savalet/contracts";
import { maxOfflineCharacters, parseGlossary } from "@savalet/contracts/discovery";
import { setTimeout as delay } from "node:timers/promises";
import { englishChinesePack } from "@savalet/web-tools";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { polish, protectNames } from "./translation-terms.mjs";
import { OfflineTranslation } from "./offline-translation.ts";
import { createSavaletServer, normalizeAppConfig } from "./index.ts";

const config = { enabled: true, timeout_ms: 1000, max_response_bytes: 1024, block_private_networks: true };

test("offline translation requires a direct owner, accepts bounded text only and never falls back to an LLM", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "offline-http-"));
  const env = { SAVALET_OWNER_TOKEN: "offline-test" };
  const llm = new MockLlmGateway({ handler: () => ({ text: "unexpected" }) });
  // Keep this test independent of language packs installed on the developer's machine.
  t.mock.method(OfflineTranslation.prototype, "check", async () => {});
  const app = await createSavaletServer({ cwd, env, llm, ipc: createMockSavaletdClient(),
    config: normalizeAppConfig({ deployment: { mode: "local" }, storage: { data_dir: cwd },
      local_admin: { enabled: true }, web_tools: { enabled: false }, workspaces: [] }, env) });
  t.after(async () => { await app.close(); rmSync(cwd, { recursive: true, force: true }); });
  const { port } = await app.listen(0, "127.0.0.1");
  const url = "http://127.0.0.1:" + port + "/api/admin/translation";
  const api = (body?: object, headers = {}) => fetch(url, {
    headers: { authorization: "Bearer " + env.SAVALET_OWNER_TOKEN, "content-type": "application/json", ...headers },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  assert.ok([401, 403].includes((await fetch(url)).status));
  assert.equal((await api(undefined, { "x-forwarded-for": "127.0.0.1" })).status, 403);
  assert.equal((await api({ action: "remove" }, { origin: "https://example.com" })).status, 403);
  assert.equal((await api({ action: "check" }, { origin: "https://example.com" })).status, 403);
  assert.equal((await api({ action: "check" })).status, 200);
  assert.equal((await api({ action: "install" })).status, 403);
  const status = await (await api()).json();
  assert.equal(status.state, "absent");
  assert.equal(status.can_download, false);
  for (const texts of [[], [" "], ["a", "b", "c"], ["a\0b"], [42], ["x".repeat(maxOfflineCharacters), "x"]]) {
    assert.equal((await api({ action: "translate", texts })).status, 400);
  }
  const request = { action: "translate", texts: ["An English title", "Some text."] };
  assert.equal((await (await api(request)).json()).error, "PACK_REQUIRED");
  const path = join(cwd, "mozilla-en-zh-hans-v3.pack");
  writeFileSync(path, "not a model");
  assert.equal((await (await api()).json()).state, "invalid");
  truncateSync(path, status.total); // exact length, wrong hash
  assert.equal((await (await api(request)).json()).error, "PACK_INVALID");
  assert.equal((await (await api()).json()).state, "invalid");
  assert.equal((await (await api({ action: "remove" })).json()).state, "absent");
  const glossary = await (await api({ action: "glossary" })).json();
  assert.equal(glossary.text, "");
  const edit = { ...glossary, action: "save_glossary", text: "Lightworks\ntrail camera = 红外相机" };
  assert.equal((await api(edit, { origin: "https://example.com" })).status, 403);
  assert.equal((await api(edit, { "x-forwarded-for": "127.0.0.1" })).status, 403);
  assert.equal((await api({ ...edit, text: "bad = " })).status, 400);
  const saved = await (await api(edit)).json();
  assert.equal(saved.text, edit.text);
  assert.notEqual(saved.revision, glossary.revision);
  assert.equal((await api({ ...edit, text: "stale" })).status, 409);
  assert.equal((await api({ action: "remove" })).status, 200);
  assert.deepEqual((new OfflineTranslation(cwd, config)).glossary(), saved);
  assert.equal((await api({ ...edit, revision: saved.revision, text: "" })).status, 200);
  assert.equal(llm.callCount, 0);
});

test("pausing before any bytes arrive leaves no empty file and releases the download lock", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "offline-pack-"));
  const service = new OfflineTranslation(cwd, config, { profileRoots: [] });
  t.after(async () => { await service.close(); rmSync(cwd, { recursive: true, force: true }); });
  service.install();
  service.install();
  assert.equal(service.status().state, "downloading");
  assert.equal(service.remove(), false);
  await assert.rejects(service.translate(["hello"], new AbortController().signal), /TRANSLATION_BUSY/);
  await service.cancel();
  assert.equal(service.status().state, "absent");
  assert.deepEqual(readdirSync(cwd), []);
});

test("technical names survive reordering, incomplete or altered substitutions use the original input", () => {
  const protectedText = protectNames("From ReelBranch to Hugging Face");
  assert.equal(protectedText.masked, "From XZ-1 to XZ-2");
  assert.equal(protectedText.restore("XZ-2 上的 XZ-1"), "Hugging Face 上的 ReelBranch");
  for (const output of ["XZ-1", "XZ-3 XZ-1", "XZ-1 XZ-1 XZ-2", "XZ-1 XZ-2 XZ"]) assert.equal(protectedText.restore(output), null);
  assert.equal(protectNames("Hardware XZ121 on Hacker News"), undefined);
  assert.equal(protectNames("A database on your computer"), undefined);
});

test("offline names use context, not a blanket title-case or agent substitution", () => {
  const text = protectNames("Robotics: Control of Skyfin in Atlas Lab and Nimbus Studio");
  assert.equal(text.masked, "Robotics: Control of XZ-1 in XZ-2 and XZ-3");
  assert.equal(text.restore("XZ-2 和 XZ-3 上的 XZ-1"), "Atlas Lab 和 Nimbus Studio 上的 Skyfin");
  assert.equal(protectNames("From Theory to Practice: Training Neural Networks on a Budget"), undefined);
  assert.equal(protectNames("AI and Climate Change"), undefined);
  assert.equal(polish("Travel agent", "旅行代理"), "旅行代理");
  assert.equal(polish("An autonomous agent?", "自主代理?"), "自主智能体？");
  assert.equal(polish("Set a proxy server", "代理服务器"), "代理服务器");
});

test("glossary entries are literal, case sensitive, bounded, and survive dropped markers", () => {
  const terms = parseGlossary("Sound\nSound Lab = 声音实验室\nC++\nfield notes = 田野笔记");
  assert.ok(terms);
  const text = protectNames("Sound Lab uses C++ for field notes", terms);
  assert.equal(text.masked, "XZ-1 uses XZ-2 for XZ-3");
  assert.equal(text.restore("XZ-1 用 XZ-2 整理 XZ-3"), "声音实验室 用 C++ 整理 田野笔记");
  assert.equal(text.recover(() => ["用", "整理"]), "声音实验室用 C++ 整理田野笔记");
  const mixed = protectNames("Test XZ-1 with C++ and XZ-1", [...terms, ["XZ-1", "XZ-1"]]);
  assert.equal(mixed.masked, "Test QZ-1 with QZ-2 and QZ-3");
  assert.equal(mixed.restore("用QZ-2测试QZ-1和QZ-3"), "用 C++ 测试 XZ-1 和 XZ-1");
  assert.equal(mixed.restore("QZ-1 QZ-1 QZ-2"), null);
  const many = protectNames("Sound Lab\n".repeat(40), terms);
  assert.equal(many.restore(many.masked), "声音实验室\n".repeat(40));
  assert.equal(protectNames("Our sound lab has Soundproof walls", terms), undefined);
  for (const bad of ["A = B = C", "a = ", "a\na", "x.*", "a = a\0", "a".repeat(3001),
    Array.from({ length: 65 }, (_, i) => "name" + i).join("\n")]) assert.equal(parseGlossary(bad), null);
  assert.deepEqual(parseGlossary(""), []);
});

const filename = "mozilla-en-zh-hans-v3.pack";
const engine = englishChinesePack[0];
const dns_lookup = async () => [{ address: "8.8.8.8" }];
async function settled(service: OfflineTranslation) {
  for (let i = 0; service.isBusy() && i < 500; i++) await delay(10);
  assert.equal(service.isBusy(), false);
}

test("dropped chunks survive bounded retries, process restart, and explicit discard", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "offline-restart-"));
  const ranges: (string | null)[] = [];
  const create = () => new OfflineTranslation(cwd, config, { profileRoots: [], retryDelayMs: 1, web: {
    dns_lookup, fetch_impl: async (_url, init) => {
      const range = new Headers(init?.headers).get("range");
      ranges.push(range);
      if (!range) return new Response("abc");
      const offset = Number(range.slice(6, -1));
      return new Response("def", { status: 206, headers: {
        "content-range": "bytes " + offset + "-" + (engine.size - 1) + "/" + engine.size,
      } });
    },
  } });
  const first = create();
  const next = create();
  t.after(async () => { await first.close(); await next.close(); rmSync(cwd, { recursive: true, force: true }); });
  first.install();
  await settled(first);
  assert.equal(first.status().failure, "network");
  assert.equal(first.status().received, 9);
  assert.deepEqual(ranges, [null, "bytes=3-", "bytes=6-"]);
  await first.close();
  assert.equal(next.status().state, "paused");
  assert.equal(next.status().received, 9);
  next.install();
  await settled(next);
  assert.equal(ranges[3], "bytes=9-");
  assert.equal(readFileSync(join(cwd, filename + ".part"), "utf8"), "abcdefdefdefdefdef");
  assert.equal(next.remove(), true);
  assert.equal(next.status().state, "absent");
  assert.deepEqual(readdirSync(cwd), []);
});

test("pause interrupts a stalled read without losing already written bytes", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "offline-pause-"));
  const service = new OfflineTranslation(cwd, config, { profileRoots: [], web: {
    dns_lookup, fetch_impl: async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from("prefix"));
        init?.signal?.addEventListener("abort", () => controller.error(new Error("paused")), { once: true });
      },
    })),
  } });
  t.after(async () => { await service.close(); rmSync(cwd, { recursive: true, force: true }); });
  service.install();
  for (let i = 0; !service.status().received && i < 200; i++) await delay(10);
  await service.cancel();
  assert.equal(service.status().state, "paused");
  assert.equal(service.status().received, 6);
  assert.equal(readFileSync(join(cwd, filename + ".part"), "utf8"), "prefix");
});

test("only matching Firefox attachment files are reusable, and import checks them again", async t => {
  const root = mkdtempSync(join(tmpdir(), "offline-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "test.default/storage/permanent/chrome/idb/3870112724rsegmnoittet-es.files");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "213");
  const data = Buffer.from("verified translation bytes");
  const part = { name: "engine", size: data.length, sha256: createHash("sha256").update(data).digest("hex") } as const;
  const signal = new AbortController().signal;
  writeFileSync(join(dir, "not-an-attachment"), data);
  writeFileSync(join(root, "123"), data);
  writeFileSync(path, Buffer.alloc(data.length));
  assert.equal((await findFirefoxParts(signal, [root], [part])).size, 0);
  writeFileSync(path, data);
  const result = await findFirefoxParts(signal, [root], [part]);
  assert.equal(result.get("engine"), path);
  assert.deepEqual(await readFirefoxPart(path, part, signal), data);
  writeFileSync(path, Buffer.alloc(data.length));
  assert.equal(await readFirefoxPart(path, part, signal), undefined);
});

test("a local-only import cannot go online when files are missing", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "offline-eviction-"));
  let requests = 0;
  const service = new OfflineTranslation(cwd, config, { profileRoots: [], web: {
    dns_lookup, fetch_impl: async () => { requests++; throw new Error("Network forbidden"); },
  } });
  t.after(async () => { await service.close(); rmSync(cwd, { recursive: true, force: true }); });
  await service.check();
  service.install(false);
  await settled(service);
  assert.equal(requests, 0);
  assert.equal(service.status().failure, "offline");
  assert.deepEqual(readdirSync(cwd), []);
});

test("same-sized foreign blobs and corrupt downloads never become an installed engine", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "offline-checksum-"));
  const dir = join(cwd, "test.default/storage/permanent/chrome/idb/3870112724rsegmnoittet-es.files");
  mkdirSync(dir, { recursive: true });
  const blob = join(dir, "100");
  writeFileSync(blob, Buffer.alloc(engine.size));
  const service = new OfflineTranslation(cwd, config, { profileRoots: [cwd], retryDelayMs: 1, web: {
    dns_lookup, fetch_impl: async () => new Response(new Uint8Array(engine.size)),
  } });
  t.after(async () => { await service.close(); rmSync(cwd, { recursive: true, force: true }); });
  await service.check();
  assert.equal(service.status().reusable, 0);
  service.install();
  await settled(service);
  assert.equal(service.status().failure, "integrity");
  assert.equal(service.status().received, 0);
  assert.deepEqual(readdirSync(cwd), ["test.default"]);
  assert.equal(readFileSync(blob).length, engine.size);
});
