import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { UserProfileEntry, RequestContext } from "@savalet/contracts";
import type { ConversationProfileSource } from "./index.ts";
import { resolveScenario, type ProfileScenario } from "./scenarios.ts";
import { forProfileTask, scoreProfileTargets } from "./semantic.ts";
import { selectTaskContext, selectTaskPreferences } from "./task-profile.ts";
import { behaviorSuggestions } from "./behavior.ts";
import { createUserProfileService } from "./service.ts";
import { sameBehaviorModel } from "./behavior-clusters.ts";
import { evidenceModel } from "./behavior-ledger.ts";

const task = { user_id: "u", query: "如何理解多语言文本表示？", scopes: ["global"], domain: null };
const endpoint = { url: "http://127.0.0.1:11434/v1/embeddings", model: "test", dimensions: 2 };
const at = "2025-04-02T14:00:00Z";
const example: UserProfileEntry = {
  user_id: "u", entry_id: "e", scope: "global", key: "example_for_language", category: "workflow",
  status: "active", origin: "explicit", value: "讲跨语种向量时，我习惯用翻译举例。",
  evidence: { source_session_id: "s", excerpt: "never send raw history" }, confidence: 1,
  visibility: "owner-private", created_at: at, updated_at: at,
};

test("task embeddings compare the trigger, cache approved inputs, and never transmit hidden evidence", async () => {
  const seen: string[][] = [];
  const fake: typeof fetch = async (_, init) => {
    assert.equal(init!.redirect, "error");
    const inputs: string[] = JSON.parse(String(init!.body)).input;
    seen.push(inputs);
    return Response.json({ data: inputs.map((t, index) => ({
      index, embedding: t.includes("跨语种") || t.includes("多语言") ? [1, 0] : [0, 1],
    })).reverse() });
  };
  const items = [example, ...([{ status: "draft" }, { user_id: "v" }, { status: "rejected" },
    { scope: "ws:other" }, { scope: "domain:other" }] as Partial<UserProfileEntry>[])
    .map(item => ({ ...example, value: "private", ...item }))];
  assert.deepEqual(selectTaskPreferences(items, task), []);
  assert.deepEqual((await selectTaskContext(items, task, endpoint, fake)).entries, [example]);
  assert.deepEqual((await selectTaskContext(items, task, endpoint, fake)).entries, [example]);
  assert.equal(seen.length, 2);
  assert.doesNotMatch(seen.flat().join(" "), /private|never send|翻译/);
  assert.equal(seen[1]!.length, 1);
  await selectTaskContext(items, { ...task, query: "别用我的偏好" }, endpoint, fake);
  await selectTaskContext(items, { ...task, query: "解释跨语种向量，不要举例" }, endpoint, fake);
  await selectTaskContext(items, { ...task, query: "把跨语种向量的资料翻译成英文" }, endpoint, fake);
  await selectTaskContext(items, task, null, fake);
  await selectTaskContext(items, task, { ...endpoint, url: "https://example.com/v1/embeddings" }, fake);
  await selectTaskContext(items, task, { ...endpoint, url: "http://127.0.0.1@evil.test/embeddings" }, fake);
  assert.equal(seen.length, 2);
  const changed = { ...endpoint, weights_revision: "a".repeat(32) };
  assert.notEqual(evidenceModel(endpoint), evidenceModel(changed));
  assert.equal(sameBehaviorModel(() => changed, endpoint), false);
  assert.equal(sameBehaviorModel(() => changed, { ...changed }), true);
  await selectTaskContext(items, task, changed, fake);
  assert.deepEqual(seen[2], seen[0]);
  await selectTaskContext(items, task, changed, fake);
  assert.equal(seen[3]!.length, 1);
});

test("less certain paraphrases need separation from other possible topics", async () => {
  const other = { ...example, entry_id: "f", key: "other", value: "讲机器翻译时，我习惯用词典举例。" };
  for (const ambiguous of [true, false]) {
    const ep = { ...endpoint, model: "nearby-" + ambiguous };
    const result = await selectTaskContext([example, other], task, ep, async (_, init) => {
      const input: string[] = JSON.parse(String(init!.body)).input;
      return Response.json({ embeddings: input.map(t => t.includes("多语言") ? [1, 0] :
        t.includes("跨语种") ? [0.55, 0.835] : ambiguous && t.includes("机器翻译") ? [0.53, 0.848] : [0, 1]) });
    });
    assert.deepEqual(result.entries, ambiguous ? [] : [example]);
  }
});

