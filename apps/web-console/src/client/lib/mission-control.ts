import type { MissionControlPayload } from "./types.ts";

export const STARTER_AGENTS = ["Claude Code", "Codex", "OpenCode", "Antigravity", "Pi"] as const;

export function trendTickIndices(days: number): Set<number> {
  if (days <= 7) return new Set(Array.from({ length: days }, (_, index) => index));
  // Place both endpoints and the three quartiles. A fixed rounded step
  // leaves the last two dates just one column apart in a 30-day chart.
  return new Set([0, 1, 2, 3, 4].map(i => Math.round(i * (days - 1) / 4)));
}

export function buildAgentStarter(
  agent: (typeof STARTER_AGENTS)[number] | "",
  partition: MissionControlPayload["partitions"][number] | undefined,
  cli: MissionControlPayload["cli_hint"],
  en = false,
): string {
  const scope = partition ? ` --partition "${partition.id}"` : "";
  if (en) return [
    `${agent ? "As " + agent + ", use" : "Use"} Savalet in a local terminal to find context for this task.`,
    `1. From the Savalet repository, run ${cli.brief_cmd} "<task keywords>"${scope}.`,
    `2. Find relevant sections with ${cli.outline_cmd} <doc_id> on each result.`,
    "3. Read only the needed lines with bin/savalet.cmd slice <doc_id> --start <start> --end <end>.",
    `4. Submit reusable findings for review with ${cli.annotate_cmd} <doc_id> --title "<title>" --body "<text>" --agent "${agent || "<your agent name>"}".`,
    "Stay within the documents returned by brief. Cite document IDs and line numbers. Preserve the original files.",
  ].join("\n");
  return [
    `请${agent ? "作为 " + agent + "，" : ""}在本机终端通过 Savalet 获取当前任务的上下文。`,
    `1. 从 Savalet 仓库运行 ${cli.brief_cmd} "<任务关键词>"${scope}。`,
    `2. 对命中的文档运行 ${cli.outline_cmd} <doc_id>，定位相关章节。`,
    "3. 用 bin/savalet.cmd slice <doc_id> --start <起始行> --end <结束行> 阅读必要的原文。",
    `4. 有值得复用的发现时，用 ${cli.annotate_cmd} <doc_id> --title "<标题>" --body "<内容>" --agent "${agent || "<当前 Agent 名称>"}" 提交批注供审核。`,
    "仅使用 brief 返回的文档范围。引用结论时附上文档 ID 和行号，保留原文件。",
  ].join("\n");
}
