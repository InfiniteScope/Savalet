import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkMcp } from "./mcp-doctor.ts";

test("doctor probes evidence search after a valid empty brief without changing the explicit binding", async t => {
  const root = mkdtempSync(join(tmpdir(), "MCP doctor-"));
  const queries: Array<{mode:string;query:string}> = [];
  let deny = true;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const { protocol_version, request_id, method, params } = JSON.parse(body);
    assert.equal(method, "index.search");
    assert.equal(req.headers.authorization, "Bearer synthetic");
    queries.push(params);
    if (deny && queries.length === 2) {
      res.writeHead(401);
      return res.end("private backend details");
    }
    res.end(JSON.stringify({ protocol_version, request_id, ok: true, result: { hits: [] } }));
  });
  t.after(() => {
    server.close();
    rmSync(root, { recursive:true, force:true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = { SAVALET_HOME: root, SAVALET_IPC_ENDPOINT: "http://127.0.0.1:" + address.port,
    SAVALET_IPC_TOKEN: "synthetic", TMP: tmpdir(), TEMP: tmpdir(), TMPDIR: tmpdir(), SystemRoot:process.env.SystemRoot };
  const denied = await checkMcp(env);
  assert.equal(denied.stage, "search");
  assert.equal(denied.code, "AUTH_REQUIRED");
  assert.doesNotMatch(JSON.stringify(denied), /synthetic|private|127\.0\.0\.1/);
  assert.equal(queries.length, 2);
  deny = false;
  const success = await checkMcp(env);
  assert.equal(success.ok, true);
  assert.equal(queries.length, 4);
  assert.equal(queries[0]?.query, queries[1]?.query);
  assert.notEqual(queries[0]?.query, queries[2]?.query);
  assert.ok(queries.every(q => q.mode === "lexical" && /^[0-9a-f]{32}$/.test(q.query)));
});
