import { strict as assert } from "node:assert";
import { test } from "node:test";
import { downloadEnglishChinesePack, englishChinesePack } from "./index.ts";

const config = { enabled: true, timeout_ms: 1000, max_response_bytes: 1024, block_private_networks: true };

test("pack downloads use pinned public URLs, forbid redirects, enforce lengths and verify bytes", async () => {
  let requests = 0;
  const part = englishChinesePack[0];
  async function load(address: string, response?: Response) {
    for await (const _chunk of downloadEnglishChinesePack(config, new AbortController().signal, {
      dns_lookup: async () => [{ address }],
      fetch_impl: async (url, init) => {
        requests++;
        assert.equal(url, "https://firefox-settings-attachments.cdn.mozilla.net/main-workspace/translations-wasm/" + part.file);
        assert.equal(init?.credentials, "omit");
        assert.equal(init?.redirect, "error");
        return response!;
      },
    })) { /* consume */ }
  }
  await assert.rejects(load("127.0.0.1"), { code: "PRIVATE_NETWORK_BLOCKED" });
  assert.equal(requests, 0);
  await assert.rejects(load("8.8.8.8", Response.redirect("https://example.com")), { code: "HTTP_ERROR" });
  await assert.rejects(load("8.8.8.8", new Response("abc")), /校验失败/);
  await assert.rejects(load("8.8.8.8", new Response(new Uint8Array(part.size + 1))), /大小异常/);
  await assert.rejects(load("8.8.8.8", new Response(new Uint8Array(part.size))), /校验失败/);
  assert.equal(requests, 4);
});