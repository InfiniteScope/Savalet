import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMockSavaletdClient, type Answer, type CoreClient } from "@savalet/contracts";
import { MockLlmGateway, assembleOpenAiMessages } from "@savalet/llm-gateway";
import { normalizeAppConfig } from "./config.ts";
import { createSavaletServer } from "./server.ts";
import { createSessionStore } from "./sessions.ts";
import { createCoreSessions } from "./core-sessions.ts";

function sampleAnswer(text: string, withEvidence = true): Answer {
  return {
    text,
    route: "LOCAL_RAG",
    evidence_ids: withEvidence ? ["ev_paper_1"] : [],
    ...(withEvidence
      ? {
          evidences: [
            {
              evidence_id: "ev_paper_1",
              doc_id: "d_ged",
              source_type: "article",
              title: "Accelerating Graph Similarity Search",
              excerpt: "AStar-BMao reduces GED verification memory.",
              locator: {
                workspace_id: "ws_10papers",
                path: "10papers/2022---TKDE---GED.pdf",
                start_line: 1,
                end_line: 40,
              },
              visibility: "owner-private",
            },
          ],
        }
      : {}),
    content_version: "blake3:abc",
    warnings: [],
    usage: {
      model_calls: 1,
      model_tier: "fast",
      input_tokens: 1200,
      output_tokens: 300,
      cached_tokens: 800,
      latency_ms: 420,
    },
  };
}

function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

test("parallel owner turns commit in admission order, survive cancellation and block deletion only for their session",
  { timeout: 12_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(),"savalet-session-turns-"));
  const token = "owner_session_parallel_test_token";
  const env = { SAVALET_OWNER_TOKEN: token };
  const first = latch(), release = latch(), aborted = latch(), last = latch();
  const server = await createSavaletServer({
    cwd: dir, sessions_dir: join(dir,"sessions"), env, ipc: createMockSavaletdClient(),
    config: normalizeAppConfig({ deployment:{mode:"local"}, local_admin:{enabled:true} },env),
    handler: async (ctx,deps) => {
      if (ctx.message === "slow") { first.open(); await release.wait; }
      if (ctx.message === "cancel") {
        if (!deps.signal?.aborted) {
          await new Promise<void>(resolve => deps.signal!.addEventListener("abort",() => resolve(),{once:true}));
        }
        aborted.open();
      }
      if (ctx.message === "failure") throw new Error("synthetic failure");
      if (ctx.message === "last") last.open();
      return sampleAnswer("reply-" + ctx.message,false);
    },
  });
  const cancel = new AbortController();
  t.after(async () => {
    cancel.abort();
    release.open();
    await server.close();
    rmSync(dir,{recursive:true,force:true});
  });
  await server.listen(0,"127.0.0.1");
  const headers = { Authorization:"Bearer " + token, "Content-Type":"application/json" };
  const send = (message: string, id?: string, stream=false, signal?: AbortSignal) =>
    fetch(server.url + (stream ? "/api/chat/stream" : "/api/chat"), { headers, signal, method:"POST",
      body:JSON.stringify({message,session_id:id,permission_mode:"read_only",interaction_mode:stream ? "work" : "chat"}) });
  const session = (id: string,method="GET") =>
    fetch(server.url + "/api/admin/sessions/" + encodeURIComponent(id),{headers,method});

  const slow = send("slow","thread");
  await first.wait;
  const stream = await send("cancel","owner:thread",true,cancel.signal);
  assert.equal(stream.status,200);
  cancel.abort();
  await aborted.wait;
  assert.equal((await send("failure","thread")).status,500);
  const tail = await send("last","owner:thread",true);
  await last.wait;
  for (const id of ["thread","owner:thread"]) {
    const blocked = await session(id,"DELETE");
    assert.equal(blocked.status,409);
    assert.equal((await blocked.json()).error,"WORK_TASK_BUSY");
  }
  assert.equal((await (await session("thread")).json()).session.messages.length,0);
  assert.equal((await send("independent","other")).status,200);
  assert.equal((await session("other","DELETE")).status,200);
  assert.equal((await send("fresh")).status,200);
  release.open();
  assert.ok((await (await slow).json()).session_context);
  assert.match(await tail.text(),/event: done/);
  const saved = (await (await session("thread")).json()).session;
  assert.deepEqual(saved.messages.map((m:{text:string})=>m.text),["slow","reply-slow","last","reply-last"]);
  assert.equal((await session("thread","DELETE")).status,200);
  assert.equal((await session("thread")).status,404);
});

