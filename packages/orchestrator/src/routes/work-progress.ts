import type { ToolCall, ToolResult } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";
import { confirmedWrite, isPatchTool } from "./tool-observation.ts";

const normalize = (value: string) => value.replace(/\r\n?/g, "\n").replace(/\n$/, "");

/** Only a successful, scoped receipt can initiate a read. Never infer a target from model prose. */
export function readBackRequest(call: ToolCall, result: ToolResult, index: number): ToolCall | undefined {
  const path = confirmedWrite(call.tool_name, result);
  const workspace = result.content.workspace_id;
  if (result.content.package_verified === true) return;
  if (!path || result.content.auto_approved !== true || typeof workspace !== "string" ||
      call.arguments.workspace_id !== workspace || call.arguments.rel_path !== path) return;
  return {
    call_id: "verify_write_" + index, tool_name: "workspace.read_file",
    arguments: { workspace_id: workspace, rel_path: path },
  };
}

type Check = "matched" | "mismatch" | "unverified";
function fileKey(call: ToolCall): string {
  return JSON.stringify([call.arguments.workspace_id, call.arguments.rel_path]);
}

function fullRead(write: ToolCall, read: ToolResult | undefined): string | undefined {
  const value = read?.content;
  if (!read || read.status !== "success" || read.truncated || !value || value.truncated || value.source !== undefined ||
      value.workspace_id !== write.arguments.workspace_id || value.rel_path !== write.arguments.rel_path ||
      typeof value.content !== "string" || value.start_line !== 1 || (value.start_column ?? 1) !== 1 ||
      value.end_line !== value.total_lines) return;
  return value.content;
}

export function checkReadBack(write: ToolCall, read: ToolResult | undefined, prior?: string): Check {
  const actual = fullRead(write, read);
  if (actual === undefined) return "unverified";
  const patch = isPatchTool(write.tool_name);
  const expected = patch ? write.arguments.replacement_text : write.arguments.content;
  if (typeof expected !== "string" || redactText(expected, { preserve_line_breaks: true }) !== expected) {
    return "unverified";
  }
  // Full file reads normalize line endings and omit the final newline. Match the
  // whole expected file when the preimage is available, including pure deletions.
  const target = normalize(expected);
  if (patch) {
    const before = write.arguments.target_text;
    if (typeof before !== "string" || !before || prior === undefined) return "unverified";
    const anchor = before.replace(/\r\n?/g, "\n");
    const at = prior.indexOf(anchor);
    if (at < 0 || prior.indexOf(anchor, at + 1) !== -1) return "unverified";
    const after = prior.slice(0, at) + expected.replace(/\r\n?/g, "\n") + prior.slice(at + anchor.length);
    return actual === after || (after.endsWith("\n") && actual === after.slice(0, -1)) ? "matched" : "mismatch";
  }
  if (!target) return "unverified";
  if (write.arguments.mode === "append") {
    if (prior === undefined) return "unverified";
    return actual.startsWith(prior) && actual.endsWith(target) && actual.length >= prior.length + target.length
      ? "matched" : "mismatch";
  }
  return actual === target ? "matched" : "mismatch";
}

export class WorkProgress {
  readonly files = new Map<string, Check>();
  private readonly recent = new Map<string, string>();
  get verified(): boolean {
    return this.files.size > 0 && [...this.files.values()].every(state => state === "matched");
  }
  // Keep small files across interleaved directory queries. File contents stay in
  // the turn, never in persisted history or an authorization decision.
  private readonly ranges = new Map<string, string>();
  private readonly sources = new Set<string>();
  get sourceCount(): number { return this.sources.size; }
  reads = 0;
  failures = 0;
  attempted = false;
  before(call: ToolCall): string | undefined {
    return this.recent.get(fileKey(call));
  }
  note(call: ToolCall, result: ToolResult) {
    if (call.tool_name === "workspace.read_file" && result.status === "success") {
      this.reads++;
      const { rel_path, start_line, end_line, total_lines } = result.content;
      const content = fullRead(call, result);
      if (typeof rel_path === "string" && rel_path === call.arguments.rel_path &&
          result.content.workspace_id === call.arguments.workspace_id) {
        const path = redactText(rel_path).replace(/[\r\n]/g, "").slice(0, 180);
        if (content !== undefined && /\.(?:[jt]sx?|[cm]js|py|rs|go|java|cpp|[ch])$/i.test(path)) this.sources.add(path);
        this.ranges.set(fileKey(call), content !== undefined ? path : path + " [" + start_line + "–" + end_line + "/" + total_lines + "]");
      }
      if (content !== undefined && content.length <= 64_000) {
        const key = fileKey(call);
        this.recent.delete(key);
        if (this.recent.size >= 24) this.recent.delete(this.recent.keys().next().value!);
        this.recent.set(key, content);
      }
    }
    if (confirmedWrite(call.tool_name, result)) this.recent.delete(fileKey(call));
    if (result.status === "failed" || result.status === "denied") this.failures++;
    if (isPatchTool(call.tool_name) || call.tool_name === "local_notes.write") this.attempted = true;
  }
  milestones(): string {
    if (!this.ranges.size) return "定位需求与调用方。先读用户点名的规则文件，再按需检查实现与测试。";
    const files = [...this.ranges.values()].slice(-24);
    const pending = files.filter(path => !this.files.has(path));
    if (this.verified) return "回读已匹配。以下是其他已读的参考文件（可能包含只读规范），仅供核对 " + JSON.stringify(pending) + "。";
    const stages = !this.attempted
      ? "定位后分批实现。已有足够信息就先提交一组相关的精确修改，每组最多 4 个文件。"
      : "检查最近的修改回执，处理失败或未核实的部分。";
    return stages + " 已读、尚未修改的候选文件（仅供定位，按需求取舍） " + JSON.stringify(pending) +
      "。先改业务实现，再补必要的测试。避免重复列目录或重读已有全文。";
  }
  summary(remaining: number): string {
    const labels = { matched:"内容已复读匹配", mismatch:"复读不符", unverified:"内容待核验" };
    const files = [...this.files].map(([path,state])=>path + "（" + labels[state] + "）");
    return "剩余行动轮次 " + remaining + "。已成功读取 " + this.reads + " 次，失败或拒绝 " + this.failures +
      " 次。写入回执：" + (files.join("、") || "无") + "。匹配的文件无需再次读取。内容核对不能代替运行测试。";
  }
}
