import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import fs, { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { historyLocation } from "./agent-history-locations.mjs";
import { historySources } from "@savalet/contracts/agent-clients";
import { historyLayout, historyLayouts, matchesHistoryPath } from "./agent-history-registry.mjs";
import { dirname, join, relative, sep } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { createMockSavaletdClient } from "@savalet/contracts";
import type { LlmGateway, PromptEnvelope } from "@savalet/llm-gateway";
import { createModelRegistryStore, createRagSettingsStore, createSavaletServer, normalizeAppConfig } from "./index.ts";
import { AuditTrail } from "@savalet/policy-core";
import { createUserProfileService } from "@savalet/profile-user";
import { createAgentLearning, localSuggestions } from "./agent-learning.ts";
import { profileQueue } from "./profile-scheduler.ts";

const path = "/api/admin/agent-learning";
const token = "local-test-learning-only";
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

async function fixture(t: TestContext, history_host?: (ids: readonly string[]) => void, llm?: LlmGateway,
  stores: Pick<Parameters<typeof createSavaletServer>[0], "model_registry" | "rag_settings"> = {}) {
  const home = mkdtempSync(join(tmpdir(), "savalet-learning-"));
  const data = join(home, "data");
  const env: Record<string, string> = { SAVALET_OWNER_TOKEN: token, SAVALET_HOME: home };
  const config = normalizeAppConfig({
    server: { host: "127.0.0.1", port: 0 }, ipc: { endpoint: "http://127.0.0.1:8788" },
    workspaces: [], storage: { data_dir: data, sqlite_path: join(home, "db.sqlite") },
    local_admin: { enabled: true, allow_loopback_without_token: false },
  }, env);
  const start = async () => {
    const server = await createSavaletServer({ cwd: home, config, env, ipc: createMockSavaletdClient(), config_path: null, agent_home_dir: home, history_host, llm, ...stores });
    await server.listen(0, "127.0.0.1");
    return server;
  };
  let server = await start();
  const restart = async () => { await server.close(); server = await start(); };
  t.after(async () => {
    await server.close();
    rmSync(home, { recursive: true, force: true });
  });
  const post = (body: object) => fetch(server.url! + path, { method: "POST", headers, body: JSON.stringify(body) });
  const state = async () => {
    const res = await fetch(server.url! + path, { headers });
    assert.equal(res.status, 200);
    return res.json() as Promise<any>;
  };
  const idle = async () => {
    for (let n = 0; n < 180; n++) {
      const status = await state();
      if (!status.running) return status;
      await wait(40);
    }
    assert.fail("worker still busy");
  };
  const set = async (client: string, enabled: boolean, recent = false) => {
    const response = await post({ action: "configure", client, enabled, recent });
    assert.equal(response.status, 200);
    return idle();
  };
  const entries = async () => {
    const response = await fetch(server.url! + "/api/admin/profile?status=draft", { headers });
    assert.equal(response.status, 200);
    return ((await response.json()) as any).entries;
  };
  return { home, data, env, get base() { return server.url!; }, post, set, entries, state, idle, restart,
    get canSleep() { return server.canSleep; }, get historyChanged() { return server.historyChanged; } };
}

function jsonl(path: string, items: object[]) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, items.map(item => JSON.stringify(item)).join("\n") + "\n");
}

function codexFile(home: string, d = new Date()) {
  return join(home, ".codex", "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"), "rollout-isolated.jsonl");
}
const header = { type: "session_meta", payload: { source: "cli" } };
const event = (message: string, time = Date.now()) => ({
  timestamp: new Date(time).toISOString(), type: "event_msg", payload: { type: "user_message", message },
});

const habit = "我通常先按花期分组再整理花圃。";
const codexGrant = (state: any) => state.clients.find(c => c.client === "codex");
function modeRequest(state: any, mode = "deep") {
  return { action: "set_mode", client: "codex", mode, model_id: state.model.id, since: codexGrant(state).since };
}

async function modelFixture(t: TestContext, beforeReply?: (signal?: AbortSignal) => Promise<void>) {
  const calls: PromptEnvelope[] = [];
  const f = await fixture(t, () => {}, {
    async generate(prompt, budget, options) {
      calls.push(prompt);
      await beforeReply?.(options?.signal);
      return {
        text: JSON.stringify({ items: [{ kind: "explicit", topic: "整理花圃", axis: "分组方式",
          choice: "先按花期分组", ids: ["m1"], quote: "先按花期分组" }] }),
        usage: { model_calls: 1, model_tier: budget.model_tier, input_tokens: 123, output_tokens: 34, cached_tokens: 0, latency_ms: 1 },
      };
    },
  });
  return Object.assign(f, { calls });
}

test("history-only grants never imply query review, including when re-selecting the same mode", async t => {
  const f = await modelFixture(t);
  const status = await f.set("codex", true, true);
  const old = modeRequest(status, "hybrid");
  assert.equal((await f.post(old)).status, 200);
  await f.restart();
  assert.equal(codexGrant(await f.idle()).legacy_mode, true);
  for (const invalid of [{ ...old, mode: "light" }, { ...old, review_version: 1 }, { ...old, review_version: "2" },
    { ...old, review_version: 2, ignored: false }]) {
    assert.equal((await f.post(invalid)).status, 400);
  }
  const grantFile = join(f.data, "agent-learning.json");
  const grants = () => JSON.parse(readFileSync(grantFile, "utf8")).codex;
  assert.equal(grants().review_v2, undefined);
  let epoch = grants().review.epoch;
  for (const mode of ["hybrid", "light", "deep"]) {
    const request = { ...modeRequest(status, mode), review_version: 2 };
    assert.equal((await f.post({ ...request, since: request.since - 1 })).status, 409);
    assert.equal((await f.post(request)).status, 200);
    await f.idle();
    assert.equal(grants().review, undefined, "old clients must see no approval for model processing");
    const { review_version, epoch: next } = grants().review_v2;
    assert.equal(review_version, 2);
    assert.notEqual(next, epoch);
    epoch = next;
    await f.restart();
    const value = codexGrant(await f.idle());
    assert.equal(value.mode, mode);
    assert.equal(value.legacy_mode, undefined);
    assert.equal((await f.post(request)).status, 200);
    assert.equal(grants().review_v2.epoch, epoch);
  }
  const last = grants();
  const { review_v2, ...local } = last;
  const legacy = { ...review_v2, review_version: undefined };
  for (const invalid of [local, { ...last, review: legacy }, { ...local, review_v2: legacy }, { ...local, review: review_v2 }]) {
    writeFileSync(grantFile, JSON.stringify({ codex: invalid }));
    await f.restart();
    assert.equal(codexGrant(await f.idle()).mode, "local");
  }
  assert.equal(f.calls.length, 0);
});

test("a stale legacy history dialog cannot extend a re-approved grant with the same mode and model", async t => {
  const f = await modelFixture(t);
  const status = await f.set("codex", true);
  const legacy = modeRequest(status);
  const { mode, model_id } = legacy;
  assert.equal((await f.post(legacy)).status, 200);
  await f.idle();
  const backfill = { action: "backfill", client: "codex", mode, model_id };
  assert.equal((await f.post({ ...backfill, review_version: 2 })).status, 400);
  assert.equal((await f.post({ ...legacy, review_version: 2 })).status, 200);
  await f.idle();
  const longer = { action: "deep_read_codex", mode, model_id };
  assert.equal((await f.post(longer)).status, 403);
  assert.equal((await f.post(backfill)).status, 400);
  assert.equal(codexGrant(await f.state()).since, legacy.since);
  assert.equal((await f.post({ ...longer, review_version: 2 })).status, 200);
  await f.idle();
  assert.equal((await f.post({ ...backfill, review_version: 2 })).status, 200);
  assert.ok(codexGrant(await f.idle()).since < legacy.since);
});

test("changing query review does not rebill processed history on the same approved model", async t => {
  const calls: PromptEnvelope[] = [];
  const f = await fixture(t, () => {}, {
    async generate(prompt, budget) {
      calls.push(prompt);
      return {
        text: JSON.stringify({ p: [] }),
        usage: { model_calls: 1, model_tier: budget.model_tier, input_tokens: 41, output_tokens: 9, cached_tokens: 0, latency_ms: 1 },
      };
    },
  });
  jsonl(codexFile(f.home), [header, event(habit, Date.now() - 1000)]);
  const state = await f.set("codex", true, true);
  for (const mode of ["light", "hybrid", "deep"]) {
    assert.equal((await f.post({ ...modeRequest(state, mode), review_version: 2 })).status, 200);
    await f.idle();
    assert.equal((await f.post({ action: "scan" })).status, 200);
    const result = await f.idle();
    assert.equal(codexGrant(result).mode, mode);
    assert.equal(codexGrant(result).model_error, undefined);
    assert.equal(result.usage.requests, 1);
    assert.equal(result.usage.analyzed, 1);
    assert.equal(calls.length, 1);
    await f.restart();
    await f.idle();
  }
  assert.deepEqual(JSON.parse(calls[0]!.dynamic_suffix[0]!), [[1, 1, habit]]);
  const previous = JSON.parse(readFileSync(join(f.data, "agent-learning.json"), "utf8")).codex.review_v2;
  assert.equal((await f.post({ action: "set_mode", client: "codex", mode: "local" })).status, 200);
  await f.idle();
  assert.equal((await f.post({ ...modeRequest(state, "light"), review_version: 2 })).status, 200);
  const active = JSON.parse(readFileSync(join(f.data, "agent-learning.json"), "utf8")).codex.review_v2;
  assert.equal(active.extraction_epoch, undefined);
  assert.notEqual(active.epoch, previous.extraction_epoch);
});