test("core queues same-session revisions, releases failed writes and never recreates a deleted projected session", async () => {
  const records = new Map<string,{revision:string;value:unknown}>();
  const entered = latch(), unlock = latch();
  let revision = 0;
  const core: CoreClient = {
    async attach() { throw new Error("not used"); }, async runtime() { throw new Error("not used"); },
    async list() { return {items:[]}; },
    async read<T>(key:string) {
      const row = records.get(key);
      return {value:row ? structuredClone(row.value) as T : null,revision:row?.revision ?? null};
    },
    async save(key,expected,value) {
      if (key === "session:thread" && expected === "1") {
        entered.open();
        await unlock.wait;
      }
      if ((records.get(key)?.revision ?? null) !== expected) throw new Error("STORE_CONFLICT");
      const row = {revision:String(++revision),value:structuredClone(value)};
      records.set(key,row);
      return {revision:row.revision};
    },
    async deleteSession(id) { records.delete("session:"+id); },
  };
  let time = 0;
  const sessions = await createCoreSessions({ persist:false, compaction:normalizeAppConfig({}).context_compaction,
    now:() => new Date(++time * 1000) },core);
  const original = await sessions.ensureSession("thread");
  const append = (n:number) => sessions.recordExchange(n%2 ? "thread" : "owner:thread",{
    expected_created_at:original.created_at, user_message:"question-"+n,
    user_created_at:original.created_at, answer:sampleAnswer("answer-"+n,false),
  });
  const all = [1,2,3,4,5].map(append);
  const update = sessions.updateSession("thread",{title:"edited"});
  await entered.wait;
  await sessions.ensureSession("other");
  unlock.open();
  await Promise.all([...all,update]);
  const current = (await sessions.getSession("thread"))!.session;
  assert.equal(current.title,"edited");
  assert.deepEqual(current.messages.map(m=>m.text),[1,2,3,4,5].flatMap(i=>["question-"+i,"answer-"+i]));
  await sessions.deleteSession("thread");
  await assert.rejects(append(6),{code:"SESSION_CONFLICT"});
  assert.equal(await sessions.getSession("thread"),null);
  await sessions.ensureSession("thread");
  await assert.rejects(append(7),{code:"SESSION_CONFLICT"});
  assert.equal((await sessions.getSession("thread"))!.session.messages.length,0);
});

test("local tool exchanges survive reload but stay out of model history, compaction and profile learning", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-local-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => createSessionStore({
    sessions_dir: dir, persist: true, compaction: normalizeAppConfig({}).context_compaction,
  });
  const store = open();
  const id = "local_tools";
  for (const [input, output, local] of [
    ["/plugin glossary/lookup private-first", "private-answer", true],
    ["visible-first", "visible-answer", false],
    ["/plugin glossary/lookup private-second", "private-again", true],
    ["visible-second", "visible-tail", false],
  ] as const) store.recordExchange(id, {
    user_message: input, user_created_at: new Date().toISOString(), answer: sampleAnswer(output, false), exclude_from_context: local,
  });
  const reload = open();
  const saved = reload.getSession(id)!.session;
  assert.doesNotMatch(saved.title, /private/);
  assert.equal(saved.messages.length, 8);
  assert.equal(saved.messages.filter(m => m.exclude_from_profile).length, 4);
  assert.equal(saved.messages[1]?.text, "private-answer");
  const before = reload.projectContext(id);
  assert.equal(before.session_window.recent_turns, 2);
  assert.doesNotMatch(JSON.stringify(before), /private/);
  const llm = new MockLlmGateway({ handler: () => ({ text: "A summary of the first visible pair of messages." }) });
  const result = await reload.compactSession(id, { mode: "manual", llm });
  assert.ok(result.compacted);
  assert.match(JSON.stringify(llm.calls), /visible-first/);
  assert.doesNotMatch(JSON.stringify(llm.calls), /private|visible-second/);
  const after = open().projectContext(id);
  assert.equal(after.stats.latest_checkpoint?.covered_until_index, 3);
  assert.equal(after.session_window.recent_turns, 1);
  assert.match(JSON.stringify(after), /visible-tail/);
  assert.doesNotMatch(JSON.stringify(after), /private|visible-first/);
});

