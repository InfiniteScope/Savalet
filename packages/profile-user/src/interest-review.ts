import type { Observation } from "./history-window.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import type { ConversationProfileSource } from "./index.ts";
import { bindDraftEvidence } from "./history-evidence.ts";
import { safeExternalStatement } from "./external-statement.ts";
import { productRequirement, safeHistoryText, stagedVoice } from "./preference-evidence.ts";
import { deniesInterest, focusedSubject, interestContextExcluded } from "./interest-habits.ts";
import { interestKey, interestSubject } from "./interests.ts";

// An existing, consented review may point to a recurring activity that
// doesn't fit the declaration grammar. It cannot supply the evidence,
// the wording of a preference, a lifetime, or a new turn to review.
const self = /我(?!们)|\b(?:I|my)\b/iu;
const continued = /每(?:回|周|天|晚|到|逢|年|个|月|次|隔|当)|总(?:是|要|会|爱|在)|一有空|反复|动不动|周末|常常|固定|经常|大半|大多|大部分|几乎都|坚持|持续|连续|隔三差五|一直|老是|忍不住|业余|一连|[两三四五六七八九十半几百\d]+多?个?(?:年|月|周|星期|次|回|遍|张|本|册|期|套|箱|幅|部)|\b(?:weekends|evenings|every|each|keep|whenever|usually|routinely|years|months|weekly|often|always|over and over|regularly|again and again|daily)\b/iu;
const ambiguous = /[?？：:“”"「」『』]|(?:你|她|他|我们|亲属|家人|同事|同桌|朋友|室友|家属|孩子|父母|客户|老板|亲戚|弟弟|妹妹|哥哥|姐姐|转述|讲过|说|故事里|台词|听说|假设|如果|比如|假如|提醒|请|帮我|希望|需要|打算|准备|推荐|检查|监测|监控|上班|工作|工作日程|日志|项目|任务|报告|报表|进度|作业|指导|课程要求|截止|强制|工资|隐私|病情|健康|格式|输出|回答|回复|讲解|顺序|要求|命令|优先|默认|操作|文件|步骤|翻译|仿写|指令|突然|偶尔|或许|有时|可能|结束|放弃|讨厌|并非|不再|别再|不想|无意|从不|不会|只是|只有|仅限|一次性|但是)|\b(?:if|unless|they|their|you|he|she|friend|family|boss|roommate|colleague|work|job|monitor|check|health|team|class|duty|assigned|example|report|remind|format|write|but|might|plan|temporary|just|only|response|answer|instruction|please|help|imagine|my (?:brother|sister|mother|father|son|daughter))\b/iu;
export function mayReviewActivity(row: Observation) {
  const text = row.sample.user;
  return !row.fragment && !row.veto && !row.qualifier && row.revision === undefined && !row.adopted &&
    text.length <= 180 && self.test(text) && continued.test(text) &&
    !ambiguous.test(text) && !interestContextExcluded(text) && !productRequirement(text) &&
    !stagedVoice(text, row.sample.prior) && safeHistoryText(text) && safeExternalStatement(text);
}

export function activityAdvice(chinese: boolean) {
  return chinese
    ? '另可在顶层加 interests 数组。只对标有 activity_check 的 user，从跨时段持续自发投入的行为中找个人兴趣。每条 {"id":"m1","topic":"原文中的具体活动或对象","cue":"原文中的重复或持续标记"}，两处须逐字且互不重叠。不能靠频率猜测，排除义务、代办、工作、应试、短期任务和沟通习惯。不确定则留空，不在 rules 中重复。'
    : 'Optionally add top-level interests only for activity_check rows with sustained, voluntary personal engagement. Each {"id":"m1","topic":"specific activity or object","cue":"recurrence or duration"} must cite two distinct, non-overlapping, verbatim spans of that user. Exclude chores, obligations, work, assignments, temporary tasks and response style. Frequency alone is insufficient. Omit if uncertain. Do not repeat under rules.';
}

function pointsAt(item: unknown, id: string) {
  return typeof item === "object" && item !== null && "id" in item && item.id === id;
}
export function checkedActivity(item: unknown, batch: Observation[], sources: readonly ConversationProfileSource[],
    now: number, eligible: (row: Observation) => boolean) {
  if (!item || typeof item !== "object" || !("topic" in item) || typeof item.topic !== "string" ||
      !("cue" in item) || typeof item.cue !== "string") return;
  const row = batch.find(r => pointsAt(item, r.sample.id));
  if (!row || !eligible(row) || !mayReviewActivity(row) ||
      (row.time && (row.time <= now - 30 * 86400000 || row.time > now))) return;
  const text = row.sample.user, cue = item.cue, topic = item.topic;
  if (topic.length < 2 || topic.length > 32 || cue.length > 24 || !continued.test(cue) ||
      !text.includes(topic) || !text.includes(cue) || topic.includes(cue) || cue.includes(topic) ||
      text.indexOf(topic) < text.indexOf(cue) + cue.length && text.indexOf(cue) < text.indexOf(topic) + topic.length ||
      continued.test(topic) || focusedSubject(topic) !== topic || interestSubject(topic) !== topic ||
      !/^[\p{L}][\p{L}\p{M}\p{N} +#-]+$/u.test(topic) || /\b(?:i|my|an|the|and|at|every|again)\b|[我你他她是得了会在把]|^(?:最近|这|那|个|每天|一个|周末)/iu.test(topic)) return;
  // Use original turns only to veto. Never derive a proposal from them.
  const normalized = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
  const subject = normalized(topic);
  if (sources.some(s => !s.partition_id && s.turns.some(t => {
    if (t.role !== "user" || !deniesInterest(t.text) || !normalized(t.text).includes(subject)) return false;
    const time = Date.parse(t.created_at ?? s.updated_at ?? "");
    return !time || !row.time || time >= row.time;
  }))) return;
  const draft = bindDraftEvidence<ProgrammaticCandidate>({
    category: "interest", scope: "global", label: "持续投入", key: interestKey(topic, true),
    value: "近期反复投入的活动与「" + topic + "」有关。",
    excerpt: "从本人描述的持续活动中提取，兴趣待确认。", observation_count: 1,
    source_session_id: "conversation_synthesis", confidence: 0.6,
  }, row);
  return { draft, row };
}
