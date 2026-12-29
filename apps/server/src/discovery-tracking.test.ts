import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMockSavaletdClient, type DiscoveryEntry, type FileRecord } from "@savalet/contracts";
import { rankDiscovery } from "@savalet/contracts/discovery";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { createUserProfileService } from "@savalet/profile-user";
import { followUps, readTracking } from "./discovery-tracking.ts";
import { createSavaletServer, normalizeAppConfig } from "./index.ts";

function article(title: string, id = "2512.00001", published = "2025-06-05"): DiscoveryEntry {
  return { title, id, published, mark: "none", matches: [], summary: "", authors: [] };
}

test("feedback prefers distinctive terms in English and Chinese and can be reversed or disabled", () => {
  const candidates: DiscoveryEntry[] = [
    { ...article("陶瓷修复与材料", "saved"), mark: "saved" },
    { ...article("RAG with SQL", "hidden"), mark: "hidden" },
    article("陶瓷修复与光照", "low"),
    article("SQL and RAG retrieval", "top"),
    article("with and using", "mid"),
  ];
  const order = (feedback: boolean) => rankDiscovery(candidates, [], feedback).papers.filter(p => p.mark === "none");
  assert.deepEqual(order(true).map(p => [p.id, p.feedback]), [["low", "saved"], ["mid", undefined], ["top", "hidden"]]);
  assert.deepEqual(order(false).map(p => p.id), ["top", "mid", "low"]);
  candidates[0]!.mark = "hidden";
  candidates[1]!.mark = "saved";
  assert.equal(order(true)[0]?.id, "top");
  candidates[0]!.mark = "none";
  candidates[1]!.mark = "none";
  assert.ok(order(true).every(p => !p.feedback));
});

test("paired regression against 0.3.0 title votes on the same saved and hidden cases", t => {
  // Each row supplies one mark, an older article, a newer one and the intended
  // first result. No follow-ups or subscriptions affect this comparison.
  const rows = [
    ["saved", "陶瓷修复与材料", "陶瓷修复的光照条件", "书法临摹", "older"],
    ["hidden", "古城街拍", "兰花养护", "古城街拍构图", "older"],
    ["saved", "SQL planner", "Faster SQL joins", "Window functions", "older"],
    ["hidden", "RAG agents", "Build an index", "RAG quality", "older"],
    ["saved", "Compiler backends", "Compiler benchmarks", "Cloud billing", "older"],
    ["hidden", "Garden lighting", "Nature studies", "Garden soil", "older"],
    ["saved", "Wetland photography", "Sports cars", "Wetland migration", "newer"],
    ["hidden", "密码学入门", "密码学教材", "天文摄影", "newer"],
  ] as const;
  const legacyTerms = (title: string) => new Set(title.toLowerCase().match(/[a-z]{5,}/g) ?? []);
  let before = 0, after = 0;
  for (const [mark, seed, a, b, expected] of rows) {
    const words = legacyTerms(seed);
    const oldScore = (title: string) => (mark === "saved" ? 1 : -1) *
      Math.min(2, [...legacyTerms(title)].filter(term => words.has(term)).length);
    if ((oldScore(a) > oldScore(b) ? "older" : "newer") === expected) before++;
    const ranked = rankDiscovery([{ ...article(seed, "seed"), mark }, article(a, "older", "2025-06-01"),
      article(b, "newer", "2025-06-02")], [], true);
    if (ranked.papers.find(p => p.mark === "none")?.id === expected) after++;
  }
  t.diagnostic("Synthetic title pairs, first choice correct: " + before + " -> " + after + " / " + rows.length);
  assert.equal(before, 4);
  assert.equal(after, rows.length);
});

test("follow-ups require date order and multiple shared terms, skip copies and resolve saved notes by id", () => {
  const note = { title: "湿地遥感分类", date: "2025-05-12" };
  const seed = article("SQL planner regression", "2501.00123");
  const match = followUps([note, { title: seed.id, date: "2025-01-01" }], [seed], "2025-12-12");
  assert.equal(match(article("湿地遥感新进展"))?.title, note.title);
  assert.equal(match(article("SQL planner fixes"))?.title, seed.title);
  assert.equal(match(article("SQL prelude")), undefined);
  assert.equal(match(article("湿地生态")), undefined);
  assert.equal(match(article("湿地遥感分类")), undefined);
  for (const stamp of ["2025-05-12", "2024-12-01", "2025-12-13", "2025-02-30", "2025", ""]) {
    assert.equal(match(article("湿地遥感新进展", "x", stamp)), undefined);
  }
});

