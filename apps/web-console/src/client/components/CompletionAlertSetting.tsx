import { useEffect, useRef, useState } from "react";
import { t } from "../lib/i18n.ts";
import { alertFeedback, completionAlert, testAlertFeedback } from "../lib/completion-alert.ts";
import type { NotificationStyle } from "@savalet/contracts/desktop-shell";
import type { UiLanguage } from "../lib/theme.ts";
import type { UiPreferences } from "../lib/ui-prefs.ts";
import type { DesktopController } from "./DesktopShell.tsx";

interface Props {
  language: UiLanguage;
  shell: DesktopController;
  enabled: boolean;
  save: (patch: Partial<UiPreferences>) => boolean;
}

export function CompletionAlertSetting({ language, shell, enabled: localEnabled, save }: Props) {
  const desktop = shell.active;
  const nativeValue = desktop ? shell.state?.notify_on_complete : undefined;
  const enabled = nativeValue ?? localEnabled;
  const style = desktop ? shell.state?.notification_style : null;
  const waiting = desktop && (!shell.state || shell.failed);
  const en = language === "en";
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [permission, setPermission] = useState(() => permissionNow());
  const revision = useRef(0);
  const pending = useRef(false);
  function permissionNow() {
    return "Notification" in window ? Notification.permission : "unavailable";
  }
  useEffect(() => {
    const refresh = () => setPermission(permissionNow());
    window.addEventListener("focus", refresh);
    return () => {
      revision.current++;
      window.removeEventListener("focus", refresh);
    };
  }, []);

  async function apply(action: "test" | "toggle" | NotificationStyle) {
    if (pending.current) return;
    pending.current = true;
    const id = ++revision.current;
    setBusy(true);
    setStatus("");
    try {
      if (action === "test") {
        const result = await completionAlert(desktop, en, "test");
        if (revision.current !== id) return;
        setStatus(testAlertFeedback(result, desktop, en, !!style));
        return;
      }
      if (action !== "toggle") {
        try {
          await shell.send({ action: "preferences", notification_style: action });
          if (revision.current === id) setStatus(en ? "Alert style saved." : "提醒方式已保存。");
        } catch {
          if (revision.current === id) setStatus(en
            ? "Could not save. Select the style again to retry." : "保存失败，请重新选择提醒方式。");
        }
        return;
      }
      if (!enabled && !desktop) {
        const initial = permissionNow();
        const result = initial === "default" ? await Notification.requestPermission() : initial;
        if (revision.current !== id) return;
        if (result !== "granted") {
          setStatus(result === "default"
            ? en ? "Permission not granted. Alerts remain off." : "未授予通知权限，提醒保持关闭。"
            : alertFeedback(result === "denied" ? "blocked" : "unavailable", false, en));
          return;
        }
      }
      if (nativeValue !== undefined) {
        try {
          await shell.send({ action: "preferences", notify_on_complete: !enabled });
        } catch {
          if (revision.current === id) setStatus(en
            ? "Could not save. Check desktop permissions and retry."
            : "保存失败，请检查桌面应用权限后重试。");
          return;
        }
        if (revision.current !== id) return;
      } else if (!save({ notify_on_complete: !enabled })) {
        setStatus(en ? "Could not save. Allow local storage and retry." : "保存失败，请允许本地存储后重试。");
        return;
      }
      setStatus(enabled ? (en ? "Alerts off" : "已关闭提醒") : (en ? "Alerts on" : "已开启提醒"));
    } catch {
      if (revision.current === id) setStatus(alertFeedback("unavailable", desktop, en));
    } finally {
      if (revision.current === id) {
        pending.current = false;
        setPermission(permissionNow());
        setBusy(false);
      }
    }
  }

  const badge = desktop ? t(language, "settings.general.notifyDesktop")
    : permission === "granted" ? t(language, "settings.general.notifyGranted")
    : permission === "denied" ? t(language, "settings.general.notifyDenied")
    : permission === "unavailable" ? (en ? "Unavailable" : "不可用") : "";
  return (
    <div className="v2-setting-row" data-setting="notify" data-settings-draft={busy ? "saving" : undefined}>
      <div className="v2-setting-info">
        <span className="v2-setting-label">
          {t(language, "settings.general.notify")}
          {badge && <span className="v2-setting-badge">{badge}</span>}
        </span>
        <span className="v2-setting-desc">{t(language, "settings.general.notifyHint")}</span>
        {waiting && <span className="v2-setting-desc" role="status">{shell.failed
          ? en ? "Reconnect desktop controls and try again." : "请重新连接桌面服务后重试。"
          : en ? "Reading desktop settings…" : "正在读取桌面设置…"}</span>}
        {enabled && !waiting && <div className="completion-alert-actions">
          {style && <div className="v2-seg-pills" role="group" aria-label={en ? "Alert style" : "提醒方式"}>
            {(["system", "popup"] as const).map(value => (
              <button key={value} type="button" aria-pressed={style === value} disabled={busy}
                className={style === value ? "v2-seg-pill active" : "v2-seg-pill"}
                onClick={() => { if (style !== value) void apply(value); }}>
                {value === "system" ? en ? "System notification" : "系统通知" : en ? "Savalet popup" : "Savalet 浮窗"}
              </button>
            ))}
          </div>}
          <button className="v2-btn-pill compact" type="button" disabled={busy}
            onClick={() => void apply("test")}>{en ? "Send test alert" : "发送测试提醒"}</button>
        </div>}
        {enabled && style === "popup" && !waiting && <span className="v2-setting-desc">
          {en ? "A brief popup appears in the bottom right. Click it to return to Savalet."
            : "屏幕右下角会短暂显示提醒，点击即可回到 Savalet。"}
        </span>}
        {(status || busy) && <span className="v2-setting-desc" role="status">
          {busy ? (en ? "Please wait…" : "处理中…") : status}
        </span>}
      </div>
      <button type="button" role="switch" aria-label={t(language, "settings.general.notify")}
        aria-checked={enabled} className={enabled ? "v2-switch on" : "v2-switch"}
        disabled={busy || waiting} onClick={() => void apply("toggle")}>
        <span className="v2-switch-thumb" />
      </button>
    </div>
  );
}
