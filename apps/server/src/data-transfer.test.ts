import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAnnotationStore, exportAnnotationRows } from "@savalet/annotations";
import { activateTransfer, rememberDataLocation, transferRequest } from "./data-transfer.ts";
import { capture, digest, validate, type Section } from "./transfer-snapshot.ts";
import type { WorkspaceConfig } from "./config.ts";

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "savalet-transfer-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dataDir = join(cwd, "current");
  const old = join(cwd, "archive", ".savalet", "data");
  const ctx = { cwd, dataDir, workspaces: [] as WorkspaceConfig[], locationsDir: join(cwd, "preferences") };
  for (const dir of [old, dataDir]) mkdirSync(join(dir, "sessions"), { recursive: true });
  const run = (action: string, params: Record<string, unknown> = {}) => transferRequest(ctx, { action, ...params });
  const stage = (path: string, sections: Section[]) => {
    const preview = run("preview", { path, sections });
    assert.ok("token" in preview);
    run("schedule", { path, sections, token: preview.token });
    return preview;
  };
  const activate = () => activateTransfer(ctx, roots => { ctx.workspaces = roots; });
  return { ctx, run, stage, activate, old, dataDir, cwd };
}
const chat = (dir: string, id: string, title: string) => writeFileSync(join(dir, "sessions", id + ".json"),
  JSON.stringify({ schema_version: "savalet.session.v1", session_id: id, title, messages: [{ content: title }] }));
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("finds remembered and sibling legacy data, stages only selected items and preserves matching sessions", t => {
  const { ctx, run, stage, activate, old, dataDir, cwd } = fixture(t);
  chat(old, "a", "first");
  chat(old, "b", "source");
  chat(dataDir, "b", "current");
  writeFileSync(join(old, "models.json"), '{"version":1,"providers":[{"key":"private-key"}],"llm_models":[]}');
  const legacy = join(old, "..", "backup-20261219-155905");
  mkdirSync(legacy);
  writeFileSync(join(legacy, "user-profile.json"), '{"entries":[]}');
  rememberDataLocation(old, ctx.locationsDir);
  rememberDataLocation(dataDir, ctx.locationsDir);
  const list = run("list");
  assert.ok("locations" in list);
  assert.deepEqual(list.locations.map(l => l.path), [old, legacy]);
  assert.doesNotMatch(JSON.stringify(list), /private-key/);
  assert.equal((run("inspect", { path: join(cwd, "archive") }) as { path: string }).path, old);
  assert.throws(() => run("inspect", { path: dataDir }), /当前数据/);
  assert.throws(() => run("preview", { path: old, sections: [] }));
  const preview = stage(old, ["sessions"]);
  assert.equal(preview.duplicates, 1);
  assert.equal(preview.counts.messages, 2);
  assert.doesNotMatch(readFileSync(join(dataDir, "transfers", "pending.json"), "utf8"), /private-key/);
  assert.equal(existsSync(join(dataDir, "sessions", "a.json")), false);
  activate();
  assert.equal(json(join(dataDir, "sessions", "a.json")).title, "first");
  assert.equal(json(join(dataDir, "sessions", "b.json")).title, "current");
  assert.equal(json(join(old, "sessions", "b.json")).title, "source");
  assert.equal(existsSync(join(dataDir, "models.json")), false);
});

test("restore replaces only selected sections, backs up the old state and supports undo", t => {
  const { run, stage, activate, dataDir } = fixture(t);
  chat(dataDir, "a", "original");
  const profile = join(dataDir, "user-profile.json");
  writeFileSync(profile, '{"entries":[]}');
  const backup = run("backup", { sections: ["sessions", "profile"] });
  assert.ok("path" in backup);
  chat(dataDir, "a", "edited");
  chat(dataDir, "new", "new");
  writeFileSync(profile, '{"entries":[{}]}');
  stage(join(backup.path, "savalet-backup.json"), ["sessions"]);
  activate();
  assert.equal(json(join(dataDir, "sessions", "a.json")).title, "original");
  assert.equal(existsSync(join(dataDir, "sessions", "new.json")), false);
  assert.equal(json(profile).entries.length, 1);
  const report = json(join(dataDir, "transfers", "result.json"));
  assert.ok(report.ok);
  stage(report.safety, ["sessions"]);
  activate();
  assert.equal(json(join(dataDir, "sessions", "a.json")).title, "edited");
  assert.equal(json(join(dataDir, "sessions", "new.json")).title, "new");
  const path = join(backup.path, "savalet-backup.json");
  writeFileSync(path, readFileSync(path, "utf8").replace("original", "changed"));
  assert.throws(() => run("inspect", { path }), /校验/);
});

