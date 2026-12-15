import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { handleRequest } from "@savalet/orchestrator";
import { MockLlmGateway, type LlmGateway } from "../../packages/llm-gateway/src/index.ts";

type Case = { first: string; answer: string; next: string; expected: "web" | "local" | "followup" };
const groups: Record<string, Case[]> = JSON.parse(readFileSync(new URL("../datasets/dialogue.json", import.meta.url), "utf8"));
const live = process.argv.includes("--live");
let classifier: LlmGateway | undefined;
if (live) {
  const { createLlmGateway, loadAppConfig, loadDotEnvFiles } = await import("../../apps/server/src/index.ts");
  const env = { ...process.env };
  const cwd = resolve(import.meta.dirname, "../..");
  loadDotEnvFiles(cwd, env);
  classifier = createLlmGateway(loadAppConfig({ cwd, env }).config, env);
  if (!classifier) throw new Error("未配置快速分类模型");
}

// Without --live, inject the expected classifier label to test the downstream
// plumbing only. Never call a real search provider or profile store.
async function probe(row: Case) {
  const ctx: RequestContext = {
    request_id: "test-dialogue", session_id: "test-dialogue",
    message: row.next, received_at: new Date().toISOString(), location: { kind: "local" },
    viewer: { role: "owner", user_id: "test", visible_scopes: ["ws:notes"] },
    session_window: { recent_turns: 1, recent_messages: [
      { role: "user", content: row.first }, { role: "assistant", content: row.answer },
    ] },
  };
  const ipc = createMockSavaletdClient();
  let web = false, local = false, classifications = 0, failed = false;
  const labels = { web: "WEB_SEARCH", local: "LOCAL_RAG", followup: "FOLLOW_UP" };
  const fake = new MockLlmGateway({ replies: [{ text: "模拟回答" }] });
  const router = classifier ?? new MockLlmGateway({ replies: [{ text: labels[row.expected] }] });
  const llm: LlmGateway = {
    async generate(prompt, budget, options) {
      if (budget.max_steps !== 0 || budget.model_tier !== "fast") return fake.generate(prompt, budget, options);
      classifications++;
      if (prompt.history?.length || JSON.stringify(prompt).includes(row.answer)) {
        failed = true;
        throw new Error("分类不应包含上轮回答");
      }
      try { return await router.generate(prompt, budget, options); }
      catch (error) { failed = true; throw error; }
    },
  };
  const answer = await handleRequest(ctx, {
    llm,
    ipc: { ...ipc, async searchIndex(params) { local = true; return ipc.searchIndex(params); } },
    async webSearch() { web = true; return { evidences: [] }; },
  });
  const actual = web ? "web" : local ? "local" :
    answer.route === "LOCAL_RAG" && fake.callCount === 1 ? "followup" : answer.route;
  return { actual, classifications, failed, ok: !failed && actual === row.expected &&
    classifications <= 1 && !answer.warnings.includes("ORCHESTRATOR_ERROR") };
}

console.log(live ? "真实快速分类，模拟回答和检索" : "模拟分类与回答，验证路由分发");
for (const [group, rows] of Object.entries(groups)) {
  let hits = 0, calls = 0;
  for (const [i, row] of rows.entries()) {
    const result = await probe(row);
    calls += result.classifications;
    if (result.ok) hits++;
    else console.log(group, i + 1, row.expected, "→", result.failed ? "分类服务失败" : result.actual);
  }
  console.log(group, hits + "/" + rows.length, "分类次数", calls);
  if (hits !== rows.length) process.exitCode = 1;
}
