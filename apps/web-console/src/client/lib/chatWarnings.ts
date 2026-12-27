import { writeFailureLabel } from "./writeFailure.ts";
import { vendorMessage } from "./vendor-plugin.ts";
import { dshMessage } from "./dsh-bridge.ts";
import type { TraceStep } from "./types.ts";

const LABELS: Record<string, [string, string]> = {
  ABORTED: ["已停止", "Stopped"],
  APPROVAL_REQUIRED: ["还没有执行回执", "No execution receipt yet"],
  BUDGET_EXHAUSTED: ["本轮已达到执行上限", "Step limit reached"],
  TOOL_CALL_LIMIT_REACHED: ["已达到工具调用上限", "Tool call limit reached"],
  TIMEOUT: ["操作超时", "Timed out"],
  EMPTY_MODEL_RESPONSE: ["模型未返回正文", "The model returned an empty reply"],
  NO_EVIDENCE_FOUND: ["没有找到可引用的资料", "No citable sources found"],
  GENERAL_KNOWLEDGE_FALLBACK: ["未命中本地资料，使用通用知识回答", "No local matches. Answered from general knowledge."],
  WEB_SEARCH_UNAVAILABLE: ["网页搜索暂不可用", "Web search is unavailable"],
  EXTERNAL_EVIDENCE_UNTRUSTED: ["含外部资料，请核对来源", "Check the external sources"],
  WEB_SEARCH_RESULTS_UNTRUSTED: ["含外部资料，请核对来源", "Check the external sources"],
  WEB_TOOLS_NOT_CONFIGURED: ["尚未配置网页工具", "Web tools are not configured"],
  WEB_FETCH_URL_BLOCKED: ["网页地址不在访问范围内", "The URL is outside the allowed scope"],
  WEB_FETCH_FAILED: ["未能读取网页", "Could not read the web page"],
  WEB_SEARCH_PROVIDER_FAILED: ["网页搜索失败", "Web search failed"],
  SEARCH_FAILED: ["检索失败", "Search failed"],
  RERANK_DEGRADED: ["重排暂不可用，按原顺序展示", "Reranking unavailable. Showing the original order."],
  LOCAL_FEATURE_SEARCH_FAILED: ["本地检索未完成", "Local search did not finish"],
  SLICE_UNAVAILABLE: ["无法读取原文片段", "Could not read the source passage"],
  SOURCE_TIME_FALLBACK_USED: ["部分变更显示的是检测时间", "Some dates reflect when changes were detected"],
  TAG_FILTER_USES_LEXICAL_SEARCH: ["标签筛选使用关键词检索", "Using keyword search for tags"],
  TAG_INDEX_NOT_AVAILABLE: ["标签索引暂不可用", "Tag index unavailable"],
  TAG_SEARCH_FAILED: ["标签检索失败", "Tag search failed"],
  LLM_ERROR: ["模型请求失败", "Model request failed"],
  TOOL_FAILED_REPEATED: ["已停止重复尝试", "Stopped after repeated failures"],
  TOOL_DENIED_REPEATED: ["多次被拒，已停止", "Stopped after repeated denials"],
  TOOL_ARGS_INVALID: ["工具参数不完整，未执行", "Invalid tool arguments. Nothing ran for this call."],
  TOOL_CANCELLED: ["操作已取消", "Operation cancelled"],
  TOOL_DENIED: ["权限不足，未执行", "Operation denied"],
  TOOL_FAILED: ["工具未能完成操作", "Tool operation failed"],
  USER_PROFILE_PREFIX_UNAVAILABLE: ["本轮未能读取偏好", "Could not read preferences for this turn"],
  USER_PROFILE_WRITE_DENIED: ["未保存偏好", "Preference was not saved"],
  HALLUCINATED_EVIDENCE: ["已移除无法核实的引用", "Removed an unverified citation"],
  HALLUCINATED_EVIDENCE_CITATION: ["已移除无法核实的引用", "Removed an unverified citation"],
  EVIDENCE_SCOPE_FORBIDDEN: ["已排除不可见资料", "Excluded sources outside your access"],
  EVIDENCE_SCOPE_FORBIDDEN_CITATION: ["已排除不可见资料", "Excluded sources outside your access"],
  WEB_EVIDENCE_REJECTED: ["已排除无法核实的网页", "Removed an unverified web page"],
  LLM_GATEWAY_NOT_CONFIGURED: ["请先配置对话模型", "Set up a chat model first"],
  WORK_MODEL_RETRY: ["已重试模型请求", "Retried the model request"],
  WORK_SUMMARY_RETRY: ["已重新请求总结", "Requested a revised summary"],
  WORK_CALL_FORMAT_RETRY: ["已请模型修正工具调用格式", "Asked the model to correct the tool call format"],
  WORK_INTERRUPTED: ["任务中断，请核对进度", "Task interrupted. Check progress."],
  WORK_INCOMPLETE: ["尚有要求未完成", "Some requirements remain open"],
  WORK_WRITE_FAILED: ["部分写入失败，请核对文件", "Some writes failed. Check the files."],
  WORK_TEST_EDIT_PENDING: ["尚未检测到要求的测试改动", "Requested test changes are still missing"],
  WORK_SOURCE_GAP: ["部分指定资料尚未读取", "Some requested sources remain unread"],
  WORK_COMPARISON_UNAVAILABLE: ["无法核对原始数值，请查看修改前的备份", "Original values unavailable. Check a backup from before the edits."],
  WORK_ROLLED_BACK: ["本批修改已回滚", "This batch of edits was rolled back"],
  WORK_CONFLICT: ["文件或权限有变化，请核对工作区", "Files or permissions changed. Check the workspace."],
  READ_ONLY_TURN: ["本轮只读，未执行写入", "Read-only turn. No files written."],
  NO_WRITE_RECEIPT: ["没有写入回执，请核对文件", "No write receipt. Check the files."],
  WRITE_READBACK_MISMATCH: ["文件回读与预期不符", "File contents differ from the expected result"],
  TESTS_PENDING: ["尚无测试通过的执行回执", "No passing test result recorded"],
  UNSUPPORTED_COMPLETION: ["执行记录不足以确认完成", "Execution records do not confirm completion"],
  OFF_TARGET_WRITE_SKIPPED: ["已跳过目标范围外的写入", "Skipped a write outside the requested targets"],
  SOURCE_CHECK_PENDING: ["写入前仍需核对依据", "Check the sources before writing"],
  DUPLICATE_WRITE_SKIPPED: ["已跳过重复写入", "Skipped a duplicate write"],
};

