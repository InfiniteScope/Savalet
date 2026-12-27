import { createHash } from "node:crypto";
import type { ConversationProfileSource, ConversationProfileTurn } from "./index.ts";

// Wire samples, model responses and profile entries never carry this
// binding. Only the reader's original user turn can originate one.
type Evidence = { chat: string; turn: string; at: number; generation?: string };
const sources = new WeakMap<object, Evidence>();
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const chatDigest = (session: string) => createHash("sha256").update(session).digest("hex");

export function identifyHistoryTurn(copy: ConversationProfileTurn, session: ConversationProfileSource, original: ConversationProfileTurn) {
  const at = Date.parse(original.created_at ?? "");
  if (session.session_id && original.role === "user" && copy.text && at > 0) {
    const chat = chatDigest(session.session_id);
    const generation = session.history_identity;
    sources.set(copy, { chat, turn: digest([chat, generation, at, original.text]), at,
      ...(generation && /^[a-f0-9]{64}$/.test(generation) && { generation }) });
  }
}

export function bindDraftEvidence<T extends object>(target: T, source: object): T {
  const evidence = sources.get(source);
  if (evidence) sources.set(target, evidence);
  return target;
}

export function draftEvidence(source: object): Evidence | undefined {
  return sources.get(source);
}
