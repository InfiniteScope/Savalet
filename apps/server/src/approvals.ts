import { createHash, randomUUID } from "node:crypto";
import { LOCAL_NOTES_TOOL_NAME, LOCAL_PATCH_TOOL } from "@savalet/plugin-local-notes";
import { RESEARCH_PATCH_TOOL } from "@savalet/plugin-research-agent";
import { VERIFIER_RUN_TOOL } from "@savalet/plugin-desktop-verifier";
import type { PendingApproval } from "./runtime.ts";
import type { WorkTicket } from "./work-journal.ts";
import type { WorkbenchSessions } from "./core-sessions.ts";
import { fileBinding, type FileReceipt } from "./file-follow-up.ts";

type Payload = Record<string, unknown>;
type Reply = { status: number; body: Payload };

type Approval = {
  work?: WorkTicket;
  tool: string;
  call: string;
  owner: string;
  session: string;
  message?: string;
  fingerprint: string;
  workspace: string;
  root?: string;
  target: string;
  fileAction?: FileReceipt["action"];
  action: string;
  expected_sha256?: string;
  created: number;
  running?: boolean;
  reply?: Reply;
};

const TTL_MS = 15 * 60_000;
const MAX_ENTRIES = 500;
const APPROVABLE = new Set<string>([LOCAL_NOTES_TOOL_NAME, LOCAL_PATCH_TOOL, RESEARCH_PATCH_TOOL, VERIFIER_RUN_TOOL]);

function isPatch(tool: string) {
  return tool === RESEARCH_PATCH_TOOL || tool === LOCAL_PATCH_TOOL;
}

function fingerprint(tool: string, args: Payload): string {
  const normalized = Object.keys(args).sort().filter(key => {
    if (key === "approval_id" || key === "diff_preview" || key === "expected_sha256") return false;
    // HTTP adds a dispatch hint to a proposal already identified by the patch tool.
    if (isPatch(tool) && key === "mode" && args[key] === "patch") return false;
    return args[key] !== undefined;
  }).map(key => [key, args[key]]);
  return createHash("sha256").update(JSON.stringify([tool, normalized])).digest("hex");
}

