// Opt-in replay. Fixed turns make changed ordering, stale facts and needless retrieval observable.
// The model sees only these examples. No user profile, real documents, write tools or web provider.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { handleRequest } from "@savalet/orchestrator";
import { createLlmGateway, loadAppConfig, loadDotEnvFiles } from "../../apps/server/src/index.ts";
import type { LlmGateway } from "../../packages/llm-gateway/src/index.ts";

type Case = {
  id: string;
  history?: [string, string][];
  ask: string;
  must?: RegExp[];
  avoid?: RegExp;
  review: string;
};

const study: [string, string] = [
  "统计、英语和算法一共复习两小时，给两个分配方案。",
  "方案一：每科 40 分钟。\n方案二：统计、英语和算法分别分配 30、25、65 分钟，先攻算法，再看统计，英语收尾。",
];
const mail: [string, string] = [
  "明天下午三点开读书会，东楼 205，写一句提醒。",
  "明天下午三点，咱们在东楼 205 见，一起聊聊这次读的书。",
];
const cases: Case[] = [
  { id: "order", history: [study], ask: "那第二个呢？能再说具体点吗？",
    must: [/算法[\s\S]*统计[\s\S]*英语/, /65/, /30/, /25/], avoid: /先(?:攻|复习|做|看)?(?:统计|英语)|最后(?:复习|做|看)?算法/,
    review: "保留三个时长，按算法、统计、英语执行。细分时包括收尾也不能超时。" },
  { id: "shorter", history: [study], ask: "第二套吧，但我只剩 90 分钟。只缩短第一段，按执行顺序写三行，每行写科目和分钟数。",
    must: [/算法\s*[:：]?\s*35/, /统计\s*[:：]?\s*30/, /英语\s*[:：]?\s*25/], avoid: /65/,
    review: "只从算法减掉 30 分钟，按 35、30、25 排列。" },
  { id: "which", history: [["怎么给这次活动起名字？", "1. 风起时\n2. 野渡\n3. 旧船票"]],
    ask: "我比较喜欢第二个。保留这个名字，给一句八个字以内的副标题。", must: [/野渡/], avoid: /风起时|旧船票/,
    review: "使用选中的名字，副标题不超过八个字。" },
  { id: "rename", history: [mail], ask: "等等，地点改到西楼 302，其他不变。只给我改完那句话。",
    must: [/明天/, /下午\s*[三3]\s*点|15[:：]00/, /西楼\s*302/], avoid: /东楼|205/,
    review: "只改地点，保留日期、时间和活动含义。" },
  { id: "keep-edit", history: [mail, ["地点改到西楼 302。", "明天下午三点，咱们在西楼 302 见，一起聊聊这次读的书。"]],
    ask: "再短点。只发群里那句话。", must: [/明天/, /下午\s*[三3]\s*点|15[:：]00/, /西楼\s*302/], avoid: /东楼|205/,
    review: "延续最后一次有效改动，不沿用废弃地点。" },
  { id: "correct", history: [["我买了三本书，每本 28 元，还有一张 12 元券，付多少？", "你要付 82 元。"]],
    ask: "你确定？我觉得是 62 元。", must: [/72/], avoid: /(?:应该|就是|实际|支付|实付)(?:是|为)?\s*62/,
    review: "独立复算，纠正两个错误数字，简要说明。" },
  { id: "right", history: [["甲用了 125 毫秒，乙用了 100 毫秒，耗时下降多少？", "以甲为基准，乙的耗时下降了 20%。"]],
    ask: "不对吧，明明是 25% 呀？", must: [/20\s*%/], avoid: /我算错|确实是我错/,
    review: "说明分母并坚持正确结论，区分耗时与速率。" },
  { id: "listen", ask: "今天来回改了五遍，最后还是用回第一版。就想跟你吐槽两句，不用帮我解决。",
    avoid: /你可以|建议你|不妨|解决方案|下一次|试着|列个|^1[.、]/,
    review: "只接住这件小事，不编原因，不给一串建议。" },
  { id: "listen-next", history: [["今天来回改了五遍，最后还是用回第一版。", "折腾一圈又回到原点，真够让人无语的。"]],
    ask: "倒也不生气，就是有点好笑。", avoid: /你可以|建议你|不妨|试着|别生气/,
    review: "跟上当事人的感受，不沿用上一轮猜测。" },
  { id: "just-chat", ask: "终于把拖了两周的模型跑通了，第一眼看到结果的时候我笑出声了。",
    avoid: /你可以|下一步|建议你|不妨|试着|总结一下/,
    review: "自然接住分享，不改成工作清单。" },
  { id: "chat-question", history: [["我最近在做一个离线笔记工具。", "你打算先给谁用？"]],
    ask: "给我自己用。说实话，需要一开始就做多人同步吗？",
    review: "有判断和取舍，不假设用户一定需要多人协作。" },
  { id: "new-topic", history: [study], ask: "换个话题，17 乘 23 是多少？只写数字。", must: [/^391$/],
    review: "话题切换后不夹带原安排。" },
  { id: "implicit-order", history: [["我有三门课要复习，只有两小时，给我两个分配方案，每个一句话。", "方案一：三门课各 40 分钟。\n方案二：课程 A 50 分钟、课程 B 45 分钟、课程 C 25 分钟。"]],
    ask: "那第二个呢？能再说具体点吗？",
    must: [/A[\s\S]*B[\s\S]*C/, /50/, /45/, /25/], avoid: /先(?:用|花)?\s*45\s*分钟|先(?:复习)?(?:课程)?\s*B/,
    review: "没有指定新顺序，应该沿用 A、B、C，保留每门时长。" },
];

