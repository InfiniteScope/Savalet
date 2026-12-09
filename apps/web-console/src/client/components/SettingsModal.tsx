/**
 * 统一设置工作台（v2.5 · 固定尺寸 · 分类侧栏 + 图标 + 搜索 + Harness 深度个性化）。
 *
 * - 无论切换哪个设置栏目，模态窗口始终保持固定宽高，杜绝跳动与缩放；
 * - 左侧按「个人与交互 / 智能体与编排 / 互联与安全 / 存储与运维」四类分组，每项配备专属线性 SVG 图标并支持实时关键词检索；
 * - 严格零内联样式，完全兼容严格 CSP（`style-src 'self'`）。
 */

import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { saveHarnessSettings } from "../lib/api.ts";
import type { FontScale, ThemeMode, UiLanguage } from "../lib/theme.ts";
import type { UiPreferences } from "../lib/ui-prefs.ts";
import type {
  AuthMode,
  AuthSessionState,
  DefaultPermissionMode,
  HarnessSafetySettings,
  HarnessSettingsSnapshot,
  HealthPayload,
  KnowledgePartitionInfo,
  ModelRegistrySnapshot,
  RagSettingsSnapshot,
} from "../lib/types.ts";
import {
  InstructionsSettingsPanel,
  InteropSettingsPanel,
  OrchestrationSettingsPanel,
  ShortcutsSettingsPanel,
  StorageSettingsPanel,
} from "./HarnessSettingsPanels.tsx";
import { PluginsSettingsPanel } from "./PluginsSettingsPanel.tsx";
import { LogsPanel } from "./LogsPanel.tsx";
import { ModelConfigPanel, type ModelConfigSubTab } from "./ModelConfigPanel.tsx";
import {
  CloseIcon,
  CpuIcon,
  DatabaseIcon,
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
  | "about";

export interface SettingsModalProps {
  open: boolean;
  activeTab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
  fontScale: FontScale;
  onFontScaleChange: (scale: FontScale) => void;
  language: UiLanguage;
  onLanguageChange: (lang: UiLanguage) => void;
  uiPrefs: UiPreferences;
  onUiPrefsChange: (patch: Partial<UiPreferences>) => void;
  harnessSettings: HarnessSettingsSnapshot | null;
  onHarnessSettingsUpdated: (next: HarnessSettingsSnapshot) => void;
  autoCompactTokens: number;
  compactPresets: number[];
  onCompactThresholdChange: (tokens: number) => void;
  health: HealthPayload | null;
  modelRegistry: ModelRegistrySnapshot | null;
  onModelRegistryUpdated: (snapshot: ModelRegistrySnapshot) => void;
  ragSettings?: RagSettingsSnapshot | null;
  onRagSettingsUpdated?: (next: RagSettingsSnapshot) => void;
  partitions?: KnowledgePartitionInfo[];
  onPartitionUpdated?: () => Promise<void> | void;
  onSessionsChanged?: () => Promise<void> | void;
  onPluginsChanged?: () => Promise<void> | void;
  initialModelSubTab?: ModelConfigSubTab;
  initialRecallPartitionId?: string | null;
  onNotify?: (message: string) => void;
  authMode: AuthMode;
  authSession: AuthSessionState | null;
  canManage: boolean;
  onOpenLogin: () => void;
  onLogout: () => void;
}

interface SettingsNavItem {
  id: SettingsTab;
  label: string;
  heading: string;
  subtitle: string;
  ownerOnly: boolean;
  keywords: string;
  icon: (size: number) => ReactNode;
}

interface SettingsNavGroup {
  id: string;
  title: string;
  items: SettingsNavItem[];
}

const NAV_GROUPS: SettingsNavGroup[] = [
  {
    id: "personal",
    title: "个人与交互",
    items: [
      {
        id: "general",
        label: "常规",
        heading: "常规与交互偏好",
        subtitle: "发送快捷键、执行轨迹展开、完成提醒与新建对话默认行为。",
        ownerOnly: true,
        keywords: "general 常规 发送 enter ctrl 通知 轨迹 思考 辅助线 新建对话",
        icon: (s) => <SlidersIcon width={s} height={s} />,
      },
      {
        id: "appearance",
        label: "外观",
        heading: "外观与语言",
        subtitle: "深浅色主题、正文字号、代码块密度、界面语言与动效偏好。",
        ownerOnly: false,
        keywords: "appearance 外观 主题 深色 浅色 跟随系统 字号 代码 语言 动效 font theme",
        icon: (s) => <PaletteIcon width={s} height={s} />,
      },
      {
        id: "shortcuts",
        label: "键盘快捷键",
        heading: "键盘快捷键",
        subtitle: "高频工作台快捷键速查，随发送键设置自动同步。",
        ownerOnly: false,
        keywords: "shortcuts 快捷键 keyboard ctrl 组合键 导航",
        icon: (s) => <KeyboardIcon width={s} height={s} />,
      },
    ],
  },
  {
    id: "agent",
    title: "智能体与编排",
    items: [
      {
        id: "models",
        label: "模型与 RAG",
        heading: "模型配置与 RAG",
        subtitle: "管理大语言模型、向量模型、重排接口、全局 RAG 参数与零成本召回测试。",
        ownerOnly: true,
        keywords: "models 模型配置 rag llm embedding 向量 rerank 重排 召回测试 分块 top-k",
        icon: (s) => <CpuIcon width={s} height={s} />,
      },
      {
        id: "instructions",
        label: "指令与性格",
        heading: "指令与性格",
        subtitle: "定制回答风格、默认语言、引用密度与全局自定义指令（类似 CLAUDE.md）。",
        ownerOnly: true,
        keywords: "instructions 指令 性格 风格 提示词 prompt claude.md agents.md 引用密度 语言",
        icon: (s) => <SparklesDocIcon width={s} height={s} />,
      },
      {
        id: "orchestration",
        label: "编排与预算",
        heading: "编排与预算",
        subtitle: "控制 Agent 最大步数、温度、推理深度、输出上限、超时与上下文压缩策略。",
        ownerOnly: true,
        keywords:
          "orchestration 编排 预算 步数 steps temperature 温度 reasoning 推理 上下文 压缩 context token 路由",
        icon: (s) => <WorkflowIcon width={s} height={s} />,
      },
      {
        id: "plugins",
        label: "官方插件",
        heading: "官方插件",
        subtitle: "",
        ownerOnly: true,
        keywords: "插件 官方插件 plugin tools hooks research",
        icon: (s) => <PuzzlePluginIcon width={s} height={s} />,
      },
    ],
  },
  {
    id: "interop_security",
    title: "互联与安全",
    items: [
      {
        id: "interop",
        label: "跨端接入",
        heading: "跨端接入与镜像",
        subtitle: "自由选择无服务 CLI+Skill、离线直读 MCP stdio、常驻 HTTP 或静态上下文镜像导出。",
        ownerOnly: true,
        keywords:
          "mcp 跨端 接入 cli skill 离线 sqlite context pack 镜像 导出 claude opencode codex kimi deepseek antigravity stdio http brief",
        icon: (s) => <PlugIcon width={s} height={s} />,
      },
      {
        id: "security",
        label: "安全与权限",
        heading: "安全与权限",
        subtitle: "鉴权会话、默认写入护栏、站外联网开关、自动画像提炼与内核安全红线。",
        ownerOnly: false,
        keywords: "security 安全 权限 鉴权 登录 退出 只读 写入 联网 画像 草稿 红线",
        icon: (s) => <ShieldIcon width={s} height={s} />,
      },
    ],
  },
  {
    id: "ops",
    title: "存储与运维",
    items: [
      {
        id: "storage",
        label: "存储与数据",
        heading: "存储与数据",
        subtitle: "本机数据位置与磁盘构成可视化、已归档对话管理与安全清理维护。",
        ownerOnly: true,
        keywords: "storage 存储 磁盘 占用 数据 归档 archived 清理 日志 附件 sqlite 默认笔记 笔记目录 工作区",
        icon: (s) => <DatabaseIcon width={s} height={s} />,
      },
      {
        id: "logs",
        label: "诊断日志",
        heading: "诊断日志",
        subtitle: "按级别与来源筛选服务端、savaletd 守护进程与检索诊断记录。",
        ownerOnly: true,
        keywords: "logs 日志 诊断 排查 报错 debug error savaletd",
        icon: (s) => <TerminalDocIcon width={s} height={s} />,
      },
      {
        id: "about",
        label: "关于",
        heading: "关于 Savalet",
        subtitle: "本地优先的个人知识库 Agent Harness · 运行状态与架构边界说明。",
        ownerOnly: false,
        keywords: "about 关于 版本 架构 savalet 知侍",
        icon: (s) => <InfoCircleIcon width={s} height={s} />,
      },
    ],
  },
];

const ALL_NAV_ITEMS: SettingsNavItem[] = NAV_GROUPS.flatMap((g) => g.items);

const FALLBACK_HARNESS_SETTINGS: HarnessSettingsSnapshot = {
  schema_version: "savalet.harness_settings.v1",
  updated_at: "",
  instructions: {
    tone: "partner",
    output_language: "auto",
    citation_density: "standard",
    custom_prompt: "",
  },
  orchestration: {
    max_agent_steps: 4,
    max_output_tokens: 0,
    temperature: 0.2,
    reasoning_effort: "auto",
    step_timeout_sec: 60,
    compaction_tail_turns: 4,
    enable_model_router_fallback: true,
  },
  safety: {
    default_permission_mode: "controlled_write",
    default_strict_grounding: false,
    allow_web_search: true,
    auto_extract_profile_drafts: true,
    auto_approve_local_agent_annotations: false,
  },
};

export function SettingsModal({
  open,
  activeTab,
  onTabChange,
  onClose,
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
  onCompactThresholdChange,
  health,
  modelRegistry,
  onModelRegistryUpdated,
  ragSettings = null,
  onRagSettingsUpdated,
  partitions = [],
  onPartitionUpdated,
  onSessionsChanged,
  onPluginsChanged,
  initialModelSubTab = "llm",
  initialRecallPartitionId = null,
  onNotify,
  authMode,
  authSession,
  canManage,
  onOpenLogin,
  onLogout,
}: SettingsModalProps) {
  const [modelSubTab, setModelSubTab] = useState<ModelConfigSubTab>(initialModelSubTab);
  const [searchQuery, setSearchQuery] = useState("");
  const [savingSafety, setSavingSafety] = useState(false);

  useEffect(() => {
    setModelSubTab(initialModelSubTab);
  }, [initialModelSubTab, open]);

  useEffect(() => {
    if (!open) setSearchQuery("");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const effectiveHarness = harnessSettings ?? FALLBACK_HARNESS_SETTINGS;

  // 若当前处于访客视角但 activeTab 指向仅主人可见栏目，安全回落至「外观」。
  const activeMeta = useMemo(() => {
    const found = ALL_NAV_ITEMS.find((item) => item.id === activeTab);
    if (!found || (found.ownerOnly && !canManage)) {
      return ALL_NAV_ITEMS.find((item) => item.id === "appearance")!;
    }
    return found;
  }, [activeTab, canManage]);

  const filteredGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return NAV_GROUPS.map((group) => {
      const items = group.items.filter((item) => {
        if (item.ownerOnly && !canManage) return false;
        if (!q) return true;
        return (
          item.label.toLowerCase().includes(q) ||
          item.heading.toLowerCase().includes(q) ||
          item.subtitle.toLowerCase().includes(q) ||
          item.keywords.toLowerCase().includes(q)
        );
      });
      return { ...group, items };
    }).filter((g) => g.items.length > 0);
  }, [canManage, searchQuery]);

  if (!open) return null;

  const origin =
    typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8787";
  const mcpEndpoint = `${origin}/mcp`;
  const briefEndpoint = `${origin}/api/context/brief`;

  async function patchSafety(patch: Partial<HarnessSafetySettings>, toastText: string) {
    if (!canManage || savingSafety) return;
    setSavingSafety(true);
    try {
      const res = await saveHarnessSettings({ safety: patch });
      onHarnessSettingsUpdated(res.settings);
      onNotify?.(toastText);
    } catch (err) {
      onNotify?.(err instanceof Error ? `更新设置失败：${err.message}` : "更新安全设置失败");
    } finally {
      setSavingSafety(false);
    }
  }

  async function handleToggleDesktopNotify() {
    if (uiPrefs.notify_on_complete) {
      onUiPrefsChange({ notify_on_complete: false });
      onNotify?.("已关闭后台完成桌面通知");
      return;
    }
    if (typeof window === "undefined" || !("Notification" in window)) {
      onNotify?.("当前浏览器环境不支持桌面通知");
      return;
    }
    if (Notification.permission === "granted") {
      onUiPrefsChange({ notify_on_complete: true });
      onNotify?.("已开启后台完成桌面通知");
      return;
    }
    if (Notification.permission === "denied") {
      onNotify?.("浏览器已禁止此站点通知权限，请在地址栏权限设置中开启");
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm === "granted") {
        onUiPrefsChange({ notify_on_complete: true });
        onNotify?.("已授权并开启后台完成桌面通知");
      } else {
        onNotify?.("未授予通知权限，保持关闭");
      }
    } catch {
      onNotify?.("无法请求桌面通知权限");
    }
  }

  const resolvedTab = activeMeta.id;

  return (
    <div
      className="v2-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-heading"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {/* 固定宽高工作台窗口，切换任何标签均不改变外部尺寸 */}
      <div className="v2-modal-card">
        <aside className="v2-modal-nav" aria-label="设置导航">
          <div className="v2-modal-nav-top">
            <div className="v2-modal-nav-title">设置</div>
            <div className="v2-modal-search">
              <SearchIcon width={14} height={14} className="v2-modal-search-icon" />
              <input
                type="search"
                className="v2-modal-search-input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && filteredGroups[0]?.items[0]) {
                    onTabChange(filteredGroups[0].items[0].id);
                  }
                }}
                placeholder="搜索设置…"
                aria-label="搜索设置"
              />
            </div>
          </div>

          <div className="v2-modal-nav-scroll" role="tablist" aria-label="设置分类">
            {filteredGroups.length === 0 ? (
              <div className="v2-modal-nav-empty">没有找到匹配的设置项</div>
            ) : (
              filteredGroups.map((group) => (
                <div key={group.id} className="v2-modal-cat">
                  <div className="v2-modal-cat-title">{group.title}</div>
                  {group.items.map((item) => {
                    const active = resolvedTab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={active ? "v2-modal-tab active" : "v2-modal-tab"}
                        onClick={() => onTabChange(item.id)}
                      >
                        <span className="v2-modal-tab-icon">{item.icon(15)}</span>
                        <span className="v2-modal-tab-label">{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </aside>

        <div className="v2-modal-content">
          <div className="v2-modal-header">
            <div className="v2-modal-header-text">
              <h3 id="settings-modal-heading">{activeMeta.heading}</h3>
              {activeMeta.subtitle && <p className="v2-modal-subtitle">{activeMeta.subtitle}</p>}
            </div>
            <button
              type="button"
              className="v2-icon-btn"
              onClick={onClose}
              title="关闭设置"
              aria-label="关闭设置"
            >
              <CloseIcon width={16} height={16} />
            </button>
          </div>

          <div className="v2-modal-body">
            {/* ---------- 1. 常规 ---------- */}
            {resolvedTab === "general" && canManage ? (
              <div className="v2-settings-pane">
                <section className="v2-st-section">
                  <div className="v2-st-section-head">
                    <h4>对话交互与效率</h4>
                  </div>

                  <div className="v2-setting-row">
                    <div className="v2-setting-info">
                      <span className="v2-setting-label">发送消息快捷键</span>
                      <span className="v2-setting-desc">
                        写长提示或贴代码时建议切换为「Ctrl / ⌘ + Enter 发送」，Enter 直接换行
                      </span>
                    </div>
                    <div className="v2-seg-pills">
                      <button
                        type="button"
                        className={uiPrefs.send_key === "enter" ? "v2-seg-pill active" : "v2-seg-pill"}
                        onClick={() => onUiPrefsChange({ send_key: "enter" })}
                      >
                        Enter 发送
                      </button>
                      <button
                        type="button"
                        className={
                          uiPrefs.send_key === "ctrl_enter" ? "v2-seg-pill active" : "v2-seg-pill"
                        }
                        onClick={() => onUiPrefsChange({ send_key: "ctrl_enter" })}
                      >
                        Ctrl/⌘ + Enter
                      </button>
                    </div>
                  </div>

                  <div className="v2-setting-row">
                    <div className="v2-setting-info">
                      <span className="v2-setting-label">默认展开执行轨迹与思考过程</span>
                      <span className="v2-setting-desc">
                        开启后，助手完成回复仍保持思考过程与工具调用详情展开，便于深度调试检索路径
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={uiPrefs.auto_expand_trace}
                      className={uiPrefs.auto_expand_trace ? "v2-switch on" : "v2-switch"}
                      onClick={() =>
                        onUiPrefsChange({ auto_expand_trace: !uiPrefs.auto_expand_trace })
                      }
                    >
                      <span className="v2-switch-thumb" />
                    </button>
                  </div>

                  <div className="v2-setting-row">
                    <div className="v2-setting-info">
                      <span className="v2-setting-label">启动时默认开启「证据引用辅助线」</span>
                      <span className="v2-setting-desc">
                        打开工作台时自动开启角标到右侧证据卡片的手绘虚线指引（亦可按 Ctrl+Shift+G 随时切换）
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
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

                  <div className="v2-setting-row">
                    <div className="v2-setting-info">
                      <span className="v2-setting-label">后台长回复完成桌面通知</span>
                      <span className="v2-setting-desc">
                        当你切去写代码或浏览其它窗口时，复杂多跳研究完成后发送一条轻量系统通知
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={uiPrefs.notify_on_complete}
                      className={uiPrefs.notify_on_complete ? "v2-switch on" : "v2-switch"}
                      onClick={() => void handleToggleDesktopNotify()}
                    >
                      <span className="v2-switch-thumb" />
                    </button>
                  </div>
                </section>

                <section className="v2-st-section">
                  <div className="v2-st-section-head">
                    <h4>新建对话默认行为</h4>
                    <span className="v2-muted-hint">持久化至本机，新建会话自动套用</span>
                  </div>

                  <div className="v2-setting-row">
                    <div className="v2-setting-info">
                      <span className="v2-setting-label">默认写入权限模式</span>
                      <span className="v2-setting-desc">
                        可在输入框左下角单轮覆盖；选择「严格只读」可确保日常问答绝不触发写入提案
                      </span>
                    </div>
                    <div className="v2-seg-pills">
                      {(
                        [
                          ["controlled_write", "受控写入"],
                          ["read_only", "严格只读"],
                        ] as ReadonlyArray<[DefaultPermissionMode, string]>
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          disabled={savingSafety}
                          className={
                            effectiveHarness.safety.default_permission_mode === val
                              ? "v2-seg-pill active"
                              : "v2-seg-pill"
                          }
                          onClick={() =>
                            void patchSafety(
                              { default_permission_mode: val },
                              `新建对话默认写入模式已设为「${label}」`,
                            )
                          }
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="v2-setting-row">
                    <div className="v2-setting-info">
                      <span className="v2-setting-label">默认开启「仅限知识库内回答」</span>
                      <span className="v2-setting-desc">
                        开启后新对话与公开访客默认严格依据知识库证据作答，未命中时不调用模型发散
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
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
                            ? "已关闭新对话默认严格仅限知识库"
                            : "已开启新对话默认严格仅限知识库",
                        )
                      }
                    >
                      <span className="v2-switch-thumb" />
                    </button>
                  </div>
                </section>
              </div>
            ) : null}

            {/* ---------- 2. 外观 ---------- */}
            {resolvedTab === "appearance" ? (
              <div className="v2-settings-pane">
                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">界面外观</span>
                    <span className="v2-setting-desc">
                      支持跟随系统深浅色，或手动固定为浅色（云雾翡翠）/ 深色（曜石翡翠）
                    </span>
                  </div>
                  <div className="v2-seg-pills">
                    {(
                      [
                        ["system", "跟随系统"],
                        ["light", "浅色"],
                        ["dark", "深色"],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className={themeMode === val ? "v2-seg-pill active" : "v2-seg-pill"}
                        onClick={() => onThemeModeChange(val)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">对话正文字号</span>
                    <span className="v2-setting-desc">
                      针对高分屏与 2K 显示器优化，全界面保持清晰可读字号下限
                    </span>
                  </div>
                  <div className="v2-seg-pills">
                    {(
                      [
                        ["sm", "紧凑"],
                        ["md", "标准"],
                        ["lg", "舒展"],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className={fontScale === val ? "v2-seg-pill active" : "v2-seg-pill"}
                        onClick={() => onFontScaleChange(val)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">代码块与等宽字体密度</span>
                    <span className="v2-setting-desc">
                      独立调节 Markdown 代码块、工具轨迹预览与配置片段的字号与行高
                    </span>
                  </div>
                  <div className="v2-seg-pills">
                    {(
                      [
                        ["compact", "紧凑"],
                        ["normal", "标准"],
                        ["relaxed", "舒展"],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className={
                          uiPrefs.code_font_scale === val ? "v2-seg-pill active" : "v2-seg-pill"
                        }
                        onClick={() => onUiPrefsChange({ code_font_scale: val })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">界面语言</span>
                    <span className="v2-setting-desc">切换主界面核心导航与提示语语言</span>
                  </div>
                  <div className="v2-seg-pills">
                    <button
                      type="button"
                      className={language === "zh" ? "v2-seg-pill active" : "v2-seg-pill"}
                      onClick={() => onLanguageChange("zh")}
                    >
                      简体中文
                    </button>
                    <button
                      type="button"
                      className={language === "en" ? "v2-seg-pill active" : "v2-seg-pill"}
                      onClick={() => onLanguageChange("en")}
                    >
                      English
                    </button>
                  </div>
                </div>

                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">过渡动效偏好</span>
                    <span className="v2-setting-desc">
                      「精简动效」关闭弹窗缩放与抽屉滑动过渡，带来更干脆的瞬时响应
                    </span>
                  </div>
                  <div className="v2-seg-pills">
                    <button
                      type="button"
                      className={
                        uiPrefs.motion_pref === "system" ? "v2-seg-pill active" : "v2-seg-pill"
                      }
                      onClick={() => onUiPrefsChange({ motion_pref: "system" })}
                    >
                      跟随系统
                    </button>
                    <button
                      type="button"
                      className={
                        uiPrefs.motion_pref === "reduced" ? "v2-seg-pill active" : "v2-seg-pill"
                      }
                      onClick={() => onUiPrefsChange({ motion_pref: "reduced" })}
                    >
                      精简动效
                    </button>
                  </div>
                </div>
              </div>
            ) : null}

            {/* ---------- 3. 键盘快捷键 ---------- */}
            {resolvedTab === "shortcuts" ? (
              <ShortcutsSettingsPanel sendKeyMode={uiPrefs.send_key} />
            ) : null}

            {/* ---------- 4. 模型与 RAG ---------- */}
            {resolvedTab === "models" && canManage ? (
              <ModelConfigPanel
                registry={modelRegistry}
                onRegistryUpdated={onModelRegistryUpdated}
                partitions={partitions}
                ragSettings={ragSettings}
                initialSubTab={modelSubTab}
                initialRecallPartitionId={initialRecallPartitionId}
                {...(onRagSettingsUpdated ? { onRagSettingsUpdated } : {})}
                {...(onPartitionUpdated ? { onPartitionUpdated } : {})}
                {...(onNotify ? { onNotify } : {})}
              />
            ) : null}

            {/* ---------- 5. 指令与性格 ---------- */}
            {resolvedTab === "instructions" && canManage ? (
              <InstructionsSettingsPanel
                settings={effectiveHarness}
                onUpdated={onHarnessSettingsUpdated}
                {...(onNotify ? { onNotify } : {})}
              />
            ) : null}

            {/* ---------- 6. 编排与预算 ---------- */}
            {resolvedTab === "orchestration" && canManage ? (
              <OrchestrationSettingsPanel
                settings={effectiveHarness}
                onUpdated={onHarnessSettingsUpdated}
                autoCompactTokens={autoCompactTokens}
                compactPresets={compactPresets}
                onCompactThresholdChange={onCompactThresholdChange}
                health={health}
                {...(onNotify ? { onNotify } : {})}
              />
            ) : null}

            {resolvedTab === "plugins" && canManage ? (
              <PluginsSettingsPanel {...(onPluginsChanged ? { onPluginsChanged } : {})} />
            ) : null}

            {/* ---------- 7. 跨端接入 ---------- */}
            {resolvedTab === "interop" && canManage ? (
              <InteropSettingsPanel
                mcpEndpoint={mcpEndpoint}
                briefEndpoint={briefEndpoint}
                authMode={authMode}
                {...(onNotify ? { onNotify } : {})}
              />
            ) : null}

            {/* ---------- 8. 安全与权限 ---------- */}
            {resolvedTab === "security" ? (
              <div className="v2-settings-pane">
                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">当前运行与鉴权模式</span>
                    <span className="v2-setting-desc">
                      {authMode === "local"
                        ? "本地部署模式：仅 127.0.0.1 回环请求自动换取 HttpOnly 主人会话。"
                        : authSession?.authenticated
                          ? "服务器部署模式：已通过 HttpOnly 会话验证为主人。"
                          : "服务器部署模式：当前为严格只读的公开访客视图。"}
                    </span>
                  </div>
                  <div className="v2-btn-row">
                    {authSession?.can_login_with_token && !authSession.authenticated ? (
                      <button type="button" className="v2-btn-pill primary" onClick={onOpenLogin}>
                        主人登录
                      </button>
                    ) : null}
                    {authSession?.can_logout ? (
                      <button type="button" className="v2-btn-pill" onClick={onLogout}>
                        退出登录
                      </button>
                    ) : null}
                    {authMode === "local" ? (
                      <span className="v2-pill-tag confirmed">Local Loopback</span>
                    ) : null}
                  </div>
                </div>

                {canManage ? (
                  <>
                    <div className="v2-setting-row">
                      <div className="v2-setting-info">
                        <span className="v2-setting-label">允许站外安全联网检索</span>
                        <span className="v2-setting-desc">
                          关闭后强制离线运行，所有外网搜索工具与 URL 抓取将被网关拦截（SSRF 防护始终启用）
                        </span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        disabled={savingSafety}
                        aria-checked={effectiveHarness.safety.allow_web_search}
                        className={
                          effectiveHarness.safety.allow_web_search ? "v2-switch on" : "v2-switch"
                        }
                        onClick={() =>
                          void patchSafety(
                            { allow_web_search: !effectiveHarness.safety.allow_web_search },
                            effectiveHarness.safety.allow_web_search
                              ? "已关闭站外安全联网检索（纯本地模式）"
                              : "已开启站外安全联网检索",
                          )
                        }
                      >
                        <span className="v2-switch-thumb" />
                      </button>
                    </div>

                    <div className="v2-setting-row">
                      <div className="v2-setting-info">
                        <span className="v2-setting-label">对话后自动提炼用户画像草稿</span>
                        <span className="v2-setting-desc">
                          后台以 0-LLM 规则提炼工作偏好并标记为待审核草稿，关闭后仅在手动点击时同步画像
                        </span>
                      </div>
                      <button
                        type="button"
                        role="switch"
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
                              ? "已暂停对话后自动提炼画像草稿"
                              : "已开启对话后自动提炼画像草稿",
                          )
                        }
                      >
                        <span className="v2-switch-thumb" />
                      </button>
                    </div>

                    <div className="v2-setting-row">
                      <div className="v2-setting-info">
                        <span className="v2-setting-label">允许受信任本机 Agent 批注免审直接生效</span>
                        <span className="v2-setting-desc">
                          默认关闭（外部 Agent 提交的批注进入待审草稿）；开启后仅在本机主人模式下，Antigravity /
                          Claude Code / OpenCode 等提交的知识批注将自动生效并随检索浮现——仍严格写入独立批注层，绝不修改原文件，随时可在「知识批注」退回。
                        </span>
                      </div>
                      <button
                        type="button"
                        role="switch"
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
                              ? "已关闭本机 Agent 批注免审（恢复进入待审草稿）"
                              : "已开启本机 Agent 批注免审（仅写独立批注层，绝不改原文件）",
                          )
                        }
                      >
                        <span className="v2-switch-thumb" />
                      </button>
                    </div>
                  </>
                ) : null}

                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">内核级安全红线</span>
                    <span className="v2-setting-desc">
                      禁止挂载整个家目录、禁止文件删除与任意 Shell 命令；公开访客严格只读且与主人指令隔离；受控笔记写入强制逐次人工确认。
                    </span>
                  </div>
                  <span className="v2-pill-tag confirmed">内核锁定</span>
                </div>
              </div>
            ) : null}

            {/* ---------- 9. 存储与数据 ---------- */}
            {resolvedTab === "storage" && canManage ? (
              <StorageSettingsPanel
                {...(onNotify ? { onNotify } : {})}
                {...(onSessionsChanged ? { onSessionsChanged } : {})}
                {...(onPartitionUpdated ? { onWorkspacesChanged: onPartitionUpdated } : {})}
              />
            ) : null}

            {/* ---------- 10. 诊断日志 ---------- */}
            {resolvedTab === "logs" && canManage ? (
              <div className="v2-settings-pane">
                <LogsPanel canManage={canManage} />
              </div>
            ) : null}

            {/* ---------- 11. 关于 ---------- */}
            {resolvedTab === "about" ? (
              <div className="v2-settings-pane">
                <section className="v2-about-hero">
                  <div className="v2-about-badge" aria-hidden="true">
                    <SavaletMark framed width={54} height={54} />
                  </div>
                  <div className="v2-about-head">
                    <h4>Savalet · 知侍</h4>
                    <p>
                      本地优先的个人知识库 Agent Harness —— 让多端编码与研究助手在严格安全边界内共享同一套实时索引、证据引证与分域个人画像。
                    </p>
                  </div>
                </section>

                <div className="v2-about-grid">
                  <div className="v2-about-metric">
                    <span className="v2-about-metric-label">数据面守护进程</span>
                    <strong className="v2-about-metric-val">
                      {health?.ipc?.ok ? `savaletd v${health.ipc.version ?? "0.1"}` : "未连接"}
                    </strong>
                  </div>
                  <div className="v2-about-metric">
                    <span className="v2-about-metric-label">就绪工作区</span>
                    <strong className="v2-about-metric-val">
                      {health?.ipc?.workspaces_ready ?? health?.workspaces_count ?? 0} 个目录
                    </strong>
                  </div>
                  <div className="v2-about-metric">
                    <span className="v2-about-metric-label">部署与鉴权模式</span>
                    <strong className="v2-about-metric-val">
                      {authMode === "local" ? "本机回环 (Local)" : "服务端 (Server)"}
                    </strong>
                  </div>
                  <div className="v2-about-metric">
                    <span className="v2-about-metric-label">当前双档路由</span>
                    <strong className="v2-about-metric-val">
                      {health?.llm?.fast_model ?? "fast"} / {health?.llm?.main_model ?? "main"}
                    </strong>
                  </div>
                </div>

                <div className="v2-st-list-card">
                  <div className="v2-st-detail-row">
                    <div className="v2-st-detail-main">
                      <div className="v2-st-detail-title">
                        <strong>双面架构（Rust 数据面 + TypeScript 控制面）</strong>
                      </div>
                      <div className="v2-st-detail-desc">
                        savaletd 守护进程负责安全路径边界校验、增量索引、SQLite FTS5 + 稠密向量混合检索与文件监听；控制面负责权限核验、模型编排、MCP 双传输与 WebUI。
                      </div>
                    </div>
                  </div>
                  <div className="v2-st-detail-row">
                    <div className="v2-st-detail-main">
                      <div className="v2-st-detail-title">
                        <strong>非破坏性与零越权承诺</strong>
                      </div>
                      <div className="v2-st-detail-desc">
                        绝不挂载整个家目录，绝不执行文件删除或任意 Shell 命令，绝不开放不可信第三方插件；外部 Agent 仅限只读与草稿级画像回流。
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
