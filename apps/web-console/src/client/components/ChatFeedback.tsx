import { useState, type FormEvent } from "react";
import { ApiError, submitChatFeedback } from "../lib/api.ts";
import type { ChatFeedbackItem, ChatFeedbackReason, ChatMessage, EvidenceSummary } from "../lib/types.ts";

const REASONS = [
  ["wrong_understanding", "理解/引用有误", "Misread or miscited"],
  ["outdated_source", "资料已过时", "Outdated source"],
  ["missed_retrieval", "没搜到对的文档", "Missed document"],
  ["style_or_term", "风格/术语不对", "Style or terminology"],
] as const;

export function ChatFeedback({
  en, sessionId, query, message, onSaved,
}: {
  en: boolean;
  sessionId: string;
  query: string;
  message: ChatMessage;
  onSaved: (item: ChatFeedbackItem) => void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<ChatFeedbackReason | null>(null);
  const [docId, setDocId] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const docs = new Map<string, EvidenceSummary>();
  for (const evidence of message.evidences) {
    if (evidence.source_type !== "web" && evidence.doc_id && !docs.has(evidence.doc_id)) {
      docs.set(evidence.doc_id, evidence);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!reason || !note.trim() || saving) return;
    setSaving(true);
    setError("");
    const target = docs.get(docId);
    const start = target?.locator?.start_line;
    const end = target?.locator?.end_line;
    try {
      const result = await submitChatFeedback({
        session_id: sessionId,
        message_id: message.id,
        query,
        reason,
        note: note.trim(),
        evidence_ids: message.evidenceIds,
        ...(target ? { doc_id: target.doc_id } : {}),
        ...(typeof start === "number" && start >= 1 ? {
          anchor_start_line: start,
          ...(typeof end === "number" && end >= start ? { anchor_end_line: end } : {}),
        } : {}),
      });
      setOpen(false);
      setConfirmation(result.message);
      onSaved(result.item);
    } catch (error) {
      setError(error instanceof ApiError && error.code === "DOCUMENT_NOT_FOUND"
        ? (en ? "Document unavailable. Change or clear the selection." : "目标文档已不可用，请重新选择或清除目标。")
        : (en ? "Could not save feedback. Try again." : "指正提交失败，请重试。"));
    } finally {
      setSaving(false);
    }
  }

  if (confirmation) return <span className="v2-fb-confirmation" role="status">{confirmation}</span>;

  return (
    <>
      <button
        className="v2-fb-quiet"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        disabled={saving}
      >
        {en ? "Feedback" : "指正"}
      </button>
      {open ? (
        <form className="v2-fb-card" onSubmit={(event) => void submit(event)}
          onKeyDown={event => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229 || saving) return;
            event.preventDefault();
            (event.currentTarget.previousElementSibling as HTMLButtonElement)?.focus();
            setOpen(false);
          }}>
          <div className="v2-fb-reasons" role="group" aria-label={en ? "Feedback reason" : "指正原因"}>
            {REASONS.map(([value, label, english]) => (
              <button
                key={value}
                className="v2-fb-reason"
                type="button"
                aria-pressed={reason === value}
                disabled={saving}
                onClick={() => setReason(value)}
              >
                {en ? english : label}
              </button>
            ))}
          </div>
          {docs.size > 0 ? (
            <select
              className="v2-fb-field"
              aria-label={en ? "Document (optional)" : "目标文档（可选）"}
              value={docId}
              disabled={saving}
              onChange={(event) => setDocId(event.target.value)}
            >
              <option value="">{en ? "Document (optional)" : "目标文档（可选）"}</option>
              {[...docs.values()].map((doc) => (
                <option value={doc.doc_id} key={doc.doc_id}>{doc.title || doc.locator?.path || doc.doc_id}</option>
              ))}
            </select>
          ) : null}
          <div className="v2-fb-actions">
            <input
              className="v2-fb-field"
              aria-label={en ? "Correction" : "指正内容"}
              placeholder={en ? "What should change?" : "写一句具体的指正"}
              value={note}
              maxLength={1000}
              required
              disabled={saving}
              onChange={(event) => setNote(event.target.value)}
            />
            <button className="v2-fb-submit" type="submit" disabled={saving || !reason || !note.trim()}>
              {saving ? (en ? "Sending…" : "提交中…") : (en ? "Send" : "提交指正")}
            </button>
            <button
              className="v2-fb-quiet"
              type="button"
              disabled={saving}
              onClick={() => { setOpen(false); setError(""); }}
            >
              {en ? "Cancel" : "取消"}
            </button>
          </div>
          {error ? <p className="v2-fb-error" role="alert">{error}</p> : null}
        </form>
      ) : null}
    </>
  );
}