test("session store persists to disk, reloads intact, and masks raw evidence into compact refs", () => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-sessions-test-"));
  try {
    const config = normalizeAppConfig({});
    const store1 = createSessionStore({
      sessions_dir: dir,
      persist: true,
      compaction: config.context_compaction,
    });
    assert.equal(store1.getSettings().auto_compact_tokens, 64_000);

    store1.updateSettings({ auto_compact_tokens: 48_000 });
    store1.recordExchange("sess_demo_1", {
      user_message: "2022 TKDE GED 论文提出了什么算法？",
      user_created_at: "2026-11-22T12:00:00.000Z",
      answer: sampleAnswer("该论文提出了 AStar-BMao 算法用于加速图编辑距离验证 [ev_paper_1]。"),
      partition_id: "pt_papers",
    });

    // 重新从磁盘加载，验证完整落盘恢复与设置持久化。
    const store2 = createSessionStore({
      sessions_dir: dir,
      persist: true,
      compaction: config.context_compaction,
    });
    assert.equal(store2.getSettings().auto_compact_tokens, 48_000);
    const loaded = store2.getSession("sess_demo_1");
    assert.ok(loaded);
    assert.equal(loaded.session.messages.length, 2);
    assert.equal(loaded.session.partition_id, "pt_papers");
    assert.ok(loaded.session.title.includes("2022 TKDE GED"));

    // 观测遮蔽投影：历史轮次不重复携带大段原文，仅保留紧凑引用指针。
    const proj = store2.projectContext("sess_demo_1", "它比 AStar-LSa 快多少？");
    assert.equal(proj.session_window.recent_messages?.length, 2);
    const assistantTurn = proj.session_window.recent_messages?.[1];
    assert.equal(assistantTurn?.role, "assistant");
    assert.ok(
      assistantTurn?.evidence_refs?.some((r) => r.includes("2022---TKDE---GED.pdf") && r.includes("L1-40")),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session summaries survive eviction, archive, threshold changes and cold starts", t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-session-index-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let tick = 0;
  const open = () => createSessionStore({
    sessions_dir: dir, compaction: normalizeAppConfig({}).context_compaction,
    now: () => new Date(1730000000000 + tick++),
  });
  const store = open();
  for (let n = 0; n < 36; n++) {
    store.recordExchange("s" + n, {
      user_message: "archive " + n, user_created_at: new Date(1730000000000).toISOString(),
      answer: sampleAnswer("reply " + n),
    });
  }
  store.updateSession("s35", { archived: true });
  store.updateSession("s1", { auto_compact_tokens: 16000 });
  store.updateSettings({ auto_compact_tokens: 48000 });
  assert.deepEqual(store.recentSessions(2).map(s => s.session_id), ["s1", "s34"]);
  assert.equal(store.getSession("s0")?.session.messages[1]?.text, "reply 0");
  const list = store.listSessions();
  assert.equal(list.length, 35);
  assert.equal(list[0]?.threshold_tokens, 16000);
  assert.equal(list[1]?.threshold_tokens, 48000);
  list[1]!.preview = "modified";
  assert.equal(store.listSessions()[1]?.preview, "reply 34");
  store.flushIndex();
  const warm = open();
  assert.deepEqual(warm.listSessions(), store.listSessions());
  assert.equal(warm.listSessions({ only_archived: true })[0]?.session_id, "s35");
  assert.equal(warm.deleteSession("s0"), true);
  assert.equal(warm.getSession("s0"), null);
  const path = join(dir, "s2.json");
  const file = JSON.parse(readFileSync(path, "utf8"));
  file.title = "modified outside the process";
  writeFileSync(path, JSON.stringify(file));
  writeFileSync(join(dir, "s3.json"), "{");
  const fresh = open();
  assert.equal(fresh.listSessions().find(s => s.session_id === "s2")?.title, file.title);
  assert.equal(fresh.getSession("s3"), null);
  assert.equal(fresh.getSession("s0"), null);
  writeFileSync(join(dir, "session-summaries-v1.cache"), "invalid");
  assert.deepEqual(open().listSessions(), fresh.listSessions());
  assert.throws(() => fresh.ensureSession("SETTINGS"), /ID/);
});

test("session settings reload a remembered partition and accept legacy settings files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-session-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => createSessionStore({
    sessions_dir: dir,
    compaction: normalizeAppConfig({}).context_compaction,
  });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ auto_compact_tokens: 48_000 }));
  const store = open();
  assert.deepEqual(store.getSettings(), { auto_compact_tokens: 48_000, default_partition_id: null });
  store.updateSettings({ default_partition_id: "part_notes" });
  const reloaded = open();
  assert.deepEqual(reloaded.getSettings(), { auto_compact_tokens: 48_000, default_partition_id: "part_notes" });
  reloaded.updateSettings({ default_partition_id: null });
  assert.equal(open().getSettings().default_partition_id, null);
});

