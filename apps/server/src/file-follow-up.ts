import { createHash } from "node:crypto";
import type { RequestContext, ToolCall, ToolResult } from "@savalet/contracts";
import { checkRelativePathSafety } from "@savalet/policy-core";
import { ToolRuntime } from "@savalet/tool-runtime";
import type { PersistedMessage } from "./sessions.ts";

export interface FileReceipt {
  binding: string;
  workspace_id: string;
  rel_path: string;
  action: "create" | "append" | "patch";
  status: "success" | "cancelled" | "failed";
  remaining?: string[];
}

export interface FileFollowUp {
  kind: "continue" | "read_back";
  workspace_id: string;
  paths: string[];
}

export function fileBinding(owner: string, workspace: string, root: string): string {
  return createHash("sha256").update(JSON.stringify([owner, workspace, root])).digest("hex");
}

const CONTINUE = /^(?:好[的啊]?[,，\s]*)?(?:请|麻烦你?|那就)?(?:继续(?:吧|下去|执行|上一个任务|下一(?:步|个|份)|创建下一个文件|完成剩下的(?:文件|部分)?)?|接着(?:做|来)|下一个|(?:please\s+)?(?:continue|proceed|go on|next(?: file)?))[!！。.\s]*$/i;
const READ_BACK = /(?:核对|检查|查看|读一下|读取).{0,16}(?:这|那|刚|两|上|当前|实际|文件).{0,12}(?:文件|内容|写了|写入)|(?:这两|这份|这个|刚才).{0,20}(?:核对|落盘|写了|写入|生效|保存了吗)|\b(?:check|verify|read back|show)\b.{0,30}\b(?:both|these|those|the|its|actual)\b.{0,15}\b(?:files?|contents?)\b/i;
const CREATE_PATH = /(?:(?:新建|创建|生成)(?:(?:这|以下)?[一二三四五六七八九十两\d]{0,2}[个份]?(?:文本)?文件[：:]?)?|\b(?:create|make)\s+(?:(?:(?:two|three|the|these|\d+)\s+)?files?:?\s+)?|以及|和|与|、|,|，|\band\s+)\s*["'「“\x60]?((?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]*[\\/])*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.[a-z][a-z0-9]{0,11})(?=$|[\s"'」”\x60、，。；：,:;!?！]|\.(?=$|\s)|和|与|以及)/giu;

export function isFileContinuation(message: string): boolean {
  return CONTINUE.test(message.trim());
}

function safePath(path: string): boolean {
  return typeof path === "string" && path.length <= 256 && !/[\x60\r\n%]/.test(path) &&
    checkRelativePathSafety(path).allowed;
}

// Only a settled create can leave a next step. Track names, never proposed contents,
// approval tokens or permissions. A fresh proposal and fresh confirmation are required.
export function nextCreates(
  request: string, current: FileReceipt, previous?: FileReceipt,
): string[] | undefined {
  if (current.status !== "success" || current.action !== "create") return;
  let names: string[];
  if (isFileContinuation(request) && previous?.binding === current.binding && previous.status === "success") {
    names = previous.remaining ?? [];
  } else {
    if (request.length > 2400 || !/创建|新建|生成|\b(?:create|make)\b/i.test(request) ||
        /(?:不要|别|不用|不必|无需|禁止|暂不)[^。！？\n]{0,40}(?:创建|生成|写|新建|\.[a-z])|如果|示例|举例|https?:|例子|\b(?:if|except|not|never|example)\b/i.test(request)) return;
    names = [...request.matchAll(CREATE_PATH)].map(match => match[1]!.replaceAll("\\", "/"));
  }
  if (names.length < 2 || names.length > 12 || names[0] !== current.rel_path ||
      !names.every(safePath) || new Set(names.map(name => name.toLowerCase())).size !== names.length) return;
  return names.slice(1);
}

export function fileFollowUp(
  ctx: RequestContext, messages: readonly PersistedMessage[], binding: string,
): FileFollowUp | undefined {
  const workspace_id = ctx.location?.workspace_id;
  if (!workspace_id || ctx.viewer.role !== "owner" || ctx.strict_grounding || ctx.session_window?.attachments_context) return;
  const text = ctx.message.trim();
  const last = messages.at(-1);
  const receipt = last?.file_receipt;
  if (last?.role !== "assistant" || !receipt || receipt.binding !== binding || receipt.workspace_id !== workspace_id) return;
  const next = receipt.remaining?.[0];
  if (next && receipt.status === "success" && receipt.action === "create" && safePath(next) && isFileContinuation(text)) {
    return { kind: "continue", workspace_id, paths: [next] };
  }
  // Read the current files for explicit verification. A receipt alone proves no current contents.
  if (text.length > 90 || !READ_BACK.test(text) ||
      /修改为|修订为|改成|新建|创建|追加|替换|然后|顺便|并将|并把|并写|联网|\.[a-z]|[\\/]|不要|不用|别读|不看|不读|别看|其他|另外|为什么|怎么做|\b(?:create|write|edit|change|then|don't)\b/i.test(text)) return;
  const count = /这两|两个|两份|这俩|both|two files/i.test(text) ? 2 : 1;
  const targets = new Set<string>();
  for (let i = messages.length - 1; i >= Math.max(0, messages.length - 12) && targets.size < count; i -= 2) {
    const item = messages[i]?.file_receipt;
    // A read-back between edits did not add a new file to the task.
    if (!item && messages[i]?.trace?.some(step =>
      step.tool_name === "workspace.read_file" && step.call_id === "read_back_0" && step.status === "success"
    )) continue;
    if (!item || item.binding !== binding || item.workspace_id !== workspace_id || !safePath(item.rel_path)) break;
    if (i === messages.length - 1 || item.status === "success") targets.add(item.rel_path);
  }
  if (targets.size === count) return { kind: "read_back", workspace_id, paths: [...targets] };
}

// Limit both advertised tools and actual invocations. A model ignoring the list
// cannot turn a follow-up into a second write to an earlier target or an append.
export class FileFollowUpRuntime extends ToolRuntime {
  private delegate: ToolRuntime;
  private step: FileFollowUp;
  private tool: string;

  constructor(delegate: ToolRuntime, step: FileFollowUp) {
    super();
    this.delegate = delegate;
    this.step = step;
    this.tool = step.kind === "continue" ? "local_notes.write" : "workspace.read_file";
  }

  override has(name: string): boolean {
    return name === this.tool && this.delegate.has(name);
  }

  override listTools() {
    return this.delegate.listTools().filter(tool => tool.name === this.tool);
  }

  override async invoke(ctx: RequestContext, call: ToolCall): Promise<ToolResult> {
    const args = call.arguments;
    if (!this.has(call.tool_name) || args?.workspace_id !== this.step.workspace_id ||
        typeof args.rel_path !== "string" || !this.step.paths.includes(args.rel_path.replaceAll("\\", "/")) ||
        (this.step.kind === "continue" && (args.mode ?? "create") !== "create")) {
      return { call_id: call.call_id, status: "denied", evidence_ids: [], truncated: false,
        content: { reason_code: "ACTION_FORBIDDEN", detail: "只可继续当前文件步骤，请核对目标与操作类型。" } };
    }
    return this.delegate.invoke(ctx, call);
  }
}
