import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, desktopUpdate, fetchDesktopDownloads } from "../lib/api.ts";
import type { DesktopBuilds, UpdateAction, UpdateMode, UpdateState } from "../lib/api.ts";
import {
  bridgeRetryDelay, canRetryDownload, installerLink, manualDownload, nextAutoCheck,
  RELEASES_URL, resolveUpdate, resumeAutoChecks, RETRY_INTERVAL, updateMessage,
} from "../lib/desktop-updates.ts";
import { ArrowOutIcon, CheckIcon, CopyIcon, DownloadIcon, RefreshIcon } from "./icons.tsx";

export function useDesktopUpdates(enabled: boolean) {
  const [state, setState] = useState<UpdateState>();
  const [error, setError] = useState("");
  const [actionPending, setActionPending] = useState<UpdateAction>();
  const [retries, setRetries] = useState(0);
  const [bridgeAttempts, setBridgeAttempts] = useState(0);
  const running = useRef(false);
  const snapshot = useRef<UpdateState | undefined>(undefined);
  const previousMode = useRef<UpdateMode | undefined>(undefined);
  const run = useCallback(async (action: UpdateAction) => {
    if (!enabled || running.current) return;
    running.current = true;
    if (action !== "status") setActionPending(action);
    try {
      const raw = await desktopUpdate(action);
      const result = await resolveUpdate(raw, action, snapshot.current,
        navigator.platform || navigator.userAgent, fetchDesktopDownloads);
      snapshot.current = result;
      setState(result);
      setBridgeAttempts(0);
      if (action === "check" || result.mode === "manual" || !["checking", "check_failed"].includes(result.phase)) {
        setRetries(0);
      }
      setError("");
      return result;
    } catch (err) {
      setError(err instanceof ApiError && err.status === 409 ? err.detail || err.code : "unavailable");
    } finally {
      running.current = false;
      setActionPending(undefined);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      snapshot.current = undefined;
      setState(undefined);
      setRetries(0);
      setBridgeAttempts(0);
      setError("");
      return;
    }
    void run("auto");
  }, [enabled, run]);
  useEffect(() => {
    const resume = resumeAutoChecks(previousMode.current, state);
    previousMode.current = state?.mode;
    if (enabled && resume) void run("auto");
  }, [enabled, run, state?.mode, state?.phase]);
  useEffect(() => {
    // A cold desktop bridge may not have returned the first snapshot yet.
    // The native auto action checks the saved mode before contacting GitHub.
    if (!enabled || actionPending || error !== "unavailable") return;
    const delay = bridgeRetryDelay(state, bridgeAttempts);
    if (!delay) return;
    const timer = window.setTimeout(() => {
      setBridgeAttempts(count => count + 1);
      void run("auto");
    }, delay);
    return () => window.clearTimeout(timer);
  }, [enabled, run, state?.mode, state?.phase, actionPending, error, bridgeAttempts]);
  useEffect(() => {
    if (!enabled || !state) return;
    const interval = nextAutoCheck(state, retries);
    if (!interval) return;
    const retry = interval === RETRY_INTERVAL;
    const timer = window.setInterval(() => {
      if (running.current) return;
      setRetries(count => retry ? count + 1 : 0);
      void run("auto");
    }, interval);
    // An early online event can return the same snapshot during the host's cooldown.
    // Keep the existing timer and budget unless a check actually started.
    const online = async () => {
      if ((await run("auto"))?.phase === "checking") setRetries(count => count + 1);
    };
    if (retry) window.addEventListener("online", online, { once: true });
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("online", online);
    };
  }, [enabled, run, state?.mode, state?.phase, retries]);
  useEffect(() => {
    if (!enabled || !state || !["checking", "downloading", "saving", "installing"].includes(state.phase)) return;
    const timer = window.setInterval(() => void run("status"), error ? 4000 : 700);
    return () => window.clearInterval(timer);
  }, [enabled, state?.phase, run, error]);
  return { state, pending: !!actionPending, checking: actionPending === "check" || actionPending === "auto", error, run };
}

export type UpdateController = ReturnType<typeof useDesktopUpdates>;

