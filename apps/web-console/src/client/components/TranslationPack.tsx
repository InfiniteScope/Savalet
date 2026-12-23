import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TranslationPackAction, TranslationPackStatus } from "@savalet/contracts/discovery";
import { maxGlossaryCharacters, parseGlossary, type TranslationGlossary } from "@savalet/contracts/discovery";
import { ApiError, offlineTranslate, translationGlossary, translationPack } from "../lib/api.ts";
import { SettingHelp } from "./SettingHelp.tsx";

const changed = "savalet-translation-pack";
export const glossaryChanged = "savalet-translation-glossary";

export function useTranslationPack() {
  const [pack, setPack] = useState<TranslationPackStatus>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const revision = useRef(0);
  const acting = useRef(false);
  const refresh = useCallback(async (action?: TranslationPackAction) => {
    // A focus event or initial status GET must not supersede a pending cache scan or install.
    if (acting.current) return;
    const request = ++revision.current;
    if (action) {
      acting.current = true;
      setPending(true);
    }
    try {
      let next = await translationPack(action);
      if (action === "remove") next = await translationPack("check");
      if (request === revision.current) {
        setPack(next);
        setError(false);
      }
      if (action && action !== "check") window.dispatchEvent(new CustomEvent(changed, { detail: revision }));
    } catch {
      if (request === revision.current) setError(true);
    } finally {
      if (action) {
        acting.current = false;
        setPending(false);
      }
    }
  }, []);
  useEffect(() => {
    const check = (event: Event) => {
      if ((event as CustomEvent).detail !== revision) void refresh();
    };
    void refresh();
    window.addEventListener(changed, check);
    window.addEventListener("focus", check);
    return () => {
      window.removeEventListener(changed, check);
      window.removeEventListener("focus", check);
    };
  }, [refresh]);
  useEffect(() => {
    if (pack?.state !== "downloading" || pending || error) return;
    const timer = window.setTimeout(() => void refresh(), 800);
    return () => window.clearTimeout(timer);
  }, [pack, pending, error, refresh]);
  return { pack, pending, error, refresh };
}

