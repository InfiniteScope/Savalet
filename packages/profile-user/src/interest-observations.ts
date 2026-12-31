import type { ConversationProfileSource, ConversationProfileTurn } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { bindDraftEvidence, bindRoutineEvidence, draftEvidence } from "./history-evidence.ts";
import { interestKey, parseInterestStatement, readInterestStatement } from "./interests.ts";
import { safeExternalStatement } from "./external-statement.ts";
import { withheldFromReview } from "./preference-withdrawal.ts";
import { safeHistoryText, productRequirement, stagedVoice } from "./preference-evidence.ts";
import { explorationTrails } from "./interest-trails.ts";
import type { currentConversations } from "./preference-frame.ts";
import { deniesInterest, habitCue, hasSchedule, interestContextExcluded, normalizeSelfReport, personalContext, narratedSubject } from "./interest-habits.ts";

const cue = /(?:喜欢|热爱|酷爱|偏爱|痴迷|迷上|爱[读听看刷]|兴趣|关注|研究|学习|推荐|找|再来|收藏|阅读|读|看|听|刷|追)|\b(?:like|love|enjoy|into|interested|recommend|suggest|find|read|reading|collecting|watching|keep)\b/i;
const blocked = /[：:“”"'‘’「」『』]|(?:相比|比起|对比|相较|比较起来|不如|例外|的时候|时[，,]|最烦|讨厌|只是|假设|例如|假如|设想|玩笑|虚构|翻译|摘抄|引用|调侃|假装|演示|写道|原句|别人|所谓|并非|不再|以前|曾经|说错|那句|改写|改成|如果|要是|但是|不过|才会|仅当|偶尔|可能|也许|不代表|不算|不喜欢|没兴趣|前提|只有|明天|今天|作业|作报告|交差|任务需要)|\b(?:unless|if|but|instead|used to|once|someone|pretend|example|quote|suppose|might|maybe|only|hypothetically|homework)\b/iu;

function permitted(text: string) {
  return text.length <= 600 && !blocked.test(normalizeSelfReport(text))
    && !interestContextExcluded(text) && !productRequirement(text)
    && safeHistoryText(text) && safeExternalStatement(text);
}

// A neighboring clause can be discarded only if it is recognizably a
// separate request. Unknown fragments may identify a speaker or constraint.
function separateRequest(part: string) {
  return /^(?:(?:请你?|麻烦你?|帮我|给我|能否|能不能|可以|能)(?:帮我|给我|再)?|(?:每天|每周|每月)?(?:推荐|发|推送|找|列出|分享|介绍|再来|提供|有推荐))|^(?:(?:can|could|would|will) you |please |recommend |suggest |find |show me |any recommendations\b)/iu.test(part);
}

// First check the WHOLE turn. An adjoining request may be removed, but a
// qualification, attribution, opt-out or unsafe payload must never be removed.
export function declaredInterests(text: string): ProgrammaticCandidate[] {
  if (text.length > 600) return [];
  // Never borrow the speaker or their enthusiasm from an adjacent clause.
  const implicit = !/我|\bI\b/iu.test(text);
  if (implicit && (!personalContext(text) || /[，,;；]|[。！？!?]\s*\S|\.\s+\S/u.test(text))) return [];
  if (!implicit && !cue.test(text) && !habitCue.test(text) && !personalContext(text) && !narratedSubject(text)) return [];
  if (!permitted(text)) return [];
  if (hasSchedule(text)) {
    const scheduled = parseInterestStatement(text, true);
    if (scheduled) return [scheduled];
  }
  const parts = text.split(/(?<=[，,。！？；;!?]|\.\s)/u).map(s => s.trim().replace(/[；;，,]$/, "")).filter(Boolean);
  const result = new Map<string, ProgrammaticCandidate>();
  let unexplained = false;
  for (const part of parts) {
    // For an example accept a positive personal evaluation with a subject,
    // never copy a hypothetical instruction following the discourse marker.
    const statement = part.replace(/^比如(?=我(?:挺|真的|特别|很|蛮|非常)喜欢)/u, "");
    const item = parseInterestStatement(statement, true);
    if (!item) {
      if (!separateRequest(part)) unexplained = true;
      continue;
    }
    if (parts.length > 1 && /(?:^|[，,。；;！？!?])\s*(?:但|只|仅|别|而|不|也就|除此|除了|为[了此]|因为|仅限|未经|取决于|和我无关|有时|when |except |for |unless |just |as |since |until |during )/iu.test(text)) continue;
    result.set(item.key, item);
  }
  if (unexplained) {
    // Never throw away a qualifier. Only a complete, independently parsed
    // account of sustained practice can be retained with its duration.
    if (parts.length !== 2 || !narratedSubject(text)) return [];
    const account = parseInterestStatement(text, true);
    return account ? [account] : [];
  }
  return [...result.values()].slice(0, 3);
}

const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]/gu, "");
// Politeness and quantity alone are not independent evidence of exploration.
const actionSignature = (text: string) => normalize(text)
  .replace(/^(?:请|麻烦|再|能不能|给我|帮我|我想|继续|please|canyou|couldyou)+/iu, "")
  .replace(/[一二两三四五几多\d]+(?=[篇本部份些个])|(?:another|afew|more|some)(?=books?|videos?|articles?|papers?)/giu, "");
