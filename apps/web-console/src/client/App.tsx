/**
 * Savalet（知侍）“现代数字书斋”主界面。
 *
 * 关键安全约束：
 * - 回答正文只经安全 Markdown 语法树渲染，不使用 innerHTML / dangerouslySetInnerHTML；
 * - 不缓存任何 Token 到 localStorage；local/server 正式路径依赖 HttpOnly Cookie；
 * - 视图切换只改变展示，权限判断始终在服务端完成。
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import {
  ApiError,
  addPartitionRoot,
  addProfileEntry,
  bootstrapAuth,
  compactPersistedSession,
  confirmNote,
  createKnowledgeGroup,
  createKnowledgePartition,
  deleteKnowledgeGroup,
  deleteKnowledgePartition,
  deletePersistedSession,
  exportPersistedSession,
  exportProfile,
  fetchHealth,
  fetchKnowledgeOrg,
  fetchProfile,
  fetchSessionDetail,
  fetchSessions,
  fetchWorkspaces,
  inspectWorkspace,
  loginWithToken,
  logoutSession,
  pickWorkspaceFolder,
  removePartitionRoot,
  reportClientLog,
  reviewProfile,
  scanPartition,
  scanWorkspace,
  streamChat,
  updateKnowledgeGroup,
  updateKnowledgePartition,
  updatePersistedSession,
  updateSessionSettings,
} from "./lib/api.ts";
import type { ChatRequestBody } from "./lib/api.ts";
import { applyTheme, resolveInitialTheme } from "./lib/theme.ts";
import type { Theme } from "./lib/theme.ts";
import { clearLegacyToken, readLegacyToken, writeLegacyToken } from "./lib/storage.ts";
import type {
  AnswerUsage,
  AuthMode,
  AuthSessionState,
  ChatMessage,
  CompactionCheckpoint,
  EvidenceSummary,
  HealthPayload,
  KnowledgeGroup,
  KnowledgePartitionInfo,
  ManualProfileInput,
  PendingApproval,
  PersistedSessionMessage,
  ProfileEntry,
  SessionContextStats,
  SessionSummaryItem,
  TraceStep,
  ViewerRole,
  WorkspaceInfo,
  WorkspaceInspectPayload,
} from "./lib/types.ts";
import { Markdown } from "./components/Markdown.tsx";
import { EvidencePanel } from "./components/EvidencePanel.tsx";
import { KnowledgeOrgPanel } from "./components/KnowledgeOrgPanel.tsx";
import { LogsPanel } from "./components/LogsPanel.tsx";
import { SessionsPanel } from "./components/SessionsPanel.tsx";
import { TraceTimeline } from "./components/TraceTimeline.tsx";
import { ProfileSection } from "./components/OwnerPanels.tsx";
import {
  ApprovalDialog,
  LoginDialog,
  WorkspaceConfirmDialog,
  type DirectoryImportConfirmInput,
  type DirectoryImportMode,
} from "./components/Dialogs.tsx";
import {
  BookIcon,
  CloseIcon,
  KeyIcon,
  MoonIcon,
  PanelIcon,
  PlusIcon,
  SendIcon,
  StopIcon,
  SunIcon,
} from "./components/icons.tsx";

type DrawerTab = "sessions" | "knowledge" | "evidence" | "profile" | "logs";
type Notice = { text: string; tone: "info" | "error" } | null;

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
    // 忽略无痕模式或受限环境下的 sessionStorage 异常。
  }
}

function persistedToChatMessage(msg: PersistedSessionMessage): ChatMessage {
  return {
    id: msg.id,
    role: msg.role,
    text: msg.text,
    streaming: false,
    ...(msg.route ? { route: msg.route } : {}),
    ...(msg.route_reason ? { routeReason: msg.route_reason } : {}),
    ...(msg.model_tier ? { modelTier: msg.model_tier } : {}),
    usage: msg.usage ?? null,
    evidenceIds: Array.isArray(msg.evidence_ids) ? msg.evidence_ids : [],
    evidences: Array.isArray(msg.evidences) ? msg.evidences : [],
    warnings: Array.isArray(msg.warnings) ? msg.warnings : [],
    ...(msg.reasoning ? { thinking: msg.reasoning } : {}),
    ...(Array.isArray(msg.trace) ? { trace: msg.trace } : {}),
  };
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens < 1000) return `${tokens}`;
  return `${(tokens / 1000).toFixed(tokens >= 10_000 ? 1 : 2)}k`;
}

/** 按 `call_id` 合并轨迹：流式事件先到，最终 answer.trace 作为权威补充。 */
function mergeTrace(existing: TraceStep[] | undefined, incoming: TraceStep[] | undefined): TraceStep[] {
  const merged = new Map<string, TraceStep>();
  for (const step of existing ?? []) merged.set(step.call_id, step);
  for (const step of incoming ?? []) {
    const previous = merged.get(step.call_id);
    if (!previous) {
      merged.set(step.call_id, step);
      continue;
    }
    merged.set(step.call_id, {
      ...previous,
      ...step,
      duration_ms: step.duration_ms ?? previous.duration_ms,
      result_summary: step.result_summary ?? previous.result_summary,
      preview: step.preview ?? previous.preview,
    });
  }
  return [...merged.values()];
}

function upsertTraceStep(existing: TraceStep[] | undefined, step: TraceStep): TraceStep[] {
  const steps = existing ?? [];
  const index = steps.findIndex((candidate) => candidate.call_id === step.call_id);
  if (index < 0) return [...steps, step];
  return steps.map((candidate, candidateIndex) =>
    candidateIndex === index
      ? {
          ...candidate,
          ...step,
          duration_ms: step.duration_ms ?? candidate.duration_ms,
          result_summary: step.result_summary ?? candidate.result_summary,
          preview: step.preview ?? candidate.preview,
        }
      : candidate,
  );
}

const EXAMPLE_QUESTIONS = [
  "最近更新了哪些文章？",
  "Tarjan 算法讲了什么？",
  "帮我概括博客的写作风格与主题脉络",
  "我的笔记里有哪些反复出现的工程偏好？",
];

