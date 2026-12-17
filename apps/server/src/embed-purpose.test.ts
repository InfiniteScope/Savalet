import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAppConfig } from "./config.ts";
import { createEmbeddingBridgeServer } from "./embed-bridge.ts";

test("Qwen3 instructions apply only to explicit queries, including after a model change and batch retry", async (t) => {
  let model = "qwen3-embedding:0.6b";
  const inputs: (string | string[])[] = [];
  const bridge = createEmbeddingBridgeServer({
    config: normalizeAppConfig({}),
    resolve_embedding: () => ({
      protocol: "openai", model_id: model, base_url: "http://127.0.0.1:11434/v1",
      dimensions: 2, api_key: "",
    }),
    fetch_impl: async (_url, options) => {
      const payload = JSON.parse(String(options?.body));
      assert.equal(Object.hasOwn(payload, "purpose"), false);
      inputs.push(payload.input);
      if (Array.isArray(payload.input)) return Response.json({}, { status: 501 });
      return Response.json({ data: [{ index: 0, embedding: [0.1, 0.2] }] });
    },
  });
  await bridge.listen(0);
  t.after(() => bridge.close());
  const submit = async (input: string | string[], purpose?: string, status = 200) => {
    const response = await fetch(bridge.endpoint!, {
      method: "POST", body: JSON.stringify({ input, purpose }),
    });
    assert.equal(response.status, status);
    await response.json();
  };

  await submit("short");
  await submit("short", "document");
  await submit(["alpha", "beta"], "document");
  assert.deepEqual(inputs.splice(0), ["short", "short", ["alpha", "beta"], "alpha", "beta"]);
  await submit("short", "query");
  const query = String(inputs.pop());
  assert.match(query, /^Instruct: [^\n]+\nQuery: short$/);
  await submit(query, "query");
  assert.deepEqual(inputs.splice(0), [query]);

  model = "Qwen/Qwen3-Embedding-4B";
  await submit(["short"], "query");
  assert.deepEqual(inputs.splice(0), [[query], query]);

  model = "other-embedding";
  await submit("short", "query");
  await submit("short", "unknown", 400);
  assert.deepEqual(inputs, ["short"]);
});
