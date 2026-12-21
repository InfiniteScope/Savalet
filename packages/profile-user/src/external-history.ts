import { behaviorSuggestions, observeStyle } from "./behavior.ts";
import { externalOptOut, externalPreference, externalTurnStatement } from "./external-feedback.ts";
import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { workflowFeedback } from "./workflow-feedback.ts";

/** Work on a single authorized client's bounded history. Never persist the
 * input sessions, assistant answers, transcript IDs or free-form evidence. */
export function externalHistorySuggestions(sessions: readonly ConversationProfileSource[]): ProgrammaticCandidate[] {
  const veto = new Set(sessions.filter(s => s.turns.some(t => t.role === "user" && externalOptOut(t.text)))
    .map(s => s.session_id));
  const direct: { item: ProgrammaticCandidate; time: number }[] = [];
  const indirect: ConversationProfileSource[] = [];
  for (const s of sessions) {
    if (!s.session_id || s.partition_id || veto.has(s.session_id)) continue;
    const turns = s.turns.map(turn => {
      if (turn.role === "assistant") return turn;
      const text = turn.role === "user" ? externalTurnStatement(turn.text.trim()) : "";
      const item = text && externalPreference(text);
      // Keep an empty turn as a boundary so that two nonadjacent turns
      // cannot accidentally look like an accepted suggestion.
      if (item && !item.key.startsWith("behavior_")) {
        direct.push({ item, time: Date.parse(turn.created_at ?? s.updated_at ?? "") || 0 });
        return { ...turn, text: "" };
      }
      // A rejected question about a habit must not re-enter as evidence.
      if (!item && observeStyle(text, "")?.kind === "habit") return { ...turn, text: "" };
      return { ...turn, text };
    });
    indirect.push({ session_id: s.session_id, title: "", updated_at: s.updated_at, turns });
  }
  const byKey = new Map<string, ProgrammaticCandidate>();
  for (const { item } of direct.sort((a, b) => a.time - b.time)) {
    const key = item.scope + ":" + item.key;
    byKey.delete(key);
    byKey.set(key, { ...item, excerpt: "本人明确表达的偏好" });
  }
  const { drafts, bound } = workflowFeedback(indirect);
  for (const session of indirect) {
    session.turns = session.turns.map(turn => bound.has(turn) ? { ...turn, text: "" } : turn);
  }
  const scoped = drafts.filter(item => !byKey.has(item.scope + ":" + item.key));
  const values = new Set([...byKey.values()].map(item => item.value));
  const habits = behaviorSuggestions(indirect).drafts.filter(item => !values.has(item.value))
    .map(({ session_ids: _, ...item }) => item);
  return [...scoped, ...habits, ...byKey.values()].filter(item => item.scope === "global" || /^domain:[a-z0-9_-]{2,40}$/.test(item.scope));
}