function newSessionId(): string {
  return `web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function newMessageId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function describeError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.detail) {
      return `${fallback}：${error.detail}（HTTP ${error.status} · ${error.code}）`;
    }
    if (error.status === 401 || error.status === 403) {
      return `${fallback}：需要主人身份或当前连接不在允许范围。`;
    }
    if (error.status === 429) return `${fallback}：请求过于频繁，请稍后再试。`;
    if (error.status === 503) return `${fallback}：服务暂时不可用。`;
    return `${fallback}（HTTP ${error.status} · ${error.code}）`;
  }
  if (error instanceof Error && error.message.length > 0) return `${fallback}：${error.message}`;
  return fallback;
}

function usageText(usage?: AnswerUsage | null): string {
  if (!usage) return "";
  const total = (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0);
  const parts: string[] = [`Token ${total}`];
  if (typeof usage.latency_ms === "number") parts.push(`${usage.latency_ms} ms`);
  if (typeof usage.model_calls === "number") parts.push(`模型调用 ${usage.model_calls}`);
  return parts.join(" · ");
}

export function App() {
  // ---------- 鉴权与主题 ----------
  const [authReady, setAuthReady] = useState(false);
  const [authMode, setAuthMode] = useState<AuthMode>("legacy");
  const [session, setSession] = useState<AuthSessionState | null>(null);
  const [legacyOwner, setLegacyOwner] = useState(false);
  const [view, setView] = useState<"guest" | "owner">("guest");
  const [loginOpen, setLoginOpen] = useState(false);
  const [theme, setTheme] = useState<Theme>(() => resolveInitialTheme());

  // ---------- 服务状态 ----------
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [serverRole, setServerRole] = useState<ViewerRole | null>(null);

  // ---------- 对话 ----------
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [sessionId, setSessionId] = useState(() => readRememberedSessionId() || newSessionId());
  const [savedSessions, setSavedSessions] = useState<SessionSummaryItem[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [activeSessionStats, setActiveSessionStats] = useState<SessionContextStats | null>(null);
  const [activeCheckpoints, setActiveCheckpoints] = useState<CompactionCheckpoint[]>([]);
  const [expandedCheckpointId, setExpandedCheckpointId] = useState<string | null>(null);
  const [autoCompactTokens, setAutoCompactTokens] = useState<number>(64_000);
  const [thresholdPresets, setThresholdPresets] = useState<number[]>([
    32_000, 48_000, 64_000, 96_000, 128_000,
  ]);
  const [compacting, setCompacting] = useState(false);
  const sessionsBootstrappedRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const profileRefreshTimerRef = useRef<number | null>(null);

  // ---------- 侧边抽屉 ----------
  const [drawerOpen, setDrawerOpen] = useState(() => {
    try {
      return window.innerWidth > 1180;
    } catch {
      return false;
    }
  });
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("evidence");
  const [selectedEvidenceId, setSelectedEvidenceId] = useState<string | null>(null);
  const [hoveredEvidenceId, setHoveredEvidenceId] = useState<string | null>(null);

  // ---------- 主人面板（分区与分组 + 画像） ----------
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([]);
  const [knowledgeGroups, setKnowledgeGroups] = useState<KnowledgeGroup[]>([]);
  const [knowledgePartitions, setKnowledgePartitions] = useState<KnowledgePartitionInfo[]>([]);
  const [knowledgeLoading, setKnowledgeLoading] = useState(false);
  const [canManageLocal, setCanManageLocal] = useState(false);
  const [activePartitionId, setActivePartitionId] = useState("");
  const [catalogRefreshToken, setCatalogRefreshToken] = useState(0);
  const [profileEntries, setProfileEntries] = useState<ProfileEntry[]>([]);
  const [profileLoading, setProfileLoading] = useState(false);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [exportScope, setExportScope] = useState("");
  const [includeDrafts, setIncludeDrafts] = useState(false);
  const [exportPreview, setExportPreview] = useState<{ format: "json" | "markdown"; text: string } | null>(null);
  const [exporting, setExporting] = useState(false);

  // ---------- 受控写入确认 ----------
  const [approval, setApproval] = useState<PendingApproval | null>(null);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [approvalStatus, setApprovalStatus] = useState("");

  const isOwner =
    Boolean(session?.authenticated && session.role === "owner") || (authMode === "legacy" && legacyOwner);
  const [pendingImport, setPendingImport] = useState<{
    inspection: WorkspaceInspectPayload;
    initialName: string;
    initialAllowWrite: boolean;
    defaultMode: DirectoryImportMode;
    defaultPartitionId: string | null;
    defaultGroupId: string | null;
  } | null>(null);
  const [workspaceConfirmBusy, setWorkspaceConfirmBusy] = useState(false);
  const [workspaceConfirmError, setWorkspaceConfirmError] = useState("");
  const [quickPicking, setQuickPicking] = useState(false);
  const ownerView = view === "owner";
  const canLogin =
    authMode === "legacy" || authMode === "offline" || Boolean(session?.can_login_with_token);
  const canLogout = Boolean(session?.can_logout) || (authMode === "legacy" && legacyOwner);

  const runBootstrap = useCallback(async () => {
    setAuthReady(false);
    const result = await bootstrapAuth();
    setAuthMode(result.mode);
    setSession(result.session);
    if (result.session?.authenticated && result.session.role === "owner") {
      setLegacyOwner(false);
      setView("owner");
      setDrawerTab("knowledge");
    } else if (result.mode === "legacy" && readLegacyToken().length > 0) {
      setLegacyOwner(true);
      setView("owner");
      setDrawerTab("knowledge");
    }
    setAuthReady(true);
  }, []);

  useEffect(() => {
    void runBootstrap();
  }, [runBootstrap]);

  useEffect(() => {
    applyTheme(theme, false);
  }, [theme]);

  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const payload = await fetchHealth();
        if (!cancelled) setHealth(payload);
      } catch {
        if (!cancelled) setHealth(null);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((current) => {
      const next: Theme = current === "light" ? "dark" : "light";
      applyTheme(next, true);
      return next;
    });
  }, []);

  const loadKnowledgeOrg = useCallback(async (): Promise<void> => {
    if (!isOwner) return;
    setKnowledgeLoading(true);
    try {
      const [org, wsList] = await Promise.all([
        fetchKnowledgeOrg(),
        fetchWorkspaces().catch(() => [] as WorkspaceInfo[]),
      ]);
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
              path: root.path,
            })),
          ),
        );
      }
      setActivePartitionId((current) =>
        current && !org.partitions.some((partition) => partition.id === current) ? "" : current,
      );
    } catch (error) {
      if (authMode === "legacy") {
        setLegacyOwner(false);
        setNotice({ text: describeError(error, "Token 校验未通过"), tone: "error" });
      } else {
        setNotice({ text: describeError(error, "读取知识库分区与分组失败"), tone: "error" });
      }
    } finally {
      setKnowledgeLoading(false);
    }
  }, [isOwner, authMode]);

  const loadProfile = useCallback(async (): Promise<void> => {
    if (!isOwner) return;
    setProfileLoading(true);
    try {
      const entries = await fetchProfile();
      setProfileEntries(entries);
    } catch (error) {
      if (authMode === "legacy") {
        setLegacyOwner(false);
      }
      setNotice({ text: describeError(error, "读取局部画像失败"), tone: "error" });
    } finally {
      setProfileLoading(false);
    }
  }, [isOwner, authMode]);

  const loadSessions = useCallback(async (): Promise<SessionSummaryItem[]> => {
    if (!isOwner) return [];
    setSessionsLoading(true);
    try {
      const payload = await fetchSessions();
      setSavedSessions(payload.sessions);
      setAutoCompactTokens(payload.settings.auto_compact_tokens);
      if (payload.presets.length > 0) setThresholdPresets(payload.presets);
      return payload.sessions;
    } catch {
      return [];
    } finally {
      setSessionsLoading(false);
    }
  }, [isOwner]);

  const openSavedSession = useCallback(
    async (targetSessionId: string): Promise<void> => {
      if (!isOwner) return;
      abortRef.current?.abort();
      try {
        const detail = await fetchSessionDetail(targetSessionId);
        setSessionId(detail.session.session_id);
        rememberSessionId(detail.session.session_id);
        setMessages(detail.session.messages.map(persistedToChatMessage));
        setActiveSessionStats(detail.stats);
        setActiveCheckpoints(detail.session.checkpoints ?? []);
        setExpandedCheckpointId(null);
        setActivePartitionId(detail.session.partition_id ?? "");
        setApproval(null);
        setApprovalStatus("");
        setSelectedEvidenceId(null);
        setHoveredEvidenceId(null);
        if (detail.settings) {
          setAutoCompactTokens(detail.settings.auto_compact_tokens);
        }
      } catch (error) {
        setNotice({ text: describeError(error, "加载历史对话失败"), tone: "error" });
      }
    },
    [isOwner],
  );

  useEffect(() => {
    if (!ownerView || !isOwner) return;
    void loadKnowledgeOrg();
    void loadProfile();
    void loadSessions().then((list) => {
      if (sessionsBootstrappedRef.current || list.length === 0) return;
      sessionsBootstrappedRef.current = true;
      const remembered = readRememberedSessionId();
      const target =
        (remembered && list.find((item) => item.session_id === remembered)?.session_id) ||
        list[0]?.session_id;
      if (target) {
        void openSavedSession(target);
      }
    });
  }, [ownerView, isOwner, loadKnowledgeOrg, loadProfile, loadSessions, openSavedSession]);

  const handleRenameSession = useCallback(
    async (targetId: string, title: string): Promise<void> => {
      try {
        await updatePersistedSession(targetId, { title });
        await loadSessions();
        setNotice({ text: `已将对话重命名为「${title}」。`, tone: "info" });
      } catch (error) {
        setNotice({ text: describeError(error, "重命名对话失败"), tone: "error" });
      }
    },
    [loadSessions],
  );

  const handleDeleteSession = useCallback(
    async (targetId: string): Promise<void> => {
      try {
        await deletePersistedSession(targetId);
        const remaining = await loadSessions();
        if (targetId === sessionId) {
          if (remaining[0]) {
            await openSavedSession(remaining[0].session_id);
          } else {
            const freshId = newSessionId();
            setSessionId(freshId);
            rememberSessionId(freshId);
            setMessages([]);
            setActiveSessionStats(null);
            setActiveCheckpoints([]);
          }
        }
        setNotice({ text: "已删除历史对话。", tone: "info" });
      } catch (error) {
        setNotice({ text: describeError(error, "删除对话失败"), tone: "error" });
      }
    },
    [loadSessions, openSavedSession, sessionId],
  );

  const handleChangeCompactThreshold = useCallback(
    async (tokens: number): Promise<void> => {
      try {
        const result = await updateSessionSettings(tokens);
        setAutoCompactTokens(result.settings.auto_compact_tokens);
        if (result.presets.length > 0) setThresholdPresets(result.presets);
        setActiveSessionStats((prev) =>
          prev
            ? {
                ...prev,
                threshold_tokens: result.settings.auto_compact_tokens,
                usage_ratio:
                  result.settings.auto_compact_tokens > 0
                    ? prev.active_tokens / result.settings.auto_compact_tokens
                    : 0,
              }
            : prev,
        );
        await loadSessions();
        setNotice({
          text: `自动压缩上下文阈值已更新为 ${formatCompactTokens(result.settings.auto_compact_tokens)} tokens。`,
          tone: "info",
        });
      } catch (error) {
        setNotice({ text: describeError(error, "更新压缩阈值失败"), tone: "error" });
      }
    },
    [loadSessions],
  );

  const handleCompactNow = useCallback(async (): Promise<void> => {
    if (!isOwner || compacting) return;
    setCompacting(true);
    try {
      const result = await compactPersistedSession(sessionId);
      setActiveSessionStats(result.stats);
      setActiveCheckpoints(result.session.checkpoints ?? []);
      if (result.compacted && result.checkpoint) {
        setNotice({
          text: `上下文已压缩：${formatCompactTokens(result.checkpoint.tokens_before)} → ${formatCompactTokens(result.checkpoint.tokens_after)} tokens（原对话完整保留）。`,
          tone: "info",
        });
        await loadSessions();
      } else {
        setNotice({
          text: "当前活跃对话轮次较少，暂无需压缩。",
          tone: "info",
        });
      }
    } catch (error) {
      setNotice({ text: describeError(error, "压缩上下文失败"), tone: "error" });
    } finally {
      setCompacting(false);
    }
  }, [compacting, isOwner, loadSessions, sessionId]);

  const handleExportSessionMarkdown = useCallback(async (targetId: string): Promise<void> => {
    try {
      const exported = await exportPersistedSession(targetId);
      const blob = new Blob([exported.markdown], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = exported.filename || `${targetId}.md`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice({ text: `已导出对话：${exported.filename}`, tone: "info" });
    } catch (error) {
      setNotice({ text: describeError(error, "导出对话失败"), tone: "error" });
    }
  }, []);

  useEffect(
    () => () => {
      if (profileRefreshTimerRef.current !== null) {
        window.clearTimeout(profileRefreshTimerRef.current);
        profileRefreshTimerRef.current = null;
      }
    },
    [],
  );

  // ---------- 对话操作 ----------

  const patchMessage = useCallback(
    (id: string, patch: Partial<ChatMessage> | ((message: ChatMessage) => Partial<ChatMessage>)): void => {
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
    async (raw?: string): Promise<void> => {
      const text = (raw ?? input).trim();
      if (text.length === 0 || busy) return;

      const userMessage: ChatMessage = {
        id: newMessageId("u"),
        role: "user",
        text,
        evidenceIds: [],
        evidences: [],
        warnings: [],
      };
      const assistantId = newMessageId("a");
      setMessages((previous) => [
        ...previous,
        userMessage,
        {
          id: assistantId,
          role: "assistant",
          text: "",
          streaming: true,
          evidenceIds: [],
          evidences: [],
          warnings: [],
        },
      ]);
      setInput("");
      setBusy(true);
      setSelectedEvidenceId(null);
      setHoveredEvidenceId(null);
      setDrawerTab("evidence");

      const controller = new AbortController();
      abortRef.current = controller;
      const body: ChatRequestBody = {
        message: text,
        session_id: sessionId,
        page_url: `${location.origin}${location.pathname}`,
        ...(ownerView && isOwner && activePartitionId.length > 0
          ? { partition_id: activePartitionId }
          : {}),
      };

      try {
        const outcome = await streamChat(
          body,
          {
            onStart: (payload) => {
              if (payload.role) setServerRole(payload.role);
            },
            onDelta: (delta) => {
              patchMessage(assistantId, (message) => ({ text: message.text + delta }));
            },
            onApproval: (pending) => {
              setApproval(pending);
              setApprovalStatus("");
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
                thinking:
                  payload.text.length > 0 ? payload.text : (message.thinking ?? ""),
                thinkingDurationMs: payload.duration_ms,
                thinkingStartedAt: message.thinkingStartedAt ?? null,
              }));
            },
            onToolStart: (step) => {
              patchMessage(assistantId, (message) => ({
                trace: upsertTraceStep(message.trace, step),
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
              setNotice({
                text: `已自动压缩上下文：${formatCompactTokens(payload.checkpoint.tokens_before)} → ${formatCompactTokens(payload.checkpoint.tokens_after)} tokens（原始消息完整保留）。`,
                tone: "info",
              });
            },
            onDone: (done) => {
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
                return {
                  streaming: false,
                  text:
                    typeof answer.text === "string" && answer.text.length > 0
                      ? answer.text
                      : message.text,
                  route: answer.route ?? message.route,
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
                };
              });
              if (Array.isArray(done.approvals) && done.approvals.length > 0) {
                setApproval(done.approvals[0]);
                setApprovalStatus("");
              }
              if (done.session_context) {
                setActiveSessionStats(done.session_context.stats);
                rememberSessionId(done.session_context.session_id);
                if (done.session_context.compacted_checkpoint) {
                  const chk = done.session_context.compacted_checkpoint;
                  setActiveCheckpoints((prev) =>
                    prev.some((c) => c.checkpoint_id === chk.checkpoint_id) ? prev : [...prev, chk],
                  );
                }
              }
              if (isOwner) {
                void loadSessions();
                // 给后端隐式偏好提炼留出落库时间，再静默刷新画像面板。
                if (profileRefreshTimerRef.current !== null) {
                  window.clearTimeout(profileRefreshTimerRef.current);
                }
                profileRefreshTimerRef.current = window.setTimeout(() => {
                  profileRefreshTimerRef.current = null;
                  void loadProfile();
                }, 600);
              }
            },
            onError: (reasonCode) => {
              patchMessage(assistantId, (message) => ({
                streaming: false,
                error: `处理失败：${reasonCode}`,
                thinkingDurationMs:
                  message.thinkingDurationMs ??
                  (typeof message.thinkingStartedAt === "number"
                    ? Date.now() - message.thinkingStartedAt
                    : null),
              }));
            },
          },
          controller.signal,
        );
        if (outcome.aborted) {
          patchMessage(assistantId, (message) => ({
            streaming: false,
            text:
              message.text.length > 0
                ? `${message.text}\n\n（已停止本次生成）`
                : "（已停止本次生成）",
            thinkingDurationMs:
              message.thinkingDurationMs ??
              (typeof message.thinkingStartedAt === "number"
                ? Date.now() - message.thinkingStartedAt
                : null),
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
            thinkingDurationMs:
              message.thinkingDurationMs ??
              (typeof message.thinkingStartedAt === "number"
                ? Date.now() - message.thinkingStartedAt
                : null),
          }));
        } else {
          patchMessage(assistantId, {
            streaming: false,
            error: describeError(error, "网络错误：无法连接 Savalet 服务"),
          });
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        setBusy(false);
      }
    },
    [activePartitionId, busy, input, isOwner, loadProfile, loadSessions, ownerView, patchMessage, sessionId],
  );

  const stopGenerating = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const resetConversation = useCallback(() => {
    abortRef.current?.abort();
    if (profileRefreshTimerRef.current !== null) {
      window.clearTimeout(profileRefreshTimerRef.current);
      profileRefreshTimerRef.current = null;
    }
    const freshId = newSessionId();
    setMessages([]);
    setSessionId(freshId);
    rememberSessionId(freshId);
    setActiveSessionStats(null);
    setActiveCheckpoints([]);
    setExpandedCheckpointId(null);
    setApproval(null);
    setApprovalStatus("");
    setSelectedEvidenceId(null);
    setHoveredEvidenceId(null);
    setServerRole(null);
    setNotice(null);
  }, []);

  useEffect(() => {
    // 仅在用户原本处于页面底部附近时才自动跟随滚动，避免流式输出时强行把上翻阅读的视角拉回底部。
    const doc = document.documentElement;
    const distanceFromBottom = doc.scrollHeight - (window.scrollY + window.innerHeight);
    if (distanceFromBottom < 180) {
      chatEndRef.current?.scrollIntoView({ block: "end" });
    }
  }, [messages]);

  // ---------- 鉴权操作 ----------

  const handleLogin = useCallback(
    async (token: string): Promise<void> => {
      if (authMode === "legacy") {
        writeLegacyToken(token);
        try {
          const list = await fetchWorkspaces();
          setLegacyOwner(true);
          setWorkspaces(list);
          setView("owner");
          setNotice({ text: "兼容模式主人身份已生效。", tone: "info" });
        } catch (error) {
          clearLegacyToken();
          setLegacyOwner(false);
          throw new Error(describeError(error, "Token 校验失败"));
        }
        return;
      }

      try {
        const next = await loginWithToken(token);
        if (!next.authenticated || next.role !== "owner") {
          throw new Error("服务端未确认主人身份");
        }
        clearLegacyToken();
        setSession(next);
        setAuthMode(next.deployment_mode);
        setLegacyOwner(false);
        setView("owner");
        setNotice({ text: "主人登录成功，后续刷新将自动鉴权。", tone: "info" });
      } catch (error) {
        throw new Error(describeError(error, "登录失败"));
      }
    },
    [authMode],
  );

  const handleLogout = useCallback(async (): Promise<void> => {
    try {
      if (authMode !== "legacy") {
        const next = await logoutSession();
        setSession(next);
      }
    } catch (error) {
      setNotice({ text: describeError(error, "退出登录失败"), tone: "error" });
      return;
    }
    clearLegacyToken();
    setLegacyOwner(false);
    setView("guest");
    setWorkspaces([]);
    setKnowledgeGroups([]);
    setKnowledgePartitions([]);
    setActivePartitionId("");
    setProfileEntries([]);
    setExportPreview(null);
    resetConversation();
    setNotice({ text: "已退出主人会话。", tone: "info" });
  }, [authMode, resetConversation]);

  // ---------- 知识库分区、分组与扫描操作 ----------

  const handleScanWorkspace = useCallback(
    async (workspaceIdToScan: string): Promise<void> => {
      try {
        const result = await scanWorkspace(workspaceIdToScan);
        const files = result.results.reduce((sum, item) => sum + Number(item.scanned_files ?? 0), 0);
        const changes = result.results.reduce((sum, item) => sum + Number(item.changes_count ?? 0), 0);
        await loadKnowledgeOrg();
        setCatalogRefreshToken((token) => token + 1);
        setNotice({
          text: `目录增量扫描完成：${files} 个文件，${changes} 条变更。`,
          tone: "info",
        });
      } catch (error) {
        throw new Error(describeError(error, "扫描失败"));
      }
    },
    [loadKnowledgeOrg],
  );

  const handleScanPartition = useCallback(
    async (partitionIdToScan: string): Promise<void> => {
      try {
        const result = await scanPartition(partitionIdToScan, "incremental");
        const files = result.results.reduce((sum, item) => sum + Number(item.scanned_files ?? 0), 0);
        const changes = result.results.reduce((sum, item) => sum + Number(item.changes_count ?? 0), 0);
        await loadKnowledgeOrg();
        setCatalogRefreshToken((token) => token + 1);
        setNotice({
          text: `分区增量扫描完成：${files} 个文件，${changes} 条变更，统一目录画像已触发更新。`,
          tone: "info",
        });
      } catch (error) {
        throw new Error(describeError(error, "分区扫描失败"));
      }
    },
    [loadKnowledgeOrg],
  );

  const handlePickFolder = useCallback(async () => {
    try {
      return await pickWorkspaceFolder();
    } catch (error) {
      throw new Error(describeError(error, "无法打开本机文件夹选择器，可直接粘贴路径"));
    }
  }, []);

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
      void reportClientLog({
        level: "error",
        event: "unhandled_rejection",
        message: reason,
      });
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, [isOwner]);

  const handleRequestImportDirectory = useCallback(
    async (input: {
      root_path: string;
      name?: string;
      defaultMode: DirectoryImportMode;
      defaultPartitionId?: string | null;
      defaultGroupId?: string | null;
    }): Promise<void> => {
      try {
        const inspection = await inspectWorkspace(input.root_path);
        setWorkspaceConfirmError("");
        setPendingImport({
          inspection,
          initialName: input.name?.trim() || inspection.suggested_name,
          initialAllowWrite: false,
          defaultMode: input.defaultMode,
          defaultPartitionId: input.defaultPartitionId ?? null,
          defaultGroupId: input.defaultGroupId ?? null,
        });
        setDrawerTab("knowledge");
        setDrawerOpen(true);
        void reportClientLog({
          level: "info",
          event: "import_modal_opened",
          message: `已打开目录确认卡片：${inspection.suggested_name}`,
          meta: {
            estimated_files: inspection.estimated_files,
            already_registered: inspection.already_registered,
            default_mode: input.defaultMode,
            default_group_id: input.defaultGroupId ?? null,
          },
        });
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

  const handleQuickPickLocalFolder = useCallback(async () => {
    setQuickPicking(true);
    try {
      const picked = await pickWorkspaceFolder();
      if (picked.path.length === 0) {
        if (!picked.cancelled) {
          setNotice({
            text: picked.message || "无法打开系统文件夹选择框，请在右侧「知识库」面板手动粘贴路径。",
            tone: "info",
          });
          setDrawerTab("knowledge");
          setDrawerOpen(true);
        }
        return;
      }
      await handleRequestImportDirectory({
        root_path: picked.path,
        name: picked.name,
        defaultMode: "new_partition",
      });
    } catch (error) {
      const msg = describeError(error, "无法预览所选本机目录");
      setNotice({ text: msg, tone: "error" });
      void reportClientLog({ level: "error", event: "quick_pick_failed", message: msg });
    } finally {
      setQuickPicking(false);
    }
  }, [handleRequestImportDirectory]);

  const handleConfirmImportDirectory = useCallback(
    async (input: DirectoryImportConfirmInput): Promise<void> => {
      setWorkspaceConfirmBusy(true);
      setWorkspaceConfirmError("");
      try {
        if (input.mode === "append_root" && input.target_partition_id) {
          const result = await addPartitionRoot(input.target_partition_id, {
            path: input.root_path,
            name: input.name,
            allow_owner_write: input.allow_owner_write,
          });
          await loadKnowledgeOrg();
          void fetchHealth().then(setHealth).catch(() => undefined);
          setActivePartitionId(result.partition.id);
          setCatalogRefreshToken((token) => token + 1);
          setPendingImport(null);
          setDrawerTab("knowledge");
          setDrawerOpen(true);
          setNotice({
            text: `已将「${input.name}」加入分区「${result.partition.name}」：已扫描 ${result.scanned_files} 个文件（大目录其余文件会在后台持续索引），统一目录画像正在更新。`,
            tone: "info",
          });
        } else {
          const result = await createKnowledgePartition({
            path: input.root_path,
            name: input.name,
            group_id: input.group_id,
            allow_owner_write: input.allow_owner_write,
          });
          await loadKnowledgeOrg();
          void fetchHealth().then(setHealth).catch(() => undefined);
          setActivePartitionId(result.partition.id);
          setCatalogRefreshToken((token) => token + 1);
          setPendingImport(null);
          setDrawerTab("knowledge");
          setDrawerOpen(true);
          setNotice({
            text: `已创建顶级分区「${result.partition.name}」：已扫描 ${result.scanned_files} 个文件（大目录其余文件会在后台持续索引），目录画像正在后台编译。`,
            tone: "info",
          });
        }
      } catch (error) {
        const msg = describeError(error, "挂载本机目录失败");
        setWorkspaceConfirmError(msg);
        void reportClientLog({
          level: "error",
          event: "directory_import_failed",
          message: msg,
          meta: { mode: input.mode, name: input.name },
        });
      } finally {
        setWorkspaceConfirmBusy(false);
      }
    },
    [loadKnowledgeOrg],
  );

  const handleCreateGroup = useCallback(
    async (name: string): Promise<void> => {
      try {
        await createKnowledgeGroup({ name });
        await loadKnowledgeOrg();
      } catch (error) {
        throw new Error(describeError(error, "创建分组失败"));
      }
    },
    [loadKnowledgeOrg],
  );

  const handleRenameGroup = useCallback(
    async (groupId: string, name: string): Promise<void> => {
      try {
        await updateKnowledgeGroup(groupId, { name });
        await loadKnowledgeOrg();
      } catch (error) {
        throw new Error(describeError(error, "重命名分组失败"));
      }
    },
    [loadKnowledgeOrg],
  );

  const handleDeleteGroup = useCallback(
    async (groupId: string): Promise<void> => {
      try {
        await deleteKnowledgeGroup(groupId);
        await loadKnowledgeOrg();
      } catch (error) {
        throw new Error(describeError(error, "删除分组失败"));
      }
    },
    [loadKnowledgeOrg],
  );

  const handleUpdatePartition = useCallback(
    async (
      partitionId: string,
      patch: { name?: string; group_id?: string | null },
    ): Promise<void> => {
      try {
        await updateKnowledgePartition(partitionId, patch);
        await loadKnowledgeOrg();
      } catch (error) {
        throw new Error(describeError(error, "更新分区失败"));
      }
    },
    [loadKnowledgeOrg],
  );

  const handleDeletePartition = useCallback(
    async (partitionId: string): Promise<void> => {
      try {
        await deleteKnowledgePartition(partitionId);
        if (activePartitionId === partitionId) setActivePartitionId("");
        await loadKnowledgeOrg();
        setCatalogRefreshToken((token) => token + 1);
        setNotice({ text: "分区已删除并解绑目录，本机磁盘文件未被删除。", tone: "info" });
      } catch (error) {
        throw new Error(describeError(error, "删除分区失败"));
      }
    },
    [activePartitionId, loadKnowledgeOrg],
  );

  const handleRemovePartitionRoot = useCallback(
    async (partitionId: string, workspaceIdToRemove: string): Promise<void> => {
      try {
        await removePartitionRoot(partitionId, workspaceIdToRemove);
        await loadKnowledgeOrg();
        setCatalogRefreshToken((token) => token + 1);
      } catch (error) {
        throw new Error(describeError(error, "移除目录失败"));
      }
    },
    [loadKnowledgeOrg],
  );

  const handleAddProfile = useCallback(
    async (input: ManualProfileInput): Promise<void> => {
      try {
        await addProfileEntry(input);
        await loadProfile();
        setNotice({ text: "偏好已新增并刷新画像列表。", tone: "info" });
      } catch (error) {
        throw new Error(describeError(error, "新增偏好失败"));
      }
    },
    [loadProfile],
  );

  const handleReview = useCallback(
    async (entryId: string, action: "confirm" | "reject"): Promise<void> => {
      setReviewingId(entryId);
      try {
        await reviewProfile(entryId, action);
        await loadProfile();
        setNotice({
          text: action === "confirm" ? "画像条目已确认生效。" : "画像条目已驳回。",
          tone: "info",
        });
      } catch (error) {
        setNotice({ text: describeError(error, "画像审核失败"), tone: "error" });
      } finally {
        setReviewingId(null);
      }
    },
    [loadProfile],
  );

  const handleExport = useCallback(
    async (format: "json" | "markdown"): Promise<void> => {
      setExporting(true);
      try {
        const payload = await exportProfile(exportScope, includeDrafts);
        setExportPreview(
          format === "markdown"
            ? { format, text: String(payload.markdown_snippet ?? "") }
            : { format, text: JSON.stringify(payload, null, 2) },
        );
      } catch (error) {
        setNotice({ text: describeError(error, "导出画像失败"), tone: "error" });
      } finally {
        setExporting(false);
      }
    },
    [exportScope, includeDrafts],
  );

  const handleConfirmNote = useCallback(async (): Promise<void> => {
    if (!approval) return;
    if (!isOwner) {
      setApprovalStatus("需要主人身份才能确认写入；请先完成登录。");
      return;
    }
    setApprovalBusy(true);
    setApprovalStatus("正在提交确认…");
    try {
      const result = await confirmNote(approval.arguments ?? {});
      setApproval(null);
      setApprovalStatus("");
      setMessages((previous) => [
        ...previous,
        {
          id: newMessageId("a"),
          role: "assistant",
          text: `已写入受控笔记：${result.rel_path ?? "-"}（${result.bytes_written ?? 0} 字节）。`,
          evidenceIds: [],
          evidences: [],
          warnings: [],
        },
      ]);
      setNotice({ text: "受控写入已完成。", tone: "info" });
    } catch (error) {
      setApprovalStatus(describeError(error, "写入被拒绝或失败"));
    } finally {
      setApprovalBusy(false);
    }
  }, [approval, isOwner]);

  const handleCancelApproval = useCallback(() => {
    setApproval(null);
    setApprovalStatus("");
    setNotice({ text: "已取消写入，未落盘。", tone: "info" });
  }, []);

  // ---------- 派生数据 ----------

  const activeEvidences = useMemo<EvidenceSummary[]>(() => {
    const byId = new Map<string, EvidenceSummary>();
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role !== "assistant") continue;
      for (const evidence of message.evidences) {
        if (!byId.has(evidence.evidence_id)) byId.set(evidence.evidence_id, evidence);
      }
      if (byId.size >= 60) break;
    }
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role !== "assistant") continue;
      for (const id of message.evidenceIds) {
        if (!byId.has(id)) byId.set(id, { evidence_id: id });
      }
      if (byId.size >= 60) break;
    }
    return [...byId.values()];
  }, [messages]);

  const activeEvidenceId = hoveredEvidenceId ?? selectedEvidenceId;

  const openEvidence = useCallback((evidenceId?: string) => {
    setDrawerTab("evidence");
    setDrawerOpen(true);
    if (evidenceId) setSelectedEvidenceId(evidenceId);
  }, []);

  const handleCitationHover = useCallback((evidenceId: string | null) => {
    setHoveredEvidenceId(evidenceId);
    if (!evidenceId) return;
    setDrawerTab("evidence");
    try {
      if (window.matchMedia("(min-width: 1181px)").matches) setDrawerOpen(true);
    } catch {
      /* 无法读取媒体查询时保持抽屉现状。 */
    }
  }, []);

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    void sendMessage();
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void sendMessage();
  };

  // ---------- 文案 ----------

  const modeLabel =
    authMode === "local"
      ? "本地版"
      : authMode === "server"
        ? "服务器版"
        : authMode === "legacy"
          ? "兼容模式"
          : "离线";
  const authLabel = !authReady
    ? "正在鉴权…"
    : isOwner
      ? authMode === "local"
        ? "本地自动鉴权"
        : authMode === "legacy"
          ? "兼容模式主人"
          : "主人已登录"
      : "公开访客";
  const ipcLabel = !health ? "数据面未知" : health.ipc?.ok ? "数据面正常" : "数据面离线";
  const llmLabel = !health ? "LLM 未知" : health.llm?.configured ? "LLM 已配置" : "LLM 未配置密钥";
  const loginDialogMode: "server" | "legacy" | "local" =
    authMode === "legacy" ? "legacy" : authMode === "local" ? "local" : "server";

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            知
          </span>
          <div>
            <h1 className="brand-title">Savalet 知侍</h1>
            <p className="brand-sub">目录知识 · 局部画像 · 证据取证</p>
          </div>
        </div>

        <div className="topbar-spacer" />

        <div className="status-pills" aria-label="服务状态">
          <span className="pill">
            <span className="pill-dot" />
            {modeLabel}
          </span>
          <span className={health?.ipc?.ok ? "pill pill-ok" : health ? "pill pill-warn" : "pill"}>
            <span className="pill-dot" />
            {ipcLabel}
          </span>
          <span className={health?.llm?.configured ? "pill pill-ok" : health ? "pill pill-warn" : "pill"}>
            <span className="pill-dot" />
            {llmLabel}
          </span>
        </div>

        <div className="topbar-actions">
          {authMode === "local" && isOwner ? (
            <button
              type="button"
              className="ghost-btn"
              onClick={() => void handleQuickPickLocalFolder()}
              disabled={quickPicking}
              title="选择任意本机目录，确认后开始入库知识库与构建画像"
            >
              <PlusIcon />
              {quickPicking ? "正在打开目录…" : "选择本机目录"}
            </button>
          ) : null}

          <div className="view-switch" role="group" aria-label="视图切换">
            <button
              type="button"
              className={!ownerView ? "view-btn view-btn-active" : "view-btn"}
              aria-pressed={!ownerView}
              onClick={() => {
                setView("guest");
                setDrawerTab("evidence");
              }}
            >
              公开访客
            </button>
            <button
              type="button"
              className={ownerView ? "view-btn view-btn-active" : "view-btn"}
              aria-pressed={ownerView}
              onClick={() => {
                setView("owner");
                if (drawerTab === "evidence" && activeEvidences.length === 0) {
                  setDrawerTab("knowledge");
                }
              }}
            >
              主人工作台
            </button>
          </div>

          <button
            type="button"
            className="icon-btn"
            onClick={toggleTheme}
            aria-label={theme === "light" ? "切换到深墨夜间主题" : "切换到暖白宣纸主题"}
            title={theme === "light" ? "深墨夜间" : "暖白宣纸"}
          >
            {theme === "light" ? <MoonIcon /> : <SunIcon />}
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={() => setDrawerOpen((open) => !open)}
            aria-label={drawerOpen ? "收起侧边面板" : "展开侧边面板"}
            aria-expanded={drawerOpen}
            aria-controls="savalet-drawer"
            title="证据与主人面板"
          >
            <PanelIcon />
          </button>

          <div className="auth-area">
            {isOwner ? (
              <>
                <span className="auth-badge">{authLabel}</span>
                {canLogout && (authMode !== "local" || session?.auth_method === "session_cookie") ? (
                  <button type="button" className="ghost-btn" onClick={() => void handleLogout()}>
                    退出登录
                  </button>
                ) : null}
              </>
            ) : (
              <>
                {authMode === "offline" ? (
                  <button type="button" className="ghost-btn" onClick={() => void runBootstrap()}>
                    重试连接
                  </button>
                ) : null}
                {authMode !== "offline" ? (
                  <button type="button" className="ghost-btn" onClick={() => setLoginOpen(true)}>
                    <KeyIcon />
                    主人登录
                  </button>
                ) : null}
                <span className="auth-badge">{authLabel}</span>
              </>
            )}
          </div>
        </div>
      </header>

      {ownerView && !isOwner ? (
        <div className="savalet-toast">
          界面切换只改变展示，不会提升权限。当前仍是公开访客；
          {authMode === "local"
            ? " 本地自动鉴权尚未完成，请确认通过 127.0.0.1 直连打开。"
            : " 请使用顶部“主人登录”提交 Token，服务端会重新校验每个请求。"}
        </div>
      ) : null}

      {isOwner && authMode === "legacy" ? (
        <div className="savalet-toast">
          兼容模式：服务端尚未提供 /api/auth/*，Token 仅保存在当前标签页的 sessionStorage，并随请求附带
          Authorization: Bearer。
        </div>
      ) : null}

      {notice ? (
        <div className={notice.tone === "error" ? "savalet-toast savalet-toast-error" : "savalet-toast"} role="status">
          {notice.text}
        </div>
      ) : null}

      <div className={drawerOpen ? "layout-grid" : "layout-grid layout-narrow"}>
        <main className="main-column">
          {messages.length === 0 ? (
            <section className="paper-card welcome-card">
              <p className="welcome-eyebrow">Savalet reading room</p>
              <h2 className="welcome-title">在书斋里，问点什么。</h2>
              <p className="welcome-text">
                公开访客严格只读，只能看到 <code className="md-inline-code">blog-public</code> 范围内的文章；
                主人工作台可检索受控笔记与代码。回答中的引用角标会打开右侧证据抽屉。
              </p>
              <div className="example-grid">
                {EXAMPLE_QUESTIONS.map((question) => (
                  <button
                    key={question}
                    type="button"
                    className="example-chip"
                    onClick={() => void sendMessage(question)}
                  >
                    {question}
                  </button>
                ))}
              </div>
            </section>
          ) : (
            <section className="chat-log" aria-live="polite" aria-label="对话记录">
              {messages.map((message, messageIndex) => {
                const checkpointsHere = activeCheckpoints.filter(
                  (chk) => chk.covered_until_index === messageIndex,
                );
                return (
                  <Fragment key={message.id}>
                    {message.role === "user" ? (
                      <div className="message-row message-row-user">
                        <div className="bubble-user">{message.text}</div>
                        <span className="avatar avatar-user" aria-hidden="true">
                          你
                        </span>
                      </div>
                    ) : (
                      <div className="message-row">
                        <span className="avatar" aria-hidden="true">
                          知
                        </span>
                        <div className="assistant-column">
                          <article
                            className={
                              message.streaming ? "assistant-card assistant-card-streaming" : "assistant-card"
                            }
                          >
                            <div className="msg-meta">
                              <span>知侍</span>
                              {message.route ? (
                                <span
                                  className="route-badge"
                                  title={message.routeReason ? `路由原因：${message.routeReason}` : undefined}
                                >
                                  {message.route}
                                </span>
                              ) : null}
                              {message.modelTier ? (
                                <span className="model-tier-badge">{message.modelTier}</span>
                              ) : null}
                              {usageText(message.usage) ? (
                                <>
                                  <span className="meta-separator">·</span>
                                  <span>{usageText(message.usage)}</span>
                                </>
                              ) : null}
                              {message.streaming ? (
                                <span className="streaming-hint">
                                  <span className="streaming-dot" />
                                  正在书写
                                </span>
                              ) : null}
                            </div>

                            <TraceTimeline
                              thinking={message.thinking ?? ""}
                              thinkingActive={Boolean(
                                message.streaming &&
                                  message.text.length === 0 &&
                                  typeof message.thinkingDurationMs !== "number" &&
                                  (message.thinking?.trim().length ?? 0) > 0,
                              )}
                              thinkingStartedAt={message.thinkingStartedAt ?? null}
                              thinkingDurationMs={message.thinkingDurationMs ?? null}
                              trace={message.trace ?? []}
                            />

                            {message.text.length > 0 ? (
                              <Markdown
                                source={message.text}
                                onCitation={openEvidence}
                                onCitationHover={handleCitationHover}
                                selectedEvidenceId={activeEvidenceId}
                              />
                            ) : message.streaming ? (
                              <div className="assistant-placeholder">
                                <span className="typing-dots" aria-hidden="true">
                                  <span />
                                  <span />
                                  <span />
                                </span>
                                知侍正在翻阅目录与笔记…
                              </div>
                            ) : null}

                            {message.warnings.length > 0 ? (
                              <div className="answer-warning">提示：{message.warnings.join("；")}</div>
                            ) : null}
                            {message.error ? <p className="answer-error">{message.error}</p> : null}

                            {!message.streaming &&
                            (message.evidences.length > 0 || message.evidenceIds.length > 0) ? (
                              <div className="scan-row">
                                <button type="button" className="ghost-btn" onClick={() => openEvidence()}>
                                  <BookIcon />
                                  引用 {message.evidences.length > 0 ? message.evidences.length : message.evidenceIds.length}{" "}
                                  条证据
                                </button>
                              </div>
                            ) : null}
                          </article>
                        </div>
                      </div>
                    )}
                    {checkpointsHere.map((chk) => {
                      const expanded = expandedCheckpointId === chk.checkpoint_id;
                      return (
                        <div key={chk.checkpoint_id} className="checkpoint-divider">
                          <button
                            type="button"
                            className="checkpoint-divider-btn"
                            onClick={() =>
                              setExpandedCheckpointId((cur) =>
                                cur === chk.checkpoint_id ? null : chk.checkpoint_id,
                              )
                            }
                          >
                            <span>
                              {chk.mode === "auto" ? "已自动压缩上下文" : "已手动压缩上下文"}：
                              {formatCompactTokens(chk.tokens_before)} →{" "}
                              {formatCompactTokens(chk.tokens_after)} tokens
                            </span>
                            <span className="checkpoint-divider-meta">
                              {expanded ? "收起检查点摘要" : "展开检查点摘要"}
                            </span>
                          </button>
                          {expanded ? (
                            <pre className="session-checkpoint-summary">{chk.summary}</pre>
                          ) : null}
                        </div>
                      );
                    })}
                  </Fragment>
                );
              })}
              <div ref={chatEndRef} />
            </section>
          )}

          <div className="composer-wrap">
            <form className="composer" onSubmit={onSubmit}>
              <label className="sr-only" htmlFor="chat-input">
                输入问题
              </label>
              <textarea
                id="chat-input"
                className="composer-input"
                rows={2}
                maxLength={4000}
                value={input}
                placeholder="问点什么，例如：最近更新了哪些文章？（Enter 发送，Shift+Enter 换行）"
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={onComposerKeyDown}
              />
              <div className="composer-actions">
                {busy ? (
                  <button type="button" className="danger-btn" onClick={stopGenerating}>
                    <StopIcon />
                    停止
                  </button>
                ) : (
                  <button type="submit" className="send-btn" disabled={input.trim().length === 0}>
                    <SendIcon />
                    发送
                  </button>
                )}
              </div>
            </form>
            <div className="status-strip">
              <span>
                会话 {sessionId}
                {serverRole ? ` · 服务端身份 ${serverRole}` : ""}
                {ownerView && isOwner
                  ? ` · 范围：${
                      activePartitionId
                        ? (knowledgePartitions.find((p) => p.id === activePartitionId)?.name ??
                          activePartitionId)
                        : "全部分区"
                    }`
                  : ""}
              </span>
              <div className="status-strip-actions">
                {ownerView && isOwner ? (
                  <>
                    <button
                      type="button"
                      className="context-meter-pill"
                      onClick={() => {
                        setDrawerTab("sessions");
                        setDrawerOpen(true);
                      }}
                      title="点击打开「对话」面板调整自动压缩阈值或查看历史会话"
                    >
                      上下文 {formatCompactTokens(activeSessionStats?.active_tokens ?? 0)} /{" "}
                      {formatCompactTokens(activeSessionStats?.threshold_tokens ?? autoCompactTokens)}
                    </button>
                    <button
                      type="button"
                      className="ghost-btn"
                      disabled={compacting || (activeSessionStats?.tail_messages ?? 0) < 4}
                      onClick={() => void handleCompactNow()}
                    >
                      {compacting ? "压缩中…" : "压缩"}
                    </button>
                  </>
                ) : null}
                <button type="button" className="ghost-btn" onClick={resetConversation}>
                  <PlusIcon />
                  新会话
                </button>
              </div>
            </div>
          </div>
        </main>

        <aside
          id="savalet-drawer"
          className={drawerOpen ? "drawer drawer-open" : "drawer"}
          aria-label="证据与主人面板"
        >
          <div className="drawer-header">
            <h2 className="drawer-title">书斋侧栏</h2>
            <span className="drawer-count">{activeEvidences.length} 条证据</span>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setDrawerOpen(false)}
              aria-label="收起侧边面板"
            >
              <CloseIcon />
            </button>
          </div>

          <div className="drawer-tabs" role="tablist" aria-label="侧栏内容">
            {ownerView ? (
              <>
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerTab === "sessions"}
                  className={drawerTab === "sessions" ? "drawer-tab drawer-tab-active" : "drawer-tab"}
                  onClick={() => setDrawerTab("sessions")}
                >
                  对话
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerTab === "knowledge"}
                  className={drawerTab === "knowledge" ? "drawer-tab drawer-tab-active" : "drawer-tab"}
                  onClick={() => setDrawerTab("knowledge")}
                >
                  知识库
                </button>
              </>
            ) : null}
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === "evidence"}
              className={drawerTab === "evidence" ? "drawer-tab drawer-tab-active" : "drawer-tab"}
              onClick={() => setDrawerTab("evidence")}
            >
              证据
            </button>
            {ownerView ? (
              <>
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerTab === "profile"}
                  className={drawerTab === "profile" ? "drawer-tab drawer-tab-active" : "drawer-tab"}
                  onClick={() => setDrawerTab("profile")}
                >
                  画像
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerTab === "logs"}
                  className={drawerTab === "logs" ? "drawer-tab drawer-tab-active" : "drawer-tab"}
                  onClick={() => setDrawerTab("logs")}
                >
                  日志
                </button>
              </>
            ) : null}
          </div>

          <div className="drawer-body">
            {drawerTab === "sessions" && ownerView ? (
              <SessionsPanel
                canManage={isOwner}
                sessions={savedSessions}
                loading={sessionsLoading}
                activeSessionId={sessionId}
                activeStats={activeSessionStats}
                activeCheckpoints={activeCheckpoints}
                autoCompactTokens={autoCompactTokens}
                thresholdPresets={thresholdPresets}
                compacting={compacting}
                onRefresh={() => void loadSessions()}
                onNewSession={resetConversation}
                onSelectSession={(targetId) => void openSavedSession(targetId)}
                onRenameSession={handleRenameSession}
                onDeleteSession={handleDeleteSession}
                onChangeThreshold={handleChangeCompactThreshold}
                onCompactNow={handleCompactNow}
                onExportMarkdown={handleExportSessionMarkdown}
              />
            ) : null}
            {drawerTab === "knowledge" && ownerView ? (
              <KnowledgeOrgPanel
                groups={knowledgeGroups}
                partitions={knowledgePartitions}
                loading={knowledgeLoading}
                canManage={isOwner}
                canManageLocal={canManageLocal}
                activePartitionId={activePartitionId}
                indexQueueDepth={health?.ipc?.index_queue_depth ?? 0}
                importPreviewSlot={
                  pendingImport ? (
                    <WorkspaceConfirmDialog
                      inline
                      inspection={pendingImport.inspection}
                      groups={knowledgeGroups}
                      partitions={knowledgePartitions}
                      defaultMode={pendingImport.defaultMode}
                      defaultPartitionId={pendingImport.defaultPartitionId}
                      defaultGroupId={pendingImport.defaultGroupId}
                      initialName={pendingImport.initialName}
                      initialAllowWrite={pendingImport.initialAllowWrite}
                      busy={workspaceConfirmBusy}
                      error={workspaceConfirmError}
                      onCancel={() => {
                        if (!workspaceConfirmBusy) {
                          setPendingImport(null);
                          setWorkspaceConfirmError("");
                        }
                      }}
                      onConfirm={(input) => void handleConfirmImportDirectory(input)}
                    />
                  ) : null
                }
                refreshToken={catalogRefreshToken}
                onSelectChatPartition={setActivePartitionId}
                onRefresh={async () => {
                  await loadKnowledgeOrg();
                  try {
                    const nextHealth = await fetchHealth();
                    setHealth(nextHealth);
                  } catch {
                    // 忽略健康检查短暂抖动。
                  }
                }}
                onPickFolder={handlePickFolder}
                onRequestImportDirectory={handleRequestImportDirectory}
                onCreateGroup={handleCreateGroup}
                onRenameGroup={handleRenameGroup}
                onDeleteGroup={handleDeleteGroup}
                onUpdatePartition={handleUpdatePartition}
                onDeletePartition={handleDeletePartition}
                onRemovePartitionRoot={handleRemovePartitionRoot}
                onScanPartition={handleScanPartition}
                onScanWorkspace={handleScanWorkspace}
              />
            ) : null}
            {drawerTab === "evidence" ? (
              <EvidencePanel
                evidences={activeEvidences}
                selectedId={activeEvidenceId}
                onSelect={(evidenceId) => openEvidence(evidenceId)}
              />
            ) : null}
            {drawerTab === "profile" && ownerView ? (
              <ProfileSection
                entries={profileEntries}
                loading={profileLoading}
                canManage={isOwner}
                workspaces={workspaces}
                onRefresh={() => void loadProfile()}
                onReview={(entryId, action) => void handleReview(entryId, action)}
                reviewingId={reviewingId}
                onAddEntry={handleAddProfile}
                exportScope={exportScope}
                onExportScopeChange={setExportScope}
                includeDrafts={includeDrafts}
                onIncludeDraftsChange={setIncludeDrafts}
                onExport={(format) => void handleExport(format)}
                exportPreview={exportPreview}
                exporting={exporting}
              />
            ) : null}
            {drawerTab === "logs" && ownerView ? <LogsPanel canManage={isOwner} /> : null}
          </div>
        </aside>

        {drawerOpen ? (
          <div className="savalet-drawer-scrim" aria-hidden="true" onClick={() => setDrawerOpen(false)} />
        ) : null}
      </div>

      <LoginDialog
        open={loginOpen}
        mode={loginDialogMode}
        canLogin={canLogin}
        onClose={() => setLoginOpen(false)}
        onSubmit={handleLogin}
      />

      <ApprovalDialog
        approval={approval}
        busy={approvalBusy}
        status={approvalStatus}
        onCancel={handleCancelApproval}
        onConfirm={() => void handleConfirmNote()}
      />

      {pendingImport && (!drawerOpen || drawerTab !== "knowledge" || !ownerView) ? (
        <WorkspaceConfirmDialog
          inspection={pendingImport.inspection}
          groups={knowledgeGroups}
          partitions={knowledgePartitions}
          defaultMode={pendingImport.defaultMode}
          defaultPartitionId={pendingImport.defaultPartitionId}
          defaultGroupId={pendingImport.defaultGroupId}
          initialName={pendingImport.initialName}
          initialAllowWrite={pendingImport.initialAllowWrite}
          busy={workspaceConfirmBusy}
          error={workspaceConfirmError}
          onCancel={() => {
            if (!workspaceConfirmBusy) {
              setPendingImport(null);
              setWorkspaceConfirmError("");
            }
          }}
          onConfirm={(input) => void handleConfirmImportDirectory(input)}
        />
      ) : null}
    </div>
  );
}
