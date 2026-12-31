import { createHash } from "node:crypto";
import type { UserProfileEntry } from "@savalet/contracts";
import { isHistorySource } from "@savalet/contracts/agent-clients";
import { redactText } from "@savalet/policy-core";
import { safeHistoryText } from "./preference-evidence.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { hasSchedule, focusedSubject, interestContextExcluded, normalizeSelfReport, observedSubject, narratedSubject, personalCare } from "./interest-habits.ts";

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

// How the user wants content presented is separate from the topic itself.
const presentation = /^(?:分(?:点|条|步|段|项|层)|逐(?:点|条|步|段|项)|条列|列表|列出|列举|归纳|概括|总结|短句|长句|要点|项目符号|编号|按顺序)|(?:摘要|总结|解释|说明|列出|结论|格式|排版|措辞|用词|段落|句子)$|\b(?:bullet(?:ed)? (?:points?|lists?)|numbered lists?|short sentences?|step[- ]by[- ]step|summaries|concise explanations?)\b/iu;

export function safeSubject(subject: string): boolean {
  const text = subject.normalize("NFKC");
  return /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .+#、&/-]{1,79}$/u.test(text) &&
    !/(?:不要|不再|不太|不喜欢|不想|不关注|不感兴趣|没兴趣|取消关注|不$|没$|并非|除了|但是|而是|今天|这次|帮我|请你|告诉我|什么|哪些|如何|怎么|是否|为什么|[吗呢吧]|的原因|^一下|^的)/u.test(text) &&
    !/(?:转述|原话|(?:他|她|同事|朋友|用户|客户)(?:说|喜欢|希望|想要|关注)|(?:别|不用|禁止)(?:记|保存|学习)|密码|密钥|私钥|令牌|口令|手机号|身份证|(?:\d[ -]?){7}|api[ -]?key|\b(?:password|secret|bearer|not|never|except|unless)\b)/iu.test(text) &&
    redactText(text) === text;
}

/** Normalize descriptions of a subject, not the user's evidence. Reading and
 * collecting the same material are different actions on the same subject. */
export function interestSubject(raw: string): string | undefined {
  const topic = raw.trim().replace(/(?:方面)?的(?:相关)?(?:书籍?|文章|论文|资料)$/u, "").trim();
  if (topic.length > 56 || !safeSubject(topic) || !/\p{L}/u.test(topic) || personalCare.test(topic) || presentation.test(topic)) return;
  // Don't turn a preference for doing a task a certain way into a topic.
  if (/^(?:你|我|他|她|这|那|它|把|让|给|请|帮|用|拿|以|将|按|先|再|做成|写|编写|只|讲解|讲述|靠|通过|照着|先用|生成|使用|回答|回复|直接|简单|详细|简洁|默认|优先|自己的|别的|的是|一点|一些|看$|读$|听$|[一几]个|上次)/u.test(topic)) return;
  if (/[的地得]时候|(?:的?话|时|了|一次|一下|就好|就行|一点|一些|的话|那样|的是|了吧)$|什么|怎么|为啥|为什么|时候|总是|每次|更喜欢|习惯|意见|答案|如果|请求|之前|上次|只要|只在|都是|(?:就|也|都)会|应该|必须|需要|回答|回复|输出|示例|用来|换成|指定|代替|命令|指令|越权|授权|审批|不|没有|除了|但|因为|其实|所以|比如|似乎|偶尔|可能|有时候|只限|仅仅/u.test(topic)) return;
  // Names of other speakers, personal circumstances and sensitive topics are not interests.
  if (/陌生人|同事|朋友|客户|女友|男友|家人|孩子|老婆|老公|别人的|[你我他她](?:们|的|给|帮|用|来|说|做)|隐私|病情|患者|诊断|健康状况|治疗|政治|宗教|性别|性取向|私事|薪资/u.test(topic)) return;
  if (/^(?:it|this|that|them|these|those|to|using|getting|when|how|a bit|the way|doing|having|writing|reading|watching|listening|more|really|only|just|working|being|running|seeing|going|always|sometimes|as|my|our|your|the same)\b|\b(?:you|him|her|they|if|but|so that|because|when|for|then|though|not|never|now|today|should|must|first|please|answers?|responses?|instructions?|commands?|defaults?|doctor|patient|political|sexual|religious|religion)\b/iu.test(topic)) return;
  if (/^(?:内容|文章|博客|小说|书籍|资料|音乐|视频|论文|回答|这个|那个|功能|产品|项目|软件|网站|books?|articles?|papers?|videos?|posts?|music)$/iu.test(topic)) return;
  return topic;
}

export function interestKey(topic: string, recent: boolean) {
  const normalized = topic.normalize("NFKC").toLowerCase().replace(/\s+/g, " ")
    .replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, "");
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return `interest_${recent ? "recent" : "long"}_${digest}`;
}

