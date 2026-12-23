/**
 * Real launcher + Rust IPC + two synthetic documents. No user configuration, API key or internet access.
 * cargo build --release --offline -p savaletd
 * node scripts/run-check.mjs node eval/runners/run-embedding-switch.ts
 */
import assert from "node:assert/strict";
import { evaluationBinary } from "./evaluation-index.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createHttpSavaletdClient, createSqliteReadonlySavaletdClient, type SavaletdClient } from "@savalet/contracts";

const root = resolve(import.meta.dirname, "../..");
const exe = process.platform === "win32" ? "savaletd.exe" : "savaletd";
const testRoot = join(root, "artifacts", "tests");
mkdirSync(testRoot, { recursive: true });
const home = mkdtempSync(join(testRoot, "savalet-embedding-switch-"));
const config = join(home, "config/savalet.local.yaml");
const scope = { workspace_id: "demo", visible_scopes: ["ws:demo"] };
const auth = randomUUID();
const token = randomUUID();
const base = "/api/admin/models/embedding";
const trace: { model: string; dimensions: number; batch: number }[] = [];
const started = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
let pause = false;
const upstream = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const { input, model, dimensions } = JSON.parse(raw);
  const rows: string[] = Array.isArray(input) ? input : [input];
  trace.push({ model, dimensions, batch: rows.length });
  if (pause && rows.some(row => row.includes("ORCHARD"))) {
    started.resolve();
    await release.promise;
  }
  const data = rows.map((row, index) => {
    // alpha and bravo intentionally give APPLE opposite coordinates at the same width.
    const embedding = new Array<number>(model === "charlie" ? 3 : 2).fill(0);
    embedding[Number((model === "alpha") === row.includes("APPLE"))] = 1;
    return { index, embedding };
  });
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ model, data }));
});

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

let origin: string;
let ipc!: SavaletdClient; // assigned only after the launcher reports the actual listener
let child: ChildProcess | undefined;
async function start() {
  let log = "";
  child = spawn(process.execPath, [join(home, "boot.mjs")], {
    cwd: home, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: home, TMP: home, TMPDIR: home,
      SAVALET_CONFIG: config, SAVALET_OWNER_TOKEN: auth, SAVALET_IPC_TOKEN: token,
      SAVALET_DAEMON_PROFILE: "release",
    },
  });
  child.stderr!.on("data", b => { log += b; });
  child.stdout!.on("data", b => { log += b; });
  for (let i = 0; i < 250 && child.exitCode === null && child.signalCode === null; i++) {
    const endpoint = /http:\/\/127\.0\.0\.1:\d+\/ipc\/v1/.exec(log);
    if (endpoint && log.includes("[3/3]")) {
      ipc = createHttpSavaletdClient(endpoint[0], { auth_token: token });
      const { total } = await ipc.listCatalog({ ...scope, filters: { index_state: "indexed" }, limit: 2, offset: 0 });
      if (total === 2) return;
    }
    await delay(40);
  }
  throw new Error(`Fixture startup failed (exit=${child.exitCode ?? child.signalCode ?? "timeout"})\n` + log.slice(-800));
}

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  if (child.connected) {
    child.send("stop", (error) => {
      if (error && (!("code" in error) || error.code !== "ERR_IPC_CHANNEL_CLOSED")) console.error(error.message);
    });
  }
  const [code] = await exit;
  assert.equal(code, 0, "Fixture exited before clean shutdown");
}

