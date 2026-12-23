/**
 * 外观、字号与语言偏好管理（G5）。
 *
 * 只持久化非敏感的界面显示偏好（深色 / 浅色 / 跟随系统、界面字号、界面语言）；
 * 通过 `<html data-theme data-font>` 与 CSS 变量切换，不写内联样式（严格 CSP）。
 */
import type { FontScale } from "@savalet/contracts/desktop-shell";

export type Theme = "light" | "dark";
export type ThemeMode = "system" | "light" | "dark";
export type { FontScale };
export type UiLanguage = "zh" | "en";

const THEME_KEY = "savalet.theme";
export const FONT_KEY = "savalet.font";
const LANG_KEY = "savalet.lang";

export function systemTheme(): Theme {
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

/** 读取已保存的主题模式；缺省跟随系统（`system`）。 */
export function resolveInitialThemeMode(): ThemeMode {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "light" || stored === "dark" || stored === "system") return stored;
  } catch {
    /* 禁用 localStorage 时直接跟随系统。 */
  }
  return "system";
}

/** 将主题模式解析为实际渲染的亮/暗色。 */
export function effectiveTheme(mode: ThemeMode): Theme {
  return mode === "system" ? systemTheme() : mode;
}

/** 兼容旧调用：返回初始生效主题。 */
export function resolveInitialTheme(): Theme {
  return effectiveTheme(resolveInitialThemeMode());
}

/** 同步浏览器标签页图标以匹配当前生效明暗主题（严格 CSP，仅切换静态同源路径）。 */
function syncFaviconTheme(resolved: Theme): void {
  try {
    const link = document.getElementById("savalet-favicon");
    if (link instanceof HTMLLinkElement) {
      const targetHref = resolved === "dark" ? "/favicon-dark.svg" : "/favicon.svg";
      if (link.getAttribute("href") !== targetHref) {
        link.setAttribute("href", targetHref);
      }
    }
  } catch {
    /* 非浏览器测试环境忽略。 */
  }
}

/** 应用主题模式并可选持久化。 */
export function applyThemeMode(mode: ThemeMode, persist: boolean): Theme {
  const resolved = effectiveTheme(mode);
  document.documentElement.dataset.theme = resolved;
  syncFaviconTheme(resolved);
  if (persist) {
    try {
      localStorage.setItem(THEME_KEY, mode);
    } catch {
      /* 偏好保存失败不影响当前主题。 */
    }
  }
  return resolved;
}

/** 兼容旧调用：应用具体亮/暗主题。 */
export function applyTheme(theme: Theme, persist: boolean): void {
  applyThemeMode(theme, persist);
}

/** 订阅系统深浅色变更（仅在 `system` 模式下刷新渲染主题）。 */
export function subscribeSystemTheme(onChange: (theme: Theme) => void): () => void {
  try {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (event: MediaQueryListEvent) => {
      onChange(event.matches ? "dark" : "light");
    };
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  } catch {
    return () => {};
  }
}

export function resolveInitialFontScale(): FontScale {
  try {
    const stored = localStorage.getItem(FONT_KEY);
    if (stored === "sm" || stored === "md" || stored === "lg" || stored === "xl") return stored;
  } catch {
    /* ignore */
  }
  return "md";
}

export function applyFontScale(scale: FontScale, persist: boolean): boolean {
  if (persist) {
    try {
      localStorage.setItem(FONT_KEY, scale);
      if (localStorage.getItem(FONT_KEY) !== scale) return false;
    } catch {
      return false;
    }
  }
  document.documentElement.dataset.font = scale;
  return true;
}

export function resolveInitialLanguage(): UiLanguage {
  try {
    const stored = localStorage.getItem(LANG_KEY);
    if (stored === "zh" || stored === "en") return stored;
  } catch {
    /* ignore */
  }
  return "zh";
}

export function applyLanguage(lang: UiLanguage, persist: boolean): void {
  document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
  if (!persist) return;
  try {
    localStorage.setItem(LANG_KEY, lang);
  } catch {
    /* ignore */
  }
}
