/**
 * 对话轮次定位刻度与侧边栏拖拽尺寸的纯计算模块。
 *
 * - 将扁平的 `ChatMessage[]` 聚合为「一问一答」的 `ChatTurn[]`，解决逐条消息打点偏移问题；
 * - 提取纯净的人类可读提问摘要与回复摘要（剥离 Markdown 围栏、粗体符号与原始引用标签噪声）；
 * - 精准计算当前阅读位置所属轮次（兼顾极短轮次、超长轮次、顶部与滚底贴合）；
 * - 计算左右侧边栏拖拽时的安全像素边界，确保中间主对话舞台始终保留充足阅读宽度。
 */

import type { ChatMessage, EvidenceSummary } from "./types.ts";

/** Keep the recent cards bounded while allowing any citation in this chat to be selected. */
export function chatEvidence(
  messages: readonly Pick<ChatMessage, "role" | "evidenceIds" | "evidences">[],
  selected: string | null,
): EvidenceSummary[] {
  const cards = new Map<string, EvidenceSummary>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    for (const evidence of message.evidences) {
      const id = evidence.evidence_id;
      if (!cards.has(id) && (cards.size < 60 || id === selected)) cards.set(id, evidence);
    }
    if (cards.size >= 60 && (!selected || cards.has(selected))) break;
  }
  // Older servers may return IDs alone. Never invent a source from the answer text.
  for (let i = messages.length - 1; i >= 0; i--) {
    if (cards.size >= 60 && (!selected || cards.has(selected))) break;
    const message = messages[i];
    if (message.role !== "assistant") continue;
    for (const id of message.evidenceIds) {
      if (!cards.has(id) && (cards.size < 60 || id === selected)) cards.set(id, { evidence_id: id });
    }
  }
  return [...cards.values()];
}

export interface ChatTurn {
  /** 1-based 轮次编号（与界面 `18 / 23` 展示一致）。 */
  turnNumber: number;
  totalTurns: number;
  /** 本轮唯一键（通常为用户消息 ID）。 */
  key: string;
  /** 点击圆点后滚动定位的目标消息 DOM ID（不含 `msg-` 前缀）。 */
  anchorMessageId: string;
  /** 本轮末尾消息 DOM ID（用于测量整轮占据的垂直区间）。 */
  endMessageId: string;
  /** 用户提问前若干字纯净摘要。 */
  userPreview: string;
  /** 助手回复前若干字纯净摘要。 */
  assistantPreview: string;
  /** 本轮是否正在流式生成回复。 */
  streaming: boolean;
  /** ISO 时间戳（若存在）。 */
  createdAt?: string;
  /** 格式化后的可读时间戳（例如 `2026年12月4日 15:33`）。 */
  timestampLabel: string;
}

export interface TurnVerticalSpan {
  top: number;
  bottom: number;
}

export interface SidebarClampInput {
  side: "left" | "right";
  requestedWidth: number;
  containerWidth: number;
  otherOpen: boolean;
  otherWidth: number;
}

export const LEFT_SIDEBAR_MIN = 216;
export const LEFT_SIDEBAR_MAX = 460;
export const RIGHT_SIDEBAR_MIN = 280;
export const RIGHT_SIDEBAR_MAX = 640;
export const CENTER_STAGE_MIN = 420;
export const WORKBENCH_CHROME_ALLOWANCE = 40; // 左右外边距 20px + 两条 10px 拖拽缝

/**
 * 将拖拽中的侧边栏目标宽度钳制在合法范围，确保中间舞台始终不低于 `CENTER_STAGE_MIN`。
 */
export function clampSidebarWidth(input: SidebarClampInput): number {
  const minW = input.side === "left" ? LEFT_SIDEBAR_MIN : RIGHT_SIDEBAR_MIN;
  const hardMax = input.side === "left" ? LEFT_SIDEBAR_MAX : RIGHT_SIDEBAR_MAX;
  const occupiedByOther = input.otherOpen ? Math.max(0, input.otherWidth) : 0;
  const availableForThis =
    input.containerWidth - WORKBENCH_CHROME_ALLOWANCE - CENTER_STAGE_MIN - occupiedByOther;
  const effectiveMax = Math.max(minW, Math.min(hardMax, Math.floor(availableForThis)));
  if (!Number.isFinite(input.requestedWidth)) return minW;
  return Math.max(minW, Math.min(effectiveMax, Math.round(input.requestedWidth)));
}

/**
 * 将 Markdown / 附件标记清洗为适合悬浮预览卡片阅读的纯净摘要文本。
 */