const INFO = new Set(["GENERAL_KNOWLEDGE_FALLBACK", "WEB_SEARCH_UNAVAILABLE", "EXTERNAL_EVIDENCE_UNTRUSTED",
  "WEB_SEARCH_RESULTS_UNTRUSTED", "TAG_FILTER_USES_LEXICAL_SEARCH", "ABORTED", "WORK_MODEL_RETRY",
  "WORK_SUMMARY_RETRY", "WORK_CALL_FORMAT_RETRY", "DUPLICATE_WRITE_SKIPPED"]);

export function chatWarnings(warnings: string[], trace: TraceStep[] = [], en = false) {
  const shown = new Set<string>();
  const rows: { code: string; label: string; info: boolean }[] = [];
  for (const code of warnings) {
    const key = code.split(":", 1)[0];
    if (key === "BUDGET_EXHAUSTED" && (warnings.includes("TIMEOUT") || warnings.includes("TOOL_CALL_LIMIT_REACHED"))) continue;
    const file = writeFailureLabel(code, trace, en);
    const terminal = key === "APPROVAL_REQUIRED" && trace.some(step =>
      step.tool_name === "agent.delegate" && step.status === "pending_approval");
    const label = terminal ? (en ? "Review and approve /delegate in the original terminal only" : "请本人回原终端核对并审批 /delegate")
      : key.startsWith("COMPAT_") || key === "PLUGIN_UNAVAILABLE" || key === "PLUGIN_COMMAND_INVALID" ? vendorMessage(key, en)
      : key.startsWith("DSH_") ? dshMessage(key, en)
      : file !== code ? file : Object.hasOwn(LABELS, key) ? LABELS[key][en ? 1 : 0] : code;
    if (shown.has(label)) continue;
    shown.add(label);
    rows.push({ code, label, info: INFO.has(key) });
  }
  return rows;
}
