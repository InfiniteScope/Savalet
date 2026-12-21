import { createHash } from "node:crypto";
import type { UserProfileEntry } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";

/** 以条件中的主题匹配任务，不能用例子里的名词反向触发。 */
export function exampleTopic(text: string): string | null {
  // Keep the speaker's chosen kind of example and the subject it applies to.
  // Only a self-contained learning statement qualifies, never a one-off ask.
  const personal = /^我(?:(?:平时|一般|通常|一向)(?:更|比较)?(?:喜欢|习惯|偏好)?|(?:更|比较)?(?:喜欢|习惯|偏好))(?:用|拿|靠|通过|借助)(?:一个|些)?(?:日常生活|日常|生活|实际|现实|具体|身边|真实|工作|简单|常见)(?:当中|中|里)?的?小?(?:例子|实例|示例|案例)(?:来|去)?(?:理解|学习|弄懂|搞懂)([\p{L}\p{N} +#-]{2,32})[。！!]?$/u.exec(text.trim());
  if (personal?.[1] && !/这次|除非|如果|但是|怎么|为什么|能否|是否|什么|别|不要|不用|[吗呢吧]$/.test(personal[1])) return personal[1].trim();
  const match = /^(?:以后|平时)?(?:讲解?|解释|学习|讨论)\s*([\p{L}\p{N}][\p{L}\p{N} +#/-]{1,39}?)(?:时|的时候)[，, ]*我(?:更)?(?:习惯|喜欢|偏好)用[\p{L}\p{N} +#/-]{2,64}(?:来理解|作例子|做例子|举例|打比方)[。！!]?$/u.exec(text.trim());
  return match?.[1] && !/不要|不再|这次|仅限|不用记/.test(text) ? match[1].trim() : null;
}

export function parseExamplePreference(text: string): ProgrammaticCandidate | null {
  const topic = exampleTopic(text);
  if (!topic) return null;
  // Repeated descriptions of learning new concepts should share a review
  // item. Keep named subjects such as "经济学概念" independent.
  const topicKey = /^我/.test(text.trim()) && /^(?:新的?|陌生的?|抽象的?|复杂的?)?(?:概念|知识点)$/.test(topic)
    ? "概念" : topic.toLowerCase();
  return {
    category: "workflow", scope: "global", label: "举例方式",
    key: "example_for_" + createHash("sha256").update(topicKey).digest("hex").slice(0, 12),
    value: text.trim(), excerpt: text.trim(), confidence: 0.8, source_session_id: "dialogue_extraction",
  };
}

export function safeSubject(subject: string): boolean {
  const text = subject.normalize("NFKC");
  return /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .+#、&/-]{1,79}$/u.test(text) &&
    !/(?:不要|不再|不太|不喜欢|不想|不关注|不感兴趣|没兴趣|取消关注|不$|没$|并非|除了|但是|而是|今天|这次|帮我|请你|告诉我|什么|哪些|如何|怎么|是否|为什么|[吗呢吧]|的原因|^一下|^的)/u.test(text) &&
    !/(?:转述|原话|(?:他|她|同事|朋友|用户|客户)(?:说|喜欢|希望|想要|关注)|(?:别|不用|禁止)(?:记|保存|学习)|密码|密钥|私钥|令牌|口令|手机号|身份证|(?:\d[ -]?){7}|api[ -]?key|\b(?:password|secret|bearer|not|never|except|unless)\b)/iu.test(text) &&
    redactText(text) === text;
}

function readInterestStatement(message: string) {
  const text = message.trim();
  if (text.length > 120) return null;
  const match = /^我(最近|近期|这段时间|目前|一直|长期|平时)?(?:在|很|特别|比较|主要)?(?:(?:关注|研究|学习)(?:的(?:方向|领域)是)?\s*(.+?)|对\s*(.+?)\s*(?:很|特别|比较|非常)?感兴趣|的(?:兴趣|研究方向|关注领域)(?:是|包括)\s*(.+?))[。！!]*$/u.exec(text);
  if (!match) return null;
  if (!match[1] && /^我(?:在)?(?:研究|学习)/.test(text)) return null;
  const topic = (match[2] ?? match[3] ?? match[4] ?? "").trim();
  if (!safeSubject(topic)) return null;
  const recent = /^(最近|近期|这段时间|目前)$/.test(match[1] ?? "");
  const normalized = topic.normalize("NFKC").toLowerCase().replace(/\s+/g, " ")
    .replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, "");
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return { text, topic, recent, key: `interest_${recent ? "recent" : "long"}_${digest}` };
}

/** 只接受独立的第一人称陈述。保留原话，避免从问题、引文和任务中猜测兴趣。 */
export function parseInterestStatement(message: string): ProgrammaticCandidate | null {
  const statement = readInterestStatement(message);
  if (!statement) return null;
  const { text, recent, key } = statement;
  return {
    category: "interest",
    key,
    scope: "global",
    label: recent ? "近期关注" : "长期兴趣",
    value: text,
    excerpt: text,
    confidence: 0.8,
    source_session_id: "dialogue_extraction",
  };
}

/** 从手写主题或核对过原话的兴趣中取词。整句有歧义时跳过，避免剪掉否定和条件。 */
export function confirmedInterestTopics(entry: UserProfileEntry, nowMs = Date.now()): string[] {
  if (entry.status !== "active" || entry.scope !== "global" || entry.category !== "interest" ||
      !isCurrentInterest(entry, nowMs) || entry.value.length > 120) return [];
  const statement = readInterestStatement(entry.value);
  if (entry.origin !== "explicit" && (!statement || statement.key !== entry.key || entry.evidence?.excerpt !== entry.value)) return [];
  const subject = statement?.topic ?? entry.value.trim().replace(/[。！!.]+$/, "")
    .replace(/^(?:我(?:平时|一直)?(?:很|特别)?喜欢|I(?:'m| am) interested in |My interests include )\s*/i, "");
  const topics = subject.split(/[、,，;；]/u).map(t => t.trim().replace(/ +/g, " "));
  return topics.every(t => t.length <= 64 && safeSubject(t) &&
    !/^(?:我(?:的|在|对|关注|最近|一直|希望|想|爱|要|也|更|不)|请|如果|但|除了|(?:I|he|she|they|please|if|but|do|what|how|who|why)\b)/iu.test(t)) ? topics : [];
}

/** 近期兴趣停止自动带入后仍留在画像中，可手动查看、钉选或删除。 */
export function isCurrentInterest(entry: UserProfileEntry, nowMs = Date.now()): boolean {
  if (entry.category !== "interest" || entry.pinned || !entry.key?.startsWith("interest_recent_")) return true;
  const seen = Date.parse(entry.last_seen_at ?? entry.updated_at);
  return Number.isFinite(seen) && nowMs - seen < 30 * 86_400_000;
}