type Witness = { turn: ConversationProfileTurn; id: string; time: number; item?: ProgrammaticCandidate };

export function collectInterests(
  original: readonly ConversationProfileSource[], current: ReturnType<typeof currentConversations>,
  qualifiers: Map<object, string> | undefined, external: boolean, now = Date.now(), standaloneOnly = false,
) {
  const bound = new Set<ConversationProfileTurn>();
  const trails = explorationTrails<Witness>();
  const byTopic = new Map<string, { topic: string; votes: Witness[] }>();
  const topics = new Set<string>();
  const drafts: ProgrammaticCandidate[] = [];
  for (const session of current.sessions) {
    if (session.partition_id) continue;
    let prior: string | undefined;
    for (const turn of session.turns) {
      if (turn.role !== "user") continue;
      const preceding = prior;
      prior = turn.text;
      if (!turn.text || current.removed.has(turn) || withheldFromReview(turn) || stagedVoice(turn.text, preceding) || current.amended.has(turn) || current.revisions.has(turn)
          || current.vetoes.has(turn) || qualifiers?.has(turn)) continue;
      const text = turn.text.trim();
      const time = Date.parse(turn.created_at ?? session.updated_at ?? "") || 0;
      function record(topic: string, item?: ProgrammaticCandidate) {
        if (time && time <= now - 30 * 86400_000 && !item?.key.startsWith("interest_long_")) return;
        const key = interestKey(topic, true);
        const group = byTopic.get(key) ?? { topic, votes: [] };
        group.votes.push({ turn, id: session.session_id, time, ...(item && { item }) });
        byTopic.set(key, group);
      }
      const reports = declaredInterests(text);
      if (reports.length) {
        // A model-assisted review must retain the whole context of mixed requests.
        if (standaloneOnly && (reports.length !== 1 || reports[0]!.value !== text)) continue;
        bound.add(turn);
        for (const item of reports) record(readInterestStatement(item.value)!.topic, item);
      } else if (!time || time > now - 30 * 86400_000) {
        trails.observe({ turn, id: session.session_id, time });
      }
    }
  }
  if (!byTopic.size && !trails.hasVotes()) return { bound, topics, drafts };
  // A revoked statement may have been blanked during history normalization.
  // Unfiltered turns are vetoes ONLY and cannot supply candidate content.
  const denials = original.flatMap(s => s.partition_id ? [] : s.turns.flatMap(t =>
    t.role === "user" && t.text.length <= 600 && deniesInterest(t.text)
      ? [{ text: normalize(t.text), time: Date.parse(t.created_at ?? s.updated_at ?? "") || 0 }] : []));
  const eligible = (topic: string, w: Witness) => !denials.some(d =>
    (!d.time || !w.time || d.time >= w.time) && d.text.includes(normalize(topic)));
  for (const { topic, votes } of trails.groups(eligible)) {
    const key = interestKey(topic, true);
    const prior = byTopic.get(key);
    if (prior) prior.votes.push(...votes);
    else byTopic.set(key, { topic, votes });
  }
  for (const [key, { topic, votes }] of byTopic) {
    const valid = votes.filter(w => eligible(topic, w));
    const direct = valid.filter(w => w.item).sort((a, b) => b.time - a.time)[0];
    const ids = [...new Set(valid.map(w => w.id))];
    if (direct) {
      const item = direct.item!;
      drafts.push(external
        ? bindDraftEvidence({ ...item, excerpt: "本人表达的兴趣" }, direct.turn)
        : { ...item, source_session_id: "conversation_synthesis", observation_count: ids.length, session_ids: ids });
    } else {
      if (ids.length < 2 || new Set(valid.map(w => actionSignature(w.turn.text))).size < 2) continue;
      const draft: ProgrammaticCandidate = {
        scope: "global", category: "interest", key, label: "反复探索",
        value: "最近多次查找与「" + topic + "」有关的资料。",
        confidence: 0.65, observation_count: ids.length, source_session_id: "conversation_synthesis",
        excerpt: ids.length + " 段独立对话中反复提及该主题，兴趣待确认。", ...(!external && { session_ids: ids }),
      };
      drafts.push(external ? bindRoutineEvidence(draft, valid.flatMap(w => draftEvidence(w.turn) ?? [])) : draft);
    }
    topics.add(topic.normalize("NFKC").toLowerCase());
  }
  drafts.sort((a, b) => b.confidence - a.confidence || (b.observation_count ?? 1) - (a.observation_count ?? 1));
  return { bound, topics, drafts: drafts.slice(0, 8) };
}