/** The overview only reads Savalet's status. Scan Firefox on explicit expansion. */
export function TranslationSettings({ en }: { en: boolean }) {
  const controller = useTranslationPack();
  const { pack, error } = controller;
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const glossaryButton = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useLayoutEffect(() => {
    if (wasEditing.current && !editing) glossaryButton.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  const state = error ? (en ? "Check failed" : "检查失败") : !pack ? (en ? "Checking…" : "检查中…") : {
    ready: en ? "Installed" : "已安装",
    absent: en ? "Not installed" : "未安装",
    downloading: (en ? "Installing " : "安装中 ") + Math.floor(100 * pack.received / pack.total) + "%",
    paused: en ? "Paused" : "已暂停",
    invalid: en ? "Needs repair" : "需要修复",
    failed: en ? "Installation failed" : "安装失败",
  }[pack.state];
  return <section className="translation-settings" data-setting="translation" tabIndex={-1}>
    <div className="v2-setting-row">
      <div className="v2-setting-info">
        <span className="v2-setting-label">{en ? "Offline translation" : "离线翻译"}
          <SettingHelp label={en ? "About offline translation" : "离线翻译说明"}>{en
            ? "In Discover, choose On device before pressing T for offline translation. LLM translation may incur charges. Right-click translation in the desktop app always runs locally."
            : "在「发现」选「本机翻译」后按 T 即可离线翻译。选用 LLM 可能产生费用。桌面版右键翻译始终在本机完成。"}</SettingHelp>
        </span>
        <span className="v2-setting-desc">Mozilla Bergamot · {en ? "English → Simplified Chinese" : "英语 → 简体中文"}</span>
      </div>
      <span role="status" className="v2-setting-desc">{state}</span>
      <button type="button" className="v2-btn-pill" aria-expanded={open}
        onClick={() => setOpen(!open)}>{open ? (en ? "Close" : "收起") : (en ? "Manage pack" : "管理语言包")}</button>
      {!editing && <button type="button" ref={glossaryButton} className="v2-btn-pill" onClick={() => setEditing(true)}>
        {en ? "Glossary" : "术语表"}
      </button>}
    </div>
    {editing && <GlossaryEditor en={en} close={() => setEditing(false)}/>}
    {open && <TranslationPack en={en} controller={controller} settings/>}
  </section>;
}

function GlossaryEditor({ en, close }: { en: boolean; close: () => void }) {
  const [base, setBase] = useState<TranslationGlossary>();
  const [draft, setDraft] = useState("");
  const [status, setStatus] = useState<"loading" | "idle" | "saving" | "failed" | "saved" | "conflict">("loading");
  const [reload, setReload] = useState(0);
  const saving = status === "saving";
  const dirty = !!base && draft !== base.text;
  const terms = parseGlossary(draft);
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (base && !saving && document.activeElement === document.body) input.current?.focus();
  }, [base, saving]);
  useEffect(() => {
    let live = true;
    void translationGlossary().then(current => {
      if (!live) return;
      setBase(current);
      setDraft(current.text);
      setStatus("idle");
      requestAnimationFrame(() => input.current?.focus());
    }).catch(() => { if (live) setStatus("failed"); });
    return () => { live = false; };
  }, [reload]);
  async function save() {
    if (saving || !base || !terms || !dirty) return;
    setStatus("saving");
    try {
      const saved = await translationGlossary({ text: draft, revision: base.revision });
      setBase(saved);
      setDraft(saved.text);
      setStatus("saved");
      window.dispatchEvent(new Event(glossaryChanged));
    } catch (err) {
      setStatus(err instanceof ApiError && err.status === 409 ? "conflict" : "failed");
    }
  }
  return <section className="translation-pack glossary-editor" data-settings-draft={saving ? "saving" : dirty ? "glossary" : undefined}>
    <strong>{en ? "Local glossary" : "本机术语表"}</strong>
    <p>{en ? "One English name per line to keep it unchanged, or use name = translation. Case sensitive. Applies to future offline translations only."
      : "每行一个英文名称，单写保留原名，用「原词 = 译名」指定译法。区分大小写，保存后仅用于本机离线翻译。"}</p>
    {base && <textarea ref={input} rows={4} maxLength={maxGlossaryCharacters} readOnly={saving}
      placeholder={en ? "Polar Studio\nfield notes = preferred translation" : "Polar Studio\nfield notes = 田野笔记"}
      aria-label={en ? "Glossary entries" : "术语条目"} value={draft} spellCheck={false} aria-invalid={!terms}
      onChange={event => { setDraft(event.currentTarget.value); if (status !== "conflict") setStatus("idle"); }}/>}
    {!terms && <p role="alert">{en ? "Use up to 64 unique English terms (80 characters each), with translations up to 100 characters."
      : "请检查格式和重复项。最多 64 个英文词条，原词不超过 80 字符，译名不超过 100 字符。"}</p>}
    {status === "failed" && <p role="alert">{en ? "Couldn’t access the glossary. Try again." : "读写术语表失败，请重试。"}</p>}
    {status === "conflict" && <p role="alert">{en ? "The glossary changed elsewhere. Copy your edits, then cancel and reopen it." : "术语表已在别处更新。请复制草稿，取消后重新打开。"}</p>}
    <div className="discover-bar">
      <small role="status">{saving ? (en ? "Saving…" : "保存中…") : status === "loading" ? (en ? "Loading…" : "读取中…")
        : status === "saved" ? (en ? "Saved" : "已保存") : base && terms ? terms.length + " / 64" : ""}</small>
      <button type="button" className="v2-ghost-pill" disabled={saving} onClick={close}>
        {dirty ? (en ? "Cancel" : "取消") : (en ? "Close" : "关闭")}
      </button>
      {(base || status === "failed") && <button className="v2-btn-pill primary" type="button"
        disabled={!!base && (!dirty || saving || !terms || status === "conflict")}
        onClick={() => { if (base) void save(); else { setStatus("loading"); setReload(n => n + 1); } }}>
        {status === "failed" ? (en ? "Retry" : "重试") : (en ? "Save glossary" : "保存术语表")}
      </button>}
    </div>
  </section>;
}

function TranslationTrial({ en, refresh }: { en: boolean; refresh: () => Promise<void> }) {
  const [input, setInput] = useState("");
  const [result, setResult] = useState("");
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    function clear() { active.current?.abort(); setResult(""); }
    window.addEventListener(glossaryChanged, clear);
    return () => { window.removeEventListener(glossaryChanged, clear); active.current?.abort(); };
  }, []);
  async function translate() {
    if (!input.trim() || active.current) return;
    const request = active.current = new AbortController();
    setBusy(true);
    setFailed(false);
    try {
      const [text] = await offlineTranslate([input.trim()], request.signal);
      if (!request.signal.aborted) setResult(text);
    } catch {
      if (!request.signal.aborted) {
        setFailed(true);
        void refresh();
      }
    } finally {
      active.current = null;
      setBusy(false);
    }
  }
  return <div className="translation-trial">
    <div className="discover-bar">
      <input aria-label={en ? "English text" : "英文原文"} maxLength={500} readOnly={busy} value={input}
        placeholder={en ? "Try an English sentence" : "输入一句英文试译"}
        onChange={e => { setInput(e.target.value); setFailed(false); setResult(""); }}
        onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void translate(); } }} />
      <button type="button" className="v2-btn-pill" disabled={!busy && !input.trim()}
        onClick={() => busy ? active.current?.abort() : void translate()}>
        {busy ? (en ? "Cancel" : "取消") : failed ? (en ? "Retry" : "重试") : (en ? "Try offline" : "离线试译")}
      </button>
    </div>
    {failed && <p role="alert">{en ? "Couldn’t translate on this device. Try again." : "本机翻译失败，请重试。"}</p>}
    {result && <p role="status" lang="zh-CN">{result}</p>}
  </div>;
}

