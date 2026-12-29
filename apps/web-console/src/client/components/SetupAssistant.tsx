import { useEffect, useRef, useState } from "react";
import { getEmbeddingStatus, inspectSetup, manageOllama, saveSetup,
  type LocalModels, type SetupPreview, type SetupSettings } from "../lib/api.ts";
import { runLocalJob, runSetup, setupError, setupPlan, suggestLocalIndex, usageWarning } from "../lib/setup-flow.ts";
import type { EmbeddingIndexStatus } from "../lib/types.ts";
import { RefreshIcon } from "./icons.tsx";
import "./SetupAssistant.css";

type Props = {
  en: boolean;
  onSaved: (settings: SetupSettings) => void;
  openTab: (tab: "models" | "add-api" | "embedding" | "orchestration" | "interop") => void;
  confirmLeave: (leave: () => void) => void;
};

const size = (bytes: number) => bytes >= 1e9 ? (bytes / 1e9).toFixed(1) + " GB" : Math.ceil(bytes / 1e6) + " MB";
const memory = (mib: number) => Math.round(mib / 1024) + " GB";

export function SetupAssistant({ en, onSaved, openTab, confirmLeave }: Props) {
  const t = (cn: string, english: string) => en ? english : cn;
  const [data, setData] = useState<SetupPreview>();
  const [index, setIndex] = useState<EmbeddingIndexStatus>();
  const [selected, select] = useState("");
  const [balanced, setBalanced] = useState(false);
  const [vectorChoice, setVectorChoice] = useState<boolean>();
  const recommendIndex = data ? suggestLocalIndex(data) : false;
  const useVectors = vectorChoice ?? recommendIndex;
  const [api, chooseApi] = useState({ fast: "", main: "", background: false });
  const local = !!data?.runtime;
  const remote = data?.registry.llm_models.filter(m => data.remote_ids.includes(m.id)) ?? [];
  const choose = (...ids: (string | null | undefined)[]) =>
    ids.find(id => remote.some(m => m.id === id)) || remote[0]?.id || "";
  const routes = data?.registry.routing;
  const apiMain = choose(api.main, routes?.smart_routing_enabled ? routes.main_model_id : routes?.default_model_id);
  const apiFast = choose(api.fast, routes?.smart_routing_enabled ? routes.fast_model_id : routes?.default_model_id, apiMain);
  function resetPlan() {
    select(""); setBalanced(false); setVectorChoice(undefined); chooseApi({ fast: "", main: "", background: false });
  }
  const [busy, setBusy] = useState<"check" | "job" | "save" | "cancel" | null>("check");
  const [notice, report] = useState("");
  const [error, fail] = useState("");
  const controller = useRef<AbortController | null>(null);

  function showRuntime(runtime: LocalModels) {
    setData(old => old && { ...old, runtime });
  }
  async function operate(action: "check" | "apply" | "undo" | "download" | "start" | "load", name?: string) {
    if (controller.current) return;
    const current = new AbortController();
    controller.current = current;
    const signal = current.signal;
    setBusy(action === "check" ? "check" : action === "undo" ? "save" : "job");
    report(""); fail("");
    try {
      if (data && (action === "apply" || action === "undo")) {
        if (!local) setBusy("save");
        const saved = action === "undo" ? await saveSetup(signal, { action, revision: data.revision }) :
          !local ? await saveSetup(signal, { action, revision: data.revision, mode: "api",
            fast_id: apiFast, main_id: apiMain, background: api.background }) :
          await runSetup(signal, data, selected, balanced, useVectors, showRuntime, () => setBusy("save"));
        signal.throwIfAborted();
        onSaved(saved);
        report((action === "undo" ? t("已恢复之前的配置。", "Previous settings restored.") :
          t("已保存。请在新对话中选自动路由。", "Saved. Choose automatic routing in a new chat.")) +
          (action === "apply" && local && !useVectors ? t(" 已保留原检索设置。", " Search settings unchanged.") : "") +
          (saved.applied ? "" : t(" 数据服务尚未确认向量设置，请重启后检查。", " Restart and check the embedding service.")));
        resetPlan();
      } else if (action === "start" || action === "download" || action === "load") {
        await runLocalJob(signal, action === "start" ? { action } :
          { action: action === "download" ? "pull" : "load", model: name! }, showRuntime);
        report(t("操作完成，模型分配未变。", "Done. Model assignments unchanged."));
      }
      setBusy("check");
      const [preview, status] = await Promise.all([
        inspectSetup(signal, name === "local" || (name !== "api" && local)), getEmbeddingStatus(signal).catch(() => undefined),
      ]);
      signal.throwIfAborted();
      setIndex(status?.updated_at === preview.registry.embedding.updated_at ? status : undefined);
      setData(preview);
      if (!preview.main_id || preview.main_id !== data?.main_id) setBalanced(false);
      if (preview.runtime?.job?.state === "running") {
        setBusy("job");
        await runLocalJob(signal, { action: "start" }, showRuntime, preview.runtime);
      }
    } catch (e) {
      if (!signal.aborted) fail(setupError(e, en));
    } finally {
      if (current === controller.current) { controller.current = null; setBusy(null); }
    }
  }

  useEffect(() => {
    void operate("check");
    return () => { controller.current?.abort(); controller.current = null; };
  }, []);

  async function cancel(id: string) {
    const current = controller.current;
    if (!current || busy !== "job") return;
    controller.current = null;
    current.abort();
    const stop = new AbortController();
    controller.current = stop;
    setBusy("cancel");
    try {
      showRuntime(await manageOllama(stop.signal, { action: "cancel", job_id: id }));
      report(t("已取消配置，已下载的文件仍保留。", "Setup cancelled. Downloads were kept."));
    } catch (e) { if (!stop.signal.aborted) fail(setupError(e, en)); }
    finally { if (controller.current === stop) { controller.current = null; setBusy(null); } }
  }

  const job = data?.runtime?.job;
  const running = busy === "job" && job?.state === "running";
  const checking = busy === "check";
  const pending = !!busy && !checking;
  const refresh = <button type="button" className="v2-btn-pill compact" disabled={!!busy} onClick={() => void operate("check")}>
    <RefreshIcon width={14} height={14}/>{checking ? t("检查中…", "Checking…") : t("重新检查", "Check again")}</button>;
  const message = <div role="status" className="sa-feedback">
    {notice && <p>{notice}</p>}
    {error && <p className="sa-alert">{error}</p>}
    {pending && <div className="sa-row">
      <span>{busy === "save" ? (local ? t("正在测试并保存…", "Testing and saving…") : t("正在保存…", "Saving…")) :
        busy === "cancel" ? t("正在取消…", "Cancelling…") : running ?
        ({ starting: t("启动 Ollama", "Starting Ollama"), pulling: t("下载", "Downloading"), verifying: t("校验", "Verifying"),
          loading: t("载入", "Loading"), done: t("已完成", "Done") }[job.phase] + " " + (job.model ?? "")) :
        t("准备中…", "Preparing…")}</span>
      {running && !!job.total && job.completed !== undefined &&
        <span>{size(job.completed)} / {size(job.total)}</span>}
      {running && job.action !== "start" && <button type="button" className="v2-btn-pill compact"
        onClick={() => void cancel(job.id)}>{t("取消", "Cancel")}</button>}
    </div>}
  </div>;
  if (!data) return <section className="sa">{refresh}{message}</section>;
  const { registry, hardware, runtime, harness, review_usage: usage } = data;
  const plan = runtime && setupPlan(data, selected, useVectors);
  const { max_agent_steps: steps, step_timeout_sec: timeout } = harness.orchestration;
  const main = registry.llm_models.find(m => m.id === data.main_id);
  const embed = registry.embedding;
  const ready = runtime?.service === "ready";
  const canStart = runtime?.service === "stopped";
  const needsInstall = runtime?.service === "not_found";
  const active = registry.routing.smart_routing_enabled ? registry.routing.fast_model_id : registry.routing.default_model_id;
  const fast = registry.llm_models.find(m => m.id === active && m.verified);
  const matched = index?.workspaces.reduce((n, ws) => n + ws.compatible, 0) ?? 0;
  const outdated = index?.workspaces.some(ws => ws.different || ws.unmarked);
  const loopback = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\/v1\/?$/.test(embed.base_url);
  const isLocalVector = embed.model_id === plan?.vector.name && loopback;
  const slotNames = (["preference_model_id", "summary_model_id", "translation_model_id"] as const).map(slot =>
    registry.unavailable_background?.includes(slot) ? t("已暂停", "Paused") :
      registry.llm_models.find(m => m.id === registry.routing[slot])?.model_id ?? t("跟随路由", "Automatic"));
  const review = usageWarning(usage);
  const recent = data.background_usage;
  const vectorState = embed.protocol === "local_hash" || embed.protocol === "disabled" || !embed.verified
    ? t("未启用语义模型", "No semantic model")
    : isLocalVector && (!ready || !plan?.vector.installed) ? t("本地模型离线", "Local model offline")
    : !index || index.applied === null ? t("数据服务未确认", "Not confirmed")
    : !index.applied ? t("绑定未生效", "Binding pending")
    : index.recent_health === "quota" ? t("限流或额度不足", "Rate or quota limit")
    : index.recent_health === "missing_key" ? t("需配置密钥", "Key required")
    : index.recent_health === "failed" ? t("最近请求失败", "Last request failed")
    : outdated ? t("部分索引需重建", "Rebuild needed")
    : !matched ? t("等待索引", "Awaiting index")
    : data.rag.retrieval.search_mode === "lexical" ? t("仅关键词", "Keyword only") : "";
  const status = { ready: t("运行中", "Running"), stopped: t("未启动", "Stopped"), not_found: t("未找到", "Not found"),
    unavailable: t("无法连接", "Unreachable") }[runtime?.service ?? "unavailable"];
  const reset = !!selected || balanced || useVectors !== recommendIndex || !!api.fast || !!api.main || api.background;
  const switchPlan = (target: "local" | "api") => confirmLeave(() => {
    resetPlan();
    void operate("check", target);
  });
  return <section className="sa" data-settings-draft={pending ? "saving" : reset ? "setup" : undefined}>
    <div className="sa-row">
      <h3>{t("当前状态", "Capabilities")}</h3>{refresh}
    </div>
    <div className="sa-grid">
      <button type="button" disabled={pending} onClick={() => openTab("models")}>
        <span>{t("简单问答 / 主模型", "Fast / main")}</span>
        <b className={!main || !fast ? "sa-alert" : ""}>{fast && main ? fast.model_id + (main.id === fast.id ? "" : " / " + main.model_id) : t("待配置", "Set up models")}</b>
      </button>
      <button type="button" disabled={pending} onClick={() => openTab("embedding")}>
        <span>{t("向量索引", "Vector index")}</span>
        <b className={vectorState ? "sa-alert" : ""}>{vectorState || t("已匹配 ", "Matched ") + matched.toLocaleString()}</b>
      </button>
      <button type="button" disabled={pending} onClick={() => openTab("orchestration")}>
        <span>{t("任务步数", "Agent steps")}</span>
        <b className={steps && steps <= 4 ? "sa-alert" : ""}>{!steps ? t("自动", "Automatic") : steps}
          {!!steps && steps <= 4 && t(" · 长任务可能提前结束", " · May stop early")}</b>
      </button>
      <button type="button" disabled={pending} onClick={() => openTab("interop")}>
        <span>{t("本月外部偏好归纳", "Monthly history review")}</span>
        <b className={review ? "sa-alert" : ""}>{!usage ? t("无统计", "No data") : usage.tokens.toLocaleString() + " tokens"}
          {review && t(" · 用量较高", " · High usage")}</b>
      </button>
    </div>
    {!runtime && loopback && embed.verified &&
      <p>{t("本地服务尚未检查。可切换到「在本机运行」查看 Ollama 状态。", "Local service not checked. Choose Run locally to inspect Ollama.")}</p>}
    {review && <p className="sa-alert">{t("本月达 10 万 tokens，或至少 5 次请求且平均达 8 千。含本机用量，云端费用请核对账单。", "100k tokens this month or 8k per request over 5+ requests. Includes local calls. Check provider billing.")}</p>}
    {recent.calls > 0 && <p className={recent.nonlocal >= 30_000 ? "sa-alert" : ""}>
      {t("近一小时后台用量（本次运行，按模型回报统计）", "Last hour this run, as reported by background models")} · {recent.tokens.toLocaleString()} tokens
      {recent.nonlocal >= 30_000 && t("。远程或来源未确认的用量已达 3 万，请检查后台模型和账单。", ". Remote or unconfirmed usage reached 30k. Check background models and billing.")}
    </p>}
    {!!registry.unavailable_background?.length && <p className="sa-alert">{t("后台模型不可用，请到「模型与 RAG」重新确认。", "Check unavailable background models in Models & RAG.")}</p>}
    <div className="sa-plan">
      <div className="v2-seg-pills" role="group" aria-label={t("接入方式", "Connection")}>
        <button type="button" disabled={!!busy} aria-pressed={!local} onClick={() => local && switchPlan("api")}>{t("使用 API", "Use an API")}</button>
        <button type="button" disabled={!!busy} aria-pressed={local} onClick={() => !local && switchPlan("local")}>{t("在本机运行", "Run locally")}</button>
      </div>
      {!local && <>
        <h3>{t("使用现有 API Key 或订阅", "Use a provider key or subscription")}</h3>
        {remote.length ? <>
          {(["fast", "main"] as const).map(key => <label className="sa-row" key={key}>
            {key === "fast" ? t("简单问答", "Quick questions") : t("复杂任务", "Complex tasks")}
            <select value={key === "fast" ? apiFast : apiMain} disabled={!!busy}
              onChange={e => chooseApi({ ...api, [key]: e.target.value })}>
              {remote.map(m => <option key={m.id} value={m.id}>{m.provider_name} · {m.model_id}</option>)}
            </select>
          </label>)}
          <label className="sa-check"><input type="checkbox" checked={api.background} disabled={!!busy}
            onChange={e => chooseApi({ ...api, background: e.target.checked })}/>
            {t("本次同时将归纳、摘要和翻译分配给简单问答模型", "Also assign reviews, summaries and translation to this fast model")}</label>
          <p>{t("当前归纳 / 摘要 / 翻译", "Current review / summary / translation")} · {slotNames.join(" / ")}</p>
          <p>{t("未勾选时保留原后台设置，未单独指定的任务跟随路由。模型变化后，外部对话归纳需要重新授权。", "Otherwise, keep existing assignments. Unassigned tasks follow routing. A changed review model needs fresh consent.")}</p>
          <p>{t("智能路由 · 自动步数 · 单步超时 ", "Smart routing · Automatic steps · Step timeout ")}{Math.max(timeout, 120)}s</p>
          <p>{t("对话、工具结果和相关资料可能发给所选服务商并计费。使用订阅时请确认允许的用途。", "Providers may receive chats, tool results and excerpts and bill for usage. Check your subscription’s permitted uses.")}</p>
          <div className="sa-row">
            <button type="button" disabled={!!busy} onClick={() => openTab("embedding")}>{t("保留现有检索设置 · 另选向量模型 →", "Keep search settings · Choose embeddings →")}</button>
            <button type="button" disabled={!!busy} className="v2-btn-pill primary" onClick={() => void operate("apply")}>{t("一键应用 API 方案", "Apply API setup")}</button>
          </div>
        </> : <>
          <p>{t("已有 Kimi、OpenCode Go 或 DeepSeek 的 Key？选择服务商，粘贴密钥，选模型并测试保存。一个模型就能开始使用，无需下载。", "Choose Kimi, OpenCode Go or DeepSeek. Enter your key, pick a model, then test and save. One model is enough to start. No download needed.")}</p>
          <div><button className="v2-btn-pill primary" type="button" disabled={!!busy} onClick={() => openTab("add-api")}>{t("添加 API 模型 →", "Add an API model →")}</button></div>
        </>}
        <p>{t("日常问答可用 Kimi K3.2 Flash 等快速模型。向量服务单独选配，未配置时仍可用关键词检索。", "Use a fast model such as Kimi K3.2 Flash for everyday tasks. Embeddings are optional. Keyword search works without them.")}</p>
      </>}
      {runtime && hardware && plan && <>
      <div className="sa-row">
        <h3>{t("推荐配置", "Recommended setup")}</h3>
        <span>{memory(hardware.memory_mib)} {hardware.unified ? t("统一内存", "unified") : t("内存", "RAM")}
          {hardware.vram_mib !== null && " · " + memory(hardware.vram_mib) + t(" 显存", " VRAM")}</span>
      </div>
      {main && <div className="v2-seg-pills" role="group" aria-label={t("任务分配", "Task routing")}>
        <button type="button" aria-pressed={!balanced} disabled={!!busy} onClick={() => setBalanced(false)}>{t("本地模型", "Local models")}</button>
        <button type="button" aria-pressed={balanced} disabled={!!busy} onClick={() => setBalanced(true)}>{t("保留主模型", "Keep main model")}</button>
      </div>}
      <label className="sa-row">{t("简单问答与后台任务", "Fast and background tasks")}
        <select value={plan.chat.name} disabled={!!busy} onChange={e => select(e.target.value === data.recommended ? "" : e.target.value)}>
          {runtime.models.filter(m => m.kind === "chat").map(m =>
            <option key={m.name} value={m.name}>{m.name} · {m.installed ? t("已下载", "Installed") : "≈ " + size(m.download_bytes)}
              {m.name === data.recommended && t(" · 推荐", " · Recommended")}</option>)}
        </select>
      </label>
      <p>{t("复杂任务", "Complex tasks")} → <b>{balanced && main ? main.model_id : plan.chat.name}</b>
        {balanced ? t("。远程模型可能收到相关资料并计费。", ". Remote models can receive excerpts and incur charges.") :
          t("。本地小模型适合日常任务，复杂任务建议选能力更强的主模型。", ". For demanding tasks, consider a stronger main model.")}</p>
      <label className="sa-check"><input type="checkbox" checked={plan.includeEmbedding}
        disabled={!!busy || data.text_only_core} onChange={e => setVectorChoice(e.target.checked)}/>
        {t("本次同时配置混合检索与偏好匹配", "Also set up hybrid search and preference matching")} · {plan.vector.name}</label>
      {data.text_only_core ? <p>{t("独立核心仅支持关键词或本地哈希。使用完整模式可切换向量模型。", "Standalone core keeps keywords or local hashing. Start the full app to change embeddings.")}</p> :
        !plan.includeEmbedding ? <p>{t("保留原检索设置", "Keep search settings")} · {embed.model_id || embed.protocol}
          {!loopback && embed.verified && embed.protocol !== "local_hash" && embed.protocol !== "disabled" &&
            t("。已有的远程向量服务仍可能收到检索内容。", ". Existing remote embedding services may still receive search data.")}</p> :
        !isLocalVector && <p>{t("切换向量模型后，旧索引可能需要重建。", "Changing embeddings may require reindexing.")}</p>}
      <p>{t("步数自动 · 单步超时 ", "Automatic steps · Step timeout ")}{Math.max(timeout, 120)}s
        {t("。不会开启外部记录读取。归纳模型变动后需重新授权。", ". No history access is granted. Reauthorize after changing review models.")}</p>
      <div className="sa-row">
        <span>Ollama · {status}{ready && runtime.version && " " + runtime.version}</span>
        {needsInstall || runtime.service === "unavailable" ?
          <a href="https://ollama.com/download" target="_blank" rel="noopener noreferrer">{t("下载 Ollama ↗", "Get Ollama ↗")}</a> :
          <button type="button" className="v2-btn-pill primary" disabled={!!busy} onClick={() => void operate("apply")}>
            {canStart ? t("启动并配置", "Start and apply") : plan.bytes ? t("下载并应用", "Download & apply") : t("一键应用", "Apply setup")}
            {plan.bytes > 0 && " · ≈ " + size(plan.bytes)}
          </button>}
      </div>
      {!ready && <p>{needsInstall ? t("安装并启动后，点击「重新检查」。", "Install, start and check again.") :
        canStart ? t("将启动本地服务，仅下载缺少的模型。", "Starts Ollama and downloads only missing models.") :
          t("请检查本机 Ollama 服务，再重新检查。", "Check your Ollama service and try again.")}</p>}
      </>}
      {message}
      <div className="sa-actions">
        {reset && <button type="button" disabled={!!busy} onClick={resetPlan}>{t("取消选择", "Reset selection")}</button>}
        {data.can_undo && <button type="button" disabled={!!busy} onClick={() => void operate("undo")}>{t("撤销上次配置（10 分钟内）", "Undo setup within 10 minutes")}</button>}
        <button type="button" disabled={pending} onClick={() => openTab("models")}>{t("手动配置模型 →", "Configure manually →")}</button>
      </div>
    </div>
    {runtime && <details>
      <summary>{t("本地模型管理", "Local model manager")}</summary>
      <p>{t("可单独下载或预加载，使用时自动载入，空闲释放由 Ollama 管理。", "Download or preload separately. Ollama loads on demand and manages idle release.")}</p>
      {canStart && <button type="button" className="v2-btn-pill compact" disabled={!!busy} onClick={() => void operate("start")}>{t("启动服务", "Start service")}</button>}
      {runtime.models.map(m => <div className="sa-row" key={m.name}>
        <span>{m.name} · ≈ {size(m.download_bytes)}</span>
        {ready && (m.loaded ? <b>{t("已载入", "Loaded")}</b> : <button type="button" className="v2-btn-pill compact" disabled={!!busy}
          onClick={() => void operate(m.installed ? "load" : "download", m.name)}>
          {m.installed ? t("预加载", "Preload") : t("下载", "Download")}</button>)}
      </div>)}
    </details>}
  </section>;
}