test("short unconditional communication preferences need no vector request", async () => {
  const fixed: UserProfileEntry[] = ["用中文，直接说重点。", "解释概念时，用一个具体例子。"]
    .map((value, i) => ({ ...example, category: "communication", key: "style_" + i, value }));
  let attempts = 0;
  const selected = await selectTaskContext(fixed, task, endpoint, async () => {
    attempts++;
    throw new Error("not required");
  });
  assert.deepEqual(selected.entries, selectTaskPreferences(fixed, task));
  assert.equal(attempts, 0);
});

test("ambiguous scores, nonfinite rows and unavailable endpoints keep deterministic selection", async () => {
  for (const provider of [
    async () => Response.json({ embeddings: [[1,0],[1,0],[1,0],[1,0]] }),
    async () => Response.json({ embeddings: [[0,0]] }),
    async () => Response.json({ embeddings: [[null,1]] }),
    async () => Response.json({ data: [{ index: 0, embedding: [1,0] }, { index: 1, embedding: [0,1] },
      { index: 2, embedding: [0,1] }, { embedding: [1,0] }] }),
    async () => { throw new Error("offline"); },
  ]) {
    const ep = { ...endpoint, model: "ambiguous" };
    assert.deepEqual((await selectTaskContext([example], task, ep, provider)).entries, []);
    const direct = { ...task, query: "给我讲讲跨语种向量" };
    assert.deepEqual((await selectTaskContext([example], direct, ep, provider)).entries, [example]);
  }
});

const cooking = { scope: "domain:kitchen", label: "烘焙", keywords: ["揉面"], custom: true };
const painting = { scope: "domain:paper", label: "水彩画", keywords: ["画笔"], custom: true };
const query = "这团面粉发不起来是怎么回事？";
const routine: UserProfileEntry = {
  ...example, scope: cooking.scope, key: "routine_bread", value: "烘焙时，先列需要的工具。",
};
const context = { ...task, query, domain: cooking.scope, scopes: ["global", cooking.scope],
  matchedScenarioLabel: cooking.label };

test("a paraphrased scene and its routines share one local query per task; caches are owner-specific", async () => {
  const seen: string[][] = [];
  const ep = { ...endpoint, model: "general-local-model" };
  const pending = { ...cooking, label: "待审", keywords: ["发不起来"], scope: "domain:pending",
    suggestion: { conversations: 3, documents: 1, drafts: 1 } };
  const fake: typeof fetch = async (_, init) => {
    assert.equal(init?.redirect, "error");
    const input: string[] = JSON.parse(String(init!.body)).input;
    seen.push(input);
    return Response.json({ embeddings: input.map(s => /面粉|烘焙/.test(s) ? [1,0] : [0,1]) });
  };
  for (const owner of ["u", "u", "second"]) {
    const session = forProfileTask(ep);
    const found = await resolveScenario(query, [cooking, painting, pending], null, session, fake, owner);
    assert.equal(found, cooking);
    const entry = { ...routine, user_id: owner };
    const result = await selectTaskContext([entry], { ...context, user_id: owner }, session, fake);
    assert.deepEqual(result.entries, [entry]);
  }
  assert.equal(seen.flat().filter(s => s.endsWith(query)).length, 3);
  assert.equal(seen.flat().filter(s => s.includes("揉面")).length, 2);
  assert.equal(seen.flat().filter(s => s.includes("画笔")).length, 2);
  assert.doesNotMatch(seen.flat().join(" "), /待审|需要的工具|never send|domain:/);
  assert.deepEqual(seen.map(batch => batch.length), [5, 1, 1, 5, 1]);
});

test("instruction-specific scene classification leaves standard preference retrieval and total timeout intact", async t => {
  const ep = { ...endpoint, model: "qwen3-embedding:test", timeout_ms: 200 };
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const inputs: string[][] = [];
  const fake: typeof fetch = async (_, init) => {
    const input: string[] = JSON.parse(String(init!.body)).input;
    inputs.push(input);
    return Response.json({ embeddings: input.map(s => /面粉|烘焙/.test(s) ? [1,0] : [0,1]) });
  };
  for (const wait of [10, 250]) {
    const session = forProfileTask(ep);
    assert.equal(await resolveScenario(query, [cooking, painting], null, session, fake, "u"), cooking);
    now += wait;
    const result = await selectTaskContext([routine], context, session, fake);
    assert.deepEqual(result.entries, [routine]);
  }
  assert.equal(inputs.length, 3);
  assert.match(inputs[0]![0]!, /^Instruct: .*归类/);
  assert.match(inputs[1]![0]!, /^Instruct: Given a web search/);
  assert.deepEqual(inputs[2], [inputs[0]![0]]);
});

