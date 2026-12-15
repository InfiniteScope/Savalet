import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { projectStatement } from "./lessons.ts";

// Only reusable actions with an observable cue. Never copy a topic, answer or
// workspace excerpt into a global preference.
const styles = {
  examples: ["讲解举例", "解释陌生概念或方法时，配一个具体例子，讲清它怎么用。"],
  brief: ["回答篇幅", "先用几句话说清重点，追问时再展开。"],
  natural: ["对话口吻", "像平时聊天那样说话，省掉客服式开场和客套。"],
  compare: ["方案比较", "比较多个方案时，用表格对齐差异和取舍。"],
} as const;
type Style = keyof typeof styles;
type Signal = { style: Style; kind: "habit" | "adopted" | "request" };

export function excludedFeedback(text: string): boolean {
  return /(?:这次|这趟|这回|这一?轮|本轮|本次|今天先|仅此一次|仅限本|只限这|暂时|别记|不要记|不用记|不要保存|不要存入|不必记)|(?:他|她|同事|老板|朋友|用户|老师|原文|文档|客户)(?:跟我|对我)?(?:说|要求|希望|喜欢|习惯)|(?:说|写道|原话)[：:\s]*[“「"]|^\s*[>“「"]|引文|转述|翻译这|代码如下|\x60\x60\x60/.test(text);
}

function tableRows(text: string): string[] {
  const rows = text.split(/\r?\n/).map(s => s.trim()).filter(s => /^\|[^|]+\|[^|]+\|/.test(s));
  return rows.length >= 3 && /^\|[ :|-]+\|$/.test(rows[1]!) ? rows : [];
}

export function observeStyle(text: string, answer: string): Signal | undefined {
  if (text.length > 600 || /(?:我是不是|你觉得我|我可能|如果我|假如我|你说我|难道我|我哪有|我并不|我不太|我没有|我不怎么|我也不|并不喜欢|不习惯|不怎么喜欢)/.test(text) || excludedFeedback(text) || projectStatement(text) ||
      /(?:不要|不用|别|不想|不喜欢|不爱|不再|不需要|不必|并非|没用|不适合|讨厌|反感).{0,10}(?:例子|举例|示例|实例|表格|精简|简短|简洁|口语|朋友)|没采纳|没采用|没看懂|没帮助|不管用/.test(text)) return;
  if (/我.{0,14}(?:习惯|一般|喜欢|偏好|总是|通常|更容易).{0,12}(?:看|用|照着|有|从|先).{0,8}(?:例子|实例|示例|举例)|我.{0,8}(?:看|有).{0,6}(?:例子|实例).{0,6}(?:容易懂|容易理解|才懂|才能懂)/.test(text))
    return { style: "examples", kind: "habit" };
  if (/我.{0,12}(?:平时|习惯|喜欢|一向|通常|更爱).{0,14}(?:简短|简洁|精简|几句话|嫌啰嗦|看重点)/.test(text))
    return { style: "brief", kind: "habit" };
  if (/(?:跟我|和我|咱|你).{0,20}(?:像.{0,4}朋友|别用客服腔|不用客套).{0,12}(?:说|聊|自然|就行)/.test(text))
    return { style: "natural", kind: "habit" };
  if (answer) {
    // Reusing a template with changed data is stronger than a bare "好" or
    // copying the answer verbatim. Require independent reuse before proposing it.
    const previous = tableRows(answer.slice(0, 2400));
    if (previous.length) {
      const current = tableRows(text);
      if (/对比|比较|方案|差异|优缺点/.test(previous[0]!) && current[0] === previous[0] &&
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
  }
  if (/举(?:一|两|几|个|些|[0-9]|现实|生活|中|的|具体|实际|简单|小|真实){0,14}例(?:子|说明|讲|解释|看看|[。？！!?,，\s]|$)|(?:给|用|来|配)(?:我|一|两|几|个|些|具体|实际|简单|小){1,7}(?:例子|实例|示例)/.test(text))
    return { style: "examples", kind: "request" };
}

export function behaviorSuggestions(
  sessions: readonly ConversationProfileSource[],
  current?: { text: string; answer: string; id: string },
  history?: () => readonly ConversationProfileSource[],
): { handled: boolean; drafts: ProgrammaticCandidate[] } {
  const cue = current && observeStyle(current.text, current.answer);
  if (current && !cue) return { handled: false, drafts: [] };
  type Observation = { id: string; kind: Signal["kind"]; bound: boolean };
  const buckets = new Map<Style, Map<string, Observation>>();
  function add(signal: Signal, text: string, id: string, bound: boolean) {
    if (!id || (cue && cue.style !== signal.style)) return;
    const bucket = buckets.get(signal.style) ?? new Map<string, Observation>();
    const key = text.normalize("NFKC").replace(/[\s\p{P}]/gu, "").toLowerCase();
    if (!bucket.has(key) || (bucket.get(key)?.bound && !bound)) bucket.set(key, { id, kind: signal.kind, bound });
    buckets.set(signal.style, bucket);
  }
  if (current && cue) add(cue, current.text, current.id, false);
  for (const session of history && cue?.kind !== "habit" ? history() : sessions) {
    let answer = "";
    for (const turn of session.turns) {
      const text = turn.text.trim();
      if (turn.role === "assistant") { answer = text; continue; }
      const signal = observeStyle(text, answer);
      if (signal) add(signal, text, session.session_id, !!session.partition_id);
      answer = "";
    }
  }
  const drafts: ProgrammaticCandidate[] = [];
  for (const [style, bucket] of buckets) {
    const observations = [...bucket.values()];
    const ids = [...new Set(observations.map(o => o.id))];
    const habit = observations.some(o => o.kind === "habit" && !o.bound);
    const applied = observations.filter(o => o.kind === "adopted").length;
    if (!habit && (observations.length < 2 || !observations.some(o => !o.bound))) continue;
    // Two independent corrections in the same conversation can corroborate
    // one another. One-off requests for explanation need a second context.
    if (!habit && ids.length < 2 && !applied && style === "examples") continue;
    const [label, value] = styles[style];
    drafts.push({
      scope: "global", category: "communication", key: "behavior_" + style, label, value,
      source_session_id: "conversation_synthesis", confidence: habit ? 0.8 : 0.72,
      observation_count: observations.length, session_ids: ids.slice(-12),
      excerpt: [habit ? "本人描述了日常习惯" : "", ids.length + " 段对话中有 " + observations.length + " 条不同反馈",
        applied ? applied + " 次明确选择或复用" : ""].filter(Boolean).join("，"),
    });
  }
  return { handled: !!cue, drafts };
}
