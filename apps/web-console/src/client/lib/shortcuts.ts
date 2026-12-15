/**
 * 工作台快捷键注册表、组合键标准化/匹配引擎，以及输入框上下键历史消息导航。
 *
 * - 纯函数设计，无 DOM 强依赖，支持 Node 单元测试与跨平台（Windows/Linux/macOS）显示；
 * - 自定义覆盖持久化在服务端 `harness-settings.json`（`shortcuts` 字段），不写入敏感本地存储；
 * - 上下键历史导航仅在光标位于首行（↑）或末行且处于历史浏览态（↓）时触发，绝不干扰多行编辑与输入法组合态。
 */

export type ShortcutActionId =
  | "new_chat"
  | "search_sessions"
  | "focus_composer"
  | "toggle_left_sidebar"
  | "toggle_right_sidebar"
  | "open_settings"
  | "toggle_interaction_mode"
  | "toggle_strict_grounding"
  | "toggle_guide_lines"
  | "toggle_terminal";

export type ShortcutGroupId = "nav" | "modes";

export interface ShortcutDefinition {
  id: ShortcutActionId;
  group: ShortcutGroupId;
  defaultCombo: string;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  ownerOnly?: boolean;
  desktopOnly?: boolean;
}

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  {
    id: "new_chat",
    group: "nav",
    defaultCombo: "Mod+N",
    labelZh: "新建对话",
    labelEn: "New chat",
    descZh: "开启一段全新对话",
    descEn: "Start a fresh conversation",
  },
  {
    id: "search_sessions",
    group: "nav",
    defaultCombo: "Mod+K",
    labelZh: "搜索历史对话",
    labelEn: "Search sessions",
    descZh: "展开左侧栏并聚焦对话搜索框",
    descEn: "Focus the session search bar",
    ownerOnly: true,
  },
  {
    id: "focus_composer",
    group: "nav",
    defaultCombo: "Mod+L",
    labelZh: "聚焦提问输入框",
    labelEn: "Focus composer",
    descZh: "切回对话视图并将光标定位到输入框",
    descEn: "Return to chat and focus the input box",
  },
  {
    id: "toggle_left_sidebar",
    group: "nav",
    defaultCombo: "Mod+B",
    labelZh: "展开 / 收起左侧栏",
    labelEn: "Toggle left sidebar",
    descZh: "快速切换左侧会话与导航栏显隐",
    descEn: "Show or hide the left navigation sidebar",
  },
  {
    id: "toggle_right_sidebar",
    group: "nav",
    defaultCombo: "Mod+\\",
    labelZh: "展开 / 收起右侧栏",
    labelEn: "Toggle right panel",
    descZh: "快速切换右侧知识库与证据栏显隐",
    descEn: "Show or hide the right knowledge & evidence panel",
  },
  {
    id: "open_settings",
    group: "nav",
    defaultCombo: "Mod+,",
    labelZh: "打开设置中心",
    labelEn: "Open settings",
    descZh: "直达统一设置工作台",
    descEn: "Open the settings workspace",
  },
  {
    id: "toggle_interaction_mode",
    group: "modes",
    defaultCombo: "Mod+Shift+M",
    labelZh: "切换 Chat / Work 模式",
    labelEn: "Toggle Chat / Work mode",
    descZh: "在日常对话与工作区任务模式间切换",
    descEn: "Switch between Chat and Work modes",
    ownerOnly: true,
  },
  {
    id: "toggle_strict_grounding",
    group: "modes",
    defaultCombo: "Mod+Shift+K",
    labelZh: "切换「仅限知识库内回答」",
    labelEn: "Toggle KB-only mode",
    descZh: "切换严格依据本地知识库证据作答",
    descEn: "Toggle strict knowledge-base-only grounding",
    ownerOnly: true,
  },
  {
    id: "toggle_guide_lines",
    group: "modes",
    defaultCombo: "Mod+Shift+G",
    labelZh: "切换「证据引用辅助线」",
    labelEn: "Toggle citation guides",
    descZh: "显示或隐藏正文角标与右侧证据源连线",
    descEn: "Show or hide citation guide lines",
  },
  {
    id: "toggle_terminal",
    group: "modes",
    defaultCombo: "Mod+`",
    labelZh: "切换桌面终端面板",
    labelEn: "Toggle terminal dock",
    descZh: "在桌面端快速展开或收起底部集成终端",
    descEn: "Show or hide the integrated desktop terminal",
    ownerOnly: true,
    desktopOnly: true,
  },
];

