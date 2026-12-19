import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMockSavaletdClient } from "@savalet/contracts";
import { maxOfflineCharacters } from "@savalet/contracts/discovery";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { protectNames } from "./translation-terms.mjs";
import { OfflineTranslation } from "./offline-translation.ts";
import { createSavaletServer, normalizeAppConfig } from "./index.ts";

const config = { enabled: true, timeout_ms: 1000, max_response_bytes: 1024, block_private_networks: true };

test("offline translation requires a direct owner, accepts bounded text only and never falls back to an LLM", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "offline-http-"));
  const env = { SAVALET_OWNER_TOKEN: "offline-test" };
  const llm = new MockLlmGateway({ handler: () => ({ text: "unexpected" }) });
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
  assert.equal(llm.callCount, 0);
});

test("cancelling a pack install leaves no partial file and releases the download lock", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "offline-pack-"));
  const service = new OfflineTranslation(cwd, config);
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
  assert.equal(protectedText.masked, "From XZ121 to XZ122");
  assert.equal(protectedText.restore("XZ122 上的 XZ121"), "Hugging Face 上的 ReelBranch");
  for (const output of ["XZ121", "XZ123 XZ121", "XZ121 XZ121 XZ122"]) assert.equal(protectedText.restore(output), null);
  assert.equal(protectNames("Hardware XZ121 on Hacker News"), undefined);
  assert.equal(protectNames("A database on your computer"), undefined);
});