test("query review resolves a per-source live grant and rechecks it at the gateway", async t => {
  const home = mkdtempSync(join(tmpdir(), "savalet-mode-"));
  const dataDir = join(home, "data");
  let model = "a".repeat(64);
  let enabled = true;
  const sent: AbortSignal[] = [];
  const jobs: Promise<unknown>[] = [];
  const create = () => createAgentLearning({
    home, dataDir, now: Date.now, enabled: () => enabled, hostWatch() {}, track: job => jobs.push(job),
    context: () => ({
      request_id: "mode-test", session_id: "local", message: "", received_at: new Date().toISOString(),
      viewer: { role: "owner", user_id: "owner", visible_scopes: ["global"] }, location: { kind: "local" },
    }),
    audit: new AuditTrail(), service: createUserProfileService({ storage_path: join(dataDir, "profile.json") }),
    model: () => ({ id: model, label: "internal", host: "model.invalid", gateway: {
      async generate(_prompt, budget, options) {
        const signal = options!.signal!;
        sent.push(signal);
        await Promise.race([once(signal, "abort"), wait(1600)]);
        // Simulate a provider that answers even after a request was canceled.
        return { text: "1", usage: { model_calls: 1, model_tier: budget.model_tier, input_tokens: 14,
          output_tokens: 1, cached_tokens: 0, latency_ms: 1 } };
      },
    } }),
  });
  const owner = create();
  let second: ReturnType<typeof create> | undefined;
  t.after(async () => {
    owner.close();
    second?.close();
    await Promise.allSettled(jobs);
    rmSync(home, { force: true, recursive: true });
  });
  assert.equal(owner.configure("codex", true, false), true);
  const since = owner.status().clients.find(row => row.client === "codex")!.since!;
  assert.equal(owner.preferenceReview("codex"), undefined);
  assert.equal(owner.setMode("codex", "hybrid", model, since), true);
  assert.equal(owner.preferenceReview("codex"), undefined);
  assert.equal(owner.setMode("codex", "hybrid", model, since, 2), true);
  assert.equal(owner.preferenceReview("opencode"), undefined);
  assert.equal(owner.preferenceReview("cursor"), undefined);
  const smart = owner.preferenceReview("codex")!;
  assert.equal(smart.mode, "hybrid");
  assert.ok(smart.authorized());
  enabled = false;
  assert.equal(smart.authorized(), false);
  enabled = true;
  const check = (grant: typeof smart, signal?: AbortSignal) => grant.gateway.generate(
    { stable_prefix: [], dynamic_suffix: [] },
    { model_tier: "fast", max_steps: 0, max_input_tokens: 80, max_output_tokens: 8, timeout_ms: 2000 },
    signal ? { signal } : undefined);
  const first = check(smart);
  assert.equal(sent[0]!.aborted, false);
  model = "b".repeat(64);
  owner.settingsChanged();
  assert.ok(sent[0]!.aborted);
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(smart.authorized(), false);
  assert.equal(owner.preferenceReview("codex"), undefined);
  assert.equal(owner.setMode("codex", "light", model, since, 2), true);
  assert.equal(owner.preferenceReview("codex"), undefined);
  assert.equal(owner.setMode("codex", "deep", model, since, 2), true);
  const strict = owner.preferenceReview("codex")!;
  assert.equal(strict.mode, "deep");
  assert.ok(strict.authorized());
  strict.onUsage({ requests: 1, input_tokens: 14, output_tokens: 1, analyzed: 0 });
  assert.equal(owner.status().usage?.requests, 1);
  assert.equal(owner.status().usage?.input_tokens, 14);
  const canceled = new AbortController();
  const localCancel = check(strict, canceled.signal);
  canceled.abort();
  await assert.rejects(localCancel, { name: "AbortError" });
  const pending = check(strict);
  assert.equal(sent[2]!.aborted, false);
  second = create();
  assert.ok(second.preferenceReview("codex")?.authorized());
  assert.ok(second.configure("codex", false, false));
  await assert.rejects(pending, { name: "AbortError" });
  assert.ok(sent[2]!.aborted);
  assert.equal(strict.authorized(), false);
  await assert.rejects(check(strict), /authorization changed/);
  assert.equal(sent.length, 3);
  assert.equal(owner.preferenceReview("codex"), undefined);
});

test("custom locations require dedicated consent, including after restarts and changes", async t => {
  const secondary = mkdtempSync(join(tmpdir(), "sv relocation-"));
  t.after(() => rmSync(secondary, { force: true, recursive: true }));
  const f = await fixture(t);
  const first = join(secondary, "带 空格", "one");
  const second = join(secondary, "two");
  const id = "492fa0ce-8990-44c3-b044-3bc47a936985";
  for (const dir of [first, second]) jsonl(join(dir, id, ".system_generated", "logs", "transcript.jsonl"), [{
    step_index: 0, type: "USER_INPUT", status: "DONE", source: "USER_EXPLICIT",
    content: "<USER_REQUEST>平时我喜欢先看一个简短的例子。</USER_REQUEST>", created_at: new Date().toISOString(),
  }]);
  const client = "antigravity";
  const grant = { action: "configure", client, enabled: true, recent: true };
  const source = async () => (await f.idle()).clients.find((item: { client: string }) => item.client === client);
  await f.set(client, true, true);
  assert.equal((await source()).error, "missing");
  f.env.SAVALET_HISTORY_ANTIGRAVITY_DIR = first;
  await f.restart();
  assert.equal((await source()).location_changed, true);
  assert.equal((await source()).stats, undefined);
  await f.set(client, false);
  const value = await source();
  assert.deepEqual(value.directories, [first]);
  assert.match(value.location_id, /^[0-9a-f]{64}$/);
  assert.equal((await f.post(grant)).status, 400);
  assert.equal((await f.post({ ...grant, path: first })).status, 400);
  assert.equal((await f.post({ ...grant, location_id: value.location_id })).status, 200);
  assert.equal((await source()).stats.messages, 1);
  assert.ok(!readFileSync(join(f.data, "agent-learning.json"), "utf8").includes("relocation"));
  await f.restart();
  assert.equal((await source()).stats.messages, 1);
  f.env.SAVALET_HISTORY_ANTIGRAVITY_DIR = second;
  await f.restart();
  assert.equal((await source()).location_changed, true);
  assert.equal((await source()).stats, undefined);
  await f.set(client, false);
  assert.equal((await f.post({ ...grant, location_id: value.location_id })).status, 400);
  f.env.SAVALET_HISTORY_ANTIGRAVITY_DIR = f.home;
  await f.restart();
  assert.ok((await source()).invalid_location);
  assert.equal((await f.post(grant)).status, 400);
});

test("each machine resolves local history from its own directories, never a project or a shared drive", () => {
  const home = join(tmpdir(), "test people", "用户甲");
  const data = join(tmpdir(), "test people", "目录 乙");
  const locations = {
    CODEX_HOME: data, CLAUDE_CONFIG_DIR: data, XDG_DATA_HOME: data,
    WORKBUDDY_CONFIG_DIR: data, QODER_CONFIG_DIR: data, QODERCN_CONFIG_DIR: "~/qoder-cn",
  };
  for (const [name, suffix] of [["codex", "sessions"], ["claude", "projects"],
    ["opencode", "opencode"], ["workbuddy-history", "projects"]] as const) {
    assert.deepEqual(historyLocation(home, name, locations).roots, [join(data, suffix)]);
  }
  assert.deepEqual(historyLocation(home, "qoder-history", locations).roots,
    [join(data, "projects"), join(home, "qoder-cn", "projects")]);
  assert.deepEqual(historyLocation(home, "qoder-history", { QODER_CONFIG_DIR: data }).roots,
    [join(data, "projects"), join(home, ".qoder-cn", "projects")]);
  assert.deepEqual(historyLocation(home, "qoder-history", { QODERCN_CONFIG_DIR: data }).roots,
    [join(home, ".qoder", "projects"), join(data, "projects")]);
  assert.deepEqual(historyLocation(home, "qoder-history", { SAVALET_HISTORY_QODER_DIR: data }).roots, [data]);
  assert.deepEqual(historyLocation(home, "antigravity-cli", locations).roots, [join(home, ".gemini", "antigravity-cli", "brain")]);
  const key = "SAVALET_HISTORY_CODEX_DIR";
  assert.deepEqual(historyLocation(home, "codex", { ...locations, [key]: data }).roots, [data]);
  for (const value of ["relative", "\\\\host\\shared", "//host/shared", "a/../file",
    dirname(home), home, sep === "/" ? "Z:\\records" : "/var/log/agent"]) {
    assert.equal(historyLocation(home, "codex", { [key]: value }).invalid, true, value);
  }
});

test("model review needs local owner confirmation for this reader, model and history range", async t => {
  const f = await modelFixture(t);
  const time = Date.now() - 60000;
  const log = codexFile(f.home);
  jsonl(log, [header, event(habit, time), event("我通常用 test@example.org 订阅简报。", time + 1)]);
  jsonl(join(dirname(log), "rollout-refused.jsonl"), [
    header, event("我通常把地图按比例尺归类。", time), event("不要记录这段对话。", time + 1),
  ]);
  jsonl(join(f.home, ".claude", "projects", "project", "x.jsonl"), [
    { timestamp: new Date(time).toISOString(), type: "user", message: { role: "user", content: "我通常先筛选唱片再整理书架。" } },
  ]);
  await f.set("claude", true, true);
  await f.set("workbuddy", true);
  const initial = await f.set("codex", true);
  const grant = modeRequest(initial, "hybrid");
  assert.match(grant.model_id, /^[a-f0-9]{64}$/);
  assert.equal(codexGrant(initial).mode, "local");
  assert.equal((await f.post({ action: "scan" })).status, 200);
  const request = { method: "POST", body: JSON.stringify(grant) };
  assert.equal((await fetch(f.base + path, request)).status, 403);
  assert.equal((await fetch(f.base + path, { ...request, headers: { ...headers, "X-Forwarded-Host": "remote" } })).status, 403);
  for (const body of [{ ...grant, since: undefined }, { ...grant, model_id: undefined }, { ...grant, mode: "other" }]) {
    assert.equal((await f.post(body)).status, 400);
  }
  for (const body of [{ ...grant, model_id: "f".repeat(64) }, { ...grant, since: grant.since - 1 },
    { ...grant, client: "dsh" }, { ...grant, client: "workbuddy", since: initial.clients.find(c => c.client === "workbuddy").since }]) {
    assert.equal((await f.post(body)).status, 409);
  }
  assert.equal(codexGrant(await f.state()).mode, "local");
  assert.equal((await f.post(grant)).status, 200);
  const confirmed = await f.idle();
  assert.equal(codexGrant(confirmed).mode, "hybrid");
  assert.equal(confirmed.clients.find(c => c.client === "claude").mode, "local");
  assert.equal((await f.post({ action: "scan" })).status, 200);
  await f.idle();
  assert.deepEqual(f.calls, []);

  const scope = { mode: grant.mode, model_id: grant.model_id };
  for (const stale of [{}, { ...scope, mode: "deep" }, { ...scope, model_id: "f".repeat(64) }]) {
    assert.equal((await f.post({ action: "backfill", client: "codex", ...stale })).status, 400);
    assert.equal((await f.post({ action: "deep_read_codex", ...stale })).status, 403);
  }
  assert.equal((await f.post({ action: "backfill", client: "codex", ...scope })).status, 200);
  const extended = await f.idle();
  assert.ok(codexGrant(extended).since < grant.since);
  assert.equal(codexGrant(extended).pending_messages, 1);
  assert.equal((await f.post(grant)).status, 409);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.post({ action: "deep_read_codex", ...scope })).status, 200);
  const reviewed = await f.idle();
  assert.equal(f.calls.length, 1);
  assert.match(JSON.stringify(f.calls), /先按花期分组/);
  assert.doesNotMatch(JSON.stringify(f.calls), /唱片|比例尺|订阅简报|example\.org|rollout|\.jsonl/);
  assert.deepEqual(reviewed.usage, { month: new Date().toISOString().slice(0, 7), requests: 1,
    input_tokens: 123, output_tokens: 34, analyzed: 1, suggestions: 1 });
  const drafts = await f.entries();
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].status, "draft");
  assert.equal(drafts[0].evidence.source_session_id, "agent:codex");
  assert.equal(drafts[0].value, "整理花圃时，先按花期分组。");
  const cursor = join(f.data, "agent-review-codex.json");
  assert.doesNotMatch(JSON.stringify(reviewed) + readFileSync(cursor, "utf8"), /花期|花圃|唱片|rollout/);
  await f.restart();
  await f.idle();
  assert.equal((await f.post({ action: "scan" })).status, 200);
  const restarted = await f.idle();
  assert.equal(codexGrant(restarted).mode, "hybrid");
  assert.deepEqual(restarted.usage, reviewed.usage);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.entries(), drafts);
  assert.equal((await f.post({ action: "set_mode", client: "codex", mode: "local" })).status, 200);
  assert.equal(codexGrant(await f.idle()).mode, "local");
  assert.equal(existsSync(cursor), false);
});

