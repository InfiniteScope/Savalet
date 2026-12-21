import { useEffect, useRef, useState } from "react";
import { fetchMissionControl } from "../lib/api.ts";
import { buildAgentStarter, STARTER_AGENTS } from "../lib/mission-control.ts";
import type { MissionControlPayload } from "../lib/types.ts";
import { CopyIcon, RefreshIcon } from "./icons.tsx";

export type MissionReviewTarget = "annotations" | "profile" | "recall";

export function MissionControlPanel({
  onReview,
  en,
}: {
  en: boolean;
  onReview: (target: MissionReviewTarget) => void;
}) {
  const [data, setData] = useState<MissionControlPayload | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [agent, setAgent] = useState<(typeof STARTER_AGENTS)[number] | "">("");
  const [partitionId, setPartitionId] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const previewRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchMissionControl(controller.signal)
      .then(setData)
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [attempt]);

  function refresh() {
    setLoading(true);
    setError(false);
    setAttempt((current) => current + 1);
  }

  const partition = data?.partitions.find((item) => item.id === partitionId);
  const prompt = data ? buildAgentStarter(agent, partition, data.cli_hint, en) : "";

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopyStatus(en ? "Copied" : "已复制");
    } catch {
      previewRef.current?.focus();
      previewRef.current?.select();
      setCopyStatus(document.execCommand("copy") ? (en ? "Copied" : "已复制") : (en ? "Selected. Copy the text manually." : "已选中，请手动复制"));
    }
  }

  const reviewItems = data ? [
    { id: "annotations", label: en ? "Annotations" : "知识批注", count: data.inflow.pending_annotations, action: en ? "View annotations" : "查看知识批注" },
    { id: "profile", label: en ? "Profile drafts" : "画像草稿", count: data.inflow.pending_profile_drafts, action: en ? "View profile" : "查看用户画像" },
    { id: "recall", label: en ? "Missed results" : "漏检记录", count: data.inflow.missed_retrievals, action: en ? "Test retrieval" : "打开召回测试" },
  ] as const : [];

  return (
    <div className="v2-mc-hub-scroll" aria-busy={loading}>
      <section className="v2-mc-hub-section">
        <header className="v2-mc-hub-head">
          <h2>{en ? "Recent agents" : "近期 Agent"}</h2>
          <button type="button" className="v2-ghost-pill" onClick={refresh} disabled={loading}>
            <RefreshIcon width={14} height={14} /> {en ? "Refresh" : "刷新"}
          </button>
        </header>
        {error && <p className="v2-mc-hub-error" role="alert">{en ? "Could not load the overview. Refresh to try again." : "无法读取协作概览，请刷新重试。"}</p>}
        {!data && loading && <p className="v2-empty-hint" role="status">{en ? "Loading activity…" : "正在读取协作活动…"}</p>}
        {data && (data.agents.length ? (
          <div className="v2-mc-hub-agent-grid">
            {data.agents.map((item) => (
              <article className="v2-mc-hub-card" key={item.client}>
                <div className="v2-mc-hub-agent-head">
                  <h3>{item.client}</h3>
                  <time dateTime={item.last_seen_at} title={en ? "Last active" : "最近活跃"}>
                    {new Date(item.last_seen_at).toLocaleString(en ? "en-US" : "zh-CN", {
                      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
                    })}
                  </time>
                </div>
                <dl className="v2-mc-hub-agent-stats">
                  <div><dt>{en ? "Calls · 24h" : "24h 调用"}</dt><dd>{item.calls_24h.toLocaleString()}</dd></div>
                  <div><dt>{en ? "Calls · 7d" : "7d 调用"}</dt><dd>{item.calls_7d.toLocaleString()}</dd></div>
                  <div><dt>{en ? "Est. tokens saved · 7d" : "7d 预计省 Token"}</dt><dd>{item.saved_tokens_7d.toLocaleString()}</dd></div>
                </dl>
                {item.recent_queries.length > 0 && (
                  <ul className="v2-mc-hub-pills" aria-label={en ? "Recent topics" : "最近主题"}>
                    {item.recent_queries.map((query) => <li className="v2-mc-hub-pill" key={query}>{query}</li>)}
                  </ul>
                )}
                {item.recent_tools.length > 0 && (
                  <p className="v2-mc-hub-tools">{en ? "Recent tools" : "最近工具"} · {item.recent_tools.join(" · ")}</p>
                )}
              </article>
            ))}
          </div>
        ) : <p className="v2-empty-hint">{en ? "No external agent calls in the last 7 days." : "近 7 天暂无外部 Agent 调用。"}</p>)}
      </section>
      {data && (
        <>
          <section className="v2-mc-hub-section">
            <header className="v2-mc-hub-head"><h2>{en ? "Needs review" : "待处理"}</h2></header>
            <div className="v2-mc-hub-metrics">
              {reviewItems.map(({ id, label, count, action }) => (
                <div className="v2-mc-hub-metric" key={id}>
                  <span>{label}</span>
                  <strong>{count.toLocaleString()}</strong>
                  {id === "annotations" && data.inflow.stale_annotations > 0 && (
                    <span className="v2-mc-hub-stale">{en ? `To review · ${data.inflow.stale_annotations}` : `${data.inflow.stale_annotations} 条批注需复核`}</span>
                  )}
                  <button type="button" className="v2-ghost-pill" onClick={() => onReview(id)}>{action}</button>
                </div>
              ))}
            </div>
          </section>

          <section className="v2-mc-hub-section">
            <header className="v2-mc-hub-head"><h2>{en ? "CLI starter prompt" : "CLI 启动提示"}</h2></header>
            <div className="v2-mc-hub-starter">
              <div className="v2-mc-hub-fields">
                <label>
                  {en ? "Agent" : "目标 Agent"}
                  <select value={agent} onChange={(event) => {
                    const chosen = STARTER_AGENTS.find((item) => item === event.target.value);
                    setAgent(chosen ?? "");
                    setCopyStatus("");
                  }}>
                    <option value="">{en ? "Any agent" : "通用"}</option>
                    {STARTER_AGENTS.map((target) => <option key={target}>{target}</option>)}
                  </select>
                </label>
                <label>
                  {en ? "Partition" : "知识库分区"}
                  <select value={partition?.id ?? ""} onChange={(event) => {
                    setPartitionId(event.target.value);
                    setCopyStatus("");
                  }}>
                    <option value="">{en ? "All visible partitions" : "全部可见分区"}</option>
                    {data.partitions.map((item) => (
                      <option key={item.id} value={item.id}>{item.name} · {item.doc_count}{en ? (item.doc_count === 1 ? " doc" : " docs") : " 篇"}</option>
                    ))}
                  </select>
                </label>
              </div>
              <textarea ref={previewRef} aria-label={en ? "CLI starter prompt preview" : "CLI 启动上下文预览"} value={prompt} readOnly rows={7} />
              <div className="v2-mc-hub-copy">
                <button type="button" className="v2-ghost-pill" onClick={() => void copyPrompt()}>
                  <CopyIcon width={14} height={14} /> {en ? "Copy prompt" : "复制启动上下文"}
                </button>
                <span role="status">{copyStatus}</span>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
