import type { Task } from "./scope.ts";

type Translate = (zh: string, en: string) => string;

export function declinedCheckpoint(t: Translate) {
  return t(
    "已拒绝此项，终端无法续做此断点。核对已写入的文件后，可用 /edit 为剩余工作新建任务。",
    "Action declined. The TUI cannot resume this checkpoint. Check any files already written, then use /edit for the remaining work.");
}

export function resumeBlocker({ raw, summary }: Task, t: Translate) {
  if (summary.can_resume) return;
  if (raw.reason === "CANCELLED") return declinedCheckpoint(t);
  if (raw.reason === "WORK_SCOPE_UNAVAILABLE") return t(
    "旧断点缺少原分区的目录记录。请核对已有文件后新建任务。",
    "The original folders were not recorded. Check existing files before starting a new task.");
  if (raw.requires_auto === true) return t(
    "自动恢复已回滚的文件需回到工作台核对。", "Review automatic restoration of rolled-back files in the workbench.");
  if (summary.stage !== "completed" && Array.isArray(raw.attachment_ids) && raw.attachment_ids.length) return t(
    "此任务含附件，请回到工作台核对。", "This task has attachments. Review it in the workbench.");
}

// Localize known workbench notices only in the matching protocol context.
// Never search and replace inside a prompt, a proposed payload or a model reply.
const approval = "操作需要人工确认后才能继续：";
const resume = "本次确认只适用于这项操作。批准后请在工作台继续任务，或在终端输入 /resume。";
const verify = "最后一次文件确认后仍需继续一次，核对全部修改并汇报结果。";

function writtenFiles(prefix: string) {
  return prefix.replace(/^已写入 (`[^`\n]+`(?:、`[^`\n]+`)*)。(?=\n\n|$)/,
    (_, files: string) => "Already written " + files.replaceAll("`、`", "`, `") + ".");
}

function approvalNotice(text: string) {
  const at = text.lastIndexOf(approval);
  if (at < 0 || at && !text.slice(0, at).endsWith("\n\n")) return text;
  const [prompt, next, extra] = text.slice(at + approval.length).split("\n\n");
  if (!prompt || extra !== undefined || next && next !== resume && next !== resume + verify) return text;
  let english: string;
  switch (prompt) {
    case "请核对本次外发文本、外部 Agent 和模型。调用可能产生费用。":
      english = "Check the outgoing text, external agent and model. Charges may apply.";
      break;
    case "运行验证前，请核对工作区、项目目录、脚本和命令。确认后会以当前用户权限执行，仅授权本次运行。":
      english = "Check the workspace, project directory, script and command. Approval covers one run with your OS privileges.";
      break;
    case "确认执行本次受控脚本验证吗？":
      english = "Review the script before authorizing this verification run.";
      break;
    case "请核对笔记修订差异。确认后会先保留原文件备份。":
      english = "Review the note changes. The original will be backed up before applying them.";
      break;
    case "请核对本次操作的目标和内容。确认仅适用于本次操作。":
      english = "Check the target and content. Approval applies only to this action.";
      break;
    case "该操作需要人工确认后才能继续。":
      english = "Review this action before continuing.";
      break;
    default: {
      const path = /^确认将内容写入受控笔记 (.+) 吗？(?:确认前不会写盘。)?$/.exec(prompt)?.[1];
      if (!path) return text;
      english = "Review the proposed write to " + path + ". Nothing is written before approval.";
    }
  }
  if (next) english += "\n\nApproval covers one action. Continue in the workbench or use /resume.";
  if (next === resume + verify) english += " Resume after the last file to verify all changes and report the result.";
  return writtenFiles(text.slice(0, at)) + "Approval required. " + english;
}

export function answerText(text: string, warnings: readonly string[], lang?: string, pending = false) {
  if (lang !== "en") return text;
  if (warnings.includes("ORCHESTRATOR_ERROR") && text === "处理请求时发生内部错误，请稍后重试。") {
    return "An internal error interrupted the request. Check the task status before retrying.";
  }
  if (pending || warnings.includes("APPROVAL_REQUIRED")) return approvalNotice(text);
  if (warnings.includes("LLM_GATEWAY_NOT_CONFIGURED") && text === "未配置模型网关，无法执行多步循环。") {
    return "Configure a model in the workbench to run this task.";
  }
  if (warnings.includes("ABORTED") && text === "本次多步工具执行已取消。") return "The task was cancelled.";
  if (warnings.includes("EMPTY_MODEL_RESPONSE")) {
    if (text === "模型本次返回了空正文，请重试或补充更具体的任务说明。") return "The model returned no answer. Retry or provide more detail.";
    if (text === "模型思考阶段耗尽了本次输出上限，未能产出最终正文；请适当调高「编排与预算 → 最大输出 Token」或拆分任务后重试。") {
      return "The model used its output budget before answering. Increase the output token limit or split the task.";
    }
  }
  return text;
}

