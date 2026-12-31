import { deviceConventions } from "./device-conventions.ts";
import { condition, former, retractsChoice, temporaryChoice, withdraws } from "./preference-evidence.ts";
import { currentConversations, lacksAgency } from "./preference-frame.ts";
import { completeRoutine, fragmentDeclarations, routineStatements, statedRoutines } from "./preference-statements.ts";
import { behaviorSuggestions, observeStyle } from "./behavior.ts";
import { activityChoices, correctedChoice, supportedChoices } from "./activity-choices.ts";
import { externalPreference, externalTurnStatement, productRequirement } from "./external-feedback.ts";
import { standingReply } from "./conversation-analyzer.ts";
import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { workflowFeedback } from "./workflow-feedback.ts";
import { recurringMethods } from "./recurring-methods.ts";
import { repeatedSequences } from "./ordered-methods.ts";
import { brokenRoutine, localRoutine, unsuitableRoutine } from "./local-routines.ts";
import { collectInterests } from "./interest-observations.ts";
import { bindDraftEvidence } from "./history-evidence.ts";

/** Work on a single authorized client's bounded history. Never persist the
 * input sessions, assistant answers, transcript IDs or free-form evidence. */
export function externalHistorySuggestions(sessions: readonly ConversationProfileSource[],
    mode: "local" | "review-fallback" = "local"): ProgrammaticCandidate[] {
  const local = mode === "local";
  const direct: { item: ProgrammaticCandidate; time: number }[] = [];
  const indirect: ConversationProfileSource[] = [];
  const choices: Parameters<typeof supportedChoices>[0] = [];
  const eligible: ConversationProfileSource[] = [];
  const withdrawn: { text: string; time: number }[] = [];
  const qualifiers = new Map<object, string>();
  const current = currentConversations(sessions, undefined, qualifiers);
  const conventions = local ? deviceConventions(current.sessions) : [];
  const interests = collectInterests(sessions, current, qualifiers, true);
  for (const s of current.sessions) {
    if (s.partition_id) continue;
    // An implicit frequency statement may be part of a longer burst or
    // receive a later exception. Only accept an independent closing turn
    // here. It must never change what is sent for hybrid review.
    const last = local ? s.turns.findLastIndex(t => t.role === "user") : -1;
    const standalone = last < 0 || s.turns[last - 1]?.role === "user" ? undefined : s.turns[last];
    const fragments = fragmentDeclarations(s.turns, t => current.revisions.has(t) || current.amended.has(t),
      qualifiers, local ? localRoutine : undefined);
    const usable = s.turns.map((turn, index) => {
      if (turn.role === "assistant") return turn;
      if (interests.bound.has(turn)) return { ...turn, text: "" };
      const fragment = fragments.get(turn);
      if (fragment) {
        if (fragments.get(s.turns[index + 1]!) !== fragment) {
          const item = fragment.item ?? (!qualifiers.has(turn) && externalPreference(fragment.text));
          const rejected = local && item && (unsuitableRoutine(fragment.text) || brokenRoutine(item, fragment.text) ||
            s.turns.slice(fragment.start, index + 1).some(part => current.vetoes.get(part)?.(item.label ?? "", "", item.value)));
          if (item && !rejected && (fragment.item || item.category === "communication")) {
            direct.push({ item: bindDraftEvidence(item, turn), time: Date.parse(turn.created_at ?? "") || 0 });
          }
        }
        return { ...turn, text: "" };
      }
      if (qualifiers.has(turn)) return { ...turn, text: "" };
      const revision = current.revisions.get(turn);
      if (turn.role === "user" && (revision !== undefined || lacksAgency(turn.text) || temporaryChoice.test(turn.text) ||
          former.test(turn.text) || retractsChoice(turn.text))) {
        const updates = statedRoutines(turn.text, revision, turn === standalone && !current.vetoes.has(turn));
        for (const item of updates) {
          // A durable assertion can sit beside an expired or temporary one.
          // Recheck the surviving choice without borrowing the other clause.
          if (local && brokenRoutine(item, item.value)) continue;
          direct.push({ item: bindDraftEvidence(item, turn), time: Date.parse(turn.created_at ?? s.updated_at ?? "") || 0 });
        }
        if (!updates.length && turn.text.length <= 600 && retractsChoice(turn.text)) {
          withdrawn.push({ text: turn.text, time: Date.parse(turn.created_at ?? s.updated_at ?? "") || 0 });
        }
        return { ...turn, text: "" };
      }
      return turn;
    });
    eligible.push({ ...s, turns: usable });
    const turns = usable.map((turn, index) => {
      if (turn.role === "assistant") return turn;
      const time = Date.parse(turn.created_at ?? s.updated_at ?? "") || 0;
      const reply = standingReply(turn.text);
      if (reply) {
        if (!current.vetoes.get(turn)?.("", "", reply.value)) direct.push({ item: bindDraftEvidence(reply, turn), time });
        return { ...turn, text: "" };
      }
      const literal = () => {
        if (!local || turn.role !== "user") return;
        const item = localRoutine(turn.text, current.amended.has(turn));
        if (item && !current.vetoes.get(turn)?.(item.label!, "", item.value)) return item;
      };
      const declarations = turn.role === "user" ? statedRoutines(turn.text, undefined, turn === standalone && !current.vetoes.has(turn)) : [];
      const parts = routineStatements(turn.text, declarations);
      if (parts) {
        if (local && unsuitableRoutine(turn.text)) return { ...turn, text: "" };
        for (const [i, item] of declarations.entries()) {
          if (local && brokenRoutine(item, parts[i]!) || current.vetoes.get(turn)?.(item.label ?? "", "", item.value)) continue;
          direct.push({ item: bindDraftEvidence(item, turn), time });
        }
        return { ...turn, text: "" };
      }
      // A condition can span a clause boundary or introduce its own subject.
      // Keep the checked assertion intact before trying smaller field choices.
      const qualified = local && condition(turn.text);
      const whole = qualified && literal();
      if (whole) {
        direct.push({ item: bindDraftEvidence(whole, turn), time });
        return { ...turn, text: "" };
      }
      const text = turn.role === "user" ? externalTurnStatement(turn.text.trim()) : "";
      const routines = declarations.filter(r => !local || !brokenRoutine(r, turn.text));
      const paired = completeRoutine(turn.text, routines);
      const directChoice = paired ?? (text && externalPreference(text));
      const item = local && directChoice && brokenRoutine(directChoice, turn.text) ? null : directChoice;
      if (!item && turn.role === "user") {
        const signals = activityChoices(turn.text).filter(c => !local || !brokenRoutine(c.item, turn.text));
        const reply = usable[index - 1];
        const request = usable[index - 2];
        if (!signals.length && reply?.role === "assistant" && reply.text.trim() && request?.role === "user") {
          const correction = correctedChoice(request.text, turn.text);
          if (correction) signals.push(correction);
        }
        if (signals.length) {
          if (local && signals.some(s => s.explicit) && unsuitableRoutine(turn.text)) return { ...turn, text: "" };
          for (const choice of signals) {
            if (choice.explicit) bindDraftEvidence(choice.item, turn);
            choices.push({ choice, time, session: s.session_id });
          }
          return { ...turn, text: "" };
        }
        if (!qualified && !routines.length) {
          const fallback = literal();
          if (fallback) routines.push(fallback);
        }
        if (routines.length) {
          if (local && unsuitableRoutine(turn.text)) return { ...turn, text: "" };
          for (const item of routines) direct.push({ item: bindDraftEvidence(item, turn), time });
          return { ...turn, text: "" };
        }
      }
      // Keep an empty turn as a boundary so that two nonadjacent turns
      // cannot accidentally look like an accepted suggestion.
      if (item && !item.key.startsWith("behavior_")) {
        if (local && item.key.startsWith("routine_") && unsuitableRoutine(turn.text)) return { ...turn, text: "" };
        direct.push({ item: bindDraftEvidence(item, turn), time });
        return { ...turn, text: "" };
      }
      // A rejected question about a habit must not re-enter as evidence.
      if (!item && observeStyle(text, "")?.kind === "habit") return { ...turn, text: "" };
      return { ...turn, text };
    });
    indirect.push({ session_id: s.session_id, title: "", updated_at: s.updated_at, turns });
  }
  const byKey = new Map<string, ProgrammaticCandidate>();
  const observations = [...direct.map(({item, time}) => ({item: bindDraftEvidence({...item,
      excerpt: /^(?:本人明确更改|根据本人描述)/.test(item.excerpt) ? item.excerpt : "本人明确表达的偏好"}, item), time})),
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
  const methods = [...recurringMethods(eligible), ...repeatedSequences(eligible, current.vetoes)]
    .filter(item => !byKey.has(item.scope + ":" + item.key.replace(/_method$/, "")));
  return [...conventions, ...interests.drafts, ...scoped, ...habits, ...methods, ...byKey.values()].filter(item => {
    if (item.scope !== "global" && !/^domain:[a-z0-9_-]{2,40}$/.test(item.scope)) return false;
    if (productRequirement(item.value)) return false;
    if (!withdrawn.length) return true;
    const last = observations.findLast(o => o.item === item)?.time ?? 0;
    return !withdrawn.some(w => (!w.time || !last || w.time >= last) &&
      withdraws(w.text, item.label ?? "", item.value.split("时，").at(-1)!));
  });
}
