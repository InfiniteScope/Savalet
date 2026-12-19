import { strict as assert } from "node:assert";
import { test } from "node:test";
import { downloadEnglishChinesePart, englishChinesePack } from "./index.ts";

const config = { enabled: true, timeout_ms: 1000, max_response_bytes: 1024, block_private_networks: true };
const part = englishChinesePack[0];

async function load(offset: number, get: typeof fetch, address = "8.8.8.8") {
  const result = [];
  for await (const chunk of downloadEnglishChinesePart(config, part.name, offset, new AbortController().signal, {
    dns_lookup: async () => [{ address }],
    fetch_impl: async (url, init) => {
      assert.equal(url, "https://firefox-settings-attachments.cdn.mozilla.net/main-workspace/translations-wasm/" + part.file);
      assert.equal(init?.credentials, "omit");
      assert.equal(init?.redirect, "error");
      return get(url, init);
    },
  })) result.push(chunk);
  return Buffer.concat(result);
}

test("pack requests are public-only, pinned, and bounded by exact frame length", async () => {
  const unexpected = async () => { throw new Error("Unexpected fetch"); };
  await assert.rejects(load(0, unexpected, "127.0.0.1"), { code: "PRIVATE_NETWORK_BLOCKED" });
  for (const offset of [-1, NaN, 0.5, part.size]) await assert.rejects(load(offset, unexpected), { code: "CONFIG_ERROR" });
  await assert.rejects(load(0, async () => Response.redirect("https://example.com")), { code: "HTTP_ERROR" });
  await assert.rejects(load(0, async () => new Response("abc")), /分段不完整/);
  await assert.rejects(load(0, async () => new Response(new Uint8Array(part.size + 1))), /大小异常/);
});

test("resume requires the exact suffix and rejects a mismatched Content-Range or Content-Length", async () => {
  const offset = part.size - 3;
  const range = "bytes " + offset + "-" + (part.size - 1) + "/" + part.size;
  const suffix = await load(offset, async (_url, init) => {
    assert.equal(new Headers(init?.headers).get("range"), "bytes=" + offset + "-");
    return new Response("abc", { status: 206, headers: { "content-range": range, "content-length": "3" } });
  });
  assert.equal(suffix.toString(), "abc");
  for (const headers of [{ "content-range": "bytes 0-2/3" }, {}, { "content-range": range, "content-length": "4" }]) {
    await assert.rejects(load(offset, async () => new Response("abc", { status: 206, headers })), { code: "HTTP_ERROR" });
  }
});

test("a server ignoring or rejecting Range cannot duplicate a partial prefix", async () => {
  for (const reject of [false, true]) {
    const offset = part.size - 3;
    const requests: (string | null)[] = [];
    const result = await load(offset, async (_url, init) => {
      requests.push(new Headers(init?.headers).get("range"));
      if (reject && requests.length === 1) return new Response(null, { status: 416 });
      return new Response(Buffer.concat([Buffer.alloc(offset), Buffer.from("end")]));
    });
    assert.equal(result.toString(), "end");
    assert.deepEqual(requests, ["bytes=" + offset + "-", ...(reject ? [null] : [])]);
  }
});