import { PARSED_DOCUMENT_NAME, type RequestContext, type ToolCall } from "@savalet/contracts";
import { declinesFileChanges, namedFileTask } from "@savalet/router";
import { checkRelativePathSafety } from "@savalet/policy-core";

const TEXT_FILE = /[\w\u4e00-\u9fff-]\.(?:md|markdown|mdx|txt|csv|tsv|log|[jt]sx?|[cm]js|jsonl?|py|rs|toml|ya?ml|css|html|sql)\b/i;

export function readableTextPath(path: string): boolean {
  const match = TEXT_FILE.exec(path);
  return !!match && match.index + match[0].length === path.length;
}

function singleWorkspace(ctx: RequestContext): string | undefined {
  if (ctx.viewer.role !== "owner" || ctx.strict_grounding || ctx.session_window?.attachments_context ||
      ctx.message.length > 240) return;
  return ctx.location?.workspace_id;
}

// A narrower tool list is a hint, not a permission. Every call still goes through the request runtime.
export function firstFileTool(ctx: RequestContext): string | undefined {
  if (!singleWorkspace(ctx)) return;
  const text = ctx.message.trim();
  const task = namedFileTask(text);
  if (ctx.interaction_mode !== "work" && task !== "read") return;
  if (task === "edit" || /https?:|删除|批注|验证|脚本|记住|\b(?:run|verify)\b/i.test(text)) return;
  if (!declinesFileChanges(text) && /写入|新建|创建|修改|替换|保存|修订|\b(?:write|create|edit|update|save)\b/i.test(text)) return;
  if (/(?:文件名|文档名|路径)(?:中|里)?(?:包?含|带有)|\b(?:file\s*name|path)\s+(?:contains?|containing)\b/i.test(text)) {
    return "catalog.query";
  }
  if (task === "read" && (TEXT_FILE.test(text) || PARSED_DOCUMENT_NAME.test(text)) && !/\*|全文检索|搜索|目录下|查找|\b(?:search|find|grep)\b/i.test(text)) {
    return "workspace.read_file";
  }
}

export function fileTaskGuidance(tool: string, readCompleted: boolean): string {
  if (tool === "research.patch_note" || tool === "local_notes.patch") {
    return "已读取用户点名的文件。核对原文后，只用精确修订工具提出指定位置的精确替换。原文不符时说明差异。";
  }
  if (tool === "local_notes.write") return "按目标文件格式提交一次结构化的创建请求，勿把工具参数当作普通文本返回。";
  if (tool === "workspace.aggregate") return "先传入主表和可选的 join_path 查看字段，再按用户要求对完整数据计算。";
  if (tool === "catalog.query") return "先按名称片段定位文件。找到唯一目标后直接读正文。";
  return readCompleted
    ? "已读到目标文件。信息足够就直接回答，缺具体行时再续读。"
    : "直接读取目标文件。只问结尾时先传 tail_lines（未指定行数可取 8），不从头翻页。找不到时再扩大搜索。";
}

// Only a short list of literal paths directly following a read command. Descriptions,
// line ranges and indirection stay with the model. Never infer a name from a document.
const COMMAND = /^(?:(?:不要联网|不联网|只读|无需联网)[,，;；\s]+)?(?:请你?|帮我|麻烦你?|先|直接|please\s+|\s)*(?:读取|阅读|查看|打开|读一下|读下|核对|(?:read|open|inspect|check)\s+)\s*/i;
const PATH = /^(?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]*[\\/])*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u;
const SEPARATOR = /^(?:和|与|以及|、|and\s+)\s*/i;
const QUOTES: Record<string, string> = { '"': '"', "'": "'", "「": "」", "《": "》", "“": "”", "\x60": "\x60" };

function takePath(input: string, includeDocuments = false) {
  const quote = QUOTES[input.charAt(0)];
  const rest = quote ? input.slice(1) : input;
  const plain = TEXT_FILE.exec(rest);
  const parsed = includeDocuments ? PARSED_DOCUMENT_NAME.exec(rest) : null;
  const match = parsed && (!plain || parsed.index < plain.index) ? parsed : plain;
  if (!match) return;
  const end = match.index + match[0].length;
  const path = rest.slice(0, end).replaceAll("\\", "/");
  if (!PATH.test(path) || !checkRelativePathSafety(path).allowed) return;
  if (quote && rest.charAt(end) !== quote) return;
  const tail = rest.slice(end + (quote ? 1 : 0));
  if (!/^(?:$|[\s。；，、？!！?,;：:]|\.(?:$|\s)|[的里中并]|和|与|以及)/u.test(tail)) return;
  return { path, tail: tail.trimStart() };
}

