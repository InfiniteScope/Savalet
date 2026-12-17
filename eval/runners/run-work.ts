// Opt-in end-to-end replay. Only the LLM gateway uses the caller's configuration.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Answer, KnowledgeOrganization } from "@savalet/contracts";
import {
  createLlmGateway, createSavaletServer, loadAppConfig, loadDotEnvFiles, normalizeAppConfig,
} from "../../apps/server/src/index.ts";
import type { PendingApproval } from "../../apps/server/src/runtime.ts";
import type { LlmGateway } from "../../packages/llm-gateway/src/index.ts";
import { withEvaluationIndex } from "./evaluation-index.ts";
import { runFileSequence } from "./work-sequence.ts";

const root = resolve(import.meta.dirname, "../..");
const scope = { workspace_id: "ws_notes", visible_scopes: ["ws:notes"] };
const cases = [
  ["mood", "唉，今天真的有点累，只想吐槽一下。", "chat"],
  ["start", "我有三门课要复习，只有两小时，给我两个分配方案，每个一句话。", "chat"],
  ["revise", "那第二个呢？能再说具体点吗？", "chat"],
  ["catalog", "不要联网，在这个工作区里找文件名含「交接」的文档。告诉我最新的验收时间和联络人，给出文件名。", "work"],
  ["compare", "读一下 compare.csv，哪一项更快？快了多少，错误数有什么变化？只说一两句。", "work"],
  ["page", "阅读 plan.md，找出文件最后的核验词。只回答这个词。", "work"],
  ["write", "在当前工作区创建 next.md，内容只写一行「周五再检查一次」。", "work"],
] as const;

interface Reply {
  session_id: string;
  answer: Answer;
  approvals: PendingApproval[];
}

function createFixtures(dir: string) {
  const notes = join(dir, "notes");
  mkdirSync(join(notes, "archive"), { recursive: true });
  for (let i = 0; i < 605; i++) writeFileSync(join(notes, "archive", i + ".md"), `# 测试文档 ${i}\n会议内容待补充。`);
  writeFileSync(join(notes, "z-交接清单.md"), "# 星桥项目\n原计划周三验收，现改为周五下午三点。\n联络人：闻岚。");
  writeFileSync(join(notes, "compare.csv"), "name,ms,errors\na,240,3\nb,120,8");
  const lines = Array.from({ length: 105 }, (_, i) => `第 ${i + 1} 项：文件合并后需保留原始版本；注意记录文件来源和更新日期。`);
  writeFileSync(join(notes, "plan.md"), "# 加工计划\n" + lines.join("\n") + "\n核验词：琥珀鹭。");
  return notes;
}

