import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { agentLearningApi } from "./client/lib/api.ts";

for (const success of [true, false]) {
  test(`reopening waits for a ${success ? "saved" : "rejected"} grant and a queued return to local analysis`, async t => {
    const save = Promise.withResolvers<Response>();
    const revoke = Promise.withResolvers<Response>();
    const action = { action: "set_mode", client: "codex", mode: "hybrid", model_id: "checked-model", since: 1000, review_version: 2 } as const;
    const reset = { action: "set_mode", client: "codex", mode: "local" } as const;
    const status = {
      available: true, running: false, recent_default: false,
      clients: [{ client: "codex", enabled: true, mode: "local" }],
    };
    const enabled = { ...status, clients: [{ client: "codex", enabled: true, mode: "hybrid" }] };
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(url, "/api/admin/agent-learning");
      assert.equal(init.credentials, "same-origin");
      requests.push(init.method ?? "GET");
      if (init.method === "POST") {
        assert.equal(init.keepalive, true);
        const first = requests.length === 1;
        assert.deepEqual(JSON.parse(String(init.body)), first ? action : reset);
        return first ? save.promise : revoke.promise;
      }
      return Response.json(status);
    });
    const saving = agentLearningApi(action);
    const optingOut = agentLearningApi(reset);
    const reopened = agentLearningApi();
    assert.deepEqual(requests, ["POST"]);
    save.resolve(success ? Response.json(enabled) : Response.json({ error: "SAVE_FAILED" }, { status: 500 }));
    if (success) assert.deepEqual(await saving, enabled);
    else await assert.rejects(saving);
    await setImmediate();
    assert.deepEqual(requests, ["POST", "POST"]);
    revoke.resolve(Response.json(status));
    assert.deepEqual(await optingOut, status);
    assert.deepEqual(await reopened, status);
    assert.deepEqual(requests, ["POST", "POST", "GET"]);
  });
}
