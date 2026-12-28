import { APPROXIMATE_MATCH_NOTE, type ToolCall, type ToolResult } from "@savalet/contracts";
import { focusExcerpt, redactText, redactToolResult } from "@savalet/policy-core";
import { MAX_AGENT_OBSERVATION_CHARS, isRecord, safeLabel } from "../shared.ts";

export const FULL_READ_LABEL = "工作区、路径、全文 ";

export function isPatchTool(name: string): boolean {
  return name === "research.patch_note" || name === "local_notes.patch";
}

function shortHit(hit: unknown, chars: number, query: string): unknown {
  if (!isRecord(hit)) return hit;
  const { evidence_id, doc_id, title, locator, text, text_truncated } = hit;
  return {
    evidence_id, doc_id, title: typeof title === "string" ? title.slice(0, 100) : undefined,
    ...(isRecord(locator) ? {
      workspace_id: locator.workspace_id, path: locator.path, start_line: locator.start_line, end_line: locator.end_line,
    } : {}),
    ...(typeof text === "string" ? {
      text: focusExcerpt(text, query, chars).text, text_truncated: !!text_truncated || text.length > chars,
    } : {}),
  };
}

function compactObservationContent(toolName: string, rawContent: Record<string, unknown>): Record<string, unknown> {
  const content = { ...rawContent };
  if (toolName === "workspace.list_files" && Array.isArray(content.entries)) {
    // The parent directory is already in rel_dir. Avoid repeating it for every entry.
    content.entries = content.entries.map((entry) => isRecord(entry) && typeof entry.name === "string"
      ? entry.name + (entry.kind === "dir" ? "/" : "") : entry);
  }
  if (toolName === "catalog.query" && Array.isArray(content.files)) {
    content.files = content.files.map(file => {
      if (!isRecord(file)) return file;
      const { doc_id, workspace_id, rel_path, index_state, text_available, size_bytes, source_updated_at } = file;
      return { doc_id, workspace_id, rel_path, index_state, text_available, size_bytes, source_updated_at };
    });
  }
  // 去除与主字段重复的冗余副本，避免观测窗口被同一份文本占用双倍长度而提前截断。
  if (Array.isArray(content.hits) && Array.isArray(content.evidences)) {
    delete content.evidences;
  } else if ((typeof content.text === "string" || (toolName === "workspace.read_file" &&
      typeof content.content === "string")) && Array.isArray(content.evidences)) {
    delete content.evidences;
  }
  if (toolName === "knowledge.outline" && Array.isArray(content.nodes) && typeof content.markdown === "string") {
    delete content.markdown;
  }
  if (toolName === "research.outline_read" && content.matched_node && content.evidence && content.outline) {
    delete content.outline;
  }
  return content;
}

