import { useCallback, useEffect, useRef, useState } from "react";
import type { TranslationPackAction, TranslationPackStatus } from "@savalet/contracts/discovery";
import { translationPack } from "../lib/api.ts";

const changed = "savalet-translation-pack";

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

export function TranslationPack({ en, controller }: {
  en: boolean; controller: ReturnType<typeof useTranslationPack>;
}) {
  const { pack, pending, error, refresh } = controller;
  const [confirm, setConfirm] = useState(false);
  const t = (zh: string, english: string) => en ? english : zh;
  const ready = pack?.state === "ready";
  const downloading = pack?.state === "downloading";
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
    <p>{ready ? t("按 T 翻译当前条目或查看原文。离线译文仅供速读，术语请核对原文。", "Press T to translate or show the original. Check technical terms against the source.")
      : downloading ? t("可暂停后继续，下载进度保存在本机。", "You can pause and resume. Progress is saved locally.")
      : pack?.reusable ? t("可复用 Firefox 翻译文件 ", "Compatible Firefox files found · ") + size(pack.reusable) +
          (remaining ? t("，只下载缺失部分。", ". Only missing files will be downloaded.") : t("，无需联网。", ". No network required."))
      : t("优先复用 Firefox 翻译文件，缺少的部分从 Mozilla 下载。翻译不消耗 API 额度。", "Reuse Firefox files and download only missing data from Mozilla. No API charges.")}</p>
    {error && <p role="alert">{t("操作未完成，请稍后重试。", "Could not complete the action. Retry shortly.")}</p>}
    {failure && <p role="alert">{failure}</p>}
    {pack?.state === "invalid" && <p role="alert">{t("语言包已损坏，请重新安装。", "Damaged language pack. Reinstall to repair.")}</p>}
    {pack && !ready && !downloading && !canInstall && !pending && <p>{t("本机文件不全，请开启联网后继续。", "Some files are missing. Enable web access to continue.")}</p>}
    <div className="discover-bar">
      {error ? <button className="v2-btn-pill" onClick={() => void refresh("check")}>{t("重新检查", "Check again")}</button>
        : downloading ? <button disabled={pending} className="v2-btn-pill" onClick={() => void refresh("cancel")}>{t("暂停", "Pause")}</button>
        : !pack || (pending && !ready) ? <span role="status">{t("正在检查…", "Checking…")}</span>
        : !ready && <button disabled={!canInstall} className="v2-btn-pill primary" onClick={() => void refresh(remaining ? "install" : "import")}>{action}</button>}
      {!downloading && (clear || resume) && (confirm ? <>
        <button disabled={pending} className="v2-btn-pill" onClick={() => { setConfirm(false); void refresh("remove"); }}>
          {clear ? t("确认移除语言包", "Confirm removal") : t("确认清除进度", "Discard saved progress")}</button>
        <button className="v2-ghost-pill" onClick={() => setConfirm(false)}>{t("取消", "Cancel")}</button>
      </> : <button disabled={pending} className="v2-ghost-pill" onClick={() => setConfirm(true)}>
        {clear ? t("移除语言包", "Remove pack") : t("清除进度", "Discard progress")}</button>)}
    </div>
  </section>;
}