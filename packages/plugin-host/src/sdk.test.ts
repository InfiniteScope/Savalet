import assert from "node:assert/strict";
import test from "node:test";
import { createMockSavaletdClient } from "@savalet/contracts";
import { knowledgeReader, type RequestContext, type Evidence } from "@savalet/plugin-host/sdk";
import { testPlugin } from "@savalet/plugin-host/testing";
import { sourcesPlugin } from "../examples/sources.ts";

test("SDK example uses the host, request scope, audit, argument checks and teardown", async () => {
  const ctx: RequestContext = {
    request_id: "req_owner", session_id: "session", message: "我的书目", received_at: new Date().toISOString(),
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["owner-notes"] },
    location: { kind: "local", workspace_id: "ws_notes" },
  };
  const guest: RequestContext = { ...ctx, viewer: { role: "guest", user_id: "anon", visible_scopes: ["blog-public"] } };
  const item: Evidence = {
    title: "Authorized", evidence_id: "ev_1", doc_id: "doc_1", text: "First", visibility: "owner-notes",
    locator: { workspace_id: "ws_notes" }, source_type: "note", source_id: "file_1", content_version: "v1",
  };
  let count = 0;
  const plugin = sourcesPlugin();
  const { host, tools, audit } = await testPlugin(plugin, {
    ...createMockSavaletdClient(),
    async searchIndex(params) {
      count++;
      assert.equal(params.workspace_id, "ws_notes");
      assert.deepEqual(params.visible_scopes, ["owner-notes"]);
      return { hits: [item, { ...item, evidence_id: "ev_2" },
        { ...item, title: "Secret", visibility: "denied", evidence_id: "ev_hidden" },
        { ...item, title: "Other", locator: { workspace_id: "ws_other" } }] };
    },
  });
  const call = { call_id: "lookup", tool_name: "reading-list.sources", arguments: { query: "books" } };
  assert.deepEqual(plugin.manifest.provides.tools, [call.tool_name]);
  assert.equal((await tools.invoke(guest, call)).status, "denied");
  assert.equal((await tools.invoke(ctx, { ...call, arguments: { query: "books", workspace_id: "other" } })).status, "failed");
  assert.equal(count, 0);
  assert.deepEqual((await host.dispatchHook("context.assemble", guest, { route: "AGENT_LOOP" })).notes, []);
  assert.equal((await host.dispatchHook("context.assemble", ctx, { route: "AGENT_LOOP" })).notes.length, 1);
  const result = await tools.invoke(ctx, call);
  assert.equal(result.status, "success");
  assert.deepEqual(result.content.detail, { documents: [{ doc_id: "doc_1", title: "Authorized" }] });
  assert.deepEqual(result.evidence_ids, ["ev_1", "ev_2"]);
  assert.doesNotMatch(JSON.stringify(result), /Secret|Other/);
  assert.equal(audit.snapshot()[0]?.allowed, false);
  assert.equal(audit.snapshot().at(-1)?.allowed, true);
  await host.disable("reading-list");
  assert.equal((await tools.invoke(ctx, call)).status, "denied");
  assert.equal(count, 1);
});

test("SDK rejects unbounded requests and registered plugins cannot spoof the extension adapters", async () => {
  assert.throws(() => knowledgeReader({ description: "", topK: 999, summarize: () => ({}) }));
  for (const prefix of ["mcp", "skill"]) {
    const plugin = sourcesPlugin();
    plugin.manifest.provides.tools = [prefix + ".read"];
    await assert.rejects(testPlugin(plugin), /核心/);
  }
});