export function formatToolObservation(call: ToolCall, rawResult: ToolResult, compact = false, queryRef?: number): string {
  const result = redactToolResult(rawResult);
  if (compact && result.status === "success" && !result.truncated && !result.content.truncated &&
      !result.evidence_ids.length && !result.next_cursor && !result.content.next_cursor && result.content.source === undefined) {
    const { workspace_id, rel_path, start_line, end_line, total_lines, content } = result.content;
    if (call.tool_name === "workspace.read_file" && start_line === 1 && (result.content.start_column ?? 1) === 1 &&
        typeof total_lines === "number" && end_line === total_lines && typeof content === "string" &&
        total_lines === content.split("\n").length) {
      const full = FULL_READ_LABEL + JSON.stringify([workspace_id, rel_path, content]);
      if (full.length <= MAX_AGENT_OBSERVATION_CHARS) return full;
    }
  }
  const detail = result.content.error_detail;
  const osDenied = (call.tool_name === "local_notes.write" || isPatchTool(call.tool_name)) &&
    result.status === "failed" && detail && typeof detail === "object" &&
    "code" in detail && (detail.code === "EPERM" || detail.code === "EACCES");
  const targetExistsHint =
    call.tool_name === "local_notes.write" &&
    result.status === "failed" &&
    result.content.reason_code === "TARGET_EXISTS"
      ? /\.(?:xlsx|docx|pptx)$/i.test(String(call.arguments.rel_path))
        ? "Office 文件只能新建。目标已存在，请告知用户并确认新的文件名。"
        : "目标文件已存在（mode=create 不会覆盖已有文件）。若要精确修改已有内容，请先读取原文再调用精确修订工具；若要在末尾追加，请传 mode='append'。"
      : undefined;
  const meta = {
    tool_name: safeLabel(call.tool_name),
    ...(queryRef ? { query_ref: queryRef } : {}),
    status: result.status,
    ...(osDenied ? { diagnosis: "message" in detail && detail.message === "WINDOWS_LOW_INTEGRITY"
      ? "Savalet 在 Windows 低完整性环境中运行。请用户退出后从普通桌面启动新版，不要要求管理员权限或反复授权。"
      : "操作系统拒绝文件操作。告知用户失败阶段和错误码，请检查目录写权限或安全软件。不要要求重复授权插件，不要自动换路径或重试。" } : {}),
    ...(targetExistsHint ? { hint: targetExistsHint } : {}),
    evidence_ids: result.evidence_ids,
    truncated: result.truncated,
    next_cursor: result.next_cursor,
  };
  const content = compactObservationContent(call.tool_name, result.content);
  if ((call.tool_name === "dsh.search" || call.tool_name === "mcp.read") && Array.isArray(content.request_terms)) {
    content.hint = "request_terms 是本轮用户原词。若要继续，请选相关实体或短语单独查询，不要将这些词拼接或当作证据。";
  }
  if ((call.tool_name === "skill.read" || call.tool_name === "mcp.read") &&
      result.status === "success" && Array.isArray(content.candidates)) {
    // Fixed advice only. Labels and snippets stay inside the untrusted result.
    content.hint = (content.matched === 0
      ? "没有匹配依据，不要默认选首项。"
      : content.ambiguous ? "有多个相近候选，按用户意图核对用途，无法区分时请先询问。" : "") +
      (call.tool_name === "skill.read" ? "选定后传 name 阅读。" : "选定后传 service 和 tool，仅 needs_query 时附用户原词 query。") +
      (content.unseen_offset === null ? "已看过全部候选。缺少匹配时说明缺口。" :
        Number.isSafeInteger(content.unseen_offset) ? "本页没有新候选。要看未浏览的条目，传 discover=true 和 offset=unseen_offset，省略 query。" :
        content.next_offset === undefined ? "" : "翻页保留 discover 和原 query，offset 取 next_offset。");
  }
  const limit = MAX_AGENT_OBSERVATION_CHARS;
  const label = `工具 ${meta.tool_name} 返回：`;
  const full = JSON.stringify({ ...meta, content });
  if (full.length <= limit) return label + full;
  // Trim whole rows, not the serialized JSON. Never advance past an unseen file.
  if (call.tool_name === "catalog.query" && Array.isArray(content.files)) {
    const files = content.files.filter(isRecord);
    const count = files.length;
    const offset = typeof call.arguments.offset === "number" ? call.arguments.offset : 0;
    while (files.length) {
      const next_cursor = files.length < count ? `offset:${offset + files.length}` : meta.next_cursor;
      const row = JSON.stringify({ ...meta, truncated: true, next_cursor, content: { files, total: content.total } });
      if (row.length <= limit) return label + row;
      files.pop();
    }
  }
  // Give each result a snippet and a location instead of losing later hits.
  if (call.tool_name === "knowledge.search" && Array.isArray(content.hits)) {
    const query = typeof call.arguments.query === "string" ? call.arguments.query : "";
    for (const size of [900, 480, 240, 120, 48, 0]) {
      const hits = content.hits.map((hit) => shortHit(hit, size, query));
      const row = JSON.stringify({ ...meta, truncated: true, content: {
        ...(content.match_note === APPROXIMATE_MATCH_NOTE ? { match_note: APPROXIMATE_MATCH_NOTE } : {}), hits,
      } });
      if (row.length <= limit) return label + row;
    }
  }
  const preview = JSON.stringify(content);
  for (let size = limit - 300; size > 0; size = Math.floor(size * 0.75)) {
    const row = JSON.stringify({ ...meta, truncated: true, content: { preview: preview.slice(0, size) } });
    if (row.length <= limit) return label + row;
  }
  return label + JSON.stringify({ tool_name: meta.tool_name, status: meta.status, truncated: true });
}

export function describeToolCall(call: { tool_name: string; arguments: Record<string, unknown> }): string {
  const args = call.arguments ?? {};
  const priorityKeys = [
    "query", "name_contains", "path_prefix", "url", "path_pattern", "rel_path", "rel_dir", "doc_id", "section_query",
    "runner", "path", "workspace_id", "key", "scope",
  ];
  for (const key of priorityKeys) {
    const value = args[key];
    if (typeof value === "string" && value.length > 0) {
      return `${key}: ${value}`;
    }
  }
  return typeof args.offset === "number" ? `offset: ${args.offset}` : call.tool_name;
}

