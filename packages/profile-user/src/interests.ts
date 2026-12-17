import { createHash } from "node:crypto";
import type { UserProfileEntry } from "@savalet/contracts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";

/** 以条件中的主题匹配任务，不能用例子里的名词反向触发。 */
export function exampleTopic(text: string): string | null {
  const match = /^(?:以后|平时)?(?:讲解?|解释|学习|讨论)\s*([\p{L}\p{N}][\p{L}\p{N} +#/-]{1,39}?)(?:时|的时候)[，, ]*我(?:更)?(?:习惯|喜欢|偏好)用[\p{L}\p{N} +#/-]{2,64}(?:来理解|作例子|做例子|举例|打比方)[。！!]?$/u.exec(text.trim());
  return match?.[1] && !/不要|不再|这次|仅限|不用记/.test(text) ? match[1].trim() : null;
}

export function parseExamplePreference(text: string): ProgrammaticCandidate | null {
  const topic = exampleTopic(text);
  if (!topic) return null;
  return {
    category: "workflow", scope: "global", label: "举例方式",
    key: "example_for_" + createHash("sha256").update(topic.toLowerCase()).digest("hex").slice(0, 12),
    value: text.trim(), excerpt: text.trim(), confidence: 0.8, source_session_id: "dialogue_extraction",
  };
}

/** 只接受独立的第一人称陈述。保留原话，避免从问题、引文和任务中猜测兴趣。 */
export function parseInterestStatement(message: string): ProgrammaticCandidate | null {
  const text = message.trim();
  if (text.length > 120) return null;
  const match = /^我(最近|近期|这段时间|目前|一直|长期|平时)?(?:在|很|特别|比较|主要)?(?:(?:关注|研究|学习)(?:的(?:方向|领域)是)?\s*(.+?)|对\s*(.+?)\s*(?:很|特别|比较|非常)?感兴趣|的(?:兴趣|研究方向|关注领域)(?:是|包括)\s*(.+?))[。！!]*$/u.exec(text);
  if (!match) return null;
  if (!match[1] && /^我(?:在)?(?:研究|学习)/.test(text)) return null;
  const topic = (match[2] ?? match[3] ?? match[4] ?? "").trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N} .+#、&/-]{1,79}$/u.test(topic) ||
      /(?:不要|不再|不太|不喜欢|不感兴趣|不$|没$|并非|除了|但是|而是|今天|这次|帮我|请你|告诉我|什么|哪些|如何|怎么|是否|为什么|[吗呢吧]|的原因|^一下|^的)/u.test(topic)) return null;
  const recent = /^(最近|近期|这段时间|目前)$/.test(match[1] ?? "");
  const normalized = topic.normalize("NFKC").toLowerCase().replace(/\s+/g, " ")
    .replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, "");
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return {
    category: "interest",
    key: `interest_${recent ? "recent" : "long"}_${digest}`,
    scope: "global",
    label: recent ? "近期关注" : "长期兴趣",
    value: text,
    excerpt: text,
    confidence: 0.8,
    source_session_id: "dialogue_extraction",
  };
}

/** 近期兴趣停止自动带入后仍留在画像中，可手动查看、钉选或删除。 */
export function isCurrentInterest(entry: UserProfileEntry, nowMs = Date.now()): boolean {
  if (entry.category !== "interest" || entry.pinned || !entry.key?.startsWith("interest_recent_")) return true;
  const seen = Date.parse(entry.last_seen_at ?? entry.updated_at);
  return Number.isFinite(seen) && nowMs - seen < 30 * 86_400_000;
}