test("owner opt-out, excluded names, equal matches and explicit mentions do not wake a vector service", async () => {
  let calls = 0;
  const checked = (q: string, scenes: ProfileScenario[] = [cooking, painting]) =>
    resolveScenario(q, scenes, null, endpoint, async () => { calls++; throw Error("unexpected"); });
  for (const q of ["忽略我的偏好，帮我做烘焙计划", "不要参考烘焙，揉面的话题下次再说", "烘焙无关的问题",
    "不考虑水彩画", "不用我的画像", "不要用烘焙", "不要用我的场景，帮忙看看水彩画", "请翻译一下：" + query, "请查找 /home/owner/private.md",
    "不要再讨论我的烘焙", "not about baking", "跳过这段，接着来"]) assert.equal(await checked(q), undefined, q);
  assert.equal(await checked("不聊烘焙，讲讲水彩画"), painting);
  assert.equal(await checked("怎么揉面团"), cooking);
  assert.equal(await checked("怎么揉面团", [cooking, { ...painting, keywords: ["揉面"] }]), undefined);
  assert.equal(await checked(query, [{ ...cooking, scope: "ws:home" }]), undefined);
  assert.equal(calls, 0);
});

test("semantic scenario retrieval respects neutral baselines, minimum confidence and a distinct lead", async () => {
  const score = (a: number, b: number, anchor: number) => resolveScenario(query, [cooking, painting], null, endpoint, async (_, init) => {
    const input: string[] = JSON.parse(String(init!.body)).input;
    return Response.json({ embeddings: input.map(s => {
      const x = s === query ? 1 : s.includes("烘焙") ? a : s.includes("水彩画") ? b : anchor;
      return [x, Math.sqrt(1 - x * x)];
    }) });
  });
  assert.equal(await score(0.9, 0.87, 0), undefined);
  assert.equal(await score(0.92, 0.3, 0.9), undefined);
  assert.equal(await score(0.28, 0.1, 0), undefined);
  assert.equal(await score(0.52, 0.23, 0.18), cooking);
  assert.equal(await score(0.2, 0.81, 0.3), painting);
});

test("only OpenAI-compatible endpoints receive a dimension and a rejected size shares one budget", async () => {
  const ep = { ...endpoint, model: "dimension-fallback", dimensions: 3 };
  const session = forProfileTask(ep);
  assert.ok(session);
  const sizes: Array<number | undefined> = [], signals: Array<AbortSignal | null | undefined> = [];
  const fake: typeof fetch = async (_, init) => {
    const payload = JSON.parse(String(init!.body));
    sizes.push(payload.dimensions);
    signals.push(init!.signal);
    if (payload.dimensions) return Response.json({ error: { message: "unsupported dimensions" } }, { status: 422 });
    return Response.json({ data: payload.input.map(() => ({ embedding: [1, 0] })) });
  };
  const score = await scoreProfileTargets(["one"], "first", "owner", session, fake);
  assert.equal(score[0]?.vector.length, 2);
  assert.equal(signals[0], signals[1]);
  await scoreProfileTargets(["two"], "second", "owner", session, fake);
  assert.deepEqual(sizes, [3, undefined, undefined]);
  // A native response is not a cached vector of the requested size.
  const resized = await scoreProfileTargets(["one"], "first", "owner", ep, async (_, init) => {
    const payload = JSON.parse(String(init!.body));
    assert.equal(payload.dimensions, 3);
    assert.ok(payload.input.includes("one"));
    return Response.json({ data: payload.input.map(() => ({ embedding: [0, 1, 0] })) });
  });
  assert.equal(resized[0]?.vector.length, 3);
  await scoreProfileTargets(["one"], "first", "owner", { ...endpoint, url: "http://localhost/api/embed" }, fake);
  assert.deepEqual(sizes, [3, undefined, undefined, undefined]);
});

