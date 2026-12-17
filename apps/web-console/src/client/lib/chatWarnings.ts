import { writeFailureLabel } from "./writeFailure.ts";
import type { TraceStep } from "./types.ts";

const LABELS: Record<string, string> = {
  ABORTED: "已停止",
  APPROVAL_REQUIRED: "还没有执行回执",
  BUDGET_EXHAUSTED: "本轮已达到执行上限",
  TOOL_CALL_LIMIT_REACHED: "已达到工具调用上限",
  TIMEOUT: "操作超时",
  EMPTY_MODEL_RESPONSE: "模型未返回正文",
  NO_EVIDENCE_FOUND: "没有找到可引用的资料",
  GENERAL_KNOWLEDGE_FALLBACK: "未命中本地资料，使用通用知识回答",
  WEB_SEARCH_UNAVAILABLE: "网页搜索暂不可用",
  EXTERNAL_EVIDENCE_UNTRUSTED: "含外部资料，请核对来源",
  WEB_SEARCH_RESULTS_UNTRUSTED: "含外部资料，请核对来源",
  WEB_TOOLS_NOT_CONFIGURED: "尚未配置网页工具",
  WEB_FETCH_URL_BLOCKED: "网页地址不在访问范围内",
  WEB_FETCH_FAILED: "未能读取网页",
  WEB_SEARCH_PROVIDER_FAILED: "网页搜索失败",
  SEARCH_FAILED: "检索失败",
  RERANK_DEGRADED: "重排暂不可用，按原顺序展示",
  LOCAL_FEATURE_SEARCH_FAILED: "本地检索未完成",
  SLICE_UNAVAILABLE: "无法读取原文片段",
  SOURCE_TIME_FALLBACK_USED: "部分变更显示的是检测时间",
  TAG_FILTER_USES_LEXICAL_SEARCH: "标签筛选使用关键词检索",
  TAG_INDEX_NOT_AVAILABLE: "标签索引暂不可用",
  TAG_SEARCH_FAILED: "标签检索失败",
  LLM_ERROR: "模型请求失败",
  TOOL_FAILED_REPEATED: "已停止重复尝试",
  TOOL_DENIED_REPEATED: "多次被拒，已停止",
  TOOL_ARGS_INVALID: "工具参数不完整，未执行",
  TOOL_CANCELLED: "操作已取消",
  TOOL_DENIED: "权限不足，未执行",
  TOOL_FAILED: "工具未能完成操作",
  USER_PROFILE_PREFIX_UNAVAILABLE: "本轮未能读取偏好",
  USER_PROFILE_WRITE_DENIED: "未保存偏好",
  HALLUCINATED_EVIDENCE: "已移除无法核实的引用",
  HALLUCINATED_EVIDENCE_CITATION: "已移除无法核实的引用",
  EVIDENCE_SCOPE_FORBIDDEN: "已排除不可见资料",
  EVIDENCE_SCOPE_FORBIDDEN_CITATION: "已排除不可见资料",
  WEB_EVIDENCE_REJECTED: "已排除无法核实的网页",
};

const INFO = new Set(["GENERAL_KNOWLEDGE_FALLBACK", "WEB_SEARCH_UNAVAILABLE", "EXTERNAL_EVIDENCE_UNTRUSTED",
  "WEB_SEARCH_RESULTS_UNTRUSTED", "TAG_FILTER_USES_LEXICAL_SEARCH", "ABORTED"]);

export function chatWarnings(warnings: string[], trace: TraceStep[] = []) {
  const shown = new Set<string>();
  const rows: { code: string; label: string; info: boolean }[] = [];
  for (const code of warnings) {
    const key = code.split(":", 1)[0];
    if (key === "BUDGET_EXHAUSTED" && (warnings.includes("TIMEOUT") || warnings.includes("TOOL_CALL_LIMIT_REACHED"))) continue;
    const file = writeFailureLabel(code, trace);
    const label = file !== code ? file : Object.hasOwn(LABELS, key) ? LABELS[key] : code;
    if (shown.has(label)) continue;
    shown.add(label);
    rows.push({ code, label, info: INFO.has(key) });
  }
  return rows;
}
