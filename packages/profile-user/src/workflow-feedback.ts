import { parseRoutine, workflowTask } from "./experiences.ts";
import { observeStyle } from "./behavior.ts";
import type { ConversationProfileSource, ConversationProfileTurn } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";

// A recurring correction to a deliverable should not change ordinary chat.
// Infer only an observable action. Names, source code, deadlines, model output
// and the text of a private assignment must never become a portable routine.
const formats = [
  {
    tasks: ["整理会议纪要", "写周报", "写月报"],
    action: "列出每项工作的负责人和截止时间",
    request: /列出?|标清|补充?|加上|注明|写明|记录|带上/,
    object: /^(?:表|表格|分工表|会议纪要|纪要|模板|清单|安排)$/,
    evidence: [/负责人|谁负责|责任人|分工/, /截止|期限|何时完成|什么时候交|完成时间/],
  },
  {
    tasks: ["做代码审查"],
    action: "为发现的问题附上复现步骤",
    request: /(?:给|补|加|写|附|列|说明|告诉我).{0,10}(?:复现|重现)/,
    object: /^(?:步骤|复现步骤|复现方法|方法)$/,
    evidence: [/(?:复现|重现)(?:步骤|方法|路径|条件)|(?:怎么|如何|怎样)(?:复现|重现)/],
  },
  {
    tasks: ["写代码"],
    action: "随代码附上单元测试",
    request: /(?:给|补|加|写|附|带上).{0,8}单元测试/,
    object: /^(?:测试|单元测试|测试代码|测试用例|用例)$/,
    evidence: [/单元测试|\b(?:assert|expect|it|test)\s*[.(]|def test_|#\[test\]/i],
  },
  {
    tasks: ["读论文"],
    action: "提炼研究假设，并说明方法的局限",
    request: /指出|列出|列下|提炼|讲清|写明|找出|补充|说明|整理|分析/,
    object: /^(?:总结|表|表格|摘要|模板|提纲|思路)$/,
    evidence: [/假设|成立条件/, /局限|限制|适用范围/],
  },
] as const;

const edits = {
  brief: "精简篇幅，只保留要点",
  takeaway: "先给结论，再解释理由",
  natural: "用自然的口吻，减少客套",
  examples: "补一个具体例子",
  analogy: "用贴切的类比来说明",
  plain: "用通俗的语言说明",
  steps: "把操作分成具体步骤",
  compare: "用表格比较不同方案",
};

type Observation = { id: string; action: string; adopted: boolean };

function accepted(text: string, object: RegExp): boolean {
  const statement = text.replace(/[。！!，, ]*(?:以后|今后)(?:就|也|都|还)*(?:这样|这么)[来吧了做写说讲。！! ]*$/, "");
  const use = /^我(?:已经|直接|刚刚|就)?(?:用上了|采用了|采纳了|拿去用了|跑通了|发出去了)(.*?)[。！! ]*$/.exec(statement);
  return !!use && (!use[1] || object.test(use[1].replace(/^(?:你(?:给)?的)?[这那]?[个份组张套段些]?/, "")));
}

/** Called only on filtered, opt-in histories. Prefer the task the person
 * requested; never let an assistant's incidental subject set the scope. */
export function workflowFeedback(sessions: readonly ConversationProfileSource[]) {
  const observations = new Map<string, Map<string, Observation>>();
  const bound = new Set<ConversationProfileTurn>();
  for (const session of sessions) {
    let task: string | undefined;
    let prior = "";
    let requested = "";
    for (const turn of session.turns) {
      const text = turn.text.trim();
      if (turn.role === "assistant") {
        prior = text.slice(0, 1800);
        continue;
      }
      const response = prior;
      prior = "";
      const named = text && workflowTask(text);
      const current = named || (response ? task : undefined);
      const lastRequest = !named && response ? requested : "";
      task = named || undefined;
      requested = "";
      if (!current || !text || text.length > 300) continue;
      const style = observeStyle(text, response);
      let action = "";
      let adopted = false;
      if (style && style.kind !== "habit") {
        action = edits[style.style];
        adopted = style.kind === "adopted";
        bound.add(turn);
      } else {
        if (/不|没|别|也许|无须|如果|除非|只在|仅|可能|假如|失败|有误|原文|被要求|试试|据说|还是算了/.test(text)) continue;
        for (const format of formats) {
          if (!format.tasks.some(t => t === current)) continue;
          if (format.request.test(text) && format.evidence.every(pattern => pattern.test(text))) {
            action = format.action;
            break;
          }
          // A mere "好" or the assistant's claim of success is insufficient.
          if (lastRequest === format.action && format.evidence.every(pattern => pattern.test(response)) &&
              !/无法|未能|缺少|没有|不能|待补|待定|待确认|未(?:指定|填写|确定|提供|找到|实现)|尚不明确/.test(response) &&
              accepted(text, format.object)) {
            adopted = true;
            action = format.action;
            break;
          }
        }
      }
      if (!action) continue;
      task = current;
      if (!adopted) requested = action;
      const bucket = observations.get(current) ?? new Map<string, Observation>();
      const fingerprint = text.normalize("NFKC").replace(/[\s\p{P}]/gu, "").toLowerCase();
      if (!bucket.has(fingerprint)) bucket.set(fingerprint, { id: session.session_id, action, adopted });
      observations.set(current, bucket);
    }
  }
  const drafts: ProgrammaticCandidate[] = [];
  for (const [task, seen] of observations) {
    const bucket = Array.from(seen.values());
    const supported = [...new Set(bucket.map(o => o.action))].filter(action => {
      const hits = bucket.filter(o => o.action === action);
      return new Set(hits.map(o => o.id)).size >= 2 || (hits.length > 1 && hits.some(o => o.adopted));
    });
    if (!supported.length) continue;
    const evidence = bucket.filter(o => supported.includes(o.action));
    const routine = parseRoutine("以后" + task + "时，" + supported.sort().join("，"));
    if (!routine) continue;
    const n = new Set(evidence.map(o => o.id)).size;
    const uses = evidence.filter(o => o.adopted).length;
    drafts.push({ ...routine, observation_count: evidence.length, confidence: 0.72,
      source_session_id: "conversation_synthesis",
      excerpt: n + " 段对话中有 " + evidence.length + " 条不同反馈" + (uses ? "，" + uses + " 次确认使用" : "") });
  }
  return { drafts, bound };
}
