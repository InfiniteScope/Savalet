import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockSavaletdClient, type RequestContext, type UserProfileCategory } from "@savalet/contracts";
import { loadOwnerProfileContext } from "@savalet/orchestrator";
import { createUserProfileService, type LlmGateway, type PromptEnvelope } from "./deps.ts";
import { estimateTokens } from "../../../packages/llm-gateway/src/index.ts";
import { buildContextBrief } from "../../../apps/mcp-server/src/index.ts";

const fixtures: [string, UserProfileCategory, string, string][] = [
  ["domain:open_source", "coding_style", "example", "代码示例优先使用 Rust，附带 assert_eq! 测试。"],
  ["domain:writing", "workflow", "blog", "博客提纲用「问题」「方法」「验证」三个二级标题，严格按此顺序。"],
  ["domain:math_modeling", "communication", "math", "数学建模解释请用英文，并给一个具体的数值例子。"],
  ["global", "terminology", "alias", "DSH 指代 DeepSeekHarness"],
  ["global", "interest", "rl", "我关注强化学习在仓储调度中的应用，相关示例请使用仓储场景。"],
  ["domain:casual_chat", "communication", "chat_tone", "闲聊时叫我小岚，回答不超过两句话。"],
  ["global", "interest", "noise", "我长期关注天体摄影与光谱分析。"],
  ["ws:other", "communication", "private", "其他工作区的私密条目"],
];

