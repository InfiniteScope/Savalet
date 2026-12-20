import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { projectStatement } from "./lessons.ts";
import { parseExplanationCorrection, parseRoutine } from "./experiences.ts";
import { parseExamplePreference } from "./interests.ts";

// Only reusable actions with an observable cue. Never copy a topic, answer or
// workspace excerpt into a global preference.
const styles = {
  examples: ["讲解举例", "解释陌生概念或方法时，配一个具体例子，讲清它怎么用。"],
  brief: ["回答篇幅", "先用几句话说清重点，追问时再展开。"],
  natural: ["对话口吻", "像平时聊天那样说话，省掉客服式开场和客套。"],
  compare: ["方案比较", "比较多个方案时，用表格对齐差异和取舍。"],
  analogy: ["讲解类比", "解释陌生概念时，用贴切的类比，并指出类比的局限。"],
  steps: ["操作步骤", "说明操作步骤时，分步写清动作和怎样确认成功。"],
} as const;
type Style = keyof typeof styles;
type Signal = { style: Style; kind: "habit" | "adopted" | "request"; reverse?: boolean };
const opposite: Partial<Record<Style, string>> = {
  examples: "解释陌生概念时，默认直接讲原理，不主动举例。",
  analogy: "解释陌生概念时，直接讲清因果关系，不主动打比方。",
  compare: "比较多个方案时，分点说明取舍，默认不用表格。",
};

/** Only a change between the two known, generic forms may propose a replacement. */
export function behaviorChange(key: string, before: string, after: string): boolean {
  const style = key.replace(/^behavior_/, "") as Style;
  return key.startsWith("behavior_") && !!opposite[style] &&
    ((styles[style]?.[1] === before && opposite[style] === after) ||
     (opposite[style] === before && styles[style]?.[1] === after));
}