// An explicit replacement can start with a read. Never derive replacement text or
// construct a write here. The patch tool still checks the original and the policy.
export function patchSource(ctx: RequestContext): ToolCall | undefined {
  const workspace_id = singleWorkspace(ctx);
  const text = ctx.message.trim();
  if (!workspace_id || namedFileTask(text) !== "edit" ||
      /删除|运行|创建|新建|追加|另存|然后|同时|验证|记住|批注|https?:/i.test(text)) return;
  const command = /^(?:请你?|帮我|麻烦你?|直接|\s)*(?:把|将)\s*(?:(?:当前)?工作区[里中]?\s*)?/;
  if (!command.test(text)) return;
  const entry = takePath(text.replace(command, ""));
  if (!entry || TEXT_FILE.test(entry.tail) ||
      !/^(?:的|里|中)(?:的)?\s*\S.{0,140}?(?:替换|修订|改|修改|换|更新)(?:为|成)\s*\S/.test(entry.tail)) return;
  return { call_id: "read_before_edit", tool_name: "workspace.read_file", arguments: { workspace_id, rel_path: entry.path } };
}

// Only a self-contained review of one literal path qualifies for a single read.
// A general repo review still needs navigation, cross-references and multiple calls.
export function reviewSource(ctx: RequestContext): ToolCall | undefined {
  const workspace_id = singleWorkspace(ctx);
  const head = /^(?:请你?|帮我|麻烦|直接|\s)*(?:审查|评审|审阅|(?:review|audit)\s+)\s*(?:(?:当前)?(?:仓库|工作区|项目)[里的中]*\s*)?/i;
  const text = ctx.message.trim();
  if (!workspace_id || !head.test(text) || /不要读|别读|禁止|涉及|依赖|调用方|测试|其他文件|跨文件|修复|修改为|修改成|https?:|(?:do not|don't) read|dependenc|callers|tests/i.test(text)) return;
  const file = takePath(text.replace(head, ""));
  if (!file || TEXT_FILE.test(file.tail)) return;
  return { call_id: "review_source", tool_name: "workspace.read_file", arguments: { workspace_id, rel_path: file.path } };
}

export function initialReads(ctx: RequestContext): ToolCall[] | undefined {
  const text = ctx.message.trim();
  const workspace = ctx.location?.workspace_id;
  if (!workspace || firstFileTool(ctx) !== "workspace.read_file" || !COMMAND.test(text)) return;
  let tail = text.replace(COMMAND, "");
  const paths: string[] = [];
  while (true) {
    const entry = takePath(tail, true);
    if (!entry || paths.length >= 3 || paths.includes(entry.path)) return;
    paths.push(entry.path);
    tail = entry.tail;
    if (!SEPARATOR.test(tail)) break;
    tail = tail.replace(SEPARATOR, "");
  }
  if (/[\p{L}\p{N}_-]\.[a-zA-Z][a-zA-Z0-9]{0,12}\b/u.test(tail) ||
      /第\s*[\d一二三四五六七八九十百]+\s*(?:[至到-]\s*\d+\s*)?行|\blines?\s+\d|不要读|别读|先不读|不要打开|\b(?:unless|instead|don't read)\b/i.test(tail)) return;
  const last = /文件最后|尾部|结尾|末尾|最后\s*(?:\d+|几)?\s*行|\b(?:tail|last (?:\d+ )?lines?|end of (?:the )?file)\b/i.test(tail);
  const lines = tail.match(/(?:最后|结尾|末尾|last|tail)\s*([0-9]+)\s*(?:行|lines?)/i)?.[1];
  if ((last && paths.length > 1) || (lines && (Number(lines) < 1 || Number(lines) > 200))) return;
  return paths.map((rel_path, index) => ({
    call_id: index ? "direct_read_" + index : "direct_read",
    tool_name: "workspace.read_file",
    arguments: { workspace_id: workspace, rel_path, ...(last ? { tail_lines: lines ? Number(lines) : 8 } : {}) },
  }));
}
export function asksToStopIfMissing(message: string): boolean {
  if (/再找|继续找|再搜|其他目录|其他文件|其它文件|其他地方|建议|原因|\b(?:then|elsewhere|instead|why)\b/i.test(message)) return false;
  return /(?:未找到|找不到|没找到|没有找到|不存在|没有这个文件|找不着)[^。！？\n]{0,28}(?:就说|说明|告诉我|直接说|直说|即可|停止|不用再找|别猜|不要猜)/.test(message) ||
    /\bif (?:it is |it's )?(?:missing|not found|absent)\b.{0,30}\b(?:stop|say|tell|report)\b/i.test(message);
}
