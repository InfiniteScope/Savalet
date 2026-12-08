import { useEffect, useState } from "react";
import { deleteChatFeedback, fetchChatFeedback } from "../lib/api.ts";
import type { ChatFeedbackItem } from "../lib/types.ts";

export function RecallMissNotebook({ onUseQuery }: { onUseQuery: (query: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  const [items, setItems] = useState<ChatFeedbackItem[] | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!expanded) return;
    let active = true;
    setError("");
    void fetchChatFeedback("missed_retrieval").then(
      (result) => { if (active) setItems(result.items); },
      () => { if (active) setError("召回错题本加载失败"); },
    );
    return () => { active = false; };
  }, [expanded]);

  async function remove(id: string) {
    setRemoving(id);
    setError("");
    try {
      await deleteChatFeedback(id);
      setItems((current) => current?.filter((item) => item.feedback_id !== id) ?? null);
    } catch {
      setError("移除失败，请重试");
    } finally {
      setRemoving(null);
    }
  }

  return (
    <details className="v2-fb-notebook" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>召回错题本 {items?.length ? <span className="v2-cal-pill">{items.length}</span> : null}</summary>
      {expanded ? (
        <div className="v2-fb-notebook-body">
          {error ? <p className="v2-fb-error" role="alert">{error}</p> : null}
          {!error && !items ? <p role="status">加载中…</p> : null}
          {items?.length === 0 ? <p>暂无召回错题</p> : null}
          {items?.length ? (
            <ul className="v2-fb-notebook-list">
              {items.map((item) => (
                <li key={item.feedback_id}>
                  <div className="v2-fb-notebook-copy">
                    <strong>{item.query}</strong>
                    <span>{item.note}</span>
                  </div>
                  <div className="v2-fb-actions">
                    <button className="v2-fb-quiet" type="button" onClick={() => onUseQuery(item.query)}>
                      填入召回测试
                    </button>
                    <button
                      className="v2-fb-quiet"
                      type="button"
                      disabled={removing !== null}
                      onClick={() => void remove(item.feedback_id)}
                    >
                      {removing === item.feedback_id ? "移除中…" : "移除"}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </details>
  );
}
