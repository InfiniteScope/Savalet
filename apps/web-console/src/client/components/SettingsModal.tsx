/**
 * 统一设置工作台（v2.5 · 固定尺寸 · 分类侧栏 + 图标 + 搜索 + Harness 深度个性化）。
 *
 * - 无论切换哪个设置栏目，模态窗口始终保持固定宽高，杜绝跳动与缩放；
 * - 左侧按「个人与交互 / 智能体与编排 / 互联与安全 / 存储与运维」四类分组，每项配备专属线性 SVG 图标并支持实时关键词检索；
 * - 严格零内联样式，完全兼容严格 CSP（`style-src 'self'`）。
 */

import { lazy, Suspense, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { settingsConflict } from "../lib/model-services.ts";
import type { ReactNode, Ref } from "react";
import { SettingLabel } from "./SettingHelp.tsx";
import { TranslationSettings } from "./TranslationPack.tsx";
import { ConfirmAction } from "./ActionMenu.tsx";
import { CompletionAlertSetting } from "./CompletionAlertSetting.tsx";
import { DesktopUpdates, type UpdateController } from "./DesktopUpdates.tsx";
import { captureSettingsFocus, revealSetting } from "../lib/settings-focus.ts";
import { settingsDestinations, settingsMatch } from "../lib/settings-search.ts";
import { resetHarnessSettings, saveHarnessSettings } from "../lib/api.ts";
import type { ActiveModelContextLimit } from "../lib/context-limits.ts";
import { t, type I18nKey } from "../lib/i18n.ts";
import { formatKeyComboCompact, resolveShortcutMap } from "../lib/shortcuts.ts";
import type { FontScale, ThemeMode, UiLanguage } from "../lib/theme.ts";
import type { UiPreferences } from "../lib/ui-prefs.ts";
import type {
  AuthMode,
  AuthSessionState,
  DefaultPermissionMode,
  HarnessSafetySettings,
  HarnessSettingsSnapshot,
  HarnessShortcutsPatch,
  HealthPayload,
  KnowledgePartitionInfo,
  ModelRegistrySnapshot,
  RagSettingsSnapshot,
} from "../lib/types.ts";
import {
  InstructionsSettingsPanel,
  InteropSettingsPanel,
  type InteropView,
  OrchestrationSettingsPanel,
  ShortcutsSettingsPanel,
  StorageSettingsPanel,
} from "./HarnessSettingsPanels.tsx";
import { DesktopPreferences, type DesktopController } from "./DesktopShell.tsx";
import { PluginsSettingsPanel, pluginPageFor, type PluginPage } from "./PluginsSettingsPanel.tsx";
import { LogsPanel } from "./LogsPanel.tsx";
import { ModelConfigPanel, type ModelConfigSubTab } from "./ModelConfigPanel.tsx";
import { SetupAssistant } from "./SetupAssistant.tsx";
import type { GuideTarget } from "../lib/handbook.ts";
import type { HelpPosition, UsageHelpProps } from "./UsageHelp.tsx";
import {
  CheckIcon,
  ChevronLeftIcon,
  LeftPanelIcon,
  CloseIcon,
  CpuIcon,
  DatabaseIcon,
  HelpCircleIcon,
  InfoCircleIcon,
  KeyboardIcon,
  PaletteIcon,
  PlugIcon,
  PuzzlePluginIcon,
  SavaletMark,
  SearchIcon,
  ShieldIcon,
  SlidersIcon,
  SparklesDocIcon,
  TerminalDocIcon,
  WorkflowIcon,
} from "./icons.tsx";

export type SettingsTab =
  | "general"
  | "setup"
  | "appearance"
  | "shortcuts"
  | "models"
  | "instructions"
  | "orchestration"
  | "plugins"
  | "interop"
  | "security"
  | "storage"
  | "logs"
  | "help"
  | "about";

export interface SettingsNavigation {
  open: (tab: "general" | "models" | "plugins") => void;
  leave: (then: () => void) => void;
}

type SettingTarget = ReturnType<typeof settingsDestinations>[number] | { tab: "general"; id: "closeMode" };

export interface SettingsModalProps {
  navigationRef?: Ref<SettingsNavigation>;
  shell: DesktopController;
  updates: UpdateController;
  open: boolean;
  activeTab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
  fontScale: FontScale;
  onFontScaleChange: (scale: FontScale) => boolean;
  language: UiLanguage;
  onLanguageChange: (lang: UiLanguage) => void;
  uiPrefs: UiPreferences;
  onUiPrefsChange: (patch: Partial<UiPreferences>) => boolean;
  harnessSettings: HarnessSettingsSnapshot | null;
  onHarnessSettingsUpdated: (next: HarnessSettingsSnapshot) => void;
  autoCompactTokens: number;
  compactPresets: number[];
  modelContextLimit?: ActiveModelContextLimit;
  desktopTerminalAvailable?: boolean;
  onCompactThresholdChange: (tokens: number) => Promise<void>;
  canManageLocal: boolean;
  onRetryHarness: () => Promise<void>;
  onRetryModels: () => Promise<void>;
  onRetryRag: () => Promise<void>;
  health: HealthPayload | null;
  modelRegistry: ModelRegistrySnapshot | null;
  onModelRegistryUpdated: (snapshot: ModelRegistrySnapshot) => void;
  ragSettings?: RagSettingsSnapshot | null;
  onRagSettingsUpdated?: (next: RagSettingsSnapshot) => void;
  partitions?: KnowledgePartitionInfo[];
  onPartitionUpdated?: () => Promise<void> | void;
  onOpenPartition?: (id: string) => void;
  onSessionsChanged?: () => Promise<void> | void;
  onDeleteArchived: (id: string) => Promise<boolean>;
  onPluginsChanged?: () => Promise<void> | void;
  onPluginExample?: ((text: string) => void) | undefined;
  onOpenTerminal?: (() => void) | undefined;
  onReviewSuggestions?: () => void;
  initialFocus?: "closeMode" | "archive" | null;
  initialModelSubTab?: ModelConfigSubTab;
  initialRecallPartitionId?: string | null;
  onNotify?: (message: string) => void;
  authMode: AuthMode;
  authSession: AuthSessionState | null;
  canManage: boolean;
  onOpenLogin: () => void;
  onLogout: () => void;
  onReplayGuide: () => void;
  onHelpAction: (target: GuideTarget) => void;
}

interface SettingsNavItem {
  id: SettingsTab;
  labelKey: I18nKey;
  headingKey: I18nKey;
  subtitleKey: I18nKey;
  ownerOnly: boolean;
  keywords: string;
  icon: (size: number) => ReactNode;
}

interface SettingsNavGroup {
  id: string;
  titleKey: I18nKey;
  items: SettingsNavItem[];
}

const NAV_GROUPS: SettingsNavGroup[] = [
  {
    id: "personal",
    titleKey: "settings.group.personal",
    items: [
      {
        id: "general",
        labelKey: "settings.tab.general",
        headingKey: "settings.general.heading",
        subtitleKey: "settings.general.subtitle",
        ownerOnly: true,
        keywords: "general 常规 发送 enter ctrl 通知 轨迹 思考 辅助线 新建对话",
        icon: (s) => <SlidersIcon width={s} height={s} />,
      },
      {
        id: "appearance",
        labelKey: "settings.tab.appearance",
        headingKey: "settings.appearance.heading",
        subtitleKey: "settings.appearance.subtitle",
        ownerOnly: false,
        keywords: "appearance 外观 主题 深色 浅色 跟随系统 字号 代码 语言 动效 font theme language",
        icon: (s) => <PaletteIcon width={s} height={s} />,
      },
      {
        id: "shortcuts",
        labelKey: "settings.tab.shortcuts",
        headingKey: "settings.shortcuts.heading",
        subtitleKey: "settings.shortcuts.subtitle",
        ownerOnly: false,
        keywords: "shortcuts 快捷键 keyboard ctrl 组合键 导航",
        icon: (s) => <KeyboardIcon width={s} height={s} />,
      },
    ],
  },
  {
    id: "agent",
    titleKey: "settings.group.agent",
    items: [
      {
        id: "setup",
        labelKey: "settings.tab.setup",
        headingKey: "settings.tab.setup",
        subtitleKey: "settings.setup.subtitle",
        ownerOnly: true,
        keywords: "setup assistant 配置助手 推荐 满血 一键 本地下载 远程 API 订阅 Kimi DeepSeek OpenCode Go 健康检查 ollama qwen 预算 费用 health",
        icon: s => <HelpCircleIcon width={s} height={s} />,
      },
      {
        id: "models",
        labelKey: "settings.tab.models",
        headingKey: "settings.models.heading",
        subtitleKey: "settings.models.subtitle",
        ownerOnly: true,
        keywords: "models 模型配置 rag llm embedding 向量 rerank 重排 召回测试 分块 top-k",
        icon: (s) => <CpuIcon width={s} height={s} />,
      },
      {
        id: "instructions",
        labelKey: "settings.tab.instructions",
        headingKey: "settings.instructions.heading",
        subtitleKey: "settings.instructions.subtitle",
        ownerOnly: true,
        keywords: "instructions 指令 性格 风格 提示词 prompt claude.md agents.md 引用密度 语言",
        icon: (s) => <SparklesDocIcon width={s} height={s} />,
      },
      {
        id: "orchestration",
        labelKey: "settings.tab.orchestration",
        headingKey: "settings.orchestration.heading",
        subtitleKey: "settings.orchestration.subtitle",
        ownerOnly: true,
        keywords:
          "orchestration 编排 预算 步数 steps temperature 温度 reasoning 推理 上下文 压缩 context token 路由",
        icon: (s) => <WorkflowIcon width={s} height={s} />,
      },
      {
        id: "plugins",
        labelKey: "settings.tab.plugins",
        headingKey: "settings.plugins.heading",
        subtitleKey: "settings.plugins.subtitle",
        ownerOnly: true,
        keywords: "插件 笔记 文件写入 文档研读 研究 批注 终端 验证 脚本 导入 技能 MCP 客户端 SKILL.md skills plugin tools hooks research desktop terminal verifier CLI Pi",
        icon: (s) => <PuzzlePluginIcon width={s} height={s} />,
      },
    ],
  },
  {
    id: "interop_security",
    titleKey: "settings.group.interop",
    items: [
      {
        id: "interop",
        labelKey: "settings.tab.interop",
        headingKey: "settings.interop.heading",
        subtitleKey: "settings.interop.subtitle",
        ownerOnly: true,
        keywords:
          "mcp 跨端 接入 cli skill 离线 sqlite context pack 镜像 导出 claude opencode codex kimi deepseek antigravity stdio http brief",
        icon: (s) => <PlugIcon width={s} height={s} />,
      },
      {
        id: "security",
        labelKey: "settings.tab.security",
        headingKey: "settings.security.heading",
        subtitleKey: "settings.security.subtitle",
        ownerOnly: false,
        keywords: "security 安全 权限 鉴权 登录 退出 只读 写入 联网 画像 草稿 红线",
        icon: (s) => <ShieldIcon width={s} height={s} />,
      },
    ],
  },
  {
    id: "ops",
    titleKey: "settings.group.ops",
    items: [
      {
        id: "storage",
        labelKey: "settings.tab.storage",
        headingKey: "settings.storage.heading",
        subtitleKey: "settings.storage.subtitle",
        ownerOnly: true,
        keywords: "storage 存储 磁盘 占用 数据 迁移 备份 还原 恢复 导入 backup restore 归档 archived 清理 日志 附件 sqlite 默认笔记 笔记目录 工作区",
        icon: (s) => <DatabaseIcon width={s} height={s} />,
      },
      {
        id: "logs",
        labelKey: "settings.tab.logs",
        headingKey: "settings.logs.heading",
        subtitleKey: "settings.logs.subtitle",
        ownerOnly: true,
        keywords: "logs 日志 诊断 排查 报错 debug error savaletd",
        icon: (s) => <TerminalDocIcon width={s} height={s} />,
      },
      {
        id: "help",
        labelKey: "settings.tab.help",
        headingKey: "settings.help.heading",
        subtitleKey: "settings.help.subtitle",
        ownerOnly: true,
        keywords:
          "help 使用帮助 帮助 指南 入门 指引 教程 faq 问答 重播 重看 添加目录 范围 引用 证据 偏好 画像 发现 work chat 写入 权限 guide onboarding tutorial replay workspace scope citations profile discover write mode mcp",
        icon: (s) => <HelpCircleIcon width={s} height={s} />,
      },
      {
        id: "about",
        labelKey: "settings.tab.about",
        headingKey: "settings.about.heading",
        subtitleKey: "settings.about.subtitle",
        ownerOnly: false,
        keywords: "about 关于 版本 架构 savalet 知侍",
        icon: (s) => <InfoCircleIcon width={s} height={s} />,
      },
    ],
  },
];

const ALL_NAV_ITEMS: SettingsNavItem[] = NAV_GROUPS.flatMap((g) => g.items);

function UsageHelpLoadError({ language, onNavigateTab, onReplayGuide }: UsageHelpProps) {
  return (
    <div className="v2-settings-pane">
      <div className="v2-st-empty" role="alert">
        {language === "en"
          ? "Usage Help could not be loaded right now. Switch to another settings tab or close Settings and try again."
          : "使用帮助暂时无法加载。可切换其他设置栏目，或关闭设置后重试。"}
      </div>
      <div className="v2-st-maint-row">
        <button
          type="button"
          className="v2-btn-pill compact"
          onClick={() => onNavigateTab("general")}
        >
          {t(language, "settings.tab.general")}
        </button>
        <button
          type="button"
          className="v2-btn-pill compact"
          onClick={onReplayGuide}
        >
          {t(language, "settings.help.replayGuide")}
        </button>
      </div>
    </div>
  );
}

const LazyUsageHelp = lazy(() =>
  import("./UsageHelp.tsx")
    .then((mod) => ({ default: mod.UsageHelp }))
    .catch(() => ({ default: UsageHelpLoadError })),
);

export function SettingsModal({
  navigationRef,
  shell,
  open,
  activeTab,
  onTabChange,
  onClose: closeSettings,
  themeMode,
  onThemeModeChange,
  fontScale,
  onFontScaleChange,
  language,
  onLanguageChange,
  uiPrefs,
  onUiPrefsChange,
  harnessSettings,
  onHarnessSettingsUpdated,
  autoCompactTokens,
  compactPresets,
  modelContextLimit,
  desktopTerminalAvailable = false,
  updates,
  onCompactThresholdChange,
  canManageLocal,
  onRetryHarness,
  onRetryModels,
  onRetryRag,
  health,
  modelRegistry,
  onModelRegistryUpdated,
  ragSettings = null,
  onRagSettingsUpdated,
  partitions = [],
  onPartitionUpdated,
  onOpenPartition,
  onSessionsChanged,
  onDeleteArchived,
  onPluginsChanged,
  onPluginExample,
  onOpenTerminal,
  onReviewSuggestions,
  initialFocus,
  initialModelSubTab = "llm",
  initialRecallPartitionId = null,
  onNotify,
  authMode,
  authSession,
  canManage,
  onOpenLogin,
  onLogout,
  onReplayGuide,
  onHelpAction,
}: SettingsModalProps) {
  const [modelSubTab, setModelSubTab] = useState<ModelConfigSubTab>(initialModelSubTab);
  const local = canManage && canManageLocal && authMode === "local";
  const [fontSave, setFontSave] = useState<{ state: "saving" | "saved" | "failed"; scale: FontScale }>();
  async function saveFont(scale: FontScale) {
    if (fontSave?.state === "saving") return;
    setFontSave({ state: "saving", scale });
    try {
      if (shell.active) await shell.send({ action: "preferences", font_scale: scale });
      else if (!onFontScaleChange(scale)) throw Error("FONT_SAVE_FAILED");
      setFontSave({ state: "saved", scale });
    } catch {
      setFontSave({ state: "failed", scale });
    }
  }
  const [interopView, setInteropView] = useState<InteropView>("local");
  const [pluginPage, setPluginPage] = useState<PluginPage>("official");
  const [searchQuery, setSearchQuery] = useState("");
  const [showCategories, setShowCategories] = useState(false);
  const [focusHit, setFocusHit] = useState<{ tab: SettingsTab; id: string } | null>(null);
  const [helpPosition, setHelpPosition] = useState<HelpPosition>();
  const [helpKey, setHelpKey] = useState(0);
  const [returnToHelp, setReturnToHelp] = useState(false);
  const [setupOrigin, setSetupOrigin] = useState<"add-api" | "manual" | null>(null);
  const en = language === "en";
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Removing a focused Retry button can skip the browser's blur event.
    // Never move focus if the user already switched controls while saving.
    if (!fontSave || fontSave.state === "saving" || document.activeElement !== document.body) return;
    const target = fontSave.state === "failed" ? "[role=alert] button" : "button[aria-pressed=true]";
    bodyRef.current?.querySelector<HTMLButtonElement>('[data-setting="font"] ' + target)?.focus({ preventScroll: true });
  }, [fontSave]);
  const destinations = useMemo(
    () => settingsDestinations(searchQuery, language, canManage, shell.active, local),
    [searchQuery, language, canManage, shell.active, local],
  );
  const [savingSafety, setSavingSafety] = useState(false);
  const [discard, setDiscard] = useState<{ leave: () => void; saving?: boolean } | null>(null);

  useEffect(() => {
    setModelSubTab(initialModelSubTab);
    setSetupOrigin(null);
  }, [initialModelSubTab, open]);

  useEffect(() => {
    if (!open) {
      setSearchQuery("");
      setPluginPage("official");
      return;
    }
    const dialog = dialogRef.current;
    if (!dialog) return;
    const restore = captureSettingsFocus(dialog);
    dialog.focus({ preventScroll: true });
    return restore;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    bodyRef.current?.scrollTo(0, 0);
    dialogRef.current?.querySelector(".v2-modal-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (activeTab === "models") {
      bodyRef.current?.querySelector(".v2-mc-subtab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [activeTab, modelSubTab, pluginPage, open]);

  useEffect(() => {
    if (!open || !bodyRef.current || showCategories) return;
    const id = initialFocus ?? (focusHit?.tab === activeTab ? focusHit.id : null);
    if (id) return revealSetting(bodyRef.current, id);
  }, [activeTab, initialFocus, focusHit, open, showCategories]);

  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 900px)");
    function resize() {
      if (!narrow.matches) setShowCategories(false);
      else if (searchRef.current === document.activeElement || !!searchRef.current?.value) {
        setShowCategories(true);
      }
    }
    narrow.addEventListener("change", resize);
    return () => narrow.removeEventListener("change", resize);
  }, []);

  const effectiveHarness = canManage ? harnessSettings : null;

  const resolvedShortcuts = useMemo(
    () => resolveShortcutMap(effectiveHarness?.shortcuts),
    [effectiveHarness?.shortcuts],
  );

  // 若当前处于访客视角但 activeTab 指向仅主人可见栏目，安全回落至「外观」。
  const activeMeta = useMemo(() => {
    const found = ALL_NAV_ITEMS.find((item) => item.id === activeTab);
    if (!found || (found.ownerOnly && !canManage) || (activeTab === "setup" && !local)) {
      return ALL_NAV_ITEMS.find((item) => item.id === "appearance")!;
    }
    return found;
  }, [activeTab, canManage, local]);

  const filteredGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return NAV_GROUPS.map((group) => {
      const items = group.items.filter((item) => {
        if ((item.ownerOnly && !canManage) || (item.id === "setup" && !local)) return false;
        if (!q) return true;
        return settingsMatch(q,
          t(language, item.labelKey), t(language, item.headingKey), t(language, item.subtitleKey), item.keywords,
        );
      });
      return { ...group, items };
    }).filter((g) => g.items.length > 0);
  }, [canManage, language, searchQuery, local]);

  // Desktop events must use the same draft checks, search reset and focus
  // handling as clicks inside Settings. Reopening Models keeps its current form.
  useImperativeHandle(navigationRef, () => ({
    open(tab) {
      navigate(tab, tab === "general" ? { tab, id: "closeMode" } : undefined);
    },
    leave(then) {
      leavePanel(() => { closeSettings(); then(); });
    },
  }));

  if (!open) return null;

  const origin =
    typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8787";
  const mcpEndpoint = `${origin}/mcp`;
  const briefEndpoint = `${origin}/api/context/brief`;

  async function patchShortcuts(patch: HarnessShortcutsPatch) {
    if (!canManage) return;
    try {
      const res = await saveHarnessSettings({ shortcuts: patch });
      onHarnessSettingsUpdated(res.settings);
      onNotify?.(language === "en" ? "Shortcut updated" : "快捷键已更新");
    } catch (err) {
      onNotify?.(settingsConflict(en, err) ?? (en ? "Could not save the shortcut. Try again."
        : err instanceof Error ? `保存快捷键失败：${err.message}` : "保存快捷键失败，请重试。"));
    }
  }

  async function resetAllShortcuts() {
    if (!canManage) return;
    try {
      const res = await resetHarnessSettings("shortcuts");
      onHarnessSettingsUpdated(res.settings);
      onNotify?.(language === "en" ? "Shortcuts reset to defaults" : "已恢复全部快捷键为默认");
    } catch (err) {
      onNotify?.(settingsConflict(en, err) ?? (en ? "Could not reset shortcuts. Try again."
        : err instanceof Error ? `恢复默认失败：${err.message}` : "恢复默认快捷键失败，请重试。"));
    }
  }

  async function patchSafety(patch: Partial<HarnessSafetySettings>, toastText: string) {
    if (!canManage || savingSafety) return;
    setSavingSafety(true);
    try {
      const res = await saveHarnessSettings({ safety: patch });
      onHarnessSettingsUpdated(res.settings);
      onNotify?.(toastText);
    } catch (err) {
      onNotify?.(settingsConflict(en, err) ?? (en ? "Could not save this setting. Try again."
        : err instanceof Error ? `更新设置失败：${err.message}` : "更新安全设置失败，请重试。"));
    } finally {
      setSavingSafety(false);
    }
  }

  const resolvedTab = activeMeta.id;
  const needsHarness = ["general", "security", "shortcuts", "instructions", "orchestration"].includes(resolvedTab);
  const retry = !canManage ? null
    : needsHarness && !effectiveHarness ? onRetryHarness
    : resolvedTab === "models" && !modelRegistry ? onRetryModels
    : resolvedTab === "models" && !ragSettings && (modelSubTab === "rag" || modelSubTab === "recall") ? onRetryRag
    : null;

  function clearSearch() {
    setSearchQuery("");
    searchRef.current?.focus();
  }

  function showSearch() {
    if (window.matchMedia("(max-width: 900px)").matches) setShowCategories(true);
    requestAnimationFrame(() => {
      searchRef.current?.focus();
      searchRef.current?.select();
    });
  }

  function hideCategories() {
    setShowCategories(false);
    setSearchQuery("");
    requestAnimationFrame(() => dialogRef.current?.querySelector<HTMLElement>(".v2-modal-jump")?.focus());
  }

  // Model connection forms share state across subtabs. The retrieval form unmounts on every subtab change.
  function leavePanel(leave: () => void, subTabOnly = false) {
    if (savingSafety || bodyRef.current?.querySelector('[data-settings-draft="saving"]')) {
      setDiscard(current => current ?? { leave, saving: true });
      return;
    }
    const selector = subTabOnly ? '[data-settings-draft="rag"]' : "[data-settings-draft]";
    if (bodyRef.current?.querySelector(selector)) setDiscard(current => current ?? { leave });
    else leave();
  }

  function onClose() {
    leavePanel(closeSettings);
  }

  function navigate(tab: SettingsTab, hit?: SettingTarget) {
    const go = () => selectTab(tab, hit);
    if (tab !== resolvedTab) leavePanel(go);
    else if (hit?.tab === "plugins" && pluginPageFor(hit.id) !== pluginPage) leavePanel(go);
    else if (hit?.tab === "interop" && hit.id !== interopView) leavePanel(go);
    else if (hit?.tab === "models" && hit.id !== modelSubTab) leavePanel(go, true);
    else go();
  }

  function selectTab(tab: SettingsTab, hit?: SettingTarget) {
    setShowCategories(false);
    setSearchQuery("");
    setHelpPosition(undefined);
    setReturnToHelp(false);
    setSetupOrigin(null);
    if (hit?.tab === "models") setModelSubTab(hit.id);
    if (hit?.tab === "interop") setInteropView(hit.id);
    if (tab === "plugins" && (hit || tab !== resolvedTab)) setPluginPage(pluginPageFor(hit?.id));
    setFocusHit(hit ? { tab, id: tab === "models" ? "modelTab" : hit.id } : null);
    onTabChange(tab);
    requestAnimationFrame(() => {
      if (hit && bodyRef.current?.contains(document.activeElement)) return;
      const selected = dialogRef.current?.querySelector<HTMLElement>(".v2-modal-tab.active");
      const target = selected?.getClientRects().length
        ? selected : dialogRef.current?.querySelector<HTMLElement>(".v2-modal-jump");
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }

  function openHelp(position?: HelpPosition) {
    leavePanel(() => {
      setSearchQuery("");
      setShowCategories(false);
      setFocusHit(null);
      setReturnToHelp(false);
      setHelpPosition(position);
      setHelpKey(key => key + 1);
      onTabChange("help");
    });
  }

  function followHelp(target: GuideTarget, position?: HelpPosition) {
    setSearchQuery("");
    setHelpPosition(position);
    setReturnToHelp(!!position);
    setFocusHit(null);
    if (target === "recall" || target === "models") setModelSubTab(target === "recall" ? "recall" : "llm");
    if (target === "interop") setInteropView(local ? "local" : "pack");
    if (target === "plugins") setPluginPage("official");
    dialogRef.current?.focus({ preventScroll: true });
    onHelpAction(target);
  }

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="v2-modal-backdrop"
      onBlurCapture={event => {
        // A disabled or inert submit control can leave focus on the page behind the modal.
        if (event.relatedTarget) return;
        queueMicrotask(() => {
          if (document.activeElement === document.body && !document.querySelector("dialog[open]")) {
            dialogRef.current?.focus({ preventScroll: true });
          }
        });
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.defaultPrevented) return;
        // Chromium dispatches keys from the option while the picker is in the top layer.
        if (event.target instanceof HTMLOptionElement ||
            (event.target instanceof HTMLSelectElement && CSS.supports("selector(:open)") && event.target.matches(":open"))) {
          event.stopPropagation();
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (searchQuery) clearSearch();
          else if (showCategories) hideCategories();
          else onClose();
        } else if ((event.ctrlKey || event.metaKey) && ["f", "k"].includes(event.key.toLowerCase())) {
          event.preventDefault();
          event.stopPropagation();
          showSearch();
        } else if (event.key === "Tab") {
          const nodes = [...event.currentTarget.querySelectorAll<HTMLElement>(
            'button:enabled, input:enabled, select:enabled, textarea:enabled, summary, a[href], [tabindex="0"]',
          )].filter(el => el.tabIndex >= 0 && !el.closest("[inert]") && el.getClientRects().length);
          const first = nodes[0];
          const last = nodes.at(-1);
          if (event.target === (event.shiftKey ? first : last) || event.target === event.currentTarget) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          }
        }
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-heading"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {discard && <ConfirmAction
        title={discard.saving ? en ? "Leave while saving?" : "保存时离开？"
          : en ? "Discard unsaved changes?" : "放弃未保存的修改？"}
        explanation={discard.saving
          ? en ? "Leaving won't cancel the request. If it fails, you'll lose these edits."
            : "离开不会取消已发送的保存请求。如果保存失败，未保存的修改会丢失。"
          : en ? "Leaving will discard edits in this form. Saved settings will stay in effect."
            : "离开后，当前表单未保存的内容会丢失。已保存的设置仍然生效。"}
        cancel={discard.saving ? en ? "Wait" : "继续等待" : en ? "Keep editing" : "继续编辑"}
        confirm={discard.saving ? en ? "Leave" : "离开" : en ? "Discard changes" : "放弃修改"}
        onCancel={() => setDiscard(null)}
        onConfirm={() => { setDiscard(null); discard.leave(); }}
      />}
      {/* 固定宽高工作台窗口，切换任何标签均不改变外部尺寸 */}
      <div className="v2-modal-card" data-browsing={showCategories}>
        <aside className="v2-modal-nav" id="settings-categories" aria-label={t(language, "settings.title")}>
          <div className="v2-modal-nav-top">
            <div className="v2-modal-nav-title">
              <button className="v2-icon-btn v2-modal-nav-back" type="button" onClick={hideCategories}
                aria-label={en ? "Back to the current section" : "返回当前栏目"}>
                <ChevronLeftIcon width={18} height={18}/>
              </button>
              {t(language, "settings.title")}
              <button className="v2-icon-btn v2-modal-nav-close" type="button" onClick={onClose}
                aria-label={t(language, "window.close")}><CloseIcon width={16} height={16}/></button>
            </div>
            <div className="v2-modal-search">
              <SearchIcon width={14} height={14} className="v2-modal-search-icon" />
              <input
                ref={searchRef}
                type="search"
                className="v2-modal-search-input"
                value={searchQuery}
                autoComplete="off"
                aria-controls="settings-results"
                onChange={e => {
                  setSearchQuery(e.target.value);
                  dialogRef.current?.querySelector(".v2-modal-nav-scroll")?.scrollTo(0, 0);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Enter" && searchQuery.trim()) {
                    e.preventDefault();
                    const hit = destinations[0];
                    const tab = hit?.tab ?? filteredGroups[0]?.items[0]?.id;
                    if (tab) navigate(tab, hit);
                    else if (canManage) openHelp({ query: searchQuery.trim() });
                  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    const buttons = dialogRef.current?.querySelectorAll<HTMLElement>(".v2-modal-nav-scroll button");
                    if (buttons?.length) buttons[e.key === "ArrowUp" ? buttons.length - 1 : 0]?.focus();
                  }
                }}
                placeholder={t(language, "settings.searchPlaceholder")}
                aria-label={t(language, "settings.searchPlaceholder")}
              />
              {searchQuery ? <button className="v2-icon-btn v2-search-clear" type="button"
                aria-label={en ? "Clear settings search" : "清空设置搜索"} onClick={clearSearch}>
                <CloseIcon width={14} height={14}/>
              </button> : <kbd aria-hidden="true">{formatKeyComboCompact("Mod+F")}</kbd>}
            </div>
          </div>

          <div id="settings-results" className="v2-modal-nav-scroll" data-searching={!!searchQuery.trim()} onKeyDown={event => {
            if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const items = [...event.currentTarget.querySelectorAll("button")];
            const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 :
              items.indexOf(event.target as HTMLButtonElement) +
              (["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : -1);
            (items[next] ?? searchRef.current)?.focus();
          }}>
            {destinations.length > 0 && (
              <div className="v2-modal-cat">
                <div className="v2-modal-cat-title">{language === "en" ? "Options" : "设置项"}</div>
                {destinations.map(hit => (
                  <button key={hit.id} type="button" className="v2-modal-tab v2-option-link"
                    onClick={() => navigate(hit.tab, hit)}>
                    <span>{hit.label}</span>
                    <small>{t(language, ("settings.tab." + hit.tab) as I18nKey)}</small>
                  </button>
                ))}
              </div>
            )}
            {!filteredGroups.length && !destinations.length ? (
              <div className="v2-modal-nav-empty" role="status">{t(language, "settings.noMatches")}</div>
            ) : (
              filteredGroups.map((group) => (
                <div key={group.id} className="v2-modal-cat">
                  <div className="v2-modal-cat-title">{t(language, group.titleKey)}</div>
                  {group.items.map((item) => {
                    const active = resolvedTab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-current={active ? "page" : undefined}
                        className={active ? "v2-modal-tab active" : "v2-modal-tab"}
                        onClick={() => navigate(item.id)}
                      >
                        <span className="v2-modal-tab-icon">{item.icon(15)}</span>
                        <span className="v2-modal-tab-label">{t(language, item.labelKey)}</span>
                      </button>
                    );
                  })}
                </div>
              ))
            )}
            {searchQuery.trim() && canManage && (
              <button className="v2-modal-tab v2-search-handbook" type="button"
                onClick={() => openHelp({ query: searchQuery.trim() })}>
                <HelpCircleIcon width={16} height={16}/>
                {en ? "Look in Help" : "在使用帮助中查找"}
              </button>
            )}
          </div>
        </aside>

        <div className="v2-modal-content">
          <div className="v2-modal-header">
            <button className="v2-icon-btn v2-modal-jump" type="button"
              aria-label={en ? "Settings categories" : "设置栏目"} aria-controls="settings-categories"
              aria-expanded={showCategories} onClick={showSearch}>
              <LeftPanelIcon width={18} height={18}/>
            </button>
            {returnToHelp && canManage && resolvedTab !== "help" && <button className="v2-return-help"
              type="button" onClick={() => openHelp(helpPosition)}>
              <ChevronLeftIcon width={16} height={16}/>{en ? "Help" : "帮助"}
            </button>}
            {setupOrigin && local && resolvedTab === "models" && <button className="v2-return-help"
              type="button" onClick={() => navigate("setup")}>
              <ChevronLeftIcon width={16} height={16}/>{en ? "Setup" : "配置助手"}
            </button>}
            <div className="v2-modal-header-text">
              <h3 id="settings-modal-heading">{t(language, activeMeta.headingKey)}</h3>
              <p className="v2-modal-subtitle">{resolvedTab === "plugins" && !local
                ? (en ? "Manage built-in plugins and review their permissions." : "管理官方插件，展开查看权限。")
                : t(language, activeMeta.subtitleKey)}</p>
            </div>
            <button
              type="button"
              className="v2-icon-btn"
              onClick={onClose}
              title={t(language, "window.close")}
              aria-label={t(language, "window.close")}
            >
              <CloseIcon width={16} height={16} />
            </button>
          </div>

          <div key={resolvedTab} className="v2-modal-body" ref={bodyRef}>
            {retry && <div className="v2-st-empty" role="status">
              {en ? "Saved settings are unavailable." : "暂未读取到已保存的设置。"}
              <button type="button" className="v2-btn-pill compact" onClick={() => void retry()}>
                {en ? "Retry" : "重新读取"}
              </button>
            </div>}
            {/* ---------- 1. 常规 ---------- */}
            {resolvedTab === "general" && canManage ? (
              <div className="v2-settings-pane st-general">
                <section className="v2-st-section">
                  <div className="v2-st-section-head">
                    <h4>{t(language, "settings.general.secInteraction")}</h4>
                  </div>

                  <div className="v2-setting-row" data-setting="sendKey">
                    <div className="v2-setting-info">
                      <span className="v2-setting-label">{t(language, "settings.general.sendKey")}</span>
                      <span className="v2-setting-desc">{uiPrefs.send_key === "enter"
                        ? t(language, "settings.general.sendKeyHint")
                        : language === "en" ? "Use Enter for a new line" : "按 Enter 换行"}</span>
                    </div>
                    <div className="v2-seg-pills" role="group" aria-label={t(language, "settings.general.sendKey")}>
                      <button
                        type="button"
                        aria-pressed={uiPrefs.send_key === "enter"}
                        className={uiPrefs.send_key === "enter" ? "v2-seg-pill active" : "v2-seg-pill"}
                        onClick={() => onUiPrefsChange({ send_key: "enter" })}
                      >
                        {t(language, "settings.general.sendEnter")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={uiPrefs.send_key === "ctrl_enter"}
                        className={uiPrefs.send_key === "ctrl_enter" ? "v2-seg-pill active" : "v2-seg-pill"}
                        onClick={() => onUiPrefsChange({ send_key: "ctrl_enter" })}
                      >
                        {formatKeyComboCompact("Mod+Enter")}
                      </button>
                    </div>
                  </div>

                  <div className="v2-setting-row" data-setting="autoTrace">
                    <div className="v2-setting-info">
                      <SettingLabel en={en} label={t(language, "settings.general.autoTrace")} hint={t(language, "settings.general.autoTraceHint")} />
                    </div>
                    <button
                      type="button"
                      role="switch" aria-label={t(language, "settings.general.autoTrace")}
                      aria-checked={uiPrefs.auto_expand_trace}
                      className={uiPrefs.auto_expand_trace ? "v2-switch on" : "v2-switch"}
                      onClick={() =>
                        onUiPrefsChange({ auto_expand_trace: !uiPrefs.auto_expand_trace })
                      }
                    >
                      <span className="v2-switch-thumb" />
                    </button>
                  </div>

                  <div className="v2-setting-row" data-setting="defaultGuides">
                    <div className="v2-setting-info">
                      <span className="v2-setting-label">{t(language, "settings.general.defaultGuides")}</span>
                      <span className="v2-setting-desc">{t(language, "settings.general.defaultGuidesHint")} · {formatKeyComboCompact(resolvedShortcuts.toggle_guide_lines)}</span>
                    </div>
                    <button
                      type="button"
                      role="switch" aria-label={t(language, "settings.general.defaultGuides")}
                      aria-checked={uiPrefs.default_citation_guides}
                      className={uiPrefs.default_citation_guides ? "v2-switch on" : "v2-switch"}
                      onClick={() =>
                        onUiPrefsChange({
                          default_citation_guides: !uiPrefs.default_citation_guides,
                        })
                      }
                    >
                      <span className="v2-switch-thumb" />
                    </button>
                  </div>

                  <CompletionAlertSetting language={language} enabled={uiPrefs.notify_on_complete}
                    shell={shell} save={onUiPrefsChange} />
                </section>

                <DesktopPreferences shell={shell} openPlugins={() => navigate("plugins")} />
                {effectiveHarness && <section className="v2-st-section">
                  <div className="v2-st-section-head">
                    <h4>{t(language, "settings.general.secDefaults")}</h4>
                  </div>

                  <div className="v2-setting-row" data-setting="defaultWrite">
                    <div className="v2-setting-info">
                      <span className="v2-setting-label">{t(language, "settings.general.defaultWrite")}</span>
                      <span className="v2-setting-desc">{t(language, "settings.general.defaultWriteHint")}</span>
                    </div>
                    <div className="v2-seg-pills" role="group" aria-label={t(language, "settings.general.defaultWrite")}>
                      {(
                        [
                          ["controlled_write", t(language, "settings.general.writeControlled")],
                          ["read_only", t(language, "settings.general.writeReadOnly")],
                        ] as ReadonlyArray<[DefaultPermissionMode, string]>
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          disabled={savingSafety}
                          aria-pressed={effectiveHarness.safety.default_permission_mode === val}
                          className={effectiveHarness.safety.default_permission_mode === val ? "v2-seg-pill active" : "v2-seg-pill"}
                          onClick={() =>
                            void patchSafety(
                              { default_permission_mode: val },
                              language === "en" ? `Default write mode: ${label}` : `默认写入模式：${label}`,
                            )
                          }
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="v2-setting-row" data-setting="defaultKbOnly">
                    <div className="v2-setting-info">
                      <SettingLabel en={en} label={t(language, "settings.general.defaultKbOnly")} hint={t(language, "settings.general.defaultKbOnlyHint")} />
                    </div>
                    <button
                      type="button"
                      role="switch" aria-label={t(language, "settings.general.defaultKbOnly")}
                      disabled={savingSafety}
                      aria-checked={effectiveHarness.safety.default_strict_grounding}
                      className={
                        effectiveHarness.safety.default_strict_grounding
                          ? "v2-switch on"
                          : "v2-switch"
                      }
                      onClick={() =>
                        void patchSafety(
                          {
                            default_strict_grounding:
                              !effectiveHarness.safety.default_strict_grounding,
                          },
                          effectiveHarness.safety.default_strict_grounding
                            ? (language === "en" ? "Strict KB-only default disabled" : "已关闭默认仅限知识库")
                            : (language === "en" ? "Strict KB-only default enabled" : "已开启默认仅限知识库"),
                        )
                      }
                    >
                      <span className="v2-switch-thumb" />
                    </button>
                  </div>
                </section>}
              </div>
            ) : null}

            {/* ---------- 2. 外观 ---------- */}
            {resolvedTab === "appearance" ? (
              <div className="v2-settings-pane st-appearance">
                <div className="v2-setting-row" data-setting="theme">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">{t(language, "settings.appearance.theme")}</span>
                  </div>
                  <div className="v2-seg-pills" role="group" aria-label={t(language, "settings.appearance.theme")}>
                    {(
                      [
                        ["system", t(language, "settings.appearance.themeSystem")],
                        ["light", t(language, "settings.appearance.themeLight")],
                        ["dark", t(language, "settings.appearance.themeDark")],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        aria-pressed={themeMode === val}
                        className={themeMode === val ? "v2-seg-pill active" : "v2-seg-pill"}
                        onClick={() => onThemeModeChange(val)}
                      >
                        <span className={"st-sample " + val} aria-hidden="true">
                          <span className="st-demo light"><i /><i /></span>
                          <span className="st-demo dark"><i /><i /></span>
                        </span>
                        <span className="st-theme-label">{label}
                          {themeMode === val && <CheckIcon width={14} height={14} />}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="v2-setting-row" data-setting="font"
                  data-settings-draft={fontSave?.state === "saving" ? "saving" : undefined}>
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">{t(language, "settings.appearance.font")}</span>
                    {fontSave?.state === "failed" ? <span className="v2-setting-desc" role="alert">
                      {en ? "Couldn’t save text size. " : "字号未保存。"}
                      <button type="button" className="v2-ghost-pill" onClick={() => void saveFont(fontSave.scale)}>
                        {en ? "Retry" : "重试"}
                      </button>
                    </span> : <span className="v2-setting-desc" role="status">
                      {fontSave?.state === "saving" ? (en ? "Saving…" : "保存中…")
                        : fontSave?.state === "saved" && fontSave.scale === fontScale ? (en ? "Saved" : "已保存")
                        : t(language, "settings.appearance.fontHint")}
                    </span>}
                  </div>
                  <div className="v2-seg-pills" role="group" aria-label={t(language, "settings.appearance.font")}>
                    {([["sm", 90], ["md", 100], ["lg", 110], ["xl", 125]] as const).map(([val, size]) => (
                      <button type="button" key={val} disabled={fontSave?.state === "saving"}
                        aria-pressed={fontScale === val}
                        className={fontScale === val ? "v2-seg-pill active" : "v2-seg-pill"}
                        onClick={() => void saveFont(val)}>
                        {size}%
                      </button>
                    ))}
                  </div>
                </div>

                <div className="v2-setting-row" data-setting="codeFont">
                  <div className="v2-setting-info">
                    <SettingLabel en={en} label={t(language, "settings.appearance.codeFont")} hint={t(language, "settings.appearance.codeFontHint")} />
                  </div>
                  <div className="v2-seg-pills" role="group" aria-label={t(language, "settings.appearance.codeFont")}>
                    {(
                      [
                        ["compact", t(language, "settings.appearance.compact")],
                        ["normal", t(language, "settings.appearance.normal")],
                        ["relaxed", t(language, "settings.appearance.relaxed")],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        aria-pressed={uiPrefs.code_font_scale === val}
                        className={uiPrefs.code_font_scale === val ? "v2-seg-pill active" : "v2-seg-pill"}
                        onClick={() => onUiPrefsChange({ code_font_scale: val })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="v2-setting-row" data-setting="language">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">{t(language, "settings.appearance.language")}</span>
                  </div>
                  <div className="v2-seg-pills" role="group" aria-label={t(language, "settings.appearance.language")}>
                    <button
                      type="button"
                      aria-pressed={language === "zh"}
                      className={language === "zh" ? "v2-seg-pill active" : "v2-seg-pill"}
                      onClick={() => onLanguageChange("zh")}
                    >
                      {en ? "Simplified Chinese" : "简体中文"}
                    </button>
                    <button
                      type="button"
                      aria-pressed={language === "en"}
                      className={language === "en" ? "v2-seg-pill active" : "v2-seg-pill"}
                      onClick={() => onLanguageChange("en")}
                    >
                      English
                    </button>
                  </div>
                </div>

                <div className="v2-setting-row" data-setting="motion">
                  <div className="v2-setting-info">
                    <SettingLabel en={en} label={t(language, "settings.appearance.motion")} hint={t(language, "settings.appearance.motionHint")} />
                  </div>
                  <div className="v2-seg-pills" role="group" aria-label={t(language, "settings.appearance.motion")}>
                    <button
                      type="button"
                      aria-pressed={uiPrefs.motion_pref === "system"}
                      className={uiPrefs.motion_pref === "system" ? "v2-seg-pill active" : "v2-seg-pill"}
                      onClick={() => onUiPrefsChange({ motion_pref: "system" })}
                    >
                      {t(language, "settings.appearance.motionSystem")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={uiPrefs.motion_pref === "reduced"}
                      className={uiPrefs.motion_pref === "reduced" ? "v2-seg-pill active" : "v2-seg-pill"}
                      onClick={() => onUiPrefsChange({ motion_pref: "reduced" })}
                    >
                      {t(language, "settings.appearance.motionReduced")}
                    </button>
                  </div>
                </div>
                {local && <TranslationSettings en={en} />}
              </div>
            ) : null}

            {/* ---------- 3. 键盘快捷键 ---------- */}
            {resolvedTab === "shortcuts" && !retry ? (
              <ShortcutsSettingsPanel
                sendKeyMode={uiPrefs.send_key}
                language={language}
                canManage={canManage}
                desktopTerminalAvailable={desktopTerminalAvailable}
                {...(effectiveHarness?.shortcuts ? { customShortcuts: effectiveHarness.shortcuts } : {})}
                onSaveShortcuts={patchShortcuts}
                onResetAllShortcuts={resetAllShortcuts}
              />
            ) : null}

            {/* ---------- 4. 模型与 RAG ---------- */}
            {resolvedTab === "setup" && local && (
              <SetupAssistant en={en} confirmLeave={leavePanel}
                openTab={tab => {
                  if (tab === "models" || tab === "add-api" || tab === "embedding") {
                    leavePanel(() => {
                      selectTab("models");
                      setModelSubTab(tab === "embedding" ? "embedding" : "llm");
                      setSetupOrigin(tab === "add-api" ? "add-api" : "manual");
                    });
                  } else navigate(tab);
                }}
                onSaved={saved => {
                onModelRegistryUpdated(saved.registry);
                onHarnessSettingsUpdated(saved.harness);
                onRagSettingsUpdated?.(saved.rag);
              }}/>
            )}
            {resolvedTab === "models" && canManage && modelRegistry ? (
              <ModelConfigPanel
                registry={modelRegistry}
                localOwner={local}
                onRegistryUpdated={onModelRegistryUpdated}
                partitions={partitions}
                ragSettings={ragSettings}
                subTab={modelSubTab}
                startAdding={setupOrigin === "add-api"}
                onSubTabChange={next => { if (next !== modelSubTab) leavePanel(() => setModelSubTab(next), true); }}
                onDiscardChanges={leave => setDiscard({ leave })}
                language={language}
                initialRecallPartitionId={initialRecallPartitionId}
                {...(onRagSettingsUpdated ? { onRagSettingsUpdated } : {})}
                {...(onPartitionUpdated ? { onPartitionUpdated } : {})}
                onOpenPartition={onOpenPartition && (id => leavePanel(() => onOpenPartition(id)))}
                {...(onNotify ? { onNotify } : {})}
              />
            ) : null}

            {/* ---------- 5. 指令与性格 ---------- */}
            {resolvedTab === "instructions" && effectiveHarness ? (
              <InstructionsSettingsPanel
                language={language}
                settings={effectiveHarness}
                onUpdated={onHarnessSettingsUpdated}
                {...(onNotify ? { onNotify } : {})}
              />
            ) : null}

            {/* ---------- 6. 编排与预算 ---------- */}
            {resolvedTab === "orchestration" && effectiveHarness ? (
              <OrchestrationSettingsPanel
                settings={effectiveHarness}
                onUpdated={onHarnessSettingsUpdated}
                autoCompactTokens={autoCompactTokens}
                compactPresets={compactPresets}
                {...(modelContextLimit ? { modelContextLimit } : {})}
                language={language}
                onCompactThresholdChange={onCompactThresholdChange}
                health={health}
                {...(onNotify ? { onNotify } : {})}
              />
            ) : null}

            {resolvedTab === "plugins" && canManage ? (
              <PluginsSettingsPanel language={language} local={local} onPluginsChanged={onPluginsChanged}
                page={pluginPage} onPageChange={next => leavePanel(() => { setPluginPage(next); setFocusHit(null); })}
                onPluginExample={onPluginExample} onOpenTerminal={onOpenTerminal} />
            ) : null}

            {/* ---------- 7. 跨端接入 ---------- */}
            {resolvedTab === "interop" && canManage ? (
              <InteropSettingsPanel
                en={en}
                {...(onReviewSuggestions ? { onReviewSuggestions: () => leavePanel(() => {
                  closeSettings();
                  onReviewSuggestions();
                }) } : {})}
                view={!local && (interopView === "local" || interopView === "mobile") ? "pack" : interopView}
                onViewChange={view => { if (view !== interopView) leavePanel(() => setInteropView(view)); }}
                partitions={partitions}
                mcpEndpoint={mcpEndpoint}
                briefEndpoint={briefEndpoint}
                local={local}
                {...(onNotify ? { onNotify } : {})}
              />
            ) : null}

            {/* ---------- 8. 安全与权限 ---------- */}
            {resolvedTab === "security" ? (
              <div className="v2-settings-pane">
                <div className="v2-setting-row" data-setting="mode">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">{t(language, "settings.security.mode")}</span>
                    <span className="v2-setting-desc">
                      {authMode === "local"
                        ? t(language, "settings.security.modeLocal")
                        : authSession?.authenticated || (authMode === "legacy" && canManage)
                          ? t(language, "settings.security.modeServerOwner")
                          : t(language, "settings.security.modeServerGuest")}
                    </span>
                  </div>
                  <div className="v2-btn-row">
                    {(authMode === "legacy" && !canManage) || (authSession?.can_login_with_token && !authSession.authenticated) ? (
                      <button type="button" className="v2-btn-pill primary" onClick={onOpenLogin}>
                        {t(language, "topbar.ownerLogin")}
                      </button>
                    ) : null}
                    {(authMode === "legacy" && canManage) || (authSession?.can_logout && authSession.auth_method !== "local_auto") ? (
                      <button type="button" className="v2-btn-pill" onClick={onLogout}>
                        {t(language, "settings.security.logout")}
                      </button>
                    ) : null}
                    {authMode === "local" ? (
                      <span className="v2-pill-tag confirmed">{language === "en" ? "This device" : "当前设备"}</span>
                    ) : null}
                  </div>
                </div>

                {effectiveHarness ? (
                  <>
                    <div className="v2-setting-row" data-setting="webSearch">
                      <div className="v2-setting-info">
                        <span className="v2-setting-label">{t(language, "settings.security.webSearch")}</span>
                        <span className="v2-setting-desc">{t(language, "settings.security.webSearchHint")}</span>
                      </div>
                      <button
                        type="button"
                        role="switch" aria-label={t(language, "settings.security.webSearch")}
                        disabled={savingSafety}
                        aria-checked={effectiveHarness.safety.allow_web_search}
                        className={
                          effectiveHarness.safety.allow_web_search ? "v2-switch on" : "v2-switch"
                        }
                        onClick={() =>
                          void patchSafety(
                            { allow_web_search: !effectiveHarness.safety.allow_web_search },
                            effectiveHarness.safety.allow_web_search
                              ? (language === "en" ? "Web search disabled (offline)" : "已关闭站外联网检索")
                              : (language === "en" ? "Web search enabled" : "已开启站外联网检索"),
                          )
                        }
                      >
                        <span className="v2-switch-thumb" />
                      </button>
                    </div>

                    <div className="v2-setting-row" data-setting="autoProfile">
                      <div className="v2-setting-info">
                        <span className="v2-setting-label">{t(language, "settings.security.autoProfile")}</span>
                        <span className="v2-setting-desc">{t(language, "settings.security.autoProfileHint")}</span>
                      </div>
                      <button
                        type="button"
                        role="switch" aria-label={t(language, "settings.security.autoProfile")}
                        disabled={savingSafety}
                        aria-checked={effectiveHarness.safety.auto_extract_profile_drafts}
                        className={
                          effectiveHarness.safety.auto_extract_profile_drafts
                            ? "v2-switch on"
                            : "v2-switch"
                        }
                        onClick={() =>
                          void patchSafety(
                            {
                              auto_extract_profile_drafts:
                                !effectiveHarness.safety.auto_extract_profile_drafts,
                            },
                            effectiveHarness.safety.auto_extract_profile_drafts
                              ? (language === "en" ? "Auto profile synthesis paused" : "已暂停自动归纳画像草稿")
                              : (language === "en" ? "Auto profile synthesis enabled" : "已开启自动归纳画像草稿"),
                          )
                        }
                      >
                        <span className="v2-switch-thumb" />
                      </button>
                    </div>

                    {local && <div className="v2-setting-row" data-setting="autoAnnotate">
                      <div className="v2-setting-info">
                        <span className="v2-setting-label">{t(language, "settings.security.autoAnnotate")}</span>
                        <span className="v2-setting-desc">{t(language, "settings.security.autoAnnotateHint")}</span>
                      </div>
                      <button
                        type="button"
                        role="switch" aria-label={t(language, "settings.security.autoAnnotate")}
                        disabled={savingSafety}
                        aria-checked={effectiveHarness.safety.auto_approve_local_agent_annotations}
                        className={
                          effectiveHarness.safety.auto_approve_local_agent_annotations
                            ? "v2-switch on"
                            : "v2-switch"
                        }
                        onClick={() =>
                          void patchSafety(
                            {
                              auto_approve_local_agent_annotations:
                                !effectiveHarness.safety.auto_approve_local_agent_annotations,
                            },
                            effectiveHarness.safety.auto_approve_local_agent_annotations
                              ? (language === "en" ? "Local agent annotations require review" : "已关闭本机 Agent 批注免审")
                              : (language === "en" ? "Local agent annotations auto-activated" : "已开启本机 Agent 批注免审"),
                          )
                        }
                      >
                        <span className="v2-switch-thumb" />
                      </button>
                    </div>}
                  </>
                ) : null}

                <div className="v2-setting-row" data-setting="redlinesTitle">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">{t(language, "settings.security.redlinesTitle")}</span>
                    <span className="v2-setting-desc">
                      {language === "en"
                        ? "Agents cannot access an entire home folder, delete files or run arbitrary commands."
                        : "不能挂载整个用户目录。智能体不能删除文件或执行任意命令。"}
                    </span>
                  </div>
                  <span className="v2-pill-tag confirmed">{language === "en" ? "Locked" : "内核锁定"}</span>
                </div>
              </div>
            ) : null}

            {/* ---------- 9. 存储与数据 ---------- */}
            {resolvedTab === "storage" && canManage ? (
              <StorageSettingsPanel
                language={language}
                local={local}
                onDeleteArchived={onDeleteArchived}
                {...(onNotify ? { onNotify } : {})}
                {...(onSessionsChanged ? { onSessionsChanged } : {})}
                {...(onPartitionUpdated ? { onWorkspacesChanged: onPartitionUpdated } : {})}
              />
            ) : null}

            {/* ---------- 10. 诊断日志 ---------- */}
            {resolvedTab === "logs" && canManage ? (
              <div className="v2-settings-pane">
                <LogsPanel en={en} canManage={canManage} />
              </div>
            ) : null}

            {/* ---------- 11. 使用帮助 ---------- */}
            {resolvedTab === "help" && canManage ? (
              <Suspense
                fallback={
                  <div className="v2-st-empty" role="status">
                    {t(language, "settings.help.loading")}
                  </div>
                }
              >
                <LazyUsageHelp
                  key={helpKey}
                  initial={helpPosition}
                  language={language}
                  canManage={canManage}
                  guideLinesShortcut={resolvedShortcuts.toggle_guide_lines}
                  local={local}
                  desktop={health?.desktop_host === true}
                  onNavigateTab={followHelp}
                  onReplayGuide={onReplayGuide}
                />
              </Suspense>
            ) : null}

            {/* ---------- 12. 关于 ---------- */}
            {resolvedTab === "about" ? (
              <div className="v2-settings-pane">
                <section className="v2-about-hero">
                  <div className="v2-about-badge" aria-hidden="true">
                    <SavaletMark framed width={54} height={54} />
                  </div>
                  <div className="v2-about-head">
                    <h4>{en ? "Savalet" : "Savalet · 知侍"}</h4>
                    <p>
                      {language === "en" ? "Your local library, conversations and preferences." : "在本机管理知识库、对话和偏好，按需分享给外部 Agent。"}
                    </p>
                  </div>
                </section>

                {canManage && health?.desktop_host && <DesktopUpdates updates={updates} en={language === "en"} />}
                {canManage && <div className="v2-about-grid">
                  <div className="v2-about-metric">
                    <span className="v2-about-metric-label">{en ? "Data service" : "数据面守护进程"}</span>
                    <strong className="v2-about-metric-val">
                      {health?.ipc?.ok ? `savaletd v${health.ipc.version ?? "0.1"}` : en ? "Disconnected" : "未连接"}
                    </strong>
                  </div>
                  <div className="v2-about-metric">
                    <span className="v2-about-metric-label">{en ? "Workspaces ready" : "就绪工作区"}</span>
                    <strong className="v2-about-metric-val">
                      {health?.ipc?.workspaces_ready ?? health?.workspaces_count ?? 0}{en ? "" : " 个目录"}
                    </strong>
                  </div>
                  <div className="v2-about-metric">
                    <span className="v2-about-metric-label">{en ? "Deployment" : "使用环境"}</span>
                    <strong className="v2-about-metric-val">
                      {authMode === "local" ? en ? "Personal" : "个人版" : en ? "Server" : "服务器版"}
                    </strong>
                  </div>
                  <div className="v2-about-metric">
                    <span className="v2-about-metric-label">{en ? "Fast / main model" : "快速与主力模型"}</span>
                    <strong className="v2-about-metric-val">
                      {health?.llm?.fast_model || "—"} / {health?.llm?.main_model || "—"}
                    </strong>
                  </div>
                </div>}

                <div className="v2-st-list-card">
                  <div className="v2-st-detail-row">
                    <div className="v2-st-detail-main">
                      <div className="v2-st-detail-title">
                        <strong>{en ? "Data location" : "数据位置"}</strong>
                      </div>
                      <div className="v2-st-detail-desc">
                        {authMode === "local" && canManage
                          ? en ? "Installed and development builds store chats, libraries and models separately. Check Storage for the current paths." : "安装版和开发版分别保存对话、知识库和模型设置。当前路径见「存储与数据」。"
                          : en ? "This server manages your data. The administrator controls access." : "资料由当前服务器管理，访问权限由管理员设置。"}
                      </div>
                    </div>
                  </div>
                  <div className="v2-st-detail-row">
                    <div className="v2-st-detail-main">
                      <div className="v2-st-detail-title">
                        <strong>{en ? "Access limits" : "非破坏性与零越权承诺"}</strong>
                      </div>
                      <div className="v2-st-detail-desc">
                        {en ? "Agents cannot access an entire home folder, delete files, run arbitrary shell commands or load untrusted plugins. External agents can read authorized content and submit profile drafts."
                          : "禁止挂载整个主目录、删除文件、执行任意 Shell 命令和加载不可信插件。外部 Agent 可读取授权内容并提交画像草稿。"}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
