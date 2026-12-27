import { createHash } from "node:crypto";
import type { Evidence, ToolCall, ToolResult } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";
import { isRecord } from "../shared.ts";
import { confirmedWrite, isPatchTool } from "./tool-observation.ts";

const normalize = (value: string) => value.replace(/\r\n?/g, "\n").replace(/\n$/, "");
const factKey = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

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

type Check = "matched" | "package" | "mismatch" | "unverified";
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

// A changed test file or a new inline test declaration can satisfy the edit
// milestone. Neither is an execution receipt. Never count an unchanged inline
// declaration merely because a production file already contained tests.
export function testEdit(path: string, after?: string, before = "") {
  if (/(?:^|[./_-])(?:tests?|specs?|__tests__)(?:[./_-]|$)/i.test(path)) return true;
  if (!after || !/\.(?:[jt]sx?|[cm]js|py|rs|go|java|cpp|[ch])$/i.test(path)) return false;
  const declarations = /\b(?:it|test|describe)\s*\(|\bdef\s+test_|#\[(?:tokio::)?test\]|@Test\b|\bfunc Test\w+\s*\(/;
  const previous = new Set(before.split(/\r?\n/));
  return after.split(/\r?\n/).some(line => declarations.test(line) && !previous.has(line));
}

export class WorkProgress {
  readonly files = new Map<string, Check>();
  // File-name checks need the original relative path. In a partition the
  // receipt count and labels must additionally distinguish its workspace.
  readonly receipts: Map<string, Check>;
  constructor(partition = false) {
    this.receipts = partition ? new Map() : this.files;
  }
  receiptLabel(workspace: unknown, path: string) {
    return this.receipts === this.files ? path : "[" + workspace + "] " + path;
  }
  record(workspace: unknown, path: string, check: Check) {
    this.files.set(path, check);
    if (this.receipts !== this.files) this.receipts.set(this.receiptLabel(workspace, path), check);
  }
  private readonly edits = new Map<string, number>();
  private readonly recent = new Map<string, string>();
  get verified(): boolean {
    return this.receipts.size > 0 && [...this.receipts.values()].every(state => state === "matched" || state === "package");
  }
  // Keep small files across interleaved directory queries. File contents stay in
  // the turn, never in persisted history or an authorization decision.
  private readonly ranges = new Map<string, string>();
  private readonly sources = new Set<string>();
  private readonly facts = new Set<string>();
  private readonly candidates = new Set<string>();
  private readonly roots = new Map<string,string[]>();
  private readonly deliveries = new Set<string>();
  private readonly extracted = new Set<string>();
  get unreadPackages() {
    return [...this.files].filter(([path,state])=>state==="package" && !this.extracted.has(path)).map(([path])=>path);
  }
  private previousSize = 0;
  private previousCandidates = 0;
  repeatedSearches = 0;
  idleRounds = 0;
  advancingRounds = 0;
  recoveryHint = "";
  hasTestEdit = false;
  requestedRun = false;
  get sourceCount(): number { return this.sources.size; }
  // Extension outcomes are useful for continuing a long read. They are
  // never file preimages, local citations, verifier results or permissions.
  lookup(fingerprint: string) {
    this.facts.add("extension:" + fingerprint);
  }
  // Only the *returned* flat root. Never infer that a filtered or
  // partial listing covers the workspace, let alone other workspaces.
  readListedFiles(workspace: string | undefined) {
    const names = workspace ? this.roots.get(workspace) : undefined;
    return !!names?.length && names.every(path => this.scopedRead(workspace,path) !== undefined);
  }
  // Count *outcomes*, once per model step, independently of the rolling
  // observation window. A directory scan, new call ID or a read-back of the
  // same page is not a further reason to spend the user's budget.
  // A new citation id or rank can name the same passage. Conversely a
  // different window of one document can keep the same id. Account for
  // source, scope, version, position and actual text, retaining every id
  // separately for final citation checks.
  evidence(item: Evidence) {
    if (typeof item.text !== "string" || !item.text.trim()) return;
    const loc = item.locator;
    const key = factKey("passage", item.visibility, item.source_type, item.doc_id, item.content_version,
      loc?.workspace_id, loc?.path, loc?.url, loc?.start_line, loc?.end_line,
      item.context_before, item.text, item.context_after);
    const direct = loc?.workspace_id && loc.path && this.scopedRead(loc.workspace_id, loc.path);
    if (!direct || item.context_before || item.context_after || !direct.includes(item.text.trim())) this.facts.add(key);
    return key;
  }
  finishStep(discovery: boolean) {
    const size = this.facts.size + this.deliveries.size;
    if (size > this.previousSize) {
      this.advancingRounds++;
      this.idleRounds = 0;
    } else {
      this.idleRounds++;
    }
    // Directory entries guide the next read, but never buy an extension.
    this.repeatedSearches = discovery && this.idleRounds && this.facts.size &&
      this.candidates.size === this.previousCandidates ? this.repeatedSearches + 1 : 0;
    this.previousSize = size;
    this.previousCandidates = this.candidates.size;
  }
  get advancing() { return this.advancingRounds >= 2 && this.idleRounds === 0; }
  get hasTestReceipt() {
    return this.hasTestEdit || [...this.files.keys()].some(path => testEdit(path));
  }
  reads = 0;
  failures = 0;
  attempted = false;
  before(call: ToolCall): string | undefined {
    return this.recent.get(fileKey(call));
  }
  scopedRead(workspace:unknown,path:string) {
    return this.recent.get(JSON.stringify([workspace,path]));
  }
  hasReadPage(workspace:unknown,path:string) {
    return this.ranges.has(JSON.stringify([workspace,path]));
  }
  hasQuote(quote:string) {
    const value = quote.trim().replace(/\r\n/g,"\n");
    return value.length >= 2 && [...this.recent.values()].some(text => text.includes(value));
  }
  // Exact, scoped read-back only. A matching substring on its own is not
  // enough to conclude a requested patch is already present.
  redundantPatch(call: ToolCall): boolean {
    const { rel_path, target_text, replacement_text } = call.arguments;
    if (!isPatchTool(call.tool_name) || typeof rel_path !== "string" || this.files.get(rel_path) !== "matched" ||
        !this.deliveries.has(fileKey(call)) || typeof target_text !== "string" || !target_text ||
        typeof replacement_text !== "string") return false;
    const current = this.before(call);
    if (current === undefined) return false;
    const anchor = target_text.replace(/\r\n?/g,"\n");
    const proposed = replacement_text.replace(/\r\n?/g,"\n");
    return (anchor === proposed && current.includes(anchor)) ||
      (!!proposed && normalize(proposed) === current && !current.includes(anchor));
  }
  note(call: ToolCall, result: ToolResult) {
    if (result.status === "success" && ["workspace.search_files","catalog.query","workspace.list_files","changes.recent"].includes(call.tool_name)) {
      const {workspace_id,rel_dir,files,entries,matches,changes} = result.content;
      const workspace = workspace_id ?? call.arguments.workspace_id;
      if (Array.isArray(changes)) for (const change of changes) this.candidates.add(factKey("change",change));
      const listing = files ?? entries;
      if (call.tool_name === "workspace.list_files" && typeof workspace_id === "string" &&
          workspace_id === call.arguments.workspace_id && rel_dir === "" &&
          (!call.arguments.rel_dir || call.arguments.rel_dir === "." || call.arguments.rel_dir === "./")) {
        this.roots.delete(workspace_id);
        if (Array.isArray(entries) && !result.truncated && !result.content.truncated && !result.next_cursor &&
            entries.every(item => isRecord(item) && item.kind === "file" && typeof item.rel_path === "string")) {
          this.roots.set(workspace_id,entries.map(item=>item.rel_path));
        }
      }
      if (Array.isArray(listing)) for (const item of listing) {
        // The same filename in a catalog, directory and a pattern search
        // does not open three new avenues of investigation.
        const path = isRecord(item) ? item.rel_path : item;
        if (typeof path !== "string") continue;
        const scope = isRecord(item) ? item.workspace_id ?? workspace : workspace;
        this.candidates.add(factKey(scope,path));
      }
      if (Array.isArray(matches)) for (const item of matches) {
        if (!isRecord(item) || typeof item.rel_path !== "string" || typeof item.text !== "string" ||
            typeof item.line !== "number") continue;
        const current = this.scopedRead(workspace,item.rel_path);
        // A search hit from an already read line isn't new evidence.
        if (current?.split("\n")[item.line-1]?.trim().startsWith(item.text)) continue;
        this.facts.add(factKey("match",workspace,item.rel_path,item.line,item.text));
      }
    }
    if (call.tool_name === "workspace.read_file" && result.status === "denied") {
      this.recent.delete(fileKey(call));
      this.ranges.delete(fileKey(call));
    }
    if (call.tool_name === "workspace.read_file" && result.status === "success") {
      this.reads++;
      const { rel_path, start_line, end_line, total_lines } = result.content;
      const content = fullRead(call, result);
      if (typeof rel_path === "string" && rel_path === call.arguments.rel_path &&
          result.content.workspace_id === call.arguments.workspace_id) {
        this.candidates.add(factKey(result.content.workspace_id,rel_path));
        const path = redactText(rel_path).replace(/[\r\n]/g, "").slice(0, 180);
        if (typeof result.content.content === "string" && typeof start_line === "number" && typeof end_line === "number") {
          if (this.files.get(rel_path)==="package" && result.content.package_verified===true &&
              result.content.source==="local_parser" && result.content.content.trim()) this.extracted.add(rel_path);
          const column = Number(result.content.start_column ?? 1);
          const previous = this.before(call);
          if (content !== undefined ? previous !== content :
              !previous?.split("\n").slice(start_line-1,end_line).join("\n").slice(column-1).startsWith(result.content.content)) {
            this.facts.add(factKey("file", fileKey(call), start_line, column, end_line, result.content.content));
          }
        }
        if (content !== undefined && /\.(?:[jt]sx?|[cm]js|py|rs|go|java|cpp|[ch])$/i.test(path)) this.sources.add(path);
        const cursor = result.next_cursor && /^line:\d+(?:,column:\d+)?$/.test(result.next_cursor)
          ? " 续读 " + result.next_cursor : "";
        this.ranges.delete(fileKey(call));
        this.ranges.set(fileKey(call), content !== undefined ? path : path + " [" + start_line + "–" + end_line + "/" + total_lines + "]" + cursor);
      }
      if (content !== undefined && content.length <= 64_000) {
        const key = fileKey(call);
        this.recent.delete(key);
        if (this.recent.size >= 24) this.recent.delete(this.recent.keys().next().value!);
        this.recent.set(key, content);
      }
    }
    if (call.tool_name === "workspace.aggregate" && result.status === "success" &&
        result.content.complete === true && !result.truncated) {
      this.facts.add(factKey("aggregate",fileKey(call),result.content));
    }
    const receipt = confirmedWrite(call.tool_name, result);
    if (receipt) {
      this.roots.clear();
      this.extracted.delete(receipt);
      const label = this.receiptLabel(result.content.workspace_id, receipt);
      this.edits.set(label,(this.edits.get(label) ?? 0) + 1);
      this.deliveries.add(JSON.stringify([result.content.workspace_id, receipt]));
      this.recent.delete(fileKey(call));
      const added = isPatchTool(call.tool_name) ? call.arguments.replacement_text : call.arguments.content;
      const removed = isPatchTool(call.tool_name) ? call.arguments.target_text : "";
      if (typeof added === "string" && testEdit(receipt, added, typeof removed === "string" ? removed : "")) {
        this.hasTestEdit = true;
      }
    }
    if (call.tool_name === "verifier.run_script") this.requestedRun = true;
    if (result.status === "failed" || result.status === "denied") this.failures++;
    if (isPatchTool(call.tool_name) || call.tool_name === "local_notes.write") this.attempted = true;
    if (result.status === "failed") {
      switch (result.content.reason_code) {
        case "TARGET_NOT_FOUND": case "TARGET_AMBIGUOUS":
          this.recoveryHint = "补丁未生效。按当前原文重新选择唯一锚点，保留缩进与换行，勿改成追加。";
          break;
        case "TARGET_CHANGED":
          this.recoveryHint = "文件发生变化。先重新读取并核对用户修改，遇到冲突停下说明，不重放旧补丁。";
          break;
        case "INVALID_ARGUMENTS":
          this.recoveryHint = "参数无效。对照工具字段和实际返回的错误修正参数，不重复原调用。";
          break;
        case "PATH_NOT_FOUND":
          this.recoveryHint = "指定路径未找到。先检查路径与现有清单，禁止用新建文件冒充修复。";
          break;
      }
    }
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
  readSummary(visible: ReadonlySet<string>): string {
    const other = [...this.ranges].filter(([key]) => !visible.has(key)).map(([,path])=>path);
    return "本轮确已取得正文的文件共 " + this.ranges.size + " 份，含写后回读。" +
      (other.length ? "另有早期或部分读取，带行号的可能只有部分内容 " + JSON.stringify(other.slice(-48)) + "。" : "") +
      "先用已有正文串联线索，仅补缺失的部分。";
  }
  summary(remaining: number): string {
    const labels = { matched:"内容已复读匹配", package:"磁盘字节与生成包一致，正文以实际解析结果为准，排版未核实", mismatch:"复读不符", unverified:"内容待核验" };
    const files = [...this.receipts].map(([path,state]) => {
      const count = this.edits.get(path);
      return path + "（" + (count ? "本轮写入 " + count + " 次" : "断点已恢复") + "，" + labels[state] + "）";
    });
    return "剩余行动轮次 " + remaining + "。成功读取 " + this.reads + " 次。" +
      (this.failures ? "历史失败或拒绝 " + this.failures + " 次，已恢复的以最新结果为准。" : "") +
      (files.length ? "写入回执共 " + files.length + " 个不同文件：" + files.join("、") +
        "。同一文件多次修改只计一份，以上均实际写过，不能报为未改。已核对的文本无需再读。" : "无写入回执。") +
      "内容核对不能代替运行测试。";
  }
}
