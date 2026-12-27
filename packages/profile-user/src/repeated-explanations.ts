import { parseRoutine } from "./experiences.ts";
import { safeExternalStatement } from "./external-statement.ts";
import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { safeHistoryText, temporaryChoice } from "./preference-evidence.ts";
import type { WithdrawalVeto } from "./preference-withdrawal.ts";

// A length limit on a deliverable belongs to that deliverable. Only count
// direct questions about a subject, never quoted input, tests or instructions
// for another reader. The numbers and subjects are not part of the draft.
export function briefQuestion(text: string) {
  const cap = /(?:控制在|不超过|最多|限)?\s*(\d{1,3})\s*(?:个?字(?:以内|之内|内)|句(?:话)?以?内)|\b(?:in|under|within|at most|no more than) (\d{1,3}) (words?|sentences?)\b/iu.exec(text);
  const limit = cap && Number(cap[1] ?? cap[2]);
  if (cap && (/\d$/u.test(text.slice(0, cap.index)) || !limit || limit > (/句|sentence/iu.test(cap[0]) ? 4 : cap[1] ? 200 : 100))) return;
  const cue = cap ?? /(?:简短|简要|简明|精简)(?:地|一点|点)?|长话短说|用[一两三]句话|\b(?:briefly|in a few words|in one sentence)\b/iu.exec(text);
  if (!cue || !safeExternalStatement(text) || !safeHistoryText(text) || temporaryChoice.test(text)) return;
  const before = text.slice(0, cue.index);
  const after = text.slice(cue.index + cue[0].length);
  if (before.trim() && after.replace(/[.,。!?\s]/gu, "") && !/^(?:请你?|麻烦你?|能否|可以|给我|帮我|please)\s*$/iu.test(before)) return;
  const body = (before + " " + after).toLowerCase()
    .replace(/^[\s,.。!?]+|[\s,.。!?]+$/gu, "").replace(/\s+/gu, " ");
  const request = /^(?:能否|可以|请你?|麻烦你?|please )?\s*(?:帮我|给我|为我)?\s*(讲讲|解释|讲解|介绍|什么是|怎么理解|如何理解|explain |what is |what are |how does )\s*(?:一下|下)?(.{2,42}?)$/u.exec(body);
  const topic = (request?.[2] ?? /^(.{2,42}?)(?:是什么|是什么意思|怎么理解)$/u.exec(body)?.[1])?.trim();
  if (!topic || !/^[\p{L}\d +#-]+$/u.test(topic) ||
      /不要|不必|不能|别再|不用|如果|需要|写|翻译|原文|改成|例句|标题|文案|报告|考题|试卷|出题|回答|回复|字数|长度|老师|同学|老板|孩子|[他她你我]|\b(?:write|draft|translate|title|reply|exam|words?|sentences?|not|for|if|my|your)\b/iu.test(topic)) return;
  return { topic: topic.replace(/\s/gu, ""), form: request?.[1] ?? "definition" };
}

export function repeatedExplanationStyle(sessions: readonly ConversationProfileSource[],
    vetoes?: ReadonlyMap<object, WithdrawalVeto>): ProgrammaticCandidate | undefined {
  const topics = new Set<string>(), chats = new Set<string>(), forms = new Set<string>();
  for (const session of sessions) {
    if (!session.session_id || session.partition_id) continue;
    for (const turn of session.turns) {
      if (turn.role !== "user" || !turn.text || turn.text.length > 200) continue;
      const text = turn.text.normalize("NFKC").trim();
      if (/(?:不必|不再|不要|无需|不用|别再?|取消|讨厌|不喜欢).{0,12}(?:简短|简明|简洁|精简|字数|限字|篇幅|简要)|(?:回答|解释|讲解).{0,10}(?:详细|展开|深入)|\b(?:not brief|in detail|no word limit|don't shorten)\b/i.test(text)) return;
      if (vetoes?.has(turn) || chats.has(session.session_id)) continue;
      const vote = briefQuestion(text);
      if (!vote || topics.has(vote.topic)) continue;
      topics.add(vote.topic);
      chats.add(session.session_id);
      forms.add(vote.form);
    }
  }
  if (chats.size < 3 || forms.size < 2) return;
  const item = parseRoutine("平时解释概念时，先简短说明要点");
  if (!item) return;
  return { ...item, confidence: 0.62, observation_count: chats.size, source_session_id: "conversation_synthesis",
    excerpt: chats.size + " 段不同主题的对话中都要求简短讲解" };
}