async function call(method: string, path = "", payload?: object) {
  const res = await fetch(origin + (path.startsWith("/api/") ? path : base + path), {
    method, headers: { authorization: "Bearer " + auth, "content-type": "application/json", origin },
    signal: AbortSignal.timeout(10_000),
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  const data = await res.json();
  assert.equal(res.status, 200, data.detail ?? data.error);
  return data;
}

async function save(model: string, dimensions: number, applied = true) {
  const protocol = ["local_hash", "disabled"].includes(model) ? model : "openai";
  const body = { protocol, model_id: model, base_url: endpoint, dimensions };
  const probe = await call("POST", "/test", body);
  assert.equal(probe.ok, true, probe.error_message);
  const saved = await call("PUT", "", { ...body, test_token: probe.test_token });
  assert.equal(saved.embedding.dimensions, dimensions);
  assert.equal(saved.applied, applied);
  assert.equal(saved.changed, probe.changes_index);
}

async function check(label: string, expected: "lexical" | "vector", counts: number[], applied = true) {
  const before = trace.length;
  const status = await call("GET", "/status");
  assert.equal(status.applied, applied);
  const w = status.workspaces[0];
  assert.deepEqual(w ? [w.compatible, w.different, w.unmarked] : [], counts, label);
  assert.equal(trace.length, before);
  for (const mode of ["vector", "hybrid"] as const) {
    const result = await ipc.searchIndex({
      ...scope, query: "APPLE", top_k: 2, vector_min_score: 0, include_diagnostics: true, mode,
    });
    assert.equal(result.diagnostics?.effective_mode, expected === "lexical" ? expected : mode, label);
    assert.equal(result.diagnostics?.vector_available, expected === "vector");
    assert.deepEqual(result.hits.map(h => h.title), ["APPLE ORCHARD"], label);
  }
  const queries = trace.length - before;
  assert.equal(queries, expected === "vector" && status.mode === "bridge" ? 2 : 0);
  console.log(`${label}  ${expected}  compatible/different/unmarked=${counts.join("/") || "none"}  upstream=${queries}`);
}

const rebuild = () => ipc.scanWorkspace({ workspace_id: scope.workspace_id, mode: "full" });
const endpoint = "http://127.0.0.1:" + await listen(upstream) + "/v1";
try {
  const reservation = createServer();
  const port = await listen(reservation);
  origin = "http://127.0.0.1:" + port;
  await new Promise<void>(done => reservation.close(() => done()));
  for (const folder of ["config", "target/release", "notes", "data"]) mkdirSync(join(home, folder), { recursive: true });
  copyFileSync(join(root, "config/policy.default.yaml"), join(home, "config/policy.default.yaml"));
  copyFileSync(evaluationBinary(), join(home, "target/release", exe));
  const launcher = pathToFileURL(join(root, "scripts/start-local.mjs")).href;
  writeFileSync(join(home, "boot.mjs"),
    `process.once("message", () => process.emit("SIGTERM")); await import(${JSON.stringify(launcher)});`);
  writeFileSync(config, `deployment:
  mode: local
storage:
  data_dir: ./data
  sqlite_path: ./data/swap.sqlite
server:
  port: ${port}
ipc:
  endpoint: http://127.0.0.1:0
watcher:
  enabled: false
local_admin:
  enabled: true
embedding:
  provider: disabled
  bridge_endpoint: http://127.0.0.1:0/embeddings
document_parser:
  provider: disabled
workspaces:
  - id: demo
    name: demo
    path: ./notes
    visibility: "ws:demo"
    default_depth: deep-index
    allow_owner_write: false
`);
  for (const name of ["APPLE", "PEAR"]) writeFileSync(join(home, "notes", name + ".md"), name + " ORCHARD");
  await start();
  await check("disabled", "lexical", []);
  await save("alpha", 2, false);
  await check("no listener", "lexical", [], false);
  await stop();
  await start();
  await rebuild();
  await check("initial", "vector", [2, 0, 0]);
  const partition = (await call("GET", "/api/admin/knowledge-org")).partitions
    .find((p: { scope: string }) => p.scope === scope.visible_scopes[0]);
  const setOverride = async (value: boolean | null) => {
    const result = await call("PATCH", "/api/admin/partitions/" + partition.id, {
      rag_overrides: value === null ? null : {
        embed_enabled: value, chunk_size_chars: 200, chunk_overlap_chars: 0,
      },
    });
    assert.equal(result.index_synced, true);
  };
  const staleClient = createSqliteReadonlySavaletdClient({
    sqlite_path: join(home, "data/swap.sqlite"),
    embedding: { url: endpoint + "/embeddings", model: "alpha", dimensions: 2 },
  });
  const verifyNoQuery = async (client: SavaletdClient) => {
    const before = trace.length;
    const response = await client.searchIndex({ visible_scopes: scope.visible_scopes, query: "APPLE",
      mode: "vector", vector_min_score: 0, top_k: 2, include_diagnostics: true });
    assert.equal(response.diagnostics?.vector_available, false);
    assert.equal(response.diagnostics?.effective_mode, "lexical");
    assert.deepEqual(response.hits.map(hit => hit.title), ["APPLE ORCHARD"]);
    assert.equal(trace.length, before);
  };
  const oldYaml = readFileSync(config, "utf8");
  await setOverride(false);
  await check("lexical partition", "lexical", [2, 0, 0]);
  await verifyNoQuery(ipc);
  await verifyNoQuery(staleClient);
  await stop();
  await verifyNoQuery(staleClient);
  await start();
  await check("lexical restart", "lexical", [2, 0, 0]);
  await stop();
  // Older versions only persisted the policy in knowledge-org.json. Use an empty
  // database so the daemon has to scan before it can accept index.configure.
  const updatedYaml = readFileSync(config, "utf8");
  writeFileSync(config, oldYaml.replace("data/swap.sqlite", "data/upgrade.sqlite"));
  const pear = join(home, "notes/PEAR.md");
  const original = readFileSync(pear, "utf8");
  writeFileSync(pear, original + "\n\n" + "seedling seasonal pruning notes for the fruit tree\n\n".repeat(16));
  const requestsBeforeScan = trace.length;
  await start();
  assert.equal(trace.length, requestsBeforeScan, "upgraded lexical-only partition sent document text before IPC was ready");
  await check("legacy policy on first scan", "lexical", []);
  const split = await ipc.searchIndex({
    ...scope, mode: "lexical", query: "seedling", top_k: 10, max_chunks_per_doc: 0,
  });
  assert.ok(split.hits.length >= 3, "initial scan must respect the saved partition chunk size");
  await stop();
  writeFileSync(pear, original);
  writeFileSync(config, updatedYaml);
  await start();
  await setOverride(null);
  await check("partition restored", "vector", [2, 0, 0]);
  await save("bravo", 2);
  await check("same width", "lexical", [0, 2, 0]);
  await verifyNoQuery(staleClient);
  await save("alpha", 2);
  await check("reuse", "vector", [2, 0, 0]);

  // Hold model A's index response until after the switch. Its late vectors still belong to A.
  pause = true;
  const pending = rebuild();
  try {
    await Promise.race([started.promise, pending.then(() => { throw Error("Expected an in-flight batch"); }),
      delay(8_000, undefined, { ref: false }).then(() => { throw Error("Batch timeout"); })]);
    await save("bravo", 2);
  } finally {
    release.resolve();
    await pending;
  }
  await check("late batch", "lexical", [0, 2, 0]);
  await rebuild();
  await check("bravo", "vector", [2, 0, 0]);
  await save("charlie", 3);
  await check("new width", "lexical", [0, 2, 0]);
  await rebuild();
  await check("charlie", "vector", [2, 0, 0]);
  await stop();
  await start();
  await check("restart", "vector", [2, 0, 0]);
  assert.equal(trace.at(-1)?.dimensions, 3);
  await stop();

  // Emulate a pre-upgrade database in the disposable fixture only. Its vectors cannot be attributed safely.
  const db = new DatabaseSync(join(home, "data/swap.sqlite"));
  try {
    db.exec("DROP INDEX idx_vectors_space; ALTER TABLE chunk_vectors DROP COLUMN space_id");
  } finally {
    db.close();
  }
  await start();
  await check("legacy", "lexical", [0, 0, 2]);
  const count = trace.length;
  await save("local_hash", 64);
  await rebuild();
  await check("hash", "vector", [2, 0, 0]);
  await stop();
  await start();
  await check("hash restart", "vector", [2, 0, 0]);
  await save("disabled", 0);
  await check("disable again", "lexical", [0, 2, 0]);
  await stop();
  await start();
  await check("disabled restart", "lexical", [0, 2, 0]);
  assert.equal(trace.length, count);
} finally {
  release.resolve();
  try {
    await stop();
  } finally {
    upstream.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  }
}
