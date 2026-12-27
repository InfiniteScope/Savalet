import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { withMcp } from "./mcp.ts";

async function legacyServer(t: TestContext) {
  const trace: string[] = [];
  const state = { status: 404, type: "", body: "", failCall: false };
  const peer = createServer(async (req, res) => {
    if (req.method === "DELETE") {
      trace.push("end");
      return res.writeHead(204).end();
    }
    let payload = "";
    for await (const chunk of req) payload += chunk;
    const { id, method } = JSON.parse(payload);
    trace.push(method);
    const reply = (result: object) => res.writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (method === "server/discover") {
      if (state.type) res.setHeader("Content-Type", state.type);
      return res.writeHead(state.status).end(state.body);
    }
    if (method === "initialize") {
      assert.equal(req.headers["mcp-session-id"], undefined);
      res.setHeader("Mcp-Session-Id", "legacy");
      return reply({ protocolVersion: "2025-11-25", serverInfo: { name: "fixture", version: "1" },
        capabilities: { tools: {} } });
    }
    assert.equal(req.headers["mcp-session-id"], "legacy");
    if (method === "notifications/initialized") return res.writeHead(202).end();
    if (method === "tools/list") return reply({ tools: [{
      name: "list_notes", annotations: { readOnlyHint: true }, inputSchema: { type: "object" },
    }] });
    if (method === "tools/call" && !state.failCall) return reply({ content: [{ type: "text", text: "ready" }] });
    return res.writeHead(state.status).end();
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  t.after(() => { peer.closeAllConnections(); peer.close(); });
  const address = peer.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + "/mcp";
  const read = () => withMcp(url, new AbortController().signal, async client => {
    const entries = await client.list();
    assert.equal(entries.length, 1);
    return client.call(entries[0]!);
  });
  return { trace, state, read };
}

test("legacy discovery negotiates once on 400 or 404 regardless of the error representation", async t => {
  const { state, trace, read } = await legacyServer(t);
  for (const status of [400, 404]) {
    for (const [type, body] of [["", ""], ["text/plain", "unsupported"], ["application/json", ""],
      ["application/json", "{}"]] as const) {
      Object.assign(state, { status, type, body });
      assert.equal(await read(), "ready");
      assert.deepEqual(trace.splice(0), [
        "server/discover", "initialize", "notifications/initialized", "tools/list", "tools/call", "end",
      ]);
    }
  }
});

test("other discovery failures do not negotiate, and a failed tool call never causes a retry", async t => {
  const { state, trace, read } = await legacyServer(t);
  for (const status of [200, 301, 401, 403, 429, 500, 503]) {
    state.status = status;
    await assert.rejects(read(), /MCP_UNAVAILABLE/);
    assert.deepEqual(trace.splice(0), ["server/discover"]);
  }
  state.failCall = true;
  for (const status of [400, 404]) {
    state.status = status;
    await assert.rejects(read(), /MCP_UNAVAILABLE/);
    assert.deepEqual(trace.splice(0), [
      "server/discover", "initialize", "notifications/initialized", "tools/list", "tools/call", "end",
    ]);
  }
});