test("stale preview, cancellation, damaged pending data, links and arbitrary files are refused", t => {
  const { run, stage, activate, old, dataDir, cwd } = fixture(t);
  chat(old, "one", "before");
  const params = { path: old, sections: ["sessions"] };
  const first = run("preview", params);
  assert.ok("token" in first);
  chat(old, "one", "after");
  assert.throws(() => run("schedule", { ...params, token: first.token }), /重新预览/);
  stage(old, ["sessions"]);
  run("cancel");
  activate();
  const dir = join(dataDir, "transfers");
  assert.equal(existsSync(join(dir, "pending.json")), false);
  stage(old, ["sessions"]);
  writeFileSync(join(dir, "pending.json"), "broken");
  activate();
  assert.equal(json(join(dir, "result.json")).ok, false);
  assert.equal(existsSync(join(dataDir, "sessions", "one.json")), false);
  symlinkSync(old, join(cwd, "linked"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => run("inspect", { path: join(cwd, "linked") }), /链接/);
  linkSync(join(old, "sessions", "one.json"), join(cwd, "linked-file"));
  assert.throws(() => run("preview", params), /链接/);
  assert.throws(() => validate({ workspaces: [], sections: ["sessions"], files: { "../other.json": "{}" } }));
});

test("workspace import fails closed, retries with read-only roots and preserves safety settings", t => {
  const { ctx, old, dataDir, cwd, stage, activate } = fixture(t);
  const folder = join(cwd, "Library");
  mkdirSync(folder);
  const source = join(old, "knowledge-org.json");
  const part = (name: string, path: string, scope: string) => ({
    id: name, name, scope, roots: [{ workspace_id: name, path, allow_owner_write: true }],
  });
  writeFileSync(source, JSON.stringify({ groups: [], partitions: [
    part("w", folder, "ws:w"), part("missing", join(cwd, "not-here"), "ws:missing"),
    part("public", cwd, "blog-public"),
  ] }));
  const settings = join(dataDir, "harness-settings.json");
  writeFileSync(settings, '{"safety":{"allow_web_search":false},"v":1}');
  writeFileSync(join(old, "harness-settings.json"), '{"safety":{"allow_web_search":true},"v":2}');
  const first = stage(old, ["knowledge", "settings"]);
  assert.deepEqual(first.directories.map(d => d.state), ["readonly", "skip", "skip"]);
  activateTransfer(ctx, () => { throw new Error("config is not writable"); });
  assert.equal(json(settings).v, 1);
  assert.equal(existsSync(join(dataDir, "knowledge-org.json")), false);
  assert.equal(json(join(dataDir, "transfers", "result.json")).ok, false);
  stage(old, ["knowledge", "settings"]);
  activate();
  assert.equal(ctx.workspaces.length, 1);
  assert.equal(ctx.workspaces[0]?.allow_owner_write, false);
  assert.equal(ctx.workspaces[0]?.embed_enabled, false);
  assert.equal(json(settings).safety.allow_web_search, false);
  assert.equal(json(settings).v, 2);
  assert.equal(json(join(dataDir, "knowledge-org.json")).partitions.length, 1);
});

test("application settings never export parser secrets or switch the target parser", t => {
  const { old, dataDir, run, stage, activate } = fixture(t);
  const filename = "rag-settings.json";
  const write = (dir: string, key: string, top_k: number) => writeFileSync(join(dir, filename), JSON.stringify({
    version: 1, retrieval: { top_k }, document_parser: { mineru_api_key: key, mineru_api_host: key + ".example" },
  }));
  write(old, "source-key", 8);
  write(dataDir, "existing-key", 3);
  stage(old, ["settings"]);
  assert.doesNotMatch(readFileSync(join(dataDir, "transfers", "pending.json"), "utf8"), /source-key/);
  activate();
  const settings = json(join(dataDir, filename));
  assert.equal(settings.retrieval.top_k, 8);
  assert.equal(settings.document_parser.mineru_api_key, "existing-key");
  const backup = run("backup", { sections: ["settings"] });
  assert.ok("path" in backup);
  assert.doesNotMatch(readFileSync(join(backup.path, "savalet-backup.json"), "utf8"), /existing-key/);
});

test("journal recovery uses the prior backup after an interrupted restore", t => {
  const { run, activate, dataDir } = fixture(t);
  chat(dataDir, "a", "before");
  const backup = run("backup", { sections: ["sessions"] });
  assert.ok("path" in backup);
  const safety = "safety-abcd";
  const base = join(dataDir, "transfers");
  mkdirSync(join(base, safety));
  const name = "savalet-backup.json";
  const content = json(join(backup.path, name)).data;
  content.reason = "safety";
  writeFileSync(join(base, safety, name), JSON.stringify({ data: content, sha256: digest(content) }));
  const data = { safety, changedConfig: false };
  writeFileSync(join(base, "journal.json"), JSON.stringify({ data, sha256: digest(data) }));
  chat(dataDir, "a", "interrupted");
  activate();
  assert.equal(json(join(dataDir, "sessions", "a.json")).title, "before");
  assert.equal(existsSync(join(base, "journal.json")), false);
});

test("logical annotation export includes committed WAL records and leaves unrelated data alone", t => {
  const { old, dataDir, stage, activate } = fixture(t);
  const db = join(old, "annotations.sqlite");
  const store = createAnnotationStore({ db_path: db });
  try {
    store.propose({ doc_id: "paper", scope: "ws:papers", workspace_id: "ws_papers", rel_path: "a.pdf",
      source_content_hash: "blake3:test", kind: "pitfall", body: "annotation", title: "note" });
    const expected = exportAnnotationRows(db);
    assert.equal(stage(old, ["annotations"]).counts.annotations, 1);
    activate();
    assert.equal(exportAnnotationRows(join(dataDir, "annotations.sqlite")), expected);
    assert.equal(exportAnnotationRows(db), expected);
    assert.deepEqual(capture(dataDir, ["sessions"]).files, {});
    const cold = join(dataDir, "annotations.sqlite");
    assert.equal(existsSync(cold + "-wal"), false);
    assert.equal(exportAnnotationRows(cold), expected);
    assert.equal(existsSync(cold + "-shm"), false);
    assert.equal(existsSync(cold + "-wal"), false);
  } finally { store.close(); }
});
