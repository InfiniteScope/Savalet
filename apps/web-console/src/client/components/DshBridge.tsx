import { useEffect, useRef, useState } from "react";
import { ApiError, localExtensions, type DshConnection, type DshHit, type ExtensionAction } from "../lib/api.ts";
import { checkDshChange, dshConnection, dshKeyword, dshMessage, dshPairPort, dshPreview } from "../lib/dsh-bridge.ts";
import { ArrowOutIcon, RefreshIcon, ShieldIcon } from "./icons.tsx";

interface Props {
  en: boolean;
  connection?: DshConnection;
  onChange: (item?: DshConnection) => void;
  onClose: () => void;
}
type Operation = "refresh" | "show" | "preview_dsh" | "grant" | "toggle" | "test_dsh" | "remove";

function AccessScope({ item, en }: { item: DshConnection; en: boolean }) {
  const count = item.base_count;
  if (count && item.scope === "selected") {
    return <strong className="sv-dsh-scope">{en ? (count === 1 ? "Only 1 selected knowledge base" : "Only " + count + " selected knowledge bases")
      : "DSH 仅开放已选的 " + count + " 个知识库"}</strong>;
  }
  return <strong className="sv-dsh-scope wide">{count && item.scope === "all"
    ? en ? "No selection in DSH. " + (count === 1 ? "The entire knowledge base is available." : "All " + count + " knowledge bases are available.")
      : "DSH 未指定知识库，当前开放全部 " + count + " 个库。"
    : en ? "Check access in DSH. If none are selected, all knowledge bases may be available."
      : "请在 DSH 中核对范围。未选择知识库时，可能会开放全部。"}</strong>;
}