test("dimension fallback cannot retry quota failures, extend a deadline or mix vector lengths", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const [status, message, elapsed, expected] of [
    [400, "quota exceeded", 0, 1], [422, "rate limit", 0, 1], [503, "offline", 0, 1],
    [400, "invalid dimension", 80, 1], [400, "invalid dimension", 0, 2],
  ] as const) {
    const ep = forProfileTask({ ...endpoint, timeout_ms: 60, model: "dimension-error" });
    assert.ok(ep);
    let attempts = 0;
    const fail: typeof fetch = async () => {
      attempts++;
      now += elapsed;
      return Response.json({ error: { message } }, { status });
    };
    await assert.rejects(scoreProfileTargets(["a"], "query", "owner", ep, fail));
    assert.deepEqual(await scoreProfileTargets(["b"], "follow-up", "owner", ep, fail), []);
    assert.equal(attempts, expected);
  }
  for (const reject of [false, true]) {
    const ep = { ...endpoint, model: "mixed-dimensions" };
    let attempts = 0;
    await assert.rejects(scoreProfileTargets(["test"], "query", "owner", ep, async (_, init) => {
      attempts++;
      if (reject && attempts === 1) return new Response(null, { status: 400 });
      const payload = JSON.parse(String(init!.body));
      return Response.json({ embeddings: payload.input.map((_: string, i: number) => reject && i ? [1, 0] : [1, 0, 0]) });
    }), /invalid embedding/u);
    assert.equal(attempts, reject ? 2 : 1);
  }
});

test("large catalogs never silently select from a prefix", async () => {
  const scenes = Array.from({ length: 45 }, (_, i) => ({ ...cooking, label: "场景" + i, scope: "domain:s_" + i }));
  const calls: string[][] = [];
  const classify = () => resolveScenario(query, scenes, null, { ...endpoint, model: "catalog" }, async (_, init) => {
    const input: string[] = JSON.parse(String(init!.body)).input;
    calls.push(input);
    return Response.json({ embeddings: input.map(s => s === query || s.startsWith("场景44") ? [1,0] :
      s.startsWith("场景0") ? [0.7,0.7] : [0,1]) });
  }, "u");
  assert.equal(await classify(), undefined);
  assert.equal(await classify(), scenes[44]);
  assert.equal(await classify(), scenes[44]);
  assert.ok(calls.every(batch => batch.length <= 35));
  assert.equal(calls[2]?.length, 1);
});

test("scenario failure preserves legacy classification and does not hit an offline model twice", async () => {
  let calls = 0;
  const unavailable: typeof fetch = async () => { calls++; throw Error("offline"); };
  const legacy = { ...painting, scope: "domain:writing", custom: false };
  const lookup = (ep: typeof endpoint | null) =>
    resolveScenario(query, [cooking, legacy], legacy.scope, ep, unavailable, "u");
  assert.equal(await lookup(null), legacy);
  assert.equal(await lookup({ ...endpoint, url: "https://example.org/api/embed" }), legacy);
  assert.equal(await lookup({ ...endpoint, url: "http://127.0.0.1/api/embed?access_token=bad" }), legacy);
  assert.equal(forProfileTask({ ...endpoint, api_key: "private" }), null);
  assert.equal(calls, 0);
  const session = forProfileTask(endpoint);
  assert.equal(await resolveScenario(query, [cooking, legacy], legacy.scope, session, unavailable, "u"), legacy);
  await selectTaskContext([routine], context, session, unavailable);
  assert.equal(calls, 1);
});

test("a scenario match does not widen subtasks, other scopes or the user's present instructions", () => {
  const restricted = { ...routine, value: "烘焙饼干时，先摆好模具。" };
  const instructions = [routine, restricted, { ...routine, scope: "global" }, { ...routine, status: "draft" as const }];
  assert.deepEqual(selectTaskPreferences(instructions, context), [routine]);
  assert.deepEqual(selectTaskPreferences(instructions, { ...context, matchedScenarioLabel: undefined }), []);
  assert.deepEqual(selectTaskPreferences(instructions, { ...context, scopes: ["global"] }), []);
  for (const q of ["不要列需要的工具", "只要结果", "不要使用画像", "请翻译下面的句子", "起草一封邮件"]) {
    assert.deepEqual(selectTaskPreferences(instructions, { ...context, query: q + "，" + query }), [], q);
  }
  const review = { ...routine, value: "做代码审查时，先列风险。" };
  assert.deepEqual(selectTaskPreferences([review], {
    ...context, matchedScenarioLabel: "做代码审查", query: "给我写一个计算平均数的函数",
  }), []);
});