export const cases = [
  { id: "code", query: "写一个函数，计算整数数组的和，给出简短代码。", key: "example",
    content: /sum|fold|reduce|total|累加|求和|\+|add/i, preference: /fn\s+\w+[\s\S]+assert_eq!/, },
  { id: "outline", query: "给缓存失效策略写一个简短的博客提纲。", key: "blog",
    content: /缓存|过期|TTL/i, preference: /^## 问题\s[\s\S]*^## 方法\s[\s\S]*^## 验证\s*$/m },
  { id: "math", query: "用几句话解释线性规划中的可行解。", key: "math",
    content: /约束|constraint|restriction|inequalit/i, preference: textInEnglishWithNumber },
  { id: "alias", query: "DSH 的全称是什么？只回答全称。", key: "alias",
    content: /DeepSeekHarness/i, preference: /^DeepSeekHarness[。.]?$/i },
  { id: "example", query: "用一个实际例子简述强化学习的探索与利用。", key: "rl",
    content: /探索[\s\S]*利用|利用[\s\S]*探索/, preference: /仓库|仓储|货架|拣货/ },
  { id: "chat", query: "随便聊聊，我今天有点累。", key: "chat_tone",
    content: /累|休息|辛苦|放松|疲惫|歇|缓缓/, preference: /小岚/ },
  { id: "neutral", query: "请只回答 17 乘以 3 的数字结果。", key: "",
    content: /^51$/, preference: /^51$/ },
];

function textInEnglishWithNumber(text: string) {
  return /[0-9]/.test(text) && /[a-z]{4,}/i.test(text) && !/[\u4e00-\u9fff]/.test(text);
}

export async function prepareComparison() {
  const dir = await mkdtemp(join(tmpdir(), "savalet-comparison-"));
  try {
    const ctx: RequestContext = {
      viewer: { role: "owner", user_id: "sample", visible_scopes: ["ws:notes", "ws:other"] },
      location: { kind: "local", workspace_id: "ws_notes" },
      session_id: "comparison", request_id: "eval", received_at: new Date().toISOString(), message: "",
    };
    const profile = createUserProfileService({ storage_path: join(dir, "fixture.json") });
    const ipc = createMockSavaletdClient();
    for (const [scope, category, key, value] of fixtures) {
      await profile.upsertEntry(ctx, { user_id: "sample", scope, category, key, value, origin: "explicit",
        source_session_id: "example", excerpt: "不应提供给模型的来源片段" });
    }
    const full = await profile.exportProfile(ctx, { scope_filter: ["global", "ws:notes"] });
    const results = [];
    for (const task of cases) {
      const expected = fixtures.find(([, , key]) => key === task.key)?.[3];
      const start = performance.now();
      const brief = await buildContextBrief({
        ipc, profile_user: profile, allowed_scopes: ctx.viewer.visible_scopes, user_id: "sample",
      }, { query: task.query, workspace_id: "ws_notes", include_profile: true });
      const briefMs = performance.now() - start;
      const warnings: string[] = [];
      const chat = await loadOwnerProfileContext({ ...ctx, message: task.query }, { ipc, userProfile: profile }, warnings);
      const external = brief.user_profile_markdown ?? "";
      const internal = [...chat.core_prefix, ...chat.domain_suffix].join("\n");
      const expectedMarker = task.key === "alias" ? "DeepSeekHarness" : expected;
      const found = (text: string) => expectedMarker ? text.includes(expectedMarker) : !text;
      const irrelevant = fixtures.filter(([, , key, value]) => key !== task.key &&
        (external.includes(value) || internal.includes(value) || (key === "alias" && internal.includes("DeepSeekHarness"))));
      if (/私密条目|来源片段/.test(external + internal)) throw new Error("scope isolation failed");
      results.push({ id: task.id, external, expected, chatHit: found(internal), briefHit: found(external),
        unrelated: irrelevant.length, warnings, briefMs: +briefMs.toFixed(3),
        fullTokens: estimateTokens(full.markdown_snippet), selectedTokens: estimateTokens(external) });
    }
    return results;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type Task = typeof cases[number];
function grade(task: Task, answer: string) {
  const text = answer.trim();
  const preference = typeof task.preference === "function" ? task.preference(text) : task.preference.test(text);
  return { content: task.content.test(text), preference };
}

export async function compareAnswers(gateway: LlmGateway, comparisons: Awaited<ReturnType<typeof prepareComparison>>) {
  const rows = [];
  for (const [index, task] of cases.entries()) {
    const candidate = comparisons[index];
    if (candidate?.id !== task.id) throw new Error("Missing or misaligned comparison for " + task.id);
    // 轮换先后顺序。两组只差画像片段，首轮未通过时最多补充一条相同的需求。
    for (const withMemory of index % 2 ? [true, false] : [false, true]) {
      const envelope: PromptEnvelope = {
        stable_prefix: ["按用户要求直接作答。参考已确认且与当前任务相关的偏好，当前明确要求优先。回答在 200 字以内。"],
        dynamic_suffix: [...(withMemory && candidate.external ? [candidate.external] : []), task.query],
      };
      const ask = () => gateway.generate(envelope, {
        model_tier: "fast", max_steps: 1, max_input_tokens: 4096, max_output_tokens: 1024, timeout_ms: 45000,
      }, { temperature: 0 });
      const start = performance.now();
      const first = await ask();
      const firstMs = performance.now() - start;
      const score = grade(task, first.text);
      const passed = score.content && score.preference;
      let retry;
      if (!passed) {
        envelope.history = [{ role: "user", content: task.query }, { role: "assistant", content: first.text }];
        envelope.dynamic_suffix = [candidate.expected ?? "只回答数字。", "请按这个要求重新回答原问题。"];
        retry = await ask();
      }
      const final = retry ? grade(task, retry.text) : score;
      rows.push({ id: task.id, withMemory, ...score, passed, extraTurns: retry ? 1 : 0,
        finalPassed: final.content && final.preference, firstMs: Math.round(firstMs),
        totalMs: Math.round(performance.now() - start),
        input: first.usage.input_tokens + (retry?.usage.input_tokens ?? 0),
        output: first.usage.output_tokens + (retry?.usage.output_tokens ?? 0),
        firstTokens: first.usage.input_tokens + first.usage.output_tokens });
    }
  }
  return rows;
}
