import { useCallback, useEffect, useRef, useState } from "react";
import type { TranslationPackAction, TranslationPackStatus } from "@savalet/contracts/discovery";
import { translationPack } from "../lib/api.ts";

const changed = "savalet-translation-pack";

export function useTranslationPack() {
  const [pack, setPack] = useState<TranslationPackStatus>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const revision = useRef(0);
  const refresh = useCallback(async (action?: TranslationPackAction) => {
    const request = ++revision.current;
    if (action) setPending(true);
    try {
      const next = await translationPack(action);
      if (request === revision.current) {
        setPack(next);
        setError(false);
      }
      if (action) window.dispatchEvent(new CustomEvent(changed, { detail: revision }));
    } catch {
      if (request === revision.current) setError(true);
    } finally { if (action) setPending(false); }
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
  const size = pack ? Math.round(pack.total / 1e6) + " MB" : "";
  return <section className="translation-pack">
    <div className="discover-bar">
      <strong>{t("英语 → 简体中文", "English → Simplified Chinese")}</strong>
      {ready && <small>{t("已安装", "Installed")} · {size}</small>}
      {downloading && <small role="status">{Math.floor(100 * pack.received / pack.total)}% · {size}</small>}
    </div>
    <p>{ready ? t("按 T 翻译当前条目或查看原文。离线译文仅供速读，术语请核对原文。", "Press T to translate or show the original. Check technical terms against the source.")
      : t("从 Mozilla 下载一次语言包。文字留在本机，不消耗 API 额度。", "Download once from Mozilla. Text stays on device. No API charges.")}</p>
    {error && <p role="alert">{t("操作未完成，请稍后重试。", "Could not complete the action. Retry shortly.")}</p>}
    {pack?.state === "failed" && <p role="alert">{t("下载或校验失败，请检查网络和可用空间。", "Download or verification failed. Check your connection and free space.")}</p>}
    {pack?.state === "invalid" && <p role="alert">{t("语言包已损坏，请重新下载。", "Damaged language pack. Download again.")}</p>}
    {pack && !ready && !pack.can_download && <p>{t("请先在设置中开启联网。", "Enable web access in Settings first.")}</p>}
    <div className="discover-bar">
      {error ? <button className="v2-btn-pill" onClick={() => void refresh()}>{t("重新检查", "Check again")}</button>
        : downloading ? <button disabled={pending} className="v2-btn-pill" onClick={() => void refresh("cancel")}>{t("取消下载", "Cancel download")}</button>
        : !pack ? <span role="status">{t("正在检查…", "Checking…")}</span>
        : !ready && <button disabled={pending || !pack.can_download} className="v2-btn-pill primary"
            onClick={() => void refresh("install")}>{t("下载语言包", "Download pack")} · {size}</button>}
      {(ready || pack?.state === "invalid") && (confirm ? <>
        <button disabled={pending} className="v2-btn-pill" onClick={() => { setConfirm(false); void refresh("remove"); }}>
          {t("确认移除语言包", "Confirm removal")}</button>
        <button className="v2-ghost-pill" onClick={() => setConfirm(false)}>{t("取消", "Cancel")}</button>
      </> : <button disabled={pending} className="v2-ghost-pill" onClick={() => setConfirm(true)}>{t("移除语言包", "Remove pack")}</button>)}
    </div>
  </section>;
}