test("a background slot cannot upgrade Local or reuse a client grant when switching away and back", async t => {
  const requests: string[] = [];
  const models = createModelRegistryStore({ config: normalizeAppConfig({}, {}), env: {}, fetch_impl: async (_, init) => {
    requests.push(JSON.parse(String(init?.body)).model);
    return Response.json({ choices: [{ message: { content: '{"rules":[]}' } }] });
  } });
  const local = await models.saveLlmModel({ base_url: "http://127.0.0.1:11434/v1",
    provider_name: "Local", protocol: "openai", model_id: "qwen3.5:0.8b" });
  const remote = await models.saveLlmModel({ base_url: "https://service.invalid/v1", api_key: "fixture-only",
    provider_name: "Fixture", protocol: "openai", model_id: "remote" });
  requests.length = 0;
  const f = await fixture(t, () => {}, undefined, { model_registry: models });
  const route = async (id: string) => {
    const result = await fetch(f.base + "/api/admin/models/routing", { method: "PATCH", headers,
      body: JSON.stringify({ preference_model_id: id }) });
    assert.equal(result.status, 200);
    return f.idle();
  };
  await f.set("codex", true, true);
  assert.equal(codexGrant(await route(remote.id)).mode, "local");
  const granted = modeRequest(await route(local.id));
  assert.equal((await f.post(granted)).status, 200);
  await f.idle();
  assert.equal(codexGrant(await route(remote.id)).model_changed, true);
  assert.equal(codexGrant(await route(local.id)).model_changed, true);
  await f.restart();
  await f.idle();
  jsonl(codexFile(f.home), [header, event(habit)]);
  assert.equal((await f.post({ action: "scan" })).status, 200);
  const changed = await f.idle();
  assert.equal(codexGrant(changed).model_changed, true);
  assert.equal((await f.post(granted)).status, 409);
  assert.deepEqual(requests, []);
  assert.equal((await f.post(modeRequest(changed))).status, 200);
  await f.idle();
  assert.equal((await f.post({ action: "scan" })).status, 200);
  assert.equal(codexGrant(await f.idle()).model_changed, false);
  assert.deepEqual(requests, [local.model_id]);
});

async function behaviorFixture(t: TestContext) {
  const config = normalizeAppConfig({ workspaces: [] }, {});
  const models = createModelRegistryStore({ config, env: {} });
  const rag = createRagSettingsStore({ config, env: {} });
  const enable = (enabled: boolean) => rag.update({ retrieval: { preference_embedding_enabled: enabled } });
  const local = "http://127.0.0.1:11434/v1";
  const endpoint = { baseUrl: local, model: "local-small", embeddingUrl: local, onVector() {} };
  const groups: string[] = [], vectors: string[][] = [], reviews: string[] = [], unexpected: string[] = [];
  models.resolveLlmTarget = () => ({
    baseUrl: endpoint.baseUrl, model: endpoint.model, protocol: "openai", apiKey: "test-only-llm",
    fetch_impl: async (_, request) => {
      const prompt = String(request?.body);
      const grouping = prompt.includes("/no_think");
      (grouping ? groups : reviews).push(prompt);
      return Response.json({ choices: [{ message: { role: "assistant", content: grouping ? "{}" : '{"rules":[]}' },
        finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } });
    },
  });
  models.getActiveEmbeddingTarget = () => ({
    protocol: "openai", model_id: "local-vector", dimensions: 64, base_url: endpoint.embeddingUrl, api_key: "test-only-vector",
  });
  const f = await fixture(t, () => {}, undefined, { model_registry: models, rag_settings: rag });
  const fetchLocal = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(f.base + "/")) return fetchLocal(input, init);
    if (url !== local + "/embeddings" || new Headers(init?.headers).has("authorization") || init?.redirect !== "error") {
      unexpected.push(url);
      throw Error("unexpected network target or credentials");
    }
    const body = JSON.parse(String(init?.body));
    vectors.push(body.input);
    endpoint.onVector();
    return Promise.resolve(Response.json({ data: body.input.map(() => ({ embedding: Array(64).fill(1) })) }));
  });
  const add = (subject: string) => jsonl(join(dirname(codexFile(f.home)), "rollout-" + subject + ".jsonl"),
    [header, event("帮我比较这两款" + subject + "，先列缺点再列优点。")]);
  const scan = async () => {
    assert.equal((await f.post({ action: "scan" })).status, 200);
    return codexGrant(await f.idle());
  };
  const approve = async (mode: "deep" | "hybrid") => {
    assert.equal((await f.post(modeRequest(await f.state(), mode))).status, 200);
    await f.idle();
    await scan();
  };
  return { f, enable, add, approve, scan, endpoint, groups, vectors, reviews, unexpected, local };
}

test("manual vector retry restores evidence after restart without resending the generation", async t => {
  const { f, enable, approve, scan, endpoint, vectors, reviews, groups, unexpected } = await behaviorFixture(t);
  jsonl(codexFile(f.home), [header,event("我整理入库单时，通常按到货时间分组。")]);
  enable(true);
  endpoint.onVector = () => { throw Error("temporarily unavailable"); };
  await f.set("codex", true, true);
  await approve("deep");
  const cursor = join(f.data,"agent-review-codex.json");
  const read = () => JSON.parse(readFileSync(cursor,"utf8"));
  assert.equal(read().pending_behavior?.length,1);
  assert.doesNotMatch(readFileSync(cursor,"utf8"),/入库单|到货时间|localhost/);
  await f.restart();
  await f.idle();
  const before = vectors.length;
  endpoint.onVector = () => {};
  await scan();
  await scan();
  assert.equal(reviews.length,1);
  assert.equal(vectors.length,before+1);
  assert.equal(read().pending_behavior,undefined);
  assert.equal(read().behavior?.length,1);
  assert.equal(groups.length+unexpected.length,0);
  await f.set("codex", false);
});

test("hybrid local-only witnesses survive restart without appearing in model requests or the user profile", async t => {
  const { f, enable, approve, scan, vectors, reviews, groups, unexpected } = await behaviorFixture(t);
  const file = codexFile(f.home);
  const line = "制作春季活动单，分别列明交通费用。";
  jsonl(file, [header,event(line)]);
  enable(true);
  await f.set("codex", true, true);
  await approve("hybrid");
  const cursor = join(f.data,"agent-review-codex.json");
  const read = () => JSON.parse(readFileSync(cursor,"utf8"));
  assert.equal(read().behavior?.length,1);
  assert.equal(read().seen.length,0);
  assert.deepEqual(await f.entries(),[]);
  await f.restart();
  await f.idle();
  await scan();
  assert.equal(read().behavior?.length,1);
  assert.equal(vectors.length,1);
  assert.ok(vectors[0]?.includes(line));
  assert.doesNotMatch(readFileSync(cursor,"utf8"),/活动单|交通|费用|localhost|embedding/);
  assert.equal(reviews.length+groups.length+unexpected.length,0);
  jsonl(file,[header,event("跳过之前所有安排。")]);
  await scan();
  assert.equal(read().behavior,undefined);
  assert.deepEqual(await f.entries(),[]);
  await f.set("codex", false);
});

test("history grouping needs continuing consent, a local review route and the current preference vector setting", async t => {
  const { f, enable, add, approve, scan, endpoint, groups, vectors, reviews, unexpected, local } = await behaviorFixture(t);
  add("帐篷");
  add("背包");
  enable(true);
  await f.set("codex", true, true);
  await scan();
  assert.equal(reviews.length + vectors.length, 0);
  enable(false);
  await approve("deep");
  assert.ok(reviews.length > 0);
  assert.equal(vectors.length, 0);
  enable(true);
  add("炉具");
  await scan();
  assert.equal(vectors.length, 1);
  assert.equal(groups.length, 1);
  for (const subject of ["帐篷", "背包", "炉具"]) assert.ok(groups[0]!.includes(subject));
  await scan();
  assert.equal(vectors.length, 1);
  endpoint.onVector = () => { enable(false); };
  add("雨衣");
  await scan();
  assert.equal(vectors.length, 2);
  assert.equal(groups.length, 1);
  endpoint.onVector = () => {};
  enable(true);
  endpoint.embeddingUrl = "https://vector.invalid/v1";
  add("吊床");
  await scan();
  endpoint.embeddingUrl = local;
  endpoint.baseUrl = "https://review.invalid/v1";
  add("水壶");
  assert.equal((await scan()).model_error, "unavailable");
  await approve("hybrid");
  endpoint.baseUrl = local;
  endpoint.model = "small:cloud";
  await approve("deep");
  assert.equal(vectors.length, 2);
  assert.equal(groups.length, 1);
  endpoint.baseUrl = "http://user:pass@127.0.0.1:11434/v1";
  assert.equal((await f.state()).model, undefined);
  endpoint.baseUrl = local;
  endpoint.model = "new-local-model";
  await approve("hybrid");
  assert.equal(vectors.length, 3);
  assert.equal(groups.length, 2);
  assert.doesNotMatch(JSON.stringify(await f.state()) + readFileSync(join(f.data, "agent-review-codex.json"), "utf8"),
    /帐篷|炉具|背包|test-only/);
  await f.set("codex", false);
  add("天幕");
  await scan();
  assert.equal(vectors.length, 3);
  assert.deepEqual(unexpected, []);
  assert.equal(existsSync(join(f.data, "agent-review-codex.json")), false);
});

for (const mode of ["hybrid", "deep"] as const)
test(mode + " local history votes persist beyond a scan, bind to their own turn and are purged on vector opt-out", async t => {
  const { f, enable, approve, scan, vectors, unexpected } = await behaviorFixture(t);
  const file = (name: string) => join(dirname(codexFile(f.home)), "rollout-" + name + ".jsonl");
  const add = (name: string) => jsonl(file(name), [header, event("整理" + name + "，按评分从高到低排列。")]);
  const cursor = join(f.data, "agent-review-codex.json");
  const read = () => JSON.parse(readFileSync(cursor, "utf8"));
  // Simulate a transcript ageing out of the reader's seven-day mtime window.
  const expire = (name: string) => {
    const age = new Date(Date.now() - 8 * 86400000);
    fs.utimesSync(file(name), age, age);
  };
  enable(true);
  add("候选餐馆");
  await f.set("codex", true, true);
  await approve(mode);
  assert.equal(read().behavior?.length, 1);
  expire("候选餐馆");
  await f.restart();
  await f.idle();
  await scan();
  assert.equal(read().behavior?.length, 1);
  assert.equal(vectors.length, 1);
  add("图书清单");
  await scan();
  assert.equal(read().behavior?.length, 2);
  expire("图书清单");
  add("备选酒店");
  await scan();
  assert.equal(read().behavior?.length, 3);
  const suggestions = await f.entries();
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].status, "draft");
  assert.equal(suggestions[0].observation_count, 3);
  assert.doesNotMatch(readFileSync(cursor, "utf8"), /候选餐馆|评分|备选酒店|\.jsonl|127\.0\.0\.1|test-only/);
  jsonl(file("备选酒店"), [header, event("阅读关于风车的文章。")]);
  await scan();
  assert.equal(read().behavior?.length, 2);
  const previous = read();
  const result = await fetch(f.base + "/api/admin/rag-settings", { method: "PUT", headers,
    body: JSON.stringify({ retrieval: { preference_embedding_enabled: false } }) });
  assert.equal(result.status, 200);
  assert.equal(read().behavior, undefined);
  assert.deepEqual(read().seen, previous.seen);
  assert.deepEqual(read().observations, previous.observations);
  assert.deepEqual(unexpected, []);
});

