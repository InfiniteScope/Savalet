/**
 * Savalet（知侍）WebUI v2.3 主工作台。
 *
 * 关键安全约束：
 * - 回答正文只经安全 Markdown 语法树渲染；
 * - 全组件零内联样式，严格兼容 Content-Security-Policy；
 * - 不缓存任何 Token 到 localStorage，仅在 localStorage 保存外观/字号/语言偏好；
 * - 视图切换只改变展示，权限判断始终在服务端完成。
 */

import { Fragment, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, FormEvent, KeyboardEvent } from "react";
import {
  ApiError,
  addPartitionRoot,
  addProfileEntry,
  bootstrapAuth,
  closeDesktopWindow,
  compactPersistedSession,
  cancelApproval,
  confirmNote,
  confirmDesktopVerification,
  createKnowledgeGroup,
  createKnowledgePartition,
  deleteAttachment,
  deleteKnowledgeGroup,
  deleteKnowledgePartition,
  deletePersistedSession,
  deleteProfileEntry,
  exportPersistedSession,
  exportProfile,
  fetchDesktopWindowState,
  fetchHarnessSettings,
  fetchHealth,
  fetchKnowledgeOrg,
  fetchModelRegistry,
  fetchProfileSnapshot,
  fetchRagSettings,
  fetchSessionDetail,
  fetchSessions,
  fetchWorkspaces,
  inspectWorkspace,
  loginWithToken,
  logoutSession,
  minimizeDesktopWindow,
  patchLlmModel,
  pickWorkspaceFolder,
  quickAttachWorkspace,
  removePartitionRoot,
  reportClientLog,
  restoreProfileEntry,
  reviewProfile,
  reviewProfileBatch,
  saveHarnessSettings,
  scanPartition,
  scanWorkspace,
  setFolderActivity,
  streamChat,
  synthesizeProfileFromKnowledge,
  toggleMaximizeDesktopWindow,
  updateKnowledgeGroup,
  updateKnowledgePartition,
  updateModelRouting,
  updatePersistedSession,
  updateProfileEntry,
  updateSessionSettings,
  updateWorkspaceWritePolicy,
  uploadAttachment,
  attachWorkspacePdf,
} from "./lib/api.ts";
import type { ChatRequestBody } from "./lib/api.ts";
import { vendorMessage } from "./lib/vendor-plugin.ts";
import { dshMessage } from "./lib/dsh-bridge.ts";
import {
  applyFontScale,
  FONT_KEY,
  applyLanguage,
  applyThemeMode,
  effectiveTheme,
  resolveInitialFontScale,
  resolveInitialLanguage,
  resolveInitialThemeMode,
  subscribeSystemTheme,
} from "./lib/theme.ts";
import type { FontScale, Theme, ThemeMode, UiLanguage } from "./lib/theme.ts";
import { t } from "./lib/i18n.ts";
import { alertFeedback, completionAlert } from "./lib/completion-alert.ts";
import {
  applyUiPreferencesToDom,
  isSendKey,
  readUiPreferences,
  UI_PREFS_STORAGE_KEY,
  writeUiPreferences,
  type UiPreferences,
} from "./lib/ui-prefs.ts";
import { clearLegacyToken, readLegacyToken, writeLegacyToken } from "./lib/storage.ts";
import {
  buildPromptHistory,
  canStepPromptHistory,
  formatKeyComboCompact,
  matchesKeyCombo,
  resolveShortcutMap,
  stepPromptHistory,
} from "./lib/shortcuts.ts";
import {
  formatContextTokensShort,
  resolveActiveModelContextLimit,
} from "./lib/context-limits.ts";
import { autoWriteScope, composerModel, resolveWriteChoice } from "./lib/composer-choices.ts";
import type { NewFolderOptions, WriteChoice } from "./lib/composer-choices.ts";
import type {
  AnswerUsage,
  ChatFeedbackItem,
  AuthMode,
  AuthSessionState,
  ChatInteractionMode,
  ChatMessage,
  CompactionCheckpoint,
  HarnessSettingsSnapshot,
  HealthPayload,
  KnowledgeGroup,
  KnowledgePartitionInfo,
  ManualProfileInput,
  ModelRegistrySnapshot,
  PartitionRagOverrides,
  ApprovalReceipt,
  PendingApproval,
  PersistedSessionMessage,
  ProfileEntry,
  ProfileEntryPatch,
  ProfileHint,
  ProfilePromptBudget,
  RagSettingsSnapshot,
  SessionContextStats,
  SessionSummaryItem,
  TraceStep,
  UploadedAttachment,
  AttachWorkspacePdf,
  ViewerRole,
  WorkTask,
  WorkspaceInfo,
  WorkspaceInspectPayload,
} from "./lib/types.ts";
import { DesktopContextMenu, inDesktopWindow } from "./components/DesktopContextMenu.tsx";
import { Markdown } from "./components/Markdown.tsx";
import { EvidencePanel } from "./components/EvidencePanel.tsx";
import { CitationGuideOverlay } from "./components/CitationGuideOverlay.tsx";
import { PdfButton } from "./components/PdfReader.tsx";
import { TurnMinimapRail } from "./components/TurnMinimapRail.tsx";
import { KnowledgeOrgPanel } from "./components/KnowledgeOrgPanel.tsx";
import { allFrozen, folderScopeKey, type ChangeFolderActivity } from "./lib/folder-activity.ts";
import type { FolderOperation } from "./components/FolderActivity.tsx";
import { TraceTimeline } from "./components/TraceTimeline.tsx";
import { useSidebarCounts } from "./lib/use-sidebar-counts.ts";
import { CloseChoice, useDesktopShell } from "./components/DesktopShell.tsx";
import { useDesktopUpdates } from "./components/DesktopUpdates.tsx";
import { TopbarTasks } from "./components/BackgroundTasks.tsx";
import { deferredPanel } from "./components/DeferredPanel.tsx";
import { discoverySummary } from "./lib/api.ts";
import type { GuideTarget } from "./lib/handbook.ts";
import type { GettingStartedProps as GettingStartedHostProps } from "./components/GettingStarted.tsx";
import type { SettingsNavigation, SettingsTab } from "./components/SettingsModal.tsx";
import type { ModelConfigSubTab } from "./components/ModelConfigPanel.tsx";
import {
  evaluateGettingStartedAutoOpen,
  gettingStartedSaveFailedMessage,
  mergeFetchedHarnessSettings,
  mergeOnboardingSnapshot,
  resolveGuideCloseDestination,
  shouldBlockGlobalShortcuts,
  shouldPersistGettingStartedSeen,
  type GettingStartedOpenSource,
} from "./lib/getting-started-host.ts";
import { WorkTaskBar } from "./components/WorkTaskBar.tsx";
import { ComposerBar } from "./components/ComposerBar.tsx";
import { TerminalDock } from "./components/TerminalDock.tsx";
import { chatWarnings } from "./lib/chatWarnings.ts";
import { canReviewInWorkbench, replyCompleted, sessionBusy, sessionBusyMessage, workCheckUnavailable, workReceiptText } from "./lib/work-status.ts";
import type { WorkCheckFailure } from "./lib/work-status.ts";
import { ChatFeedback } from "./components/ChatFeedback.tsx";
import {
  ApprovalDialog,
  LoginDialog,
  WorkspaceConfirmDialog,
  type DirectoryImportConfirmInput,
  type DirectoryImportMode,
} from "./components/Dialogs.tsx";
import { historyWithDrafts, removeSessionDraft, type Draft } from "./lib/session-drafts.ts";
import { chatEvidence } from "./lib/chat-turns.ts";
import { ChatWelcome } from "./components/ChatWelcome.tsx";
import { SessionHistory, searchHistoryKey } from "./components/SessionHistory.tsx";
import { SidebarSash } from "./components/SidebarSash.tsx";
import { TopbarTools } from "./components/TopbarTools.tsx";
import {
  ActivityIcon,
  CloseIcon,
  DownloadIcon,
  TerminalDocIcon,
  HelpCircleIcon,
  ArrowDownIcon,
  ChevronRightIcon,
  AtlasIcon,
  BookmarkNoteIcon,
  GuideArrowIcon,
  LeftPanelIcon,
  MoonIcon,
  PanelIcon,
  PlusIcon,
  SavaletMark,
  ScopeFolderIcon,
  SearchIcon,
  SettingsIcon,
  SunIcon,
  UserIcon,
  WindowCloseIcon,
  WindowMaximizeIcon,
  WindowMinimizeIcon,
  WindowRestoreIcon,
} from "./components/icons.tsx";

type CenterView = "chat" | "discovery" | "telemetry" | "atlas" | "annotations" | "profile";
type RightTab = "knowledge" | "evidence";
type Notice = { text: string; tone: "info" | "error" } | null;

const ProfileView = deferredPanel(() => import("./components/ProfileView.tsx").then(m => m.ProfileView));
const TelemetryView = deferredPanel(() => import("./components/TelemetryView.tsx").then(m => m.TelemetryView));
const DiscoveryView = deferredPanel(() => import("./components/DiscoveryView.tsx").then(m => m.DiscoveryView));
const AtlasView = deferredPanel(() => import("./components/AtlasView.tsx").then(m => m.AtlasView));
const AnnotationsView = deferredPanel(() => import("./components/AnnotationsView.tsx").then(m => m.AnnotationsView));
const SettingsModal = deferredPanel(
  () => import("./components/SettingsModal.tsx").then(m => m.SettingsModal),
  props => props.onClose(),
);

const CHAT_BOTTOM_THRESHOLD = 8;

function isNearChatBottom(element: HTMLDivElement, scrollTop = element.scrollTop): boolean {
  return element.scrollHeight - element.clientHeight - scrollTop <= CHAT_BOTTOM_THRESHOLD;
}

const ACTIVE_SESSION_STORAGE_KEY = "savalet.active_session_id";

