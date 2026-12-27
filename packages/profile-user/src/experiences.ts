import { createHash } from "node:crypto";
import { practiceFor } from "./practice.ts";
import { classifyScenarioDomain } from "./domains.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";

// Keep a user's explanation as private evidence. The action, not the explanation,
// is shared with a client. Avoid losing qualifications that follow a reason.
const ROUTINE = /^(?:以后|今后|下次起|每次|平时|我希望以后|我习惯在)(?:请)?([^，,。！？!?\n]{2,40}?)(?:的时候|时)[，, ]+(.{2,180})$/u;
// A subject followed by a comma can introduce a condition without a literal “时”.
const ANSWER = /^(?:以后|今后|下次起|每次|平时|我希望以后|默认)(?:请你?|你)?((?:回答|解答|回复)[\p{L}\p{N} +#/-]{1,30}?(?:问题|提问|咨询|疑问))(?:的时候|时)?[，, ]+(.{2,180})$/u;
const CUE = /^(?:以后|今后|平时|每次|我希望以后|下次起|我习惯在|我(?:更|比较)?(?:喜欢|偏好|习惯)|请记住|默认)/;

export function durableStatement(text: string): boolean {
  return text.length <= 240 && !/[\r\n?？]|这次|今天先|本轮|这条回答|仅此一次|别记|不用记|不要记|不要保存|不要存|不要分享|不要同步|不必保存|不要告诉|(?:他|她|用户|文档|原文)说/.test(text) &&
    CUE.test(text);
}

// Keep the original common trigger keys when the same habit is rephrased.
function canonicalTrigger(text: string): string {
  if (/^(?:做)?(?:代码审查|代码评审|代码走查|审查代码|评审代码|review 代码)$/i.test(text)) return "做代码审查";
  if (/^(?:撰写|写)(?:博客|博文)$/.test(text)) return "写博客";
  if (/^(?:阅读|研读|读|看)(?:论文|文献)$/.test(text)) return "读论文";
  if (/^(?:整理|写|做|记录|记|撰写)(?:会议|开会)(?:记录|纪要)$/.test(text)) return "整理会议纪要";
  if (/^(?:写|撰写|起草)(?:电子)?邮件$/.test(text)) return "写邮件";
  if (text === "编写代码") return "写代码";
  return text;
}

// A self-description needs a recurring task and an observable action. Merely
// liking an activity ("我平时喜欢读论文") doesn't prescribe how to do it.
function routineDescription(statement: string): string | undefined {
  if (statement.length > 240 || /如果|只是|除非|但是|不过|不一定|看情况|未必|只在|仅在|限于|只适用|别的场合|其他场合|最近|这份|这篇|刚才|临时|[吗呢][！!。]*$/.test(statement)) return;
  // Both "我读书时习惯…" and "读书时，我一般会…" bind the action
  // to the task. A first-person subject AND a recurrence cue are required.
  const normalized = statement
    .replace(/^我(?:平时|通常|一般)?习惯(?:在)?([^，,。！？]{2,32}?)(?:的时候|时)?[，, ]*(?=先[^，,。！？]{2,})/u, "我$1时习惯")
    .replace(/^我(?:平时|通常|一般|一向|每次|往往|总是)(?:在)?([^，,。！？]{2,36}?)(?:的时候|时)[，, ]*(?:我)?(?:都会|会|都)?(?=先|用|从|把|按)/, "$1时，我通常");
  const match = /^(我(?:平时|通常|一般|一向|每次)?(?:在)?)?([\p{L}\p{N} +#-]{2,36}?)(?:的时候|时)?[，, ]*(我)?(?:(?:更|比较|一般|通常|都)?(?:习惯|喜欢|偏好)|(?:一般|通常|总是|习惯性地|往往|都会|每次都)会?)((?:先|用|从|把|按).{2,120})$/u.exec(normalized);
  if (!match || (!match[1] && !match[3])) return;
  const task = match[2]!.trim();
  const action = match[4]!;
  // A first-person timing clause can name any activity. Only a bare subject
  // without a time marker needs an additional verb to distinguish it from a person.
  if (/^(?:平时|平常|有时|多数时候|日常|偶尔|一般|通常|每次|刚才|有时候|大部分时候|本人|平日|一向|总是)$/.test(task)) return;
  const hasTimeMarker = /^(?:的时候|时)/.test(normalized.slice(normalized.indexOf(task) + task.length));
  if (!hasTimeMarker &&
      !/^(?:写|读|看|做|查|准备|整理|梳理|总结|归纳|对比|比较|分析|评审|审查|讲|学|解释|讨论|研读|阅读|撰写|记录|复盘|起草|研究|设计|修改|制作|绘制|编写|调试|排查|规划|翻译|证明|推导|计算|求解).+/.test(task)) return;
  if (/假设|比如|例如|举例|转述|据说|可能|偶尔|今天|明天|昨天|正在|一般人|客户|同学|家人|父母|老师|同伴|别人|这次|只是|认为|觉得/.test(task)) return;
  if (/不|没|同事|朋友|别人|用户|他们?|她们?|说(?:过|的|我)|告诉我|要求|希望|请|帮|的(?:人|时候|话)/.test(task)) return;
  if (/(?:帮我|替我|麻烦|请你|接下来|这回|本次|今天|明天|刚刚|现在|先别|暂时)/.test(action)) return;
  return "平时" + task + "时，" + action;
}

export function parseRoutine(text: string): ProgrammaticCandidate | null {
  const statement = text.trim().replace(/[；;]+$/, "");
  // The single-item parser must not swallow a second declaration. The
  // multi-statement parser joins dependent steps before calling us.
  if (/[；;]/.test(statement)) return null;
  const normalized = routineDescription(statement) ?? statement;
  if (!durableStatement(normalized)) return null;
  const response = ANSWER.exec(statement);
  const answer = response && /^(?:请|尽量|都|默认|别|不要|不用)*(?:先|首先|开头|第一步|直接|结论先行)/.test(response[2]!) ? response : null;
  const match = answer ?? ROUTINE.exec(normalized);
  if (!match) return null;
  const trigger = match[1]!.trim();
  if (!trigger || /(?:这个|本|当前)(?:项目|工作区|仓库)|仅限/.test(trigger)) return null;
  const full = match[2]!.replace(/[。！!]+$/, "").trim();
  const action = full.split(/(?:[，,。]\s*)?(?:因为|原因是|这样我|方便我)|[，,。]\s*我(?:会|就|也能)?更容易/)[0]!.trim();
  if (/[。！!]/.test(action) || action.length < 2 || (full !== action && /例外|除非|但|除了|如果/.test(full.slice(action.length)))) return null;
  if (answer) {
    // Keep the established communication key for scoped answer structures.
    // A general response_structure rule would otherwise lose the subject.
    return {
      scope: classifyScenarioDomain(trigger), category: "communication", key: "answer_structure",
      label: trigger, value: trigger + "时，" + action + "。",
      excerpt: statement, confidence: 0.8, source_session_id: "dialogue_extraction",
    };
  }
  return {
    scope: classifyScenarioDomain(canonicalTrigger(trigger)), category: "workflow",
    key: "routine_" + createHash("sha256").update(canonicalTrigger(trigger).normalize("NFKC").toLowerCase().replace(/\s+/g, "")).digest("hex").slice(0, 12),
    label: trigger, value: trigger + "时，" + action + "。",
    excerpt: statement, confidence: 0.8, source_session_id: "dialogue_extraction",
  };
}

export function routineTrigger(value: string): string | undefined {
  return value.trim().match(/^(?:以后|今后|每次|平时|我习惯在)?([^，,。！？\n]{2,40}?)(?:的时候|时)[，, ]+/u)?.[1]
    ?? value.trim().match(/^(?:For |In |With |When(?:ever)? (?:I |we |you )?|While (?:I |we |you )?)([\w +#.-]{2,32}), I /i)?.[1];
}

const practices = { review: "做代码审查", coding: "写代码", blog: "写博客", paper: "读论文" };
const documents = { 周报: "写周报", 月报: "写月报", 邮件: "写邮件", 会议纪要: "整理会议纪要", 会议记录: "整理会议纪要" };
/** Use the same task boundary when observing a workflow and when applying it.
 * "写一封介绍周报的邮件" has one deliverable. Just mentioning a noun is insufficient. */
export function workflowTask(query: string): string | undefined {
  if (/^(?:请问|我想知道)?(?:为什么|为何|怎么|怎样|如何|能否解释|是否需要|有没有必要)/.test(query.trim())) return;
  const practice = practiceFor(query);
  if (practice) return practices[practice];
  for (const part of query.slice(0, 600).split(/[，。！?？；\n]/u).reverse()) {
    if (/翻译|查找|找到|搜索|解释|什么是|提取|为什么|怎么写|如何写|(?:别|不用|不要|不需要).{0,6}(?:写|生成|起草|整理|做)/.test(part)) continue;
    const name = /(?:写|起草|拟|生成|整理|汇总|做|出一份|给我一份).{0,32}(周报|月报|邮件|会议纪要|会议记录)/.exec(part)?.[1];
    if (name) return documents[name as keyof typeof documents];
  }
}

/** Match the situation, not words in the preferred answer or a personal reason. */
export function routineApplies(value: string, query: string, label?: string): boolean {
  const pair = /^I prefer (.{2,39}) over (.{2,39})\.$/i.exec(value) ?? /^比起(.{2,28})，更喜欢(.{2,28})。$/.exec(value);
  if (pair) return pair.slice(1).some(option => query.toLowerCase().includes(option.toLowerCase()));
  const trigger = (routineTrigger(value) ?? label)?.trim().toLowerCase();
  if (!trigger) return false;
  if (/^[a-z][a-z0-9 +#.-]+$/i.test(trigger)) {
    const words = (s: string) => s.toLowerCase().match(/[a-z0-9+#]+/g) ?? [];
    const tokens = new Set(words(query));
    const wordsToMatch = words(trigger).filter(word => !/^(?:a|the|an|my|for|of|and|in|to|on)$/.test(word));
    return !!wordsToMatch.length && wordsToMatch.every(word => tokens.has(word));
  }
  // A shared object doesn't imply a shared task (write vs review code).
  const canonical = canonicalTrigger(trigger);
  if (canonical === "修改代码") return !/什么是|为什么|如何|解释|介绍|怎么|原理|仅分析|只分析/.test(query) &&
    /(?:改|调整|修复|修好|重构|优化|完善|实现|修改|修正).{0,20}(?:程序|代码|接口|函数|组件|逻辑|故障|功能|模块|报错|崩溃|bug)|\b(?:refactor|patch|fix the bug)\b/i.test(query);
  if (canonical === "查资料") return /查找?资料|搜集资料|检索文献|调研|查阅资料/.test(query);
  if (canonical === "润色文字") return /润色|校对|改稿|修改(?:文章|稿子|文案)/.test(query);
  const answerTopic = trigger.match(/^(?:回答|解答|回复)(.+?)(?:相关的?|类的?|的)?(?:问题|提问|咨询|疑问)$/u)?.[1];
  if (answerTopic) {
    if (practiceFor(query) || /(?:写|生成|起草|制作|整理成)(?:一份?|一篇|一个)?(?:文章|文案|报告|演讲稿|稿子|邮件|简历|海报)/.test(query)) return false;
    if (/^(?:所有|各种|任何|我的)$/.test(answerTopic) || query.includes(answerTopic)) return true;
    if (/^(?:技术|工程|计算机)$/.test(answerTopic)) return ["domain:open_source", "domain:math_modeling", "domain:ai_agent", "domain:design_ui"]
      .includes(classifyScenarioDomain(query));
    return false;
  }
  if (Object.values(practices).includes(canonical) || Object.values(documents).includes(canonical))
    return workflowTask(query) === canonical;
  const topic = trigger.replace(/^(?:帮我|给我|讨论|解释|阅读|写作|设计|修改|整理|处理|分析|编写|做|写|读|看)/, "").trim();
  // A written report and an oral presentation can share the noun 报告.
  // Only a presentation itself can match via its opening or slides.
  if (/^(?:做|准备|进行|参加)?(?:技术|学术|组内|内部)?(?:分享|报告|演讲|汇报|交流会|分享会|讨论会|讲座|演示)$/.test(trigger)) {
    return /(?:技术|学术|组内|内部)(?:分享|演讲|报告|交流)|分享会|演讲稿|发言稿|演示文稿|讲稿|答辩|组会|路演|汇报|开场白|演讲|\b(?:presentation|slides?|keynote|talk)\b/i.test(query)
      && !/婚礼|生日|晚会|婚庆|祝酒/.test(query);
  }
  if (query.includes(trigger) || (topic.length >= 2 && query.includes(topic))) return true;
  // Chinese task labels can end in a separable verb and object. In a request a
  // classifier and the subject can intervene, e.g. "海报作图" / "作一张海报图".
  // Require all three parts, in one clause, without a negation or another task.
  const action = /^([\p{Script=Han}A-Za-z0-9]{2,16})([出写画配拍拟做编填排选制录作])(\p{Script=Han})$/u.exec(trigger);
  if (action && !/不要|不用|别|无需|取消|为什么|如何|怎么|解释|翻译|分析|点评|检查/.test(query)) {
    const [,subject,verb,noun] = action;
    const clause = new RegExp(verb + "(?:个|份|张|段|套|道|[几一二三四五六七八九十两0-9]+[个份张段套道篇幅封首本场部条组页次]?)?" +
      "(?:关于|有关)?" + subject + "[^，,。！？!?\\s]{0,5}" + noun, "u");
    if (clause.test(query)) return true;
  }
  if (/^(?:代码审查|代码评审|审查代码|review 代码)$/.test(topic)) return /代码审查|代码评审|(?:审查|评审)(?:这段)?代码|代码走查|review\b/.test(query);
  return topic === "代码" && /写(?:一个|个|一段)?(?:函数|脚本|程序)|实现(?:一个)?函数/.test(query);
}

/** A correction can express a reusable teaching preference without saying “remember”. */
export function parseExplanationCorrection(text: string): ProgrammaticCandidate | null {
  const statement = text.trim();
  if (statement.length > 240 || /[\r\n?？]|这次|本轮|这回|别记|不要记|不用记|不要保存|仅限|(?:本|这个|当前)(?:项目|仓库|工作区)/.test(statement)) return null;
  const match = /^(?:(不要这么多证据(?:的说明)?|少列证据|别堆引用|少堆引用)[，,。；; ]+)?我更(?:在意|关心|看重)(.+)$/u.exec(statement);
  if (!match) return null;
  if (/除非|如果|但是|例外/.test(match[2]!)) return null;
  const focus = match[2]!.split(/[，,。]\s*(?:因为|原因是|这样我|方便我)/)[0]!;
  if (/不|没有|别|无需|除非|如果|但是|而是|是否|能否|[吗呢]/.test(focus)) return null;
  const definition = /是什么|什么是|定义/.test(focus);
  const usage = /怎么用|如何使用|具体用法|实际用法/.test(focus);
  const context = /用于什么场景|适用场景|什么时候用|什么情况下用|在哪些场景/.test(focus);
  const example = /举例|例子|实例/.test(focus);
  if (!usage || !context || !(definition || example)) return null;
  const scope = classifyScenarioDomain(focus);
  // A named domain or explicit request about explanations is needed to generalize.
  if (scope === "global" && !/解释|讲解|介绍|概念|方法/.test(focus)) return null;
  const action = (definition ? "先用一句话说清是什么，再" : "") +
    (example ? "用一个小例子" : "") + "讲适用场景和具体用法。";
  return {
    category: "communication", scope, key: scope === "global" ? "explanation_focus" : "domain_communication_style",
    label: "讲解方式", value: "解释方法时，" + action + (match[1] ? "少堆引文。" : ""),
    source_session_id: "dialogue_extraction", excerpt: statement, confidence: 0.75,
  };
}
