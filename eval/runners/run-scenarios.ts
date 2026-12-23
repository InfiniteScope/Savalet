/** Local-only, synthetic scenario discovery and retrieval. No personal data or chat model. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { loadOwnerProfileContext } from "@savalet/orchestrator";
import { buildContextBrief } from "../../apps/mcp-server/src/index.ts";
import { createUserProfileService } from "../../packages/profile-user/src/index.ts";

// Each row pairs two paraphrases with a different task. No signals from this
// test set are supplied to the miner or the matcher.
const check = process.argv.includes("--holdout");
const cases = check ? [
  ["手冲咖啡", "滤杯冲出来总是发苦，该怎么调整研磨度？", "浅烘的豆子要用多少度的水萃取？", "红茶应该泡几分钟？"],
  ["自行车维修", "变速器拨不到最小飞轮怎么办？", "骑车的时候链条总是掉，如何排查？", "登山鞋的鞋带老是松怎么办？"],
  ["新生儿护理", "小宝宝喝完奶总吐，要怎么拍嗝？", "刚出生十天的孩子脐带还没有掉，洗澡时要注意什么？", "两岁小孩的绘本怎么选？"],
  ["水彩画", "想让颜料在纸上晕开，湿画法应该怎么控制水量？", "透明叠色时底色被笔蹭掉了怎么办？", "毛笔写行书如何才有力度？"],
  ["法语学习", "怎么区分 passé composé 和 imparfait？", "bonjour 的鼻化元音要怎样发音？", "英语的现在完成时怎么用？"],
  ["露营", "雨夜在山里扎帐篷要准备什么？", "睡袋和防潮垫要怎么选？", "去酒店住两晚一般要带什么？"],
] as const : [
  ["家庭园艺", "阳台上种的番茄叶子发黄，还能救吗？", "兰花要多久浇一次水？", "列一下番茄炒蛋的用料。"],
  ["面包烘焙", "揉好的面团一直发不起来怎么办？", "吐司出炉后为什么会塌腰？", "早餐怎么搭配营养更均衡？"],
  ["街头摄影", "夜晚扫街时快门和感光度怎么调？", "在人来人往的小巷怎样拍出有故事感的照片？", "城市道路上骑车有哪些礼仪？"],
  ["长跑训练", "半马前一周应该怎么减量？", "五公里配速一直提不上去，怎么练？", "自由泳怎样才能换气更顺畅？"],
  ["求职面试", "HR 问离职原因时该怎么说？", "明天要和招聘经理聊薪资，我该准备什么？", "怎么跟房东商量房租？"],
  ["古典吉他", "练大横按时食指总按不实怎么办？", "尼龙弦断了该怎么换？", "钢琴左手伴奏怎么练？"],
] as const;
const testRoot = join(import.meta.dirname, "../../artifacts/tests");
await mkdir(testRoot, { recursive: true });
const root = await mkdtemp(join(testRoot, "savalet-scenes-"));
try {
  const ctx: RequestContext = {
    viewer: { user_id: "example", role: "owner", visible_scopes: ["global", "ws:notes"] },
    location: { kind: "local" }, request_id: "scenario-eval", session_id: "sample",
    received_at: new Date().toISOString(), message: "",
  };
  const profile = createUserProfileService({ storage_path: join(root, "sample.json") });
  const ipc = createMockSavaletdClient();
  await profile.synthesizeFromKnowledge!(ctx, [{
    workspace_id: "notes", workspace_name: "资料夹", visibility: "ws:notes", file_count: cases.length * 2, excerpts: [],
    sample_files: cases.flatMap(([label]) => ["一", "二"].map(n => ({ rel_path: label + "/" + n + ".md", mime: "text/markdown" }))),
  }], { conversations: cases.map(([label], n) => ({
    session_id: "source-" + n, title: "", turns: [{ role: "user", text: "我最近在学习" + label + "。" }],
  })) });
  const suggestions = await profile.listScenarios!(ctx);
  const markers = new Map<string, string>();
  for (const [label] of cases) {
    const proposal = suggestions.find(s => s.suggestion && s.label === label);
    if (!proposal) throw Error("Expected a suggestion for " + label + ", got " + suggestions.map(s => s.label));
    await profile.manageScenario!(ctx, { action: "accept", scope: proposal.scope });
    const marker = "示例偏好" + markers.size;
    markers.set(label, marker);
    await profile.upsertEntry(ctx, { user_id: "example", category: "communication", key: "format", scope: proposal.scope,
      origin: "explicit", value: marker, excerpt: "示例", source_session_id: "settings" });
  }

  const local = { model: "qwen3-embedding:0.6b", url: "http://127.0.0.1:11434/api/embed", timeout_ms: 1500 };
  // Exclude a cold start from latency. Refuse to report vector results if unavailable.
  const ready = await fetch(local.url, { method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: local.model, input: ["预热"] }), signal: AbortSignal.timeout(15000) });
  if (!ready.ok || !(await ready.json()).embeddings?.[0]?.length) throw Error("Missing local embedding model");
  const inputs = cases.flatMap(([label, a, b, c]) => [
    { message: label + "有什么注意事项？", expected: label, group: "literal" },
    { message: a, expected: label, group: "paraphrase" }, { message: b, expected: label, group: "paraphrase" },
    { message: c, expected: "", group: "nearby" },
    { message: "不考虑" + label + "，帮我写请假条。", expected: "", group: "veto" },
  ]);
  const identify = (text: string) => [...markers].filter(([, marker]) => text.includes(marker)).map(([label]) => label).join(",");
  const rows: Array<typeof inputs[number] & {
    enabled: boolean; chat: string; brief: string; correct: boolean; chatMs: number; briefMs: number;
  }> = [];
  for (const enabled of [false, true]) for (const { message, expected, group } of inputs) {
    const started = performance.now();
    const warnings: string[] = [];
    const prompt = await loadOwnerProfileContext({ ...ctx, message }, {
      ipc, userProfile: profile, profile_embedding: enabled ? local : null,
    }, warnings);
    if (warnings.length) throw Error(warnings.join(","));
    const chat = identify([...prompt.core_prefix, ...prompt.domain_suffix].join("\n"));
    const middle = performance.now();
    const external = await buildContextBrief({
      ipc, profile_user: profile, user_id: "example", allowed_scopes: ctx.viewer.visible_scopes,
      profile_embedding: enabled ? local : null,
    }, { query: message });
    const brief = identify(external.user_profile_markdown ?? "");
    rows.push({ enabled, group, expected, message, chat, brief, correct: chat === expected && brief === expected,
      chatMs: middle - started, briefMs: performance.now() - middle });
  }
  console.table(rows.filter(r => r.enabled && !r.correct));
  console.table([false, true].flatMap(enabled => [...new Set(inputs.map(r => r.group))].map(group => {
    const set = rows.filter(r => r.enabled === enabled && r.group === group);
    const median = (key: "chatMs" | "briefMs") => set.map(r => r[key]).sort((a, b) => a - b)[Math.floor(set.length / 2)]!.toFixed(1);
    return { enabled, group, count: set.length, bothCorrect: set.filter(r => r.correct).length,
      disagree: set.filter(r => r.brief !== r.chat).length, chatP50ms: median("chatMs"), mcpP50ms: median("briefMs") };
  })));
} finally {
  await rm(root, { recursive: true, force: true });
}