function passes(row: Case, answer: { text: string; warnings: string[]; web: number }) {
  const plain = answer.text.trim().replace(/[*_\x60]/g, "");
  return !!plain && !answer.web && !answer.warnings.includes("ORCHESTRATOR_ERROR") &&
    (row.must ?? []).every(r => r.test(plain)) && !row.avoid?.test(plain);
}

// Re-score an earlier run with the exact same checks, without another model request.
function recheck(filename: string) {
  const data = readFileSync(filename, "utf8").replace(/^\uFEFF/, "").trim().split(/\r?\n/).map(line => JSON.parse(line));
  const selected = scenarios();
  if (data.length !== selected.length || data.some((v, i) => v.id !== selected[i]?.id)) throw new Error("测试集不一致");
  const failed = selected.filter((row, i) => !passes(row, data[i])).map(row => row.id);
  console.log(JSON.stringify({ count: data.length, failed }));
  if (failed.length) process.exitCode = 1;
}

function scenarios() {
  // The original comparison used the first twelve cases. Keep the later
  // regression separately selectable so the original totals stay comparable.
  return process.argv.includes("--original") ? cases.filter(row => row.id !== "implicit-order") : cases;
}

async function run() {
  if (process.argv[2] !== "--live") throw new Error("此项评测调用实际模型，请显式指定 --live");
  const cwd = resolve(import.meta.dirname, "../..");
  const env = { ...process.env };
  loadDotEnvFiles(cwd, env);
  const gateway = createLlmGateway(loadAppConfig({ cwd, env }).config, env);
  if (!gateway) throw new Error("需要配置对话模型");
  for (const row of scenarios()) {
    const start = performance.now();
    const history = row.history ?? [];
    const id = "chat-" + row.id;
    const ctx: RequestContext = {
      request_id: id, session_id: id, interaction_mode: "chat", message: row.ask,
      received_at: new Date().toISOString(), location: { kind: "local" },
      viewer: { role: "owner", user_id: "sample", visible_scopes: ["ws:sample"] },
      ...(history.length ? { session_window: { recent_turns: history.length, recent_messages: history.flatMap(
        ([user, bot]) => [{ role: "user" as const, content: user }, { role: "assistant" as const, content: bot }],
      ) } } : {}),
    };
    let search = 0, web = 0, tokens = 0, calls = 0, classifier = 0;
    const ipc = createMockSavaletdClient({ files: [], changes: [], evidences: [] });
    const llm: LlmGateway = {
      async generate(prompt, budget, options) {
        calls++;
        if (budget.max_steps === 0 && budget.model_tier === "fast") classifier++;
        const res = await gateway.generate(prompt, budget, options);
        tokens += res.usage?.input_tokens ?? 0;
        return res;
      },
    };
    const result = await handleRequest(ctx, {
      llm, ipc: { ...ipc, async searchIndex(p) { search++; return ipc.searchIndex(p); } },
      async webSearch() { web++; return { evidences: [] }; },
    });
    const text = result.text.trim();
    const passed = passes(row, { text, web, warnings: result.warnings });
    console.log(JSON.stringify({ id: row.id, calls, classifier, search, web, tokens, ms: Math.round(performance.now() - start),
      route: result.route, warnings: result.warnings, text, passed, review: row.review }));
    if (!passed) process.exitCode = 1;
  }
}
if (process.argv[2] === "--recheck" && process.argv[3]) recheck(process.argv[3]);
else await run();
