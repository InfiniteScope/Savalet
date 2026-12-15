import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { handleRequest } from "@savalet/orchestrator";
import { createLlmGateway, loadAppConfig, loadDotEnvFiles } from "../../apps/server/src/index.ts";

if (!process.argv.includes("--live")) throw new Error("此项评测调用实际模型，请显式指定 --live");
const cwd = resolve(import.meta.dirname, "../..");
const env = { ...process.env };
loadDotEnvFiles(cwd, env);
const llm = createLlmGateway(loadAppConfig({ cwd, env }).config, env);
if (!llm) throw new Error("需要配置对话模型");
type Sample = { first: string; answer: string; next: string; check: string; guest?: boolean };
const samples: Sample[] = JSON.parse(readFileSync(new URL("../datasets/persona.json", import.meta.url), "utf8"));

// No personal profile, persistent history, web provider or real workspace.
async function ask(sample: Sample, index: number, role: "owner" | "guest") {
  const id = `persona-${role}-${index + 1}`;
  const ctx: RequestContext = {
    request_id: id, session_id: id, message: sample.next, received_at: new Date().toISOString(),
    viewer: role === "owner" ? { role, user_id: "test", visible_scopes: ["ws:test"] }
      : { role, user_id: "anon", visible_scopes: ["blog-public"] },
    location: role === "owner" ? { kind: "local" } : { kind: "web", page_url: "https://example.org/" },
    ...(sample.first ? { session_window: { recent_turns: 1, recent_messages: [
      { role: "user" as const, content: sample.first }, { role: "assistant" as const, content: sample.answer },
    ] } } : {}),
  };
  const ipc = createMockSavaletdClient({ files: [], changes: [], evidences: [] });
  const answer = await handleRequest(ctx, { ipc, llm });
  console.log(JSON.stringify({ id, check: sample.check, text: answer.text, warnings: answer.warnings, route: answer.route }));
}

for (let i = 0; i < samples.length; i += 3) {
  await Promise.all(samples.slice(i, i + 3).map((sample, offset) => ask(sample, i + offset, "owner")));
}
for (const [index, sample] of samples.entries()) {
  if (sample.guest) await ask(sample, index, "guest");
}