function label(value: unknown): string {
  return typeof value === "string" ? value.replace(/[`\r\n\u0000-\u001f]/g, " ").slice(0, 256) : "";
}

function failure(status: number, error: string): Reply {
  return { status, body: { error } };
}

function detailOf(body: Payload): string {
  switch (body.error ?? body.reason_code) {
    case "TARGET_EXISTS": return "同名文件已存在，未覆盖。请换个文件名，或确认是否要追加内容。";
    case "TARGET_CHANGED": return "原文已变动，请重新读取后核对。";
    case "TARGET_AMBIGUOUS": return "多处文字相同，请提供更长的原文片段。";
    case "TARGET_NOT_FOUND": return "未找到要替换的原文，请重新读取。";
    case "WORKSPACE_UNAVAILABLE": return "无法访问工作区，请检查目录。";
    case "PATH_FORBIDDEN": return "目标不在允许的路径范围内。";
    case "SCOPE_FORBIDDEN":
    case "ACTION_FORBIDDEN": return "请检查工作区的写入权限。";
    case "INVALID_ARGUMENTS": return "请检查文件名和操作参数。";
  }
  const detail = body.error_detail as Payload | undefined;
  if (detail?.message === "WINDOWS_LOW_INTEGRITY") return "请退出后从普通桌面重新启动 Savalet。";
  switch (detail?.code) {
    case "EACCES":
    case "EPERM": return "系统拒绝操作，请检查目录权限或安全软件。";
    case "EBUSY": return "文件或目录正被占用。";
    case "ENOSPC": return "磁盘空间不足。";
    default: return "请检查目标文件和诊断日志。";
  }
}

function describe(entry: Approval, status: "success" | "failed" | "cancelled", body: Payload): string {
  const target = entry.target ? " `" + entry.target + "`" : "";
  if (status === "cancelled") return `已取消${entry.action}${target}。`;
  if (status === "failed" && body.error === "WORK_CHECK_UNAVAILABLE") {
    return `${entry.action}${target} 未执行。未能核对断点，原提案已失效。请在本地数据服务恢复后重新续做。`;
  }
  if (entry.tool === VERIFIER_RUN_TOOL) {
    const outcome = body.timed_out ? "超时" : status === "success" ? "通过" : "未通过";
    const code = typeof body.exit_code === "number" ? `（退出码 ${body.exit_code}）` : "";
    const reason = status === "failed" && !body.timed_out && !code ? detailOf(body) : "";
    return `验证${target} ${outcome}${code}。${reason}`;
  }
  if (status === "failed") return `${entry.action}${target} 未完成。${detailOf(body)}`;
  const backup = label(body.backup_path);
  return `已${entry.action}${target}。` + (backup ? "\n\n原文件备份 `" + backup + "`" : "");
}

/** Only the approved arguments' digest and short labels are kept with the session binding. */
export function createApprovalRegistry(options: {
  now: () => number;
  sessions: WorkbenchSessions;
  onCancel?(owner: string, session: string, work: WorkTicket): void;
  workspaceRoot: (id: string) => string | undefined;
  onHistoryError: () => void;
}) {
  const entries = new Map<string, Approval>();

  function register(owner: string, session: string, message: string | undefined, items: PendingApproval[], work?: WorkTicket) {
    const cutoff = options.now() - TTL_MS;
    for (const [id, entry] of entries) if (entry.created < cutoff) entries.delete(id);
    return items.map(item => {
      const tool = item.tool_name;
      if (!APPROVABLE.has(tool)) return item;
      const args = item.arguments ?? {};
      const workspace = String(args.workspace_id ?? "");
      const id = "apr_" + randomUUID().replace(/-/g, "").slice(0, 20);
      const expected = item.expected_sha256 || args.expected_sha256;
      entries.set(id, {
        owner, session, message, tool, work, call: item.call_id, created: options.now(),
        fingerprint: fingerprint(tool, args), workspace, root: options.workspaceRoot(workspace),
        action: tool === VERIFIER_RUN_TOOL ? "验证" : isPatch(tool) ? "修订"
          : args.mode === "append" ? "追加" : "新建",
        target: label(args.rel_path || args.runner),
        ...(tool !== VERIFIER_RUN_TOOL && typeof args.rel_path === "string" && args.rel_path === label(args.rel_path)
          ? { fileAction: isPatch(tool) ? "patch" : args.mode === "append" ? "append" : "create" }
          : {}),
        ...(typeof expected === "string" && expected ? { expected_sha256: expected } : {}),
      });
      while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
      return { ...item, approval_id: id };
    });
  }

  async function lookup(id: unknown, owner: string): Promise<Approval | undefined> {
    const entry = typeof id === "string" ? entries.get(id.trim()) : undefined;
    if (!entry || entry.owner !== owner || options.now() - entry.created > TTL_MS) return;
    if (entry.message && !(await options.sessions.getSession(entry.session))?.session.messages.some(m => m.id === entry.message)) return;
    return entry;
  }

  async function begin(owner: string, tool: string, args: Payload): Promise<{ entry?: Approval; reply?: Reply }> {
    // Direct owner actions, including Discovery, do not use chat proposals.
    if (args.approval_id === undefined) return {};
    const entry = await lookup(args.approval_id, owner);
    if (!entry || tool !== entry.tool) return { reply: failure(410, "APPROVAL_EXPIRED") };
    if (entry.fingerprint !== fingerprint(tool, args) || entry.root !== options.workspaceRoot(entry.workspace)) {
      return { reply: failure(409, "APPROVAL_MISMATCH") };
    }
    if (entry.reply) return { reply: entry.reply };
    if (entry.running) return { reply: failure(409, "APPROVAL_IN_PROGRESS") };
    entry.running = true;
    return { entry };
  }

  async function finish(entry: Approval | undefined, status: number, body: Payload): Promise<Reply> {
    if (!entry) return { status, body };
    if (entry.reply) return entry.reply;
    const result = body.status === "cancelled" ? "cancelled"
      : status === 200 && body.status === "success" ? "success" : "failed";
    const text = describe(entry, result, body);
    const summary = result === "cancelled" ? "已取消" :
      result === "failed" ? (body.error === "WORK_CHECK_UNAVAILABLE" ? "未执行" : "未完成") :
      entry.tool === VERIFIER_RUN_TOOL ? "验证通过" : isPatch(entry.tool) ? "已修订并备份" : "已" + entry.action;
    // Never turn a successful filesystem operation into a retry on a history write error.
    const receipt = { status: result, text, message_id: entry.message };
    if (entry.message) {
      try {
        const file: FileReceipt | undefined = entry.fileAction && entry.root ? {
          binding: fileBinding(entry.owner, entry.workspace, entry.root),
          workspace_id: entry.workspace, rel_path: entry.target.replaceAll("\\", "/"),
          action: entry.fileAction, status: result,
        } : undefined;
        const settled = await options.sessions.settleApproval(entry.session, entry.message, entry.call, entry.tool, result, summary, text, file);
        if (settled) Object.assign(receipt, settled);
      } catch {
        options.onHistoryError();
      }
    }
    entry.reply = { status, body: { ...body, approval_receipt: {
      ...receipt, call_id: entry.call, tool_name: entry.tool, summary,
    } } };
    entry.running = false;
    return entry.reply;
  }

  async function cancel(owner: string, id: unknown): Promise<Reply> {
    const entry = await lookup(id, owner);
    if (!entry) return failure(410, "APPROVAL_EXPIRED");
    if (entry.running) return failure(409, "APPROVAL_IN_PROGRESS");
    if (!entry.reply) {
      if (entry.work) options.onCancel?.(owner, entry.session, entry.work);
      entry.running = true;
      await finish(entry, 409, { error: "APPROVAL_CANCELLED", status: "cancelled" });
    }
    // A retry after a lost confirm response must report what actually happened.
    return { status: 200, body: { approval_receipt: entry.reply!.body.approval_receipt } };
  }

  function hasPending() {
    const cutoff = options.now() - TTL_MS;
    for (const entry of entries.values()) {
      if (entry.running || (!entry.reply && entry.created >= cutoff)) return true;
    }
    return false;
  }
  function isLocalPatch(id: unknown): boolean {
    return typeof id === "string" && entries.get(id.trim())?.tool === LOCAL_PATCH_TOOL;
  }
  return { register, begin, finish, cancel, hasPending, isLocalPatch };
}