function readRememberedSessionId(): string {
  try {
    return window.sessionStorage.getItem(ACTIVE_SESSION_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function rememberSessionId(id: string): void {
  try {
    if (id.trim().length > 0) window.sessionStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, id.trim());
    else window.sessionStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

function persistedToChatMessage(msg: PersistedSessionMessage): ChatMessage {
  const nextFile = msg.file_receipt?.remaining?.[0];
  return {
    ...(nextFile && msg.file_receipt ? { nextFile: { workspace_id: msg.file_receipt.workspace_id, rel_path: nextFile } } : {}),
    id: msg.id,
    role: msg.role,
    text: msg.text,
    createdAt: msg.created_at,
    streaming: false,
    route: msg.route,
    routeReason: msg.route_reason,
    modelTier: msg.model_tier,
    thinking: msg.reasoning,
    trace: msg.trace,
    calibration: msg.calibration,
    evidenceIds: Array.isArray(msg.evidence_ids) ? msg.evidence_ids : [],
    evidences: Array.isArray(msg.evidences) ? msg.evidences : [],
    warnings: Array.isArray(msg.warnings) ? msg.warnings : [],
    usage: msg.usage ?? null,
  };
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(tokens));
}

function mergeTrace(
  existing: TraceStep[] | undefined,
  incoming: TraceStep[] | undefined,
): TraceStep[] {
  const list = [...(existing ?? [])];
  for (const step of incoming ?? []) {
    const idx = list.findIndex((item) => item.call_id === step.call_id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...step };
    } else {
      list.push(step);
    }
  }
  return list;
}

function upsertTraceStep(existing: TraceStep[] | undefined, step: TraceStep): TraceStep[] {
  const list = [...(existing ?? [])];
  const idx = list.findIndex((item) => item.call_id === step.call_id);
  if (idx >= 0) {
    list[idx] = {
      ...list[idx],
      ...step,
      summary: step.summary || list[idx].summary,
      label: step.label || list[idx].label,
    };
  } else {
    list.push(step);
  }
  return list;
}

function newSessionId(): string {
  return `web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function newMessageId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function describeError(error: unknown, fallback: string, en = false): string {
  if (error instanceof ApiError) {
    if (error.code === "WORKSPACE_FROZEN") return en ? "Folder frozen. Unfreeze it or choose another library." : "目录已冻结，请先解冻或选择其他知识库。";
    if (error.code === "WORKSPACE_ACTIVITY_UNSUPPORTED") return en ? "Update the local data service first." : "请先更新本地数据服务。";
    if (error.code === "WORKSPACE_ACTIVITY_UNAVAILABLE") return en ? "Cannot verify folder status. Try again." : "未能确认目录状态，请重试。";
    if (error.code === "WORK_TASK_CONFLICT") return en ? "Progress or workspace changed. Check the task and files." : "进度或工作区已变更，请重新核对任务和文件。";
    if (error.code === "WORK_TASK_FORBIDDEN") return en ? "Current permissions prevent resuming this task." : "当前权限无法继续此任务。";
    if (error.code === "SKILL_COMMAND_INVALID") return en ? "Use /skill followed by the resource ID and your task." : "请在 /skill 后填写资源标识和任务，两者用空格分隔。";
    if (error.code === "PLUGIN_COMMAND_INVALID" || error.code === "PLUGIN_UNAVAILABLE" || error.code.startsWith("COMPAT_")) return vendorMessage(error.code, en);
    if (error.code.startsWith("DSH_")) return dshMessage(error.code, en);
    if (error.code === "SKILL_UNAVAILABLE") return en ? "Resource unavailable. Check that it’s enabled and use local Work with knowledge-only and auto-write off." : "资源不可用。请检查标识和插件开关，在本机 Work 关闭「仅知识库」和「自动写入」后重试。";
    if (error.code === "ATTACHMENT_UNAVAILABLE") return en ? "Attachment unavailable. Upload it again in a new task." : "附件不可用，请重新上传并发起新任务。";
    if (error.code === "PDF_TARGET_CHANGED") return en ? "The vision model changed. Open the PDF and select the page again." : "接收模型已更改或不支持图片，请重新选择 PDF 页。";
    if (error.code === "PDF_SESSION_REQUIRED") return en ? "Sign in as owner before sending a PDF. Your draft is still here." : "发送 PDF 需先登录主人账号，当前草稿已保留。";
    if (error.code === "ORIGINAL_CHANGED") return en ? "The source or access changed. Remove the PDF and review the original again." : "原件或权限已变化，请移除附件并重新核对原件。";
    if (error.code === "PDF_NEEDS_PAGE") return en ? "Open the PDF to run local OCR or attach the page image." : "没有可用文字，请打开附件并选择本机识别或将此页附图。";
    if (error.code === "PDF_PAGE_UNAVAILABLE") return en ? "Cannot read the selected page. Open the PDF and choose again." : "无法读取所选 PDF 页，请打开原件重新选择。";
    if (error.detail) return error.detail;
    if (error.code === "AUTH_REQUIRED") return "需要主人权限才能执行此操作，请先完成鉴权。";
    if (error.code === "RATE_LIMITED") return "请求过于频繁或已达用量上限，请稍后再试。";
    if (error.code === "SCOPE_FORBIDDEN") return "请求超出了当前允许访问的作用域。";
    if (error.code === "PATH_FORBIDDEN") return "该路径不在允许的受控工作区边界内（禁止家目录与磁盘根）。";
    if (error.code === "INVALID_MODEL_OVERRIDE") return "指定的模型不在当前允许的白名单内。";
    return `${fallback}（${error.code}）`;
  }
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function usageText(usage?: AnswerUsage | null): string {
  if (!usage) return "";
  const parts: string[] = [];
  if (typeof usage.model_tier === "string" && usage.model_tier !== "none") {
    parts.push(usage.model_tier);
  }
  if (typeof usage.input_tokens === "number" && typeof usage.output_tokens === "number") {
    const total = usage.input_tokens + usage.output_tokens;
    if (total > 0) parts.push(`${formatCompactTokens(total)} tok`);
  }
  if (typeof usage.latency_ms === "number" && usage.latency_ms > 0) {
    parts.push(
      usage.latency_ms >= 1000
        ? `${(usage.latency_ms / 1000).toFixed(1)}s`
        : `${Math.round(usage.latency_ms)}ms`,
    );
  }
  return parts.join(" · ");
}

function isPublicAtlasPath(): boolean {
  try {
    const p = window.location.pathname;
    return p === "/atlas" || p === "/atlas/";
  } catch {
    return false;
  }
}

function GettingStartedLoadFallback({ language, onDismiss }: GettingStartedHostProps) {
  const en = language === "en";
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onDismiss();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDismiss]);
  return (
    <div className="savalet-sheet-layer" onClick={onDismiss}>
      <div
        className="savalet-sheet-box"
        role="dialog"
        aria-modal="true"
        aria-labelledby="guide-load-fallback-title"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id="guide-load-fallback-title" className="modal-title">
          {en ? "Unable to load guide" : "暂时无法加载使用引导"}
        </h2>
        <p className="modal-text">
          {en
            ? "The guide failed to load. You can close this dialog and retry later from Settings → Help."
            : "引导模块加载失败，不影响正常使用。可关闭此窗口，稍后在「设置 → 使用帮助」重试。"}
        </p>
        <div className="modal-actions">
          <button type="button" className="primary-btn" autoFocus onClick={onDismiss}>
            {en ? "Close" : "关闭"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function App() {
  // ---------- 独立公开只读图谱路由（/atlas） ----------
  const [publicAtlasRoute, setPublicAtlasRoute] = useState<boolean>(() => isPublicAtlasPath());

  useEffect(() => {
    const onPopState = () => setPublicAtlasRoute(isPublicAtlasPath());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigatePublicAtlas = useCallback((open: boolean) => {
    try {
      const target = open ? "/atlas" : "/";
      if (window.location.pathname !== target) {
        window.history.pushState(null, "", target);
      }
    } catch {
      /* ignore history error in restricted environments */
    }
    setPublicAtlasRoute(open);
  }, []);

  // ---------- 鉴权与外观偏好（G5） ----------
  const [authReady, setAuthReady] = useState(false);
  const [authMode, setAuthMode] = useState<AuthMode>("legacy");
  const [session, setSession] = useState<AuthSessionState | null>(null);
  const [legacyOwner, setLegacyOwner] = useState(false);
  const [view, setView] = useState<"guest" | "owner">("guest");
  const [loginOpen, setLoginOpen] = useState(false);

  const [themeMode, setThemeMode] = useState<ThemeMode>(() => resolveInitialThemeMode());
  const [resolvedTheme, setResolvedTheme] = useState<Theme>(() =>
    effectiveTheme(resolveInitialThemeMode()),
  );
  const [fontScale, setFontScale] = useState<FontScale>(() => resolveInitialFontScale());
  const [language, setLanguage] = useState<UiLanguage>(() => resolveInitialLanguage());

  // ---------- 布局导航 ----------
  const [centerView, setCenterView] = useState<CenterView>("chat");
  const [leftPinned, setLeftPinned] = useState(true);
  const [rightPinned, setRightPinned] = useState(true);
  const [inspectDigest, setInspectDigest] = useState(false);
  const [compact, setCompact] = useState(() => window.innerWidth <= 1080);
  const [drawer, setDrawer] = useState<"left" | "right" | null>(null);
  const leftOpen = compact ? drawer === "left" : leftPinned;
  const rightOpen = compact ? drawer === "right" : centerView === "discovery" ? inspectDigest : rightPinned;
  const setLeftOpen = useCallback((open: boolean) => {
    if (window.innerWidth <= 1080) setDrawer(open ? "left" : null);
    else setLeftPinned(open);
  }, []);
  const setRightOpen = useCallback((open: boolean) => {
    if (window.innerWidth <= 1080) setDrawer(open ? "right" : null);
    else setRightPinned(open);
  }, []);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1080px)");
    const resize = () => { setCompact(media.matches); setDrawer(null); };
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);
  const [rightTab, setRightTab] = useState<RightTab>("evidence");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsNavigation = useRef<SettingsNavigation>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [settingsFocus, setSettingsFocus] = useState<"closeMode" | "archive" | null>(null);
  const [settingsModelSubTab, setSettingsModelSubTab] = useState<ModelConfigSubTab>("llm");
  const [recallPartitionId, setRecallPartitionId] = useState<string | null>(null);
  const [partitionDetail, setPartitionDetail] = useState<string | null>(null);
  const [ragSettings, setRagSettings] = useState<RagSettingsSnapshot | null>(null);
  const ragFetchSeq = useRef(0);
  const [uiPrefs, setUiPrefs] = useState<UiPreferences>(() => readUiPreferences());
  const [harnessSettings, setHarnessSettings] = useState<HarnessSettingsSnapshot | null>(null);
  const [harnessLoaded, setHarnessLoaded] = useState(false);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [guideSource, setGuideSource] = useState<GettingStartedOpenSource | null>(null);
  const guideOpen = guideSource !== null;
  const [guideLoadAttempt, setGuideLoadAttempt] = useState(0);
  const guideLoadFailedRef = useRef(false);
  const LazyGettingStarted = useMemo(
    () =>
      lazy<ComponentType<GettingStartedHostProps>>(() =>
        import("./components/GettingStarted.tsx")
          .then((mod) => {
            guideLoadFailedRef.current = false;
            return { default: mod.GettingStarted };
          })
          .catch(() => {
            guideLoadFailedRef.current = true;
            return { default: GettingStartedLoadFallback };
          }),
      ),
    [guideLoadAttempt],
  );
  const guideSourceRef = useRef<GettingStartedOpenSource | null>(null);
  guideSourceRef.current = guideSource;
  const guideAutoDecidedRef = useRef(false);
  const guideSeenPersistedRef = useRef(false);
  const guidePersistInFlightRef = useRef<Promise<void> | null>(null);
  const ownerLoadEpochRef = useRef(0);
  const harnessFetchSeqRef = useRef(0);
  const harnessMutationSeqRef = useRef(0);
  const harnessSnapshotTime = useRef(0);
  const sessionsFetchSeqRef = useRef(0);
  const harnessDefaultsAppliedRef = useRef(false);
  const sessionSearchInputRef = useRef<HTMLInputElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  // A tray event can close Settings and open a previously inert drawer in
  // the same update. Focus after React has committed and restored the old
  // dialog focus. The request object also lets repeated shortcuts refocus.
  const [focusRequest, requestFocus] = useState<{ field: "search" | "composer" } | null>(null);
  useEffect(() => {
    if (!focusRequest || document.querySelector("dialog[open],.v2-modal-backdrop")) return;
    const search = focusRequest.field === "search";
    const field = search ? sessionSearchInputRef.current : composerInputRef.current;
    if (!field || field.closest("[inert]")) return;
    field.focus({ preventScroll: true });
    if (search) field.select();
  }, [focusRequest]);
  const sentPromptHistoryRef = useRef<string[]>([]);
  const promptHistoryIdxRef = useRef<number>(-1);
  const promptHistoryDraftRef = useRef<string>("");

  const closeDrawer = useCallback(() => {
    setDrawer(null);
    if (drawer) document.querySelector<HTMLButtonElement>('button[aria-controls="sv-' + drawer + '-rail"]')?.focus();
  }, [drawer]);

  useEffect(() => {
    if (!drawer || settingsOpen || guideOpen) return;
    const frame = requestAnimationFrame(() => {
      const rail = document.getElementById("sv-" + drawer + "-rail");
      if (!rail || rail.contains(document.activeElement) || document.querySelector("dialog[open]")) return;
      const selector = drawer === "left" ? ".v2-new-chat-btn" : '[role="tab"][aria-selected="true"]';
      rail.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true });
    });
    const dismiss = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && !document.querySelector("dialog[open]")) {
        event.preventDefault();
        closeDrawer();
      }
    };
    window.addEventListener("keydown", dismiss);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", dismiss);
    };
  }, [drawer, closeDrawer, guideOpen, settingsOpen]);

  // ---------- 服务健康与提示 ----------
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [healthChecked, setHealthChecked] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [serverRole, setServerRole] = useState<ViewerRole | null>(null);
  const noticeTimerRef = useRef<number | null>(null);

  // ---------- 对话与持久化会话 ----------
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  // Only adopt a remembered ID after its history and scope have actually loaded.
  const [sessionId, setSessionId] = useState(newSessionId);
  const [historyError, setHistoryError] = useState(false);
  const [savedSessions, setSavedSessions] = useState<SessionSummaryItem[]>([]);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(() => new Map());
  const historyChats = useMemo(() => historyWithDrafts(savedSessions, drafts, language === "en"),
    [savedSessions, drafts, language]);
  const sessionRequest = useRef(0);
  const pendingRemoval = useRef(new Set<string>());
  const [removingChat, setRemovingChat] = useState<{ id: string; archive: boolean; locked: boolean }>();
  const [historyReview, setHistoryReview] = useState<{ id: string; request?: number }>();
  const previewReturn = useRef<string | null>(null);
  const [sessionQuery, setSessionQuery] = useState("");
  const clearSessionQuery = useCallback(() => setSessionQuery(""), []);
  const [activeSessionStats, setActiveSessionStats] = useState<SessionContextStats | null>(null);
  const [activeCheckpoints, setActiveCheckpoints] = useState<CompactionCheckpoint[]>([]);
  const [expandedCheckpointId, setExpandedCheckpointId] = useState<string | null>(null);
  const [autoCompactTokens, setAutoCompactTokens] = useState<number>(64_000);
  const [defaultPartitionId, setDefaultPartitionId] = useState<string | null>(null);
  const [thresholdPresets, setThresholdPresets] = useState<number[]>([
    32_000, 48_000, 64_000, 96_000, 128_000,
  ]);
  const [compacting, setCompacting] = useState(false);
  const sessionsBootstrappedRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const chatViewportRef = useRef<HTMLDivElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const chatThreadRef = useRef<HTMLDivElement | null>(null);
  const followLatestRef = useRef(true);
  const lastFollowScrollTopRef = useRef<number | null>(null);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const rightBodyRef = useRef<HTMLDivElement | null>(null);
  const profileFetchSeqRef = useRef(0);

  // ---------- G1/G2/G3/G4 与多协议模型注册表状态 ----------
  const [atlasSummary, setAtlasSummary] = useState<{
    domains: number;
    total_docs: number;
    pending_docs: number;
  } | null>(null);
  const [modelRegistry, setModelRegistry] = useState<ModelRegistrySnapshot | null>(null);
  const modelOverride = composerModel(modelRegistry?.routing);
  const modelRegistrySeqRef = useRef(0);
  const [savingModel, setSavingModel] = useState(false);
  const [interactionMode, setInteractionMode] = useState<ChatInteractionMode>("chat");
  const [writeChoice, setWriteChoice] = useState<WriteChoice | null>(null);
  const [strictGrounding, setStrictGrounding] = useState(false);
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);

  // ---------- 点击式证据定位（彻底取消悬停滚动）与手写风格辅助线 ----------
  const [selectedEvidenceId, setSelectedEvidenceId] = useState<string | null>(null);
  const [guideLinesEnabled, setGuideLinesEnabled] = useState(
    () => readUiPreferences().default_citation_guides,
  );

  // ---------- 知识库分区/分组与画像 ----------
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([]);
  const [knowledgeGroups, setKnowledgeGroups] = useState<KnowledgeGroup[]>([]);
  const [knowledgePartitions, setKnowledgePartitions] = useState<KnowledgePartitionInfo[]>([]);
  const availableFolders = useMemo(() => folderScopeKey(knowledgePartitions), [knowledgePartitions]);
  const frozenPartitions = useMemo(() => new Set(knowledgePartitions.filter(p => allFrozen(p.roots)).map(p => p.id)), [knowledgePartitions]);
  useEffect(() => { setAtlasSummary(null); }, [availableFolders]);
  const [folderOperation, setFolderOperation] = useState<FolderOperation>();
  const folderSaving = useRef<FolderOperation | null>(null);
  const [knowledgeLoading, setKnowledgeLoading] = useState(false);
  const [knowledgeError, setKnowledgeError] = useState("");
  const knowledgeFetchSeq = useRef(0);
  const [savingPartition, setSavingPartition] = useState(false);
  const partitionRevision = useRef(0);
  const [canManageLocal, setCanManageLocal] = useState(false);
  const [terminalDockOpen, setTerminalDockOpen] = useState(false);
  function toggleTerminal() {
    setDrawer(null);
    setCenterView("chat");
    setTerminalDockOpen(prev => centerView !== "chat" || !prev);
  }
  useEffect(() => { if (centerView !== "chat") setTerminalDockOpen(false); }, [centerView]);
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [attachingWorkspace, setAttachingWorkspace] = useState(false);
  const [activePartitionId, setActivePartitionId] = useState("");
  const [catalogRefreshToken, setCatalogRefreshToken] = useState(0);
  const [profileEntries, setProfileEntries] = useState<ProfileEntry[]>([]);
  const [profilePromptBudget, setProfilePromptBudget] = useState<ProfilePromptBudget | null>(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [reviewSuggestions, setReviewSuggestions] = useState(false);
  const [profileSynthesizing, setProfileSynthesizing] = useState(false);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [exportScope, setExportScope] = useState("");
  const [includeDrafts, setIncludeDrafts] = useState(false);
  const [exportPreview, setExportPreview] = useState<{
    format: "json" | "markdown";
    text: string;
    copyFailed?: boolean;
  } | null>(null);
  const [exporting, setExporting] = useState(false);
  const exportRequest = useRef(0);
  const closeExportPreview = useCallback(() => {
    exportRequest.current++;
    setExportPreview(null);
    setExporting(false);
  }, []);

  // ---------- 受控写入确认与目录确认弹窗 ----------
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const approval = approvals[0] ?? null;
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [workCheckFailure, setWorkCheckFailure] = useState<WorkCheckFailure>();
  const [approvalStatus, setApprovalStatus] = useState("");
  const [pendingImport, setPendingImport] = useState<{
    inspection: WorkspaceInspectPayload;
    initialName: string;
    initialAllowWrite: boolean;
    defaultMode: DirectoryImportMode;
    defaultPartitionId: string | null;
    defaultGroupId: string | null;
  } | null>(null);
  const [workspaceConfirmBusy, setWorkspaceConfirmBusy] = useState(false);
  const [openingFolder, setOpeningFolder] = useState(false);
  const [workspaceConfirmError, setWorkspaceConfirmError] = useState("");

  const isOwner =
    Boolean(session?.authenticated && session.role === "owner") ||
    (authMode === "legacy" && legacyOwner);
  const ownerView = view === "owner" && isOwner;
  const savingChat = removingChat?.id === sessionId && ownerView ? removingChat : undefined;
  const writeScope = useMemo(
    () => autoWriteScope(sessionId, activePartitionId, knowledgePartitions, canManageLocal && ownerView),
    [sessionId, activePartitionId, knowledgePartitions, canManageLocal, ownerView],
  );
  const defaultWrite = harnessSettings?.safety.default_permission_mode ?? "controlled_write";
  const permissionMode = resolveWriteChoice(writeChoice ?? defaultWrite, writeScope, defaultWrite);
  useEffect(() => {
    // Revoke a stale choice permanently, even if the previous conversation is reopened later.
    if (writeChoice && typeof writeChoice === "object" && writeChoice.autoWriteScope !== writeScope) {
      setWriteChoice(defaultWrite);
    }
  }, [writeChoice, writeScope, defaultWrite]);
  const [discoveryCount, setDiscoveryCount] = useState(0);
  useEffect(() => {
    if (!ownerView || !canManageLocal || centerView === "discovery") return;
    let stopped = false;
    let timer = 0;
    async function checkDigest() {
      try {
        const result = await discoverySummary();
        if (stopped) return;
        setDiscoveryCount(result.count);
        if (result.daily) timer = window.setTimeout(checkDigest, 30 * 60_000);
      } catch { /* 摘要不可用时保留主界面。 */ }
    }
    void checkDigest();
    return () => { stopped = true; clearTimeout(timer); };
  }, [ownerView, canManageLocal, centerView === "discovery"]);
  const canLogin =
    authMode === "legacy" || authMode === "offline" || Boolean(session?.can_login_with_token);

  const showToast = useCallback((text: string, tone: "info" | "error" = "info") => {
    setNotice({ text, tone });
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice(null);
    }, tone === "error" ? 4600 : 2800);
  }, []);

  // ---------- 外观、字号、语言生效 ----------
  useEffect(() => {
    setResolvedTheme(applyThemeMode(themeMode, false));
    if (themeMode !== "system") return;
    return subscribeSystemTheme((sys) => {
      document.documentElement.dataset.theme = sys;
      setResolvedTheme(sys);
    });
  }, [themeMode]);

  useEffect(() => {
    applyLanguage(language, false);
  }, [language]);

  useEffect(() => {
    applyUiPreferencesToDom(uiPrefs);
  }, [uiPrefs]);

  useEffect(() => {
    const refresh = (event: StorageEvent) => {
      if (event.key === null || event.key === UI_PREFS_STORAGE_KEY) setUiPrefs(readUiPreferences());
      if (event.key === null || event.key === FONT_KEY) setFontScale(resolveInitialFontScale());
    };
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, []);

  const handleUiPrefsChange = useCallback((patch: Partial<UiPreferences>) => {
    const next = { ...readUiPreferences(), ...patch };
    if (!writeUiPreferences(next)) {
      showToast(language === "en" ? "Could not save. Allow local storage and retry." : "保存失败，请允许本地存储后重试。", "error");
      return false;
    }
    setUiPrefs(next);
    if (typeof patch.default_citation_guides === "boolean") {
      setGuideLinesEnabled(patch.default_citation_guides);
    }
    return true;
  }, [language, showToast]);

  const handleThemeModeChange = useCallback((mode: ThemeMode) => {
    setThemeMode(mode);
    setResolvedTheme(applyThemeMode(mode, true));
  }, []);

  const toggleQuickTheme = useCallback(() => {
    const next: Theme = resolvedTheme === "light" ? "dark" : "light";
    setThemeMode(next);
    setResolvedTheme(applyThemeMode(next, true));
  }, [resolvedTheme]);

  const handleFontScaleChange = useCallback((scale: FontScale) => {
    if (!applyFontScale(scale, true)) return false;
    setFontScale(scale);
    return true;
  }, []);

  const handleLanguageChange = useCallback((lang: UiLanguage) => {
    setLanguage(lang);
    applyLanguage(lang, true);
  }, []);

  // ---------- 鉴权与健康检查 ----------
  const runBootstrap = useCallback(async () => {
    setAuthReady(false);
    const result = await bootstrapAuth();
    setAuthMode(result.mode);
    setSession(result.session);
    if (result.session?.authenticated && result.session.role === "owner") {
      setLegacyOwner(false);
      setView("owner");
      setRightTab("knowledge");
    } else if (result.mode === "legacy" && readLegacyToken().length > 0) {
      setLegacyOwner(true);
      setView("owner");
      setRightTab("knowledge");
    } else {
      setView("guest");
      setRightTab("evidence");
    }
    setAuthReady(true);
  }, []);

  useEffect(() => {
    void runBootstrap();
  }, [runBootstrap]);

  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const payload = await fetchHealth();
        if (!cancelled) {
          setHealth(payload);
          setHealthChecked(true);
        }
      } catch {
        if (!cancelled) {
          setHealth(null);
          setHealthChecked(true);
        }
      }
    };
    void load();
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void load();
    }, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  // ---------- 数据加载 ----------
  const loadKnowledgeOrg = useCallback(async (): Promise<void> => {
    if (!isOwner || !currentComposer.current.ownerView) return;
    const epoch = ownerLoadEpochRef.current;
    const seq = ++knowledgeFetchSeq.current;
    const current = () => epoch === ownerLoadEpochRef.current && seq === knowledgeFetchSeq.current;
    setKnowledgeLoading(true);
    try {
      const [org, wsList] = await Promise.all([
        fetchKnowledgeOrg(),
        fetchWorkspaces().catch(() => [] as WorkspaceInfo[]),
      ]);
      if (!current()) return;
      setKnowledgeError("");
      setKnowledgeGroups(org.groups);
      setKnowledgePartitions(org.partitions);
      setCanManageLocal(org.can_manage_local);
      if (wsList.length > 0) {
        setWorkspaces(wsList);
      } else {
        setWorkspaces(
          org.partitions.flatMap((partition) =>
            partition.roots.map((root) => ({
              id: root.workspace_id,
              name: root.name,
              visibility: partition.scope,
              allow_owner_write: root.allow_owner_write,
              frozen: root.frozen,
              auto_update: root.auto_update,
              path: root.path,
            })),
          ),
        );
      }
      // A disconnected scope stays explicit until the user chooses a replacement.
    } catch (error) {
      if (!current()) return;
      if (authMode === "legacy" && error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        setLegacyOwner(false);
        showToast(describeError(error, "Token 校验未通过"), "error");
      } else {
        setKnowledgeError(describeError(error, currentComposer.current.en ? "Could not load the library." : "读取知识库分区与分组失败"));
      }
    } finally {
      if (current()) setKnowledgeLoading(false);
    }
  }, [isOwner, authMode, showToast]);

  const loadProfile = useCallback(async (): Promise<void> => {
    if (!isOwner || !currentComposer.current.ownerView) return;
    const epoch = ownerLoadEpochRef.current;
    const seq = ++profileFetchSeqRef.current;
    const current = () => epoch === ownerLoadEpochRef.current && seq === profileFetchSeqRef.current;
    setProfileLoading(true);
    try {
      const snapshot = await fetchProfileSnapshot();
      if (!current()) return;
      setProfileEntries(snapshot.entries);
      setProfilePromptBudget(snapshot.prompt_budget ?? null);
    } catch (error) {
      if (!current()) return;
      if (authMode === "legacy" && error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        setLegacyOwner(false);
      }
      showToast(describeError(error, language === "en" ? "Could not load your profile." : "读取用户画像失败"), "error");
    } finally {
      if (current()) setProfileLoading(false);
    }
  }, [isOwner, authMode, language, showToast]);

  const {
    telemetryCount7d, setTelemetryCount7d, annotationStats, setAnnotationStats, draftProfileCount, refreshSidebar,
  } = useSidebarCounts(ownerView, centerView === "profile", profileEntries, loadProfile);

  const loadSessions = useCallback(async (): Promise<SessionSummaryItem[]> => {
    if (!isOwner || !currentComposer.current.ownerView) return [];
    const epoch = ownerLoadEpochRef.current;
    const fetchSeq = ++sessionsFetchSeqRef.current;
    const revision = partitionRevision.current;
    try {
      const payload = await fetchSessions();
      if (epoch !== ownerLoadEpochRef.current || fetchSeq !== sessionsFetchSeqRef.current) {
        return payload.sessions;
      }
      setHistoryError(false);
      setSavedSessions(payload.sessions);
      setAutoCompactTokens(payload.settings.auto_compact_tokens);
      const nextDefaultPartition = payload.settings.default_partition_id ?? null;
      if (revision === partitionRevision.current) setDefaultPartitionId(nextDefaultPartition);
      if (revision === partitionRevision.current && !sessionsBootstrappedRef.current && payload.sessions.length === 0 && nextDefaultPartition) {
        setActivePartitionId((cur) => (cur ? cur : nextDefaultPartition));
      }
      if (payload.presets.length > 0) setThresholdPresets(payload.presets);
      return payload.sessions;
    } catch {
      if (epoch === ownerLoadEpochRef.current && fetchSeq === sessionsFetchSeqRef.current) setHistoryError(true);
      return [];
    } finally {
      if (epoch === ownerLoadEpochRef.current && fetchSeq === sessionsFetchSeqRef.current) {
        setSessionsLoaded(true);
      }
    }
  }, [isOwner]);

  // The user may keep typing while a history request is in flight. Read the
  // latest draft only once the destination is available and still requested.
  const composerState = {
    ownerView, sessionId, input, attachments, interactionMode, strictGrounding, activePartitionId,
    drafts, savedSessions, knowledgePartitions, defaultWrite, historyReview, readOnly: permissionMode === "read_only",
    blocked: busy || !!approval || uploadingAttachment || compacting || savingPartition || attachingWorkspace,
    hasMessages: messages.length > 0, en: language === "en",
    nativeAlerts: ownerView && health?.desktop_host === true && inDesktopWindow(),
    defaultStrict: harnessSettings?.safety.default_strict_grounding ?? false,
  };
  const currentComposer = useRef(composerState);
  const nativeAlertPreference = useRef<boolean | null | undefined>(undefined);
  currentComposer.current = composerState;

  const canLeaveChat = useCallback(() => {
    const current = currentComposer.current;
    if (!current.blocked && !abortRef.current) return true;
    showToast(current.en ? "Finish or stop the current task before switching chats." : "当前对话还有任务，完成或停止后再切换。");
    return false;
  }, [showToast]);

  const changeDraft = useCallback((nextId: string, discardId?: string) => {
    const current = currentComposer.current;
    const { drafts, sessionId: id, ownerView, input, attachments } = current;
    const incoming = drafts.get(nextId);
    if (ownerView && nextId === id && !incoming) return;
    const outgoing: Draft | null = ownerView && id !== discardId && (input.trim() || attachments.length) ? {
      input, attachments, partitionId: current.activePartitionId, mode: current.interactionMode,
      strict: current.strictGrounding, readOnly: current.readOnly, changedAt: new Date().toISOString(),
      unsent: !current.savedSessions.some(row => row.session_id === id),
    } : null;
    if (incoming || outgoing || discardId) setDrafts(prev => {
      const next = new Map(prev);
      next.delete(nextId);
      if (discardId) next.delete(discardId);
      if (outgoing) next.set(id, outgoing);
      return next;
    });
    setInput(incoming?.input ?? "");
    setAttachments(incoming?.attachments ?? []);
    setInteractionMode(incoming?.mode ?? "chat");
    setStrictGrounding(incoming?.strict ?? current.defaultStrict);
    setWriteChoice(incoming?.readOnly ? "read_only" : current.defaultWrite);
  }, []);

  const openSavedSession = useCallback(
    async (targetSessionId: string, review = false): Promise<void> => {
      const current = currentComposer.current;
      if (!isOwner || !current.ownerView || pendingRemoval.current.has(targetSessionId)) return;
      if (review && (targetSessionId !== current.sessionId || current.historyReview?.id !== targetSessionId ||
          current.historyReview.request !== undefined)) return;
      if (!review && targetSessionId === current.sessionId && current.hasMessages) {
        sessionRequest.current++;
        setTerminalDockOpen(false);
        setCenterView("chat");
        return;
      }
      if (!canLeaveChat()) return;
      sessionsBootstrappedRef.current = true;
      const seq = ++sessionRequest.current;
      if (review) setHistoryReview({ id: targetSessionId, request: seq });
      const unsent = current.drafts.get(targetSessionId)?.unsent &&
        !current.savedSessions.some(row => row.session_id === targetSessionId);
      try {
        const detail = unsent ? null : await fetchSessionDetail(targetSessionId);
        if (seq !== sessionRequest.current || !currentComposer.current.ownerView || !canLeaveChat()) return;
        if (pendingRemoval.current.has(targetSessionId)) return;
        const draft = currentComposer.current.drafts.get(targetSessionId);
        const id = detail?.session.session_id ?? targetSessionId;
        if (review && (!detail || id !== targetSessionId)) throw new Error("SESSION_MISMATCH");
        const scope = draft?.partitionId ?? detail?.session.partition_id ?? "";
        const missing = draft && scope && !currentComposer.current.knowledgePartitions.some(row => row.id === scope);
        // A second window may have finished a turn. Read the latest transcript
        // without resetting the local draft, uploads, scope, or permission mode.
        if (!review) changeDraft(id);
        setHistoryReview(undefined);
        setTerminalDockOpen(false);
        followLatestRef.current = true;
        setSessionId(id);
        if (detail) rememberSessionId(id);
        setMessages(detail?.session.messages.map(persistedToChatMessage) ?? []);
        setActiveSessionStats(detail?.stats ?? null);
        setActiveCheckpoints(detail?.session.checkpoints ?? []);
        setExpandedCheckpointId(null);
        if (!review) setActivePartitionId(scope);
        if (missing) {
          setWriteChoice("read_only");
          showToast(current.en ? "Draft restored. Choose a new folder before sending." : "草稿已恢复，原目录不可用。发送前请重新选择范围。");
        }
        setApprovals([]);
        setWorkCheckFailure(undefined);
        setApprovalStatus("");
        setSelectedEvidenceId(null);
        setCenterView("chat");
        if (review) {
          showToast(current.en ? "Reloaded saved messages." : "已重新读取保存的消息。");
        } else if (detail?.settings) {
          setAutoCompactTokens(detail.settings.auto_compact_tokens);
          if (detail.settings.default_partition_id !== undefined) {
            setDefaultPartitionId(detail.settings.default_partition_id ?? null);
          }
        }
      } catch (error) {
        if (seq === sessionRequest.current && currentComposer.current.ownerView) {
          showToast(current.en ? "Could not open this chat. Try again from the sidebar."
            : review ? "无法重新读取对话，请从侧栏重试。" : describeError(error, "加载历史对话失败，请从侧栏重试。"), "error");
        }
      } finally {
        if (review) setHistoryReview(now => now?.request === seq ? { id: targetSessionId } : now);
      }
    },
    [isOwner, showToast, canLeaveChat, changeDraft],
  );

  const loadModelRegistry = useCallback(async () => {
    if (!isOwner) return;
    const seq = ++modelRegistrySeqRef.current;
    try {
      const snapshot = await fetchModelRegistry();
      if (seq === modelRegistrySeqRef.current) setModelRegistry(snapshot);
    } catch {
      if (seq === modelRegistrySeqRef.current) {
        showToast(currentComposer.current.en ? "Could not load models. Retry in model settings." : "未能读取模型，可在模型设置中重试。", "error");
      }
    }
  }, [isOwner, showToast]);

  const loadRagSettings = useCallback(async () => {
    if (!isOwner) return;
    const seq = ++ragFetchSeq.current;
    try {
      const snapshot = await fetchRagSettings();
      if (seq === ragFetchSeq.current) setRagSettings(snapshot);
    } catch {
      // RAG 设置暂不可用时沿用安全默认值。
    }
  }, [isOwner]);

  const loadHarnessSettings = useCallback(async (reconcile = false) => {
    if (!isOwner) return;
    const epoch = ownerLoadEpochRef.current;
    const fetchSeq = ++harnessFetchSeqRef.current;
    const mutationSeqAtStart = harnessMutationSeqRef.current;
    try {
      const snapshot = await fetchHarnessSettings();
      if (epoch !== ownerLoadEpochRef.current || fetchSeq !== harnessFetchSeqRef.current) {
        return;
      }
      if (mutationSeqAtStart !== harnessMutationSeqRef.current) {
        return;
      }
      harnessSnapshotTime.current = Date.parse(snapshot.updated_at);
      if (snapshot.onboarding?.getting_started_seen === true) {
        guideSeenPersistedRef.current = true;
      }
      setHarnessSettings((prev) =>
        mergeFetchedHarnessSettings(prev, snapshot, guideSeenPersistedRef.current),
      );
      if (!harnessDefaultsAppliedRef.current) {
        harnessDefaultsAppliedRef.current = true;
        setWriteChoice(current => current ?? snapshot.safety.default_permission_mode);
        setStrictGrounding(snapshot.safety.default_strict_grounding);
      }
    } catch {
      if (reconcile && epoch === ownerLoadEpochRef.current && fetchSeq === harnessFetchSeqRef.current &&
          mutationSeqAtStart === harnessMutationSeqRef.current) {
        showToast(currentComposer.current.en ? "Could not verify the latest settings. Reload to check."
          : "未能核对最新设置，请刷新后确认。", "error");
      }
    } finally {
      if (epoch === ownerLoadEpochRef.current && fetchSeq === harnessFetchSeqRef.current) {
        setHarnessLoaded(true);
      }
    }
  }, [isOwner, showToast]);

  const saveModelChoice = useCallback(async (change: () => Promise<{ registry: ModelRegistrySnapshot }>) => {
    if (!ownerView || savingModel) return;
    const seq = ++modelRegistrySeqRef.current;
    setSavingModel(true);
    try {
      const { registry } = await change();
      if (seq === modelRegistrySeqRef.current) {
        setModelRegistry(registry);
        showToast(language === "en" ? "Model settings saved" : "模型设置已保存");
      }
    } catch (error) {
      if (seq === modelRegistrySeqRef.current) {
        showToast(describeError(error, language === "en" ? "Could not save model settings. Try again." : "未能保存模型设置，请重试。"), "error");
      }
    } finally {
      setSavingModel(false);
    }
  }, [ownerView, savingModel, language, showToast]);

  useEffect(() => {
    if (!ownerView) return;
    void loadKnowledgeOrg();
    void loadModelRegistry();
    void loadRagSettings();
    void loadHarnessSettings();
    const epoch = ownerLoadEpochRef.current;
    void loadSessions().then((list) => {
      if (epoch !== ownerLoadEpochRef.current || !currentComposer.current.ownerView || sessionsBootstrappedRef.current) return;
      sessionsBootstrappedRef.current = true;
      const previous = previewReturn.current;
      previewReturn.current = null;
      if (previous && (currentComposer.current.drafts.has(previous) || list.some(row => row.session_id === previous))) {
        void openSavedSession(previous);
        return;
      }
      if (previous || list.length === 0) return;
      const remembered = readRememberedSessionId();
      const target =
        (remembered && list.find((item) => item.session_id === remembered)?.session_id) ||
        list[0]?.session_id;
      if (target) void openSavedSession(target);
    });
  }, [
    ownerView,
    loadKnowledgeOrg,
    loadModelRegistry,
    loadRagSettings,
    loadHarnessSettings,
    loadSessions,
    openSavedSession,
  ]);

  useEffect(() => {
    if (isOwner) return;
    ownerLoadEpochRef.current += 1;
    guideAutoDecidedRef.current = false;
    guideSeenPersistedRef.current = false;
    guidePersistInFlightRef.current = null;
    harnessDefaultsAppliedRef.current = false;
    harnessSnapshotTime.current = 0;
    setHarnessSettings(null);
    setHarnessLoaded(false);
    setSessionsLoaded(false);
    sessionRequest.current++;
    setDrafts(new Map());
    setHistoryReview(undefined);
    sessionsBootstrappedRef.current = false;
    previewReturn.current = null;
    setSavedSessions([]);
    setHistoryError(false);
    setDefaultPartitionId(null);
    setDiscoveryCount(0);
    setAtlasSummary(null);
    setPendingImport(null);
    setWorkspaceConfirmError("");
    setPartitionDetail(null);
    setKnowledgeLoading(false);
    setKnowledgeError("");
    setCanManageLocal(false);
    setFolderOperation(undefined);
    folderSaving.current = null;
    setKnowledgePartitions([]);
    setKnowledgeGroups([]);
    setWorkspaces([]);
    modelRegistrySeqRef.current++;
    setModelRegistry(null);
    ragFetchSeq.current++;
    setRagSettings(null);
    setProfileEntries([]);
    setProfilePromptBudget(null);
    setProfileLoading(false);
    setExportScope("");
    setIncludeDrafts(false);
    closeExportPreview();
    setGuideSource((cur) => {
      if (cur === "auto") {
        guideSourceRef.current = null;
        return null;
      }
      return cur;
    });
  }, [isOwner, closeExportPreview]);

  useEffect(() => {
    if (!ownerView && guideSource === "auto") {
      guideSourceRef.current = null;
      setGuideSource(null);
    }
  }, [guideSource, ownerView]);

  useEffect(() => {
    const decision = evaluateGettingStartedAutoOpen({
      authReady,
      ownerView,
      publicAtlasRoute,
      harnessLoaded,
      sessionsLoaded,
      harnessSettings,
      savedSessionsCount: savedSessions.length,
      hasBlockingOverlay: settingsOpen || loginOpen || approval !== null || pendingImport !== null,
      guideOpen,
      autoDecided: guideAutoDecidedRef.current,
    });
    if (decision === "wait") return;
    guideAutoDecidedRef.current = true;
    if (decision === "open") {
      setDrawer(null);
      guideSourceRef.current = "auto";
      setGuideSource("auto");
    }
  }, [
    approval,
    authReady,
    guideOpen,
    harnessLoaded,
    harnessSettings,
    loginOpen,
    ownerView,
    pendingImport,
    publicAtlasRoute,
    savedSessions.length,
    sessionsLoaded,
    settingsOpen,
  ]);

  // The macOS host marks both documents before the first render, even while /health is pending.
  const macTitlebar = document.documentElement.hasAttribute("data-macos-titlebar");
  const customWindowControls = health?.desktop_host === true && !macTitlebar;
  useEffect(() => {
    // /health is public and may resolve before the local session cookie exists.
    if (!customWindowControls || !authReady || !isOwner) return;
    let cancelled = false;
    let timer: number | null = null;
    const syncState = () => {
      void fetchDesktopWindowState()
        .then((res) => {
          if (!cancelled) setWindowMaximized(Boolean(res.maximized));
        })
        .catch(() => {});
    };
    syncState();
    const onResize = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(syncState, 180);
    };
    window.addEventListener("resize", onResize);
    return () => {
      cancelled = true;
      window.removeEventListener("resize", onResize);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [customWindowControls, authReady, isOwner]);

  const windowActionFailed = useCallback(() => {
    showToast(language === "en" ? "Could not control the desktop window. Try again." : "窗口操作失败，请重试。", "error");
  }, [language, showToast]);

  const handleToggleMaximizeWindow = useCallback(async () => {
    try {
      const res = await toggleMaximizeDesktopWindow();
      setWindowMaximized(Boolean(res.maximized));
    } catch {
      windowActionFailed();
    }
  }, [windowActionFailed]);

  // 后台存在待索引队列时自动每 5 秒刷新健康进度与知识库统计，归零或窗口隐藏时自动暂停。
  const indexQueueDepth = health?.ipc?.index_queue_depth ?? 0;
  useEffect(() => {
    if (!ownerView || indexQueueDepth <= 0) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void fetchHealth().then(setHealth).catch(() => {});
      void loadKnowledgeOrg();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [ownerView, indexQueueDepth, loadKnowledgeOrg]);

  // 客户端异常自动上报诊断日志
  useEffect(() => {
    if (!isOwner) return;
    const onError = (event: ErrorEvent) => {
      void reportClientLog({
        level: "error",
        event: "window_error",
        message: event.message || "未捕获的前端异常",
        meta: {
          filename: event.filename || "",
          lineno: event.lineno || 0,
          colno: event.colno || 0,
        },
      });
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      const reason =
        event.reason instanceof Error ? event.reason.message : String(event.reason ?? "unknown");
      void reportClientLog({ level: "error", event: "unhandled_rejection", message: reason });
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, [isOwner]);

  // ---------- 会话管理 ----------
  const resetConversation = useCallback((options?: { logout?: boolean; switchView?: boolean; discardId?: string }) => {
    if (!options?.logout && !canLeaveChat()) return;
    sessionRequest.current++;
    const freshId = newSessionId();
    if (options?.switchView || options?.logout) sentPromptHistoryRef.current = [];
    if (options?.logout) {
      abortRef.current?.abort();
      previewReturn.current = null;
      rememberSessionId("");
      setDrawer(null);
      setInput("");
      setDrafts(new Map());
    } else {
      sessionsBootstrappedRef.current = !options?.switchView;
      changeDraft(freshId, options?.discardId);
    }
    clearSessionQuery();
    setHistoryReview(undefined);
    setMessages([]);
    setSessionId(freshId);
    if (currentComposer.current.ownerView && !options?.switchView && !options?.logout) rememberSessionId(freshId);
    const rememberedPartition =
      defaultPartitionId && knowledgePartitions.some((p) => p.id === defaultPartitionId)
        ? defaultPartitionId
        : "";
    setActivePartitionId(options?.switchView || options?.logout ? "" : rememberedPartition);
    setInteractionMode("chat");
    setActiveSessionStats(null);
    setActiveCheckpoints([]);
    setExpandedCheckpointId(null);
    setApprovals([]);
    setWorkCheckFailure(undefined);
    setApprovalStatus("");
    setSelectedEvidenceId(null);
    setServerRole(null);
    setAttachments([]);
    setWriteChoice(options?.logout ? null : harnessSettings?.safety.default_permission_mode ?? null);
    setStrictGrounding(!options?.logout && !!harnessSettings?.safety.default_strict_grounding);
    setCenterView("chat");
    setTerminalDockOpen(false);
    if (!options?.logout && !options?.switchView && !options?.discardId) {
      requestFocus({ field: "composer" });
      if (currentComposer.current.ownerView && (currentComposer.current.input.trim() || currentComposer.current.attachments.length)) {
        showToast(currentComposer.current.en ? "Draft kept in this window" : "草稿已暂存，关闭应用前可在侧栏找回");
      }
    }
  }, [defaultPartitionId, harnessSettings, knowledgePartitions, canLeaveChat, changeDraft, clearSessionQuery, showToast]);

  // A rejected legacy token can end an owner session without going through the logout button.
  useLayoutEffect(() => {
    if (isOwner || view !== "owner") return;
    clearLegacyToken();
    setView("guest");
    setRightTab("evidence");
    setSettingsOpen(false);
    resetConversation({ logout: true });
  }, [isOwner, view, resetConversation]);

  const switchAudience = useCallback((next: "guest" | "owner") => {
    const current = currentComposer.current;
    if (current.ownerView === (next === "owner")) return true;
    if (!canLeaveChat()) return false;
    if (current.ownerView) previewReturn.current = current.sessionId;
    resetConversation({ switchView: true });
    setView(next);
    setRightTab(next === "owner" ? "knowledge" : "evidence");
    return true;
  }, [canLeaveChat, resetConversation]);

  const handleSelectConversationPartition = useCallback(
    async (
      nextPartitionId: string,
      options?: { rememberDefault?: boolean; partitionNameOverride?: string; silent?: boolean },
    ): Promise<boolean> => {
      const current = currentComposer.current;
      if (!ownerView || !current.ownerView || sessionId !== current.sessionId) return false;
      if (busy || approval || savingPartition || pendingRemoval.current.has(sessionId)) {
        showToast(current.en ? "Finish the current operation before changing workspaces." : "请等当前操作完成后再切换工作区。");
        return false;
      }
      const epoch = ownerLoadEpochRef.current;
      const normalized = nextPartitionId.trim();
      sessionsBootstrappedRef.current = true;
      sessionRequest.current++;
      setSavingPartition(true);
      const partitionName =
        options?.partitionNameOverride?.trim() ||
        (normalized.length > 0
          ? (knowledgePartitions.find((item) => item.id === normalized)?.name ?? normalized)
          : current.en ? "All knowledge" : "全部知识库");
      let applied = false;
      try {
        if (current.savedSessions.some(item => item.session_id === sessionId)) {
          await updatePersistedSession(sessionId, { partition_id: normalized || null });
          if (epoch !== ownerLoadEpochRef.current) return false;
          setSavedSessions((prev) =>
            prev.map((item) =>
              item.session_id === sessionId ? { ...item, partition_id: normalized || null } : item,
            ),
          );
        }
        setActivePartitionId(normalized);
        applied = true;
        if (options?.rememberDefault !== false) {
          const res = await updateSessionSettings({ default_partition_id: normalized || null });
          if (epoch !== ownerLoadEpochRef.current) return false;
          partitionRevision.current++;
          setDefaultPartitionId(res.settings.default_partition_id ?? null);
        }
        if (!options?.silent) {
          showToast(current.en ? `Using ${partitionName}` + (options?.rememberDefault === false ? "" : " for this and new chats")
            : `本对话已切换至「${partitionName}」` + (options?.rememberDefault === false ? "" : "（新对话将默认沿用）"));
        }
        return true;
      } catch (error) {
        if (epoch !== ownerLoadEpochRef.current) return false;
        const message = applied
          ? (current.en ? "Changed this chat only. Could not save the default." : "仅当前对话已切换，未能保存新对话默认工作区。")
          : (current.en ? "Could not change workspace." : "未能切换当前对话工作区。");
        showToast(message + " " + describeError(error, ""), "error");
        return false;
      } finally {
        setSavingPartition(false);
      }
    },
    [knowledgePartitions, ownerView, sessionId, busy, approval, savingPartition, showToast],
  );

  const selectLibrary = useCallback((id: string) => {
    setDrawer(null);
    void handleSelectConversationPartition(id, { rememberDefault: true });
    setCenterView("chat");
    setTerminalDockOpen(false);
  }, [handleSelectConversationPartition]);

  const handleQuickAttachLocalPath = useCallback(
    async (rawPath: string, createIfMissing: boolean, { indexIntoKb, allowWrite }: NewFolderOptions): Promise<boolean> => {
      if (!canManageLocal) return false;
      const trimmed = rawPath.trim();
      if (!trimmed) return false;
      const originSessionId = sessionIdRef.current;
      setAttachingWorkspace(true);
      try {
        const result = await quickAttachWorkspace({
          path: trimmed,
          allow_owner_write: allowWrite,
          index_into_kb: indexIntoKb,
          create_if_missing: createIfMissing,
        });
        await loadKnowledgeOrg();
        setCatalogRefreshToken((token) => token + 1);
        const partition = result.partition;
        const displayName = partition?.name || result.workspace?.name || trimmed;
        const switchedAway = sessionIdRef.current !== originSessionId;
        let boundOk = true;
        if (partition?.id && !switchedAway) {
          boundOk = await handleSelectConversationPartition(partition.id, {
            rememberDefault: true,
            partitionNameOverride: displayName,
            silent: true,
          });
        }
        if (!boundOk) {
          return true;
        }
        const writable = result.workspace?.allow_owner_write ?? allowWrite;
        const en = language === "en";
        const access = en ? (writable ? "writable" : "read only") : (writable ? "可写" : "只读");
        if (!result.persisted) {
          showToast(
            `工作区「${displayName}」已在本次会话挂载，但写入本地配置文件失败（重启后可能需重新挂载）`,
            "error",
          );
        } else if (switchedAway) {
          showToast(en ? `Added ${displayName} · ${access}` : `已添加「${displayName}」· ${access}`);
        } else if (result.already_existed) {
          showToast(en ? `${displayName} already exists · Kept original access (${access}) and indexing`
            : `「${displayName}」已存在，沿用原有权限（${access}）和索引设置`);
        } else if (indexIntoKb) {
          showToast(en ? `Indexing ${displayName} · ${access}` : `「${displayName}」正在建立索引 · ${access}`);
        } else {
          showToast(en ? `${displayName} · Work only · ${access}` : `「${displayName}」仅作工作目录 · ${access}`);
        }
        return true;
      } catch (error) {
        throw new Error(describeError(error, "挂载本机目录失败，请确认路径安全有效"));
      } finally {
        setAttachingWorkspace(false);
      }
    },
    [canManageLocal, handleSelectConversationPartition, language, loadKnowledgeOrg, showToast],
  );

  const handlePickLocalWorkspaceForChat = useCallback(
    async (options: NewFolderOptions): Promise<boolean> => {
      if (!canManageLocal) return false;
      setAttachingWorkspace(true);
      try {
        const picked = await pickWorkspaceFolder();
        if (picked.cancelled) return false;
        if (picked.unavailable || !picked.path) {
          showToast(picked.message || "当前环境无法弹出系统目录框，可点击「输入路径」直接填写", "info");
          return false;
        }
        return await handleQuickAttachLocalPath(picked.path, false, options);
      } catch (error) {
        throw new Error(describeError(error, "打开本机文件夹选择器失败，可点击「输入路径」填写"));
      } finally {
        setAttachingWorkspace(false);
      }
    },
    [canManageLocal, handleQuickAttachLocalPath, showToast],
  );

  const resolvedShortcuts = useMemo(
    () => resolveShortcutMap(harnessSettings?.shortcuts),
    [harnessSettings?.shortcuts],
  );
  const desktopTerminalAvailable = Boolean(
    ownerView &&
      health?.desktop_host === true &&
      health?.plugins?.some((item) => item.id === "harness-dock" && item.enabled),
  );
  const activeModelContextLimit = useMemo(
    () =>
      resolveActiveModelContextLimit({
        modelRegistry,
        modelOverride,
        health,
        currentThreshold: autoCompactTokens,
      }),
    [modelRegistry, modelOverride, health, autoCompactTokens],
  );

  useEffect(() => {
    promptHistoryIdxRef.current = -1;
    promptHistoryDraftRef.current = "";
  }, [sessionId]);

  const handleComposerInputChange = useCallback((value: string) => {
    promptHistoryIdxRef.current = -1;
    promptHistoryDraftRef.current = "";
    setInput(value);
  }, []);

  const toggleGuideLines = useCallback(() => {
    setGuideLinesEnabled(!guideLinesEnabled);
    if (guideLinesEnabled) return;
    setCenterView("chat");
    setTerminalDockOpen(false);
    setRightTab("evidence");
    setRightOpen(true);
  }, [guideLinesEnabled, setRightOpen]);

  // 全局高频快捷键（支持在 设置 -> 快捷键 中自由调整）
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (
        event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        document.querySelector("dialog[open]") ||
        shouldBlockGlobalShortcuts({
          settingsOpen,
          guideOpen,
          loginOpen,
          approvalOpen: approval !== null,
        }) ||
        (event.target instanceof Element && event.target.closest(".v2-term-dock") &&
          !matchesKeyCombo(event, resolvedShortcuts.toggle_terminal))
      ) {
        return;
      }

      if (matchesKeyCombo(event, resolvedShortcuts.new_chat)) {
        event.preventDefault();
        if (!event.repeat) resetConversation();
        return;
      }
      if (ownerView && matchesKeyCombo(event, resolvedShortcuts.search_sessions)) {
        event.preventDefault();
        setLeftOpen(true);
        requestFocus({ field: "search" });
        return;
      }
      if (matchesKeyCombo(event, resolvedShortcuts.focus_composer)) {
        event.preventDefault();
        setDrawer(null);
        setTerminalDockOpen(false);
        setCenterView("chat");
        requestFocus({ field: "composer" });
        return;
      }
      if (ownerView && matchesKeyCombo(event, resolvedShortcuts.toggle_left_sidebar)) {
        event.preventDefault();
        setLeftOpen(!leftOpen);
        return;
      }
      if (matchesKeyCombo(event, resolvedShortcuts.toggle_right_sidebar)) {
        event.preventDefault();
        if (!compact && centerView === "discovery") {
          setInspectDigest(!rightOpen);
        } else {
          setRightOpen(!rightOpen);
        }
        return;
      }
      if (matchesKeyCombo(event, resolvedShortcuts.open_settings)) {
        event.preventDefault();
        setSettingsTab((cur) => (ownerView ? cur : "appearance"));
        setSettingsOpen(true);
        return;
      }
      if (ownerView && !busy && matchesKeyCombo(event, resolvedShortcuts.toggle_interaction_mode)) {
        event.preventDefault();
        setInteractionMode((prev) => {
          const next = prev === "work" ? "chat" : "work";
          showToast(
            next === "work"
              ? (language === "en" ? "Switched to Work mode" : "已切换到 Work 模式")
              : (language === "en" ? "Switched to Chat mode" : "已切换到 Chat 模式"),
          );
          return next;
        });
        return;
      }
      if (ownerView && matchesKeyCombo(event, resolvedShortcuts.toggle_strict_grounding)) {
        event.preventDefault();
        setStrictGrounding((prev) => {
          const next = !prev;
          showToast(
            next
              ? (language === "en" ? "KB-only grounding enabled" : "已开启「仅限知识库内回答」")
              : (language === "en" ? "KB-only grounding disabled" : "已关闭「仅限知识库内回答」"),
          );
          return next;
        });
        return;
      }
      if (matchesKeyCombo(event, resolvedShortcuts.toggle_guide_lines)) {
        event.preventDefault();
        toggleGuideLines();
        return;
      }
      if (desktopTerminalAvailable && matchesKeyCombo(event, resolvedShortcuts.toggle_terminal)) {
        event.preventDefault();
        toggleTerminal();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    approval,
    busy,
    toggleGuideLines,
    centerView,
    compact,
    desktopTerminalAvailable,
    guideOpen,
    language,
    leftOpen,
    loginOpen,
    ownerView,
    resetConversation,
    resolvedShortcuts,
    rightOpen,
    setLeftOpen,
    setRightOpen,
    settingsOpen,
    showToast,
  ]);

  const handleRenameSession = useCallback(
    async (targetId: string, title: string): Promise<void> => {
      const trimmed = title.trim();
      if (!trimmed) return;
      try {
        await updatePersistedSession(targetId, { title: trimmed });
        await loadSessions();
        showToast("已更新对话标题");
      } catch (error) {
        showToast(describeError(error, "重命名对话失败"), "error");
      }
    },
    [loadSessions, showToast],
  );

  const removeSession = useCallback(
    async (targetId: string, action: "delete" | "deleteArchived" | "archive" | "discard") => {
      const current = currentComposer.current;
      if (!current.ownerView || pendingRemoval.current.has(targetId)) return;
      const active = current.sessionId === targetId;
      if (active && !canLeaveChat()) return;
      const forget = (freshId?: string) => setDrafts(prev => removeSessionDraft(prev, targetId, freshId));
      const { en } = current;
      if (action === "discard") {
        if (!active && current.drafts.get(targetId)?.unsent) {
          forget();
          showToast(en ? "Draft discarded" : "草稿已丢弃");
        }
        return;
      }
      const archive = action === "archive";
      // Archive settings authorize removal of the saved record only. Another
      // window may have archived a chat that still has a local draft here.
      const fromStorage = action === "deleteArchived";
      if (archive && (current.drafts.has(targetId) || (active && (current.input.trim() || current.attachments.length)))) {
        showToast(en ? "Send or clear the draft before archiving." : "这段对话有草稿，发送或清空后再归档。");
        return;
      }
      const epoch = ownerLoadEpochRef.current;
      // Keep a confirmed draft intact until deletion is acknowledged. Never
      // guess which words in a partially edited draft were meant to survive.
      const locked = !fromStorage && !!(current.input.trim() || current.attachments.length);
      if (active) setRemovingChat({ id: targetId, archive, locked });
      pendingRemoval.current.add(targetId);
      sessionRequest.current++;
      try {
        if (archive) await updatePersistedSession(targetId, { archived: true });
        else await deletePersistedSession(targetId);
        if (epoch !== ownerLoadEpochRef.current) return;
        const keepDraft = fromStorage || (active && !locked);
        forget(keepDraft && targetId !== sessionIdRef.current ? newSessionId() : undefined);
        if (targetId === sessionIdRef.current) {
          // Keep any text the user typed while the server was saving the change.
          const latest = currentComposer.current;
          const edited = !locked && (latest.input.trim() || latest.attachments.length);
          resetConversation({ discardId: targetId });
          if (edited) {
            setInput(latest.input);
            setAttachments(latest.attachments);
            setInteractionMode(latest.interactionMode);
            setActivePartitionId(latest.activePartitionId);
            setStrictGrounding(latest.strictGrounding);
            if (latest.readOnly) setWriteChoice("read_only");
          }
        }
        setSavedSessions(old => old.filter(chat => chat.session_id !== targetId));
        void loadSessions();
        if (fromStorage) return true;
        showToast(archive ? (en ? "Archived. Restore in Storage & data." : "已归档，可在「存储与数据」中恢复")
          : en ? "Conversation deleted" : "对话已删除");
      } catch (error) {
        if (epoch !== ownerLoadEpochRef.current) return;
        if (fromStorage) throw error;
        const fallback = archive ? en ? "Could not archive the chat." : "归档对话失败"
          : en ? "Could not delete the chat." : "删除对话失败";
        if (!archive && sessionBusy(error)) {
          if (targetId === sessionIdRef.current) setHistoryReview({ id: targetId });
          showToast(sessionBusyMessage("delete", en), "error");
        } else {
          showToast(describeError(error, fallback, en), "error");
        }
      } finally {
        pendingRemoval.current.delete(targetId);
        if (active) setRemovingChat(now => now?.id === targetId ? undefined : now);
      }
    }, [canLeaveChat, loadSessions, resetConversation, showToast],
  );
  const handleArchiveSession = useCallback((id: string) => removeSession(id, "archive"), [removeSession]);
  const handleDeleteSession = useCallback((id: string, unsent: boolean) =>
    removeSession(id, unsent ? "discard" : "delete"), [removeSession]);

  const handleChangeCompactThreshold = useCallback(
    async (nextTokens: number): Promise<void> => {
      const epoch = ownerLoadEpochRef.current;
      try {
        const res = await updateSessionSettings(nextTokens);
        if (epoch !== ownerLoadEpochRef.current) return;
        setAutoCompactTokens(res.settings.auto_compact_tokens);
        if (res.presets.length > 0) setThresholdPresets(res.presets);
        const tokens = res.settings.auto_compact_tokens;
        setActiveSessionStats(current => current && ({
          ...current,
          threshold_tokens: tokens,
          usage_ratio: tokens > 0 ? current.active_tokens / tokens : 0,
          needs_compaction: tokens > 0 && current.active_tokens >= tokens,
        }));
        showToast(
          res.settings.auto_compact_tokens === 0
            ? (language === "en" ? "Auto-compaction disabled (manual still available)" : "已关闭自动上下文压缩（保留手动压缩）")
            : (language === "en"
                ? `Auto-compact threshold set to ${formatContextTokensShort(res.settings.auto_compact_tokens, "en")}`
                : `自动压缩阈值已更新为 ${formatContextTokensShort(res.settings.auto_compact_tokens, "zh")}（${res.settings.auto_compact_tokens.toLocaleString()} tokens）`),
        );
      } catch (error) {
        if (epoch === ownerLoadEpochRef.current) {
          showToast(describeError(error, language === "en" ? "Could not save the compaction threshold." : "更新压缩阈值失败"), "error");
        }
      }
    },
    [language, showToast],
  );

  const handleCompactNow = useCallback(async (): Promise<void> => {
    if (!isOwner || compacting || busy) return;
    const en = language === "en";
    setCompacting(true);
    try {
      const result = await compactPersistedSession(sessionId);
      setActiveSessionStats(result.stats);
      setActiveCheckpoints(result.session.checkpoints ?? []);
      if (result.compacted && result.checkpoint) {
        showToast(
          en ? `Compacted from ${formatCompactTokens(result.checkpoint.tokens_before)} to ${formatCompactTokens(result.checkpoint.tokens_after)} tokens. Original messages kept.`
            : `压缩完成：${formatCompactTokens(result.checkpoint.tokens_before)} → ${formatCompactTokens(result.checkpoint.tokens_after)} tokens（原文完整保留）`,
        );
      } else {
        showToast(en ? "No messages to compact yet." : result.reason ?? "当前活跃消息较少，暂无需压缩。");
      }
      await loadSessions();
    } catch (error) {
      showToast(error instanceof ApiError && error.code === "WORKSPACE_FROZEN"
        ? (en ? "This chat may include frozen folders. Unfreeze them before compacting."
          : "此会话可能包含已冻结目录的资料，请先解冻相关目录再压缩。")
        : describeError(error, en ? "Could not compact this chat." : "手动压缩上下文失败", en), "error");
    } finally {
      setCompacting(false);
    }
  }, [busy, compacting, isOwner, language, loadSessions, sessionId, showToast]);

  const handleExportSessionMarkdown = useCallback(
    async (targetId: string): Promise<void> => {
      try {
        const exported = await exportPersistedSession(targetId);
        const blob = new Blob([exported.markdown], { type: "text/markdown;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = exported.filename || `${targetId}.md`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
        showToast(`已导出 ${exported.filename}`);
      } catch (error) {
        showToast(describeError(error, "导出 Markdown 失败"), "error");
      }
    },
    [showToast],
  );

  // ---------- G2 临时附件上传与移除 ----------
  const handleUploadFile = useCallback(
    async (file: File): Promise<void> => {
      if (!ownerView || pendingRemoval.current.has(sessionIdRef.current)) return;
      if (currentComposer.current.attachments.length >= 5) {
        showToast(currentComposer.current.en ? "Up to 5 attachments. Remove one to add another." : "最多添加 5 个附件，请先移除一个再添加。", "error");
        return;
      }
      const origin = sessionIdRef.current;
      setUploadingAttachment(true);
      try {
        const uploaded = await uploadAttachment(file);
        if (sessionIdRef.current !== origin || !currentComposer.current.ownerView) return;
        setAttachments((prev) => [...prev, uploaded]);
        showToast(currentComposer.current.en ? `Attached ${uploaded.file_name} · ${uploaded.char_count} characters`
          : `已解析附件：${uploaded.file_name}（${uploaded.char_count} 字符）`);
      } catch (error) {
        showToast(describeError(error, "上传并解析附件失败"), "error");
      } finally {
        setUploadingAttachment(false);
      }
    },
    [ownerView, showToast],
  );

  const onAttachPdf: AttachWorkspacePdf | undefined = ownerView && canManageLocal ? async (source, hash, selection) => {
    const current = currentComposer.current;
    if (current.blocked || current.attachments.length >= 5 || pendingRemoval.current.has(current.sessionId)) {
      throw new Error("ATTACHMENT_UNAVAILABLE");
    }
    setUploadingAttachment(true);
    try {
      const uploaded = await attachWorkspacePdf(source, hash);
      const latest = currentComposer.current;
      if (!latest.ownerView || latest.sessionId !== current.sessionId || latest.attachments.length >= 5 ||
          latest.activePartitionId !== current.activePartitionId || pendingRemoval.current.has(current.sessionId)) {
        await deleteAttachment(uploaded.attachment_id);
        throw new Error("ATTACHMENT_UNAVAILABLE");
      }
      setAttachments(previous => [...previous, { ...uploaded, pdf_selection: selection }]);
      if (compact) closeDrawer();
      showToast(latest.en ? "Attached to this draft" : "已附到当前草稿");
    } finally { setUploadingAttachment(false); }
  } : undefined;

  const handleRemoveAttachment = useCallback(async (attachmentId: string): Promise<void> => {
    setAttachments((prev) => prev.filter((item) => item.attachment_id !== attachmentId));
    try {
      await deleteAttachment(attachmentId);
    } catch {
      /* ignore best-effort cleanup */
    }
  }, []);

  // ---------- 对话流式发送 ----------
  const patchMessage = useCallback(
    (
      id: string,
      patch: Partial<ChatMessage> | ((message: ChatMessage) => Partial<ChatMessage>),
    ): void => {
      setMessages((previous) =>
        previous.map((message) =>
          message.id === id
            ? { ...message, ...(typeof patch === "function" ? patch(message) : patch) }
            : message,
        ),
      );
    },
    [],
  );

  const sendMessage = useCallback(
    async (raw?: string, task?: WorkTask): Promise<void> => {
      const text = (task?.goal ?? raw ?? input).trim();
      if (text.length === 0 || busy || abortRef.current || pendingRemoval.current.has(sessionId)) return;
      const current = currentComposer.current;
      if (ownerView && !task && /^\/delegate(?:\s|$)/i.test(text)) {
        showToast(current.en ? "Use /delegate in Savalet TUI. Only the original terminal can approve it."
          : "请在 Savalet TUI 使用 /delegate，外发前需本人在原终端审批。");
        composerInputRef.current?.focus();
        return;
      }
      if (current.blocked || savingModel) {
        if (!busy) showToast(current.en ? "Wait for the current operation to finish." : "请等当前操作完成后再发送。");
        return;
      }
      if (ownerView && activePartitionId && !current.knowledgePartitions.some(row => row.id === activePartitionId)) {
        showToast(current.en ? "Choose an available folder or All knowledge before sending."
          : "原目录不可用。请重新选择范围，或明确选择「全部知识库」。");
        return;
      }
      if (ownerView && activePartitionId && allFrozen(current.knowledgePartitions.find(row => row.id === activePartitionId)?.roots ?? [])) {
        showToast(current.en ? "Folder frozen. Unfreeze it or choose another library." : "目录已冻结，请先解冻或选择其他知识库。");
        return;
      }
      if (!task && raw && (input.trim() || attachments.length)) {
        showToast(current.en ? "Send or clear your draft first." : "有未发送的内容，请先发送或清空草稿。");
        composerInputRef.current?.focus();
        return;
      }
      if (!task && attachments.some(file => Date.parse(file.expires_at) <= Date.now())) {
        showToast(current.en ? "Remove expired attachments and add them again." : "有附件已过期，请移除后重新添加。");
        return;
      }
      sessionRequest.current++;
      sessionsBootstrappedRef.current = true;

      // 记录已发送消息，供输入框上下键快速回溯（去重相邻重复项，上限 50 条）
      const ring = sentPromptHistoryRef.current;
      if (ring[ring.length - 1] !== text) {
        ring.push(text);
        if (ring.length > 50) ring.splice(0, ring.length - 50);
      }
      promptHistoryIdxRef.current = -1;
      promptHistoryDraftRef.current = "";

      const attachedSnapshot = ownerView && !task ? [...attachments] : [];
      const pdfSelections = attachedSnapshot.flatMap(item => item.pdf_selection
        ? [{ attachment_id: item.attachment_id, ...item.pdf_selection }] : []);
      setWorkCheckFailure(undefined);
      const nowIso = new Date().toISOString();
      const userMessage: ChatMessage = {
        id: newMessageId("u"),
        role: "user",
        text:
          attachedSnapshot.length > 0
            ? `[已附加文件：${attachedSnapshot.map((a) => a.file_name).join("、")}]\n${text}`
            : text,
        createdAt: nowIso,
        evidenceIds: [],
        evidences: [],
        warnings: [],
      };
      const assistantId = newMessageId("a");
      followLatestRef.current = true;
      setMessages((previous) => [
        ...previous,
        userMessage,
        {
          id: assistantId,
          role: "assistant",
          text: "",
          createdAt: nowIso,
          streaming: true,
          evidenceIds: [],
          evidences: [],
          warnings: [],
        },
      ]);
      if (!task) {
        setInput("");
        setAttachments([]);
      }
      setBusy(true);
      setSelectedEvidenceId(null);

      const controller = new AbortController();
      abortRef.current = controller;
      const body: ChatRequestBody = {
        message: text,
        session_id: sessionId,
        page_url: `${location.origin}${location.pathname}`,
        ...(ownerView ? { partition_id: activePartitionId.length > 0 ? activePartitionId : null } : {}),
        ...(ownerView && modelOverride !== "auto" ? { model_override: modelOverride } : {}),
        ...(ownerView ? { interaction_mode: interactionMode } : {}),
        ...(task ? {
          interaction_mode: "work" as const, work_task_id: task.id, attachment_ids: task.attachment_ids,
          // A cancelled proposal can only be restarted via explicit workbench review.
          work_task_revision: task.reason === "CANCELLED" ? undefined : task.resume_revision,
        } : {}),
        ...(ownerView ? { permission_mode: permissionMode } : {}),
        ...(ownerView ? { strict_grounding: strictGrounding } : {}),
        ...(attachedSnapshot.length > 0
          ? { attachment_ids: attachedSnapshot.map((a) => a.attachment_id) }
          : {}),
        ...(pdfSelections.length ? { pdf_selections: pdfSelections } : {}),
      };

      let started = false;
      let terminalReceived = false;
      // A proposal is also included in the final event. Wait for the message ID before allowing confirmation.
      const pendingApprovals: PendingApproval[] = [];
      try {
        const outcome = await streamChat(
          body,
          {
            onStart: (payload) => {
              started = true;
              setHistoryReview(previous => previous?.id === sessionId ? undefined : previous);
              if (payload.role) setServerRole(payload.role);
            },
            onDelta: (delta) => {
              patchMessage(assistantId, (message) => ({ text: message.text + delta }));
            },
            onApproval: (pending) => {
              pendingApprovals.push(pending);
            },
            onRoute: (payload) => {
              patchMessage(assistantId, {
                route: payload.route,
                routeReason: payload.reason,
                modelTier: payload.model_tier,
              });
            },
            onThinkingDelta: (delta) => {
              patchMessage(assistantId, (message) => ({
                thinking: `${message.thinking ?? ""}${delta}`,
                thinkingStartedAt: message.thinkingStartedAt ?? Date.now(),
              }));
            },
            onThinkingDone: (payload) => {
              patchMessage(assistantId, (message) => ({
                thinking: payload.text.length > 0 ? payload.text : (message.thinking ?? ""),
                thinkingDurationMs: payload.duration_ms,
                thinkingStartedAt: message.thinkingStartedAt ?? null,
              }));
            },
            onToolStart: (step) => {
              patchMessage(assistantId, (message) => ({
                trace: upsertTraceStep(message.trace, step),
                ...(step.tool_name === "mode.switch_to_work"
                  ? {
                      text: "",
                      escalatedToWork: true,
                      escalationReason: step.summary || message.escalationReason,
                    }
                  : {}),
              }));
            },
            onToolEnd: (step) => {
              patchMessage(assistantId, (message) => ({
                trace: upsertTraceStep(message.trace, step),
              }));
            },
            onCompacted: (payload) => {
              setActiveSessionStats(payload.stats);
              setActiveCheckpoints((prev) =>
                prev.some((c) => c.checkpoint_id === payload.checkpoint.checkpoint_id)
                  ? prev
                  : [...prev, payload.checkpoint],
              );
              showToast(
                `已自动压缩上下文：${formatCompactTokens(payload.checkpoint.tokens_before)} → ${formatCompactTokens(payload.checkpoint.tokens_after)} tokens`,
              );
            },
            onDone: (done) => {
              if (terminalReceived || controller.signal.aborted || sessionIdRef.current !== sessionId) return;
              terminalReceived = true;
              const answer = done.answer ?? {};
              patchMessage(assistantId, (message) => {
                const reasoning =
                  typeof answer.reasoning === "string" && answer.reasoning.trim().length > 0
                    ? answer.reasoning
                    : (message.thinking ?? "");
                const duration =
                  typeof message.thinkingDurationMs === "number"
                    ? message.thinkingDurationMs
                    : typeof message.thinkingStartedAt === "number"
                      ? Date.now() - message.thinkingStartedAt
                      : null;
                const incomingHints = isOwner
                  ? Array.isArray(done.profile_hints)
                    ? done.profile_hints
                    : Array.isArray(answer.profile_hints)
                      ? answer.profile_hints
                      : undefined
                  : undefined;
                return {
                  id: done.session_context?.assistant_message_id ?? message.id,
                  pdfSources: isOwner ? done.pdf_sources : undefined,
                  workTaskId: done.work_task?.id,
                  streaming: false,
                  calibration: answer.calibration,
                  text: typeof answer.text === "string" ? answer.text : message.text,
                  route: answer.route ?? message.route,
                  interactionMode:
                    done.interaction_mode ??
                    answer.interaction_mode ??
                    message.interactionMode ??
                    (ownerView ? interactionMode : "chat"),
                  escalatedToWork:
                    done.escalated_to_work === true ||
                    answer.escalated_to_work === true,
                  escalationReason:
                    done.escalated_to_work === true || answer.escalated_to_work === true
                      ? (done.escalation_reason ?? answer.escalation_reason ?? message.escalationReason)
                      : undefined,
                  usage: answer.usage ?? message.usage ?? null,
                  evidenceIds: Array.isArray(answer.evidence_ids)
                    ? answer.evidence_ids
                    : message.evidenceIds,
                  evidences: Array.isArray(answer.evidences) ? answer.evidences : message.evidences,
                  warnings: Array.isArray(answer.warnings) ? answer.warnings : message.warnings,
                  thinking: reasoning,
                  thinkingDurationMs: duration,
                  trace: mergeTrace(
                    message.trace,
                    Array.isArray(answer.trace) ? answer.trace : undefined,
                  ),
                  ...(incomingHints && incomingHints.length > 0
                    ? { profileHints: incomingHints }
                    : {}),
                };
              });
              const proposals = Array.isArray(done.approvals) ? done.approvals : pendingApprovals;
              if (ownerView && proposals.length) {
                const supported = proposals.filter(canReviewInWorkbench);
                if (supported.length < proposals.length) {
                  showToast(proposals.some(item => item?.tool_name === "agent.delegate")
                    ? (current.en ? "Return to the original terminal to review /delegate." : "请本人回原终端核对并审批 /delegate。")
                    : (current.en ? "This request cannot be approved here." : "此申请无法在工作台确认。"));
                }
                setApprovals(supported);
                setApprovalStatus("");
              }
              if (done.session_context) {
                setActiveSessionStats(done.session_context.stats);
                if (ownerView) rememberSessionId(done.session_context.session_id);
                if (done.session_context.compacted_checkpoint) {
                  const chk = done.session_context.compacted_checkpoint;
                  setActiveCheckpoints((prev) =>
                    prev.some((c) => c.checkpoint_id === chk.checkpoint_id) ? prev : [...prev, chk],
                  );
                }
              }
              if (isOwner) {
                void loadSessions();
                refreshSidebar(true);
              }
              // Respect changes made while this request was streaming.
              if (!pendingApprovals.length && replyCompleted(done) && (nativeAlertPreference.current ?? readUiPreferences().notify_on_complete)) {
                const { en, nativeAlerts } = currentComposer.current;
                void completionAlert(nativeAlerts, en).then(status => {
                  const message = alertFeedback(status, nativeAlerts, en);
                  if (message) showToast(message, "error");
                });
              }
            },
            onError: (reasonCode) => {
              if (terminalReceived) return;
              terminalReceived = true;
              patchMessage(assistantId, (message) => ({
                streaming: false,
                error: (current.en ? "Request failed · " : "处理失败：") + reasonCode,
                thinkingDurationMs:
                  message.thinkingDurationMs ??
                  (typeof message.thinkingStartedAt === "number"
                    ? Date.now() - message.thinkingStartedAt
                    : null),
              }));
            },
          },
          controller.signal,
          ownerView ? "owner" : "public",
        );
        if (outcome.aborted) {
          patchMessage(assistantId, (message) => ({
            streaming: false,
            text:
              message.text.length > 0
                ? `${message.text}\n\n（已停止本次生成）`
                : "（已停止本次生成）",
          }));
        } else if (outcome.interrupted) {
          patchMessage(assistantId, (message) => ({
            streaming: false,
            error: message.error || (current.en ? "Reply interrupted. The response may be incomplete." : "流式连接在回复完成前中断，以上内容可能不完整，请重试。"),
          }));
        } else {
          patchMessage(assistantId, (message) => (message.streaming ? { streaming: false } : {}));
        }
      } catch (error) {
        if (controller.signal.aborted) {
          patchMessage(assistantId, (message) => ({
            streaming: false,
            text:
              message.text.length > 0
                ? `${message.text}\n\n（已停止本次生成）`
                : "（已停止本次生成）",
          }));
        } else {
          // A rejected request did not consume its input. Never overwrite a new draft or replay a tool call.
          const latest = currentComposer.current;
          if (!started && error instanceof ApiError && error.code === "PDF_TARGET_CHANGED" && latest.ownerView) {
            void loadModelRegistry();
          }
          if (!started && task && workCheckUnavailable(error)) {
            if (latest.sessionId === sessionId && latest.ownerView) {
              setMessages(previous => previous.filter(msg => msg.id !== assistantId && msg.id !== userMessage.id));
              setWorkCheckFailure({ id: task.id, operation: "resume" });
            }
            return;
          }
          if (!started && !task && !raw && latest.sessionId === sessionId && !latest.input && !latest.attachments.length) {
            setInput(input);
            setAttachments(attachedSnapshot);
          }
          patchMessage(assistantId, {
            streaming: false,
            error: !started && sessionBusy(error) ? sessionBusyMessage("send", current.en)
              : describeError(error, current.en ? "Could not send the message." : "未能发送消息", current.en),
          });
        }
      } finally {
        if (controller.signal.aborted && ownerView && currentComposer.current.ownerView) void loadSessions();
        if (abortRef.current === controller) abortRef.current = null;
        setBusy(false);
      }
    },
    [
      activePartitionId,
      attachments,
      busy,
      input,
      interactionMode,
      isOwner,
      refreshSidebar,
      loadSessions,
      loadModelRegistry,
      modelOverride,
      ownerView,
      patchMessage,
      permissionMode,
      savingModel,
      sessionId,
      showToast,
      strictGrounding,
    ],
  );

  const stopGenerating = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const syncChatScroll = useCallback(() => {
    const element = chatScrollRef.current;
    if (!element) return;
    if (followLatestRef.current) {
      element.scrollTop = element.scrollHeight;
      lastFollowScrollTopRef.current = element.scrollTop;
    }
    setShowJumpToLatest(!isNearChatBottom(element));
  }, []);

  const handleChatScroll = useCallback(() => {
    const element = chatScrollRef.current;
    if (!element) return;
    // 内容可能在程序滚动和 scroll 事件之间增高，不能因此退出跟随。
    if (element.scrollTop === lastFollowScrollTopRef.current) return;
    lastFollowScrollTopRef.current = null;
    const atBottom = isNearChatBottom(element);
    followLatestRef.current = atBottom;
    setShowJumpToLatest(!atBottom);
  }, []);

  const handleTurnNavigation = useCallback((targetScrollTop: number) => {
    const element = chatScrollRef.current;
    if (element && !isNearChatBottom(element, targetScrollTop)) {
      followLatestRef.current = false;
    }
  }, []);

  const jumpToLatest = useCallback(() => {
    followLatestRef.current = true;
    chatScrollRef.current?.focus({ preventScroll: true });
    syncChatScroll();
  }, [syncChatScroll]);

  const hasChatMessages = messages.length > 0;
  useLayoutEffect(() => {
    const element = chatScrollRef.current;
    const thread = chatThreadRef.current;
    if (!element || !thread) return;
    followLatestRef.current = true;
    if (!hasChatMessages) {
      element.scrollTop = 0;
      setShowJumpToLatest(false);
      return;
    }
    syncChatScroll();
    const observer = new ResizeObserver(syncChatScroll);
    observer.observe(element);
    observer.observe(thread);
    return () => observer.disconnect();
  }, [centerView, hasChatMessages, syncChatScroll]);

  useLayoutEffect(() => {
    // 先沿用滚动事件记录的跟随状态，再按提交后的内容高度对齐。
    if (messages.length > 0) syncChatScroll();
  }, [messages, syncChatScroll]);

  // ---------- 登录与登出 ----------
  const handleLogin = useCallback(
    async (token: string): Promise<void> => {
      if (authMode === "legacy") {
        writeLegacyToken(token);
        try {
          await fetchWorkspaces();
          setLegacyOwner(true);
          setView("owner");
          setRightTab("knowledge");
          setLoginOpen(false);
          showToast("登录成功");
        } catch (error) {
          clearLegacyToken();
          throw new Error(describeError(error, "Token 校验失败"));
        }
        return;
      }
      try {
        const next = await loginWithToken(token);
        clearLegacyToken();
        setSession(next);
        setView("owner");
        setRightTab("knowledge");
        setLoginOpen(false);
        showToast("登录成功");
      } catch (error) {
        throw new Error(describeError(error, "主人登录失败"));
      }
    },
    [authMode, showToast],
  );

  const handleLogout = useCallback(async (): Promise<void> => {
    try {
      if (authMode !== "legacy") {
        const next = await logoutSession();
        setSession(next);
      }
    } catch (error) {
      showToast(describeError(error, "退出登录失败"), "error");
      return;
    }
    clearLegacyToken();
    setLegacyOwner(false);
    setView("guest");
    setCenterView("chat");
    setRightTab("evidence");
    setActivePartitionId("");
    setProfileEntries([]);
    setProfilePromptBudget(null);
    setSettingsOpen(false);
    guideSourceRef.current = null;
    setGuideSource(null);
    resetConversation({ logout: true });
    showToast(language === "en" ? "Signed out." : "已退出主人会话。");
  }, [authMode, language, resetConversation, showToast]);

  // ---------- 知识库分区、分组与扫描 ----------
  const changeFolderActivity = useCallback<ChangeFolderActivity>(async (root, field, value) => {
    const { ownerView, knowledgePartitions } = currentComposer.current;
    if (!ownerView || !canManageLocal || folderSaving.current) return;
    const current = knowledgePartitions.flatMap(p => p.roots).find(r => r.workspace_id === root.workspace_id);
    if (!current || current.path !== root.path || current.added_at !== root.added_at ||
        current.frozen !== root.frozen || current.auto_update !== root.auto_update || current.activity_error) {
      showToast(currentComposer.current.en ? "Folder changed. Refresh and try again." : "目录状态已变化，请刷新后重试。");
      return;
    }
    const operation = { root, field, value };
    folderSaving.current = operation;
    setFolderOperation(operation);
    const valid = () => folderSaving.current === operation && currentComposer.current.ownerView;
    try {
      const lastSaved = await setFolderActivity(root.workspace_id, field, value);
      if (!valid()) return;
      // Invalidate older GETs immediately. Reloading the catalog may fail
      // after the daemon has already persisted this change.
      ++knowledgeFetchSeq.current;
      setKnowledgePartitions(rows => rows.map(p => ({ ...p, roots: p.roots.map(r =>
        r.workspace_id === root.workspace_id && r.path === root.path && r.added_at === root.added_at
          ? { ...r, ...lastSaved, activity_error: undefined } : r) })));
      setWorkspaces(rows => rows.map(r => r.id === root.workspace_id ? { ...r, ...lastSaved, activity_error: undefined } : r));
      setCatalogRefreshToken(token => token + 1);
      setFolderOperation(undefined);
      const en = currentComposer.current.en;
      showToast(root.name + " · " + (lastSaved.frozen ? (en ? "Frozen" : "已冻结")
        : lastSaved.auto_update ? (en ? "Auto-update on" : "已开启自动更新") : (en ? "Manual updates" : "已切换为手动更新")));
      void loadKnowledgeOrg();
    } catch (err) {
      if (!valid()) return;
      const en = currentComposer.current.en;
      const error = err instanceof ApiError && err.code.startsWith("WORKSPACE_")
        ? describeError(err, en ? "Could not save" : "保存失败", en)
        : en ? "Save not confirmed. Check the folder and retry." : "未确认保存，请核对目录后重试。";
      setFolderOperation({ ...operation, error });
      // The response could have been lost after a successful write.
      void loadKnowledgeOrg();
    } finally {
      if (folderSaving.current === operation) folderSaving.current = null;
    }
  }, [canManageLocal, loadKnowledgeOrg, showToast]);
  const folderControls = useMemo(() => ({ operation: folderOperation, change: changeFolderActivity, reload: loadKnowledgeOrg }),
    [folderOperation, changeFolderActivity, loadKnowledgeOrg]);

  const handleScanWorkspace = useCallback(
    async (workspaceIdToScan: string): Promise<void> => {
      try {
        const result = await scanWorkspace(workspaceIdToScan);
        const files = result.results.reduce((sum, item) => sum + Number(item.scanned_files ?? 0), 0);
        const changes = result.results.reduce((sum, item) => sum + Number(item.changes_count ?? 0), 0);
        await loadKnowledgeOrg();
        setCatalogRefreshToken((token) => token + 1);
        showToast(currentComposer.current.en ? `Scan complete · ${files} files · ${changes} changes` : `目录增量扫描完成：${files} 个文件，${changes} 条变更。`);
      } catch (error) {
        const en = currentComposer.current.en;
        throw new Error(describeError(error, en ? "Scan failed" : "扫描失败", en));
      }
    },
    [loadKnowledgeOrg, showToast],
  );

  const handleScanPartition = useCallback(
    async (
      partitionIdToScan: string,
      mode: "incremental" | "full" = "incremental",
    ): Promise<void> => {
      try {
        const result = await scanPartition(partitionIdToScan, mode);
        const files = result.results.reduce((sum, item) => sum + Number(item.scanned_files ?? 0), 0);
        const changes = result.results.reduce((sum, item) => sum + Number(item.changes_count ?? 0), 0);
        await loadKnowledgeOrg();
        setCatalogRefreshToken((token) => token + 1);
        const en = currentComposer.current.en;
        const count = result.skipped_frozen?.length;
        const skipped = count ? (en ? ` · Skipped ${count} frozen` : ` · 已跳过 ${count} 个冻结目录`) : "";
        showToast((mode === "full"
          ? en ? `Rebuild queued · ${files} files` : `已提交重建任务 · ${files} 个文件`
          : en ? `Scan complete · ${files} files · ${changes} changes` : `增量扫描完成 · ${files} 个文件 · ${changes} 条变更`) + skipped);
      } catch (error) {
        const en = currentComposer.current.en;
        throw new Error(describeError(error, en ? "Scan failed" : mode === "full" ? "分区全量重建失败" : "分区扫描失败", en));
      }
    },
    [loadKnowledgeOrg, showToast],
  );

  const handleToggleWorkspaceWritePolicy = useCallback(
    async (workspaceId: string, allowOwnerWrite: boolean): Promise<void> => {
      try {
        const res = await updateWorkspaceWritePolicy(workspaceId, allowOwnerWrite);
        await loadKnowledgeOrg();
        if (!res.persisted) {
          showToast("写入权限已即时生效，但未能写入本地配置文件（重启后可能还原）。");
        }
      } catch (error) {
        throw new Error(describeError(error, "更新目录写入权限失败"));
      }
    },
    [loadKnowledgeOrg, showToast],
  );

  const handleOpenDefaultNotesSettings = useCallback(() => {
    setSettingsTab("storage");
    setSettingsOpen(true);
  }, []);

  const handlePickFolder = useCallback(async () => {
    try {
      return await pickWorkspaceFolder();
    } catch (error) {
      throw new Error(describeError(error, "无法打开本机文件夹选择器，可直接粘贴路径"));
    }
  }, []);

  const handleRequestImportDirectory = useCallback(
    async (req: {
      root_path: string;
      name?: string;
      defaultMode: DirectoryImportMode;
      defaultPartitionId?: string | null;
      defaultGroupId?: string | null;
    }): Promise<void> => {
      try {
        const epoch = ownerLoadEpochRef.current;
        const inspection = await inspectWorkspace(req.root_path);
        if (epoch !== ownerLoadEpochRef.current || !currentComposer.current.ownerView) return;
        setPartitionDetail(req.defaultPartitionId ?? null);
        setWorkspaceConfirmError("");
        setPendingImport({
          inspection,
          initialName: req.name?.trim() || inspection.suggested_name,
          initialAllowWrite: false,
          defaultMode: req.defaultMode,
          defaultPartitionId: req.defaultPartitionId ?? null,
          defaultGroupId: req.defaultGroupId ?? null,
        });
        setRightTab("knowledge");
        setRightOpen(true);
      } catch (error) {
        const msg = describeError(
          error,
          "无法读取该本机目录（请确认目录存在且不是磁盘根或家目录）",
        );
        void reportClientLog({ level: "error", event: "inspect_failed", message: msg });
        throw new Error(msg);
      }
    },
    [],
  );

  const startFolderImport = async () => {
    if (!canManageLocal || !ownerView || openingFolder) return;
    setPartitionDetail(null);
    setRightTab("knowledge");
    setRightOpen(true);
    if (pendingImport) return;
    setOpeningFolder(true);
    try {
      const picked = await handlePickFolder();
      if (!currentComposer.current.ownerView || picked.cancelled) return;
      if (picked.path) {
        await handleRequestImportDirectory({ root_path: picked.path, name: picked.name, defaultMode: "new_partition" });
      } else {
        showToast(picked.message || (language === "en" ? "Use Paste path in the library." : "请在知识库中粘贴目录路径。"));
      }
    } catch (error) {
      showToast(describeError(error, "请选择可读取的资料目录"), "error");
    } finally {
      setOpeningFolder(false);
    }
  };

  const handleConfirmImportDirectory = useCallback(
    async (confirmInput: DirectoryImportConfirmInput): Promise<void> => {
      if (!ownerView || workspaceConfirmBusy) return;
      const origin = currentComposer.current;
      const epoch = ownerLoadEpochRef.current;
      const bindImported = (partition: string) => {
        const latest = currentComposer.current;
        if (latest.ownerView && origin.sessionId === latest.sessionId && origin.activePartitionId === latest.activePartitionId &&
            !latest.blocked && !latest.input.trim() && !latest.attachments.length) setActivePartitionId(partition);
      };
      setWorkspaceConfirmBusy(true);
      setWorkspaceConfirmError("");
      const imported = (name: string, count: number, persisted?: boolean) => {
        const en = language === "en";
        const success = confirmInput.embedding_policy === "on_demand"
          ? (en ? `“${name}” · Folder registered for reading on demand.` : `「${name}」已登记目录，可按需读取原件。`)
          : (en ? `“${name}” · Scanned ${count} files.` : `「${name}」已扫描 ${count} 个文件。`);
        if (persisted === false) {
          showToast(success + (en ? " Could not save the configuration. Check local file permissions before restarting."
            : " 配置保存失败，重启前请检查本机配置文件的写入权限。"), "error");
        } else showToast(success);
      };
      try {
        if (confirmInput.mode === "append_root" && confirmInput.target_partition_id) {
          const result = await addPartitionRoot(confirmInput.target_partition_id, {
            path: confirmInput.root_path,
            name: confirmInput.name,
            allow_owner_write: confirmInput.allow_owner_write,
            embedding_policy: confirmInput.embedding_policy,
            confirm_large_file_embedding: confirmInput.confirm_large_file_embedding,
          });
          await loadKnowledgeOrg();
          void fetchHealth().then(setHealth).catch(() => undefined);
          if (epoch !== ownerLoadEpochRef.current) return;
          bindImported(result.partition.id);
          setCatalogRefreshToken((token) => token + 1);
          setPendingImport(null);
          imported(result.partition.name, result.scanned_files, result.persisted);
        } else {
          const result = await createKnowledgePartition({
            path: confirmInput.root_path,
            name: confirmInput.name,
            group_id: confirmInput.group_id,
            allow_owner_write: confirmInput.allow_owner_write,
            embedding_policy: confirmInput.embedding_policy,
            confirm_large_file_embedding: confirmInput.confirm_large_file_embedding,
          });
          await loadKnowledgeOrg();
          void fetchHealth().then(setHealth).catch(() => undefined);
          if (epoch !== ownerLoadEpochRef.current) return;
          bindImported(result.partition.id);
          setCatalogRefreshToken((token) => token + 1);
          setPendingImport(null);
          imported(result.partition.name, result.scanned_files, result.persisted);
        }
      } catch (error) {
        const msg = describeError(error, "挂载本机目录失败");
        setWorkspaceConfirmError(msg);
        void reportClientLog({ level: "error", event: "directory_import_failed", message: msg });
      } finally {
        setWorkspaceConfirmBusy(false);
      }
    },
    [loadKnowledgeOrg, showToast, ownerView, workspaceConfirmBusy, language],
  );

  const handleCreateGroup = useCallback(
    async (name: string): Promise<void> => {
      await createKnowledgeGroup({ name });
      await loadKnowledgeOrg();
    },
    [loadKnowledgeOrg],
  );

  const handleRenameGroup = useCallback(
    async (groupId: string, name: string): Promise<void> => {
      await updateKnowledgeGroup(groupId, { name });
      await loadKnowledgeOrg();
    },
    [loadKnowledgeOrg],
  );

  const handleDeleteGroup = useCallback(
    async (groupId: string): Promise<void> => {
      await deleteKnowledgeGroup(groupId);
      await loadKnowledgeOrg();
    },
    [loadKnowledgeOrg],
  );

  const handleUpdatePartition = useCallback(
    async (
      partitionId: string,
      patch: { name?: string; group_id?: string | null; rag_overrides?: PartitionRagOverrides | null },
    ): Promise<void> => {
      await updateKnowledgePartition(partitionId, patch);
      await loadKnowledgeOrg();
    },
    [loadKnowledgeOrg],
  );

  const handleDeletePartition = useCallback(
    async (partitionId: string): Promise<void> => {
      await deleteKnowledgePartition(partitionId);
      setDefaultPartitionId((cur) => (cur === partitionId ? null : cur));
      await loadKnowledgeOrg();
      setCatalogRefreshToken((token) => token + 1);
      showToast("分区已解绑，本机磁盘文件未被删除。");
    },
    [loadKnowledgeOrg, showToast],
  );

  const handleRemovePartitionRoot = useCallback(
    async (partitionId: string, workspaceIdToRemove: string): Promise<void> => {
      await removePartitionRoot(partitionId, workspaceIdToRemove);
      await loadKnowledgeOrg();
      setCatalogRefreshToken((token) => token + 1);
    },
    [loadKnowledgeOrg],
  );

  // ---------- 用户画像与受控写入 ----------
  const handleAddProfile = useCallback(
    async (manual: ManualProfileInput): Promise<void> => {
      await addProfileEntry(manual);
      await loadProfile();
      showToast(language === "en" ? "Preference saved." : "偏好已保存并生效。");
    },
    [language, loadProfile, showToast],
  );

  const handleReview = useCallback(
    async (entryId: string, action: "confirm" | "reject"): Promise<void> => {
      setReviewingId(entryId);
      try {
        await reviewProfile(entryId, action);
        await loadProfile();
        showToast(language === "en"
          ? (action === "confirm" ? "Preference accepted." : "Suggestion ignored.")
          : (action === "confirm" ? "偏好建议已采纳并生效。" : "已永久忽略，后续不再提示。"));
      } catch (error) {
        showToast(describeError(error, language === "en" ? "Could not review this suggestion." : "画像审阅失败"), "error");
      } finally {
        setReviewingId(null);
      }
    },
    [language, loadProfile, showToast],
  );

  const handleUpdateProfileEntry = useCallback(
    async (entryId: string, patch: ProfileEntryPatch): Promise<void> => {
      setReviewingId(entryId);
      try {
        await updateProfileEntry(entryId, patch);
        await loadProfile();
        const en = language === "en";
        if (patch.promote_to_explicit) {
          showToast(en ? "Saved as a manual preference." : "已转为手动偏好，自动归纳时保留原文。");
        } else if (typeof patch.pinned === "boolean" && Object.keys(patch).length === 1) {
          showToast(patch.pinned ? (en ? "Preference pinned." : "已置顶，优先使用。") : (en ? "Preference unpinned." : "已取消置顶。"));
        } else {
          showToast(en ? "Preference updated." : "偏好已更新。");
        }
      } catch (error) {
        showToast(describeError(error, language === "en" ? "Could not update this preference." : "更新偏好失败"), "error");
        throw error;
      } finally {
        setReviewingId(null);
      }
    },
    [language, loadProfile, showToast],
  );

  const handleRestoreProfileEntry = useCallback(
    async (entryId: string, targetStatus: "active" | "draft" = "draft"): Promise<void> => {
      setReviewingId(entryId);
      try {
        await restoreProfileEntry(entryId, targetStatus);
        await loadProfile();
        showToast(language === "en"
          ? (targetStatus === "active" ? "Preference restored." : "Restored for review.")
          : (targetStatus === "active" ? "已恢复为生效偏好。" : "已恢复至待审建议。"));
      } catch (error) {
        showToast(describeError(error, language === "en" ? "Could not restore this entry." : "恢复画像条目失败"), "error");
      } finally {
        setReviewingId(null);
      }
    },
    [language, loadProfile, showToast],
  );

  const handleProfileHintAction = useCallback(
    async (
      messageId: string,
      hint: ProfileHint,
      action: "confirm" | "reject" | "dismiss",
    ): Promise<void> => {
      const clearHint = () => {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  profileHints: (m.profileHints ?? []).filter(
                    (item) => item.entry_id !== hint.entry_id,
                  ),
                }
              : m,
          ),
        );
      };
      if (action === "dismiss") {
        clearHint();
        return;
      }
      try {
        await reviewProfile(hint.entry_id, action);
        clearHint();
        await loadProfile();
        showToast(language === "en"
          ? (action === "confirm" ? "Preference accepted." : "Suggestion ignored.")
          : (action === "confirm" ? "已采纳该偏好并立即生效。" : "已永久忽略该建议，不再重复提示。"));
      } catch (error) {
        showToast(describeError(error, language === "en" ? "Could not review this suggestion." : "处理偏好建议失败"), "error");
      }
    },
    [language, loadProfile, showToast],
  );

  const handleBatchReview = useCallback(
    async (entryIds: string[], action: "confirm" | "reject"): Promise<void> => {
      if (entryIds.length === 0) return;
      setReviewingId("__batch__");
      try {
        const epoch = ownerLoadEpochRef.current;
        const res = await reviewProfileBatch(entryIds, action);
        if (epoch !== ownerLoadEpochRef.current) return;
        setProfileEntries(res.entries);
        await loadProfile();
        const n = res.updated.length;
        showToast(language === "en"
          ? (action === "confirm" ? "Accepted suggestions · " + n : "Ignored suggestions · " + n)
          : (action === "confirm" ? "已采纳 " + n + " 条建议。" : "已忽略 " + n + " 条建议，后续不再提示。"));
      } catch (error) {
        showToast(describeError(error, language === "en" ? "Could not review the selected suggestions." : "批量审阅失败"), "error");
      } finally {
        setReviewingId(null);
      }
    },
    [language, loadProfile, showToast],
  );

  const handleSynthesizeProfile = useCallback(
    async (mode: "programmatic" | "hybrid" = "programmatic"): Promise<void> => {
      setProfileSynthesizing(true);
      try {
        const epoch = ownerLoadEpochRef.current;
        const res = await synthesizeProfileFromKnowledge(mode);
        if (epoch !== ownerLoadEpochRef.current) return;
        setProfileEntries(res.entries);
        await loadProfile();
        const wsCount = res.scanned_workspaces ?? 0;
        const fileCount = res.scanned_files ?? 0;
        const sesCount = res.scanned_sessions ?? 0;
        const en = language === "en";
        const count = res.created.length;
        const scanned = en
          ? `Scanned ${wsCount} workspaces, ${fileCount} documents and ${sesCount} conversations. `
          : `已查看 ${wsCount} 个工作区的 ${fileCount} 份文档和 ${sesCount} 段对话。`;
        showToast(scanned + (en
          ? (count ? "New suggestions · " + count : "No new suggestions.")
          : (count ? "有 " + count + " 条新建议待审阅。" : "没有新的偏好建议。")));
      } catch (error) {
        showToast(describeError(error, language === "en" ? "Could not update your profile." : "从知识库归纳画像失败"), "error");
      } finally {
        setProfileSynthesizing(false);
      }
    },
    [language, loadProfile, showToast],
  );

  const handleCopyAgentBrief = useCallback(
    async (overrideScope?: string): Promise<boolean> => {
      const request = ++exportRequest.current;
      const current = () => request === exportRequest.current && currentComposer.current.ownerView;
      setExporting(true);
      setExportPreview(null);
      const effectiveScope = overrideScope !== undefined ? overrideScope : exportScope;
      try {
        const payload = await exportProfile(effectiveScope, false);
        if (!current()) return false;
        const text = String(payload.markdown_snippet ?? "").trim();
        if (!text) {
          showToast(language === "en" ? "No preferences to share for this scope."
            : "这个场景还没有可分享的偏好。可以添加一条，或从线索中选定想沿用的做法。", "error");
          return false;
        }
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          if (current()) setExportPreview({ format: "markdown", text, copyFailed: true });
          return false;
        }
        if (!current()) return false;
        setExportPreview({ format: "markdown", text });
        showToast(language === "en" ? "Profile brief copied." : "已复制协作偏好");
        return true;
      } catch (error) {
        if (current()) showToast(describeError(error, language === "en" ? "Could not load the brief." : "读取 Agent 画像失败"), "error");
        return false;
      } finally {
        if (request === exportRequest.current) setExporting(false);
      }
    },
    [language, exportScope, showToast],
  );

  const handleCleanupLegacyProfileEntries = useCallback(
    async (entryIds: string[]): Promise<void> => {
      if (entryIds.length === 0) return;
      setReviewingId("__batch__");
      try {
        for (const id of entryIds) {
          await deleteProfileEntry(id);
        }
        await loadProfile();
        showToast(language === "en" ? "Removed old entries · " + entryIds.length : `已清理 ${entryIds.length} 条早期误存记录。`);
      } catch (error) {
        showToast(describeError(error, language === "en" ? "Could not remove old entries." : "清理旧记录失败"), "error");
      } finally {
        setReviewingId(null);
      }
    },
    [language, loadProfile, showToast],
  );

  const handleDeleteProfileEntry = useCallback(
    async (entryId: string, options?: { purgeTombstone?: boolean }): Promise<void> => {
      setReviewingId(entryId);
      try {
        await deleteProfileEntry(entryId, options);
        await loadProfile();
        showToast(language === "en"
          ? (options?.purgeTombstone ? "Ignored entry removed." : "Entry deleted.")
          : (options?.purgeTombstone ? "已彻底清除忽略记录。" : "已删除该画像条目。"));
      } catch (error) {
        showToast(describeError(error, language === "en" ? "Could not delete this entry." : "删除画像条目失败"), "error");
      } finally {
        setReviewingId(null);
      }
    },
    [language, loadProfile, showToast],
  );

  const handleExport = useCallback(
    async (format: "json" | "markdown", mode: "preview" | "download" = "preview"): Promise<void> => {
      const request = ++exportRequest.current;
      setExporting(true);
      try {
        const payload = await exportProfile(exportScope, format === "json" && includeDrafts);
        if (request !== exportRequest.current || !currentComposer.current.ownerView) return;
        const text =
          format === "markdown"
            ? String(payload.markdown_snippet ?? "")
            : JSON.stringify(payload, null, 2);
        if (!text.trim()) {
          showToast(language === "en" ? "No preferences to share for this scope."
            : "这个场景还没有可分享的偏好。可以添加一条，或从线索中选定想沿用的做法。", "error");
          return;
        }
        if (mode === "download") {
          const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
          const ext = format === "markdown" ? "md" : "json";
          const mime =
            format === "markdown"
              ? "text/markdown;charset=utf-8"
              : "application/json;charset=utf-8";
          const blob = new Blob([text], { type: mime });
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = `savalet-user-profile-${stamp}.${ext}`;
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
          URL.revokeObjectURL(url);
          showToast(language === "en" ? "Exported " + anchor.download : "已导出画像文件（" + anchor.download + "）。");
        } else {
          setExportPreview({ format, text });
        }
      } catch (error) {
        if (request === exportRequest.current) showToast(describeError(error, language === "en" ? "Could not export your profile." : "导出画像失败"), "error");
      } finally {
        if (request === exportRequest.current) setExporting(false);
      }
    },
    [language, exportScope, includeDrafts, showToast],
  );

  const settleApproval = useCallback((receipt?: ApprovalReceipt, details?: string) => {
    if (!approval || !receipt || receipt.tool_name !== approval.tool_name || receipt.call_id !== approval.call_id ||
        !["success", "failed", "cancelled"].includes(receipt.status) || !receipt.text) {
      setApprovalStatus(language === "en" ? "No matching receipt. Check the result before retrying." : "未收到匹配的回执，请核对执行结果后再重试。");
      return;
    }
    const text = details ? receipt.text + "\n\n" + details : receipt.text;
    if (receipt.message_id) {
      patchMessage(receipt.message_id, message => {
        const trace = message.trace?.map(step =>
          step.tool_name === receipt.tool_name && step.call_id === receipt.call_id && step.status === "pending_approval"
            ? { ...step, status: receipt.status, result_summary: receipt.summary, preview: undefined }
            : step,
        );
        return {
          text,
          nextFile: receipt.status === "success" ? receipt.next_file : undefined,
          trace,
          warnings: trace?.some(step => step.status === "pending_approval")
            ? message.warnings : message.warnings.filter(code => code !== "APPROVAL_REQUIRED"),
        };
      });
    } else {
      setMessages(previous => [...previous, {
        id: newMessageId("a"), role: "assistant", createdAt: new Date().toISOString(),
        text, evidenceIds: [], evidences: [], warnings: [],
      }]);
    }
    setApprovals(queue => queue.slice(1));
    setApprovalStatus("");
    window.requestAnimationFrame(() => composerInputRef.current?.focus({ preventScroll: true }));
  }, [approval, language, patchMessage]);

  const handleConfirmNote = useCallback(async (): Promise<void> => {
    if (!approval || approvalBusy || !canReviewInWorkbench(approval)) return;
    if (!isOwner) {
      setApprovalStatus("需要主人身份才能确认此操作；请先完成登录。");
      return;
    }
    setApprovalBusy(true);
    const ownerEpoch = ownerLoadEpochRef.current;
    const currentApproval = () => ownerEpoch === ownerLoadEpochRef.current &&
      currentComposer.current.ownerView && currentComposer.current.sessionId === sessionId;
    const isVerifier = approval.tool_name === "verifier.run_script";
    setApprovalStatus(language === "en" ? "Processing…" : isVerifier ? "正在运行验证…" : "正在写入…");
    try {
      const args = approval.arguments ?? {};
      const boundApprovalId = { approval_id: approval.approval_id };
      if (isVerifier) {
        const verifierPayload: Record<string, unknown> = {
          ...boundApprovalId,
          workspace_id: args.workspace_id,
          scope: args.scope,
          runner: args.runner,
          ...(typeof args.rel_path === "string" && args.rel_path.length > 0
            ? { rel_path: args.rel_path }
            : {}),
          ...(typeof args.test_filter === "string" && args.test_filter.length > 0
            ? { test_filter: args.test_filter }
            : {}),
          ...(typeof args.timeout_sec === "number" ? { timeout_sec: args.timeout_sec } : {}),
          ...(typeof args.reason === "string" && args.reason.length > 0
            ? { reason: args.reason }
            : {}),
        };
        const res = await confirmDesktopVerification(verifierPayload);
        if (!currentApproval()) return;
        const cmdLabel =
          res.command_preview ||
          String(approval.command_preview ?? args.command_preview ?? args.runner ?? "verifier");
        const statusLabel = res.timed_out
          ? (language === "en" ? "Timed out" : "超时中止")
          : res.status === "success" && res.approval_receipt?.status === "success" && res.exit_code === 0
            ? (language === "en" ? "Passed (exit 0)" : "通过（exit 0）")
            : `${language === "en" ? "Exit code" : "退出码"} ${res.exit_code ?? "-"}`;
        const blocks = [
          `**${language === "en" ? "Verification" : "受控验证结果"}** · \`${cmdLabel}\` · ${statusLabel} · ${res.duration_ms}ms`,
        ];
        if (res.stdout.trim()) {
          blocks.push(`\`\`\`text\n${res.stdout.trimEnd()}\n\`\`\``);
        }
        if (res.stderr.trim()) {
          blocks.push(`**stderr**\n\`\`\`text\n${res.stderr.trimEnd()}\n\`\`\``);
        }
        if (!res.stdout.trim() && !res.stderr.trim()) {
          blocks.push(language === "en" ? "(No output)" : "（无标准输出）");
        }
        settleApproval(res.approval_receipt, blocks.join("\n\n"));
      } else {
        const result = await confirmNote(
          approval.tool_name === "research.patch_note" || approval.tool_name === "local_notes.patch"
            ? { ...args, ...boundApprovalId, mode: "patch" }
            : { ...args, ...boundApprovalId },
        );
        if (!currentApproval()) return;
        const receipt = result.approval_receipt;
        const backup = receipt?.status === "success" && result.backup_path && !receipt.text?.includes(result.backup_path)
          ? (language === "en" ? `Original backup · ${result.backup_path}` : `原文件备份：${result.backup_path}`) : undefined;
        settleApproval(receipt, backup);
      }
    } catch (error) {
      if (!currentApproval()) return;
      if (error instanceof ApiError && error.receipt) {
        if (workCheckUnavailable(error) && error.receipt.status === "failed" && error.receipt.text &&
            error.receipt.call_id === approval.call_id && error.receipt.tool_name === approval.tool_name) {
          const id = messages.at(-1)?.workTaskId;
          if (id) setWorkCheckFailure({ id, operation: "approval" });
        }
        settleApproval(error.receipt);
        return;
      }
      setApprovalStatus(describeError(error, language === "en" ? "Could not confirm this operation" : isVerifier ? "验证被拒绝或失败" : "写入被拒绝或失败", language === "en"));
    } finally {
      setApprovalBusy(false);
    }
  }, [approval, approvalBusy, isOwner, language, messages, sessionId, settleApproval]);

  const handleCancelApproval = useCallback(async () => {
    if (!approval || approvalBusy) return;
    if (!approval.approval_id) {
      setApprovals(queue => queue.slice(1));
      setApprovalStatus("");
      return;
    }
    setApprovalBusy(true);
    try {
      settleApproval(await cancelApproval(approval.approval_id));
    } catch (error) {
      setApprovals(queue => queue.slice(1));
      setApprovalStatus("");
      const expired = error instanceof ApiError && error.code === "APPROVAL_EXPIRED";
      showToast(expired
        ? (language === "en" ? "Request expired. Check the target before trying again." : "提案已过期，请核对目标后再试。")
        : (language === "en" ? "No cancellation receipt. Check the result." : "未收到取消回执，请核对执行结果。"), "error");
    } finally {
      setApprovalBusy(false);
    }
  }, [approval, approvalBusy, language, settleApproval, showToast]);

  // ---------- 派生数据 ----------
  const activeEvidences = useMemo(() => chatEvidence(messages, selectedEvidenceId), [messages, selectedEvidenceId]);

  /** 仅点击 `[ev_xxx]` 才打开右侧证据栏并定位；重复点击当前已选中证据则取消选中。 */
  const handleCitationClick = useCallback(
    (evidenceId: string) => {
      if (selectedEvidenceId === evidenceId) {
        setSelectedEvidenceId(null);
        return;
      }
      setRightTab("evidence");
      setRightOpen(true);
      setSelectedEvidenceId(evidenceId);
    },
    [selectedEvidenceId, setRightOpen],
  );

  /** 右侧证据卡选中/取消选中切换。 */
  const handleEvidenceCardSelect = useCallback((evidenceId: string) => {
    setSelectedEvidenceId((prev) => (prev === evidenceId ? null : evidenceId));
  }, []);

  const activePartition = useMemo(
    () => knowledgePartitions.find((p) => p.id === activePartitionId) ?? null,
    [knowledgePartitions, activePartitionId],
  );

  const activeSessionSummary = useMemo(
    () => savedSessions.find((s) => s.session_id === sessionId) ?? null,
    [savedSessions, sessionId],
  );

  const checkpointByIndex = useMemo(() => {
    const map = new Map<number, CompactionCheckpoint>();
    for (const chk of activeCheckpoints) {
      map.set(chk.covered_until_index, chk);
    }
    return map;
  }, [activeCheckpoints]);

  const needsModel = health?.llm?.configured === false && !modelRegistry?.llm_models.some(model => model.verified);
  const systemFaultText = useMemo(() => {
    if (!ownerView || !healthChecked) return "";
    const en = language === "en";
    if (!health) return en ? "Service disconnected" : "服务连接中断";
    if (health.ipc?.ok === false) return en ? "Library offline" : "知识库连接中断";
    return "";
  }, [ownerView, language, health, healthChecked]);

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      const direction = event.key === "ArrowUp" ? "prev" : "next";
      const el = event.currentTarget;
      const selStart = el.selectionStart ?? 0;
      const selEnd = el.selectionEnd ?? 0;
      if (canStepPromptHistory(direction, el.value, selStart, selEnd, promptHistoryIdxRef.current)) {
        const history = buildPromptHistory(messages, sentPromptHistoryRef.current);
        const stepped = stepPromptHistory(
          {
            history,
            index: promptHistoryIdxRef.current,
            draft: promptHistoryDraftRef.current,
            value: el.value,
          },
          direction,
        );
        if (stepped.changed) {
          event.preventDefault();
          promptHistoryIdxRef.current = stepped.index;
          promptHistoryDraftRef.current = stepped.draft;
          setInput(stepped.value);
          const nextPos = stepped.value.length;
          window.requestAnimationFrame(() => {
            composerInputRef.current?.setSelectionRange(nextPos, nextPos);
          });
        }
      }
      return;
    }
    if (!isSendKey(event.nativeEvent, uiPrefs.send_key)) return;
    event.preventDefault();
    void sendMessage();
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void sendMessage();
  };

  const updates = useDesktopUpdates(health?.desktop_host === true && authReady && isOwner);
  const openSettingsAt = useCallback((tab: SettingsTab, focus: "closeMode" | "archive" | null = null) => {
    setSettingsFocus(focus);
    setSettingsModelSubTab("llm");
    setRecallPartitionId(null);
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const showSessionArchive = useCallback(() => openSettingsAt("storage", "archive"), [openSettingsAt]);

  const shell = useDesktopShell(
    inDesktopWindow() && health?.desktop_host === true && authReady && isOwner,
    language === "en", resolvedTheme === "dark", (target, id) => {
      if (target === "main" || !ownerView) return;
      const en = language === "en";
      const settings = settingsNavigation.current;
      // Native desktop commands arrive even when a modal has made the page inert.
      // Never replace a pending confirmation or navigate behind another dialog.
      if (guideOpen || loginOpen || approval || document.querySelector("dialog[open]") || (settingsOpen && !settings)) {
        showToast(en ? "Finish the open dialog, then try again." : "请先处理当前弹窗，再重试。");
        return;
      }
      if (target === "models" || target === "settings" || target === "plugins") {
        if (settings) settings.open(target === "settings" ? "general" : target);
        else if (target === "settings") openSettingsAt("general", "closeMode");
        else openSettingsAt(target);
        return;
      }
      if (target === "discovery" && !canManageLocal) {
        showToast(en ? "Discover is only available to the local owner." : "发现仅对本机主人开放。");
        return;
      }
      if (target !== "search" && target !== "new_chat" && target !== "session" && target !== "discovery") return;
      if (target === "session" && (typeof id !== "string" || !id.trim())) {
        showToast(en ? "Could not find this chat. Try the sidebar." : "未找到这段对话，请从侧栏重试。", "error");
        return;
      }
      if ((target === "new_chat" || target === "session") && !canLeaveChat()) return;
      if ((target === "new_chat" || target === "session") && (attachments.length || input.trim())) {
        showToast(en ? "Finish your current message first. Saved chats are in the sidebar."
          : "当前对话还有内容待处理，已保留现场。已保存的对话可在侧栏查看。", "info");
        return;
      }
      const proceed = () => {
        if (!currentComposer.current.ownerView) return;
        if (target === "discovery") {
          sessionRequest.current++;
          setDrawer(null);
          setCenterView("discovery");
        } else if (target === "search") {
          setLeftOpen(true);
          requestFocus({ field: "search" });
        } else {
          setDrawer(null);
          if (target === "new_chat") resetConversation();
          if (target === "session" && id) {
            void loadSessions();
            void openSavedSession(id);
          }
          requestFocus({ field: "composer" });
        }
      };
      if (settings) settings.leave(proceed);
      else proceed();
    },
  );

  // Installed builds pick a new loopback port on launch, so the desktop
  // preference takes precedence over this origin's browser storage.
  nativeAlertPreference.current = shell.active ? shell.state?.notify_on_complete : undefined;
  const effectiveFontScale = shell.active ? shell.state?.font_scale ?? fontScale : fontScale;
  useEffect(() => {
    applyFontScale(effectiveFontScale, false);
  }, [effectiveFontScale]);

  useEffect(() => {
    if (!shell.active || !shell.state?.companion_enabled || typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel("savalet:companion");
    channel.onmessage = ({ data }) => {
      if (data === "sessions") void loadSessions();
      if (data === "knowledge") void loadKnowledgeOrg();
    };
    return () => channel.close();
  }, [shell.active, shell.state?.companion_enabled, loadSessions, loadKnowledgeOrg]);

  const openRecallTest = useCallback((partitionId: string | null) => {
    setRecallPartitionId(partitionId);
    setSettingsModelSubTab("recall");
    setSettingsTab("models");
    setSettingsOpen(true);
  }, []);

  const settingsOwnerEpoch = ownerLoadEpochRef.current;
  const handleHarnessSettingsUpdated = useCallback((next: HarnessSettingsSnapshot) => {
    if (!currentComposer.current.ownerView || settingsOwnerEpoch !== ownerLoadEpochRef.current) return;
    harnessMutationSeqRef.current += 1;
    // Different panels can finish out of order after a confirmed departure.
    // For equal or older timestamps re-read the server rather than guessing
    // which full snapshot won (including two writes in the same millisecond).
    const updated = Date.parse(next.updated_at);
    if (!(updated > harnessSnapshotTime.current)) {
      void loadHarnessSettings(true);
      return;
    }
    harnessSnapshotTime.current = updated;
    if (next.onboarding?.getting_started_seen === true) {
      guideSeenPersistedRef.current = true;
    }
    setHarnessSettings((prev) =>
      mergeFetchedHarnessSettings(prev, next, guideSeenPersistedRef.current),
    );
  }, [settingsOwnerEpoch, loadHarnessSettings]);

  const persistGettingStartedSeen = useCallback(() => {
    if (
      !shouldPersistGettingStartedSeen({
        ownerView,
        harnessSettings,
        persistedLocally: guideSeenPersistedRef.current,
      })
    ) {
      return;
    }
    if (guidePersistInFlightRef.current) return;
    const epoch = ownerLoadEpochRef.current;
    harnessMutationSeqRef.current += 1;
    const task = saveHarnessSettings({ onboarding: { getting_started_seen: true } })
      .then((res) => {
        if (epoch !== ownerLoadEpochRef.current) return;
        guideSeenPersistedRef.current = true;
        setHarnessSettings((prev) => mergeOnboardingSnapshot(prev, res.settings));
      })
      .catch(() => {
        if (epoch !== ownerLoadEpochRef.current) return;
        showToast(gettingStartedSaveFailedMessage(language), "info");
      })
      .finally(() => {
        if (guidePersistInFlightRef.current === task) {
          guidePersistInFlightRef.current = null;
        }
      });
    guidePersistInFlightRef.current = task;
  }, [harnessSettings, language, ownerView, showToast]);

  const handleReplayGuide = useCallback(() => {
    guideAutoDecidedRef.current = true;
    setDrawer(null);
    setSettingsOpen(false);
    guideSourceRef.current = "replay";
    setGuideSource("replay");
  }, []);

  const handleDismissGuide = useCallback(() => {
    const activeSource = guideSourceRef.current;
    if (!activeSource) return;
    guideSourceRef.current = null;
    guideAutoDecidedRef.current = true;
    setGuideSource(null);
    if (guideLoadFailedRef.current) {
      guideLoadFailedRef.current = false;
      setGuideLoadAttempt((attempt) => attempt + 1);
    } else {
      persistGettingStartedSeen();
    }
    const destination = resolveGuideCloseDestination(activeSource, "dismiss");
    if (destination === "help") {
      openSettingsAt("help");
    }
  }, [openSettingsAt, persistGettingStartedSeen]);

  // Both the first-run tour and Help can take the user to the real control.
  // Keep the current conversation and draft intact while navigating.
  const handleGuideTarget = useCallback((target: GuideTarget) => {
    if (!ownerView) return;
    if (guideSourceRef.current) {
      guideSourceRef.current = null;
      guideAutoDecidedRef.current = true;
      setGuideSource(null);
      persistGettingStartedSeen();
    }
    setDrawer(null);
    switch (target) {
      case "profile":
      case "annotations":
      case "atlas":
      case "discovery":
        if (target === "discovery" && !canManageLocal) return;
        setSettingsOpen(false);
        setCenterView(target);
        if (target === "atlas") setRightOpen(false);
        return;
      case "library":
      case "chat":
        setSettingsOpen(false);
        setCenterView("chat");
        setTerminalDockOpen(false);
        if (target === "library") {
          setRightTab("knowledge");
          setRightOpen(true);
        } else {
          requestFocus({ field: "composer" });
        }
        return;
      case "archive":
        openSettingsAt("storage", "archive");
        return;
      case "desktop":
        openSettingsAt("general", "closeMode");
        return;
      case "recall":
        openSettingsAt("models");
        setSettingsModelSubTab("recall");
        return;
      default:
        openSettingsAt(target);
    }
  }, [ownerView, canManageLocal, openSettingsAt, persistGettingStartedSeen, setRightOpen]);

  const handleAskFromAtlas = useCallback(
    (prompt: string, targetPartitionId?: string | null) => {
      if (!canLeaveChat()) return;
      const current = currentComposer.current;
      if (publicAtlasRoute) {
        if (!switchAudience("guest")) return;
        navigatePublicAtlas(false);
      } else if (current.input.trim() || current.attachments.length) resetConversation();
      setActivePartitionId(targetPartitionId ?? "");
      setCenterView("chat");
      setTerminalDockOpen(false);
      setInput(prompt);
      showToast("已带入主题提问，可补充细节后按 Enter 发送。");
    },
    [publicAtlasRoute, navigatePublicAtlas, showToast, canLeaveChat, switchAudience, resetConversation],
  );

  const showLeftSidebar = ownerView && leftOpen;

  const workbenchClass = [
    "v2-workbench",
    !showLeftSidebar ? "left-collapsed" : "",
    !rightOpen ? "right-collapsed" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const scopeLabel = activePartition?.name ?? (activePartitionId
    ? (language === "en" ? "Choose a folder" : "重新选择范围") : t(language, "nav.allKb"));
  const crumbPrimary =
    centerView === "discovery" ? (language === "en" ? "Discover" : "发现") :
    centerView === "telemetry" ? t(language, "nav.telemetry") :
    centerView === "atlas" ? t(language, "nav.atlas") :
    centerView === "annotations" ? t(language, "nav.annotations") :
    centerView === "profile" ? t(language, "nav.profile") :
    ownerView ? scopeLabel : (language === "en" ? "Public Q&A" : "公开问答");
  const crumbSecondary =
    centerView === "chat"
      ? activeSessionSummary?.title ||
        (messages.length > 0
          ? (language === "en" ? "Current Chat" : "当前对话")
          : (language === "en" ? "New Chat" : "新会话"))
      : "";

  const fastModelName = health?.llm?.fast_model || (language === "en" ? "Fast" : "简单任务");
  const mainModelName = health?.llm?.main_model || (language === "en" ? "Main" : "复杂任务");
  const loginDialogMode: "server" | "legacy" | "local" =
    authMode === "legacy" ? "legacy" : authMode === "local" ? "local" : "server";

  const publicAccess = !health?.desktop_host && health?.plugins?.some(p => p.id === "blog-public" && p.enabled) === true;
  const needsLogin = !ownerView && !publicAccess;
  const authPrimaryLabel = !authReady
    ? (language === "en" ? "Authenticating…" : "正在鉴权…")
    : ownerView
      ? authMode === "local"
        ? t(language, "nav.localOwner")
        : t(language, "nav.serverOwner")
      : t(language, "nav.guest");
  const authSubLabel = ownerView
    ? authMode === "local"
      ? t(language, "nav.localAutoAuth")
      : publicAccess ? (language === "en" ? "Preview public site" : "预览公开问答") : (language === "en" ? "Signed in" : "已登录")
    : (language === "en" ? "Read-only · Public posts only" : "严格只读 · 仅公开文章");

  if (publicAtlasRoute && publicAccess) {
    return (
      <div className="v2-shell atlas-public-shell">
        <header className="v2-topbar">
          <div className="v2-topbar-left">
            <div className="v2-brand">
              <span className="v2-brand-mark" aria-hidden="true">
                <SavaletMark width={24} height={24} />
              </span>
              <span className="v2-brand-name">Savalet</span>
            </div>
            <div className="v2-topbar-sep" />
            <div className="v2-breadcrumb">
              <span className="v2-breadcrumb-part">公开知识图谱</span>
              <span className="v2-breadcrumb-sep">/</span>
              <span className="v2-breadcrumb-title">只读导览</span>
            </div>
          </div>

          <div className="v2-topbar-right">
            {isOwner ? (
              <button
                type="button"
                className="v2-ghost-pill"
                onClick={() => {
                  if (!switchAudience("owner")) return;
                  navigatePublicAtlas(false);
                  setCenterView("atlas");
                }}
              >
                返回工作台
              </button>
            ) : null}
            <button
              type="button"
              className="v2-ghost-pill"
              onClick={() => {
                if (!switchAudience("guest")) return;
                navigatePublicAtlas(false);
                setCenterView("chat");
              }}
            >
              前往公开对话
            </button>
            <button
              type="button"
              className="v2-icon-btn"
              onClick={toggleQuickTheme}
              title={resolvedTheme === "light" ? "切换到深色外观" : "切换到浅色外观"}
              aria-label="切换深浅外观"
            >
              {resolvedTheme === "light" ? (
                <MoonIcon width={16} height={16} />
              ) : (
                <SunIcon width={16} height={16} />
              )}
            </button>
          </div>
        </header>

        <div className="atlas-public-body">
          <AtlasView
            en={language === "en"}
            audience="public"
            onAskAboutTopic={(prompt) => handleAskFromAtlas(prompt, null)}
            onNotify={showToast}
          />
        </div>

        {notice ? (
          <div
            className={notice.tone === "error" ? "v2-toast error" : "v2-toast"}
            role="status"
            aria-live="polite"
          >
            {notice.text}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className={health?.desktop_host ? "v2-shell v2-desktop-shell" : "v2-shell"}>
      {inDesktopWindow() && ownerView && <DesktopContextMenu en={language === "en"}
        onQuote={text => {
          if (savingChat?.locked) {
            showToast(language === "en" ? "Wait for deletion or start a new chat." : "请等待删除完成，或先新建对话。");
            return;
          }
          setCenterView("chat");
          setTerminalDockOpen(false);
          setInput(prev => (prev ? prev + "\n\n" : "") + text.replace(/^/gm, "> ") + "\n\n");
          requestFocus({ field: "composer" });
        }}
        onSettings={() => openSettingsAt("general")}
        onSearch={() => {
          setLeftOpen(true);
          requestFocus({ field: "search" });
        }}
        onError={message => showToast(message, "error")}/>}
      {/* ==================== INTEGRATED ANTIGRAVITY-STYLE TOP BAR ==================== */}
      <header
        className={customWindowControls ? "v2-topbar v2-topbar-desktop" : "v2-topbar"}
        data-tauri-drag-region={macTitlebar ? "deep" : undefined}
      >
        <div className="v2-topbar-left">
          <div className="v2-brand">
            <span className="v2-brand-mark" aria-hidden="true">
              <SavaletMark width={21} height={21} />
            </span>
            <span className="v2-brand-name">Savalet</span>
          </div>

          {ownerView ? (
            <button
              type="button"
              className={leftOpen ? "v2-icon-btn active" : "v2-icon-btn"}
              title={leftOpen ? t(language, "topbar.collapseLeft") : t(language, "topbar.expandLeft")}
              aria-expanded={leftOpen} aria-controls="sv-left-rail"
              aria-label={leftOpen ? t(language, "topbar.collapseLeft") : t(language, "topbar.expandLeft")}
              onClick={() => setLeftOpen(!leftOpen)}
            >
              <LeftPanelIcon width={15} height={15} />
            </button>
          ) : null}

          <div className="v2-topbar-sep" />

          {!needsLogin && <div className="v2-breadcrumb">
            <span className="v2-breadcrumb-part" title={crumbPrimary}>{crumbPrimary}</span>
            {crumbSecondary ? (
              <>
                <span className="v2-breadcrumb-sep">/</span>
                <span className="v2-breadcrumb-title" title={crumbSecondary}>{crumbSecondary}</span>
              </>
            ) : null}
          </div>}
        </div>

        <div className="v2-topbar-drag-fill" aria-hidden="true" />

        <div className="v2-topbar-right">
          <TopbarTools label={language === "en" ? "More tools" : "更多工具"} items={[
            !!systemFaultText && {
              label: systemFaultText + (language === "en" ? " · View diagnostics" : " · 查看诊断"), text: systemFaultText,
              fault: true, icon: <span className="v2-fault-dot"/>, select: () => openSettingsAt("logs"),
            },
            ownerView && (updates.state?.phase === "available" || updates.state?.phase === "ready") && {
              label: (language === "en" ? "Update " : "更新 ") + updates.state.next,
              text: (language === "en" ? "Update " : "更新 ") + updates.state.next,
              icon: <DownloadIcon width={15} height={15}/>, select: () => openSettingsAt("about"),
            },
            !ownerView && {
              label: t(language, "topbar.atlas"), text: t(language, "topbar.atlas"),
              icon: <AtlasIcon width={15} height={15}/>, select: () => navigatePublicAtlas(true),
            },
            !ownerView && isOwner && {
              label: t(language, "topbar.backOwner"), text: t(language, "topbar.backOwner"),
              icon: <UserIcon width={15} height={15}/>, select: () => { if (switchAudience("owner")) setLeftOpen(true); },
            },
            !isOwner && canLogin && {
              label: t(language, "topbar.ownerLogin"), text: t(language, "topbar.ownerLogin"),
              icon: <UserIcon width={15} height={15}/>, select: () => setLoginOpen(true),
            },
            !ownerView && {
              label: t(language, "topbar.appearance"), icon: <SettingsIcon width={15} height={15}/>,
              select: () => openSettingsAt("appearance"),
            },
            ownerView && health?.desktop_host === true &&
              health.plugins?.some(p => p.id === "harness-dock" && p.enabled) && {
              label: t(language, terminalDockOpen ? "topbar.terminalCloseTip" : "topbar.terminalOpenTip"),
              text: t(language, "topbar.terminalDock"), active: terminalDockOpen, className: "sv-terminal-toggle",
              icon: <TerminalDocIcon width={16} height={16}/>, select: toggleTerminal,
            },
            {
              label: t(language, guideLinesEnabled ? "topbar.guidesOn" : "topbar.guidesOff"),
              icon: <GuideArrowIcon width={16} height={16}/>, active: guideLinesEnabled,
              className: "v2-guide-toggle", select: toggleGuideLines,
            },
          ]}/>

          {ownerView && canManageLocal && <TopbarTasks en={language === "en"} desktop={shell.active}
            update={updates.error ? undefined : updates.state}/>}

          <button
            type="button"
            className="v2-icon-btn"
            onClick={toggleQuickTheme}
            title={resolvedTheme === "light" ? t(language, "topbar.themeDark") : t(language, "topbar.themeLight")}
            aria-label={resolvedTheme === "light" ? t(language, "topbar.themeDark") : t(language, "topbar.themeLight")}
          >
            {resolvedTheme === "light" ? <MoonIcon width={15} height={15} /> : <SunIcon width={15} height={15} />}
          </button>

          <button
            type="button"
            className={rightOpen ? "v2-icon-btn active" : "v2-icon-btn"}
            title={rightOpen ? t(language, "topbar.collapseRight") : t(language, "topbar.expandRight")}
            aria-expanded={rightOpen} aria-controls="sv-right-rail"
            aria-label={rightOpen ? t(language, "topbar.collapseRight") : t(language, "topbar.expandRight")}
            onClick={() => !compact && centerView === "discovery" ? setInspectDigest(!rightOpen) : setRightOpen(!rightOpen)}
          >
            <PanelIcon width={15} height={15} />
          </button>

          {customWindowControls ? (
            <div className="v2-win-controls" role="group" aria-label="Window controls">
              <button
                type="button"
                className="v2-win-btn"
                title={t(language, "window.minimize")}
                aria-label={t(language, "window.minimize")}
                onClick={() => void minimizeDesktopWindow().catch(windowActionFailed)}
              >
                <WindowMinimizeIcon width={11} height={11} />
              </button>
              <button
                type="button"
                className="v2-win-btn"
                title={windowMaximized ? t(language, "window.restore") : t(language, "window.maximize")}
                aria-label={windowMaximized ? t(language, "window.restore") : t(language, "window.maximize")}
                onClick={() => void handleToggleMaximizeWindow()}
              >
                {windowMaximized ? (
                  <WindowRestoreIcon width={11} height={11} />
                ) : (
                  <WindowMaximizeIcon width={11} height={11} />
                )}
              </button>
              <button
                type="button"
                className="v2-win-btn close"
                title={t(language, "window.close")}
                aria-label={t(language, "window.close")}
                onClick={() => void closeDesktopWindow().catch(windowActionFailed)}
              >
                <WindowCloseIcon width={11} height={11} />
              </button>
            </div>
          ) : null}
        </div>
      </header>

      {/* ==================== 3-COLUMN BREATHING WORKBENCH ==================== */}
      {needsLogin ? (
        <main className="v2-login-required">
          <SavaletMark width={40} height={40} />
          <p role="status">{!authReady || !healthChecked
            ? (language === "en" ? "Connecting…" : "正在连接…")
            : !health ? (language === "en" ? "Service unavailable" : "暂时无法连接服务")
            : (language === "en" ? "Sign in to open your workspace." : "登录后即可打开个人空间。")}</p>
          {authReady && healthChecked && (canLogin && health
            ? <button type="button" className="v2-btn-pill" onClick={() => setLoginOpen(true)}>{t(language, "topbar.ownerLogin")}</button>
            : <button type="button" className="v2-btn-pill" onClick={() => window.location.reload()}>{language === "en" ? "Retry" : "重试"}</button>)}
        </main>
      ) : <div className={workbenchClass}>
        {/* LEFT SIDEBAR: Owner full workbench (auto-hidden for Public Guest) */}
        <aside id="sv-left-rail" className="v2-left-rail" aria-label={language === "en" ? "Chats and workspace" : "对话与工作台导航"} inert={!showLeftSidebar}
          onClick={event => {
            if (compact && (event.target as Element).closest(".v2-nav-row,.v2-new-chat-btn,.v2-session-item-btn")) setDrawer(null);
          }}>
          <div className="v2-left-top">
            <button
              type="button"
              className="v2-new-chat-btn"
              onClick={() => resetConversation()}
              title={`${t(language, "nav.newChat")} (${formatKeyComboCompact(resolvedShortcuts.new_chat)})`}
            >
              <span className="v2-new-chat-left">
                <PlusIcon width={15} height={15} />
                <span>{t(language, "nav.newChat")}</span>
              </span>
              <span className="v2-kbd-hint">{formatKeyComboCompact(resolvedShortcuts.new_chat)}</span>
            </button>
            <div className="v2-search-box">
              <SearchIcon className="v2-search-icon" width={14} height={14} />
              <input
                ref={sessionSearchInputRef}
                type="search"
                className="v2-search-input"
                value={sessionQuery}
                onChange={event => setSessionQuery(event.target.value)}
                onKeyDown={event => searchHistoryKey(event, clearSessionQuery)}
                placeholder={t(language, "nav.searchPlaceholder")}
                aria-label={t(language, "nav.searchAria")}
              />
              {sessionQuery ? (
                <button type="button" className="v2-icon-btn sv-history-clear"
                  aria-label={language === "en" ? "Clear search" : "清空对话搜索"}
                  onClick={() => { clearSessionQuery(); sessionSearchInputRef.current?.focus(); }}>
                  <CloseIcon width={14} height={14}/>
                </button>
              ) : (
                <kbd className="v2-kbd-hint">
                  {formatKeyComboCompact(resolvedShortcuts.search_sessions)}
                </kbd>
              )}
            </div>
          </div>

          <nav className="v2-left-nav" hidden={!!sessionQuery.trim()} aria-label={language === "en" ? "Workspace" : "工作台"}>
            {ownerView && canManageLocal && (
              <button type="button" className={centerView === "discovery" ? "v2-nav-row active" : "v2-nav-row"}
                title={language === "en" ? "Discover" : "发现"} aria-current={centerView === "discovery" ? "page" : undefined}
                onClick={() => setCenterView("discovery")}>
                <span className="v2-nav-row-left">
                  <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                    <circle cx="10" cy="10" r="8.3"/><path d="m14 6-2.5 5.5L6 14l2.5-5.5Z"/>
                  </svg>
                  <span>{language === "en" ? "Discover" : "发现"}</span>
                </span>
                {discoveryCount > 0 && centerView !== "discovery" && <span className="v2-nav-pill notice"
                  title={language === "en" ? "New matches in the latest update" : "最近一次更新的新匹配"}>{discoveryCount}</span>}
              </button>
            )}
            <button
              type="button"
              className={centerView === "telemetry" ? "v2-nav-row active" : "v2-nav-row"}
              title={t(language, "nav.telemetry")} aria-current={centerView === "telemetry" ? "page" : undefined}
              onClick={() => setCenterView("telemetry")}
            >
              <span className="v2-nav-row-left">
                <ActivityIcon width={15} height={15} />
                <span>{t(language, "nav.telemetry")}</span>
              </span>
              {telemetryCount7d !== null && telemetryCount7d > 0 ? (
                <span className="v2-nav-pill">{telemetryCount7d}</span>
              ) : null}
            </button>

            <button
              type="button"
              className={centerView === "atlas" ? "v2-nav-row active" : "v2-nav-row"}
              title={t(language, "nav.atlas")} aria-current={centerView === "atlas" ? "page" : undefined}
              onClick={() => {
                setCenterView("atlas");
                setRightOpen(false);
              }}
            >
              <span className="v2-nav-row-left">
                <AtlasIcon width={15} height={15} />
                <span>{t(language, "nav.atlas")}</span>
              </span>
              {atlasSummary ? (
                <span
                  className={
                    atlasSummary.pending_docs > 0 ? "v2-nav-pill notice" : "v2-nav-pill"
                  }
                >
                  {atlasSummary.pending_docs > 0
                    ? (language === "en" ? `${atlasSummary.pending_docs} new` : `${atlasSummary.pending_docs} 待整理`)
                    : atlasSummary.total_docs}
                </span>
              ) : null}
            </button>

            <button
              type="button"
              className={centerView === "annotations" ? "v2-nav-row active" : "v2-nav-row"}
              title={t(language, "nav.annotations")} aria-current={centerView === "annotations" ? "page" : undefined}
              onClick={() => setCenterView("annotations")}
            >
              <span className="v2-nav-row-left">
                <BookmarkNoteIcon width={15} height={15} />
                <span>{t(language, "nav.annotations")}</span>
              </span>
              {annotationStats ? (
                annotationStats.draft > 0 ? (
                  <span className="v2-nav-pill notice">
                    {t(language, "nav.pendingCount", { n: annotationStats.draft })}
                  </span>
                ) : annotationStats.stale > 0 ? (
                  <span className="v2-nav-pill notice">
                    {t(language, "nav.staleCount", { n: annotationStats.stale })}
                  </span>
                ) : annotationStats.active > 0 ? (
                  <span className="v2-nav-pill">{annotationStats.active}</span>
                ) : null
              ) : null}
            </button>

            <button
              type="button"
              className={centerView === "profile" ? "v2-nav-row active" : "v2-nav-row"}
              title={t(language, "nav.profile")} aria-current={centerView === "profile" ? "page" : undefined}
              onClick={() => setCenterView("profile")}
            >
              <span className="v2-nav-row-left">
                <UserIcon width={15} height={15} />
                <span>{t(language, "nav.profile")}</span>
              </span>
              {draftProfileCount > 0 ? (
                <span className="v2-nav-pill">
                  {t(language, "nav.pendingCount", { n: draftProfileCount })}
                </span>
              ) : null}
            </button>

          </nav>

          {ownerView && <SessionHistory
            visible={showLeftSidebar}
            retry={historyError ? loadSessions : undefined}
            sessions={historyChats}
            review={historyReview}
            partitions={knowledgePartitions}
            inputRef={sessionSearchInputRef}
            activeId={centerView === "chat" && !terminalDockOpen ? sessionId : null}
            query={sessionQuery}
            clear={clearSessionQuery}
            en={language === "en"}
            onOpen={openSavedSession}
            onRename={handleRenameSession}
            onArchive={handleArchiveSession}
            onDelete={handleDeleteSession}
            onExport={handleExportSessionMarkdown}
            onShowArchive={showSessionArchive}
          />}

          <div className="v2-left-footer">
            <button
              type="button"
              className="v2-identity-btn"
              title={publicAccess ? "预览公开问答" : t(language, "settings.tab.storage")}
              onClick={() => {
                if (!publicAccess) { openSettingsAt("storage"); return; }
                if (!switchAudience("guest")) return;
                showToast("正在预览公开问答");
              }}
            >
              <span className="v2-identity-meta">
                <span className="v2-identity-name">{authPrimaryLabel}</span>
                <span className="v2-identity-sub">{authSubLabel}</span>
              </span>
            </button>

            <button type="button" className="v2-icon-btn sv-footer-help"
              title={t(language, "settings.tab.help")} aria-label={t(language, "settings.tab.help")}
              onClick={() => openSettingsAt("help")}>
              <HelpCircleIcon width={16} height={16}/>
            </button>
            <button
              type="button"
              className="v2-icon-btn v2-footer-settings-btn"
              title={`${t(language, "nav.settings")} (${formatKeyComboCompact(resolvedShortcuts.open_settings)})`}
              onClick={() => openSettingsAt("general")}
            >
              <SettingsIcon width={15} height={15} />
              <span>{t(language, "nav.settings")}</span>
            </button>
          </div>
        </aside>

        {/* LEFT <-> CENTER DRAGGABLE SEAM */}
        <SidebarSash side="left" language={language} open={showLeftSidebar} otherOpen={rightOpen} />

        {/* CENTER MAIN STAGE: Large-R Inset Panel + Directional Gradient Border */}
        <main className="v2-stage-panel" inert={compact && (showLeftSidebar || rightOpen)}>
          <section className="v2-center-view" hidden={centerView !== "chat"}>
              {desktopTerminalAvailable ? (() => {
                const isPrivateWorkspaceId = (wsId: string): boolean => {
                  if (!wsId || wsId === "blog-public") return false;
                  const meta = workspaces.find((w) => w.id === wsId);
                  return !!meta && !meta.visibility.startsWith("blog-public");
                };
                const partitionPrivateRoot = activePartition?.roots.find((r) =>
                  isPrivateWorkspaceId(r.workspace_id),
                );
                const choices = workspaces.filter((w) => isPrivateWorkspaceId(w.id));
                return (
                  <TerminalDock
                    open={centerView === "chat" && terminalDockOpen}
                    chatTitle={crumbSecondary}
                    conptyBuild={health?.conpty_build}
                    scope={scopeLabel}
                    onClearScope={activePartition ? () => void handleSelectConversationPartition("", { rememberDefault: true }) : undefined}
                    onExport={messages.length ? () => void handleExportSessionMarkdown(sessionId) : undefined}
                    onOpen={() => setTerminalDockOpen(true)}
                    onClose={() => setTerminalDockOpen(false)}
                    workspaces={choices}
                    activeWorkspaceId={partitionPrivateRoot?.workspace_id ?? (!activePartition ? choices[0]?.id : undefined)}
                    theme={resolvedTheme}
                    language={language}
                  />
                );
              })() : null}
              {centerView === "chat" && <div className="v2-chat-page" inert={terminalDockOpen && desktopTerminalAvailable}>
              {!desktopTerminalAvailable && <div className="v2-stage-header">
                <div className="v2-stage-header-left">
                  <button
                    type="button"
                    className="v2-scope-pill clickable"
                    title={
                      activePartitionId
                        ? "点击恢复为检索全部知识库分区"
                        : "在右侧「知识库」中选择单个分区可收窄检索范围"
                    }
                    onClick={() => {
                      if (activePartitionId) {
                        void handleSelectConversationPartition("", { rememberDefault: true });
                      } else if (ownerView) {
                        setRightTab("knowledge");
                        setRightOpen(true);
                      }
                    }}
                  >
                    <ScopeFolderIcon width={16} height={16}/>
                    <span>{ownerView ? scopeLabel
                      : (language === "en" ? "Public articles" : "公开文章")}</span>
                    {ownerView && activePartitionId && <CloseIcon width={14} height={14}/>}
                  </button>
                </div>
                <div className="v2-stage-header-actions">
                  {ownerView && messages.length > 0 ? (
                    <button
                      type="button"
                      className="v2-ghost-pill"
                      title={language === "en" ? "Export Markdown" : "导出 Markdown"}
                      onClick={() => void handleExportSessionMarkdown(sessionId)}
                    >
                      <DownloadIcon width={16} height={16}/>{language === "en" ? "Export" : "导出"}
                    </button>
                  ) : null}
                </div>
              </div>}

              <div className="v2-chat-viewport" ref={chatViewportRef}>
                {/* Accurate Turn-Based Minimap Dot Rail + Hover Preview Card */}
                <TurnMinimapRail
                  messages={messages}
                  scrollContainerRef={chatScrollRef}
                  viewportRef={chatViewportRef}
                  onNavigate={handleTurnNavigation}
                />

                <div
                  className="v2-chat-scroll"
                  id="chat-messages"
                  ref={chatScrollRef}
                  tabIndex={-1}
                  onScroll={hasChatMessages ? handleChatScroll : undefined}
                >
                  <div className="v2-chat-thread" ref={chatThreadRef}>
                    {messages.length === 0 ? (
                      <ChatWelcome en={language === "en"} publicOnly={!ownerView} canManageLocal={canManageLocal}
                        configured={!needsModel} partitions={knowledgePartitions} activeId={activePartitionId}
                        hasAttachment={attachments.length > 0} onlyLibrary={strictGrounding} work={interactionMode === "work"}
                        pending={openingFolder || workspaceConfirmBusy}
                        onAction={id => {
                          if (id === "model") openSettingsAt("models");
                          if (id === "agents") openSettingsAt("interop");
                          if (id === "discover") setCenterView("discovery");
                          if (id === "atlas") setCenterView("atlas");
                          if (id === "folder") void startFolderImport();
                          if (id === "select") {
                            setPartitionDetail(null);
                            setRightTab("knowledge");
                            setRightOpen(true);
                          }
                        }}
                        onPrompt={prompt => {
                          const text = input.trim() ? input + "\n" + prompt : prompt;
                          handleComposerInputChange(text);
                          window.requestAnimationFrame(() => {
                            const el = composerInputRef.current;
                            if (!el) return;
                            el.focus({ preventScroll: true });
                            const placeholder = /「 」|\[ \]/.exec(prompt);
                            const start = placeholder ? text.length - prompt.length + placeholder.index + 1 : text.length;
                            el.setSelectionRange(start, start + (placeholder ? 1 : 0));
                          });
                        }}/>
                    ) : (
                      messages.map((message, index) => {
                        const checkpoint = checkpointByIndex.get(index);
                        return (
                          <Fragment key={message.id}>
                            <div id={`msg-${message.id}`}>
                              {message.role === "user" ? (
                                <div className="v2-msg-user-wrap">
                                  <div className="v2-msg-user">{message.text}</div>
                                </div>
                              ) : (
                                <article className="v2-msg-assistant">
                                  <TraceTimeline
                                    thinking={message.thinking ?? ""}
                                    thinkingActive={Boolean(message.streaming && message.text.length === 0)}
                                    thinkingStartedAt={message.thinkingStartedAt}
                                    thinkingDurationMs={message.thinkingDurationMs}
                                    trace={message.trace ?? []}
                                    streaming={!!message.streaming}
                                    en={language === "en"}
                                    defaultExpanded={uiPrefs.auto_expand_trace}
                                  />

                                  {message.text.length > 0 ? (
                                    <div className="v2-prose">
                                      <Markdown
                                        source={workReceiptText(message, language === "en")}
                                        en={language === "en"}
                                        onCitation={handleCitationClick}
                                        selectedEvidenceId={selectedEvidenceId}
                                      />
                                    </div>
                                  ) : message.streaming ? (
                                    <p className="v2-streaming-hint">{language === "en" ? "Looking for evidence…" : "正在检索证据并组织回答…"}</p>
                                  ) : null}
                                  {ownerView && !!message.pdfSources?.length && <div className="sv-pdf-sources">
                                    {message.pdfSources.map((source, i) => <PdfButton key={i} en={language === "en"} source={source}
                                      label={source.file_name + (source.figure ? ` · ${language === "en" ? "Fig. " : "图"}${source.figure}` : "")
                                        + (source.page ? language === "en" ? ` · p. ${source.page}` : ` · 第 ${source.page} 页`
                                          : language === "en" ? " · View PDF" : " · 查看原页")}/>)}
                                  </div>}
                                  {message.error && <div className="v2-inline-alert danger" role="alert">{message.error}</div>}

                                  {ownerView && message.nextFile && !message.workTaskId && index === messages.length - 1 &&
                                   !busy && !approval && !input && !attachments.length && !strictGrounding &&
                                   permissionMode !== "read_only" && activePartition?.roots.length === 1 &&
                                   activePartition.roots[0]?.workspace_id === message.nextFile.workspace_id ? (
                                    <button type="button" className="v2-next-file"
                                      onClick={() => void sendMessage(language === "en" ? "Please continue." : "请继续。")}
                                      title={language === "en" ? "Review before creating" : "查看下一份文件的内容，确认后创建"}>
                                      {language === "en" ? "Continue" : "继续创建"}
                                      <span>{message.nextFile.rel_path}</span>
                                      <ChevronRightIcon width={14} height={14} />
                                    </button>
                                  ) : null}

                                  {message.warnings.length > 0 ? (
                                    <div className="v2-warning-strip">
                                      {chatWarnings(message.warnings, message.trace, language === "en").map(({ code, label, info }) => (
                                        <span key={code} className={info ? "v2-pill-tag info" : "v2-pill-tag draft"} title={code}>
                                          {label}
                                        </span>
                                      ))}
                                    </div>
                                  ) : null}

                                  {ownerView &&
                                  !message.streaming &&
                                  message.profileHints &&
                                  message.profileHints.length > 0 ? (
                                    <div className="prof-hint-strip" aria-label="偏好建议">
                                      {message.profileHints.map((hint) => (
                                        <div key={hint.entry_id} className="prof-hint-chip">
                                          <span className="prof-hint-text">
                                            偏好建议 · {hint.label || hint.value}
                                          </span>
                                          <button
                                            type="button"
                                            className="prof-hint-btn accept"
                                            onClick={() =>
                                              void handleProfileHintAction(
                                                message.id,
                                                hint,
                                                "confirm",
                                              )
                                            }
                                          >
                                            采纳
                                          </button>
                                          <button
                                            type="button"
                                            className="prof-hint-btn"
                                            title="永久忽略，不再提示"
                                            onClick={() =>
                                              void handleProfileHintAction(
                                                message.id,
                                                hint,
                                                "reject",
                                              )
                                            }
                                          >
                                            忽略
                                          </button>
                                          <button
                                            type="button"
                                            className="prof-hint-btn close"
                                            aria-label="暂不处理"
                                            onClick={() =>
                                              void handleProfileHintAction(
                                                message.id,
                                                hint,
                                                "dismiss",
                                              )
                                            }
                                          >
                                            ×
                                          </button>
                                        </div>
                                      ))}
                                    </div>
                                  ) : null}

                                  {!message.streaming ? (
                                    <div className="v2-msg-foot">
                                      <div className="v2-msg-foot-meta">
                                        <span className="v2-muted-caption">
                                          {usageText(message.usage) ||
                                            ((serverRole ? serverRole === "owner" : ownerView)
                                              ? (language === "en" ? "Personal chat" : "个人对话") : (language === "en" ? "Read only" : "只读对话"))}
                                        </span>
                                        {ownerView && message.escalatedToWork ? (
                                          <span
                                            className="v2-mode-pill escalated"
                                            title={
                                              message.escalationReason
                                                ? `本轮由 Chat 模式自动临时切换至 Work 执行：${message.escalationReason}`
                                                : "本轮由 Chat 模式自动临时切换至 Work 工具循环执行"
                                            }
                                          >
                                            Chat → Work
                                          </span>
                                        ) : ownerView && message.interactionMode === "work" ? (
                                          <span
                                            className="v2-mode-pill work"
                                            title="本轮在 Work 工作模式下执行"
                                          >
                                            Work
                                          </span>
                                        ) : null}
                                        {ownerView && message.calibration?.level === "weak" ? (
                                          <span className="v2-cal-pill">弱参考</span>
                                        ) : null}
                                      </div>
                                      {message.evidences.length > 0 ||
                                      message.evidenceIds.length > 0 ? (
                                        <button
                                          type="button"
                                          className="v2-source-btn"
                                          title={language === "en" ? "View sources" : "打开右侧证据抽屉查看引用原文，也可点击正文角标直接定位"}
                                          onClick={() => {
                                            setRightTab("evidence");
                                            setRightOpen(true);
                                            const firstId =
                                              message.evidences[0]?.evidence_id ??
                                              message.evidenceIds[0];
                                            if (firstId) setSelectedEvidenceId(firstId);
                                          }}
                                        >
                                          {language === "en" ? "Sources · " : "引用 "}
                                          {message.evidences.length || message.evidenceIds.length}
                                          {language === "en" ? "" : " 处原文"}
                                        </button>
                                      ) : null}
                                      {ownerView && !message.error && message.text.trim() ? (
                                        <ChatFeedback
                                          en={language === "en"}
                                          sessionId={sessionId}
                                          query={messages[index - 1]?.text.replace(/^\[已附加文件：[^\n]*\]\n/, "") ?? ""}
                                          message={message}
                                          onSaved={(item: ChatFeedbackItem) => {
                                            if (item.routed_id && (item.routed_to === "annotation" || item.routed_to === "profile")) refreshSidebar();
                                          }}
                                        />
                                      ) : null}
                                    </div>
                                  ) : null}
                                </article>
                              )}
                            </div>

                            {checkpoint ? (
                              <div className="v2-checkpoint-wrap">
                                <div className="v2-checkpoint-divider">
                                  <button
                                    type="button"
                                    className="v2-checkpoint-pill"
                                    onClick={() =>
                                      setExpandedCheckpointId((cur) =>
                                        cur === checkpoint.checkpoint_id
                                          ? null
                                          : checkpoint.checkpoint_id,
                                      )
                                    }
                                  >
                                    <span className="v2-checkpoint-dot" />
                                    <span>
                                      上下文检查点 · 已归档 {checkpoint.covered_turns} 轮（
                                      {formatCompactTokens(checkpoint.tokens_before)} →{" "}
                                      {formatCompactTokens(checkpoint.tokens_after)} tok）· 原文可回看
                                    </span>
                                  </button>
                                </div>
                                {expandedCheckpointId === checkpoint.checkpoint_id ? (
                                  <div className="v2-checkpoint-body">{checkpoint.summary}</div>
                                ) : null}
                              </div>
                            ) : null}
                          </Fragment>
                        );
                      })
                    )}

                  </div>
                </div>

                {hasChatMessages && showJumpToLatest ? (
                  <div className="v2-chat-scroll-actions">
                    <button
                      type="button"
                      className="v2-chat-jump-latest"
                      aria-controls="chat-messages"
                      aria-label={t(language, "stage.jumpToLatest")}
                      title={t(language, "stage.jumpToLatest")}
                      onClick={jumpToLatest}
                    >
                      <ArrowDownIcon width={22} height={22} />
                    </button>
                  </div>
                ) : null}

                {ownerView && canManageLocal && (
                  <WorkTaskBar
                    key={sessionId}
                    session={sessionId}
                    partition={activePartitionId || null}
                    workspace={activePartition?.roots.length === 1 ? activePartition.roots[0]?.workspace_id : undefined}
                    latest={messages.at(-1)?.workTaskId}
                    checkFailure={workCheckFailure}
                    busy={busy || !!savingChat || approvalBusy || !!approval || savingPartition || uploadingAttachment || savingModel || compacting || attachingWorkspace}
                    streamingWork={busy && interactionMode === "work"}
                    permission={permissionMode}
                    strict={strictGrounding}
                    english={language === "en"}
                    resume={task => void sendMessage(undefined, task)}
                  />
                )}

                {/* Floating Rounded v2.3 Composer Dock */}
                <ComposerBar
                  language={language}
                  savingChat={savingChat}
                  input={input}
                  textareaRef={composerInputRef}
                  onInputChange={handleComposerInputChange}
                  onSubmit={onSubmit}
                  onKeyDown={onComposerKeyDown}
                  onStop={stopGenerating}
                  streaming={busy}
                  canManage={ownerView}
                  canAutoWrite={writeScope !== null}
                  sendShortcut={uiPrefs.send_key === "ctrl_enter"
                    ? formatKeyComboCompact("Mod+Enter") + (language === "en" ? " · Enter for newline" : " 发送，Enter 换行")
                    : (language === "en" ? "Enter · " : "Enter 发送，") + formatKeyComboCompact("Shift+Enter") +
                      (language === "en" ? " for newline" : " 换行")}
                  placeholder={!ownerView ? (language === "en" ? "Ask about the public articles" : "向公开文章提问")
                    : strictGrounding ? (language === "en" ? "Ask your library" : "在知识库中提问")
                    : t(language, interactionMode === "work" ? "composer.placeholderWork" : "composer.placeholderChat")}
                  fastModelName={fastModelName}
                  mainModelName={mainModelName}
                  modelRegistry={modelRegistry}
                  needsModel={needsModel}
                  modelOverride={modelOverride}
                  savingModel={savingModel}
                  onModelOverrideChange={id => void saveModelChoice(() => updateModelRouting({ smart_routing_enabled: false, default_model_id: id }))}
                  onToggleSmartRouting={enabled => void saveModelChoice(() => updateModelRouting({ smart_routing_enabled: enabled }))}
                  onToggleModelFavorite={(id, favorite) => void saveModelChoice(() => patchLlmModel(id, { favorite }))}
                  onOpenModelSettings={() => openSettingsAt("models")}
                  interactionMode={interactionMode}
                  onInteractionModeChange={setInteractionMode}
                  permissionMode={permissionMode}
                  onPermissionModeChange={mode => {
                    if (mode !== "auto_write") setWriteChoice(mode);
                    else if (writeScope) setWriteChoice({ autoWriteScope: writeScope });
                  }}
                  partitions={knowledgePartitions}
                  groups={knowledgeGroups}
                  workOnlyWorkspaceIds={
                    new Set(
                      workspaces
                        .filter((ws) => ws.default_depth === "catalog-only")
                        .map((ws) => ws.id),
                    )
                  }
                  activePartitionId={activePartitionId}
                  defaultPartitionId={defaultPartitionId}
                  onSelectPartition={(pid) => void handleSelectConversationPartition(pid, { rememberDefault: true })}
                  canPickLocalWorkspace={canManageLocal}
                  attachingWorkspace={attachingWorkspace || savingPartition}
                  onPickLocalWorkspace={handlePickLocalWorkspaceForChat}
                  onAttachWorkspacePath={(path, options) =>
                    handleQuickAttachLocalPath(path, true, options)
                  }
                  strictGrounding={strictGrounding}
                  onStrictGroundingChange={setStrictGrounding}
                  attachments={attachments}
                  uploadingAttachment={uploadingAttachment}
                  onUploadFile={(file) => void handleUploadFile(file)}
                  onRemoveAttachment={(id) => void handleRemoveAttachment(id)}
                  onPdfSelection={(id, selection) => setAttachments(previous => previous.map(item =>
                    item.attachment_id === id ? { ...item, pdf_selection: selection } : item))}
                  contextStats={activeSessionStats}
                  autoCompactTokens={autoCompactTokens}
                  modelMaxTokens={activeModelContextLimit.maxTokens}
                  compacting={compacting}
                  onManualCompact={() => void handleCompactNow()}
                />
              </div>
              </div>}
          </section>

          {centerView === "discovery" && ownerView && canManageLocal ? (
            <DiscoveryView en={language === "en"} onSaved={message => { showToast(message); void loadKnowledgeOrg(); }}
              onBack={() => setCenterView("chat")}
              workspaces={health?.plugins?.some(p => p.id === "local-notes" && p.enabled)
                ? workspaces.filter(w => w.allow_owner_write && w.default_depth !== "catalog-only" && !w.visibility.startsWith("blog-public"))
                : []} />
          ) : null}
          {centerView === "telemetry" && ownerView ? (
            <TelemetryView
              en={language === "en"}
              canManage={ownerView}
              onBackToChat={() => setCenterView("chat")}
              onReview={(target) => {
                if (target === "recall") openRecallTest(null);
                else setCenterView(target);
              }}
              onSummaryLoaded={setTelemetryCount7d}
            />
          ) : null}

          {centerView === "atlas" && ownerView ? (
            <AtlasView
              key={availableFolders}
              frozenPartitions={frozenPartitions}
              en={language === "en"}
              publicAccess={publicAccess}
              audience="owner"
              onBackToChat={() => setCenterView("chat")}
              onAskAboutTopic={handleAskFromAtlas}
              onSummaryLoaded={setAtlasSummary}
              onNotify={showToast}
            />
          ) : null}

          {centerView === "annotations" && ownerView ? (
            <AnnotationsView
              en={language === "en"}
              publicAccess={publicAccess}
              onBackToChat={() => setCenterView("chat")}
              onStatsLoaded={setAnnotationStats}
              onNotify={showToast}
            />
          ) : null}

          {centerView === "profile" && ownerView ? (
            <ProfileView
              en={language === "en"}
              reviewSuggestions={reviewSuggestions}
              onSuggestionsOpened={() => setReviewSuggestions(false)}
              entries={profileEntries}
              promptBudget={profilePromptBudget}
              workspaces={workspaces}
              loading={profileLoading}
              synthesizing={profileSynthesizing}
              canManage={ownerView}
              reviewingId={reviewingId}
              exportScope={exportScope}
              includeDrafts={includeDrafts}
              exportPreview={exportPreview}
              exporting={exporting}
              onBackToChat={() => setCenterView("chat")}
              onRefresh={() => void loadProfile()}
              onSynthesizeFromKnowledge={(mode) => void handleSynthesizeProfile(mode)}
              onReview={(entryId, action) => void handleReview(entryId, action)}
              onBatchReview={(entryIds, action) => void handleBatchReview(entryIds, action)}
              onCopyAgentBrief={handleCopyAgentBrief}
              onDeleteEntry={(entryId, opts) => void handleDeleteProfileEntry(entryId, opts)}
              onUpdateEntry={handleUpdateProfileEntry}
              onRestoreEntry={handleRestoreProfileEntry}
              onCleanupLegacyEntries={(ids) => void handleCleanupLegacyProfileEntries(ids)}
              onAddEntry={handleAddProfile}
              onExportScopeChange={setExportScope}
              onIncludeDraftsChange={setIncludeDrafts}
              onExport={(format, mode) => void handleExport(format, mode)}
              onCloseExportPreview={closeExportPreview}
            />
          ) : null}
        </main>

        {/* CENTER <-> RIGHT DRAGGABLE SEAM */}
        <SidebarSash side="right" language={language} open={rightOpen} otherOpen={showLeftSidebar} />

        {/* RIGHT FLOATING INSPECTOR: Knowledge Base + Click-to-Jump Evidence */}
        <aside id="sv-right-rail" className="v2-right-rail" aria-label={language === "en" ? "Sources and evidence" : "知识库与证据检查栏"} inert={!rightOpen}>
          <div className="v2-right-head">
            <div className="v2-pill-tabs" role="tablist" aria-label={language === "en" ? "Inspector" : "资料栏"}
              onKeyDown={event => {
                if (!ownerView || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                const knowledge = event.key === "Home" || (event.key !== "End" && rightTab !== "knowledge");
                const tab = knowledge ? "knowledge" : "evidence";
                setRightTab(tab);
                document.getElementById("sv-tab-" + tab)?.focus();
              }}>
              {ownerView ? (
                <button
                  type="button"
                  role="tab"
                  id="sv-tab-knowledge" aria-controls="sv-right-panel" tabIndex={rightTab === "knowledge" ? 0 : -1}
                  aria-selected={rightTab === "knowledge"}
                  className={rightTab === "knowledge" ? "v2-pill-tab active" : "v2-pill-tab"}
                  onClick={() => setRightTab("knowledge")}
                >
                  <span>{t(language, "right.tabKnowledge")}</span>
                  <span className="v2-tab-count">{knowledgePartitions.length}</span>
                </button>
              ) : null}
              <button
                type="button"
                role="tab"
                id="sv-tab-evidence" aria-controls="sv-right-panel" tabIndex={rightTab === "evidence" || !ownerView ? 0 : -1}
                aria-selected={rightTab === "evidence" || !ownerView}
                className={
                  rightTab === "evidence" || !ownerView ? "v2-pill-tab active" : "v2-pill-tab"
                }
                onClick={() => setRightTab("evidence")}
              >
                <span>{t(language, "right.tabEvidence")}</span>
                <span className="v2-tab-count">{activeEvidences.length}</span>
              </button>
            </div>
          </div>

          <div className="v2-right-body" ref={rightBodyRef} role="tabpanel" id="sv-right-panel"
            aria-labelledby={ownerView && rightTab === "knowledge" ? "sv-tab-knowledge" : "sv-tab-evidence"}>
            {ownerView && <div hidden={rightTab !== "knowledge"}>
              <KnowledgeOrgPanel
                onAttachPdf={onAttachPdf}
                selectedPartitionId={partitionDetail}
                onSelectDetail={setPartitionDetail}
                language={language}
                groups={knowledgeGroups}
                partitions={knowledgePartitions}
                ragSettings={ragSettings}
                activePartitionId={activePartitionId}
                loading={knowledgeLoading}
                error={knowledgeError}
                canManage={ownerView}
                canManageLocal={canManageLocal}
                indexQueueDepth={health?.ipc?.index_queue_depth ?? 0}
                refreshToken={catalogRefreshToken}
                onOpenRecallTestForPartition={openRecallTest}
                importPreviewSlot={
                  pendingImport ? (
                    <WorkspaceConfirmDialog
                      inline
                      en={language === "en"}
                      inspection={pendingImport.inspection}
                      initialName={pendingImport.initialName}
                      initialAllowWrite={pendingImport.initialAllowWrite}
                      defaultMode={pendingImport.defaultMode}
                      defaultPartitionId={pendingImport.defaultPartitionId}
                      defaultGroupId={pendingImport.defaultGroupId}
                      partitions={knowledgePartitions}
                      groups={knowledgeGroups}
                      busy={workspaceConfirmBusy}
                      error={workspaceConfirmError}
                      onCancel={() => {
                        setPendingImport(null);
                        setWorkspaceConfirmError("");
                      }}
                      onConfirm={(confirmInput) => void handleConfirmImportDirectory(confirmInput)}
                    />
                  ) : null
                }
                onRefresh={async () => {
                  await Promise.all([
                    loadKnowledgeOrg(),
                    fetchHealth().then(setHealth).catch(() => {}),
                  ]);
                }}
                onSelectChatPartition={selectLibrary}
                onCreateGroup={handleCreateGroup}
                onRenameGroup={handleRenameGroup}
                onDeleteGroup={handleDeleteGroup}
                onUpdatePartition={handleUpdatePartition}
                onDeletePartition={handleDeletePartition}
                onScanPartition={handleScanPartition}
                onScanWorkspace={handleScanWorkspace}
                folderControls={folderControls}
                onRemovePartitionRoot={handleRemovePartitionRoot}
                onToggleRootWritePolicy={handleToggleWorkspaceWritePolicy}
                onOpenDefaultNotesSettings={handleOpenDefaultNotesSettings}
                onPickFolder={handlePickFolder}
                onRequestImportDirectory={handleRequestImportDirectory}
              />
            </div>}
            {(!ownerView || rightTab === "evidence") && (
              <div className="v2-evidence-pane">
                <p className="v2-ev-hint">
                  {language === "en" ? "Select a citation to view its source." : "点选正文引用，查看原文。"}
                </p>
                <EvidencePanel
                  owner={ownerView}
                  onAttachPdf={onAttachPdf}
                  en={language === "en"}
                  evidences={activeEvidences}
                  selectedId={selectedEvidenceId}
                  onSelect={handleEvidenceCardSelect}
                />
              </div>
            )}
          </div>
        </aside>
        {compact && (showLeftSidebar || rightOpen) && <button type="button" className="v2-drawer-backdrop"
          aria-label={language === "en" ? "Close sidebar" : "收起侧栏"} onClick={closeDrawer}/>}
      </div>}

      {/* ==================== HAND-DRAWN CITATION GUIDE OVERLAY ==================== */}
      <CitationGuideOverlay
        enabled={
          guideLinesEnabled &&
          centerView === "chat" &&
          !terminalDockOpen &&
          rightOpen &&
          (rightTab === "evidence" || !ownerView)
        }
        chatScrollRef={chatScrollRef}
        rightBodyRef={rightBodyRef}
        selectedEvidenceId={selectedEvidenceId}
        layoutVersion={`${sessionId}:${messages.length}:${activeEvidences.length}:${leftOpen}:${rightOpen}:${rightTab}:${centerView}:${ownerView}:${busy ? "1" : "0"}`}
      />

      {/* ==================== TOP-CENTER FLOATING TOAST ==================== */}
      {notice ? (
        <div
          className={notice.tone === "error" ? "v2-toast error" : "v2-toast"}
          role="status"
          aria-live="polite"
        >
          {notice.text}
        </div>
      ) : null}

      {/* ==================== MODALS ==================== */}
      {shell.asking && <CloseChoice shell={shell} />}
      {settingsOpen && <SettingsModal
        navigationRef={settingsNavigation}
        shell={shell}
        updates={updates}
        open={settingsOpen}
        activeTab={settingsTab}
        initialFocus={settingsFocus}
        onTabChange={(tab) => { setSettingsFocus(null); setSettingsTab(tab); }}
        onClose={() => { setSettingsFocus(null); setSettingsOpen(false); }}
        onReviewSuggestions={() => {
          if (!currentComposer.current.ownerView) return;
          setReviewSuggestions(true);
          if (centerView === "profile") void loadProfile();
          setCenterView("profile");
        }}
        themeMode={themeMode}
        onThemeModeChange={handleThemeModeChange}
        fontScale={effectiveFontScale}
        onFontScaleChange={handleFontScaleChange}
        language={language}
        onLanguageChange={handleLanguageChange}
        uiPrefs={uiPrefs}
        onUiPrefsChange={handleUiPrefsChange}
        harnessSettings={harnessSettings}
        onHarnessSettingsUpdated={handleHarnessSettingsUpdated}
        autoCompactTokens={autoCompactTokens}
        compactPresets={thresholdPresets}
        modelContextLimit={activeModelContextLimit}
        desktopTerminalAvailable={desktopTerminalAvailable}
        onCompactThresholdChange={handleChangeCompactThreshold}
        canManageLocal={canManageLocal}
        onRetryHarness={loadHarnessSettings}
        onRetryModels={loadModelRegistry}
        onRetryRag={loadRagSettings}
        health={health}
        modelRegistry={modelRegistry}
        onModelRegistryUpdated={(snapshot) => {
          if (!currentComposer.current.ownerView) return;
          modelRegistrySeqRef.current++;
          setModelRegistry(snapshot);
          void fetchHealth().then(setHealth).catch(() => {});
        }}
        ragSettings={ragSettings}
        onRagSettingsUpdated={snapshot => {
          if (!currentComposer.current.ownerView) return;
          ragFetchSeq.current++;
          setRagSettings(snapshot);
        }}
        partitions={knowledgePartitions}
        onPartitionUpdated={loadKnowledgeOrg}
        onOpenPartition={id => {
          setSettingsOpen(false);
          setCenterView("chat");
          setRightTab("knowledge");
          setRightOpen(true);
          setPartitionDetail(id);
        }}
        onSessionsChanged={async () => {
          await loadSessions();
        }}
        onDeleteArchived={async id => (await removeSession(id, "deleteArchived")) === true}
        onPluginExample={ownerView && !busy && !input && !attachments.length && !approval ? (text) => {
          setSettingsOpen(false);
          setDrawer(null);
          setCenterView("chat");
          setInteractionMode("work");
          setTerminalDockOpen(false);
          handleComposerInputChange(text);
          requestFocus({ field: "composer" });
          showToast(language === "en" ? "Draft ready. Check the workspace and permissions before sending." : "已填入示例，发送前请核对工作区和权限。");
        } : undefined}
        onOpenTerminal={desktopTerminalAvailable ? () => {
          setSettingsOpen(false);
          setDrawer(null);
          setCenterView("chat");
          setTerminalDockOpen(true);
        } : undefined}
        onPluginsChanged={async () => {
          const nextHealth = await fetchHealth().catch(() => null);
          if (nextHealth) {
            setHealth(nextHealth);
            const dockEnabled = Boolean(
              nextHealth.desktop_host &&
                nextHealth.plugins?.some((item) => item.id === "harness-dock" && item.enabled),
            );
            if (!dockEnabled) {
              setTerminalDockOpen(false);
            }
          }
        }}
        initialModelSubTab={settingsModelSubTab}
        initialRecallPartitionId={recallPartitionId}
        onNotify={(msg) => showToast(msg)}
        authMode={authMode}
        authSession={session}
        canManage={ownerView}
        onOpenLogin={() => {
          setSettingsOpen(false);
          setLoginOpen(true);
        }}
        onLogout={() => void handleLogout()}
        onReplayGuide={handleReplayGuide}
        onHelpAction={handleGuideTarget}
      />}

      {guideOpen ? (
        <Suspense fallback={null}>
          <LazyGettingStarted
            language={language}
            onDismiss={handleDismissGuide}
            local={canManageLocal}
            desktop={health?.desktop_host === true}
            onNavigate={handleGuideTarget}
          />
        </Suspense>
      ) : null}

      <LoginDialog
        open={loginOpen}
        mode={loginDialogMode}
        canLogin={canLogin}
        onClose={() => setLoginOpen(false)}
        onSubmit={handleLogin}
      />

      <ApprovalDialog
        approval={approval}
        en={language === "en"}
        workspace={workspaces.find(item => item.id === approval?.arguments?.workspace_id)}
        busy={approvalBusy}
        status={approvalStatus}
        onConfirm={() => void handleConfirmNote()}
        onCancel={() => void handleCancelApproval()}
      />
    </div>
  );
}