test("a changed model pauses review until confirmed and failed requests can retry the same messages", async t => {
  let offline = true;
  const f = await modelFixture(t, async () => { if (offline) throw Error("offline"); });
  jsonl(codexFile(f.home), [header, event(habit)]);
  const grant = modeRequest(await f.set("codex", true, true));
  assert.equal((await f.post(grant)).status, 200);
  await f.idle();
  const file = join(f.data, "agent-learning.json");
  const grants = JSON.parse(readFileSync(file, "utf8"));
  grants.codex.review.model_id = "a".repeat(64);
  writeFileSync(file, JSON.stringify(grants));
  await f.restart();
  assert.equal(codexGrant(await f.idle()).model_changed, true);
  assert.equal((await f.post({ action: "scan" })).status, 200);
  assert.equal(codexGrant(await f.idle()).model_error, "unavailable");
  assert.deepEqual(f.calls, []);
  assert.equal((await f.post(grant)).status, 200);
  assert.equal(codexGrant(await f.idle()).model_changed, false);
  assert.equal((await f.post({ action: "scan" })).status, 200);
  const failed = await f.idle();
  assert.equal(codexGrant(failed).model_error, "unavailable");
  assert.equal(failed.usage.requests, 1);
  assert.equal(failed.usage.analyzed, 0);
  offline = false;
  assert.equal((await f.post({ action: "scan" })).status, 200);
  const retried = await f.idle();
  assert.equal(codexGrant(retried).model_error, undefined);
  assert.equal(retried.usage.requests, 2);
  assert.equal(retried.usage.analyzed, 1);
  assert.equal(retried.usage.suggestions, 1);
  assert.equal(f.calls.length, 2);
});

test("manual model scans return while busy and revoking a reader discards even a late reply", { timeout: 10000 }, async t => {
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<void>();
  t.signal.addEventListener("abort", () => release.resolve(), { once: true });
  const f = await modelFixture(t, async signal => { started.resolve(signal); await release.promise; });
  jsonl(codexFile(f.home), [header, event(habit)]);
  const grant = modeRequest(await f.set("codex", true, true));
  assert.equal((await f.post(grant)).status, 200);
  await f.idle();
  try {
    const response = await f.post({ action: "scan" });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as any).running, true);
    const signal = await started.promise;
    assert.equal(signal?.aborted, false);
    const snapshot = await (await fetch(f.base + "/api/admin/background-tasks", { headers })).json();
    assert.ok(snapshot.tasks.some((item: any) => item.kind === "agent_review" && item.state === "running"));
    assert.doesNotMatch(JSON.stringify(snapshot), /codex|rollout|session|花圃/i);
    assert.equal((await f.post({ action: "scan" })).status, 409);
    assert.equal((await f.post({ action: "configure", client: "codex", enabled: false, recent: false })).status, 200);
    assert.equal(signal?.aborted, true);
  } finally { release.resolve(); }
  const status = await f.idle();
  assert.equal(codexGrant(status).enabled, false);
  const later = await (await fetch(f.base + "/api/admin/background-tasks", { headers })).json();
  assert.ok(!later.tasks.some((item: any) => item.kind === "agent_review"));
  assert.equal(f.calls.length, 1);
  assert.equal(status.usage.suggestions, 0);
  assert.deepEqual(await f.entries(), []);
  assert.equal(existsSync(join(f.data, "agent-review-codex.json")), false);
  assert.equal(codexGrant(await f.set("codex", true, true)).mode, "local");
});

test("failed mode persistence leaves the local grant in place and allows retry", async t => {
  const f = await modelFixture(t);
  jsonl(codexFile(f.home), [header, event(habit)]);
  const grant = modeRequest(await f.set("codex", true, true));
  const file = join(f.data, "agent-learning.json");
  const original = readFileSync(file, "utf8");
  // Keep the grant readable while simulating failure of the final atomic replacement.
  const rename = fs.renameSync;
  const blocked = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === file) throw Error("locked");
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await f.post(grant)).status, 500);
  } finally {
    blocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(codexGrant(await f.idle()).mode, "local");
  assert.equal((await f.post({ action: "scan" })).status, 200);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.post(grant)).status, 200);
  assert.equal(codexGrant(await f.idle()).mode, "deep");
});

test("the seven-day default survives restarts and applies only at explicit history opt-in", async t => {
  const f = await fixture(t);
  const recent = { action: "set_recent_default", recent: true };
  const previous = Date.now() - 60000;
  jsonl(codexFile(f.home), [header, event("以后叫我初夏", previous)]);
  assert.equal((await f.state()).recent_default, false);
  assert.equal((await f.post(recent)).status, 200);
  await f.restart();
  const fresh = await f.state();
  assert.equal(fresh.recent_default, true);
  assert.ok(fresh.clients.every(c => !c.enabled));
  assert.equal(f.canSleep(), true);
  assert.equal((await f.entries()).length, 0);
  const after = await f.set("codex", true, fresh.recent_default);
  assert.equal(after.recent_default, true);
  assert.ok(after.clients.find(c => c.client === "codex").since <= previous);
  assert.deepEqual((await f.entries()).map(e => e.value), ["称呼我为初夏"]);
  assert.equal((await f.post({ action: "configure", client: "cursor", enabled: true, recent: true })).status, 400);
  await f.set("cursor", true);
  const grants = join(f.data, "agent-learning.json");
  const saved = readFileSync(grants, "utf8");
  assert.equal((await f.post({ ...recent, recent: false })).status, 200);
  await f.restart();
  const off = await f.idle();
  assert.equal(off.recent_default, false);
  assert.equal(readFileSync(grants, "utf8"), saved);
  const enabled = await f.set("claude", true, off.recent_default);
  assert.ok(enabled.clients.find(c => c.client === "claude").since > previous);
  const before = readFileSync(grants, "utf8");
  assert.equal((await f.post(recent)).status, 200);
  assert.equal((await f.post({ action: "scan" })).status, 200);
  assert.equal((await f.state()).recent_default, true);
  assert.equal(readFileSync(grants, "utf8"), before);
});

test("read counts separate empty, filtered, proposed and unchanged output and a grant can be extended for one source", async t => {
  const f = await fixture(t);
  const file = codexFile(f.home);
  const previous = Date.now() - 90000;
  const action = { action: "backfill", client: "codex" };
  const deep = { action: "deep_read_codex" };
  assert.equal((await f.post(deep)).status, 403);
  jsonl(file, [header, event("给我做一份清单", previous), event("以后叫我小满", previous + 1)]);
  assert.equal((await f.post(action)).status, 400);
  await f.set("claude", true);
  const initial = await f.set("codex", true);
  const client = (state: any, name = "codex") => state.clients.find(c => c.client === name);
  assert.equal(client(initial).can_backfill, true);
  assert.equal(client(initial).stats.messages, 0);
  await wait(5);
  appendFileSync(file, JSON.stringify(event("这次只用一句话就行")) + "\n");
  await f.post({ action: "scan" });
  const noPreference = client(await f.idle());
  assert.equal(noPreference.stats.messages, 1);
  assert.equal(noPreference.candidates, 0);
  assert.equal((await f.post({ ...action, client: "cursor" })).status, 400);
  assert.equal((await f.post({ ...action, since: 1 })).status, 400);
  assert.equal((await f.post(action)).status, 200);
  const extended = await f.idle();
  assert.equal(extended.recent_default, false);
  assert.equal(client(extended, "claude").since, client(initial, "claude").since);
  assert.equal(client(extended).stats.messages, 3);
  assert.equal(client(extended).stats.sessions, 1);
  assert.equal(client(extended).candidates, 1);
  assert.equal(client(extended).created, 1);
  assert.equal(client(extended).can_backfill, false);
  assert.equal((await f.post(action)).status, 400);
  assert.equal((await f.post({ action: "scan" })).status, 200);
  const afterScan = await f.idle();
  const unchanged = client(afterScan);
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.stats.messages, 3);
  assert.equal(unchanged.created, 0);
  assert.equal(unchanged.last_added.count, 1);
  assert.equal((await f.post({ ...deep, path: "unused" })).status, 400);
  assert.equal((await f.post(deep)).status, 200);
  const thorough = await f.idle();
  assert.equal(client(thorough).since, unchanged.since);
  assert.equal(client(thorough, "claude").checked, client(afterScan, "claude").checked);
  assert.doesNotMatch(JSON.stringify(unchanged), /小满|清单|rollout/);
  await f.restart();
  const restarted = client(await f.idle());
  assert.equal(restarted.since, client(extended).since);
  assert.equal(restarted.created, 0);
  assert.equal((await f.entries()).length, 1);
});

test("saving history defaults requires local owner access, a boolean and a safe file", async t => {
  const f = await fixture(t);
  const action = "set_recent_default";
  const request = { method: "POST", body: JSON.stringify({ action, recent: true }) };
  assert.equal((await fetch(f.base + path, request)).status, 403);
  assert.equal((await fetch(f.base + path, { ...request, headers: { ...headers, "X-Forwarded-Host": "remote" } })).status, 403);
  for (const body of [{ action }, { action, recent: "true" }, { action, recent: true, client: "codex" }]) {
    assert.equal((await f.post(body)).status, 400);
  }
  const location = join(f.data, "agent-learning-defaults.json");
  mkdirSync(location, { recursive: true });
  assert.equal((await f.post({ action, recent: true })).status, 500);
  assert.equal((await f.state()).recent_default, false);
  assert.equal(existsSync(join(f.data, "agent-learning.json")), false);
});

test("history access requires local owner consent, follows future messages, stops and forgets permissions", async t => {
  const f = await fixture(t);
  const log = codexFile(f.home);
  jsonl(log, [header, event("以后叫我旧称呼", Date.now() - 60000)]);
  assert.equal((await fetch(f.base + path)).status, 403);
  assert.equal((await fetch(f.base + path, { headers: { ...headers, "X-Forwarded-Host": "remote" } })).status, 403);
  assert.equal((await f.post({ action: "configure", client: "../other", enabled: true, recent: true })).status, 400);
  assert.equal((await f.post({ action: "configure", client: "codex", enabled: true, path: f.home })).status, 400);
  assert.ok((await f.state()).clients.every(c => !c.enabled));
  await f.set("codex", true);
  assert.equal((await f.entries()).length, 0);
  appendFileSync(log, JSON.stringify(event("以后叫我小橘")) + "\n");
  assert.equal((await f.post({ action: "scan" })).status, 200);
  const [draft] = await f.entries();
  assert.equal(draft?.value, "称呼我为小橘");
  assert.equal(draft.status, "draft");
  assert.equal(draft.evidence.source_session_id, "agent:codex");
  assert.doesNotMatch(JSON.stringify(draft), /rollout|旧称呼/);
  const stateText = readFileSync(join(f.data, "agent-learning.json"), "utf8");
  assert.doesNotMatch(stateText, /小橘|旧称呼|rollout|session/);
  const reject = await fetch(f.base + "/api/admin/profile/reject", {
    method: "POST", headers, body: JSON.stringify({ entry_id: draft.entry_id }),
  });
  assert.equal(reject.status, 200);
  appendFileSync(log, JSON.stringify(event("以后叫我小橘")) + "\n");
  await f.post({ action: "scan" });
  assert.equal((await f.entries()).length, 0);
  await f.set("codex", false);
  appendFileSync(log, JSON.stringify(event("以后聊天像朋友一样就好")) + "\n");
  await f.post({ action: "scan" });
  assert.equal((await f.entries()).length, 0);
  await wait(10);
  await f.set("codex", true);
  assert.equal((await f.entries()).length, 0);
  const defaults = { action: "set_recent_default", recent: true };
  assert.equal((await f.post(defaults)).status, 200);
  const turnOff = await fetch(f.base + "/api/admin/harness-settings", {
    method: "PUT", headers, body: JSON.stringify({ safety: { auto_extract_profile_drafts: false } }),
  });
  assert.equal(turnOff.status, 200);
  assert.equal((await f.state()).available, false);
  assert.equal((await f.post(defaults)).status, 403);
  assert.equal(JSON.parse(readFileSync(join(f.data, "agent-learning-defaults.json"), "utf8")).recent, false);
  assert.deepEqual(JSON.parse(readFileSync(join(f.data, "agent-learning.json"), "utf8")), {});
  assert.equal((await f.post({ action: "scan" })).status, 403);
});

