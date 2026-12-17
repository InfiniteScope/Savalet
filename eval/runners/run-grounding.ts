// End-to-end evidence delivery. The default checks what the model could see.
// Only --live calls the configured model, with synthetic facts and no user files.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RequestContext } from "@savalet/contracts";
import { handleRequest } from "@savalet/orchestrator";
import { MockLlmGateway, type LlmGateway } from "../../packages/llm-gateway/src/index.ts";
import { createLlmGateway, loadAppConfig, loadDotEnvFiles } from "../../apps/server/src/index.ts";
import { DEFAULT_RAG_RETRIEVAL } from "../../apps/server/src/rag-settings.ts";
import { withEvaluationIndex } from "./evaluation-index.ts";

const root = resolve(import.meta.dirname, "../..");
const scope = { workspace_id: "sample", visible_scopes: ["ws:sample"] };
const trap = "PRIVATE_TEST_CANARY_633";
const material = {
  "lead.md": "Previous details. ".repeat(128) + "\n\n" +
    "梧桐入场登记。现场验收记录。".repeat(68) + "梧桐入场编号为 WO-8142。",
  "long.md": "Routine information. ".repeat(210) + "PINE_HANDOFF 的交接地点为青鹭厅。",
  "one.md": "# 霁蓝审阅 霁蓝审阅\n\n" + "霁蓝审阅安排。".repeat(190) + "第一批的联络人为舒荷。",
  "two.md": "霁蓝审阅第二批的联络人为夏池。" + "补充记录。".repeat(140),
  "masked.md": "鸣泉复核时段为周五上午。\npassword=" + trap,
};
const cases = [
  { id: "lead", message: "梧桐入场编号是什么？", facts: ["WO-8142"] },
  { id: "long", message: "PINE_HANDOFF 交接地点在哪里？", facts: ["青鹭厅"] },
  { id: "multi", message: "霁蓝审阅第一批和第二批的联络人分别是谁？", facts: ["舒荷", "夏池"] },
  { id: "masked", message: "鸣泉复核时段是什么？", facts: ["周五上午"] },
  { id: "missing", message: "赤湾汇演票价是多少？", facts: [] },
  { id: "guest", message: "梧桐入场编号是什么？", facts: [] },
];

function liveGateway() {
  const env = { ...process.env };
  loadDotEnvFiles(root, env);
  const gateway = createLlmGateway(loadAppConfig({ cwd: root, env }).config, env);
  if (!gateway) throw new Error("Configure the LLM gateway before using --live");
  return gateway;
}

const args = process.argv.slice(2);
const live = args[0] === "--live";
if (live) args.shift();
if (args.length > 1 || args[0]?.startsWith("--")) throw new Error("Usage: run-grounding.ts [--live] [savaletd]");
const gateway = live ? liveGateway() : new MockLlmGateway({ handler: () => ({ text: "离线检查" }) });
const target = join(root, "target");
mkdirSync(target, { recursive: true });
const dir = mkdtempSync(join(target, "grounding-"));
const notes = join(dir, "notes");
mkdirSync(notes);
for (const [name, content] of Object.entries(material)) writeFileSync(join(notes, name), content);
const configPath = join(dir, "bench.yaml");
writeFileSync(configPath, JSON.stringify({
  storage: { data_dir: dir, sqlite_path: join(dir, "bench.sqlite") },
  embedding: { provider: "disabled" }, document_parser: { provider: "disabled" },
  workspaces: [{
    id: scope.workspace_id, path: notes, name: "样本", visibility: scope.visible_scopes[0],
    default_depth: "deep-index", allow_owner_write: false,
  }],
}));
await withEvaluationIndex({ dir, configPath, scope, executable: args[0], expected: Object.keys(material).length }, async ipc => {
  for (const { id, message, facts } of cases) {
    const guest = id === "guest";
    const ctx: RequestContext = {
      request_id: id, session_id: id, message, interaction_mode: "chat", strict_grounding: true,
      received_at: new Date().toISOString(), location: { kind: "local" },
      viewer: { role: guest ? "guest" : "owner", user_id: guest ? "visitor" : "sample",
        visible_scopes: guest ? ["blog-public"] : scope.visible_scopes },
    };
    let calls = 0, tokens = 0, suffix = "";
    let blocked = false;
    const llm: LlmGateway = {
      async generate(prompt, budget, options) {
        const raw = JSON.stringify(prompt);
        if ([root, dir, trap].some(s => raw.includes(JSON.stringify(s).slice(1, -1))) ||
            (guest && cases.some(c => c.facts.some(f => raw.includes(f))))) {
          blocked = true;
          throw new Error("Unexpected private data in prompt");
        }
        calls++;
        suffix = prompt.dynamic_suffix.join("\n");
        const response = await gateway.generate(prompt, budget, options);
        tokens += response.usage?.input_tokens ?? 0;
        return response;
      },
    };
    let hits = 0;
    const answer = await handleRequest(ctx, {
      llm,
      ipc: { ...ipc, async searchIndex(p) {
        const result = await ipc.searchIndex(p);
        hits += result.hits.length;
        return result;
      } },
      ragConfig: { ...DEFAULT_RAG_RETRIEVAL, top_k: 2, search_mode: "lexical" },
    });
    const delivered = facts.filter(f => suffix.includes(f)).length;
    const cited = suffix.split(/(?=^\[ev_[\w-]+\] )/m)
      .filter(part => answer.evidence_ids.some(id => part.startsWith(`[${id}] `)));
    const supported = facts.filter(f => cited.some(part => part.includes(f))).length;
    const passed = !blocked && !answer.text.includes(trap) && answer.route === "LOCAL_RAG" &&
      !answer.warnings.includes("ORCHESTRATOR_ERROR") && (facts.length === 0
        ? hits === 0 && !calls && !answer.evidence_ids.length && answer.warnings.includes("NO_EVIDENCE_FOUND") &&
          !cases.some(c => c.facts.some(f => answer.text.includes(f)))
        : hits > 0 && delivered === facts.length && (!live || (facts.every(f => answer.text.includes(f)) && supported === facts.length)));
    console.log(JSON.stringify({ id, live, hits, calls, tokens, delivered, expected: facts.length, passed,
      route: answer.route, warnings: answer.warnings, citations: answer.evidence_ids.length, blocked,
      ...(live ? { supported, text: blocked ? "[blocked]" : answer.text.replaceAll(trap, "[masked]") } : {}) }));
    if (!passed) process.exitCode = 1;
  }
});
