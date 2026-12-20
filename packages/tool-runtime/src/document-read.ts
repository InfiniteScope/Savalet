import { IpcClientError, tailPage, textPage, type FileRecord, type SavaletdClient, type ToolResult } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";

export function hasDocumentText(file: FileRecord): boolean {
  return file.index_state === "indexed" || (file.index_state === "pending" && !!file.indexed_at);
}

const DOCUMENT_HINTS = new Map([
  ["UNSUPPORTED_CONTENT", "此文件暂无可读正文，查目录的索引状态或读取其他相关文件。"],
  ["INDEX_STALE", "文件已有变化，请刷新索引后读取当前版本。"],
  ["INVALID_RANGE", "行号超出正文范围，请检查行号或查看大纲。"],
  ["PATH_NOT_FOUND", "原文件已不在此前路径，请刷新目录。"],
  ["DOCUMENT_UNAVAILABLE", "此文档当前不可用，请从可见目录重新定位。"],
  ["INVALID_ARGUMENTS", "请按返回的行列游标续读。"],
  ["INVALID_EVIDENCE", "未取得可验证的正文。"],
]);

// A format/coverage error must not trigger a permission warning or suggest
// changing the workspace ACL. Never pass through backend paths or parser logs.
export function documentFailure(error: unknown): ToolResult {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  const message = error instanceof Error ? error.message : String(error);
  const reason = code || /SCOPE_FORBIDDEN|PATH_FORBIDDEN/.exec(message)?.[0] || "";
  const denied = ["SCOPE_FORBIDDEN", "PATH_FORBIDDEN", "ACTION_FORBIDDEN"].includes(reason);
  const hint = DOCUMENT_HINTS.get(reason);
  return { call_id: "", status: denied ? "denied" : "failed", evidence_ids: [], truncated: false,
    content: { reason_code: denied || hint ? reason : "TOOL_EXECUTION_FAILED", ...(hint ? { hint } : {}) } };
}

export async function readDocumentPage(ipc: SavaletdClient, request: {
  scopes: string[]; workspaceId?: string; docId: string;
  start: number; end: number; column: number; chars: number;
  file?: FileRecord; tail?: number;
}): Promise<ToolResult> {
  const { scopes, workspaceId, docId, file, tail, chars } = request;
  const failure = (code: string) => documentFailure({ code });
  const fetch = async (start_line: number, end_line: number) => {
    const result = await ipc.sliceDocument({ visible_scopes: scopes, doc_id: docId,
      ...(workspaceId ? { workspace_id: workspaceId } : {}), start_line, end_line });
    const ev = result.evidence;
    if (!ev?.evidence_id || !ev.locator || typeof ev.text !== "string" || !ev.source_type) throw new IpcClientError("INVALID_EVIDENCE", "文档校验失败");
    if (ev.source_type === "web") throw new IpcClientError("ACTION_FORBIDDEN", "文档校验失败");
    if (!scopes.includes(ev.visibility) || ev.doc_id !== docId ||
        (workspaceId && ev.locator.workspace_id !== workspaceId) ||
        (file && (ev.locator.path !== file.rel_path || ev.visibility !== file.visibility))) throw new IpcClientError("SCOPE_FORBIDDEN", "文档校验失败");
    if (file && file.content_hash !== ev.content_version) throw new IpcClientError("INDEX_STALE", "文档校验失败");
    return result;
  };
  try {
    let { start, end, column } = request;
    if (tail) {
      const { total_lines } = await fetch(1, 1);
      if (!total_lines) return failure("UNSUPPORTED_CONTENT");
      start = Math.max(1, total_lines - tail + 1);
      end = total_lines;
    }
    const result = await fetch(start, end);
    const first = result.evidence.locator.start_line ?? start;
    const lines = redactText(result.evidence.text, { preserve_line_breaks: true }).split(/\r\n|\n|\r/);
    let text: string, last: number, next: string | undefined, truncated: boolean;
    start = first;
    if (tail) {
      if (result.next_cursor || result.truncated || result.total_lines !== end) return failure("INDEX_STALE");
      const page = tailPage(lines, tail, chars);
      if (!page) return failure("INVALID_ARGUMENTS");
      text = page.text;
      start += page.start - 1;
      last = end;
      column = page.column;
      truncated = page.clipped;
    } else {
      const page = textPage(lines, first, column, chars);
      if (!page) return failure("INVALID_ARGUMENTS");
      text = page.text;
      last = page.end;
      next = page.next ?? result.next_cursor ?? (result.truncated ? "line:" + (last + 1) : undefined);
      truncated = !!next;
    }
    const evidence = {
      ...result.evidence,
      // Pages of one very long line can have the same backend line range.
      // Keep the first citation usable after reading its continuation.
      ...(column > 1 ? { evidence_id: result.evidence.evidence_id + "_c" + column } : {}),
      text, locator: { ...result.evidence.locator, start_line: start, end_line: last },
    };
    return {
      call_id: "", status: "success", truncated, ...(next ? { next_cursor: next } : {}),
      evidence_ids: [evidence.evidence_id],
      content: {
        ...(file ? {
          workspace_id: file.workspace_id, rel_path: file.rel_path, doc_id: docId,
          start_line: start, end_line: last, content: text, truncated, source: "index",
        } : { title: evidence.title, line_range: 'L' + start + '-L' + last, text, locator: evidence.locator }),
        ...(result.total_lines ? { total_lines: result.total_lines } : {}),
        ...(column > 1 ? { start_column: column } : {}),
        evidences: [evidence],
      },
    };
  } catch (error) {
    return documentFailure(error);
  }
}