export function TranslationPack({ en, controller, settings = false }: {
  en: boolean; controller: ReturnType<typeof useTranslationPack>; settings?: boolean;
}) {
  const { pack, pending, error, refresh } = controller;
  const [confirm, setConfirm] = useState(false);
  const t = (zh: string, english: string) => en ? english : zh;
  const ready = pack?.state === "ready";
  const downloading = pack?.state === "downloading";
  useEffect(() => setConfirm(false), [pack?.state, error]);
  // Only check the browser cache when the user opens translation controls.
  useEffect(() => { void refresh("check"); }, [refresh]);
  const size = (bytes: number) => bytes < 1000 ? bytes + " B"
    : bytes < 1_000_000 ? Math.ceil(bytes / 1000) + " KB" : Math.round(bytes / 100_000) / 10 + " MB";
  const remaining = pack ? Math.max(0, pack.total - pack.received - pack.reusable) : 0;
  const progress = pack ? Math.floor(100 * pack.received / pack.total) + "%" : "";
  const canInstall = !remaining || pack?.can_download;
  const resume = !!pack?.received && !ready;
  const failure = pack?.failure && {
    network: t("网络中断，稍后可以继续。", "Connection interrupted. Resume when online."),
    storage: t("无法保存文件，请检查磁盘空间和写入权限。", "Check disk space and write permissions."),
    integrity: t("文件校验失败。重试时会重新获取损坏的部分。", "Verification failed. Retry to replace the damaged file."),
    offline: t("本机文件已变化，请补齐缺失部分。", "Local files changed. Download the missing data."),
  }[pack.failure];
  const phase = pack?.phase && {
    checking: t("检查本机文件", "Checking local files"),
    verifying: t("校验中", "Verifying"),
    importing: t("导入本机文件", "Importing local files"),
    downloading: t("下载中", "Downloading"),
    retrying: t("正在重连", "Reconnecting"),
  }[pack.phase];
  const action = remaining ? (resume ? t("继续下载", "Resume") : t("下载语言包", "Download pack")) + " · " + size(remaining)
    : pack?.reusable ? t("从 Firefox 导入", "Import from Firefox") : t("校验并安装", "Verify and install");
  const clear = ready || pack?.state === "invalid";
  return <section className="translation-pack">
    <div className="discover-bar">
      <strong>{t("英语 → 简体中文", "English → Simplified Chinese")}</strong>
      {ready && <small>{t("已安装", "Installed")} · {size(pack.total)}</small>}
      {downloading && <small role="status">{phase} · {progress}</small>}
      {!downloading && resume && <small>{t("已保留 ", "Saved ")}{size(pack.received)} · {progress}</small>}
    </div>
    {pack && !error && <p>{ready ? t("在「发现」选「本机翻译」后按 T 使用此语言包。", "Choose On device in Discover and press T to use this pack.")
      : downloading ? t("可暂停后继续，下载进度保存在本机。", "You can pause and resume. Progress is saved locally.")
      : pack?.reusable ? t("可复用 Firefox 翻译文件 ", "Compatible Firefox files found · ") + size(pack.reusable) +
          (remaining ? t("，只下载缺失部分。", ". Only missing files will be downloaded.") : t("，无需联网。", ". No network required."))
      : t("优先复用 Firefox 翻译文件，缺少的部分从 Mozilla 下载。翻译不消耗 API 额度。", "Reuse Firefox files and download only missing data from Mozilla. No API charges.")}</p>}
    {settings && ready && !error && !confirm && <TranslationTrial en={en} refresh={refresh}/>}
    {error && <p role="alert">{t("操作未完成，请稍后重试。", "Could not complete the action. Retry shortly.")}</p>}
    {failure && <p role="alert">{failure}</p>}
    {pack?.state === "invalid" && <p role="alert">{t("语言包已损坏，请重新安装。", "Damaged language pack. Reinstall to repair.")}</p>}
    {pack && !ready && !downloading && !canInstall && !pending && <p>{t("本机文件不全，请开启联网后继续。", "Some files are missing. Enable web access to continue.")}</p>}
    <div className="discover-bar">
      {error ? <button className="v2-btn-pill" onClick={() => void refresh("check")}>{t("重新检查", "Check again")}</button>
        : downloading ? <button disabled={pending} className="v2-btn-pill" onClick={() => void refresh("cancel")}>{t("暂停", "Pause")}</button>
        : !pack || (pending && !ready) ? <span role="status">{t("正在检查…", "Checking…")}</span>
        : !ready && <button disabled={!canInstall} className="v2-btn-pill primary" onClick={() => void refresh(remaining ? "install" : "import")}>{action}</button>}
      {!error && !downloading && (clear || resume) && (confirm ? <>
        <button disabled={pending} className="v2-btn-pill" onClick={() => { setConfirm(false); void refresh("remove"); }}>
          {clear ? t("确认移除语言包", "Confirm removal") : t("确认清除进度", "Discard saved progress")}</button>
        <button className="v2-ghost-pill" onClick={() => setConfirm(false)}>{t("取消", "Cancel")}</button>
      </> : <button disabled={pending} className="v2-ghost-pill" onClick={() => setConfirm(true)}>
        {clear ? t("移除语言包", "Remove pack") : t("清除进度", "Discard progress")}</button>)}
    </div>
  </section>;
}