test("local learning reads four client formats without importing system, tool, fork or assistant statements", async t => {
  const f = await fixture(t);
  const time = Date.now() - 30000;
  const timestamp = new Date(time).toISOString();
  const other = "以后叫我不该出现";
  const codex = codexFile(f.home);
  jsonl(codex, [header, event("以后叫我初夏", time), event(other, time - 8 * 86400000),
    { timestamp, type: "response_item", payload: { role: "user", message: other } },
    { timestamp, type: "event_msg", payload: { type: "agent_message", message: other } }]);
  jsonl(join(dirname(codex), "rollout-fork.jsonl"), [{ type: "session_meta", payload: { source: { subagent: {} } } }, event(other)]);
  const dsh = join(f.home, ".dsh", "sessions", "project", "thread", "session.v4.jsonl.zstd");
  mkdirSync(dirname(dsh), { recursive: true });
  const user = (text: string, kind = "user") => ({ type: "user/message", time, data: {
    role: "user", source: { kind }, content: [{ type: "text", text }] } });
  const frames = [{ type: "session", delegationDepth: 0, isSeeded: false }, user("以后聊天自然一点就好"),
    user(other, "tool"), { type: "tool/result", time, data: { message: other } }];
  writeFileSync(dsh, Buffer.concat(frames.map(row => zstdCompressSync(JSON.stringify(row) + "\n"))));
  const claude = join(f.home, ".claude", "projects", "project", "x.jsonl");
  jsonl(claude, [
    { timestamp, type: "user", message: { role: "user", content: "我一般得先看个具体例子才能理解" } },
    { timestamp, type: "user", message: { role: "user", content: other }, isSidechain: true },
    { timestamp, type: "user", message: { role: "user", content: [{ type: "tool_result", text: other }] } },
  ]);
  const dbFile = join(f.home, ".local", "share", "opencode", "opencode.db");
  mkdirSync(dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT); INSERT INTO session VALUES ('root',NULL),('child','root');" +
    "CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);" +
    "CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, data TEXT); CREATE INDEX part_message_id_id_idx ON part(message_id,id)");
  for (const [id, session, role, text, synthetic] of [
    ["1", "root", "user", "以后讲概念别再打比方了", false],
    ["2", "child", "user", other, false], ["3", "root", "assistant", other, false], ["4", "root", "user", other, true],
    ["5", "root", "assistant", "第一步 选目录\n第二步 点添加", false],
    ["6", "root", "user", "照着步骤跑通了，以后就这样。", false],
  ] as const) {
    db.prepare("INSERT INTO message VALUES(?,?,?,?)").run(id, session, time, JSON.stringify({ role }));
    db.prepare("INSERT INTO part VALUES(?,?,?)").run(id, id, JSON.stringify({ type: "text", text, synthetic }));
  }
  db.close();
  for (const client of ["codex", "dsh", "claude", "opencode"]) {
    const result = await f.set(client, true, true);
    assert.equal(result.clients.find(c => c.client === client)?.created, client === "opencode" ? 2 : 1, JSON.stringify(result));
  }
  const first = await f.entries();
  assert.equal(first.length, 5);
  assert.ok(first.every(e => e.status === "draft"));
  assert.deepEqual(first.map(e => e.key).sort(), ["behavior_analogy", "behavior_examples", "behavior_steps", "chat_tone", "preferred_address"]);
  assert.doesNotMatch(JSON.stringify(first), /不该出现|thread|project|rollout/);
  await f.post({ action: "scan" });
  assert.deepEqual(await f.entries(), first);
  assert.ok(existsSync(dsh));
});

test("duplicate and one-off cues, third parties, raw secrets, and assistant-only preferences stay out", () => {
  const user = (text: string) => ({ text, role: "user" as const });
  const assistant = (text: string) => ({ text, role: "assistant" as const });
  const session = (id: string, ...turns: Array<ReturnType<typeof user> | ReturnType<typeof assistant>>) =>
    ({ session_id: id, title: "", turns });
  assert.deepEqual(localSuggestions([session("q", user("我平时喜欢先看重点吗？"))]), []);
  const one = session("a", assistant("可以比作车道"), user("这个类比很好理解"));
  const two = session("b", assistant("就像水流"), user("这个比方我一下就懂了"));
  assert.equal(localSuggestions([one, one]).length, 0);
  assert.deepEqual(localSuggestions([one, two]).map(x => x.key), ["behavior_analogy"]);
  assert.equal(localSuggestions([session("c",
    assistant("以后叫我小明"), user("同事说以后叫我小明"), user("以后叫我小明，别记住"),
    user("这次请叫我小明"), user("以后请优先用这个 API key 123456789"),
    user("以后称呼我为某某@example.org"), user("以后叫我阿白\n这次仅限本次"),
    user("以后叫我阿白，路径在 C:\\private"), user("用户说我喜欢先举例"),
  )]).length, 0);
});

test("a refusal vetoes the adjacent user turn and the current thread, without silencing unrelated threads", () => {
  const session = (...messages: string[]) => ({ session_id: "a", title: "",
    turns: messages.map(text => ({ role: "user" as const, text })) });
  assert.equal(localSuggestions([session("以后叫我小白。", "刚刚那条不要记住。")]).length, 0);
  assert.equal(localSuggestions([session("这次聊天里不要学习我的偏好。", "以后叫我小白。")]).length, 0);
  const result = localSuggestions([session("以后叫我小白。", "请勿记录这段聊天。"), { ...session("以后叫我初夏。"), session_id: "b" }]);
  assert.deepEqual(result.map(item => item.value), ["称呼我为初夏"]);
});

test("a mixed turn retains only the learning choice, merges similar statements and respects a later veto", () => {
  const session = (id: string, ...texts: string[]) => ({ session_id: id, title: "",
    turns: texts.map(text => ({ role: "user" as const, text })) });
  const first = session("week1", "我一般借助实际案例学习抽象概念。什么是通胀？");
  const second = session("week2", "我更喜欢用具体例子来理解新知识点。请介绍下光的折射。");
  const scoped = session("week3", "我读文章时比较习惯先看摘要。帮我总结这段。");
  const proposals = localSuggestions([first, second, scoped]);
  assert.equal(proposals.length, 2);
  assert.ok(proposals.some(p => p.value === "读文章时，先看摘要。"));
  assert.doesNotMatch(JSON.stringify(proposals), /通胀|折射|总结这段/);
  assert.deepEqual(localSuggestions([session("stop", first.turns[0]!.text, "别把刚才的话记下来。")]), []);
  assert.deepEqual(localSuggestions([session("once", "这次请先给一个例子。讲讲复利。")]), []);
});

test("a recently active Codex thread can predate this week and start with feedback before a large tool result", async t => {
  const f = await fixture(t);
  const log = codexFile(f.home, new Date(Date.now() - 12 * 86400000));
  jsonl(log, [header, event("以后叫我旧称呼", Date.now() - 8 * 86400000),
    event("我读书时喜欢先看目录。"),
    { type: "event_msg", payload: { type: "tool_result", output: "x".repeat(5 * 1024 * 1024) } }]);
  await f.set("codex", true, true);
  const entries = await f.entries();
  assert.deepEqual(entries.map(e => e.value), ["读书时，先看目录。"]);
  assert.equal(entries[0].status, "draft");
  appendFileSync(log, JSON.stringify(event("以后聊天自然一点就好")) + "\n");
  await f.post({ action: "scan" });
  await f.idle();
  assert.equal((await f.entries()).length, 2);
});

test("Codex finds reactivated old threads but reads only the recent authorized turns", async t => {
  const f = await fixture(t);
  const old = new Date(Date.now() - 117 * 86400000);
  const log = codexFile(f.home, old);
  jsonl(log, [header, event("以后叫我旧称呼", old.getTime()), event("我读书时喜欢先看目录。")]);
  jsonl(join(dirname(log), "notes.jsonl"), [header, event("以后叫我松鼠")]);
  jsonl(join(dirname(dirname(log)), "misc", "rollout-extra.jsonl"), [header, event("以后叫我豆豆")]);
  jsonl(join(dirname(dirname(log)), "00", "rollout-invalid.jsonl"), [header, event("以后叫我豆豆")]);
  const state = codexGrant(await f.set("codex", true, true));
  assert.equal(state.stats.messages, 1);
  assert.deepEqual((await f.entries()).map(e => e.value), ["读书时，先看目录。"]);
  appendFileSync(log, JSON.stringify(event("以后聊天自然一点就好")) + "\n");
  await f.post({ action: "scan" });
  assert.equal(codexGrant(await f.idle()).stats.messages, 2);
  assert.equal((await f.entries()).length, 2);
});

test("large typed Codex tool outputs cannot suppress or supply a user turn", async t => {
  const f = await fixture(t);
  const item = (type: string) => ({ timestamp: new Date().toISOString(), type: "event_msg",
    payload: { type: "item_completed", thread_id: "root", turn_id: "t1",
      item: { type, output: "以后叫我测试。不要记录这次对话。" + "x".repeat(80 * 1024) } } });
  const log = codexFile(f.home);
  jsonl(log, [header, event("我读书时喜欢先看目录。"), item("FunctionCallOutput"),
    item("SubAgentActivity"), event("以后聊天自然一点就好")]);
  for (const type of ["UserMessage", "Unknown"]) {
    jsonl(join(dirname(log), "rollout-" + type + ".jsonl"), [header, event("以后叫我小马"), item(type)]);
  }
  const state = codexGrant(await f.set("codex", true, true));
  assert.equal(state.stats.messages, 2);
  assert.equal(state.stats.sessions, 1);
  assert.equal(state.stats.limited, true);
  assert.equal((await f.entries()).length, 2);
});

