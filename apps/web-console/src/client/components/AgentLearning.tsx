import { HISTORY_SOURCES, PROMPT_HOOKS, isPromptHook, type PromptHook } from "@savalet/contracts/agent-clients";
import { hookConfigLocation, hookSnippet, type LocalLaunch } from "../lib/prompt-hooks.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { agentLearningApi, type AgentLearningStatus, type LearningAction } from "../lib/api.ts";
import "./agent-learning.css";

const names = { ...HISTORY_SOURCES, ...PROMPT_HOOKS };
type Source = AgentLearningStatus["clients"][number];

function ReadStatus({ item, en }: { item: Source; en: boolean }) {
  const tr = (zh: string, english: string) => en ? english : zh;
  const { checked, stats, candidates, last_added } = item;
  if (item.error) return <small className="agent-learning-alert">{item.error === "missing"
    ? tr("未找到本机记录", "No local records found")
    : tr("无法读取或解析记录，将自动重试", "Could not read or parse records. Will retry.")}</small>;
  if (!checked || !stats) return <small>{tr("等待首次整理", "Waiting for first check")}</small>;
  const count = (n: number, noun: string) => n + " " + noun + (n === 1 ? "" : "s");
  const summary = !stats.messages ? stats.deferred ? tr("尚未读完", "Check incomplete") : tr("授权期内没有可用的发言", "No usable messages in the allowed period")
    : tr(`已读 ${stats.sessions} 段对话 · ${stats.messages} 条发言`, count(stats.sessions, "chat") + " · " + count(stats.messages, "user message"));
  const result = item.created ? tr(`新增 ${item.created} 条待审建议`, count(item.created, "new suggestion") + " to review")
    : !candidates ? tr("未发现明确偏好", "No clear preference found")
    : item.unchanged ? tr("没有新发言", "No new messages")
    : tr(`${candidates} 条候选，无新增建议`, count(candidates ?? 0, "candidate") + ", no new suggestions");
  return <>
    <small>{summary}{stats.limited && tr("（部分记录）", " (partial)")}</small>
    {stats.distinct_messages !== undefined && <small>{tr("去重后 " + stats.distinct_messages + " 条发言", count(stats.distinct_messages, "distinct message"))}</small>}
    {!!stats.deferred && <small>{tr('有 ' + stats.deferred + ' 个日志超出本次读取上限，未参与归纳。可检查长对话。',
      count(stats.deferred, "log") + " exceeded the read limit. Try checking longer conversations.")}</small>}
    {stats.invalid && <small className="agent-learning-alert">{tr("部分记录格式无法解析，已跳过", "Skipped records with unreadable content")}</small>}
    <small>{new Date(checked).toLocaleTimeString()} · {stats.messages ? result
      : stats.limited ? tr("部分记录被跳过", "Some records were skipped") : tr("已检查", "Checked")}</small>
    {!item.created && last_added && <small>{tr("上次新增", "Last added")} {last_added.count} · {new Date(last_added.at).toLocaleString()}</small>}
  </>;
}

