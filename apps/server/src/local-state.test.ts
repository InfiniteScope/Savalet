import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { createMockSavaletdClient, type Answer, type RequestContext } from "@savalet/contracts";
import { normalizeAppConfig } from "./config.ts";
import { createModelRegistryStore } from "./model-registry.ts";
import { createChatFeedbackStore, type ChatFeedbackItem } from "./feedback-store.ts";
import { createHarnessSettingsStore } from "./harness-settings.ts";
import { createSessionStore } from "./sessions.ts";
import { createWorkJournal } from "./work-journal.ts";
import { ExtensionStore } from "./extensions/store.ts";
import { Discovery } from "./discovery.ts";

const windows = process.platform === "win32";
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "savalet-local-state-"));
  const rename = fs.renameSync;
  const fault = { target: "", code: "EPERM", attempts: 0, once: false, change: (_from: string, _to: string) => {} };
  const mock = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (basename(to) === fault.target) {
      fault.attempts++;
      if (!fault.once || fault.attempts === 1) {
        fault.change(from, to);
        throw Object.assign(new Error("replacement failed"), { code: fault.code });
      }
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, fault };
}

test("a locked discovery store does not publish an unsaved change", t => {
  const { root, fault } = fixture(t);
  const file = join(root, "discovery.json");
  const open = () => new Discovery({
    enabled: false, timeout_ms: 4000, max_response_bytes: 524288, block_private_networks: true,
  }, file);
  const discovery = open();
  discovery.update({ action: "translation_mode", mode: "llm" });
  fault.target = basename(file);
  const change = () => discovery.update({ action: "translation_mode", mode: "local" });
  assert.throws(change, { code: "EPERM" });
  assert.equal(discovery.translationMode, "llm");
  assert.equal(open().translationMode, "llm");
  fault.attempts = 0;
  fault.once = true;
  if (!windows) fault.target = "";
  assert.ok(change());
  assert.equal(open().translationMode, "local");
});

test("plugin grants are revoked only once the new state survives a file lock", async t => {
  const { root, fault } = fixture(t);
  const store = new ExtensionStore(root);
  const { preview } = await store.manage({
    action: "preview_vendor", folder: "quick", files: { "prompts/notes.md": "Write a note." },
  });
  const id = preview!.id;
  await store.manage({ action: "grant", id, confirm: true });
  const item = store.current()[0]!;
  const signal = store.signalFor(item);
  const disable = () => store.manage({ action: "toggle", id, enabled: false });
  fault.target = "extensions.json";
  await assert.rejects(disable(), { code: "EPERM" });
  assert.equal(fault.attempts, windows ? 3 : 1);
  assert.equal(signal.aborted, false);
  assert.equal(store.active(item), true);
  assert.deepEqual(new ExtensionStore(root).current(), [item]);
  assert.deepEqual(readdirSync(root), [fault.target]);
  fault.target = windows ? fault.target : "";
  fault.attempts = 0;
  fault.once = true;
  await disable();
  if (windows) assert.equal(fault.attempts, 2);
  assert.equal(signal.aborted, true);
  assert.deepEqual(new ExtensionStore(root).current(), []);
});

test("model settings retry a brief Windows lock and keep the previous selection if replacement fails", async t => {
  const { root, fault } = fixture(t);
  const file_path = join(root, "models.json");
  const open = () => createModelRegistryStore({
    file_path, config: normalizeAppConfig({ embedding: { provider: "remote_openai_compat" } }, {}), env: {},
    fetch_impl: async () => Response.json({ data: [{ embedding: [1, 0] }] }),
  });
  const store = open();
  const model = { protocol: "openai" as const, base_url: "https://models.example/v1",
    api_key: "fixture", model_id: "alpha", dimensions: 2 };
  await store.saveEmbedding(model);
  fault.target = basename(file_path);
  if (windows) {
    fault.once = true;
    await store.saveEmbedding({ ...model, model_id: "bravo" });
    assert.equal(fault.attempts, 2);
    assert.equal(open().getActiveEmbeddingTarget().model_id, "bravo");
  }
  fault.once = false;
  fault.attempts = 0;
  const before = readFileSync(file_path, "utf8");
  await assert.rejects(store.saveEmbedding({ protocol: "disabled" }), { code: "EPERM" });
  assert.equal(fault.attempts, windows ? 3 : 1);
  assert.equal(store.getActiveEmbeddingTarget().model_id, windows ? "bravo" : "alpha");
  assert.equal(readFileSync(file_path, "utf8"), before);
  assert.deepEqual(readdirSync(root), [fault.target]);
});

