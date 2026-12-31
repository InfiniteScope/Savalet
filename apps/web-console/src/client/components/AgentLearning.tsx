import { HISTORY_SOURCES, PROMPT_HOOKS, isHistorySource, isPromptHook, type HistorySource, type PromptHook } from "@savalet/contracts/agent-clients";
import { hookConfigLocation, hookSnippet, type LocalLaunch } from "../lib/prompt-hooks.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { agentLearningApi, ApiError, type AgentLearningStatus, type LearningAction, type LearningMode } from "../lib/api.ts";
import { SettingHelp } from "./SettingHelp.tsx";
import { ConfirmAction } from "./ActionMenu.tsx";
import "./agent-learning.css";

const names = { ...HISTORY_SOURCES, ...PROMPT_HOOKS };
type Source = AgentLearningStatus["clients"][number];
type SetMode = Extract<LearningAction, { action: "set_mode" }>;

function backfillKey(item: Source, status?: AgentLearningStatus) {
  const review = item.mode && item.mode !== "local" ? item.mode : undefined;
  const model = review && !item.model_changed && status?.model;
  return JSON.stringify([item.client, item.since, review, item.legacy_mode, model && model.id]);
}

function retentionNotice(en: boolean) {
  return en
    ? "With local embeddings, legacy modes keep up to 128 behavior summaries per client on this device for up to 30 days. They exclude original messages. Disabling the source clears them."
    : "旧模式启用本机向量匹配时，每个客户端在本机最多保留 128 条行为摘要，最长 30 天。摘要不含对话原文，关闭该来源即清除。";
}

