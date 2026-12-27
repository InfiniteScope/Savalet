import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkMcp } from "./mcp-doctor.ts";

test("doctor diagnoses only confirmed empty access grants and does not expose their names", async t => {
  const root = mkdtempSync(join(tmpdir(), "MCP access-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    SAVALET_HOME: root, SAVALET_CONFIG: join(root, "fixture.yaml"), SystemRoot: process.env.SystemRoot,
    TMP: tmpdir(), TEMP: tmpdir(), TMPDIR: tmpdir(),
  };
  for (const [scopes, override] of [
    [["ws:removed"], {}],
    [["blog-public"], { SAVALET_MCP_ALLOWED_SCOPES: "ws:removed" }],
    [["global"], { SAVALET_MCP_USER_ID: "guest" }],
  ] as const) {
    writeFileSync(env.SAVALET_CONFIG, "mcp:\n  allowed_scopes: " + JSON.stringify(scopes) + "\n");
    const result = await checkMcp({ ...env, ...override });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "initialize");
    assert.equal(result.code, "SCOPE_FORBIDDEN");
    assert.doesNotMatch(JSON.stringify(result), /removed|global|guest|blog-public|fixture/);
  }
  // An unreadable configuration remains a launch problem, even if it
  // contains an error code in its text.
  writeFileSync(env.SAVALET_CONFIG, "mcp:\n  allowed_scopes: SCOPE_FORBIDDEN\n");
  const malformed = await checkMcp(env);
  assert.equal(malformed.ok, false);
  assert.equal(malformed.code, "EARLY_EXIT");
});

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
  const check = (scopes: string) => checkMcp({ ...env, SAVALET_MCP_ALLOWED_SCOPES: scopes });
  assert.equal((await check("global, global")).warning, undefined);
  const partial = await check("global,ws:retired");
  assert.equal(partial.ok, true);
  assert.equal(partial.warning, "SCOPE_REDUCED");
  assert.doesNotMatch(JSON.stringify(partial), /global|retired/);
  const config = join(root, "grant.yaml");
  writeFileSync(config, 'mcp:\n  allowed_scopes: ["blog-public", "ws:retired"]\n');
  const narrowed = await checkMcp({ ...env, SAVALET_CONFIG: config });
  assert.equal(narrowed.warning, "SCOPE_REDUCED");
  assert.equal(narrowed.stage, "ready");
  assert.ok(!JSON.stringify(queries).includes("retired"));
});
