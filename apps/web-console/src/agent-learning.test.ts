import assert from "node:assert/strict";
import test from "node:test";
import { agentLearningApi } from "./client/lib/api.ts";

for (const success of [true, false]) {
  test(`reopening local history waits for a ${success ? "successful" : "failed"} default save and reads back the server value`, async t => {
    const save = Promise.withResolvers<Response>();
    const input = { action: "set_recent_default", recent: true } as const;
    const status = { available: true, running: false, recent_default: success, clients: [] };
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(url, "/api/admin/agent-learning");
      assert.equal(init.credentials, "same-origin");
      requests.push(init.method ?? "GET");
      if (init.method === "POST") {
        assert.equal(init.keepalive, true);
        assert.deepEqual(JSON.parse(String(init.body)), input);
        return save.promise;
      }
      return Response.json(status);
    });
    const saving = agentLearningApi(input);
    const reopened = agentLearningApi();
    assert.deepEqual(requests, ["POST"]);
    save.resolve(success ? Response.json(status) : Response.json({ error: "SAVE_FAILED" }, { status: 500 }));
    if (success) assert.deepEqual(await saving, status);
    else await assert.rejects(saving);
    assert.deepEqual(await reopened, status);
    assert.deepEqual(requests, ["POST", "GET"]);
  });
}