const ACTION_ID_SET: ReadonlySet<string> = new Set(SHORTCUT_DEFINITIONS.map((d) => d.id));

const RESERVED_COMBOS: ReadonlySet<string> = new Set([
  "Mod+C",
  "Mod+V",
  "Mod+X",
  "Mod+A",
  "Mod+Z",
  "Mod+Y",
  "Mod+Shift+Z",
  "Mod+R",
  "Mod+W",
  "Mod+Q",
]);

const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "Control",
  "Meta",
  "Shift",
  "Alt",
  "AltGraph",
  "OS",
  "Super",
]);

const CODE_TO_KEY: Readonly<Record<string, string>> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Semicolon: ";",
  Quote: "'",
  Space: "Space",
};

const SPECIAL_KEY_ALIASES: Readonly<Record<string, string>> = {
  " ": "Space",
  spacebar: "Space",
  space: "Space",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  arrowup: "ArrowUp",
  up: "ArrowUp",
  arrowdown: "ArrowDown",
  down: "ArrowDown",
  arrowleft: "ArrowLeft",
  left: "ArrowLeft",
  arrowright: "ArrowRight",
  right: "ArrowRight",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  comma: ",",
  period: ".",
  slash: "/",
  backslash: "\\",
  backquote: "`",
};

export interface KeyboardEventLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

function normalizeMainKeyToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower in SPECIAL_KEY_ALIASES) {
    return SPECIAL_KEY_ALIASES[lower]!;
  }
  if (/^f([1-9]|1[0-2])$/i.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  if (/^[a-z]$/i.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  if (/^[0-9]$/.test(trimmed)) {
    return trimmed;
  }
  if (/^[,./\\`\-=[\];']$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/** 将任意组合键字符串规范化为标准形式（顺序：Mod + Alt + Shift + Key）。 */
export function normalizeKeyCombo(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const tokens = trimmed
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (tokens.length === 0) return null;

  let mod = false;
  let alt = false;
  let shift = false;
  let mainKey: string | null = null;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === "mod" || lower === "ctrl" || lower === "control" || lower === "cmd" || lower === "meta" || lower === "⌘") {
      mod = true;
      continue;
    }
    if (lower === "alt" || lower === "option" || lower === "⌥") {
      alt = true;
      continue;
    }
    if (lower === "shift" || lower === "⇧") {
      shift = true;
      continue;
    }
    const parsed = normalizeMainKeyToken(token);
    if (!parsed || mainKey !== null) return null;
    mainKey = parsed;
  }

  if (!mainKey) return null;
  const parts: string[] = [];
  if (mod) parts.push("Mod");
  if (alt) parts.push("Alt");
  if (shift) parts.push("Shift");
  parts.push(mainKey);
  return parts.join("+");
}

function extractMainKeyFromEvent(event: KeyboardEventLike): string | null {
  if (MODIFIER_KEYS.has(event.key) || event.key === "Dead" || event.key === "Process" || event.key === "Unidentified") {
    return null;
  }
  // 优先用物理键位 code 识别字母、数字和常用标点，避免 Shift/Alt 改变字符（如 Ctrl+Shift+? vs Ctrl+Shift+/）
  if (typeof event.code === "string" && event.code.length > 0) {
    const letterMatch = /^Key([A-Z])$/.exec(event.code);
    if (letterMatch) return letterMatch[1]!;
    const digitMatch = /^Digit([0-9])$/.exec(event.code);
    if (digitMatch) return digitMatch[1]!;
    if (event.code in CODE_TO_KEY) {
      return CODE_TO_KEY[event.code]!;
    }
    if (/^F([1-9]|1[0-2])$/.test(event.code)) {
      return event.code;
    }
  }
  return normalizeMainKeyToken(event.key);
}

/** 将浏览器 KeyboardEvent 转为规范组合键字符串；纯修饰键或输入法组合态返回 null。 */
export function eventToKeyCombo(event: KeyboardEventLike): string | null {
  if (event.isComposing || event.keyCode === 229) return null;
  const mainKey = extractMainKeyFromEvent(event);
  if (!mainKey) return null;
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push("Mod");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  parts.push(mainKey);
  return parts.join("+");
}

export type ShortcutValidationResult =
  | { ok: true; combo: string }
  | { ok: false; reason: "invalid" | "modifier_required" | "reserved" };

/** 校验用户录制的自定义全局快捷键：需含 Mod/Alt 修饰键（或 F1–F12），且不覆盖核心系统编辑键。 */
export function validateCustomCombo(raw: string): ShortcutValidationResult {
  const combo = normalizeKeyCombo(raw);
  if (!combo) return { ok: false, reason: "invalid" };

  const parts = combo.split("+");
  const mainKey = parts[parts.length - 1] ?? "";
  const hasPrimaryMod = parts.includes("Mod") || parts.includes("Alt");
  const isFunctionKey = /^F([1-9]|1[0-2])$/.test(mainKey);

  if (!hasPrimaryMod && !isFunctionKey) {
    return { ok: false, reason: "modifier_required" };
  }
  if (RESERVED_COMBOS.has(combo)) {
    return { ok: false, reason: "reserved" };
  }
  return { ok: true, combo };
}

/** 合并默认快捷键与用户覆盖配置，自动过滤非法条目。 */
export function resolveShortcutMap(
  overrides?: Record<string, string> | null,
): Record<ShortcutActionId, string> {
  const resolved = {} as Record<ShortcutActionId, string>;
  for (const def of SHORTCUT_DEFINITIONS) {
    resolved[def.id] = def.defaultCombo;
  }
  if (!overrides) return resolved;
  for (const [key, value] of Object.entries(overrides)) {
    if (!ACTION_ID_SET.has(key)) continue;
    const checked = validateCustomCombo(value);
    if (checked.ok) {
      resolved[key as ShortcutActionId] = checked.combo;
    }
  }
  return resolved;
}

/** 检查候选组合键是否与其它动作冲突；若冲突则返回被占用的动作 ID。 */
export function findShortcutConflict(
  actionId: ShortcutActionId,
  combo: string,
  resolved: Record<ShortcutActionId, string>,
): ShortcutActionId | null {
  const normalized = normalizeKeyCombo(combo);
  if (!normalized) return null;
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === actionId) continue;
    if (resolved[def.id] === normalized) {
      return def.id;
    }
  }
  return null;
}

/** 判断按键事件是否命中指定规范组合键。 */
export function matchesKeyCombo(event: KeyboardEventLike, combo: string): boolean {
  const eventCombo = eventToKeyCombo(event);
  if (!eventCombo) return false;
  return eventCombo === combo;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform ??
    navigator.userAgent ??
    "";
  return /mac|iphone|ipad/i.test(platform);
}

const DISPLAY_KEY_LABELS: Readonly<Record<string, string>> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Space: "Space",
};

/** 拆分为适合渲染 `<kbd>` 键帽的标签数组。 */
export function formatKeyComboParts(combo: string, isMac = isMacPlatform()): string[] {
  const normalized = normalizeKeyCombo(combo) ?? combo;
  return normalized.split("+").map((part) => {
    if (part === "Mod") return isMac ? "⌘" : "Ctrl";
    if (part === "Alt") return isMac ? "⌥" : "Alt";
    if (part === "Shift") return isMac ? "⇧" : "Shift";
    return DISPLAY_KEY_LABELS[part] ?? part;
  });
}

/** 拼装用于按钮角标与 Tooltip 的紧凑快捷键字符串（如 `Ctrl+N` / `⌘N`）。 */
export function formatKeyComboCompact(combo: string, isMac = isMacPlatform()): string {
  const parts = formatKeyComboParts(combo, isMac);
  return isMac ? parts.join("") : parts.join("+");
}

// ---------- 输入框上下键历史消息导航 ----------

const ATTACHMENT_PREFIX_RE = /^\[已附加文件：[^\]]*\]\r?\n/;
const MAX_PROMPT_HISTORY = 50;

export function stripAttachmentNotice(text: string): string {
  return text.replace(ATTACHMENT_PREFIX_RE, "").trim();
}

/** 合并当前会话用户消息与本会话已发送历史，去除相邻重复项，保留时间正序。 */
export function buildPromptHistory(
  sessionMessages: ReadonlyArray<{ role: string; text: string }>,
  sentRing: readonly string[],
  limit = MAX_PROMPT_HISTORY,
): string[] {
  const merged: string[] = [];
  const pushUnique = (raw: string) => {
    const cleaned = stripAttachmentNotice(raw);
    if (!cleaned) return;
    if (merged.length > 0 && merged[merged.length - 1] === cleaned) return;
    merged.push(cleaned);
  };
  for (const item of sentRing) {
    pushUnique(item);
  }
  for (const msg of sessionMessages) {
    if (msg.role === "user") {
      pushUnique(msg.text);
    }
  }
  if (merged.length > limit) {
    return merged.slice(merged.length - limit);
  }
  return merged;
}

/**
 * 判定当前光标位置是否应响应上下键历史导航：
 * - 存在选区时一律放行原生编辑行为；
 * - ArrowUp（prev）：仅当光标处于第一行时触发；
 * - ArrowDown（next）：仅当已处于历史浏览态（historyIndex >= 0）且光标处于最后一行时触发。
 */
export function canStepPromptHistory(
  direction: "prev" | "next",
  value: string,
  selectionStart: number,
  selectionEnd: number,
  historyIndex: number,
): boolean {
  if (selectionStart !== selectionEnd) return false;
  if (direction === "prev") {
    return !value.slice(0, selectionStart).includes("\n");
  }
  if (historyIndex < 0) return false;
  return !value.slice(selectionEnd).includes("\n");
}

export interface PromptHistoryState {
  history: readonly string[];
  index: number;
  draft: string;
  value: string;
}

export interface PromptHistoryStepResult {
  index: number;
  draft: string;
  value: string;
  changed: boolean;
}

export function stepPromptHistory(
  state: PromptHistoryState,
  direction: "prev" | "next",
): PromptHistoryStepResult {
  const { history, index, draft, value } = state;
  if (history.length === 0) {
    return { index, draft, value, changed: false };
  }

  if (direction === "prev") {
    if (index < 0) {
      const nextIndex = history.length - 1;
      return {
        index: nextIndex,
        draft: value,
        value: history[nextIndex] ?? value,
        changed: true,
      };
    }
    if (index === 0) {
      return { index: 0, draft, value, changed: false };
    }
    const nextIndex = index - 1;
    return {
      index: nextIndex,
      draft,
      value: history[nextIndex] ?? value,
      changed: true,
    };
  }

  // direction === "next"
  if (index < 0) {
    return { index: -1, draft, value, changed: false };
  }
  if (index >= history.length - 1) {
    return {
      index: -1,
      draft: "",
      value: draft,
      changed: true,
    };
  }
  const nextIndex = index + 1;
  return {
    index: nextIndex,
    draft,
    value: history[nextIndex] ?? draft,
    changed: true,
  };
}
