import type { ToolCall, ToolResult } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";

export interface Observation {
  text: string;
  passage?: boolean;
  key?: string;
  file?: string;
  verified?: boolean;
  receipt?: string;
  folded?: boolean;
}

// Only disposable discovery listings. File contents, evidence, failed reads,
// partial pages and validation results must remain available verbatim.
export function listingReceipt(call: ToolCall, result: ToolResult, text: string) {
  if (!(call.tool_name === "workspace.list_files" || call.tool_name === "catalog.query") ||
      result.status !== "success" || result.truncated || result.next_cursor || result.content.truncated ||
      result.content.next_cursor || result.content.error_detail || result.evidence_ids.length ||
      text.length < 1200 || !text.includes('"truncated":false') || text.includes('"truncated":true')) return;
  const locator = JSON.stringify([call.tool_name, call.arguments]);
  if (locator.length > 320 || redactText(locator) !== locator) return;
  return "已看过完整清单，详情已折叠。需要核实时可用相同参数重新查询当前版本 " + locator;
}

// Nothing persists outside the turn. Keep the original authorized observation
// for final synthesis. A repeated read goes through the runtime again.
export function renderObservations(rows: Observation[], answerOnly: boolean) {
  const reduce = !answerOnly && rows.reduce((sum, row) => sum + row.text.length, 0) > 6000;
  const visible: string[] = [];
  for (const [i, row] of rows.entries()) {
    row.folded = !!(reduce && i < rows.length - 2 && row.key && row.receipt &&
      !row.verified && !row.file && !row.passage);
    if (!row.verified) visible.push(row.folded ? row.receipt! : row.text);
  }
  return visible.join("\n\n");
}

export function repeatedRead(rows: Observation[], key: string) {
  const match = rows.findIndex(row => row.key === key);
  if (match === -1) return false;
  if (!rows[match]!.folded) return true;
  // A denied or changed refresh must not bring the old listing back.
  rows.splice(match, 1);
  return false;
}