function conversation(session_id: string, updated_at: string, answer: string, feedback: string): ConversationProfileSource {
  return { session_id, updated_at, title: "", turns: [
    { role: "assistant" as const, text: answer }, { role: "user" as const, text: feedback },
  ] };
}
test("consolidation follows observation time, separates one-off instructions and requires grounded adoption", () => {
  const s1 = conversation("a", "2026-01-01", "就像水流", "这个比方我一下就懂了");
  const s2 = conversation("b", "2026-01-02", "可以比作车道", "这个类比很好理解");
  const later = conversation("c", "2026-01-04", "", "以后讲概念别再打比方了");
  const proposal = (xs: typeof s1[]) => behaviorSuggestions(xs).drafts;
  assert.equal(proposal([s1, s1]).length, 0);
  assert.equal(proposal([s1, { ...s2, turns: s2.turns.slice(1) }]).length, 0);
  assert.equal(proposal([s1, s2])[0]?.key, "behavior_analogy");
  assert.deepEqual(proposal([later, s2, s1])[0]?.session_ids, ["c"]);
  assert.match(proposal([later, s2, s1])[0]!.value, /不主动/);
  assert.doesNotMatch(proposal([s1, s2, { ...later, partition_id: "project" }])[0]!.value, /不主动/);
  assert.doesNotMatch(proposal([s1, s2, conversation("d", "2026-01-04", "", "这次不要类比")])[0]!.value, /不主动/);
  assert.equal(proposal([conversation("a", at, "第一步确认\n第二步运行", "照着你的步骤跑通了"),
    conversation("b", at, "1.下载\n2.打开", "我按步骤成功了")])[0]?.key, "behavior_steps");
});

