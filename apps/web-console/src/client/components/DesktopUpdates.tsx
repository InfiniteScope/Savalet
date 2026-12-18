import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, desktopUpdate } from "../lib/api.ts";
import type { UpdateAction, UpdateMode, UpdateState } from "../lib/api.ts";

export function useDesktopUpdates(enabled: boolean) {
  const [state, setState] = useState<UpdateState>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const run = useCallback(async (action: UpdateAction) => {
    if (!enabled || running.current) return;
    running.current = true;
    if (action !== "status") setPending(true);
    try {
      setState(await desktopUpdate(action));
      setError("");
    } catch (err) {
      setError(err instanceof ApiError && err.status === 409 ? err.detail || err.code : "unavailable");
    } finally {
      running.current = false;
      setPending(false);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      setState(undefined);
      return;
    }
    void run("auto");
    const timer = window.setInterval(() => void run("auto"), 86400000);
    return () => window.clearInterval(timer);
  }, [enabled, run]);
  useEffect(() => {
    if (!enabled || !state || !["checking", "downloading", "installing"].includes(state.phase)) return;
    const timer = window.setInterval(() => void run("status"), error ? 4000 : 700);
    return () => window.clearInterval(timer);
  }, [enabled, state?.phase, run, error]);
  return { state, pending, error, run };
}

export type UpdateController = ReturnType<typeof useDesktopUpdates>;

export function DesktopUpdates({ updates, en }: { updates: UpdateController; en: boolean }) {
  const { state, pending, error, run } = updates;
  const [confirm, setConfirm] = useState(false);
  const tr = (zh: string, english: string) => en ? english : zh;
  if (!state && !error) return null;
  const phase = state?.phase ?? "idle";
  const modes: [UpdateMode, string][] = [
    ["manual", tr("手动", "Manual")], ["check", tr("自动检查", "Auto-check")], ["download", tr("自动下载", "Auto-download")],
  ];
  const busy = pending || ["checking", "downloading", "installing"].includes(phase);
  const download = phase === "available";
  const ready = phase === "ready";
  const mb = (value: number) => (value / 1048576).toFixed(1);
  const info = {
    idle: tr("可手动检查新版本", "Check for a new version"),
    disabled: tr("开发版或当前平台不支持应用内更新", "Updates unavailable for this build"),
    checking: tr("正在检查更新…", "Checking for updates…"),
    current: tr("已是最新版本", "Up to date"),
    available: tr("发现新版本", "Update available"),
    downloading: tr("正在下载", "Downloading") + " " + mb(state?.received ?? 0) + (state?.total ? " / " + mb(state.total) : "") + " MB",
    ready: tr("签名已验证，可以安装", "Signature verified. Ready to install"),
    installing: tr("正在启动安装程序…", "Starting installer…"),
    check_failed: tr("未能获取更新，请检查网络或稍后重试", "Unable to reach the release feed. Try again later."),
    download_failed: tr("下载或签名校验失败，未安装更新", "Download or signature check failed. Nothing installed."),
  };
  return <section className="v2-update-panel" data-setting="updates" aria-label={tr("版本更新", "Updates")}>
    <div className="v2-setting-row">
      <div className="v2-setting-info">
        <span className="v2-setting-label">{tr("桌面版", "Desktop")} {state?.version}{state?.next && " → " + state.next}</span>
        <span className="v2-setting-desc" role="status">{error === "unavailable" ? tr("暂时无法连接桌面程序", "Desktop unavailable") : error || info[phase]}</span>
        {phase === "downloading" && <progress max={state?.total ?? 1} value={state?.total ? state.received : undefined} />}
      </div>
      {phase !== "disabled" && <button type="button" className="v2-btn-pill compact" disabled={busy}
        onClick={() => ready ? setConfirm(true) : void run(download ? "download" : "check")}>
        {ready ? tr("安装并重启", "Install and restart") : download ? tr("下载更新", "Download") : tr("检查更新", "Check for updates")}
      </button>}
    </div>
    {ready && confirm && <div className="v2-setting-row">
      <span className="v2-setting-desc">{tr("安装会关闭 Savalet，请先保存工作并结束终端会话。", "Save your work and close terminal sessions first.")}</span>
      <div className="v2-btn-row">
        <button type="button" className="v2-btn-pill compact" onClick={() => setConfirm(false)}>{tr("稍后", "Later")}</button>
        <button type="button" className="v2-btn-pill compact" disabled={pending} onClick={() => { setConfirm(false); void run("install"); }}>{tr("确认安装", "Confirm install")}</button>
      </div>
    </div>}
    {state?.notes && <details><summary>{tr("新版内容", "Release notes")}</summary><p>{state.notes}</p></details>}
    {state && phase !== "disabled" && <div className="v2-setting-row">
      <div className="v2-setting-info">
        <span className="v2-setting-label">{tr("更新方式", "Update preference")}</span>
        <span className="v2-setting-desc">{tr("自动模式会在启动时及每天访问 GitHub，安装前需确认。", "Automatic modes contact GitHub on launch and daily. Installation requires confirmation.")}</span>
      </div>
      <div className="v2-seg-pills" role="group" aria-label={tr("更新方式", "Update preference")}>
        {modes.map(([mode, label]) => <button key={mode} type="button" disabled={pending} aria-pressed={state.mode === mode}
          className={state.mode === mode ? "v2-seg-pill active" : "v2-seg-pill"} onClick={() => void run(`mode-${mode}`)}>{label}</button>)}
      </div>
    </div>}
  </section>;
}