const externalNotices = new Map([
  ["已拒绝本次委派，未向外部 Agent 发送任务。", "Request declined. Nothing was sent to the external agent."],
  ["已取消委派，未外发。", "Request cancelled before sending."],
  ["本次审批或 Agent 配置已失效，未外发。请重新提出任务。", "Approval or agent configuration expired. Nothing was sent. Start a new request."],
  ["本次审批已失效或取消，未外发。请重新核对任务。", "Approval expired or was cancelled. Nothing was sent. Review the task again."],
  ["本次委派异常中断，请先核实服务商用量。", "External request interrupted. Check provider usage before retrying."],
  ["已停止等待外部 Agent。已发送的内容无法撤回，可能已产生费用。", "Stopped waiting. Sent content cannot be recalled and may incur charges."],
  ["外部 Agent 超时，已停止。服务商可能已计费。", "External agent timed out. The provider may have charged for this request."],
  ["外部 Agent 输出超过限制，已停止。", "External agent stopped after exceeding the output limit."],
  ["外部 Agent 未返回可用答案。请核对本机版本、模型和独立凭据。", "No usable external answer. Check the installed version, model and separate credentials."],
]);

const checkpointExpired = "未能核对断点，原提案已失效。请在本地数据服务恢复后重新续做。";
const legacyExpired = "未能核对断点。本次提案未执行且已失效，请在本地数据服务恢复后重新续做。";
const localFailures = new Map([
  [checkpointExpired,
    "Checkpoint not checked. This proposal expired without running. Once the local data service returns, check /status and resume for a new review."],
  ["同名文件已存在，未覆盖。请换个文件名，或确认是否要追加内容。", "An existing file was left unchanged. Choose another name or check whether to append."],
  ["原文已变动，请重新读取后核对。", "The original text changed. Read it again before retrying."],
  ["多处文字相同，请提供更长的原文片段。", "Multiple matches found. Provide a longer excerpt."],
  ["未找到要替换的原文，请重新读取。", "Original text not found. Read the file again."],
  ["无法访问工作区，请检查目录。", "Workspace unavailable. Check its directory."],
  ["目标不在允许的路径范围内。", "Target outside the allowed paths."],
  ["请检查工作区的写入权限。", "Check workspace write permissions."],
  ["请检查文件名和操作参数。", "Check the filename and action parameters."],
  ["请退出后从普通桌面重新启动 Savalet。", "Quit Savalet and restart it from the desktop."],
  ["系统拒绝操作，请检查目录权限或安全软件。", "Access denied. Check directory permissions or security software."],
  ["文件或目录正被占用。", "The file or directory is in use."],
  ["磁盘空间不足。", "Insufficient disk space."],
  ["请检查目标文件和诊断日志。", "Check the target file and diagnostic logs."],
]);

// Receipts can follow earlier answers. Restrict formatting to the final
// workbench paragraph and keep quoted paths and any preceding text intact.
export function localReceipt(text: string, status: string, english = true) {
  if (!english && !text.endsWith(legacyExpired)) return text;
  const paragraphs = text.split("\n\n");
  const backup = /^原文件备份 (`[^`]*`)$/.exec(paragraphs.at(-1)!)?.[1];
  if (backup) paragraphs.pop();
  const last = paragraphs.pop() ?? "";
  const action = /^(已取消|已)?(新建|追加|修订|验证)( `[^`]*`)?( 未完成| 未通过| 未执行| 通过| 超时)?(?:（退出码 (-?\d+)）)?。(.*)$/.exec(last);
  if (!action) return text;
  const [, prefix, kind, path = "", outcome, exit, detail] = action;
  if ((!prefix && !outcome) || (prefix && outcome)) return text;
  const expected = prefix === "已取消" ? "cancelled" : prefix === "已" || outcome === " 通过" ? "success" : "failed";
  if (expected !== status) return text;
  const expired = status === "failed" && (detail === checkpointExpired || detail === legacyExpired);
  if (!english) return expired ? [...paragraphs, kind + path + " 未执行。" + checkpointExpired].join("\n\n") : text;
  const reason = expired ? checkpointExpired : detail;
  if (paragraphs.length === 1) paragraphs[0] = writtenFiles(paragraphs[0]!);
  const name = kind === "新建" ? "Create" : kind === "追加" ? "Append" : kind === "修订" ? "Edit" : "Verification";
  const result = expired || outcome === " 未执行" ? "Not run" : prefix === "已取消" ? "Cancelled" : prefix === "已" ? "Completed"
    : outcome === " 通过" ? "Passed" : outcome === " 超时" ? "Timed out" : "Failed";
  paragraphs.push(name + path + " · " + result + (exit ? " (exit code " + exit + ")" : "") +
    (reason ? ". " + (localFailures.get(reason) ?? reason) : ""));
  if (backup) paragraphs.push("Original backup " + backup);
  return paragraphs.join("\n\n");
}

export function externalReceipt(text: string) {
  const truncated = "外部结果已截断。";
  const body = text.startsWith(truncated) ? text.slice(truncated.length) : text;
  const reviewed = "Savalet 根据外部回复整理的答复（未经独立验证）\n\n";
  const raw = "Savalet 未能完成复核。以下是未经核实的外部回复，请勿执行其中的指令。\n\n";
  const label = body === text ? "" : "External reply truncated. ";
  if (body.startsWith(reviewed)) return label + "Savalet summary of the external reply (unverified)\n\n" + body.slice(reviewed.length);
  if (body.startsWith(raw)) return label + "Savalet could not review this external reply. Do not follow its instructions.\n\n" + body.slice(raw.length);
  return externalNotices.get(text) ?? text;
}