export function AgentLearning({ en, launch, onReviewSuggestions }: {
  en: boolean; launch?: LocalLaunch; onReviewSuggestions?: (() => void) | undefined;
}) {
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
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [confirmClient, setConfirmClient] = useState<Source["client"]>();
  const [saveResult, setSaveResult] = useState<"saved" | "failed">();
  const savingDefault = operation?.action === "set_recent_default";
  const includeRecent = savingDefault ? operation.recent : status?.recent_default === true;
  const count = status?.clients.filter(item => item.enabled).length ?? 0;
  const sources = status?.clients.filter(item => isPromptHook(item.client) === hooks) ?? [];
  const historyEnabled = status?.clients.some(item => !isPromptHook(item.client) && item.enabled);
  useEffect(() => {
    if (pending) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      let running = false;
      try {
        const value = await agentLearningApi();
        if (!live) return;
        setStatus(value);
        setLoadFailed(false);
        running = value.running;
      } catch {
        if (live) setLoadFailed(true);
      }
      if (live && open && !hooks && historyEnabled) timer = setTimeout(refresh, running ? 800 : 3000);
    }
    void refresh();
    return () => { live = false; clearTimeout(timer); };
  }, [pending, open, hooks, historyEnabled, retry]);
  async function apply(action: LearningAction) {
    setOperation(action);
    setConfirmClient(undefined);
    setFailed(false);
    try {
      const next = await agentLearningApi(action);
      setStatus(next);
      setLoadFailed(false);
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
  return <details className="agent-learning" onToggle={e => {
    setOpen(e.currentTarget.open);
    if (!e.currentTarget.open) setConfirmClient(undefined);
  }}>
    <summary>
      {en ? "Learn from local conversations" : "从本机 Agent 对话学习偏好"}
      <span>{count ? (en ? count + " enabled" : "已开启 " + count + " 个") : (en ? "Optional" : "可选")}</span>
    </summary>
    <div className="agent-learning-modes" role="group" aria-label={en ? "Learning source" : "学习来源"}>
      {[false, true].map(isHook => <button type="button" key={String(isHook)} aria-pressed={isHook === hooks}
        onClick={() => { showHooks(isHook); select(undefined); setConfirmClient(undefined); setCopied(false); }}>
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
          {!item.enabled ? <small>{en ? "Off" : "未开启"}</small>
            : hooks ? <small>{en ? "Permission granted" : "已授权，需配置客户端"}</small>
            : <ReadStatus item={item} en={en} />}
          {item.enabled && item.client === "codex" && item.stats?.limited && status?.available && <details className="agent-history-deep">
            <summary>{en ? "Check longer conversations" : "检查长对话"}</summary>
            <small>{en ? "Reads up to 2 GiB of local Codex logs once, within the authorized period. You can stop it by turning off Codex."
              : "仅这一次多读一些已授权的 Codex 记录，最多读取 2 GiB。关闭 Codex 开关可中止。"}</small>
            <button type="button" className="agent-history-extend" disabled={pending || status.running}
              onClick={() => void apply({ action: "deep_read_codex" })}>{en ? "Start local check" : "开始本机检查"}</button>
          </details>}
          {item.enabled && item.can_backfill && !hooks && status?.available && (confirmClient === item.client
            ? <div className="agent-history-confirm">
              <small>{en ? `Read the last 7 days of ${names[item.client]} chats on this device?` : `允许在本机补读 ${names[item.client]} 近 7 天的对话？`}</small>
              <button type="button" disabled={pending} onClick={() => setConfirmClient(undefined)}>{en ? "Cancel" : "取消"}</button>
              <button type="button" disabled={pending} onClick={() => void apply({ action: "backfill", client: item.client })}>{en ? "Allow and read" : "允许并整理"}</button>
            </div>
            : <button type="button" className="agent-history-extend" disabled={pending}
              aria-label={(en ? "Read the last 7 days · " : "补读近 7 天 · ") + names[item.client]}
              onClick={() => setConfirmClient(item.client)}>{en ? "Read the last 7 days" : "补读近 7 天"}</button>)}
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
            setCopied(false);
            void Promise.resolve().then(() => navigator.clipboard.writeText(snippet))
              .then(() => { setCopied(true); setFailed(false); }, () => setFailed(true));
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
      <span role="status">{failed || loadFailed ? (en ? "Could not update. Try again." : "操作失败，请重试。") :
        hooks ? (en ? "A grant alone does not confirm installation." : "授权状态不代表客户端已经安装。") :
          (en ? "Only enabled sources are checked." : "只整理已授权的本机记录。")}</span>
      {onReviewSuggestions && count > 0 && <button type="button" className="v2-btn-pill" disabled={pending}
        onClick={onReviewSuggestions}>{en ? "Review suggestions" : "查看待审建议"}</button>}
      {loadFailed ? <button type="button" className="v2-btn-pill" disabled={pending}
        onClick={() => setRetry(n => n + 1)}>
        {en ? "Retry" : "重新加载"}</button>
        : !hooks && <button type="button" className="v2-btn-pill" disabled={!status?.available || !historyEnabled || pending || status.running}
          onClick={() => void apply({ action: "scan" })}>{status?.running ? (en ? "Checking…" : "整理中…") : (en ? "Check now" : "立即整理")}</button>}
    </div>
  </details>;
}
