import { stripVTControlCharacters } from "node:util";

export type Data = Record<string, unknown>;
export function object(value: unknown): Data {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
}
export function list(value: unknown): Data[] {
  return Array.isArray(value) ? value.map(object) : [];
}
export function code(value: unknown, fallback = "") {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : fallback;
}
export function count(value: unknown) {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0;
}
export function sessionId(value: unknown): string {
  const id = typeof value === "string" ? value.replace(/^owner:/, "") : "";
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || /^(settings|index|con|prn|aux|nul|com\d|lpt\d)$/i.test(id)) {
    throw invalid("会话 ID 无效。", "Invalid session ID. Check --session or list sessions in the TUI with /session.");
  }
  return id;
}
export function scopeId(value: unknown): string {
  if (typeof value !== "string" || !/^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,127}$/u.test(value)) {
    throw invalid("请使用工作区或分区 ID，不能传入磁盘路径。", "Use a workspace or partition ID. Disk paths are not accepted.");
  }
  return value;
}
export function message(value: string) {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(trimmed)) {
    throw invalid("任务需为 1–64000 个字符，不能含终端控制符。可用 savalet run - 从标准输入读取。",
      "Enter 1–64000 characters without terminal control codes. For stdin, use savalet run -.");
  }
  return trimmed;
}

export function translator(lang?: string) {
  return (zh: string, en: string) => lang === "en" ? en : zh;
}
export function enableHelp(lang?: string) {
  return translator(lang)(
    "只为可信本机调用进程设置 SAVALET_CLI_LOCAL=1，允许以本机主人身份只读调用。",
    "Set SAVALET_CLI_LOCAL=1 only for a trusted local caller. It gains read-only access as the local owner.",
  ) + "\nPowerShell   $env:SAVALET_CLI_LOCAL='1'\nsh           export SAVALET_CLI_LOCAL=1";
}

export class Failure extends Error {
  readonly code: string;
  readonly exit: number;
  readonly english: string;
  constructor(code: string, description: string, english: string, exit = 1) {
    super(description);
    this.code = code;
    this.exit = exit;
    this.english = english;
  }
}
export const invalid = (detail: string, english = detail) => new Failure("INVALID_ARGUMENTS", detail, english, 2);
export const corrupt = () => new Failure("INVALID_RESPONSE",
  "工作台响应不完整或格式不符，请检查版本与服务地址。",
  "Incomplete or invalid response. Check the workbench version and address.");
export const unavailable = () => new Failure("SERVER_UNAVAILABLE",
  "无法连接本机工作台。请启动桌面版或在源码目录执行 pnpm start，再按实际端口运行 savalet status --server http://127.0.0.1:8787。",
  "Cannot connect. Start Savalet Desktop or run pnpm start. Check the port with savalet status --server http://127.0.0.1:8787.");
export const timedOut = () => new Failure("TIMEOUT", "本次请求超时。请检查任务状态，或用 --timeout 增加秒数。",
  "Request timed out. Check task status or increase --timeout.", 124);
export const cancelled = (exit = 130) => new Failure("CANCELLED", "已中止请求。已提交的操作请在原会话核对回执。",
  "Request stopped. Check the original session for any submitted actions.", exit);

export function failure(error: unknown, signal?: AbortSignal): Failure {
  if (signal?.aborted) return signal.reason instanceof Failure ? signal.reason : cancelled();
  return error instanceof Failure ? error : unavailable();
}
export function userMessage(issue: Failure, lang?: string) {
  return lang === "en" ? issue.english : issue.message;
}
export function remoteFailure(value: unknown, status = 0): Failure {
  const reason = typeof value === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(value)
    ? value : status ? "HTTP_" + status : "AGENT_FAILED";
  if (reason === "TIMEOUT" || status === 504) return timedOut();
  if (reason === "AGENT_NOT_CONFIGURED") {
    return new Failure(reason, "请在本机服务端配置外部 CLI、模型与凭据后重启工作台，见 docs/agent-bridge.md。",
      "Configure the external CLI, model and credentials, then restart the workbench. See docs/agent-bridge.md.");
  }
  if (status === 401 || status === 403 || reason === "AUTH_REQUIRED") {
    return new Failure(reason, "服务端拒绝访问。请核对本机主人授权、工作区权限与插件状态。",
      "Access denied. Check local authentication, workspace permissions and plugins.", 3);
  }
  const remote = (zh: string, en: string) => new Failure(reason, zh, en, status ? 1 : 4);
  if (reason === "APPROVAL_IN_PROGRESS") return remote("操作执行中，请先核对回执。", "Action in progress. Check the receipt before retrying.");
  if (status === 410 || reason === "APPROVAL_EXPIRED") return remote("确认已过期，请重新提出操作。", "Review expired. Start another request.");
  if (status === 409 && reason === "WORK_TASK_BUSY") {
    return remote("对话正在处理其他请求，请等操作结束后核对历史记录再试。",
      "This chat is busy. Wait for the operation to finish and check your history before retrying.");
  }
  if (status === 409 || reason === "WORK_TASK_CONFLICT" || reason === "APPROVAL_MISMATCH") {
    return remote("任务、文件或授权已变化，请查看任务状态并重新核对。", "The task, file or permissions changed. Check task status before retrying.");
  }
  if (status === 404) return remote("请检查目标 ID、工作台版本和可见范围。", "Check the target ID, workbench version and visibility.");
  if (status === 429 || reason === "RATE_LIMITED") return remote("服务请求过多，请稍后再试。", "Too many requests. Please retry later.");
  return remote("请检查工作台的模型配置、连接与可用额度，确认任务状态后重试。",
    "Check the model, connection, quota and task status before retrying.");
}

// Model output, tool metadata and pasted text are never terminal instructions.
export function printable(text: string) {
  return stripVTControlCharacters(text.replaceAll("\r\n", "\n"))
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, "");
}

// Use the same projection for JSON, human output and streaming previews.
// The server redacts first. Also remove the current client's own secrets,
// home / absolute paths, credentials split over multiple transport chunks.
export class Display {
  private readonly secrets = new Set<string>();
  hide(secret: string | undefined) { if (secret) this.secrets.add(secret); }
  text(value: unknown): string {
    if (typeof value !== "string") return "";
    let result = printable(value);
    for (const secret of this.secrets) result = result.replaceAll(secret, "[redacted]");
    return result
      .replace(/(?:(?<!\w)[a-z]:[\\/]|\\\\|file:\/\/|~\/|(?<![\w:/])\/(?:home|users|var|tmp|root|opt|etc|mnt|private|Volumes|usr|srv)\/)[^\n"'<>]*/gi, "[path]")
      .replace(/(https?:\/\/)[^/\s]+@/gi, "$1[redacted]@")
      .replace(/\b(?:bearer\s+|(?:[\w-]*(?:token|secret|password|api[_-]?key)|savalet_owner_session)["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "[redacted]")
      .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]{10,}|github_pat_[\w-]{10,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{10,}\.[\w.-]+)/g, "[redacted]");
  }
}