function ManualDownloads({ en, state, installer, setBuilds }: {
  en: boolean; state?: UpdateState; installer: ReturnType<typeof installerLink>;
  setBuilds: (builds: DesktopBuilds) => void;
}) {
  const tr = (zh: string, english: string) => en ? english : zh;
  const platform = state?.platform || navigator.platform || navigator.userAgent;
  const { url, hint } = manualDownload(platform, en);
  const [refresh, setRefresh] = useState<"loading" | "failed" | "done">();
  const [copy, setCopy] = useState<"done" | "manual">();
  useEffect(() => { setCopy(undefined); }, [installer?.url]);
  useEffect(() => {
    if (copy !== "done") return;
    const timer = window.setTimeout(() => setCopy(undefined), 2000);
    return () => window.clearTimeout(timer);
  }, [copy]);
  async function copyUrl() {
    if (!installer) return;
    try {
      await navigator.clipboard.writeText(installer.url);
      setCopy("done");
    } catch {
      setCopy("manual");
    }
  }
  async function refreshLinks() {
    setRefresh("loading");
    try {
      const list = await fetchDesktopDownloads();
      const link = installerLink(state, platform, list);
      if (!link || list[link.target]?.version !== link.version) {
        setRefresh("failed");
        return;
      }
      setBuilds(list);
      setRefresh("done");
    } catch {
      setRefresh("failed");
    }
  }

  return <div className="v2-setting-row v2-update-download">
    <div className="v2-update-files">
      <div className="v2-btn-row">
        <span className="v2-setting-label">{tr("手动下载", "Manual download")}</span>
        {installer && <span className="v2-setting-desc">
          {installer.label} · {installer.current ? tr("当前版本", "Installed version")
            : installer.preview ? tr("预发布版", "Pre-release") : tr("可用版本", "Available version")}
        </span>}
      </div>
      {installer && <div className="v2-btn-row">
        <a className="v2-btn-pill compact v2-update-installer" href={installer.url}
          target="_blank" rel="noopener noreferrer" title={installer.url}>
          <DownloadIcon width={15} height={15}/>{installer.filename}
        </a>
        <button type="button" className="v2-btn-pill compact" onClick={() => void copyUrl()} aria-live="polite">
          {copy === "done" ? <><CheckIcon width={14} height={14}/>{tr("已复制", "Copied")}</>
            : <><CopyIcon width={14} height={14}/>{tr("复制下载链接", "Copy download link")}</>}
        </button>
      </div>}
      {copy === "manual" && installer && <label className="v2-setting-desc" role="status">
        {tr("无法访问剪贴板，请选中并复制下载链接。", "Select and copy the download link.")}
        <input readOnly value={installer.url} onFocus={event => event.currentTarget.select()} />
      </label>}
      <span className="v2-setting-desc" role="status">
        {refresh === "failed" ? tr("未能刷新链接，请到发布页核对最新版本。", "Could not refresh links. Check GitHub Releases for updates.")
          : !installer ? hint
          : state?.issue === "signature" ? tr("请重新下载，对照同版本 SHA256SUMS 核对文件后再安装。", "Download a fresh copy and verify it against SHA256SUMS before installing.")
          : refresh === "done" ? tr("已核对官网目录。点击文件名直接下载。", "Checked the website catalog. Select the file to download.")
          : tr("点击文件名直接下载。刷新链接可查看官网已发布的新版本。", "Select the file to download. Refresh links to check for newer releases.")}
      </span>
      <div className="v2-btn-row v2-update-links">
        <button type="button" disabled={refresh === "loading"} onClick={() => void refreshLinks()}>
          <RefreshIcon width={13} height={13}/>{refresh === "loading" ? tr("正在刷新…", "Refreshing…") : tr("刷新下载链接", "Refresh download links")}
        </button>
        {installer && <a href={installer.checksums} target="_blank" rel="noopener noreferrer">SHA256SUMS</a>}
        <a href={url} target="_blank" rel="noopener noreferrer">{tr("官网下载页", "Downloads")} <ArrowOutIcon width={13} height={13}/></a>
        <a href={RELEASES_URL} target="_blank" rel="noopener noreferrer">{tr("GitHub 发布页", "GitHub Releases")} <ArrowOutIcon width={13} height={13}/></a>
      </div>
    </div>
  </div>;
}