export function excludedFeedback(text: string): boolean {
  return /这一次|这次|这趟|这回|这一?轮|本轮|本次|这条回答|今天先|仅此一次|仅限本|只限这|暂时/.test(text)
    || /(?:别|不要|不用|不必|禁止|不允许|无需|不想)(?:再|把.{0,12}|将.{0,12})?(?:记|存入|保存|学习|归纳|提炼|写入画像|加入画像|当作偏好|加入记忆)/.test(text)
    || /(?:他|她|同事|老板|朋友|用户|老师|原文|文档|客户)(?:跟我|对我)?(?:说|要求|希望|喜欢|习惯)|(?:说|写道|原话)[：:\s]*[“「"]|^\s*[>“「"]|引文|转述|翻译这|代码如下|\x60\x60\x60/m.test(text)
    || /\b(?:just this once|this time only|(?:do not|don['’]t|never) (?:learn|memorize|remember|save|store|record))\b/i.test(text)
    || artifactInstruction(text);
}

// Formatting this deliverable or praising one of its qualities is not evidence
// about how the user wants to converse. Preserve explicit standing directions.
function artifactInstruction(text: string): boolean {
  if (/以后|今后|每次|一直|默认|我习惯在/.test(text)) return false;
  if (/^(?:请|麻烦)?(?:仅限|只限|就)?今天(?:请|麻烦|用|别|都|只|就|的|先|[，, ])/u.test(text)) return true;
  if (!/简洁|简短|精简|表格|英文|中文|双语|分点|书面语|口语化|列公式/.test(text)) return false;
  return /(?:这|那)(?:一?[道篇段份封条页]|个(?:问题|任务|标题|报告|页面|文件))|下面|以下|下列|帮我|替我/.test(text) ||
    /(?:简洁|简短|精简|英文|中文|双语)的?(?:标题|文章|演讲|摘要|邮件|文案|报告|海报|界面|注释|说明书)|用表格(?:画|绘制|制作|记录|计算)/.test(text);
}

/** Only meaningful when the preceding assistant answer confirms the choice. */
export function repeatsPriorChoice(text: string): boolean {
  return /(?:以后|今后)(?:就|也|都|还|请|一直)*(?:这样|这么|按这(?:个|种)|用这(?:个|种)|照这(?:个|种)|保持)(?:方式|形式|格式|风格)?[来吧了做写说讲。！! ]*$/.test(text);
}

function tableRows(text: string): string[] {
  const rows = text.split(/\r?\n/).map(s => s.trim()).filter(s => /^\|[^|]+\|[^|]+\|/.test(s));
  return rows.length >= 3 && /^\|[ :|-]+\|$/.test(rows[1]!) ? rows : [];
}

export function observeStyle(text: string, answer: string): Signal | undefined {
  if (!text || text.length > 600 || excludedFeedback(text) || projectStatement(text)) return;
  if (text.length < 100 &&
      /^(?:今后|以后|往后|我现在|我平时|我一般)(?:请|希望|你|都|回答时|讲解时|讲概念时?|解释概念时|比较方案时|对比时|，| )*(?:不想再|不用再?|不喜欢|别再?|不要再?|不需要)(?:主动|默认|每次|用|加|给|举|拿|做|配|我|搞|列|打|再|带)*(例子|示例|举例|实例|类比|比喻|比方|表格)(?:了|吧|啊|。|！|!)*$/.test(text)) {
    return { style: /表格/.test(text) ? "compare" : /类比|比喻|比方/.test(text) ? "analogy" : "examples",
      kind: "habit", reverse: true };
  }
  if (/(?:我是不是|你觉得我|我可能|如果我|假如我|你说我|难道我|我哪有|我并不|我不太|我没有|我不怎么|我也不|并不喜欢|不习惯|不怎么喜欢|不够好理解)/.test(text) ||
      /(?:不要|不用|别|不想|不喜欢|不爱|不再|不需要|不必|并非|没用|不适合|讨厌|反感).{0,10}(?:例子|举例|示例|实例|表格|精简|简短|简洁|口语|朋友|类比|比方|分步)|没(?:有)?(?:采纳|采用|看懂|帮助|成功|跑通)|不管用|并不|不太(?:好|懂)|不(?:好理解|明白|喜欢)|不是.{0,8}(?:用|选|懂了|明白了)/.test(text)) return;
  if (/^(?:以后|今后|往后)(?:请|都|你|，| )*(?:讲|解释|介绍)(?:新|抽象|陌生的?)?(?:概念|原理|方法)(?:的时候|时)?[，, ]*(?:都|请|先|再|最好|顺便|能|配|给|我|用|举|一个|个|具体|实际|生活中|简单|小|的)*(?:例子|举例|示例|实例)[了吧。！!]*$/.test(text))
    return { style: "examples", kind: "habit" };
  if (/我(?:平时|一般|通常|更|比较|习惯|喜欢)*(?:比较|对比|选)(?:多个|不同|几种|两个)?(?:方案|选项|产品)(?:时|的时候)?[，, ]*(?:更|习惯|喜欢|偏好|爱|想|会|先|用|看|列|个|对比|比较)*(?:表格|对照表|对比表)/.test(text))
    return { style: "compare", kind: "habit" };
  if (/我.{0,10}(?:习惯|喜欢|更容易|偏好).{0,10}(?:用|看|听|靠)(?:一个|个|生活中|具体|简单|形象|的)*(?:类比|比喻|打比方)(?:来)?(?:理解|学习|听懂|解释)/.test(text))
    return { style: "analogy", kind: "habit" };
  if (/我.{0,14}(?:习惯|一般|喜欢|偏好|总是|通常|更容易).{0,12}(?:看|用|照着|有|从|先).{0,8}(?:例子|实例|示例|举例)|我.{0,8}(?:看|有).{0,6}(?:例子|实例).{0,6}(?:容易懂|容易理解|才懂|才能懂)/.test(text))
    return { style: "examples", kind: "habit" };
  if (/^我(?:平时|一般|通常|一向|比较|更|习惯|喜欢|偏好|爱|想|先|看|听|回答|回复|说话|交流|表达|尽量|只){1,8}(?:简短|简洁|精简|几句话|看重点)(?:点|一些|一点|的回答|的回复|的表达)?[。！!]*$/.test(text))
    return { style: "brief", kind: "habit" };
  if (/(?:跟我|和我|咱|你).{0,20}(?:像.{0,4}朋友|别用客服腔|不用客套).{0,12}(?:说|聊|自然|就行)/.test(text))
    return { style: "natural", kind: "habit" };
  if (answer) {
    if (/类比|就像|比作|打个比方|好比/.test(answer) &&
        /(?:这个|这样|这种|刚才的)?(?:类比|比方|比喻).{0,10}(?:好理解|一下就懂|明白了|讲清楚了|很贴切)/.test(text))
      return { style: "analogy", kind: "adopted" };
    if (/(?:^|\n)\s*(?:\*\*)?(?:1[.、)]|第一步)/.test(answer) && /(?:\n\s*(?:\*\*)?2[.、)]|第二步)/.test(answer) &&
        /(?:按|照着|跟着).{0,8}(?:步骤|第.{1,3}步|一步一步|一步步).{0,14}(?:跑通了|成功了|解决了|做好了|搞定了|装好了)/.test(text))
      return { style: "steps", kind: "adopted" };
    if (/^(?:能不能|可以|请|还是|麻烦)?(?:你|给我)?再?(?:换|来|用|拿|做|打)(?:一个|个)?(?:生活中的|简单的|具体的|直观的)?(?:类比|比喻|比方)(?:讲讲|讲|说|解释|来讲|说明)?(?:一下)?[嘛吗吧呗呢?？。！!， ]*$/.test(text))
      return { style: "analogy", kind: "request" };
    // Reusing a template with changed data is stronger than a bare "好" or
    // copying the answer verbatim. Require independent reuse before proposing it.
    const previous = tableRows(answer.slice(0, 2400));
    if (previous.length && /对比|比较|方案|差异|优缺点/.test(previous[0]!)) {
      const current = tableRows(text);
      if (/(?:这个|刚才的|你的|那张)?(?:对比表|对照表|表格).{0,12}(?:好理解|清楚多了|我(?:直接|已经)?(?:用上了|用了|拿去用了|采用了))/.test(text) ||
          /我(?:直接|已经)?(?:用上了|用了|拿去用了|采用了)(?:这个|刚才的|你的|那张)?(?:对比表|对照表|表格)/.test(text))
        return { style: "compare", kind: "adopted" };
      if (current[0] === previous[0] &&
          current.slice(2).some(row => !previous.includes(row)) && /我.{0,10}(?:填|改|加|补|用)/.test(text))
        return { style: "compare", kind: "adopted" };
    }
    if (/比如|例子|举例|例如|假设|举个|打个比方|示例/.test(answer) &&
        /(?:例子|举例|示例|比方).{0,10}(?:懂了|明白了|好理解|有用|讲清楚了|一下就懂|清楚多了|用上了)/.test(text))
      return { style: "examples", kind: "adopted" };
    if (/(?:短版|精简版|简短版|简版)/.test(answer) && /(?:就用|选了?|我用了|采用|采纳|我更喜欢)(?:了|这个|那个)?(?:短版|精简版|简短版|简版)/.test(text))
      return { style: "brief", kind: "adopted" };
    if (/^(?:你这|说得|讲得|写得|回答)?太(?:长|啰嗦|冗长)了?[，,。！! ]*(?:请|再|说|讲|写|直接|能不能|麻烦)?(?:简洁|短|精简|简短|说重点|讲重点|只说重点)/.test(text))
      return { style: "brief", kind: "request" };
    if (/^(?:你|说话|语气|回答)?(?:太生硬了|太正式了|别这么正式|别这么生硬|别用客服腔|别这么客套)/.test(text))
      return { style: "natural", kind: "request" };
    if (/^(?:能不能|请|可以|麻烦)?(?:你|给我)?(?:按步骤|分步骤?|一步一步|一步步)(?:来|写|讲|教我|告诉我|解释|说明)(?:怎么做|一下|清楚)?[嘛吗吧呗呢?？。！!， ]*$/.test(text))
      return { style: "steps", kind: "request" };
    if (/^(?:能不能|请|可以|麻烦)?(?:你|给我)?(?:用|列个?|做个?)(?:一个|个|张|一张)?(?:对照表|对比表|表格)(?:来)?(?:对比|比较)(?:一下|下|说明)?[嘛吗吧呗呢?？。！!， ]*$/.test(text))
      return { style: "compare", kind: "request" };
  }
  if (/举(?:一|两|几|个|些|[0-9]|现实|生活|中|的|具体|实际|简单|小|真实){0,14}例(?:子|说明|讲|解释|看看|[。？！!?,，\s]|$)|(?:给|用|来|配)(?:我|一|两|几|个|些|具体|实际|简单|小){1,7}(?:例子|实例|示例)/.test(text))
    return { style: "examples", kind: "request" };
}

export function behaviorSuggestions(
  sessions: readonly ConversationProfileSource[],
  current?: { text: string; answer: string; id: string },
): { handled: boolean; drafts: ProgrammaticCandidate[] } {
  const cue = current && observeStyle(current.text, current.answer);
  if (current && !cue) return { handled: false, drafts: [] };
  type Observation = { id: string; kind: Signal["kind"]; bound: boolean; reverse: boolean; durable: boolean };
  const buckets = new Map<Style, Map<string, Observation>>();
  function add(signal: Signal, text: string, id: string, bound: boolean) {
    if (!id || (cue && cue.style !== signal.style)) return;
    const bucket = buckets.get(signal.style) ?? new Map<string, Observation>();
    const key = text.normalize("NFKC").replace(/[\s\p{P}]/gu, "").toLowerCase();
    const reverse = !!signal.reverse;
    // A later change in durable intent starts a new run. A one-off request
    // never overrides a standing veto. Partition-specific signals stay local.
    const prior = bucket.values().next().value;
    if (prior && prior.reverse !== reverse) {
      if (bound || (prior.reverse && signal.kind !== "habit")) return;
      bucket.clear();
    }
    const durable = signal.kind === "habit" || (signal.kind === "adopted" && repeatsPriorChoice(text));
    if (!bucket.has(key) || (bucket.get(key)?.bound && !bound)) bucket.set(key, { id, kind: signal.kind, bound, reverse, durable });
    buckets.set(signal.style, bucket);
  }
  const timeline: Array<{ signal: Signal; text: string; id: string; bound: boolean; time: number }> = [];
  for (const session of sessions) {
    let answer = "";
    for (const turn of session.turns) {
      const text = turn.text.trim();
      if (turn.role === "assistant") { answer = text; continue; }
      const signal = observeStyle(text, answer);
      // Don't turn a preference about a particular task into a global habit
      // just because two different scoped routines both mention examples.
      if (signal && !(signal.reverse && session.partition_id) &&
          !parseRoutine(text) && !parseExamplePreference(text) && !parseExplanationCorrection(text)) timeline.push({
        signal, text, id: session.session_id, bound: !!session.partition_id,
        time: Date.parse(turn.created_at ?? session.updated_at ?? "") || 0,
      });
      answer = "";
    }
  }
  for (const event of timeline.sort((a, b) => a.time - b.time)) add(event.signal, event.text, event.id, event.bound);
  if (current && cue) add(cue, current.text, current.id, false);
  const drafts: ProgrammaticCandidate[] = [];
  for (const [style, bucket] of buckets) {
    const observations = [...bucket.values()];
    const ids = [...new Set(observations.map(o => o.id))];
    const habit = observations.some(o => o.durable && !o.bound);
    const applied = observations.filter(o => o.kind === "adopted").length;
    if (!habit && (observations.length < 2 || !observations.some(o => !o.bound))) continue;
    // Two independent corrections in the same conversation can corroborate
    // one another. One-off requests for explanation need a second context.
    if (!habit && ids.length < 2 && !applied && (style === "examples" || style === "analogy")) continue;
    const [label, positive] = styles[style];
    const value = observations[0]?.reverse ? opposite[style] : positive;
    if (!value) continue;
    drafts.push({
      scope: "global", category: "communication", key: "behavior_" + style, label, value,
      source_session_id: "conversation_synthesis", confidence: habit ? 0.8 : 0.72,
      observation_count: observations.length, session_ids: ids.slice(-12),
      excerpt: [habit ? "本人明确了长期做法" : "", ids.length + " 段对话中有 " + observations.length + " 条不同反馈",
        applied ? applied + " 次明确选择或复用" : ""].filter(Boolean).join("，"),
    });
  }
  return { handled: !!cue, drafts };
}