function ModePicker({ client, item, en, status, operation, apply, onConfirmChange }: {
  client: HistorySource; item: Source; en: boolean; status: AgentLearningStatus;
  operation?: LearningAction; apply: (action: SetMode) => Promise<AgentLearningStatus | undefined>;
  onConfirmChange: (open: boolean) => void;
}) {
  const tr = (zh: string, english: string) => en ? english : zh;
  const { model, available } = status;
  const [grant, setGrant] = useState<Extract<SetMode, { model_id: string }>>();
  const [result, setResult] = useState<{ mode: LearningMode; state: "saved" | "failed" | "changed" }>();
  const confirm = grant?.mode;
  useEffect(() => {
    if (!grant) return;
    onConfirmChange(true);
    return () => onConfirmChange(false);
  }, [grant, onConfirmChange]);
  // Bind the prompt to the destination the user saw, even across status polls.
  useEffect(() => {
    if (grant && (!available || grant.model_id !== model?.id || grant.since !== item.since)) {
      setGrant(undefined);
      setResult({ mode: grant.mode, state: "changed" });
    }
  }, [grant, available, model?.id, item.since]);
  const mode = item.mode ?? "local";
  const saving = operation?.action === "set_mode" && operation.client === client;
  const labels = { local: tr("仅本机", "Local"), light: tr("轻量", "Light"), hybrid: tr("智能", "Smart"), deep: tr("严谨", "Strict") };
  const hints = {
    local: tr("本机提取和匹配，不调用大模型", "Extract and match on device without an LLM"),
    light: tr("模型归纳，本机匹配", "Model extraction, local matching"),
    hybrid: tr("模型归纳，仅在匹配不确定时复核", "Model extraction, review uncertain matches"),
    deep: tr("模型归纳，本机命中后逐次复核", "Model extraction, review every local match"),
  };
  const legacyLabel = mode === "deep" ? tr("深度", "Deep") : labels.hybrid;
  const name = names[client];
  const canReview = available && !!model && !!item.since;
  const since = grant && new Date(grant.since).toLocaleString(en ? "en" : "zh-CN");
  const scope = tr(`${since} 以来的已授权记录和后续新消息`, `authorized chats since ${since} and future messages`);
  const selection = confirm === "light"
    ? tr("只在归纳时调用模型，匹配偏好时不发送当前问题。", "Matching stays local. Current questions are not sent for review.")
    : tr(
      `${confirm === "deep" ? "本机命中时" : "匹配不确定时"}，还会发送你在 Savalet 或连接本服务的客户端提出的当前问题（经筛选），以及来自 ${name} 的至多 3 条已确认偏好，供模型复核。独立 stdio 只在本机匹配。`,
      `${confirm === "deep" ? "For every local match" : "For uncertain matches"}, the model also receives your screened question from Savalet or a connected client and up to 3 approved preferences from ${name} for review. Standalone stdio matches locally.`);
  async function save(action: SetMode) {
    setGrant(undefined);
    setResult(undefined);
    const next = await apply(action);
    const value = next?.clients.find(source => source.client === client);
    const saved = !!value?.enabled && (value.mode ?? "local") === action.mode &&
      (action.mode === "local" || (!value.model_changed && !value.legacy_mode && next?.model?.id === action.model_id));
    setResult({ mode: action.mode, state: saved ? "saved" : "failed" });
  }
  function choose(target: LearningMode) {
    if (target === "local") void save({ action: "set_mode", client, mode: target });
    else if (model && item.since) setGrant({ action: "set_mode", client, mode: target, model_id: model.id, since: item.since, review_version: 2 });
  }
  const error = item.model_error;
  return <div className="agent-learning-policy">
    <div className="agent-learning-picker" role="group" aria-label={tr(`${name} 学习模式`, `${name} learning mode`)}>
      {(["local", "light", "hybrid", "deep"] as const).map(target => <button key={target} type="button"
        title={hints[target]} aria-pressed={!item.legacy_mode && !item.model_changed && mode === target} disabled={!!operation || (target !== "local" && !canReview)}
        onClick={() => { if (target !== mode || item.model_changed || item.legacy_mode) choose(target); }}>{labels[target]}</button>)}
    </div>
    {!item.model_changed && (item.legacy_mode
      ? <small>{tr(`原「${legacyLabel}」仅归纳历史，不复核问题。选择新模式后需确认。`,
        `Legacy ${legacyLabel} only analyzes history. Confirm a new mode to review queries.`)}</small>
      : <small>{hints[mode]}</small>)}
    <div role="status">
      {saving ? tr("保存中…", "Saving…")
        : result?.state === "saved" ? result.mode === mode && !item.model_changed && !item.legacy_mode && tr("已保存", "Saved")
        : result && <span className="agent-learning-alert">
          {result.state === "changed" ? tr("授权范围或模型已变动，确认已取消。", "Scope or model changed. Confirmation canceled. ")
            : tr("模式保存失败。", "Couldn’t save mode. ")}
          <button type="button" className="agent-history-extend"
            disabled={!!operation || (result.mode !== "local" && !canReview)}
            onClick={() => choose(result.mode)}>{tr("重试", "Retry")}</button>
        </span>}
    </div>
    {!item.since && <small className="agent-learning-alert">{tr("无法核对授权起点。请重新打开设置，或关闭后重新开启此来源。",
      "Unable to verify the authorized period. Reopen settings or disable and re-enable this source.")}</small>}
    {item.model_changed && model ? <small className="agent-learning-alert">{tr(
      "归纳模型已更换，发送已暂停。重新选择模式以确认，或切回仅本机。",
      "Review model changed. Sending paused. Select a mode to confirm or switch to Local.")}</small>
      : mode !== "local" && model && <>
        {error === "rejected" && <small>{tr("证据不足的偏好已跳过，未生成相应建议。",
          "Skipped preferences with insufficient evidence. No drafts were created for them.")}</small>}
        {error === "limited" && <small>{tr("本批已达上限，其余发言将分批处理。可点「立即整理」继续。",
          "Batch limit reached. More messages will be processed later. Choose Check now to continue.")}</small>}
        {(error === "invalid" || error === "unavailable") && <small className="agent-learning-alert">
          {error === "invalid" ? tr("无法采用模型回复。", "Invalid model response. ") : tr("模型暂不可用。", "Model unavailable. ")}
          {tr("已改用本机分析，可稍后点「立即整理」重试。", "Used local analysis. Retry later with Check now.")}
        </small>}
        {!!item.pending_messages && <small>{tr(`${item.pending_messages} 条发言等待模型分析`, `Queued for model review · ${item.pending_messages}`)}</small>}
      </>}
    {grant && confirm && model && available && grant.model_id === model.id && grant.since === item.since && <ConfirmAction destructive={false}
      title={tr(`允许 ${name} 使用${labels[confirm]}模式？`, `Enable ${labels[confirm]} for ${name}?`)}
      explanation={tr(
        `${name} 的${scope}中，经筛选的用户发言会自动发送给 ${model.label}（${model.host}）归纳。${selection}本机保留去重标识。内容可能含私人信息，远程服务可能按量计费。切回仅本机或关闭来源可停止后续发送。`,
        `For ${scope} in ${name}, Savalet automatically sends screened user excerpts to ${model.label} at ${model.host} for extraction. ${selection} Deduplication IDs stay local. Content may include private data. A remote provider may charge for usage. Choose Local or disable this source to stop sending.`)}
      cancel={tr("取消", "Cancel")} confirm={tr("允许并开启", "Allow and enable")}
      onCancel={() => setGrant(undefined)} onConfirm={() => void save(grant)} />}
  </div>;
}