const file: FileRecord = {
  doc_id: "d", file_id: "f", workspace_id: "ws_notes", rel_path: "private/湿地遥感分类.md",
  visibility: "owner-private", index_state: "indexed", mime: "text/markdown", processing_depth: "deep-index",
  source_updated_at: "2025-03-01T00:00:00Z", indexed_at: null, error_message: null, size_bytes: 20, content_hash: "a",
};

test("tracking checks the target twice, rejects mixed and sensitive records and does not scan documents", async () => {
  let current = true;
  const client = createMockSavaletdClient({ files: [file] });
  client.listCatalog = async input => {
    assert.equal(input.limit, 200);
    assert.equal(input.workspace_id, "ws_notes");
    assert.deepEqual(input.visible_scopes, ["owner-private"]);
    return { files: [file, { ...file, visibility: "blog-public" }, { ...file, workspace_id: "ws_other" },
      { ...file, rel_path: ".env/notes.md" }, { ...file, index_state: "deleted" }], total: 999 };
  };
  const read = () => readTracking(client, "ws_notes", ["owner-private", "blog-public"], () => {}, () => current);
  const trail = await read();
  assert.deepEqual(trail.notes, [{ title: "湿地遥感分类", date: "2025-03-01" }]);
  assert.equal(trail.summary.truncated, true);
  client.listCatalog = async () => { current = false; return { files: [file], total: 1 }; };
  assert.equal((await read()).summary.status, "unavailable");
  current = true;
  client.listCatalog = async () => {
    await client.setWorkspaceActivity!({ workspace_id: "ws_notes", frozen: true });
    return { files: [file], total: 1 };
  };
  const changed = await read();
  assert.equal(changed.summary.status, "frozen");
  assert.deepEqual(changed.notes, []);
  client.workspaceActivity = async () => { throw Error("offline"); };
  assert.equal((await read()).summary.status, "unavailable");
});

test("interest outages cannot undo a committed preference or force a removed folder to be reselected", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "discovery-preferences-"));
  const file = join(cwd, "discovery.json");
  writeFileSync(file, JSON.stringify({ tracking_workspace: "ws_removed", sources: [], topics: [], daily: false,
    checked_at: null, issue: null, items: [], marks: {} }));
  const env = { SAVALET_OWNER_TOKEN: "test-discovery-preferences" };
  const ipc = createMockSavaletdClient();
  const reads = t.mock.method(ipc, "listCatalog");
  const profile = createUserProfileService({ storage_path: join(cwd, "fixture-profile.json") });
  const lookup = t.mock.method(profile, "listEntries", async () => { throw new Error("private failure"); });
  const app = await createSavaletServer({ cwd, ipc, env, services: { profile_user: profile },
    config: normalizeAppConfig({ deployment: { mode: "local" }, storage: { data_dir: cwd },
      web_tools: { enabled: false }, local_admin: { enabled: true }, workspaces: [] }, env) });
  t.after(async () => { await app.close(); rmSync(cwd, { recursive: true, force: true }); });
  const { port } = await app.listen(0, "127.0.0.1");
  const request = async (body?: object, expected = 200) => {
    const response = await fetch("http://127.0.0.1:" + port + "/api/admin/discovery", {
      headers: { authorization: "Bearer " + env.SAVALET_OWNER_TOKEN, "content-type": "application/json" },
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
    assert.equal(response.status, expected);
    return response.json();
  };
  const settings = { action: "settings", sources: [], topics: ["Garden"], daily: false, use_feedback: false };
  const persisted = await request(settings);
  assert.equal(persisted.interests_unavailable, true);
  assert.deepEqual(persisted.suggestions, []);
  assert.deepEqual(persisted.topics, ["Garden"]);
  assert.equal(persisted.use_feedback, false);
  assert.equal(persisted.tracking_workspace, "ws_removed");
  assert.equal(persisted.tracking.status, "unavailable");
  assert.doesNotMatch(JSON.stringify(persisted), /private failure/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).use_feedback, false);
  await request({ ...settings, tracking_workspace: "ws_removed" }, 403);
  assert.equal((await request()).interests_unavailable, true);
  const disabled = await request({ ...settings, show_suggestions: false });
  assert.equal(disabled.interests_unavailable, undefined);
  assert.equal(lookup.mock.callCount(), 2);
  lookup.mock.restore();
  const recovered = await request({ ...settings, show_suggestions: true, tracking_workspace: null });
  assert.equal(recovered.interests_unavailable, undefined);
  assert.equal(recovered.tracking_workspace, null);
  assert.equal(reads.mock.callCount(), 0);
});

