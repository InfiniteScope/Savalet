import { stagedVoice, quotedVoice } from "./history-window.ts";
import { behaviorSuggestions, observeStyle } from "./behavior.ts";
import { activityChoices, correctedChoice, supportedChoices } from "./activity-choices.ts";
import { externalOptOut, externalPreference, externalTurnStatement, productRequirement } from "./external-feedback.ts";
import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { workflowFeedback } from "./workflow-feedback.ts";
import { recurringMethods } from "./recurring-methods.ts";

// A retraction is negative evidence only. It can suppress a new proposal
// from the same history source; it can never change a reviewed profile.
const retract = /(?:撤销|撤回|撤掉|收回|取消|作废).{0,24}(?:要求|偏好|习惯|规定|之前|说过|刚才|上回|指示)|(?:偏好|习惯|要求|指示|之前说的|刚才说的|那个规定).{0,18}(?:作废|撤回|撤销|撤掉|收回|取消|不算了)|(?:现在|以后)?不再(?:偏好|喜欢|希望|习惯|需要)|\b(?:i (?:no longer (?:prefer|like|want|need)|retract|take back|withdraw)|(?:scratch|retract|withdraw|cancel) (?:my|that|what I said))\b/i;
function terms(text: string) {
  // Ignore boilerplate so a retracted request about one activity cannot
  // cancel all requests starting with "以后帮我" or "I prefer".
  const value = text.normalize("NFKC").toLowerCase()
    .replace(/以后|之前|上回|上次|刚才|希望|需要|要求|用户|喜欢|习惯|取消|偏好|每次|都是|还是|总是|当时|默认|帮我|给我|回答/g, " ");
  const words = new Set((value.match(/[a-z]{4,}/g) ?? []).filter(w =>
    !/^(?:prefer|always|usually|please|want|when|like|what|that|request|preference|every|with|from|using|have|only|need)$/.test(w)));
  for (const match of value.matchAll(/(?=(\p{Script=Han}{3}))/gu)) words.add(match[1]!);
  return words;
}

/** Work on a single authorized client's bounded history. Never persist the
 * input sessions, assistant answers, transcript IDs or free-form evidence. */
export function externalHistorySuggestions(sessions: readonly ConversationProfileSource[]): ProgrammaticCandidate[] {
  const veto = new Set(sessions.filter(s => s.turns.some(t => t.role === "user" && externalOptOut(t.text)))
    .map(s => s.session_id));
  const direct: { item: ProgrammaticCandidate; time: number }[] = [];
  const indirect: ConversationProfileSource[] = [];
  const choices: Parameters<typeof supportedChoices>[0] = [];
  const eligible: ConversationProfileSource[] = [];
  const withdrawn: { words: Set<string>; time: number }[] = [];
  for (const s of sessions) {
    if (!s.session_id || s.partition_id || veto.has(s.session_id)) continue;
    const usable = s.turns.map((turn, index) => {
      if (turn.role === "assistant") return turn;
      const prior = s.turns[index - 2];
      if (stagedVoice(turn.text, prior?.role === "user" ? prior.text : undefined) || quotedVoice(turn.text, turn.text)) return { ...turn, text: "" };
      if (turn.role === "user" && turn.text.length <= 600 && retract.test(turn.text) && !/[“”「」"？?]|(?:转述|原话|翻译|别人|同事)/.test(turn.text)) {
        withdrawn.push({ words: terms(turn.text), time: Date.parse(turn.created_at ?? s.updated_at ?? "") || 0 });
        return { ...turn, text: "" };
      }
      return turn;
    });
    eligible.push({ ...s, turns: usable });
    const turns = usable.map((turn, index) => {
      if (turn.role === "assistant") return turn;
      const time = Date.parse(turn.created_at ?? s.updated_at ?? "") || 0;
      const text = turn.role === "user" ? externalTurnStatement(turn.text.trim()) : "";
      const item = text && externalPreference(text);
      if (!item && turn.role === "user") {
        const signals = activityChoices(turn.text);
        const reply = usable[index - 1];
        const request = usable[index - 2];
        if (!signals.length && reply?.role === "assistant" && reply.text.trim() && request?.role === "user") {
          const correction = correctedChoice(request.text, turn.text);
          if (correction) signals.push(correction);
        }
        if (signals.length) {
          for (const choice of signals) choices.push({ choice, time, session: s.session_id });
          return { ...turn, text: "" };
        }
      }
      // Keep an empty turn as a boundary so that two nonadjacent turns
      // cannot accidentally look like an accepted suggestion.
      if (item && !item.key.startsWith("behavior_")) {
        direct.push({ item, time });
        return { ...turn, text: "" };
      }
      // A rejected question about a habit must not re-enter as evidence.
      if (!item && observeStyle(text, "")?.kind === "habit") return { ...turn, text: "" };
      return { ...turn, text };
    });
    indirect.push({ session_id: s.session_id, title: "", updated_at: s.updated_at, turns });
  }
  const byKey = new Map<string, ProgrammaticCandidate>();
  const observations = [...direct.map(({item, time}) => ({item: {...item, excerpt: "本人明确表达的偏好"}, time})),
    ...supportedChoices(choices)];
  for (const { item } of observations.sort((a, b) => a.time - b.time)) {
    const key = item.scope + ":" + item.key;
    byKey.delete(key);
    byKey.set(key, item);
  }
  const { drafts, bound } = workflowFeedback(indirect);
  for (const session of indirect) {
    session.turns = session.turns.map(turn => bound.has(turn) ? { ...turn, text: "" } : turn);
  }
  const scoped = drafts.filter(item => !byKey.has(item.scope + ":" + item.key));
  const values = new Set([...byKey.values()].map(item => item.value));
  const habits = behaviorSuggestions(indirect).drafts.filter(item => !values.has(item.value))
    .map(({ session_ids: _, ...item }) => item);
  const methods = recurringMethods(eligible).filter(item => !byKey.has(item.scope + ":" + item.key.replace(/_method$/, "")));
  return [...scoped, ...habits, ...methods, ...byKey.values()].filter(item => {
    if (item.scope !== "global" && !/^domain:[a-z0-9_-]{2,40}$/.test(item.scope)) return false;
    if (productRequirement(item.value)) return false;
    if (!withdrawn.length) return true;
    const last = observations.findLast(o => o.item === item)?.time ?? 0;
    const words = terms(item.key.startsWith("routine_choice_") ? item.value.split("时，").at(-1)! : item.value);
    return !withdrawn.some(w => (!w.time || !last || w.time >= last) && [...words].some(word => w.words.has(word)));
  });
}
