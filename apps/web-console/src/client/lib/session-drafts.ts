import type { ChatInteractionMode, SessionSummaryItem, UploadedAttachment } from "./types.ts";

export interface Draft {
  input: string;
  attachments: UploadedAttachment[];
  partitionId: string;
  mode: ChatInteractionMode;
  strict: boolean;
  readOnly: boolean;
  unsent: boolean;
  changedAt: string;
}

export type HistoryChat = SessionSummaryItem & { hasDraft?: boolean; unsent?: boolean };

// Detach only drafts outside the confirmed removal (e.g. edits made during
// deletion). They remain local and must not resurrect the deleted chat.
export function removeSessionDraft(drafts: ReadonlyMap<string, Draft>, id: string, freshId?: string) {
  const draft = drafts.get(id);
  if (!draft) return drafts;
  const next = new Map(drafts);
  next.delete(id);
  if (freshId && freshId !== id && !next.has(freshId)) next.set(freshId, { ...draft, unsent: true });
  return next;
}

// Drafts are held in the current window only. Model keys and write grants never travel with them.
export function historyWithDrafts(
  sessions: SessionSummaryItem[],
  drafts: ReadonlyMap<string, Draft>,
  en: boolean,
): HistoryChat[] {
  if (!drafts.size) return sessions;
  const saved = new Set(sessions.map(chat => chat.session_id));
  const rows: HistoryChat[] = sessions.map(chat => {
    const draft = drafts.get(chat.session_id);
    if (!draft) return chat;
    const preview = draft.input.trim().replace(/\s+/g, " ").slice(0, 120);
    return {
      ...chat, hasDraft: true, partition_id: draft.partitionId || null,
      preview: [preview, chat.preview].filter(Boolean).join(" · "), updated_at: draft.changedAt,
    };
  });
  for (const [id, draft] of drafts) {
    if (saved.has(id) || !draft.unsent) continue;
    const summary = draft.input.trim().replace(/\s+/g, " ").slice(0, 120);
    rows.push({
      session_id: id, title: summary || draft.attachments[0]?.file_name || (en ? "Draft" : "草稿"),
      preview: summary, hasDraft: true, unsent: true,
      partition_id: draft.partitionId || null, created_at: draft.changedAt, updated_at: draft.changedAt,
      message_count: 0, turn_count: 0, active_tokens: 0, threshold_tokens: 0, compaction_count: 0,
    });
  }
  return rows;
}