test("local owner selects one indexed private folder, no read before opt-in, on summary, after freeze or after opt-out", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "knowledge-discovery-"));
  const store = join(cwd, "discovery.json");
  const base = { sources: ["arxiv"], topics: ["SQL"], daily: false, checked_at: null, issue: null };
  writeFileSync(store, JSON.stringify({ ...base, items: [{ ...article("湿地遥感专题"),
    follow_up: { title: "stale private title", date: "2025-02-10" } }], marks: {} }));
  const env = { SAVALET_OWNER_TOKEN: "test-discovery" };
  const ipc = createMockSavaletdClient({ files: [file] });
  const reads = t.mock.method(ipc, "listCatalog");
  const bodies = t.mock.method(ipc, "sliceDocument");
  const llm = new MockLlmGateway({ handler: () => ({ text: JSON.stringify({ title: "Synthetic", summary: "" }) }) });
  const app = await createSavaletServer({ cwd, env, ipc, llm,
    config: normalizeAppConfig({ deployment: { mode: "local" }, storage: { data_dir: cwd },
      web_tools: { enabled: false }, local_admin: { enabled: true }, workspaces: [
        { id: "ws_notes", name: "Notes", path: "./notes", visibility: "owner-private" },
        { id: "ws_blog", name: "Blog", path: "./blog", visibility: "blog-public" },
        { id: "ws_catalog", name: "Catalog", path: "./catalog", visibility: "ws:catalog", default_depth: "catalog-only" },
      ] }, env) });
  t.after(async () => { await app.close(); rmSync(cwd, { recursive: true, force: true }); });
  const { port } = await app.listen(0, "127.0.0.1");
  const request = async (body?: object, status = 200, query = "") => {
    const response = await fetch("http://127.0.0.1:" + port + "/api/admin/discovery" + query, {
      headers: { authorization: "Bearer " + env.SAVALET_OWNER_TOKEN, "content-type": "application/json" },
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
    assert.equal(response.status, status);
    return response.json();
  };
  const settings = { ...base, action: "settings", use_feedback: false };
  const initial = await request();
  assert.deepEqual(initial.tracking_options, [{ id: "ws_notes", name: "Notes" }]);
  assert.doesNotMatch(JSON.stringify(initial), /stale private title/);
  for (const id of ["ws_blog", "ws_catalog", "ws_missing"]) await request({ ...settings, tracking_workspace: id }, 403);
  await request({ ...settings, use_feedback: "no" }, 400);
  assert.equal(reads.mock.callCount(), 0);
  const tracked = await request({ ...settings, tracking_workspace: "ws_notes" });
  assert.equal(tracked.papers[0].follow_up.title, "湿地遥感分类");
  assert.equal(tracked.use_feedback, false);
  const url = "http://127.0.0.1:" + port + "/api/admin/discovery";
  for (const extra of [{ "x-forwarded-host": "other.test" }, { via: "proxy" }, { origin: "https://other.test" },
    { authorization: "Bearer invalid" }]) {
    const denied = await fetch(url, { headers: { authorization: "Bearer " + env.SAVALET_OWNER_TOKEN, ...extra } });
    assert.equal(denied.status, 403);
    assert.doesNotMatch(await denied.text(), /湿地遥感分类|ws_notes/);
  }
  assert.equal(llm.callCount, 0);
  await request({ action: "translate", id: "2512.00001" });
  assert.equal(llm.callCount, 1);
  assert.deepEqual(JSON.parse(llm.calls[0]!.envelope.dynamic_suffix[0]!), { title: "湿地遥感专题", summary: "" });
  assert.doesNotMatch(readFileSync(store, "utf8"), /湿地遥感分类|private\/|stale private title/);
  await request(undefined, 200, "?view=summary");
  assert.equal(reads.mock.callCount(), 1);
  await ipc.setWorkspaceActivity!({ workspace_id: "ws_notes", frozen: true });
  const frozen = await request();
  assert.equal(frozen.tracking.status, "frozen");
  assert.equal(frozen.other[0].follow_up, undefined);
  await ipc.setWorkspaceActivity!({ workspace_id: "ws_notes", frozen: false });
  const off = await request({ ...settings, tracking_workspace: null });
  assert.equal(off.tracking, undefined);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(bodies.mock.callCount(), 0);
});
