/**
 * 前端交互与 Harness 个性化偏好存储（仅非敏感显示/快捷键偏好，零内联样式兼容严格 CSP）。
 */

export type SendKeyMode = "enter" | "ctrl_enter";
export type CodeFontScale = "compact" | "normal" | "relaxed";
export type MotionPref = "system" | "reduced";

export interface UiPreferences {
  /** 输入框发送快捷键：enter（Enter 发送 / Shift+Enter 换行）或 ctrl_enter（Ctrl/Cmd+Enter 发送）。 */
  send_key: SendKeyMode;
  /** 回复完成后是否默认展开「执行轨迹 / 思考过程」面板。 */
  auto_expand_trace: boolean;
  /** 打开页面时是否默认开启「证据引用辅助线」。 */
  default_citation_guides: boolean;
  /** 回复完成时，若窗口在后台则发送无正文的系统提醒。 */
  notify_on_complete: boolean;
  /** 代码块与等宽文本密度。 */
  code_font_scale: CodeFontScale;
  /** 界面过渡动效偏好（跟随系统 | 精简动效）。 */
  motion_pref: MotionPref;
}

export const UI_PREFS_STORAGE_KEY = "savalet.ui_prefs.v1";

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  send_key: "enter",
  auto_expand_trace: false,
  default_citation_guides: false,
  notify_on_complete: false,
  code_font_scale: "normal",
  motion_pref: "system",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeUiPreferences(raw: unknown): UiPreferences {
  if (!isRecord(raw)) return { ...DEFAULT_UI_PREFERENCES };
  return {
    send_key: raw.send_key === "ctrl_enter" ? "ctrl_enter" : "enter",
    auto_expand_trace: raw.auto_expand_trace === true,
    default_citation_guides:
      typeof raw.default_citation_guides === "boolean"
        ? raw.default_citation_guides
        : DEFAULT_UI_PREFERENCES.default_citation_guides,
    notify_on_complete: raw.notify_on_complete === true,
    code_font_scale:
      raw.code_font_scale === "compact" || raw.code_font_scale === "relaxed"
        ? raw.code_font_scale
        : "normal",
    motion_pref: raw.motion_pref === "reduced" ? "reduced" : "system",
  };
}

/** One send rule for both composers. Key 229 covers IME commit in WebKit. */
export function isSendKey(
  event: Pick<KeyboardEvent, "key" | "keyCode" | "isComposing" | "ctrlKey" | "metaKey" | "shiftKey">,
  mode: SendKeyMode,
): boolean {
  if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return false;
  return mode === "ctrl_enter" ? event.ctrlKey || event.metaKey : !event.shiftKey;
}

export function readUiPreferences(): UiPreferences {
  try {
    const raw = localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_UI_PREFERENCES };
    return normalizeUiPreferences(JSON.parse(raw) as unknown);
  } catch {
    return { ...DEFAULT_UI_PREFERENCES };
  }
}

export function writeUiPreferences(prefs: UiPreferences): boolean {
  try {
    localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

/** 将与样式相关的偏好同步到 `<html>` 的 `data-*` 属性（不写任何内联 style）。 */
export function applyUiPreferencesToDom(prefs: UiPreferences): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.codeFont = prefs.code_font_scale;
  document.documentElement.dataset.motion = prefs.motion_pref;
}