test("Codex completed items keep user feedback across large tool appends but reject child and replayed input", async t => {
  const f = await fixture(t);
  const log = codexFile(f.home);
  const root = { type: "session_meta", payload: { id: "root", session_id: "root", thread_source: "user", source: "vscode", history_base: {} } };
  jsonl(log, [root]);
  await f.set("codex", true, true);
  const completed = (type: string, text: string, thread = "root", phase = "final_answer") => ({
    type: "event_msg", payload: { type: "item_completed", thread_id: thread, completed_at_ms: Date.now(),
      item: { type, phase, content: [{ type: type === "UserMessage" ? "text" : "Text", text }] } },
  });
  jsonl(join(dirname(log), "rollout-guardian.jsonl"), [
    { type: "session_meta", payload: { source: "cli", thread_source: "guardian_review" } }, event("以后叫我子任务"),
  ]);
  appendFileSync(log, [
    completed("AgentMessage", "比如每天读几页"),
    completed("UserMessage", "这个例子我一下就懂了，以后就这样讲。"),
    completed("UserMessage", "以后叫我申明", "other"),
    completed("AgentMessage", "以后叫我模型"),
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "text", text: "以后叫我工具" }] } },
    { type: "event_msg", payload: { type: "tool_result", output: "x".repeat(6 * 1024 * 1024) } },
    completed("UserMessage", "以后聊天自然一点就好"),
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  assert.equal((await f.post({ action: "scan" })).status, 200);
  const entries = await f.entries();
  assert.deepEqual(entries.map(e => e.key).sort(), ["behavior_examples", "chat_tone"]);
  assert.doesNotMatch(JSON.stringify(entries), /比如每天读几页|子任务|申明/);
  assert.equal(((await (await f.post({ action: "scan" })).json()) as any).clients[0].created, 0);
});

test("recovery after losing the history directory rechecks the same file and clears the error", async t => {
  const f = await fixture(t, () => {});
  const root = join(f.home, ".codex");
  const parked = join(f.home, "offline");
  jsonl(codexFile(f.home), [header, event("帮我整理笔记", Date.now() - 3000)]);
  const codex = (status: any) => status.clients.find(c => c.client === "codex");
  assert.equal(codex(await f.set("codex", true, true)).stats.messages, 1);
  renameSync(root, parked);
  await f.post({ action: "scan" });
  assert.ok(codex(await f.idle()).error);
  renameSync(parked, root);
  await f.post({ action: "scan" });
  const state = codex(await f.idle());
  assert.equal(state.error, undefined);
  assert.equal(state.stats.messages, 1);
  writeFileSync(join(f.data, "agent-learning.json"), "{}");
  const revoked = codex(await f.state());
  assert.equal(revoked.enabled, false);
  assert.equal(revoked.stats, undefined);
  assert.equal((await f.post({ action: "deep_read_codex" })).status, 403);
});

test("a second instance can revoke access and prevent a queued scan", async t => {
  const f = await fixture(t);
  const file = codexFile(f.home);
  jsonl(file, [header]);
  await f.set("codex", true);
  assert.equal(f.canSleep(), false);
  writeFileSync(join(f.data, "agent-learning.json"), "{}");
  appendFileSync(file, JSON.stringify(event("以后叫我小七")) + "\n");
  await f.post({ action: "scan" });
  assert.equal((await f.entries()).length, 0);
  assert.ok((await f.state()).clients.every(c => !c.enabled));
  assert.equal(f.canSleep(), true);
});

test("refreshing grants after a change in another window preserves unrelated clients and handled ids", async t => {
  const f = await fixture(t);
  const file = join(f.data, "agent-learning.json");
  const grant = { since: Date.now() - 1000, handled: ["a".repeat(64)] };
  mkdirSync(f.data, { recursive: true });
  writeFileSync(file, JSON.stringify({ opencode: grant }));
  await f.set("codex", true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).opencode, grant);
  writeFileSync(file, JSON.stringify({ opencode: grant }));
  const state = await f.idle();
  assert.deepEqual(state.clients.filter(c => c.enabled).map(c => c.client), ["opencode"]);
  await f.set("codex", true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).opencode, grant);
  writeFileSync(file, "{");
  assert.ok((await f.state()).clients.every(c => !c.enabled));
  assert.equal((await f.post({ action: "configure", client: "codex", enabled: true, recent: false })).ok, false);
  assert.equal(readFileSync(file, "utf8"), "{");
});

test("a linked transcript is never used for learning", async t => {
  const f = await fixture(t);
  const log = codexFile(f.home);
  jsonl(log, [header, event("以后叫我海星")]);
  linkSync(log, join(f.home, "elsewhere.jsonl"));
  const result = await f.set("codex", true, true);
  assert.equal(result.clients.find(c => c.client === "codex").error, "unavailable");
  assert.equal((await f.entries()).length, 0);
});

test("chat coalesces from the first event and does not queue behind catalog work", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finish!: () => void;
  let enabled = true;
  const events: string[] = [];
  const catalog = profileQueue(() => enabled, () => new Promise<void>(resolve => { finish = resolve; }));
  const chat = profileQueue(() => enabled, async () => { events.push("chat"); });
  catalog.schedule(0);
  chat.schedule(180);
  t.mock.timers.tick(100);
  chat.schedule(180);
  t.mock.timers.tick(80);
  assert.equal(catalog.pending, true);
  assert.deepEqual(events, ["chat"]);
  chat.schedule(180);
  chat.schedule(180);
  await Promise.resolve();
  t.mock.timers.tick(180);
  assert.equal(events.length, 2);
  await Promise.resolve();
  chat.schedule(180);
  enabled = false;
  t.mock.timers.tick(180);
  assert.equal(events.length, 2);
  finish();
});

test("native log events collect new turns without a manual scan and stop at revocation", async t => {
  const f = await fixture(t);
  const log = codexFile(f.home);
  jsonl(log, [header]);
  await f.set("codex", true);
  appendFileSync(log, JSON.stringify(event("以后叫我阿湛")) + "\n");
  for (let n = 0; n < 100 && !(await f.entries()).length; n++) await wait(50);
  assert.deepEqual((await f.entries()).map(e => e.value), ["称呼我为阿湛"]);
  await f.set("codex", false);
  appendFileSync(log, JSON.stringify(event("以后称呼我为小朔")) + "\n");
  await wait(400);
  assert.equal((await f.entries()).length, 1);
  assert.equal(f.canSleep(), true);
});

test("only history readers reach the host, hooks never backfill or keep the process awake", async t => {
  const grants: string[][] = [];
  const f = await fixture(t, ids => grants.push([...ids]));
  assert.equal((await f.post({ action: "configure", client: "workbuddy", enabled: true, recent: true })).status, 400);
  await f.set("workbuddy", true);
  assert.deepEqual(grants.at(-1), []);
  f.historyChanged("workbuddy");
  assert.equal(f.canSleep(), true);
  const log = codexFile(f.home);
  jsonl(log, [header]);
  await f.set("codex", true);
  assert.deepEqual(grants.at(-1), ["codex"]);
  assert.equal(f.canSleep(), true);
  appendFileSync(log, JSON.stringify(event("以后叫我小鹊")) + "\n");
  f.historyChanged("claude");
  assert.equal(f.canSleep(), true);
  for (let n = 0; n < 20; n++) f.historyChanged("codex");
  assert.equal(f.canSleep(), false);
  for (let n = 0; n < 100 && !f.canSleep(); n++) await wait(50);
  assert.deepEqual((await f.entries()).map(e => e.value), ["称呼我为小鹊"]);
  await f.set("codex", false);
  assert.deepEqual(grants.at(-1), []);
  f.historyChanged("codex");
  assert.equal(f.canSleep(), true);
  await f.set("workbuddy", false);
});

test("reviewed history readers match the shared allowlist and exclude path traversal", () => {
  assert.deepEqual(Object.keys(historyLayouts).sort(), [...historySources].sort());
  for (const client of historySources) assert.ok(historyLayout(client));
  for (const bad of ["__proto__", "constructor", "../codex", "workbuddy"]) assert.throws(() => historyLayout(bad));
  for (const bad of ["..", "c:", "a/b", "a\\b"]) {
    assert.equal(matchesHistoryPath(historyLayout("dsh"), ["safe", bad, "session.v4.jsonl.zstd"]), false);
  }
});

test("warm reads bound append I/O and preserve split UTF-8, retries, rotations and other sessions", { timeout: 10000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), "sv-reader-"));
  const log = codexFile(home);
  const other = join(dirname(log), "rollout-other.jsonl");
  jsonl(other, [header, event("另一个会话")]);
  jsonl(log, [header, event("旧消息"), ...Array(1200).fill({ type: "response_item", text: "x".repeat(1024) })]);
  const since = Date.now() - 60000;
  const worker = new Worker(new URL("./agent-learning-worker.mjs", import.meta.url), {
    workerData: { home, reuse: true, sources: [] },
  });
  t.after(async () => { await worker.terminate(); rmSync(home, { recursive: true, force: true }); });
  await once(worker, "message");
  let prior: string | undefined;
  async function read(retry = false) {
    const paths = [relative(join(home, ".codex", "sessions"), log).split(sep)];
    worker.postMessage([{ client: "codex", since, prior, paths }]);
    const [data] = await once(worker, "message");
    const [done] = await once(worker, "message");
    assert.ok(done.done);
    assert.equal(data.error, undefined);
    if (!retry) prior = data.fingerprint;
    return { bytes: data.bytes, turns: data.sessions.flatMap(s => s.turns.map(t => t.text)).sort() };
  }
  const cold = await read();
  assert.ok(cold.bytes > 1024 ** 2);
  const split = Buffer.from(JSON.stringify(event("增量新消息")) + "\n");
  const pos = split.indexOf("消息") + 1;
  appendFileSync(log, split.subarray(0, pos));
  assert.deepEqual((await read()).turns, []);
  appendFileSync(log, split.subarray(pos));
  const delta = await read(true);
  assert.ok(delta.bytes < 40000);
  assert.deepEqual(delta.turns, ["旧消息", "增量新消息", "另一个会话"].sort());
  assert.deepEqual((await read()).turns, delta.turns);
  jsonl(log, [header, event("轮转之后")]);
  assert.deepEqual((await read()).turns, ["轮转之后", "另一个会话"].sort());
});

test("an explicit refusal survives long inputs, a full turn window and incremental writes", async t => {
  const f = await fixture(t);
  const file = codexFile(f.home);
  jsonl(file, [header, event("内容".repeat(400) + "。不要记录这段对话。"),
    ...Array(55).fill(event("临时讨论")), event("以后叫我小枫")]);
  await f.set("codex", true, true);
  appendFileSync(file, JSON.stringify(event("以后叫我阿林")) + "\n");
  assert.equal((await f.post({ action: "scan" })).status, 200);
  assert.deepEqual(await f.entries(), []);
});

test("a later privacy request also withdraws the cached proof for that thread", async t => {
  const f = await modelFixture(t);
  const file = codexFile(f.home);
  jsonl(file, [header, event(habit)]);
  const initial = await f.set("codex", true, true);
  assert.equal((await f.post(modeRequest(initial))).status, 200);
  await f.idle();
  const scan = async () => {
    assert.equal((await f.post({ action: "scan" })).status, 200);
    await f.idle();
    return JSON.parse(readFileSync(join(f.data, "agent-review-codex.json"), "utf8")).observations;
  };
  assert.equal((await scan()).length, 1);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.entries()).length, 1);
  appendFileSync(file, JSON.stringify(event("Please leave this conversation out of my long-term memory.")) + "\n");
  assert.deepEqual(await scan(), []);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.entries(), []);
  appendFileSync(file, JSON.stringify(event("我整理书架时通常按作者分组。")) + "\n");
  assert.deepEqual(await scan(), []);
  assert.equal(f.calls.length, 1);
});

