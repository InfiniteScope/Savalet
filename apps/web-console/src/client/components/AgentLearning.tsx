import { useEffect, useState } from "react";
import { agentLearningApi, type AgentLearningStatus, type LearningAction } from "../lib/api.ts";
import "./agent-learning.css";

const names = { dsh: "DSH", opencode: "OpenCode", codex: "Codex", claude: "Claude Code" };

export function AgentLearning({ en }: { en: boolean }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<AgentLearningStatus>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [recent, setRecent] = useState(false);
  const count = status?.clients.filter(item => item.enabled).length ?? 0;
  useEffect(() => {
    if (pending) return;
    let live = true;
    const refresh = () => void agentLearningApi().then(value => {
      if (live) setStatus(value);
    }, () => { if (live) setFailed(true); });
    refresh();
    const timer = open && count ? setInterval(refresh, status?.running ? 800 : 3000) : undefined;
    return () => { live = false; clearInterval(timer); };
  }, [pending, open, count, status?.running]);
  async function apply(action: LearningAction) {
    setPending(true);
    setFailed(false);
    try {
      setStatus(await agentLearningApi(action));
      setRecent(false);
    } catch { setFailed(true); }
    finally { setPending(false); }
  }
  return <details className="agent-learning" onToggle={e => {
    setOpen(e.currentTarget.open);
    if (!e.currentTarget.open) setRecent(false);
  }}>
    <summary>
      {en ? "Learn from local conversations" : "从本机 Agent 对话学习偏好"}
      <span>{count ? (en ? count + " enabled" : "已开启 " + count + " 个") : (en ? "Optional" : "可选")}</span>
    </summary>
    <p>{en ? "Choose which local histories Savalet can read. It checks recent messages every few seconds while active, less often when idle. Replies only help verify what you adopted. Analysis stays on this device. Review suggestions under Profile before they take effect."
      : "只读取你开启的客户端。对话活跃时每隔几秒在本机整理近期发言，空闲时降低频率。上一条回复只用来核对你采纳了什么。建议存入「用户画像 → 待审建议」，确认后生效。"}</p>
    <p>{en ? "Looks for clear preferences and repeated corrections in the default log folders. No model calls. Turning a source off stops reading it and keeps existing suggestions."
      : "从默认记录目录提取明确偏好和反复纠正，不调用模型。关闭后停止读取，已有建议会保留。"}</p>
    {status && !status.available && <p className="agent-learning-alert">{en ? "Enable automatic profile suggestions under Security first." : "请先在「安全与权限」中开启「自动归纳用户画像建议」。"}</p>}
    {status?.available && count < status.clients.length && <label className="agent-learning-history">
      <input type="checkbox" checked={recent} disabled={pending} onChange={e => setRecent(e.target.checked)} />
      {en ? "Include up to 7 days of recent history for the next source I enable" : "下次开启一个客户端时，也整理它近 7 天的对话（默认只看开启后）"}
    </label>}
    <div className="agent-learning-clients">
      {status?.clients.map(item => <div className="agent-learning-client" key={item.client}>
        <div>{names[item.client]}
          <small>
            {!item.enabled ? (en ? "Off" : "未开启") : item.error === "missing" ? (en ? "No local records found" : "未找到本机记录") :
              item.error ? (en ? "Could not read, will retry" : "读取失败，将重试") :
              item.checked ? new Date(item.checked).toLocaleTimeString() + " · " +
                (item.created ? (en ? item.created + " new" : "新增 " + item.created + " 条") : (en ? "No new suggestions" : "没有新建议"))
                : (en ? "Waiting for first check" : "等待首次整理")}
          </small>
        </div>
        <button type="button" className={item.enabled ? "v2-switch on" : "v2-switch"} role="switch"
          aria-label={(en ? "Learn from " : "学习对话偏好 · ") + names[item.client]} aria-checked={item.enabled}
          disabled={pending || (!item.enabled && !status.available)}
          onClick={() => void apply({ action: "configure", client: item.client, enabled: !item.enabled, recent: !item.enabled && recent })}>
          <span className="v2-switch-thumb" />
        </button>
      </div>)}
    </div>
    <div className="agent-learning-footer">
      <span role="status">{failed ? (en ? "Could not update. Try again." : "操作失败，请重试。") :
        (en ? "Reads a limited recent window. Older or unsupported logs may be skipped." : "只整理近期有限的记录，过长或格式不支持的对话可能跳过。")}</span>
      <button type="button" className="v2-btn-pill" disabled={!status?.available || !count || pending || status.running}
        onClick={() => void apply({ action: "scan" })}>{status?.running ? (en ? "Checking…" : "整理中…") : (en ? "Check now" : "立即整理")}</button>
    </div>
  </details>;
}