export function DesktopUpdates({ updates, en }: { updates: UpdateController; en: boolean }) {
  const { state, pending, checking, error, run } = updates;
  const [confirm, setConfirm] = useState(false);
  const [builds, setBuilds] = useState<DesktopBuilds>();
  const installer = installerLink(state, navigator.platform || navigator.userAgent, builds);
  const tr = (zh: string, english: string) => en ? english : zh;
  const phase = checking ? "checking" : state?.phase ?? "idle";
  const canDownload = state?.can_download ?? (state?.installable !== false && phase !== "disabled");
  const canInstall = state?.installable !== false && canDownload;
  const modes: [UpdateMode, string][] = [
    ["manual", tr("手动", "Manual")], ["check", tr("自动检查", "Auto-check")],
  ];
  if (canDownload) modes.push(["download", tr("自动下载", "Auto-download")]);
  const busy = pending || ["checking", "downloading", "saving", "installing"].includes(phase);
  const download = canDownload && phase === "available";
  const retry = state && !checking && canRetryDownload(state);
  const ready = canDownload && phase === "ready";
  const showCandidate = !error && (retry || ["available", "downloading", "ready", "saving", "saved", "installing"].includes(phase));
  const info = checking ? tr("正在检查更新…", "Checking for updates…")
    : error === "unavailable" ? tr("暂时无法连接桌面程序", "Desktop unavailable")
    : error || (state ? updateMessage(state, en, installer) : tr("正在读取更新状态…", "Loading update status…"));
  return <section className="v2-update-panel" data-setting="updates" aria-label={tr("版本更新", "Updates")}>
    <div className="v2-setting-row">
      <div className="v2-setting-info">
        <span className="v2-setting-label">{tr("桌面版", "Desktop")} {state?.version}{showCandidate && state?.next && " → " + state.next}</span>
        <span className="v2-setting-desc" role="status">{info}</span>
        {phase === "downloading" && <progress max={state?.total ?? 1} value={state?.total ? state.received : undefined} />}
      </div>
      <div className="v2-btn-row">
        {retry && <button type="button" className="v2-btn-pill compact" disabled={busy} onClick={() => void run("download")}>
          {tr("重新下载", "Retry download")}
        </button>}
        <button type="button" className="v2-btn-pill compact" disabled={busy}
          onClick={() => ready && canInstall ? setConfirm(true) : void run(ready ? "save" : download ? "download" : "check")}>
          {ready ? canInstall ? tr("安装并重启", "Install and restart") : tr("保存安装包", "Save installer")
            : download ? tr("下载更新", "Download") : tr("检查更新", "Check for updates")}
        </button>
      </div>
    </div>
    {ready && canInstall && confirm && <div className="v2-setting-row">
      <span className="v2-setting-desc">{tr("安装会关闭 Savalet，请先保存工作并结束终端会话。", "Save your work and close terminal sessions first.")}</span>
      <div className="v2-btn-row">
        <button type="button" className="v2-btn-pill compact" onClick={() => setConfirm(false)}>{tr("稍后", "Later")}</button>
        <button type="button" className="v2-btn-pill compact" disabled={pending} onClick={() => { setConfirm(false); void run("install"); }}>{tr("确认安装", "Confirm install")}</button>
      </div>
    </div>}
    {showCandidate && state?.notes && <details><summary>{tr("新版内容", "Release notes")}</summary><p>{state.notes}</p></details>}
    {state && <div className="v2-setting-row">
      <div className="v2-setting-info">
        <span className="v2-setting-label">{tr("更新方式", "Update preference")}</span>
        <span className="v2-setting-desc">{state.mode === "manual"
          ? tr("仅在点击检查更新时查询新版本。", "Check only when you select Check for updates.")
          : !canDownload ? tr("启动时和每天检查官网，有新版本时可在下方下载。", "Check the website at launch and daily. Download updates below.")
          : !canInstall ? tr("启动时和每天检查更新。开发版可保存已验签的安装包。", "Check at launch and daily. Development builds can save verified installers.")
          : tr("启动时和每天检查更新，安装前需确认。", "Check at launch and daily. Installation requires confirmation.")}</span>
      </div>
      <div className="v2-seg-pills" role="group" aria-label={tr("更新方式", "Update preference")}>
        {modes.map(([mode, label]) => <button key={mode} type="button" disabled={pending} aria-pressed={state.mode === mode}
          className={state.mode === mode ? "v2-seg-pill active" : "v2-seg-pill"} onClick={() => void run(`mode-${mode}`)}>{label}</button>)}
      </div>
    </div>}
    <ManualDownloads en={en} state={state} installer={installer} setBuilds={setBuilds} />
  </section>;
}