export function extractCleanSnippet(raw: string, maxChars: number): string {
  if (!raw || typeof raw !== "string") return "";
  let text = raw
    .replace(/\r\n/g, "\n")
    // 折叠多行代码块为简短占位
    .replace(/```[\s\S]*?```/g, " [代码] ")
    // 去掉行内代码反引号但保留内容
    .replace(/`([^`]+)`/g, "$1")
    // Markdown 链接 [label](url) -> label
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // 去掉内部引用编号噪声 [ev_xxx]
    .replace(/\[ev_[a-zA-Z0-9_-]+\]/g, "")
    // 去掉标题井号、列表符号与引用尖括号
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/gm, "")
    // 去掉加粗/删除线及边界斜体标记（保留 snake_case 标识符中的下划线，如 source_content_hash）
    .replace(/(\*\*|__|~~)/g, "")
    .replace(/(^|[\s(（【「])\*(?=[^*\s])|(?<=[^*\s])\*(?=[\s)）】」。，！？,.!?]|$)/g, "$1")
    .replace(/(^|[\s(（【「])_(?=[^_\s])|(?<=[^_\s])_(?=[\s)）】」。，！？,.!?]|$)/g, "$1")
    // 表格竖线转为空格
    .replace(/\|/g, " ")
    // 合并所有空白与换行
    .replace(/\s+/g, " ")
    .trim();

  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * 格式化悬浮卡片右下角的时间戳（仿 Antigravity：`2026年12月4日 15:33`）。
 */
export function formatTurnTimestamp(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const y = date.getFullYear();
  const m = date.getMonth() + 1;
  const d = date.getDate();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}年${m}月${d}日 ${hh}:${mm}`;
}

/**
 * 将消息列表聚合为按轮次排列的 `ChatTurn[]`：每条 `user` 消息开启新一轮，并与紧随其后的 `assistant` 回复配对。
 */
export function buildChatTurns(messages: readonly ChatMessage[]): ChatTurn[] {
  const rawTurns: Array<{
    key: string;
    anchorMessageId: string;
    endMessageId: string;
    userMsg: ChatMessage | null;
    assistantMsgs: ChatMessage[];
  }> = [];

  for (const msg of messages) {
    if (msg.role === "user") {
      rawTurns.push({
        key: msg.id,
        anchorMessageId: msg.id,
        endMessageId: msg.id,
        userMsg: msg,
        assistantMsgs: [],
      });
    } else {
      const last = rawTurns[rawTurns.length - 1];
      if (last && last.userMsg !== null) {
        last.assistantMsgs.push(msg);
        last.endMessageId = msg.id;
      } else {
        // 兜底：无前置 user 消息的独立助手消息单独成轮
        rawTurns.push({
          key: msg.id,
          anchorMessageId: msg.id,
          endMessageId: msg.id,
          userMsg: null,
          assistantMsgs: [msg],
        });
      }
    }
  }

  const total = rawTurns.length;
  return rawTurns.map((turn, index) => {
    const primaryAssistant = turn.assistantMsgs[turn.assistantMsgs.length - 1] ?? null;
    const isStreaming = turn.assistantMsgs.some((m) => Boolean(m.streaming));

    const userRaw = turn.userMsg?.text ?? "";
    const userPreview =
      extractCleanSnippet(userRaw, 76) || (turn.userMsg ? "（空提问）" : "（系统回复）");

    let assistantPreview = "";
    if (primaryAssistant) {
      if (primaryAssistant.error) {
        assistantPreview = extractCleanSnippet(`回复异常：${primaryAssistant.error}`, 108);
      } else if (primaryAssistant.text.trim().length > 0) {
        assistantPreview = extractCleanSnippet(primaryAssistant.text, 118);
      } else if (isStreaming) {
        assistantPreview = "正在检索证据并组织回复…";
      } else {
        assistantPreview = "（暂无正文回复）";
      }
    } else {
      assistantPreview = "等待回复…";
    }

    const createdAt = turn.userMsg?.createdAt ?? primaryAssistant?.createdAt;
    return {
      turnNumber: index + 1,
      totalTurns: total,
      key: turn.key,
      anchorMessageId: turn.anchorMessageId,
      endMessageId: turn.endMessageId,
      userPreview,
      assistantPreview,
      streaming: isStreaming,
      ...(createdAt ? { createdAt } : {}),
      timestampLabel: formatTurnTimestamp(createdAt),
    };
  });
}

/**
 * 根据滚动容器的 `scrollTop / clientHeight / scrollHeight` 与每轮在内容坐标系中的 `[top, bottom]` 跨度，
 * 精确计算当前正在阅读的轮次索引（0-based）。
 *
 * 规则：
 * 1. 已滚动贴底（距离底部 <= 20px 且存在真实滚动余量）时，直接激活最后一轮，解决末轮较短无法顶到视口上方的问题；
 * 2. 顶部未滚动（`scrollTop <= 12`）时激活首轮；
 * 3. 取阅读锚线 `anchorY = scrollTop + 48`（对应滚动跳转落点 `turnTop - 24` 下方 24px），
 *    优先命中 `[top - 12, bottom + 12]` 区间包含 `anchorY` 的轮次，兼顾超长回复与极短单行回复。
 */
export function computeActiveTurnIndex(
  spans: readonly TurnVerticalSpan[],
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
): number {
  if (spans.length === 0) return -1;
  if (spans.length === 1) return 0;

  const hasOverflow = scrollHeight > clientHeight + 20;
  if (hasOverflow && scrollTop + clientHeight >= scrollHeight - 20) {
    return spans.length - 1;
  }
  if (scrollTop <= 12) {
    return 0;
  }

  const anchorY = scrollTop + 48;
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!;
    if (anchorY >= span.top - 12 && anchorY <= span.bottom + 12) {
      return i;
    }
  }

  let best = 0;
  for (let i = 0; i < spans.length; i += 1) {
    if (spans[i]!.top <= anchorY) {
      best = i;
    } else {
      break;
    }
  }
  return best;
}