function ModelUsage({ usage, en }: { usage: NonNullable<AgentLearningStatus["usage"]>; en: boolean }) {
  const number = (n: number) => n.toLocaleString(en ? "en" : "zh-CN");
  return <details className="agent-learning-usage">
    <summary>{en ? "Model usage this month" : "本月模型用量"}
      <span>{number(usage.input_tokens + usage.output_tokens)} tokens</span>
    </summary>
    <p>{en ? `Requests ${number(usage.requests)} · Input ${number(usage.input_tokens)} · Output ${number(usage.output_tokens)} tokens`
      : `${number(usage.requests)} 次请求 · 输入 ${number(usage.input_tokens)} · 输出 ${number(usage.output_tokens)} tokens`}</p>
    <p>{en ? `Messages analyzed ${number(usage.analyzed)} · Suggestions ${number(usage.suggestions)}`
      : `已分析 ${number(usage.analyzed)} 条发言 · ${number(usage.suggestions)} 条建议`}</p>
    <p>{usage.month} UTC · {en ? "All history sources combined. See your provider for charges." : "汇总所有本机记录来源，实际费用以服务商账单为准。"}</p>
  </details>;
}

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
    : item.pending_messages ? tr("本机筛选已完成", "Local check complete")
    : item.unchanged ? tr("没有新发言", "No new messages")
    : !candidates ? tr("未发现明确偏好", "No clear preference found")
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
  const [confirmRead, setConfirmRead] = useState<string>();
  const [confirmMode, setConfirmMode] = useState(false);
  const confirming = confirmMode || !!confirmRead;
  const [saveResult, setSaveResult] = useState<"saved" | "failed">();
  const savingDefault = operation?.action === "set_recent_default";
  const includeRecent = savingDefault ? operation.recent : status?.recent_default === true;
  const count = status?.clients.filter(item => item.enabled).length ?? 0;
  const sources = status?.clients.filter(item => isPromptHook(item.client) === hooks) ?? [];
  const historyEnabled = status?.clients.some(item => !isPromptHook(item.client) && item.enabled);
  const modelEnabled = sources.some(item => item.enabled && item.mode && item.mode !== "local");
  const reading = useRef<AbortController | null>(null);
  const hasSummary = useRef(false);
  useEffect(() => {
    // Read the collapsed summary once. Derive the polling policy directly
    // from the last response to avoid an extra GET when a source is enabled.
    if (pending || (!open && hasSummary.current)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function stop() {
      clearTimeout(timer);
      reading.current?.abort();
      reading.current = null;
    }
    async function refresh() {
      if (document.hidden || reading.current) return;
      clearTimeout(timer);
      const controller = new AbortController();
      reading.current = controller;
      let delay = 0;
      try {
        const value = await agentLearningApi(undefined, controller.signal);
        if (controller.signal.aborted) return;
        hasSummary.current = true;
        setStatus(value);
        setConfirmRead(key => key && value.available && value.clients.some(item => item.enabled && item.can_backfill &&
          !item.location_changed && backfillKey(item, value) === key) ? key : undefined);
        setLoadFailed(false);
        if (value.available && value.clients.some(item => !isPromptHook(item.client) && item.enabled)) {
          // Re-check a visible consent prompt promptly if its destination changes.
          delay = value.running ? 1500 : confirming ? 3000 : 12_000;
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && [401, 403].includes(error.status)) {
          hasSummary.current = false;
          setStatus(undefined);
          setConfirmRead(undefined);
        } else delay = 12_000;
        setLoadFailed(true);
      } finally {
        if (reading.current === controller) {
          reading.current = null;
          if (open && !hooks && delay && !document.hidden) timer = setTimeout(refresh, delay);
        }
      }
    }
    function visibility() {
      if (document.hidden) stop();
      else if (open || !hasSummary.current) void refresh();
    }
    document.addEventListener("visibilitychange", visibility);
    void refresh();
    return () => {
      stop();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [pending, open, hooks, retry, confirming]);
  async function apply(action: LearningAction) {
    reading.current?.abort();
    setOperation(action);
    setConfirmRead(undefined);
    setFailed(false);
    try {
      const next = await agentLearningApi(action);
      hasSummary.current = true;
      setStatus(next);
      setLoadFailed(false);
      if (action.action === "set_recent_default") {
        setSaveResult(next.recent_default === action.recent ? "saved" : "failed");
      }
      if (action.action === "configure" && isPromptHook(action.client)) {
        if (action.enabled) reveal(action.client);
        else select(undefined);
      }
      return next;
    } catch {
      if (action.action === "set_recent_default") setSaveResult("failed");
      else if (action.action !== "set_mode") setFailed(true);
    } finally { setOperation(undefined); }
  }
  return <details className="agent-learning" onToggle={e => {
    setOpen(e.currentTarget.open);
    if (!e.currentTarget.open) setConfirmRead(undefined);
  }}>
    <summary>
      {en ? "Learn from local conversations" : "从本机 Agent 对话学习偏好"}
      <span>{count ? (en ? count + " enabled" : "已开启 " + count + " 个") : (en ? "Optional" : "可选")}</span>
    </summary>
    <div className="agent-learning-modes" role="group" aria-label={en ? "Learning source" : "学习来源"}>
      {[false, true].map(isHook => <button type="button" key={String(isHook)} aria-pressed={isHook === hooks}
        onClick={() => { showHooks(isHook); select(undefined); setConfirmRead(undefined); setCopied(false); }}>
        {isHook ? (en ? "New prompts" : "新消息事件") : (en ? "Local history" : "本机记录")}
        <span>{status?.clients.filter(item => isPromptHook(item.client) === isHook && item.enabled).length ?? 0}</span>
      </button>)}
    </div>
    <p className="learning-scope">
      {hooks ? (en ? "Add the hook to your client after enabling it. New prompts stay local." : "开启后需在客户端配置 Hook。只在本机处理新消息。")
        : (en ? "Local by default. Approve model use separately for each client."
          : "默认仅本机。使用模型需逐个客户端确认。")}
      <SettingHelp label={en ? "About learning permissions" : "学习权限说明"}>{hooks
        ? (en ? "Turn off learning here and remove the hook in your client to stop the program from launching."
          : "在这里关闭开关可停止学习。移除客户端的 Hook 可避免继续启动程序。")
        : (en ? "Only approved logs are watched. Replies help confirm your choices. Long or unsupported logs may be skipped. Light uses a model to extract preferences. Smart also reviews uncertain matches. Strict reviews each local match. Standalone stdio always matches locally."
          : "只跟踪已授权的记录，用上一条回复核对你的选择。过长或不支持的记录可能跳过。轻量用模型归纳偏好。智能还会复核不确定的匹配，严谨每次在本机命中后都复核。独立 stdio 只在本机匹配。") + " " + retentionNotice(en)}</SettingHelp>
    </p>
    {status && !status.available && <p className="agent-learning-alert">{en ? "Enable automatic profile suggestions under Security first." : "请先在「安全与权限」中开启「自动归纳用户画像建议」。"}</p>}
    {!hooks && status?.available && <div className="agent-learning-history">
      <label>
        <input type="checkbox" checked={includeRecent} disabled={pending} aria-describedby="history-default-help"
          onChange={e => void apply({ action: "set_recent_default", recent: e.currentTarget.checked })} />
        {en ? "Include the past 7 days for newly enabled clients" : "新开启的客户端补读近 7 天"}
      </label>
      <SettingHelp label={en ? "About the 7-day default" : "补读范围说明"}>{en
        ? "Leave unchecked for new messages only. This setting never changes existing permissions."
        : "不勾选时只读开启后的新消息。已开启的客户端不受影响。"}</SettingHelp>
      <span role="status" className={!savingDefault && saveResult === "failed" ? "agent-learning-alert" : undefined}>
        {savingDefault ? (en ? "Saving…" : "保存中…")
          : saveResult === "failed" ? (en ? "Couldn’t save. Try again." : "保存失败，请重试")
          : saveResult === "saved" ? (en ? "Saved" : "已保存") : (en ? "Autosaves" : "自动保存")}
      </span>
      <span className="sr-only" id="history-default-help">{en ? "Existing permissions stay unchanged." : "已开启的客户端不受影响。"}</span>
    </div>}
    {!hooks && <div className="learning-meta">
      {historyEnabled && status?.available && <p className="agent-learning-model">{status.model
        ? <>{en ? "Review model" : "归纳模型"} · <strong>{status.model.label}</strong> · {status.model.host}
          <small>{status.model.route === "simple"
            ? (en ? "Smart routing is on. Uses the model for simple questions." : "智能路由已开启，跟随「简单问答」模型。")
            : status.model.route === "default" ? (en ? "Follows your default chat model." : "跟随对话中的默认模型。")
            : status.model.route === "preference" ? (en ? "Uses the preference model in Models & RAG." : "使用「模型与 RAG」中单独指定的偏好归纳模型。")
            : (en ? "Uses the configured fallback model." : "使用服务配置中的备用模型。")}
            {!modelEnabled && (en ? " All sources are local. No messages are sent." : "当前均为仅本机，未向模型发送消息。")}</small></>
        : (en ? "Local only. Check preference review and chat routing in Models & RAG to enable model modes."
          : "当前仅本机分析。请在「模型与 RAG」中检查偏好归纳和对话模型，再选择使用模型的模式。")}</p>}
      {status?.usage && (!!status.usage.requests || modelEnabled) && <ModelUsage usage={status.usage} en={en} />}
    </div>}
    <div className="agent-learning-clients">
      {sources.map(item => {
        const { client } = item;
        const review = item.mode && item.mode !== "local" ? item.mode : undefined;
        const sends = review && !item.model_changed && status?.model;
        const blocked = !!review && !sends;
        const readScope = sends ? {
          mode: review, model_id: sends.id, ...(!item.legacy_mode && { review_version: 2 as const }),
        } : {};
        const readKey = backfillKey(item, status);
        const extra = sends && <small className="agent-learning-alert">{en
          ? `This mode may send additional screened excerpts to ${sends.label} at ${sends.host}. Charges may apply.`
          : `当前模式可能将新增的筛选片段发送给 ${sends.label}（${sends.host}），可能产生费用。`}</small>;
        return <div className="agent-learning-client" key={client}>
          <div>{names[client]}
            {item.directories?.map(folder => <small className="agent-history-folder" key={folder} dir="auto">{folder}</small>)}
            {item.invalid_location && <small className="agent-learning-alert">{en
              ? "Check the local folder in " + item.invalid_location : "请检查本机目录设置 " + item.invalid_location}</small>}
            {item.location_changed && <small className="agent-learning-alert">{en
              ? "Folder changed. Reading paused. Turn off and enable again to approve the new folder."
              : "记录目录已变更，读取已暂停。请核对后关闭再开启，授权新的目录。"}</small>}
            {!item.enabled ? <small>{en ? "Off" : "未开启"}</small>
              : hooks && <small>{en ? "Permission granted" : "已授权，需配置客户端"}</small>}
          </div>
          {isPromptHook(client) && item.enabled && <button type="button" className="agent-hook-config" onClick={() => reveal(client)}>
            {en ? "Setup" : "配置"}</button>}
          <button type="button" className={item.enabled ? "v2-switch on" : "v2-switch"} role="switch"
            aria-label={(en ? "Learn from " : "学习对话偏好 · ") + names[client]} aria-checked={item.enabled}
            disabled={pending || (!item.enabled && (!status?.available || !!item.invalid_location))}
            onClick={() => void apply({ action: "configure", client, enabled: !item.enabled,
              ...(!item.enabled && item.location_id && { location_id: item.location_id }),
              recent: isHistorySource(client) && !item.enabled && status?.recent_default === true })}>
            <span className="v2-switch-thumb" />
          </button>
          {item.enabled && !item.location_changed && status && isHistorySource(client) && <>
            <ModePicker client={client} item={item} en={en} operation={operation} apply={apply} status={status}
              onConfirmChange={setConfirmMode} />
            <div className="agent-learning-read">
              <ReadStatus item={item} en={en} />
              {blocked && (item.can_backfill || (client === "codex" && item.stats?.limited)) &&
                <small className="agent-learning-alert">{en
                  ? "To read more, switch to Local or confirm the current model first."
                  : "如需补读，请先切回仅本机或重新确认当前模型。"}</small>}
              {client === "codex" && item.stats?.limited && status.available && <details className="agent-history-deep" key={readKey}>
                <summary>{en ? "Check longer conversations" : "检查长对话"}</summary>
                <small>{en ? "Reads up to 2 GiB of local Codex logs once, within the authorized period. You can stop it by turning off Codex."
                  : "仅这一次多读一些已授权的 Codex 记录，最多读取 2 GiB。关闭 Codex 开关可中止。"}</small>
                {extra}
                <button type="button" className="agent-history-extend" disabled={pending || status.running || blocked}
                  onClick={() => void apply({ action: "deep_read_codex", ...readScope })}>{en ? "Check longer logs once" : "单次检查长对话"}</button>
              </details>}
              {item.can_backfill && status.available && (confirmRead === readKey && !blocked
                ? <div className="agent-history-confirm">
                  <small>{en ? `Read the last 7 days of ${names[client]} chats on this device?` : `允许在本机补读 ${names[client]} 近 7 天的对话？`}</small>
                  {extra}
                  <button type="button" disabled={pending} onClick={() => setConfirmRead(undefined)}>{en ? "Cancel" : "取消"}</button>
                  <button type="button" disabled={pending} onClick={() => void apply({ action: "backfill", client, ...readScope })}>{en ? "Allow and read" : "允许并整理"}</button>
                </div>
                : <button type="button" className="agent-history-extend" disabled={pending || blocked}
                  aria-label={(en ? "Read the last 7 days · " : "补读近 7 天 · ") + names[client]}
                  onClick={() => setConfirmRead(readKey)}>{en ? "Read the last 7 days" : "补读近 7 天"}</button>)}
            </div>
          </>}
        </div>;
      })}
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
          (en ? "Review suggestions in Profile → Pending before they take effect." : "在「用户画像 → 待审建议」确认后生效。")}</span>
      {onReviewSuggestions && count > 0 && <button type="button" className="v2-btn-pill" disabled={pending}
        onClick={onReviewSuggestions}>{en ? "Review suggestions" : "查看待审建议"}</button>}
      {loadFailed ? <button type="button" className="v2-btn-pill" disabled={pending}
        onClick={() => setRetry(n => n + 1)}>
        {en ? "Retry" : "重新加载"}</button>
        : !hooks && <button type="button" className="v2-btn-pill" disabled={!status?.available || !historyEnabled || pending || status.running}
          onClick={() => void apply({ action: "scan" })}>{status?.running || operation?.action === "scan"
            ? (en ? "Checking…" : "整理中…") : (en ? "Check now" : "立即整理")}</button>}
    </div>
  </details>;
}