export function confirmedWrite(name: string, result: ToolResult): string | undefined {
  if (result.status !== "success" || (name !== "local_notes.write" && !isPatchTool(name))) return;
  const { rel_path, bytes_written } = result.content;
  if (typeof rel_path !== "string" || !rel_path || rel_path.length > 256 ||
      typeof bytes_written !== "number" || !Number.isSafeInteger(bytes_written) || bytes_written < 0 ||
      /^[\\/]|[:\x00-\x1f`<>]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rel_path) ||
      redactText(rel_path) !== rel_path) return;
  return rel_path;
}

export function describeToolResult(name: string, result?: ToolResult): string {
  if (!result) return "调用已停止";
  if (name === "dsh.search") {
    if (result.status === "success" && Array.isArray(result.content.hits)) return "DSH · " + result.content.hits.length + " 条片段";
    const reason = result.content.reason_code;
    if (reason === "DSH_CHANGED" || reason === "DSH_AUTH_FAILED") return "DSH 连接已变化，请重新配对";
    if (reason === "DSH_DENIED" || reason === "EXTENSION_REVOKED") return "DSH 检索未获授权";
    if (reason === "INVALID_ARGUMENTS") return "请从本轮消息摘取检索词";
    return "DSH 暂时无法检索";
  }
  if (name === "skill.read" || name === "mcp.read") {
    const reason = result.content.reason_code;
    if (reason === "EXTENSION_REVOKED") return "扩展已停用或授权已撤销";
    if (reason === "MCP_REAPPROVAL_REQUIRED") return "工具定义已更改，请重新授权";
    if (reason === "MCP_UNAVAILABLE") return "本机 MCP 服务不可用或未返回文本";
    if (reason === "INVALID_ARGUMENTS") return name === "skill.read"
      ? "请核对技能名称、参考资料和阅读位置" : "请核对已授权的工具和本轮查询词";
    if (result.status === "success" && Array.isArray(result.content.candidates)) {
      const label = name === "skill.read" ? "技能" : "MCP 工具";
      if (!result.content.candidates.length) return "本页没有候选";
      if (result.content.matched === 0) return label + "暂无明确匹配";
      return "已查看 " + result.content.candidates.length + " 个" + label + "候选" +
        (result.content.ambiguous ? "，有多个相近选项" : "");
    }
    if (result.status === "success") return name === "skill.read"
      ? "已读取技能资料" : Array.isArray(result.content.tools) ? "已查看授权工具" : "已查询本机服务";
  }
  if (name === "workspace.read_file" && result.content.reason_code === "PATH_NOT_FOUND") return "指定路径未找到文件";
  if (result.status === "failed") {
    const reason = result.content.reason_code;
    if (reason === "INDEX_STALE") return "文件已更改，请刷新索引";
    if (reason === "UNSUPPORTED_CONTENT") return result.content.index_state === "pending" ? "正在索引" : "暂无可读正文";
    if (reason === "FILE_TOO_LARGE") return "文件超过直接读取上限";
    if (reason === "DOCUMENT_UNAVAILABLE") return "当前文档不可用";
    if (reason === "INVALID_RANGE") return "行号超出正文范围";
    if (reason === "NOT_A_FILE") return "此路径是目录";
  }
  if (result.status !== "success") {
    return { pending_approval: "等待确认", denied: "权限不足，未执行", cancelled: "已取消", failed: "执行失败" }[result.status];
  }
  const { files, total, nodes, hits, changes, entries, matches, start_line, end_line, total_lines } = result.content;
  if (name === "catalog.query" && Array.isArray(files)) {
    if (!files.length) return total ? "本页没有文件" : "没有匹配的文件";
    return typeof total === "number" && total > files.length
      ? `显示 ${files.length} 个文件，共 ${total} 个` : `找到 ${files.length} 个文件`;
  }
  const written = confirmedWrite(name, result);
  if (written) return `已写入 ${written}`;
  if (name === "workspace.read_file" && typeof start_line === "number" && typeof end_line === "number") {
    if (total_lines === 0) return "文件为空";
    if (typeof total_lines !== "number") return "第 " + start_line + "–" + end_line + " 行";
    if (end_line < start_line) return "已到文件末尾";
    return `第 ${start_line}–${end_line} 行，共 ${total_lines} 行`;
  }
  if (Array.isArray(entries)) return `${entries.length} 项${result.truncated ? "，仅显示部分" : ""}`;
  if (name === "workspace.search_files") {
    const found = Array.isArray(matches) ? `${matches.length} 处匹配` : `${Array.isArray(files) ? files.length : 0} 个文件`;
    if (result.truncated) return found + "，仅搜索部分内容";
    const { scanned_files, skipped_files } = result.content;
    if (typeof skipped_files === "number" && skipped_files > 0) {
      return found + "，已查 " + scanned_files + " 个文本，跳过 " + skipped_files + " 个文件";
    }
    return found;
  }
  if (Array.isArray(nodes)) return `${nodes.length} 个章节`;
  if (Array.isArray(changes)) return `${changes.length} 条变更`;
  if (Array.isArray(hits) && !hits.length) return "没有找到相关内容";
  return result.evidence_ids.length ? `返回 ${result.evidence_ids.length} 条证据` : "已完成";
}