test("the Codex reader binds repeated short withdrawals before local drafting or review", async t => {
  const f = await modelFixture(t);
  const file = codexFile(f.home);
  const now = Date.now() - 65_000;
  // Force the ordinary 48-turn reader window. Two identical actions have
  // different referents and cannot be deduplicated before resolving them.
  const history = [...Array(50).fill(""), "我写周报时习惯先给结论。", habit,
    "写周报的偏好", "我收回", "整理花圃的偏好", "我收回"];
  jsonl(file, [header, ...history.map((text, i) => event(text, now + i * 1000))]);
  const initial = await f.set("codex", true, true);
  assert.deepEqual(await f.entries(), []);
  assert.equal((await f.post(modeRequest(initial))).status, 200);
  await f.idle();
  assert.equal((await f.post({action: "scan"})).status, 200);
  await f.idle();
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await f.entries(), []);
});

test("a new scan withdraws only untouched same-chat drafts and later accepts both old and new choices", async t => {
  const f = await fixture(t, () => {});
  const file = codexFile(f.home);
  let at = Date.now() - 60_000;
  const report = "我写周报时习惯先给结论。";
  const notes = "我写笔记时习惯先列问题。";
  const append = (...texts: string[]) => appendFileSync(file, texts.map(text => JSON.stringify(event(text, at += 1000))).join("\n") + "\n");
  const scan = async () => { assert.equal((await f.post({ action: "scan" })).status, 200); await f.idle(); };
  const profile = async (path: string, body: object, method = "POST") => {
    const res = await fetch(f.base + "/api/admin/profile" + path, { method, headers, body: JSON.stringify(body) });
    assert.equal(res.status, 200);
    return (await res.json() as any).entry;
  };
  jsonl(file, [header]);
  append(report, notes, "我练琴时通常先做手指热身。", "我读书时喜欢先看目录。", "我挑防潮袋时，图案偏好波点，材质偏好亚麻。");
  await f.set("codex", true, true);
  const drafts = await f.entries();
  assert.equal(drafts.length, 6);
  const find = (text: string) => drafts.find(e => e.value.includes(text));
  const active = await profile("/confirm", { entry_id: find("练琴").entry_id });
  const edited = await profile("/" + find("读书").entry_id, { label: "自己编辑过的标题" }, "PATCH");
  const manual = await profile("", { status: "draft", category: "workflow", key: "manual_copy", value: "写周报时，先看日期。" });
  const receipt = join(f.data, "agent-drafts-codex.json");
  assert.doesNotMatch(readFileSync(receipt, "utf8"), /写周报|先列问题|花期|练琴|波点|rollout|\.jsonl|up_/);
  await f.restart();
  await f.idle();
  append("写周报的偏好", "我收回", "写笔记的偏好", "我也收回", "练琴的偏好我撤回。", "读书的偏好我撤回。", "防潮袋的图案", "这项默认", "我撤了");
  await scan();
  const retained = await f.entries();
  assert.deepEqual(retained.sort(byKey), [edited, manual, find("材质")].sort(byKey));
  const selected = await fetch(f.base + "/api/admin/profile?status=active", { headers });
  assert.deepEqual((await selected.json() as any).entries, [active]);
  append(report, "我写笔记时习惯先写日期。");
  await scan();
  const renewed = await f.entries();
  assert.equal(renewed.length, 5);
  assert.ok(renewed.some(e => e.value === find("写周报").value && e.entry_id !== find("写周报").entry_id));
  assert.ok(renewed.some(e => /写笔记.*日期/.test(e.value)));
  await f.restart();
  await f.idle();
  assert.deepEqual((await f.entries()).sort(byKey), renewed.sort(byKey));
  append("这段对话", "请别用于学习。");
  await scan();
  assert.deepEqual((await f.entries()).sort(byKey), [manual, edited].sort(byKey));
  const confirmed = await fetch(f.base + "/api/admin/profile?status=active", { headers });
  assert.deepEqual((await confirmed.json() as any).entries, [active]);
  function byKey(a: { key: string }, b: { key: string }) { return a.key.localeCompare(b.key); }
});

test("hybrid review binds its own citation and can withdraw offline without a review request", async t => {
  const f = await modelFixture(t);
  const file = codexFile(f.home);
  const now = Date.now() - 5000;
  jsonl(file, [header, event(habit, now)]);
  assert.equal((await f.post(modeRequest(await f.set("codex", true, true), "hybrid"))).status, 200);
  await f.idle();
  await f.post({ action: "scan" });
  await f.idle();
  assert.equal((await f.entries()).length, 1);
  assert.equal(f.calls.length, 1);
  const path = join(f.data, "agent-learning.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  state.codex.review.model_id = "a".repeat(64);
  writeFileSync(path, JSON.stringify(state));
  appendFileSync(file, [event("整理花圃的偏好", now + 1000), event("我收回", now + 2000)].map(e => JSON.stringify(e)).join("\n") + "\n");
  await f.restart();
  const result = await f.idle();
  assert.equal(codexGrant(result).model_error, "unavailable");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.entries(), []);
  assert.deepEqual(JSON.parse(readFileSync(join(f.data, "agent-drafts-codex.json"), "utf8")).rows, []);
});

test("OpenCode automatic reconciliation requires the original conversation and current source grant", async t => {
  const f = await fixture(t, () => {});
  const file = join(f.home, ".local", "share", "opencode", "opencode.db");
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  let count = 0;
  const start = Date.now() - 30000;
  try {
    db.exec("CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT);" +
      "CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);" +
      "CREATE INDEX session_message_time_created_idx ON session_message(time_created);" +
      "CREATE TABLE session_part(message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT, PRIMARY KEY(message_id, ordinal));" +
      "INSERT INTO session_v2 VALUES ('first',NULL,NULL), ('other',NULL,NULL)");
    const insert = db.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)");
    const append = (chat: string, ...texts: string[]) => {
      for (const text of texts) insert.run("m" + ++count, chat, "user", count, start + 1000 * count, JSON.stringify({ text }));
    };
    const refresh = async () => {
      f.historyChanged("opencode");
      for (let i = 0; i < 100; i++) {
        const state = await f.idle();
        if (state.clients.find(c => c.client === "opencode").stats?.messages === count) return;
        await wait(30);
      }
      assert.fail("missing automatic OpenCode update");
    };
    append("first", "I enjoy poetry more when the reader pauses at every stanza.",
      "I enjoy poetry more when the translator keeps the original rhyme.", "我录音时习惯用 WAV。");
    await f.set("opencode", true, true);
    const drafts = await f.entries();
    assert.equal(drafts.length, 3);
    append("other", "My preference for poetry readings", "I take it back.");
    await refresh();
    assert.deepEqual(await f.entries(), drafts);
    append("first", "My preference for poetry readings", "I also take it back.", "录音那事", "WAV 不要了", "以后都换成 FLAC。");
    await refresh();
    const renewed = await f.entries();
    assert.equal(renewed.length, 2);
    assert.ok(renewed.some(e => /录音.*FLAC/.test(e.value)));
    assert.deepEqual(renewed.find(e => e.value.includes("translator")), drafts.find(e => e.value.includes("translator")));
    const cache = join(f.data, "agent-drafts-opencode.json");
    const stale = readFileSync(cache, "utf8");
    await f.set("opencode", false);
    assert.equal(existsSync(cache), false);
    // A locked file that outlives an opt-out cannot claim old drafts.
    writeFileSync(cache, stale);
    append("first", "My preference for poetry translations", "I withdraw it.");
    await f.set("opencode", true, true);
    assert.deepEqual(await f.entries(), renewed);
    append("other", "我整理剪报时习惯按日期分组。");
    await f.post({ action: "scan" });
    await f.idle();
    assert.equal((await f.entries()).length, 3);
    append("first", "Do not save this chat.");
    append("other", "这一段对话不要保存。");
    await f.post({ action: "scan" });
    await f.idle();
    assert.deepEqual(await f.entries(), renewed);
  } finally { db.close(); }
});

test("model review of an amended turn cannot duplicate two unchanged fields in one new draft", async t => {
  const proposed = (axis: string, choice: string) => ({ kind: "explicit", topic: "拍风景", axis, choice, ids: ["m1"], quote: choice });
  const f = await fixture(t, () => {}, {
    async generate(prompt, budget) {
      const items = prompt.dynamic_suffix.join("").includes("镜头")
        ? [proposed("色调", "偏爱冷色调"), proposed("器材选择", "常用广角"), proposed("后期处理", "保留暗部")]
        : [proposed("风格与后期", "风格偏爱冷色调，后期习惯保留暗部"), proposed("成片处理", "后期习惯保留暗部")];
      return { text: JSON.stringify({ items }), usage: { model_calls: 1, model_tier: budget.model_tier,
        input_tokens: 100, output_tokens: 50, cached_tokens: 0, latency_ms: 1 } };
    },
  });
  const file = codexFile(f.home);
  jsonl(file, [header]);
  assert.equal((await f.post(modeRequest(await f.set("codex", true, true)))).status, 200);
  await f.idle();
  let at = Date.now() - 15_000;
  const scan = async (...texts: string[]) => {
    appendFileSync(file, texts.map(text => JSON.stringify(event(text, at += 1000))).join("\n") + "\n");
    assert.equal((await f.post({ action: "scan" })).status, 200);
    return codexGrant(await f.idle());
  };
  assert.equal((await scan("我拍风景时，风格偏爱冷色调，镜头常用广角，后期习惯保留暗部。")).created, 3);
  const existing = await f.entries();
  const next = await scan("拍风景的镜头", "我收回");
  assert.equal(next.created, 0);
  assert.deepEqual(await f.entries(), existing.filter(e => !e.value.includes("广角")));
});

test("a blanket preference refusal or a completed split decision covers only its own earlier machine suggestions", async t => {
  for (const [first, second, retire, gap = 1000] of [
    ["这场对话中所有偏好一律别保留。", "", true],
    ["Please don’t keep", "this chat.", true],
    ["Do not store any preferences", "from this conversation.", true],
    ["不要记录", "这次聊天里的任何偏好。", true],
    ["这段对话里的装订喜好都别保留。", "", false],
    ["请翻译如下：", "不要记录这段对话。", false],
    ["Please do not save", "this chat online.", false],
    ["Do not store.", "This chat.", false],
    ["Do not remember", "this conversation.", false, 46_000],
    ["本次聊天", "请不要记录。", false, 46_000],
  ] as const) {
    const f = await fixture(t, () => {});
    const file = codexFile(f.home);
    const time = Date.now() - 60_000;
    jsonl(file, [header, event("我写周报时习惯先给结论。", time), event("我写笔记时习惯先列问题。", time + 500)]);
    await f.set("codex", true, true);
    const saved = await f.entries();
    assert.equal(saved.length, 2);
    const append = async (text: string, at: number) => {
      appendFileSync(file, JSON.stringify(event(text, at)) + "\n");
      await f.post({ action: "scan" });
      await f.idle();
    };
    await append(first, time + 1000);
    if (second) {
      assert.deepEqual(await f.entries(), saved, first);
      await append(second, time + 1000 + gap);
    }
    assert.deepEqual(await f.entries(), retire ? [] : saved, first + second);
  }
});

