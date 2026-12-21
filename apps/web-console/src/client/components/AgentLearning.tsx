import { HISTORY_SOURCES, PROMPT_HOOKS, isPromptHook, type PromptHook } from "@savalet/contracts/agent-clients";
import { hookConfigLocation, hookSnippet, type LocalLaunch } from "../lib/prompt-hooks.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { agentLearningApi, type AgentLearningStatus, type LearningAction } from "../lib/api.ts";
import "./agent-learning.css";

const names = { ...HISTORY_SOURCES, ...PROMPT_HOOKS };

export function AgentLearning({ en, launch }: { en: boolean; launch?: LocalLaunch }) {
  const [hooks, showHooks] = useState(false);
  const [selected, select] = useState<PromptHook>();
  const preview = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  function focusPreview() {
    const card = preview.current;
    if (!card) return;
    (card.querySelector("button") ?? card).focus({ preventScroll: true });
    card.scrollIntoView({ block: "nearest" });
  }
  useLayoutEffect(() => { if (selected) focusPreview(); }, [selected]);
  function reveal(id: PromptHook) {
    if (selected === id) focusPreview();
    select(id);
    setCopied(false);
  }
  const snippet = selected && hookSnippet(selected, launch);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<AgentLearningStatus>();
  const [operation, setOperation] = useState<LearningAction>();
  const pending = !!operation;
  const [failed, setFailed] = useState(false);
  const [saveResult, setSaveResult] = useState<"saved" | "failed">();
  const savingDefault = operation?.action === "set_recent_default";
  const includeRecent = savingDefault ? operation.recent : status?.recent_default === true;
  const count = status?.clients.filter(item => item.enabled).length ?? 0;
  const sources = status?.clients.filter(item => isPromptHook(item.client) === hooks) ?? [];
  const historyEnabled = status?.clients.some(item => !isPromptHook(item.client) && item.enabled);
  useEffect(() => {
    if (pending) return;
    let live = true;
    const refresh = () => void agentLearningApi().then(value => {
      if (live) { setStatus(value); setFailed(false); }
    }, () => { if (live) setFailed(true); });
    refresh();
    const timer = open && !hooks && historyEnabled ? setInterval(refresh, status?.running ? 800 : 3000) : undefined;
    return () => { live = false; clearInterval(timer); };
  }, [pending, open, hooks, historyEnabled, status?.running]);
  async function apply(action: LearningAction) {
    setOperation(action);
    setFailed(false);
    try {
      const next = await agentLearningApi(action);
      setStatus(next);
      if (action.action === "set_recent_default") {
        setSaveResult(next.recent_default === action.recent ? "saved" : "failed");
      }
      if (action.action === "configure" && isPromptHook(action.client)) {
        if (action.enabled) reveal(action.client);
        else select(undefined);
      }
    } catch {
      if (action.action === "set_recent_default") setSaveResult("failed");
      else setFailed(true);
    } finally { setOperation(undefined); }
  }
  return <details className="agent-learning" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>
      {en ? "Learn from local conversations" : "从本机 Agent 对话学习偏好"}
      <span>{count ? (en ? count + " enabled" : "已开启 " + count + " 个") : (en ? "Optional" : "可选")}</span>
    </summary>
    <div className="agent-learning-modes" role="group" aria-label={en ? "Learning source" : "学习来源"}>
      {[false, true].map(isHook => <button type="button" key={String(isHook)} aria-pressed={isHook === hooks}
        onClick={() => { showHooks(isHook); select(undefined); setCopied(false); }}>
        {isHook ? (en ? "New prompts" : "新消息事件") : (en ? "Local history" : "本机记录")}
        <span>{status?.clients.filter(item => isPromptHook(item.client) === isHook && item.enabled).length ?? 0}</span>
      </button>)}
    </div>
    <p>{hooks ? (en ? "Enable a source, then add its snippet to the client's hooks. Only new prompts are processed. Turn it off here and remove the hook to stop launching it."
      : "先开启来源，再把配置片段合并到客户端的 Hooks 设置。只分析新提交的发言。关闭开关即可停止学习，移除配置可避免客户端继续启动程序。")
      : (en ? "Watch selected log folders for changes. Replies help verify choices. Gaps are possible in long or unsupported histories."
      : "授权后关注对话记录的变化，用上一条回复核对你采纳了什么。过长或格式不支持的记录可能跳过。")}</p>
    <p>{en ? "Local analysis without model calls. Review drafts under Profile before they take effect."
      : "在本机分析，不调用模型。建议在「用户画像 → 待审建议」中确认后生效。"}</p>
    {status && !status.available && <p className="agent-learning-alert">{en ? "Enable automatic profile suggestions under Security first." : "请先在「安全与权限」中开启「自动归纳用户画像建议」。"}</p>}
    {!hooks && status?.available && <div className="agent-learning-history">
      <label>
        <input type="checkbox" checked={includeRecent} disabled={pending} aria-describedby="history-default-help"
          onChange={e => void apply({ action: "set_recent_default", recent: e.currentTarget.checked })} />
        {en ? "Include the last 7 days of history when I enable a client" : "开启客户端时，也整理它近 7 天的对话"}
      </label>
      <span role="status" className={!savingDefault && saveResult === "failed" ? "agent-learning-alert" : undefined}>
        {savingDefault ? (en ? "Saving…" : "保存中…")
          : saveResult === "failed" ? (en ? "Couldn’t save. Try again." : "保存失败，请重试")
          : saveResult === "saved" ? (en ? "Saved" : "已保存") : (en ? "Autosaves" : "自动保存")}
      </span>
      <p id="history-default-help">{en
        ? "Applies only to clients you enable from now on. Leave unchecked to start with new messages. Existing permissions stay unchanged."
        : "只对之后手动开启的客户端生效。未勾选时只整理开启后的新消息，已开启的客户端不受影响。"}</p>
    </div>}
    <div className="agent-learning-clients">
      {sources.map(item => <div className="agent-learning-client" key={item.client}>
        <div>{names[item.client]}
          <small>
            {!item.enabled ? (en ? "Off" : "未开启") : hooks ? (en ? "Permission granted" : "已授权，需配置客户端") : item.error === "missing" ? (en ? "No local records found" : "未找到本机记录") :
              item.error ? (en ? "Could not read, will retry" : "读取失败，将重试") :
              item.checked ? new Date(item.checked).toLocaleTimeString() + " · " +
                (item.created ? (en ? item.created + " new" : "新增 " + item.created + " 条") : (en ? "No new suggestions" : "没有新建议"))
                : (en ? "Waiting for first check" : "等待首次整理")}
          </small>
        </div>
        {isPromptHook(item.client) && item.enabled && <button type="button" className="agent-hook-config"
          onClick={() => { if (isPromptHook(item.client)) reveal(item.client); }}>
          {en ? "Setup" : "配置"}</button>}
        <button type="button" className={item.enabled ? "v2-switch on" : "v2-switch"} role="switch"
          aria-label={(en ? "Learn from " : "学习对话偏好 · ") + names[item.client]} aria-checked={item.enabled}
          disabled={pending || (!item.enabled && !status?.available)}
          onClick={() => void apply({ action: "configure", client: item.client, enabled: !item.enabled,
            recent: !isPromptHook(item.client) && !item.enabled && status?.recent_default === true })}>
          <span className="v2-switch-thumb" />
        </button>
      </div>)}
    </div>
    {hooks && selected && sources.some(item => item.client === selected && item.enabled) &&
      <div className="agent-hook-preview" ref={preview} tabIndex={-1}>
        <strong>{names[selected]}</strong>
        {snippet ? <>
          <button type="button" className="agent-hook-config" onClick={() => {
            void navigator.clipboard.writeText(snippet).then(() => setCopied(true), () => setFailed(true));
          }}>{copied ? (en ? "Copied" : "已复制") : (en ? "Copy snippet" : "复制片段")}</button>
          <p>{en ? "User configuration" : "用户配置"} <code>{hookConfigLocation[selected]}</code></p>
          {selected === "codebuddy-shared" && <p>{en
            ? "The CLI and IDE share this file. Add the command only once. Both can send events."
            : "命令行和 IDE 共用此文件。只需添加一次，两端都可能发送消息。"}</p>}
          <pre tabIndex={0}>{snippet}</pre>
          <p>{en ? "Keep existing hooks. The snippet contains private local paths." : "保留已有的事件处理程序。片段含本机路径，请勿公开分享。"}</p>
        </> : <p>{en ? "Local launcher unavailable. Check the installation path." : "无法生成本机命令，请检查安装路径。"}</p>}
      </div>}
    <div className="agent-learning-footer">
      <span role="status">{failed ? (en ? "Could not update. Try again." : "操作失败，请重试。") :
        hooks ? (en ? "A grant alone does not confirm installation." : "授权状态不代表客户端已经安装。") :
          (en ? "Only enabled sources are checked." : "只整理已授权的本机记录。")}</span>
      {!hooks && <button type="button" className="v2-btn-pill" disabled={!status?.available || !historyEnabled || pending || status.running}
        onClick={() => void apply({ action: "scan" })}>{status?.running ? (en ? "Checking…" : "整理中…") : (en ? "Check now" : "立即整理")}</button>}
    </div>
  </details>;
}
