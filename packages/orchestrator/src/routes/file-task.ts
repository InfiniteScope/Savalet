import type { RequestContext, ToolCall } from "@savalet/contracts";
import { declinesFileChanges, namedFileTask } from "@savalet/router";
import { checkRelativePathSafety } from "@savalet/policy-core";

const TEXT_FILE = /[\w\u4e00-\u9fff-]\.(?:md|markdown|mdx|txt|csv|tsv|log|[jt]sx?|[cm]js|jsonl?|py|rs|toml|ya?ml|css|html|sql)\b/i;

export function readableTextPath(path: string): boolean {
  const match = TEXT_FILE.exec(path);
  return !!match && match.index + match[0].length === path.length;
}

// A narrower tool list is a hint, not a permission. Every call still goes through the request runtime.
export function firstFileTool(ctx: RequestContext): string | undefined {
  if (ctx.viewer.role !== "owner" || ctx.strict_grounding || ctx.session_window?.attachments_context ||
      !ctx.location?.workspace_id || ctx.message.length > 240) return;
  const text = ctx.message.trim();
  const task = namedFileTask(text);
  if (ctx.interaction_mode !== "work" && task !== "read") return;
  if (task === "edit" || /https?:|删除|批注|验证|脚本|记住|\b(?:run|verify)\b/i.test(text)) return;
  if (!declinesFileChanges(text) && /写入|新建|创建|修改|替换|保存|修订|\b(?:write|create|edit|update|save)\b/i.test(text)) return;
  if (/(?:文件名|文档名|路径)(?:中|里)?(?:包?含|带有)|\b(?:file\s*name|path)\s+(?:contains?|containing)\b/i.test(text)) {
    return "catalog.query";
  }
  if (task === "read" && TEXT_FILE.test(text) && !/\*|全文检索|搜索|目录下|查找|\b(?:search|find|grep)\b/i.test(text)) {
    return "workspace.read_file";
  }
}

// One explicit relative path immediately after a read command. Leave descriptions, ranges,
// ambiguous paths and multi-file tasks to the model. Never derive an argument from history or a tool.
const COMMAND = /^(?:(?:不要联网|不联网|只读|无需联网)[,，;；\s]+)?(?:请你?|帮我|麻烦你?|先|直接|please\s+|\s)*(?:读取|阅读|查看|打开|读一下|读下|核对|(?:read|open|inspect|check)\s+)\s*/i;
const PATH = /^(?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]*[\\/])*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u;

export function initialRead(ctx: RequestContext): ToolCall | undefined {
  const text = ctx.message.trim();
  const workspace = ctx.location?.workspace_id;
  if (!workspace || firstFileTool(ctx) !== "workspace.read_file" || !COMMAND.test(text)) return;
  const input = text.replace(COMMAND, "");
  const rest = input.replace(/^["'「《“\x60]/, "");
  const match = TEXT_FILE.exec(rest);
  if (!match) return;
  const end = match.index + match[0].length;
  const path = rest.slice(0, end);
  const tail = rest.slice(end);
  if (!PATH.test(path) || !checkRelativePathSafety(path).allowed ||
      (input !== rest && !/^["'」》”\x60]/.test(tail)) ||
      !/^(?:$|[\s"'」》”\x60。；，、？!！?,;：:]|\.(?:$|\s)|[的里中并])/u.test(tail) ||
      /[\p{L}\p{N}_-]\.[a-zA-Z][a-zA-Z0-9]{0,12}\b/u.test(tail) ||
      /第\s*[\d一二三四五六七八九十百]+\s*(?:[至到-]\s*\d+\s*)?行|\blines?\s+\d|不要读|别读|先不读|不要打开|\b(?:unless|instead|don't read)\b/i.test(tail)) return;
  const last = /文件最后|尾部|结尾|末尾|最后\s*(?:\d+|几)?\s*行|\b(?:tail|last (?:\d+ )?lines?|end of (?:the )?file)\b/i.test(tail);
  const lines = tail.match(/(?:最后|结尾|末尾|last|tail)\s*([0-9]+)\s*(?:行|lines?)/i)?.[1];
  if (lines && (Number(lines) < 1 || Number(lines) > 200)) return;
  return {
    call_id: "direct_read",
    tool_name: "workspace.read_file",
    arguments: { workspace_id: workspace, rel_path: path.replaceAll("\\", "/"),
      ...(last ? { tail_lines: lines ? Number(lines) : 8 } : {}) },
  };
}

export function asksToStopIfMissing(message: string): boolean {
  if (/再找|继续找|再搜|其他目录|其他文件|其它文件|其他地方|建议|原因|\b(?:then|elsewhere|instead|why)\b/i.test(message)) return false;
  return /(?:未找到|找不到|没找到|没有找到|不存在|没有这个文件|找不着)[^。！？\n]{0,28}(?:就说|说明|告诉我|直接说|直说|即可|停止|不用再找|别猜|不要猜)/.test(message) ||
    /\bif (?:it is |it's )?(?:missing|not found|absent)\b.{0,30}\b(?:stop|say|tell|report)\b/i.test(message);
}