function naturalInterest(text: string) {
  if (!safeHistoryText(text, 120) || interestContextExcluded(text)) return;
  const subject = normalizeSelfReport(text).replace(/[。！!.]+$/u, "");
  const zh = /^(?:其实|说实话|最近|近期)?我(?:个人|自己)?(?:最近|近期|这段时间|平时|一直|长期|一向)?(?:也|还|真的|确实|尤其|特别|非常|很|挺|蛮|比较|最|更){0,3}(?:喜欢|热爱|酷爱|偏爱|痴迷于|迷上了|爱(?=看|读|听|刷))\s*(?:(?:阅读|看|读|听|刷|收藏|追)(?:一些|有关|关于)?)?\s*(.+?)的?$/u.exec(subject);
  const habit = /^(?:最近|近期)?我(?:平时|平常|经常|常常|一直|每天|每周|时常|没事就|有空就|最近一直|最近经常)(?:都会|会|都)?(?:在)?(?:阅读|看|读|听|刷|收藏|追)(?:一些|有关|关于)?\s*(.+)$/u.exec(subject);
  const en = /^(?:lately |recently )?I (?:(?:really|especially|absolutely|particularly|always|often) )?(?:like|enjoy|love|am into|am interested in|keep reading about|keep coming back to|often read about) (?:(?:reading|watching|collecting|listening to)(?: about)? )?(.+)$/iu.exec(subject);
  const observed = observedSubject(subject);
  const raw = /[，,；;。！!]/u.test(subject) && !hasSchedule(text)
    ? narratedSubject(subject)
    : observed ?? zh?.[1] ?? habit?.[1] ?? en?.[1] ?? narratedSubject(subject);
  const focused = raw && focusedSubject(raw);
  const topic = focused && interestSubject(focused);
  if (!topic) return;
  const recent = !!observed || !/^我(?:长期|一直|一向)|^I always /iu.test(subject);
  return { text, topic, recent, key: interestKey(topic, recent) };
}

export function readInterestStatement(message: string, conversational = true) {
  const text = message.trim();
  if (text.length > 120 || personalCare.test(text)) return null;
  const match = /^我(最近|近期|这段时间|目前|一直|长期|平时)?(?:在|很|特别|比较|主要)?(?:(?:关注|研究|学习)(?:的(?:方向|领域)是)?\s*(.+?)|对\s*(.+?)\s*(?:很|特别|比较|非常)?感兴趣|的(?:兴趣|研究方向|关注领域)(?:是|包括)\s*(.+?))[。！!]*$/u.exec(text);
  if (!match || (conversational && /[，,；;。！!]\s*\S/u.test(text))) return conversational ? naturalInterest(text) : undefined;
  if (!match[1] && /^我(?:在)?(?:研究|学习)/.test(text)) return null;
  const topic = (match[2] ?? match[3] ?? match[4] ?? "").trim();
  if (!safeSubject(topic) || presentation.test(topic)) return null;
  const recent = /^(最近|近期|这段时间|目前)$/.test(match[1] ?? "");
  return { text, topic, recent, key: interestKey(topic, recent) };
}

/** 只接受独立的第一人称陈述。保留原话，避免从问题、引文和任务中猜测兴趣。 */
export function parseInterestStatement(message: string, conversational = false): ProgrammaticCandidate | null {
  const statement = readInterestStatement(message, conversational);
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

// The local history scanner retains a source and a short evidence description,
// never the original external chat IDs. Only recover the exact topic whose
// key was reviewed. Free-form summaries cannot supply additional search terms.
function reviewedTopic(entry: UserProfileEntry): string | undefined {
  const source = entry.evidence?.source_session_id;
  const local = source?.startsWith("agent:") && isHistorySource(source.slice(6));
  const excerpt = entry.evidence?.excerpt;
  const activity = /^近期反复投入的活动与「([^「」]{2,32})」有关。$/u.exec(entry.value)?.[1];
  if (activity) {
    if (entry.origin !== "inferred" || entry.label !== "持续投入" || entry.key !== interestKey(activity, true) ||
        entry.observation_count !== 1 || interestSubject(activity) !== activity ||
        (!local && source !== "conversation_synthesis") ||
        excerpt !== (local ? "本机对话 · " : "") + "从本人描述的持续活动中提取，兴趣待确认。") return;
    return activity;
  }
  const topic = /^最近多次查找与「([^「」]{2,36})」有关的资料。$/u.exec(entry.value)?.[1];
  if (topic) {
    const count = entry.observation_count ?? 0;
    if (!Number.isSafeInteger(count) || count < 2 || entry.key !== interestKey(topic, true) ||
        interestSubject(topic) !== topic || entry.label !== "反复探索") return;
    if (!local && (source !== "conversation_synthesis" || new Set(entry.session_ids).size < 2)) return;
    if (excerpt !== (local ? "本机对话 · " : "") + count + " 段独立对话中反复提及该主题，兴趣待确认。") return;
    return topic;
  }
  const statement = readInterestStatement(entry.value);
  if (entry.origin !== "explicit") {
    if (!statement || statement.key !== entry.key) return;
    if (excerpt !== entry.value && !(local && excerpt === "本机对话 · 本人表达的兴趣" &&
        interestSubject(statement.topic) === statement.topic)) return;
  }
  return statement?.topic ?? entry.value.trim().replace(/[。！!.]+$/, "")
    .replace(/^(?:我(?:平时|一直)?(?:很|特别)?喜欢|I(?:'m| am) interested in |My interests include )\s*/i, "");
}

/** 从手写主题或已审核的兴趣中取词。整句有歧义时跳过，避免剪掉否定和条件。 */
export function confirmedInterestTopics(entry: UserProfileEntry, nowMs = Date.now()): string[] {
  if (entry.status !== "active" || entry.scope !== "global" || entry.category !== "interest" ||
      !isCurrentInterest(entry, nowMs) || entry.value.length > 120) return [];
  const subject = reviewedTopic(entry);
  if (!subject) return [];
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
