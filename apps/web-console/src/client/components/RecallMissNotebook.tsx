import { useEffect, useState } from "react";
import { deleteChatFeedback, fetchChatFeedback } from "../lib/api.ts";
import type { ChatFeedbackItem } from "../lib/types.ts";

export function RecallMissNotebook({ en, onUseQuery }: { en: boolean; onUseQuery: (query: string) => void }) {
  const tr = (zh: string, english: string) => en ? english : zh;
  const [expanded, setExpanded] = useState(false);
  const [items, setItems] = useState<ChatFeedbackItem[] | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState<"load" | "remove" | null>(null);

  useEffect(() => {
    if (!expanded) return;
    let active = true;
    setError(null);
    void fetchChatFeedback("missed_retrieval").then(
      (result) => { if (active) setItems(result.items); },
      () => { if (active) setError("load"); },
    );
    return () => { active = false; };
  }, [expanded]);

  async function remove(id: string) {
    setRemoving(id);
    setError(null);
    try {
      await deleteChatFeedback(id);
      setItems((current) => current?.filter((item) => item.feedback_id !== id) ?? null);
    } catch {
      setError("remove");
    } finally {
      setRemoving(null);
    }
  }

  return (
    <details className="v2-fb-notebook" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>{tr("召回错题本", "Missed queries")} {items?.length ? <span className="v2-cal-pill">{items.length}</span> : null}</summary>
      {expanded ? (
        <div className="v2-fb-notebook-body">
          {error ? <p className="v2-fb-error" role="alert">{error === "load"
            ? tr("召回错题本加载失败", "Could not load missed queries. Close and reopen this section to retry.")
            : tr("移除失败，请重试", "Could not remove this query. Try again.")}</p> : null}
          {!error && !items ? <p role="status">{tr("加载中…", "Loading…")}</p> : null}
          {items?.length === 0 ? <p>{tr("暂无召回错题", "No missed queries yet")}</p> : null}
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
                      {tr("填入召回测试", "Use in recall test")}
                    </button>
                    <button
                      className="v2-fb-quiet"
                      type="button"
                      disabled={removing !== null}
                      onClick={() => void remove(item.feedback_id)}
                    >
                      {removing === item.feedback_id ? tr("移除中…", "Removing…") : tr("移除", "Remove")}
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