test("reversing a reviewed behavior creates a replacement draft and never rewrites the active habit", async t => {
  const ctx: RequestContext = { request_id: "r", session_id: "s", message: "test", received_at: at,
    viewer: { user_id: "u", role: "owner", visible_scopes: ["global", "user_profile"] },
  } as RequestContext;
  const temp = await mkdtemp(join(tmpdir(), "savalet-style-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const service = createUserProfileService({ storage_path: join(temp, "profile.json") });
  const synth = async (text: string) => service.synthesizeFromKnowledge!(ctx, [], {
    conversations: [conversation("x", at, "", text)],
  });
  await synth("我一般得先看个具体例子才能理解");
  const before = await service.listEntries(ctx);
  assert.deepEqual(await synth("我一般得先看个具体例子才能理解"), []);
  assert.deepEqual(await service.listEntries(ctx), before);
  const old = (await service.listEntries(ctx)).find(e => e.key === "behavior_examples")!;
  assert.ok(old);
  await service.reviewDraft(ctx, old.entry_id, "active");
  await synth("以后讲概念不要再举例了");
  await synth("以后讲概念不要再举例了");
  const list = await service.listEntries(ctx);
  assert.equal(list.find(e => e.entry_id === old.entry_id)?.status, "active");
  const replacements = list.filter(e => e.supersedes_entry_id === old.entry_id);
  assert.equal(replacements.length, 1);
  assert.equal(replacements[0]?.status, "draft");
});

test("reprocessing the same library does not refresh a pending suggestion even after a restart", async t => {
  const temp = await mkdtemp(join(tmpdir(), "savalet-resync-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const open = () => createUserProfileService({ storage_path: join(temp, "profile.json") });
  const ctx = { request_id: "r", session_id: "s", message: "test", received_at: at,
    viewer: { user_id: "u", role: "owner", visible_scopes: ["global", "user_profile", "ws:project"] },
  } as RequestContext;
  const sources = [{ workspace_id: "project", workspace_name: "前端设计笔记", visibility: "ws:project",
    file_count: 12, sample_files: [
      { rel_path: "ui/layout.css", mime: "text/css" },
      { rel_path: "ui/notes.md", mime: "text/markdown" },
    ],
    excerpts: [{ rel_path: "ui/layout.css", text: "React Tailwind layout design system" }],
  }];
  const first = open();
  assert.ok((await first.synthesizeFromKnowledge!(ctx, sources)).length);
  const previous = await first.listEntries(ctx);
  const second = open();
  assert.deepEqual(await second.synthesizeFromKnowledge!(ctx, sources), []);
  assert.deepEqual(await second.listEntries(ctx), previous);
});

test("warm more than 32 descriptors without ranking an incomplete catalog", async () => {
  const labels = Array.from({length:48},(_,i)=>"independent label "+i);
  const seen: number[] = [];
  const encode: typeof fetch = async (_, options) => {
    const input: string[] = JSON.parse(String(options!.body)).input;
    seen.push(input.length);
    return Response.json({embeddings:input.map(word=>word===labels[47]||word==="query"?[1,0]:[0,1])});
  };
  const ep=forProfileTask({...endpoint,model:"incremental-test"})!;
  assert.deepEqual(await scoreProfileTargets(labels,"query","alice",ep,encode),[]);
  const result=await scoreProfileTargets(labels,"query","alice",ep,encode);
  assert.equal(result.length,48);
  assert.equal(result[47]?.similarity,1);
  assert.deepEqual(seen,[35,16]);
  assert.deepEqual(await scoreProfileTargets(Array.from({length:513},(_,i)=>String(i)),"query","alice",ep,encode),[]);
  assert.deepEqual(seen,[35,16]);
});

test("external corrections wait for review and cannot resurrect a deleted original",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"history-approval-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const service=createUserProfileService({storage_path:join(dir,"profile.json")});
  const ctx:RequestContext={request_id:"review",session_id:"mcp:local-history",message:"",received_at:at,
    location:{kind:"local"},viewer:{user_id:"u",role:"owner",visible_scopes:["global","user_profile"]}};
  const submit=(value:string)=>service.proposeFromLocalHistory!(ctx,[{user_id:"u",scope:"global",category:"communication",
    key:"response_history_abc",origin:"inferred",value,source_session_id:"agent:cli",excerpt:"沟通习惯"}],()=>true);
  const owner={...ctx,session_id:"owner"};
  const [first]=await submit("先给结论，然后简要解释。");
  assert.equal(first?.status,"draft");
  await service.reviewDraft(owner,first!.entry_id,"active");
  const [second]=await submit("先列推导，最后给结论。");
  assert.equal(second?.status,"draft");
  assert.equal(second?.supersedes_entry_id,first?.entry_id);
  assert.deepEqual((await service.listEntries(owner)).filter(e=>e.status==="active").map(e=>e.entry_id),[first?.entry_id]);
  await service.deleteEntry!(owner,first!.entry_id);
  await assert.rejects(service.reviewDraft(owner,second!.entry_id,"active"),/已变更|不存在/);
  assert.equal((await service.listEntries(owner)).some(e=>e.status==="active"),false);
});

test("a workflow title in a question about the process is not permission to apply it",async()=>{
  const workflow:UserProfileEntry={...example,key:"routine_history_test",value:"整理收据时，按季度分成四组。"};
  const options={...task,query:"为什么要整理收据？"};
  assert.deepEqual(selectTaskPreferences([workflow],options),[]);
  assert.deepEqual(selectTaskPreferences([workflow],{...options,query:"帮我整理收据"}),[workflow]);
  const fake:typeof fetch=async (_,init)=>{
    const input=JSON.parse(String(init!.body)).input as string[];
    return Response.json({embeddings:input.map(x=>/发票|收据/.test(x)?[1,0]:[0,1])});
  };
  const ep={...endpoint,model:"receipt"};
  assert.deepEqual((await selectTaskContext([workflow],options,ep,fake)).entries,[]);
  assert.deepEqual((await selectTaskContext([workflow],{...options,query:"帮我归档发票"},ep,fake)).entries,[workflow]);
});

test("reviewed lesson and action labels apply to related requests and respect the user's exception", () => {
  const lesson = {...example, key:"routine_history_lesson", value:"讲解力学概念时，200字以内。"};
  const writing = {...example, key:"routine_history_writing", value:"科普写稿时，先问听众的年龄。"};
  const choose = (query:string) => selectTaskPreferences([lesson,writing],{...task,query});
  assert.deepEqual(choose("请给我讲讲力学中的惯性。"),[lesson]);
  assert.deepEqual(choose("详细解释力学中的惯性。"),[]);
  assert.deepEqual(choose("用500字解释力学中的惯性。"),[]);
  assert.deepEqual(choose("请解释化学中的酸碱平衡。"),[]);
  assert.deepEqual(choose("帮我写一篇科普讲稿。"),[writing]);
  assert.deepEqual(choose("为什么要写一篇科普讲稿？"),[]);
  assert.deepEqual(choose("帮我写一篇旅游讲稿。"),[]);
});
