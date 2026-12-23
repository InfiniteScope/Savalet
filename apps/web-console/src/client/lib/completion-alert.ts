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

export function testAlertFeedback(status: AlertDelivery, desktop: boolean, en: boolean, windows: boolean) {
  if (status === "popup") return en
    ? "The Savalet popup opened in the bottom right. It closes automatically."
    : "已在屏幕右下角显示 Savalet 浮窗，几秒后自动关闭。";
  if (status === "quiet") return en
    ? "Windows is pausing interruptions. Leave full screen or presentation mode and try again."
    : "Windows 当前不接受打扰。请退出全屏或演示模式后重试。";
  if (status === "disabled") return en
    ? "Alerts are off. Turn them on and try again." : "提醒已关闭，请开启后重试。";
  if (status === "sent") {
    if (windows) return en
      ? "Sent to Windows. No banner? Select Savalet popup and test again."
      : "已提交给 Windows。没看到横幅？切换到「Savalet 浮窗」再试一次。";
    if (desktop) return en ? "Notification requested from the system." : "已向系统请求显示通知。";
    return en ? "Notification requested from the browser." : "已向浏览器请求显示通知。";
  }
  return alertFeedback(status, desktop, en) || (en ? "Could not confirm delivery. Try again." : "未能确认提醒状态，请重试。");
}
