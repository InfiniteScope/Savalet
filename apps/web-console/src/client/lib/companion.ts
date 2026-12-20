import type { WorkspaceInfo } from "./types.ts";

export type CaptureItem = File | { kind: "reply"; name: string; content: string };
export const CAPTURE_LIMIT = 12;

export function companionRestoreHint(tray: boolean, mac: boolean, en: boolean): string {
  if (!tray) return en
    ? "Open Settings → General → Floating window and choose Show."
    : "在「设置 → 常规 → 桌面悬浮窗」中点击「显示」。";
  if (mac) return en
    ? "Open the Savalet menu bar icon and choose Show companion."
    : "点击菜单栏的 Savalet 图标，选择「显示悬浮窗」。";
  return en
    ? "Right-click Savalet in the system tray and choose Show companion."
    : "右键托盘中的 Savalet 图标，选择「显示悬浮窗」。";
}

export function suggestedNoteTitle(text: string) {
  const line = text.trimStart().split(/\r?\n/, 1)[0].replace(/^#{1,6}\s+/, "").trim();
  if (!line) return "";
  const excerpt = Array.from(line).slice(0, 42).join("").replace(/[?？!！。.,，…\s]+$/u, "");
  const title = noteTitle(excerpt + ".md");
  return allowedNoteTitle(title) ? title : "";
}

export function replyNote(question: string, answer: string): CaptureItem {
  return { kind: "reply", name: suggestedNoteTitle(question), content: answer };
}

export function noteTitle(name: string): string {
  const title = name.replace(/\.[^.]+$/, "").replace(/[\u0000-\u001f<>:"/\\|?*]/g, "-")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  const clipped = Array.from(title).slice(0, 80);
  const encoder = new TextEncoder();
  while (clipped.join("").length > 100 || encoder.encode(clipped.join("")).length > 240) clipped.pop();
  return clipped.join("").replace(/[\s.]+$/g, "") || "Note";
}

export function allowedNoteTitle(name: string): boolean {
  const title = name.trim();
  return title.length > 0 && title.length <= 100 && !/^[.]|[\s.]$|[\u0000-\u001f<>:"/\\|?*]/.test(title) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(title) &&
    new TextEncoder().encode(title).length <= 240;
}

export function captureTargets(rows: WorkspaceInfo[]): WorkspaceInfo[] {
  return rows.filter(row => row.allow_owner_write === true && row.visibility &&
    !/^blog-public(?::|$)/.test(row.visibility) && (!row.default_depth || ["deep-index", "code-aware"].includes(row.default_depth)))
    .sort((a, b) => Number(Boolean(b.is_default_notes)) - Number(Boolean(a.is_default_notes)));
}

export function signalWorkbench(action: "sessions" | "knowledge") {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel("savalet:companion");
  channel.postMessage(action);
  channel.close();
}

export function captureError(code: string, en: boolean) {
  switch (code) {
    case "NOTES_DISABLED": return en ? "Enable Local file writing in Plugins." : "请先在官方插件开启「本地文件写入」。";
    case "CAPTURE_TEXT_TOO_LARGE":
    case "ATTACHMENT_TOO_LARGE":
      return en ? "Too large. Add its folder in Library instead." : "文件或正文过大，可在知识库添加原文件所在目录。";
    case "ATTACHMENT_UNREADABLE":
    case "ATTACHMENT_EMPTY_TEXT":
      return en ? "No text could be extracted. Check for a scanned or protected document." : "未提取到正文，请检查是否为扫描件或加密文档。";
    case "CAPTURE_UNSUPPORTED":
      return en ? "Use a text document, PDF, Office file, EPUB, PNG or JPEG." : "请拖入文本、PDF、Office 文档、电子书或 PNG、JPEG 图片。";
    case "EMPTY_ATTACHMENT":
      return en ? "This file is empty." : "文件是空的。";
    case "ATTACHMENT_FORBIDDEN": return en ? "Sensitive file type blocked." : "可能包含密钥，已停止解析。";
    case "TARGET_EXISTS": return en ? "Name already in use. Choose another." : "文件已存在，换个标题再保存。";
    case "ACTION_FORBIDDEN":
    case "SCOPE_FORBIDDEN": return en ? "Check write access for this folder." : "请检查目标目录是否允许写入。";
    case "WORKSPACE_EXISTS": return en ? "The library changed. Refresh destinations." : "知识库已变更，请刷新目录。";
    default: return en ? "Could not complete the operation. " + code : "操作未完成，请重试。 " + code;
  }
}