const feedback = {
  session_id: "session", message_id: "answer", reason: "missed_retrieval", note: "核对引用",
  query: "Where is the guide?", evidence_ids: ["ev_1"], routed_to: "recall_miss",
} satisfies Omit<ChatFeedbackItem, "feedback_id" | "created_at">;

test("a brief Windows lock on a feedback replacement publishes the new item exactly once", { skip: !windows }, t => {
  const { root, fault } = fixture(t);
  const storage_path = join(root, "feedback.json");
  const open = () => createChatFeedbackStore({ data_dir: root, storage_path });
  const store = open();
  const first = store.add({ ...feedback, evidence_ids: [] });
  fault.target = basename(storage_path);
  fault.once = true;
  const second = store.add(feedback);
  assert.equal(fault.attempts, 2);
  assert.deepEqual(store.list(), [second, first]);
  assert.deepEqual(open().list(), store.list());
  assert.equal(readFileSync(storage_path, "utf8"), JSON.stringify([second, first], null, 2) + "\n");
  assert.deepEqual(readdirSync(root), [fault.target]);
});

test("failed feedback additions and removals retain the previous memory and disk state", t => {
  const { root, fault } = fixture(t);
  const storage_path = join(root, "feedback.json");
  const open = () => createChatFeedbackStore({ data_dir: root, storage_path });
  const store = open();
  const first = store.add({ ...feedback, evidence_ids: [] });
  const before = readFileSync(storage_path, "utf8");
  fault.target = basename(storage_path);
  for (const save of [() => store.add(feedback), () => store.remove(first.feedback_id)]) {
    fault.attempts = 0;
    assert.throws(save, { code: "EPERM" });
    assert.equal(fault.attempts, windows ? 3 : 1);
    assert.deepEqual(store.list(), [first]);
    assert.deepEqual(open().list(), [first]);
    assert.equal(readFileSync(storage_path, "utf8"), before);
    assert.deepEqual(readdirSync(root), [fault.target]);
  }
  fault.target = "";
  assert.equal(store.remove(first.feedback_id), true);
  assert.deepEqual(open().list(), []);
});

test("a harness reset publishes only after replacement and leaves unrelated temporary files intact", t => {
  const { root, fault } = fixture(t);
  const file_path = join(root, "fresh.json");
  const open = () => createHarnessSettingsStore({ file_path });
  const store = open();
  const before = store.update({ orchestration: { max_agent_steps: 6 }, onboarding: { getting_started_seen: true } });
  writeFileSync(file_path + ".tmp", "unrelated");
  fault.target = basename(file_path);
  for (const code of ["ENOSPC", "EPERM"]) {
    fault.code = code;
    fault.attempts = 0;
    assert.throws(() => store.reset("orchestration"), { code });
    assert.equal(fault.attempts, windows && code === "EPERM" ? 3 : 1);
    assert.deepEqual(store.getSnapshot(), before);
    assert.deepEqual(open().getSnapshot(), before);
  }
  fault.attempts = 0;
  fault.once = true;
  if (!windows) fault.target = "";
  const reset = store.reset("orchestration");
  assert.equal(reset.orchestration.max_agent_steps, 0);
  assert.ok(reset.onboarding.getting_started_seen);
  assert.deepEqual(open().getSnapshot(), reset);
  assert.equal(readFileSync(file_path + ".tmp", "utf8"), "unrelated");
  assert.ok(!readdirSync(root).some(name => name.endsWith(".part")));
});

test("a Windows replacement stops if another writer changed the destination or staging file", { skip: !windows }, t => {
  const { root, fault } = fixture(t);
  const file_path = join(root, "settings.json");
  const store = createHarnessSettingsStore({ file_path });
  const original = store.update({ safety: { allow_web_search: false } });
  const raw = readFileSync(file_path, "utf8");
  fault.target = basename(file_path);
  fault.once = true;
  for (const changeTarget of [false, true]) {
    fault.attempts = 0;
    fault.change = (from, to) => writeFileSync(changeTarget ? to : from, "changed by another writer");
    assert.throws(() => store.reset(), /state changed/);
    assert.equal(fault.attempts, 1);
    assert.deepEqual(store.getSnapshot(), original);
    assert.equal(readFileSync(file_path, "utf8"), changeTarget ? "changed by another writer" : raw);
  }
});