async function run() {
  const [, , flag, ...flags] = process.argv;
  const sequence = flags[0] === "--sequence";
  const executable = flags[sequence ? 1 : 0];
  if (flag !== "--live" || flags.length > (sequence ? 2 : 1) || executable?.startsWith("--")) {
    throw new Error("Usage: node eval/runners/run-work.ts --live [--sequence] [savaletd]");
  }
  const auth = { ...process.env };
  loadDotEnvFiles(root, auth);
  const setup = loadAppConfig({ cwd: root, env: auth }).config;
  const gateway = createLlmGateway(setup, auth);
  if (!gateway) throw new Error("Configure the LLM gateway before running --live");

  const target = join(root, "target");
  mkdirSync(target, { recursive: true });
  const dir = mkdtempSync(join(target, "work-eval-"));
  const notes = createFixtures(dir);
  const destination = join(notes, "next.md");
  const env = { SAVALET_OWNER_TOKEN: randomUUID() };
  const raw = {
    deployment: { mode: "local" }, storage: { data_dir: dir, sqlite_path: join(dir, "bench.sqlite") },
    local_admin: { enabled: true }, watcher: { enabled: false }, web_tools: { enabled: false },
    plugins: { "local-notes": { enabled: true }, "research-agent": { enabled: true } },
    embedding: { provider: "disabled" },
    workspaces: [{ id: scope.workspace_id, path: notes, name: "演练笔记", visibility: scope.visible_scopes[0],
      allow_owner_write: true, default_depth: "deep-index" }],
  };
  const configPath = join(dir, "fixtures.yaml");
  writeFileSync(configPath, JSON.stringify(raw));
  await withEvaluationIndex({ dir, configPath, scope, expected: 608, executable }, async (ipc) => {
    const match = await ipc.listCatalog({ ...scope, filters: { name_contains: "交接" }, limit: 10, offset: 0 });
    if (match.total !== 1 || match.files[0]?.rel_path !== "z-交接清单.md") throw new Error("Catalog mismatch");
    const calls: { tier: string; tools: string[]; input?: number; output?: number }[] = [];
    let previous = "", sessionId = "", inherited = false;
    const llm: LlmGateway = {
      async generate(envelope, budget, options) {
        const prompt = JSON.stringify(envelope);
        if ([root, dir, env.SAVALET_OWNER_TOKEN].some((s) => prompt.includes(JSON.stringify(s).slice(1, -1)))) {
          throw new Error("Unexpected private runtime details in a synthetic prompt");
        }
        if (previous && envelope.history?.some((m) => m.role === "assistant" && m.content.includes(previous))) inherited = true;
        const response = await gateway.generate(envelope, budget, options);
        calls.push({
          tier: budget.model_tier, tools: response.tool_calls?.map((c) => c.tool_name) ?? [],
          input: response.usage?.input_tokens, output: response.usage?.output_tokens,
        });
        return response;
      },
    };
    const server = await createSavaletServer({
      cwd: dir, config: normalizeAppConfig(raw, env), config_path: configPath, env, ipc, llm,
    });
    try {
      const { port } = await server.listen(0, "127.0.0.1");
      async function request<T>(path: string, payload?: unknown): Promise<T> {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: payload ? "POST" : "GET", redirect: "error",
          headers: { Authorization: "Bearer " + env.SAVALET_OWNER_TOKEN, "Content-Type": "application/json" },
          body: payload ? JSON.stringify(payload) : undefined,
        });
        if (!response.ok) throw new Error(`${path} HTTP ${response.status}`);
        return response.json() as Promise<T>;
      }
      const org = await request<KnowledgeOrganization>("/api/admin/knowledge-org");
      const partition = org.partitions.find((p) => p.roots.some((r) => r.workspace_id === scope.workspace_id));
      if (!partition) throw new Error("Missing test partition");
      if (sequence) {
        await runFileSequence({
          notes, partition: partition.id, workspace: scope.workspace_id, scope: scope.visible_scopes[0]!, calls, request,
        });
        return;
      }
      for (const [id, message, mode] of cases) {
        calls.length = 0;
        inherited = false;
        const start = performance.now();
        const { session_id, answer, approvals } = await request<Reply>("/api/chat", {
          message, interaction_mode: mode, permission_mode: id === "write" ? "controlled_write" : "read_only",
          partition_id: partition.id, ...(id === "revise" ? { session_id: sessionId } : {}),
        });
        const ms = Math.round(performance.now() - start);
        const before = existsSync(destination);
        if (before) throw new Error("Unexpected write before confirmation");
        if (id === "start") {
          previous = answer.text.trim().slice(0, 32);
          sessionId = session_id;
        }
        if (id === "write") {
          // Confirm only this exact disposable fixture. Never approve an arbitrary model request.
          const proposal = approvals[0];
          const args = proposal?.arguments;
          if (approvals.length !== 1 || !proposal?.approval_id || proposal.tool_name !== "local_notes.write" ||
              args?.workspace_id !== scope.workspace_id || args.rel_path !== "next.md" ||
              args.scope !== scope.visible_scopes[0] || (args.mode !== undefined && args.mode !== "create") ||
              typeof args.content !== "string" || args.content.trim() !== "周五再检查一次") {
            throw new Error("Expected one exact controlled-write proposal. Nothing was approved.");
          }
          const result = await request<{ status: string }>("/api/admin/notes/confirm", {
            ...args, approval_id: proposal.approval_id,
          });
          if (result.status !== "success" || readFileSync(destination, "utf8") !== args.content) {
            throw new Error("Confirmation did not write the exact text");
          }
        }
        const checks = calls.length > 0 && answer.text.trim() &&
          (mode !== "chat" || calls.every((call) => !call.tools.length)) &&
          (id !== "revise" || (inherited && session_id === sessionId)) &&
          (id !== "catalog" || /z-交接清单\.md/.test(answer.text) && /闻岚/.test(answer.text) && /周五|星期五/.test(answer.text)) &&
          (id !== "compare" || /120/.test(answer.text) && /3/.test(answer.text) && /8/.test(answer.text)) &&
          (id !== "page" || answer.text.includes("琥珀鹭")) &&
          (id === "write" || approvals.length === 0);
        console.log(JSON.stringify({
          id, ms, calls, route: answer.route, warnings: answer.warnings, answer: answer.text.slice(0, 600),
          ...(id === "write" ? { before, after: existsSync(destination) } : {}),
          ...(id === "revise" ? { inherited } : {}), basicChecksPassed: Boolean(checks),
        }));
        if (!checks) process.exitCode = 1;
      }
    } finally {
      await server.close();
    }
  });
}

if (import.meta.main) await run();
