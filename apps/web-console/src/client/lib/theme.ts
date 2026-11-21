/**
 * 暖白 / 深墨双主题。
 *
 * 只持久化非敏感的主题偏好；未手动选择时跟随系统 `prefers-color-scheme`。
 * 主题通过 `<html data-theme>` 与 CSS 变量切换，不写内联样式（严格 CSP）。
 */
export type Theme = "light" | "dark";

const THEME_KEY = "savalet.theme";

function systemTheme(): Theme {
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

/** 读取初始主题：优先用户上次选择，否则跟随系统。 */
export function resolveInitialTheme(): Theme {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    /* 禁用 localStorage 时直接跟随系统。 */
  }
  return systemTheme();
}

/** 应用主题；`persist` 为 true 时记录用户选择。 */
export function applyTheme(theme: Theme, persist: boolean): void {
  document.documentElement.dataset.theme = theme;
  if (!persist) return;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* 偏好保存失败不影响当前主题。 */
  }
}