test("failed session saves retain the last settings, conversation and summary until a successful retry", t => {
  const { root, fault } = fixture(t);
  const open = () => createSessionStore({ sessions_dir: root, compaction: normalizeAppConfig({}).context_compaction });
  const store = open();
  const settings = store.updateSettings({ auto_compact_tokens: 48000 });
  const first = store.createSession({ session_id: "demo", title: "Initial" }).session;
  fault.target = "settings.json";
  assert.throws(() => store.updateSettings({ auto_compact_tokens: 32000 }), { code: "EPERM" });
  assert.deepEqual(store.getSettings(), settings);
  assert.deepEqual(open().getSettings(), settings);
  fault.target = "demo.json";
  assert.throws(() => store.updateSession("demo", { title: "Failed" }), { code: "EPERM" });
  assert.equal(first.title, "Initial");
  assert.equal(store.getSession("demo")?.session.title, "Initial");
  assert.equal(store.listSessions()[0]?.title, "Initial");
  assert.equal(open().getSession("demo")?.session.title, "Initial");
  fault.attempts = 0;
  fault.once = true;
  if (!windows) fault.target = "";
  store.updateSession("demo", { title: "Saved" });
  assert.equal(open().getSession("demo")?.session.title, "Saved");
});

test("unsaved exchanges, approval receipts and compactions stay out of previously returned snapshots", async t => {
  const { root, fault } = fixture(t);
  const store = createSessionStore({ sessions_dir: root, compaction: normalizeAppConfig({}).context_compaction });
  const answer: Answer = {
    route: "AGENT_LOOP", text: "pending", content_version: "test", evidence_ids: [], warnings: ["APPROVAL_REQUIRED"],
    usage: { model_calls: 0, model_tier: "fast", input_tokens: 0, output_tokens: 0, latency_ms: 0, cached_tokens: 0 },
    trace: [{ tool_name: "local_notes.write", call_id: "call", label: "Write", summary: "Review", status: "pending_approval" }],
  };
  const exchange = { user_message: "request", user_created_at: new Date().toISOString(), answer };
  store.recordExchange("test", exchange);
  const { session, assistant_message_id } = store.recordExchange("test", exchange);
  const snapshot = structuredClone(session);
  fault.target = "test.json";
  fault.code = "ENOSPC";
  assert.throws(() => store.recordExchange("test", exchange), { code: "ENOSPC" });
  assert.deepEqual(session, snapshot);
  const pending = store.getSession("test")!.session;
  assert.throws(() => store.settleApproval("test", assistant_message_id, "call", "local_notes.write",
    "cancelled", "Cancelled", "Declined"), { code: "ENOSPC" });
  assert.equal(pending.messages.at(-1)?.trace?.[0]?.status, "pending_approval");
  const history = store.getSession("test")!.session;
  await assert.rejects(store.compactSession("test", { mode: "manual" }), { code: "ENOSPC" });
  assert.equal(history.checkpoints.length, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "test.json"), "utf8")), JSON.parse(JSON.stringify(snapshot)));
});

test("failed Work state replacements cannot publish a fallback conflict over the saved checkpoint", async t => {
  const { root, fault } = fixture(t);
  const ctx: RequestContext = {
    request_id: "test", session_id: "owner:test", message: "Review", received_at: new Date().toISOString(),
    viewer: { role: "owner", user_id: "owner", visible_scopes: [] },
  };
  const request = { partition: null, attachments: [], engineering: false, required: false, addTests: false };
  const open = () => createWorkJournal({
    data: root, ipc: createMockSavaletdClient(), enabled: () => true, workspace: () => undefined, audit() {},
  });
  const journal = open();
  const task = await journal.begin(ctx, request, false);
  const before = open().list(ctx)[0]!;
  fault.target = "state";
  await assert.rejects(journal.finish(task, ctx, false, "ABORTED"), { code: "EPERM" });
  assert.equal(fault.attempts, windows ? 3 : 1);
  assert.equal(journal.busy(ctx), false);
  assert.deepEqual(open().list(ctx)[0], before);
  fault.attempts = 0;
  fault.once = true;
  if (!windows) fault.target = "";
  const resumed = await journal.begin(ctx, request, false, before.id, before.resume_revision);
  await journal.finish(resumed, ctx, false, "ABORTED");
  assert.equal(open().list(ctx)[0]?.reason, "ABORTED");
});