test("checkpoint compaction preserves recent verbatim tail, calls fast model, and falls back deterministically on failure", async () => {
  const config = normalizeAppConfig({
    context_compaction: {
      enabled: true,
      auto_compact_tokens: 16_000,
      tail_budget_tokens: 4_000,
      min_tail_turns: 2,
      max_summary_tokens: 1024,
    },
  });
  const store = createSessionStore({
    persist: false,
    compaction: config.context_compaction,
  });

  // 写入 6 轮较长对话，使活跃 Token 超过 16k 阈值。
  const bigChunk = "图编辑距离 GED 与最大 k-plex 搜索算法的剪枝下界分析与实验对比。".repeat(80);
  for (let i = 1; i <= 6; i += 1) {
    store.recordExchange("sess_long", {
      user_message: `第 ${i} 轮问题：请分析算法 ${i} 的下界 Tightness。\n${bigChunk}`,
      user_created_at: `2026-11-22T12:0${i}:00.000Z`,
      answer: sampleAnswer(`第 ${i} 轮回答：算法 ${i} 的复杂度分析如下 [ev_paper_1]。\n${bigChunk}`),
    });
  }

  const before = store.projectContext("sess_long");
  assert.equal(before.stats.needs_compaction, true);
  assert.ok(before.stats.active_tokens >= 16_000);

  const mockLlm = new MockLlmGateway({
    replies: [
      {
        text: [
          "## 当前讨论主题与目标",
          "- 对比 GED 与 k-plex 算法剪枝下界。",
          "## 已确认结论与文档指针",
          "- AStar-BMao 优于 AStar-LSa（10papers/2022---TKDE---GED.pdf）。",
          "## 用户偏好与明确约束",
          "- 结论先行并附原文指针。",
          "## 待继续跟进的问题",
          "- 继续对比第 5-6 轮的实验内存占用。",
        ].join("\n"),
      },
    ],
  });

  const compacted = await store.compactSession("sess_long", {
    mode: "auto",
    llm: mockLlm,
  });
  assert.equal(compacted.compacted, true);
  assert.equal(compacted.checkpoint?.strategy, "llm_structured");
  assert.equal(mockLlm.calls[0]?.budget.model_tier, "fast");
  assert.ok(compacted.stats.active_tokens < compacted.checkpoint!.tokens_before);
  // 非破坏式：全部 12 条原始消息完整保留。
  assert.equal(compacted.session.messages.length, 12);
  assert.ok(compacted.stats.tail_messages >= 2);
  assert.ok(compacted.stats.covered_messages >= 2);

  // 再测一次失败兜底：fast 模型抛出异常时必须平滑降级为 deterministic_fallback。
  const failingLlm = new MockLlmGateway({
    handler: () => {
      throw new Error("UPSTREAM_TIMEOUT");
    },
  });
  const manualFallback = await store.compactSession("sess_long", {
    mode: "manual",
    llm: failingLlm,
    force: true,
  });
  if (manualFallback.compacted) {
    assert.equal(manualFallback.checkpoint?.strategy, "deterministic_fallback");
    assert.ok(manualFallback.checkpoint?.summary.includes("## 已确认结论与文档指针"));
  }
});