export function DshBridge({ en, connection, onChange, onClose }: Props) {
  const t = (zh: string, english: string) => en ? english : zh;
  const [mode, setMode] = useState<"pair" | "review" | "view" | "remove">(connection ? "view" : "pair");
  const [pending, setPending] = useState<Operation>();
  const [failure, setFailure] = useState<{ code: string; action: Operation }>();
  const [success, setSuccess] = useState("");
  const [preview, setPreview] = useState<DshConnection>();
  const [confirmed, setConfirmed] = useState(false);
  const [hasPair, setHasPair] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<DshHit[]>();
  const request = useRef<AbortController | null>(null);
  const pair = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const cancelRemoval = useRef<HTMLButtonElement>(null);
  const busy = !!pending;
  const saving = pending === "toggle" || pending === "grant" || pending === "remove";
  const item = mode === "review" ? preview : connection;
  const stale = !!failure && ["PREVIEW_EXPIRED", "DSH_CHANGED", "EXTENSION_EXISTS", "VENDOR_CHANGED"].includes(failure.code);

  useEffect(() => {
    if (connection) void run("show");
    return () => { request.current?.abort(); request.current = null; };
  }, []);

  useEffect(() => {
    if (mode === "remove") cancelRemoval.current?.focus();
    else heading.current?.focus();
  }, [mode]);

  useEffect(() => {
    if (failure || success || hits) feedback.current?.scrollIntoView({ block: "nearest" });
  }, [failure, success, hits]);

  function start(next: typeof mode) {
    if (pair.current) pair.current.value = "";
    setHasPair(false);
    setPreview(undefined);
    setConfirmed(false);
    setSuccess("");
    setFailure(undefined);
    setQuery("");
    setHits(undefined);
    setMode(next);
  }

  function back() {
    if (connection && mode !== "view") start("view");
    else onClose();
  }

  async function run(action: Operation) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setFailure(undefined);
    setPending(action);
    setSuccess("");
    setHits(undefined);
    try {
      let payload: ExtensionAction | undefined;
      let port: number | undefined;
      if (action === "preview_dsh") {
        // The password field owns the only editable copy. Never capture it in a retry handler.
        const code = pair.current?.value.trim() ?? "";
        port = dshPairPort(code);
        if (!port) throw new Error("DSH_PAIR_INVALID");
        payload = { action, pair: code, ...(connection && { replace: connection.id }) };
      } else if (action === "grant") {
        if (!preview || !confirmed) return;
        payload = { action, id: preview.id, confirm: true, tools: ["knowledge_search"] };
      } else if (action !== "refresh") {
        if (!connection) return;
        if (action === "test_dsh" && !dshKeyword(query)) throw new Error("INVALID_ARGUMENTS");
        const id = connection.id;
        payload = action === "toggle" ? { action, id, enabled: !connection.enabled }
          : action === "test_dsh" ? { action, id, query: query.trim() } : { action, id };
      }
      const data = await localExtensions(payload, controller.signal);
      if (controller.signal.aborted) return;
      if (!payload) {
        const saved = dshConnection(data.entries);
        onChange(saved);
        start(saved ? "view" : "pair");
        setSuccess(t("已刷新本机授权", "Local grant refreshed"));
      } else if (payload.action === "preview_dsh" && port) {
        const candidate = dshPreview(data.preview, port, connection);
        start("review");
        setPreview(candidate);
      } else if ("id" in payload && item) {
        const saved = checkDshChange(data.entries, payload, item);
        if (action === "test_dsh") {
          if (!data.test || !("hits" in data.test) || !Array.isArray(data.test.hits) ||
              data.test.hits.some(hit => typeof hit?.title !== "string" || typeof hit?.excerpt !== "string")) {
            throw new Error("DSH_FAILED");
          }
          setHits(data.test.hits);
        } else {
          onChange(saved);
          if (action !== "show") {
            start(saved ? "view" : "pair");
            setSuccess(action === "remove" ? t("已断开连接并撤销本机授权", "Disconnected and revoked local access") :
              action === "toggle" ? saved?.enabled ? t("已启用检索", "Search enabled") : t("已停用检索", "Search disabled") :
                saved?.enabled ? t("配对成功，已启用检索", "Paired. Search enabled.") : t("配对成功，保持停用", "Paired. Search remains disabled."));
          }
        }
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      const code = err instanceof ApiError ? err.code : err instanceof Error ? err.message : "DSH_FAILED";
      setFailure({ action, code });
    } finally {
      if (request.current === controller) { request.current = null; setPending(undefined); }
    }
  }

  return <section className="sv-vendor sv-dsh v2-ext" data-setting="vendor"
    data-settings-draft={saving ? "saving" : hasPair || mode === "review" ? "vendor" : undefined}
    onKeyDown={event => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing || busy) return;
      event.preventDefault();
      event.stopPropagation();
      back();
    }}>
    <div className="v2-plug-group-head">
      <h3 ref={heading} tabIndex={-1}>{t("DSH 知识库", "DSH knowledge")}</h3>
      <div className="v2-plug-actions">
        {mode === "view" && <button type="button" className="v2-ghost-pill" disabled={busy} onClick={() => void run("refresh")}>
          <RefreshIcon/>{t("刷新授权", "Refresh grant")}
        </button>}
        <button type="button" className="v2-ghost-pill" ref={cancelRemoval} disabled={busy} onClick={back}>
          {mode === "view" ? t("返回列表", "Back to list") : t("取消", "Cancel")}
        </button>
      </div>
    </div>
    <div className="v2-plug-list v2-ext-config">
      {mode === "pair" ? <>
        <div className="v2-plug-group-head">
          <strong>{connection ? t("重新配对 DSH", "Pair DSH again") : t("连接本机 DSH", "Connect local DSH")}</strong>
          <a href="https://github.com/InfiniteScope/Savalet/tree/main/examples/dsh-bridge" target="_blank" rel="noopener noreferrer">
            {t("安装说明", "Setup guide")} <ArrowOutIcon width={13} height={13}/>
          </a>
        </div>
        <p>{t("在 DSH 安装并启动本仓库的", "In DSH, install and start this repository’s")} <code>examples/dsh-bridge</code>
          {t("，再从对应配置目录的", ". In the matching profile folder, copy the code from")} <code>savalet-bridge.pair</code>
          {t(" 中的配对码。请勿分享或发给模型。", ". Keep it private and out of chats.")}</p>
        <label>{t("配对码", "Pairing code")}
          <input className="sv-vendor-field" type="password" autoComplete="off" autoCapitalize="off" spellCheck={false}
            ref={pair} disabled={busy} placeholder="SVD1.…" onChange={event => {
              setHasPair(!!event.target.value.trim());
              setFailure(undefined);
              setSuccess("");
            }}/>
        </label>
        <p>{t("仅向本机 DSH 验证，确认授权后才保存连接。", "Verified with local DSH. The connection is saved only after approval.")}</p>
        <div className="v2-plug-actions">
          <button type="button" className="v2-mc-primary-sm" disabled={busy || !hasPair} onClick={() => void run("preview_dsh")}>
            {t("验证并预览", "Verify and preview")}
          </button>
        </div>
      </> : mode === "remove" ? <>
        <strong>{t("断开 DSH 并撤销本机授权？", "Disconnect DSH and revoke local access?")}</strong>
        <p>{t("保留 DSH 的插件和资料。再次连接需要重新配对。", "DSH plugins and data stay intact. Future connections require a new pairing.")}</p>
        <div className="v2-plug-actions">
          <button type="button" className="v2-ghost-pill v2-plug-stop" disabled={busy} onClick={() => void run("remove")}>
            {t("确认断开", "Confirm disconnection")}
          </button>
        </div>
      </> : item && <>
        <div className="v2-plug-group-head">
          <strong>DSH · {item.version} · {t("本机端口", "Local port")} {item.port}</strong>
          {mode === "view" && <button type="button" className={item.enabled ? "v2-switch on" : "v2-switch"} role="switch"
            aria-label={t("DSH 知识库检索", "DSH knowledge search")} aria-checked={item.enabled} disabled={busy}
            onClick={() => void run("toggle")}><span className="v2-switch-thumb"/></button>}
        </div>
        <details>
          <summary>{t("连接指纹", "Connection fingerprint")}</summary>
          <code dir="ltr">{item.fingerprint}</code>
        </details>
        <AccessScope item={item} en={en}/>
        <p className="v2-plug-boundary"><ShieldIcon width={16} height={16}/>{t(
          "仅授权知识库检索。本机 Work 可自动将本轮消息中的关键词发给 DSH。命中的文档片段可能交给当前模型，请先确认资料不含敏感信息。",
          "Search only. Local Work can automatically send keywords from your current message to DSH. Matching excerpts may go to the current model. Check for sensitive information first.")}</p>
        {mode === "review" ? <>
          {connection && <p>{item.enabled ? t("将替换原连接并保持启用。", "This replaces your connection and keeps it enabled.") :
            t("将替换原连接并保持停用。", "This replaces your connection and keeps it disabled.")}</p>}
          <label className="v2-ext-reader">
            <input type="checkbox" checked={confirmed} disabled={busy || stale}
              onChange={event => { setConfirmed(event.target.checked); setFailure(undefined); }}/>
            <span>{t("我允许 Work 使用 DSH 知识库检索", "Allow Work to search DSH knowledge")} <code>knowledge_search</code></span>
          </label>
          <div className="v2-plug-actions">
            <button type="button" className="v2-mc-primary-sm" disabled={busy || !confirmed || stale} onClick={() => void run("grant")}>
              {connection ? t("授权并替换", "Allow and replace") : t("授权并连接", "Allow and connect")}
            </button>
            <button type="button" className="v2-ghost-pill" disabled={busy} onClick={() => start("pair")}>
              {t("重新输入", "Enter another code")}
            </button>
          </div>
        </> : <>
          <p>{t("仅限本机主人使用。开启「仅知识库」或「自动写入」时暂停。更换配对码、端口或插件配置后需重新配对。",
            "For the local owner only. Paused in knowledge-only or auto-write mode. Pair again after changing the code, port or plugin configuration.")}</p>
          {item.enabled ? <>
            <label>{t("试搜关键词 · 仅查询本机 DSH，不调用模型", "Try a keyword search · local DSH only, no model")}
              <input type="text" className="sv-vendor-field" value={query} autoComplete="off" maxLength={180} spellCheck={false}
                placeholder={t("勿输入网址、路径、邮箱或密钥", "No URLs, paths, email addresses or secrets")}
                disabled={busy} onChange={event => { setQuery(event.target.value); setFailure(undefined); setSuccess(""); setHits(undefined); }}/>
            </label>
            <div className="v2-plug-actions">
              <button type="button" className="v2-mc-primary-sm" disabled={busy || !query.trim()} onClick={() => void run("test_dsh")}>
                {t("试搜", "Test search")}
              </button>
            </div>
          </> : <p>{t("检索已停用，启用后可试搜。", "Search is disabled. Enable it to run a test.")}</p>}
        </>}
      </>}
      <div ref={feedback} hidden={!busy && !failure && !success && !hits}>
        <div role="status">{busy ? saving ? t("正在保存…", "Saving…") : pending === "test_dsh" ? t("正在检索…", "Searching…")
          : pending === "preview_dsh" ? t("正在验证…", "Verifying…") : t("正在读取…", "Reading…")
          : hits ? hits.length ? t("找到 " + hits.length + " 条结果", hits.length === 1 ? "1 result" : hits.length + " results") : t("未找到匹配资料", "No matches") : success}</div>
        {failure && <div role="alert" className="v2-plug-feedback">
          {dshMessage(failure.code, en)}
          <button type="button" className="v2-ghost-pill" disabled={busy} onClick={() => void run(stale ? "refresh" : failure.action)}>
            {stale ? t("刷新", "Refresh") : t("重试", "Retry")}
          </button>
        </div>}
        {hits && hits.length > 0 && <div className="sv-vendor-resources">
          {hits.map((hit, index) => <div key={index} className="sv-vendor-tool">
            <strong dir="auto">{hit.title}</strong><p dir="auto">{hit.excerpt}</p>
          </div>)}
        </div>}
      </div>
      {mode === "view" && <div className="v2-plug-actions">
        <button type="button" className="v2-ghost-pill" disabled={busy} onClick={() => start("pair")}>
          {t("重新配对", "Pair again")}
        </button>
        <button type="button" className="v2-ghost-pill v2-plug-stop" disabled={busy} onClick={() => start("remove")}>
          {t("断开连接", "Disconnect")}
        </button>
      </div>}
    </div>
  </section>;
}
