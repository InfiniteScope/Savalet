import { requestDesktopAttention, type AlertDelivery } from "./api.ts";

// Never put answers or session names on the lock screen. Native visibility is
// checked by the shell: WebView2 can stay "visible" after hiding its parent.
export async function completionAlert(
  desktop: boolean,
  en: boolean,
  target: "main" | "companion" | "test" = "main",
): Promise<AlertDelivery> {
  try {
    if (desktop) return await requestDesktopAttention(target);
    if (target !== "test" && !document.hidden && document.hasFocus()) return "foreground";
    if (!("Notification" in window)) return "unavailable";
    if (Notification.permission !== "granted") return "blocked";
    const body = target === "test"
      ? (en ? "This is a test notification." : "这是一条测试提醒。")
      : (en ? "Your reply is ready." : "回答已完成。");
    const notification = new Notification("Savalet", { body });
    notification.onclick = () => {
      notification.close();
      window.focus();
    };
    return "sent";
  } catch {
    return "unavailable";
  }
}

export function alertFeedback(status: AlertDelivery, desktop: boolean, en: boolean) {
  if (status === "restricted") return en
    ? "Windows restricted this copy. Restart from the installed shortcut or use the desktop dev command."
    : "Windows 限制了当前程序。请从安装版快捷方式重新打开，或使用桌面开发命令启动。";
  if (status === "blocked") return desktop
    ? en ? "Notifications are blocked. Allow them in system settings and try again." : "系统已拦截通知，请在系统设置中允许后重试。"
    : en ? "Allow notifications in your browser’s site settings and try again." : "请在浏览器的网站权限中允许通知后重试。";
  if (status === "unavailable") return desktop
    ? en ? "Could not send a notification. Check your system settings and try again." : "提醒发送失败，请检查系统通知设置后重试。"
    : en ? "Notifications are unavailable. Check site permissions and try again." : "无法发送通知，请检查网站权限后重试。";
  return "";
}