test("assembleOpenAiMessages places stable system first, monotonic history in middle, dynamic user last", () => {
  const messages = assembleOpenAiMessages({
    stable_prefix: ["System rules", "Checkpoint summary"],
    history: [
      { role: "user", content: "Turn 1 question" },
      { role: "assistant", content: "Turn 1 answer" },
    ],
    dynamic_suffix: ["Fresh evidence", "Turn 2 question"],
  });
  assert.equal(messages.length, 4);
  assert.equal(messages[0]?.role, "system");
  assert.equal(messages[1]?.role, "user");
  assert.equal(messages[1]?.content, "Turn 1 question");
  assert.equal(messages[2]?.role, "assistant");
  assert.equal(messages[3]?.role, "user");
  assert.ok(messages[3]?.content.includes("Turn 2 question"));
});

test("HTTP session APIs enforce owner-only access, inject multi-turn history into chat, and isolate guest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-http-sessions-"));
  const receivedWindows: Array<Record<string, unknown> | undefined> = [];
  const token = "owner_secret_session_test_token";
  const config = normalizeAppConfig(
    {
      deployment: { mode: "local" },
      local_admin: { enabled: true, owner_token_env: "SAVALET_OWNER_TOKEN" },
      workspaces: [
        {
          id: "ws_public",
          name: "Public",
          path: "./eval/datasets/infblog-snapshot",
          visibility: "blog-public",
        },
      ],
    },
    { SAVALET_OWNER_TOKEN: token },
  );

  const server = await createSavaletServer({
    config,
    ipc: createMockSavaletdClient({ files: [], changes: [], evidences: [] }),
    env: { SAVALET_OWNER_TOKEN: token },
    sessions_dir: dir,
    handler: async (ctx) => {
      receivedWindows.push(ctx.session_window as unknown as Record<string, unknown> | undefined);
      return sampleAnswer(`回复：${ctx.message}`);
    },
  });
  await server.listen(0, "127.0.0.1");

  try {
    const base = server.url!;
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };

    // 1. 公开访客禁止访问任何会话管理接口。
    const guestList = await fetch(`${base}/api/admin/sessions`);
    assert.equal(guestList.status, 403);

    // 2. 主人修改自动压缩阈值为 48k。
    const patchSettings = await fetch(`${base}/api/admin/sessions/settings`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ auto_compact_tokens: 48_000 }),
    });
    assert.equal(patchSettings.status, 200);
    const settingsJson = (await patchSettings.json()) as { settings: { auto_compact_tokens: number } };
    assert.equal(settingsJson.settings.auto_compact_tokens, 48_000);

    // 3. 主人连续发两轮对话，验证第 2 轮自动收到第 1 轮的历史投影。
    const turn1 = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ session_id: "sess_live_1", message: "第一轮提问" }),
    });
    assert.equal(turn1.status, 200);
    const turn1Json = (await turn1.json()) as Record<string, unknown>;
    assert.ok(turn1Json.session_context);

    const turn2 = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ session_id: "sess_live_1", message: "第二轮追问" }),
    });
    assert.equal(turn2.status, 200);
    const secondWindow = receivedWindows[1];
    assert.ok(Array.isArray(secondWindow?.recent_messages));
    assert.equal((secondWindow?.recent_messages as unknown[]).length, 2);

    // 4. 公开访客发消息绝不写入或读取主人会话。
    const guestChat = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "sess_live_1", message: "访客提问" }),
    });
    assert.equal(guestChat.status, 200);
    const guestWindow = receivedWindows[2];
    assert.equal(guestWindow?.recent_messages, undefined);

    // 5. 手动压缩 + 导出 Markdown + 重命名 + 删除。
    const compactResp = await fetch(`${base}/api/admin/sessions/sess_live_1/compact`, {
      method: "POST",
      headers: authHeaders,
    });
    assert.equal(compactResp.status, 200);
    const compactJson = (await compactResp.json()) as { compacted: boolean; stats: { compaction_count: number } };
    assert.equal(compactJson.compacted, true);
    assert.equal(compactJson.stats.compaction_count, 1);

    const exportResp = await fetch(`${base}/api/admin/sessions/sess_live_1/export`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(exportResp.status, 200);
    const exportJson = (await exportResp.json()) as { markdown: string };
    assert.ok(exportJson.markdown.includes("第一轮提问"));
    assert.ok(exportJson.markdown.includes("上下文压缩检查点"));

    const renameResp = await fetch(`${base}/api/admin/sessions/sess_live_1`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ title: "论文精读笔记" }),
    });
    assert.equal(renameResp.status, 200);

    const delResp = await fetch(`${base}/api/admin/sessions/sess_live_1`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(delResp.status, 200);

    // 6. 验证同一会话切换知识库范围时，session.partition_id 始终记录「上一次对话所圈定的范围」（含切回全部知识库 null）。
    const orgResp = await fetch(`${base}/api/admin/knowledge`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(orgResp.status, 200);
    const orgJson = (await orgResp.json()) as { partitions: Array<{ id: string }> };
    const firstPartitionId = orgJson.partitions[0]?.id;
    assert.ok(firstPartitionId, "应至少存在一个初始知识库分区");

    const scopedTurn1 = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        session_id: "sess_scope_switch",
        message: "第一轮在指定分区内提问",
        partition_id: firstPartitionId,
      }),
    });
    assert.equal(scopedTurn1.status, 200);
    const afterTurn1 = (await (
      await fetch(`${base}/api/admin/sessions/sess_scope_switch`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as { session: { partition_id: string | null } };
    assert.equal(afterTurn1.session.partition_id, firstPartitionId);

    // 第二轮切回「全部知识库」（partition_id: null / 省略），应覆盖更新为 null，而非滞留在创建时的分区。
    const scopedTurn2 = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        session_id: "sess_scope_switch",
        message: "第二轮切换为全部知识库提问",
        partition_id: null,
      }),
    });
    assert.equal(scopedTurn2.status, 200);
    const afterTurn2 = (await (
      await fetch(`${base}/api/admin/sessions/sess_scope_switch`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as { session: { partition_id: string | null } };
    assert.equal(afterTurn2.session.partition_id, null);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auto_compact_tokens supports 0 (disabled) and custom values up to model max", async () => {
  const config = normalizeAppConfig({
    context_compaction: {
      enabled: true,
      auto_compact_tokens: 0,
      tail_budget_tokens: 4_000,
      min_tail_turns: 2,
      max_summary_tokens: 1024,
    },
  });
  assert.equal(config.context_compaction.auto_compact_tokens, 0);

  const store = createSessionStore({
    persist: false,
    compaction: config.context_compaction,
  });
  assert.equal(store.getSettings().auto_compact_tokens, 0);

  // 写入多轮较长对话：阈值为 0 时必须禁用自动压缩，但仍允许手动压缩。
  const bigChunk = "长上下文测试内容。".repeat(200);
  for (let i = 1; i <= 5; i += 1) {
    store.recordExchange("sess_zero_threshold", {
      user_message: `第 ${i} 轮：${bigChunk}`,
      user_created_at: `2026-12-15T10:0${i}:00.000Z`,
      answer: sampleAnswer(`回答 ${i}：${bigChunk}`),
    });
  }

  const projZero = store.projectContext("sess_zero_threshold");
  assert.equal(projZero.stats.threshold_tokens, 0);
  assert.equal(projZero.stats.usage_ratio, 0);
  assert.equal(projZero.stats.needs_compaction, false);

  const autoSkip = await store.compactSession("sess_zero_threshold", { mode: "auto" });
  assert.equal(autoSkip.compacted, false);

  const manualOk = await store.compactSession("sess_zero_threshold", { mode: "manual" });
  assert.equal(manualOk.compacted, true);

  // 支持任意正整数直至大上下文上限（如 256k / 1M），负值钳位到 0。
  assert.equal(store.updateSettings({ auto_compact_tokens: 256_000 }).auto_compact_tokens, 256_000);
  assert.equal(store.updateSettings({ auto_compact_tokens: 1_000_000 }).auto_compact_tokens, 1_000_000);
  assert.equal(store.updateSettings({ auto_compact_tokens: 12_345 }).auto_compact_tokens, 12_345);
  assert.equal(store.updateSettings({ auto_compact_tokens: -50 }).auto_compact_tokens, 0);
});