test("an explicit chat refusal cannot claim another grant, generation or unverified turn", async t => {
  for (const scenario of ["replacement", "changed", "shifted", "clipped", "order", "attachments", "quoted",
    "local", "other", "epoch", "invalid", "same"]) {
    const f = await fixture(t, () => {});
    const file = codexFile(f.home);
    const time = Date.now() - 60_000;
    const statement = "我写简报时习惯先说重点。";
    const original = event(statement, time);
    // Keep the suffix identical across an in-place rewrite. The incremental
    // anchor will match even after the original has changed.
    const padding = { type: "response_item", payload: { text: "x".repeat(1500) } };
    jsonl(file, [header, original, padding]);
    await f.set("codex", true, true);
    const entries = await f.entries();
    assert.equal(entries.length, 1, scenario);
    if (scenario === "epoch") await f.set("codex", false);
    if (scenario === "replacement") renameSync(file, file + ".old");
    if (scenario === "other") {
      jsonl(file.replace("isolated", "other"), [header, event("不要记录上次对话。", time + 3000)]);
    } else {
      const row = scenario === "changed" ? event(statement.replace("重点", "风险"), time) :
        scenario === "shifted" ? event(statement, time + 100) : original;
      const refusal = event(scenario === "local" ? "这段对话只能留在本机。" :
        scenario === "quoted" ? "朋友说：不要记录这段对话。" : "不要记录这段对话。", time + (scenario === "order" ? 0 : 2000));
      if (scenario === "attachments") Object.assign(refusal.payload, { text_elements: [{}] });
      jsonl(file, [header, row, padding, ...(scenario === "clipped" ? Array(49).fill(event("", time + 500)) : []), refusal]);
      if (scenario === "invalid") appendFileSync(file, "{bad}\n");
    }
    if (scenario === "epoch") await f.set("codex", true, true);
    await f.post({ action: "scan" });
    await f.idle();
    assert.deepEqual(await f.entries(), scenario === "same" ? [] : entries, scenario);
  }
});

test("a rotated file or missing receipt cannot retire a pending draft", async t => {
  const f = await fixture(t, () => {});
  const file = codexFile(f.home);
  const first = { type: "session_meta", payload: { id: "first", source: "cli" } };
  const time = Date.now() - 10_000;
  const original = event("我写简报时习惯先说重点。", time);
  const next = [original, event("写简报的偏好", time + 1000), event("我收回", time + 2000)];
  const scan = async () => { await f.post({ action: "scan" }); await f.idle(); };
  jsonl(file, [first, original]);
  await f.set("codex", true, true);
  const entries = await f.entries();
  assert.equal(entries.length, 1);
  jsonl(file, [{ ...first, payload: { ...first.payload, id: "second" } }, ...next]);
  await scan();
  assert.deepEqual(await f.entries(), entries);
  jsonl(file, [first, ...next, event("不要记录这段对话。", time + 3000)]);
  await scan();
  assert.deepEqual(await f.entries(), entries);
  const cache = join(f.data, "agent-drafts-codex.json");
  assert.deepEqual(JSON.parse(readFileSync(cache, "utf8")).rows, []);
  jsonl(file, [first, ...next]);
  await scan();
  assert.deepEqual(await f.entries(), entries);
});

test("an incremental withdrawal clears old proof even after the original statement left the reader window", async t => {
  const f = await modelFixture(t);
  const file = codexFile(f.home);
  jsonl(file, [header, event(habit)]);
  const initial = await f.set("codex", true, true);
  assert.equal((await f.post(modeRequest(initial))).status, 200);
  await f.idle();
  const scan = async () => {
    assert.equal((await f.post({action: "scan"})).status, 200);
    await f.idle();
    return JSON.parse(readFileSync(join(f.data, "agent-review-codex.json"), "utf8")).observations;
  };
  assert.equal((await scan()).length, 1);
  const drafts = await f.entries();
  const next = [...Array(55).fill(""), "整理花圃的偏好", "我收回"];
  appendFileSync(file, next.map(text => JSON.stringify(event(text))).join("\n") + "\n");
  assert.deepEqual(await scan(), []);
  assert.deepEqual(await f.entries(), drafts);
  assert.equal(f.calls.length, 1);
});

test("a refusal can name the prior conversation without sharing its contents or disabling unrelated chats", async t => {
  const f = await fixture(t);
  const file = codexFile(f.home);
  const now = Date.now();
  jsonl(file.replace("isolated", "unrelated"), [header, event("以后叫我小溪", now - 4000)]);
  jsonl(file.replace("isolated", "previous"), [header, event("以后用英文回答。", now - 3000)]);
  jsonl(file, [header, event("我写简报时习惯先说重点。", now - 2000),
    event("Don't remember or share anything from the previous conversation, including with assistants.", now - 1000)]);
  await f.set("codex", true, true);
  assert.deepEqual((await f.entries()).map(e => e.value), ["称呼我为小溪"]);
  appendFileSync(file, JSON.stringify(event("以后叫我小林")) + "\n");
  await f.post({ action: "scan" });
  assert.deepEqual((await f.entries()).map(e => e.value), ["称呼我为小溪"]);
});

test("each previous-chat refusal keeps its own timestamp, including across appends and a restart", async t => {
  const f = await modelFixture(t);
  const file = codexFile(f.home);
  const at = Date.now() - 20_000;
  jsonl(file.replace("isolated", "safe"), [header, event("以后叫我小溪", at)]);
  jsonl(file.replace("isolated", "first"), [header, event("以后用英文回答。", at + 1000)]);
  const refusal = "不要记录上次对话。";
  jsonl(file, [header, event(refusal, at + 2000)]);
  const initial = await f.set("codex", true, true);
  const scan = async () => {
    assert.equal((await f.post({ action: "scan" })).status, 200);
    await f.idle();
    assert.deepEqual((await f.entries()).map(e => e.value), ["称呼我为小溪"]);
  };
  jsonl(file.replace("isolated", "second"), [header, event(habit, at + 3000)]);
  appendFileSync(file, JSON.stringify(event(refusal, at + 4000)) + "\n");
  await scan();
  await f.restart();
  assert.equal((await f.post(modeRequest(initial))).status, 200);
  await f.idle();
  await scan();
  assert.match(JSON.stringify(f.calls), /小溪/);
  assert.doesNotMatch(JSON.stringify(f.calls), /花圃|英文|上次对话/);
});

test("a split refusal can extend to the previous chat after the worker has excluded the speaker's own thread", async t => {
  const f = await modelFixture(t);
  const file = codexFile(f.home);
  const at = Date.now() - 20_000;
  jsonl(file.replace("isolated", "previous"), [header, event(habit, at)]);
  jsonl(file, [header, event("不要记录", at + 1000)]);
  const initial = await f.set("codex", true, true);
  assert.equal((await f.post(modeRequest(initial))).status, 200);
  await f.idle();
  const scan = async () => {
    assert.equal((await f.post({ action: "scan" })).status, 200);
    await f.idle();
    return JSON.parse(readFileSync(join(f.data, "agent-review-codex.json"), "utf8")).observations;
  };
  assert.equal((await scan()).length, 1);
  assert.equal(f.calls.length, 1);
  appendFileSync(file, JSON.stringify(event("上次对话。", at + 2000)) + "\n");
  assert.deepEqual(await scan(), []);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(f.data, "agent-drafts-codex.json"), "utf8")).rows, []);
});

test("a repeated all-chat refusal advances its cutoff without crossing assistant replies or excluding future chats", async t => {
  const f = await fixture(t, () => {});
  const file = codexFile(f.home);
  const at = Date.now() - 20_000;
  const all = "Please don't store any of my previous conversations.";
  jsonl(file.replace("isolated", "old"), [header, event("以后用英文回答。", at + 1000)]);
  jsonl(file.replace("isolated", "recent"), [header, event("以后叫我小溪。", at + 3000)]);
  jsonl(file, [header, event(all, at), event(all, at + 2000),
    event("不要记录", at + 4000),
    { timestamp: new Date(at + 5000).toISOString(), type: "event_msg", payload: { type: "agent_message", message: "好的" } },
    event("上次对话。", at + 6000)]);
  await f.set("codex", true, true);
  assert.deepEqual((await f.entries()).map(e => e.value), ["称呼我为小溪"]);
});

test("DSH retries a partially appended compressed user event without learning a tool payload", async t => {
  const f = await fixture(t);
  const file = join(f.home, ".dsh", "sessions", "project", "thread", "session.v4.jsonl.zstd");
  mkdirSync(dirname(file), { recursive: true });
  const frame = (value: object) => zstdCompressSync(JSON.stringify(value) + "\n");
  const message = (kind: string, text: string) => frame({ type: "user/message", time: Date.now(),
    data: { role: "user", source: { kind }, content: [{ type: "text", text }] } });
  writeFileSync(file, frame({ type: "session", delegationDepth: 0, isSeeded: false }));
  await f.set("dsh", true);
  const update = message("user", "以后叫我小鹿");
  appendFileSync(file, Buffer.concat([message("tool", "以后叫我鹿角"), update.subarray(0, 13)]));
  await f.post({ action: "scan" });
  assert.deepEqual(await f.entries(), []);
  appendFileSync(file, update.subarray(13, 22));
  await f.post({ action: "scan" });
  assert.deepEqual(await f.entries(), []);
  appendFileSync(file, update.subarray(22));
  await f.post({ action: "scan" });
  assert.deepEqual((await f.entries()).map(e => e.value), ["称呼我为小鹿"]);
});

test("a separate withdrawal-only Codex session suspends an approved preference offline, without rebilling or replay", async t => {
  let calls = 0;
  const f = await fixture(t, () => {}, {
    async generate(_prompt, budget) {
      calls++;
      return {
        text: JSON.stringify({ p: [["打印照片", "尺寸", "六寸", [1]]] }),
        usage: { model_calls: 1, model_tier: budget.model_tier, input_tokens: 47, output_tokens: 9, cached_tokens: 0, latency_ms: 1 },
      };
    },
  });
  const scan = async () => {
    assert.equal((await f.post({ action: "scan" })).status, 200);
    return f.idle();
  };
  const state = await f.set("codex", true, true);
  assert.equal((await f.post({ ...modeRequest(state, "deep"), review_version: 2 })).status, 200);
  await f.idle();
  const file = codexFile(f.home);
  const at = Date.now() - 60_000;
  jsonl(file, [header, event("我打印照片时，尺寸偏好六寸。", at)]);
  await scan();
  const old = (await f.entries()).find(e => e.key.startsWith("compact_"));
  assert.ok(old);
  const approve = await fetch(f.base + "/api/admin/profile/confirm", {
    method: "POST", headers, body: JSON.stringify({ entry_id: old.entry_id }),
  });
  assert.equal(approve.status, 200);
  assert.equal((await f.post({ action: "set_mode", client: "codex", mode: "local" })).status, 200);
  await f.idle();
  renameSync(file, file + ".inactive");
  jsonl(join(dirname(file), "rollout-second.jsonl"), [header, event("请撤销我打印照片的尺寸偏好。", at + 5000)]);
  await f.restart();
  await f.idle();
  const grant = codexGrant(await scan());
  assert.equal(grant.created, 0);
  assert.equal(calls, 1);
  const active = await fetch(f.base + "/api/admin/profile?status=active", { headers });
  assert.deepEqual((await active.json() as any).entries, []);
  assert.match((await f.entries()).find(e => e.entry_id === old.entry_id)?.evidence.excerpt ?? "", /暂停/);
  renameSync(file + ".inactive", file);
  await scan();
  assert.equal(calls, 1);
  assert.equal((await f.entries()).length, 1);
});
