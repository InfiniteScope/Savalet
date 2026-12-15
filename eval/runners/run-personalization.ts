import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { compareAnswers, prepareComparison } from "./lib/personalization.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const rows = await prepareComparison();
const local = rows.map(({ external, expected, ...metrics }) => metrics);
console.table(local);
if (rows.some(row => !row.chatHit || !row.briefHit || row.unrelated || row.warnings.length)) {
  throw new Error("画像筛选未通过，停止对照评测");
}

const live = process.argv.includes("--live");
const report: Record<string, unknown> = { local };
if (live) {
  const { createLlmGateway, loadDotEnvFiles, loadAppConfig } = await import("../../apps/server/src/index.ts");
  const env = { ...process.env };
  loadDotEnvFiles(root, env);
  const { config } = loadAppConfig({ cwd: root, env });
  const gateway = createLlmGateway(config, env);
  if (!gateway) throw new Error("项目没有配置可用的对话模型");
  const model = config.llm.fast_model;
  const results = await compareAnswers(gateway, rows);
  const totals = [false, true].map(withMemory => {
    const group = results.filter(row => row.withMemory === withMemory);
    const sum = (get: (item: typeof group[number]) => number) => group.reduce((acc, item) => acc + get(item), 0);
    const median = (get: (item: typeof group[number]) => number) => group.map(get).sort((a, b) => a - b)[Math.floor(group.length / 2)];
    return { withMemory, n: group.length, firstPass: sum(row => +row.passed), finalPass: sum(row => +row.finalPassed),
      extraTurns: sum(row => row.extraTurns), input: sum(row => row.input), output: sum(row => row.output),
      firstTokens: sum(row => row.firstTokens), firstP50ms: median(row => row.firstMs), totalP50ms: median(row => row.totalMs) };
  });
  console.table(totals);
  Object.assign(report, { model, results, totals });
}
const folder = new URL("../../target/", import.meta.url);
await mkdir(folder, { recursive: true });
await writeFile(new URL(live ? "personalization-live.json" : "personalization.json", folder), JSON.stringify(report, null, 2) + "\n");
