import type { DesktopCapture, DesktopShellRequest, DesktopShellState } from "@savalet/contracts/desktop-shell";
import { readBackgroundSnapshot } from "./background-tasks.ts";
/**
 * 统一后端请求层。
 *
 * 所有网络请求都集中在本次模块内，统一：
 * - `credentials: "same-origin"`，自动携带 HttpOnly 会话 Cookie；
 * - 兼容模式仅在 `sessionStorage` 有 Token 时附加 `Authorization: Bearer`；
 * - 统一错误结构与 SSE 解析，避免各组件自行拼接请求。
 */

import type { TranslationGlossary, TranslationPackAction, TranslationPackStatus } from "@savalet/contracts/discovery";
import { mcpCheckUnavailable, readMcpCheck, type McpCheck } from "./mcp-doctor.ts";
import type { DiscoveryAction, DiscoveryState, DiscoveryTranslation, ProfileScenario, ScenarioChange } from "@savalet/contracts";
import { readLegacyToken } from "./storage.ts";
import type {
  AgentInstallApplyResponse,
  AgentInstallPreview,
  AgentInstallRequest,
  AdminPluginView,
  AdminPluginsPayload,
  MissionControlPayload,
  ProfileDraftCounts,
  SidebarCounts,
  AgentTelemetryRange,
  AgentTelemetrySummary,
  AnnotationDriftStatus,
  AnnotationKind,
  AnnotationsListResponse,
  AnnotationStatus,
  AnnotationVisibility,
  AnswerPayload,
  AtlasGraph,
  AtlasNodePatchInput,
  AtlasViewMode,
  AuthMode,
  AuthSessionState,
  CatalogFile,
  CatalogResult,
  ChatFeedbackItem,
  ChatFeedbackListPayload,
  ChatFeedbackReason,
  ChatInteractionMode,
  ChatModelOverride,
  ChatPermissionMode,
  ChatStreamDone,
  ChatStreamStart,
  CompactionCheckpoint,
  ContextPackExportResult,
  ContextPackPreviewPayload,
  ContextPackSelection,
  DetectedLocalAgent,
  DiscoverModelsResult,
  DocumentOutlineResponse,
  DocumentSlice,
  EmbeddingProtocol,
  ImportEmbeddingPolicy,
  EmbeddingTestResult,
  EmbeddingIndexStatus,
  EnrichedDocumentAnnotation,
  DefaultNotesWorkspaceInfo,
  FolderPickResult,
  HarnessSettingsPatch,
  HarnessSettingsSnapshot,
  HealthPayload,
  KnowledgeGroup,
  KnowledgeOrgPayload,
  KnowledgePartitionInfo,
  LlmProtocol,
  LlmRoutingConfig,
  LlmTestResult,
  LogEntry,
  LogLevel,
  LogQueryResult,
  LogSource,
  ManualProfileInput,
  ModelCapabilities,
  ModelRegistrySnapshot,
  PartitionRagOverrides,
  PartitionRootInfo,
  ApprovalReceipt,
  PendingApproval,
  ProfileEntry,
  ProfileEntryPatch,
  ProfileExportPayload,
  ProfileListPayload,
  ProfilePromptBudget,
  PtyPreset,
  PtySessionInfo,
  PublicEmbeddingConfig,
  PublicLlmModel,
  PublicRerankConfig,
  RagChunkingSettings,
  RagRetrievalSettings,
  RagSettingsSnapshot,
  RecallTestResponse,
  RerankTestResult,
  SessionCompactPayload,
  SessionContextStats,
  SessionDetailPayload,
  SessionListPayload,
  SessionSettings,
  StorageMaintenanceAction,
  StorageMaintenanceResult,
  StorageOverviewSnapshot,
  TraceStep,
  TraceStepStatus,
  UploadedAttachment,
  PdfPage,
  PdfSource,
  PdfSelection,
  VerifierConfirmResult,
  WorkTask,
  WorkspaceInfo,
  WorkspaceInspectPayload,
} from "./types.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: string;
  readonly receipt?: ApprovalReceipt;

  constructor(status: number, code: string, detail = "", receipt?: ApprovalReceipt) {
    super(detail ? `${status} ${code}: ${detail}` : `${status} ${code}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.receipt = receipt;
  }
}

export interface PhonePermissions {
  autoKnowledge?: boolean;
  digest?: boolean;
  profile?: boolean;
  agent?: boolean;
  upload?: boolean;
}

export interface MobileTransfer {
  id: string;
  deviceId: string;
  deviceName: string;
  folder: string;
  title: string;
  text: string;
  mode: "create" | "update";
  createdAt: number;
}

export interface MobilePairingState {
  rememberAvailable?: boolean;
  remembered?: boolean;
  starting?: boolean;
  autoStart?: boolean;
  savedHost?: string;
  savedRelay?: boolean;
  resumeError?: string;
  running: boolean;
  hosts: string[];
  relayAvailable: boolean;
  relayHost?: string;
  relayState?: "off" | "connecting" | "online" | "retrying" | "expired";
  chatTarget: string | null;
  sessionId?: string;
  origin?: string;
  invitation?: string;
  expiresAt?: number;
  qr?: { size: number; path: string };
  pending?: { id: string; name: string };
  knowledgeWorkspaces?: { id: string; name: string; writable?: boolean }[];
  transferCount?: number;
  devices: (PhonePermissions & {
    id: string; name: string; access: "read" | "append"; chat: boolean; expiresAt: number;
    confirmed?: boolean; lastSeenAt?: number; transport?: "direct" | "relay";
    knowledgeIds?: string[];
  })[];
}

export type MobileSessionAction =
  | { action: "stop" | "refresh" }
  | { action: "deny" | "revoke"; id: string }
  | { action: "resolve_upload"; id: string; allow: boolean }
  | (PhonePermissions & { action: "knowledge"; id: string; knowledgeIds: string[] })
  | (PhonePermissions & { action: "approve"; id: string; access: "read" | "append"; knowledgeIds?: string[] } &
    ({ chat: true; chatTarget: string } | { chat: false }));

export type MobilePairingAction =
  | { action: "start"; host: string; relay: boolean; remember?: boolean }
  | { action: "forget" | "stop" }
  | { action: "revoke"; id: string }
  | ({ sessionId: string } & MobileSessionAction);

export async function mobilePairing(signal: AbortSignal, action?: MobilePairingAction) {
  const path = "/api/admin/mobile-pairing";
  if (action) return requestJson<MobilePairingState>(path, {
    signal, cache: "no-store", method: "POST", body: JSON.stringify(action),
  });
  const read = () => requestJson<MobilePairingState>(path, { signal, cache: "no-store" });
  try {
    return await read();
  } catch (error) {
    // Loopback auto-login can report an existing owner without issuing the
    // session cookie required for pairing. Only bootstrap a read in this case.
    if (!(error instanceof ApiError) || error.code !== "AUTH_REQUIRED") throw error;
    const session = await requestJson<AuthSessionState>("/api/auth/session", { signal, cache: "no-store" });
    if (session.deployment_mode !== "local" || !session.authenticated || session.auth_method !== "local_auto") throw error;
    await requestJson("/api/auth/local-bootstrap", { signal, cache: "no-store" });
    return read();
  }
}

export interface SharedMobileNote {
  id: string;
  text: string;
  createdAt: string;
}

export function mobileNotes(signal: AbortSignal) {
  return requestJson<MobilePairingState & { notes?: SharedMobileNote[]; transfers?: MobileTransfer[] }>("/api/admin/mobile-pairing?notes=1", {
    signal, cache: "no-store",
  });
}

export function discoveryRequest(action?: DiscoveryAction): Promise<DiscoveryState> {
  return requestJson("/api/admin/discovery", action
    ? { method: "POST", body: JSON.stringify(action) } : {});
}

export function saveTranslationMode(mode: Extract<DiscoveryAction, { action: "translation_mode" }>["mode"]) {
  return requestJson<Pick<DiscoveryState, "translation_mode">>("/api/admin/discovery?view=translation_mode", {
    method: "POST", body: JSON.stringify({ action: "translation_mode", mode }),
  });
}

export function markEntry(action: Extract<DiscoveryAction, { action: "mark" }>) {
  return requestJson<Pick<typeof action, "id" | "mark">>("/api/admin/discovery?view=mark", {
    method: "POST", body: JSON.stringify(action),
  });
}

export function discoverySummary(): Promise<{ daily: boolean; count: number }> {
  return requestJson("/api/admin/discovery?view=summary");
}

export function loadPaperAbstract(id: string): Promise<{ summary: string }> {
  return requestJson("/api/admin/discovery", {
    method: "POST", body: JSON.stringify({ action: "abstract", id }),
  });
}

export function translationPack(action?: TranslationPackAction): Promise<TranslationPackStatus> {
  return requestJson("/api/admin/translation", action ? { method: "POST", body: JSON.stringify({ action }) } : {});
}

export function translationGlossary(edit?: TranslationGlossary): Promise<TranslationGlossary> {
  return requestJson("/api/admin/translation", {
    method: "POST", body: JSON.stringify(edit ? { action: "save_glossary", ...edit } : { action: "glossary" }),
  });
}

export async function offlineTranslate(texts: string[], signal: AbortSignal): Promise<string[]> {
  const result = await requestJson<{ texts: string[] }>("/api/admin/translation", {
    method: "POST", body: JSON.stringify({ action: "translate", texts }), signal,
  });
  return result.texts;
}

export function translateEntry(id: string, signal: AbortSignal): Promise<DiscoveryTranslation> {
  return requestJson("/api/admin/discovery", {
    method: "POST", body: JSON.stringify({ action: "translate", id }), signal,
  });
}

export function summarizeArticle(id: string, en: boolean, signal: AbortSignal): Promise<{ body: string; partial: boolean }> {
  return requestJson("/api/admin/discovery", {
    method: "POST", body: JSON.stringify({ action: "summarize", id, en }), signal,
  });
}

export const TASK_WAKE = "savalet:check-tasks";
const startsWork = /^\/api\/(?:chat\/stream|admin\/(?:agent-learning|attachments|desktop\/capture|discovery|translation|profile\/synthesize|storage\/transfer|notes\/confirm|verifier\/confirm|sessions\/[^/]+\/compact|scan|workspaces(?:\/quick-attach)?|partitions\/[^/]+\/scan))$/;

async function rawRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers ?? undefined);
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  const token = readLegacyToken();
  if (token.length > 0 && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  // Wake a visible idle indicator without exposing the request or assuming
  // that a POST succeeded. Only the owner-only snapshot establishes activity.
  if (init.method === "POST" && startsWork.test(path) && typeof window !== "undefined") {
    window.dispatchEvent(new Event(TASK_WAKE));
  }
  return fetch(path, { ...init, headers, credentials: "same-origin" });
}

async function errorInfo(response: Response): Promise<{ code: string; detail: string; receipt?: ApprovalReceipt }> {
  try {
    const payload = (await response.json()) as {
      error?: unknown;
      message?: unknown;
      detail?: unknown;
      request_id?: unknown;
      error_detail?: unknown;
      approval_receipt?: ApprovalReceipt;
    };
    const code =
      typeof payload.error === "string" && payload.error.length > 0
        ? payload.error
        : `HTTP_${response.status}`;
    const parts: string[] = [];
    if (typeof payload.message === "string" && payload.message.trim().length > 0) {
      parts.push(payload.message.trim());
    } else if (typeof payload.detail === "string" && payload.detail.trim()) {
      parts.push(payload.detail.trim().slice(0, 600));
    }
    const ed = asRecord(payload.error_detail);
    if (ed) {
      if (ed.message === "WINDOWS_LOW_INTEGRITY") {
        parts.push("Savalet 处于 Windows 低完整性环境，请退出后从普通桌面重新启动");
      }
      const stage = textOf(ed.stage);
      const syscall = textOf(ed.syscall);
      const osCode = textOf(ed.code);
      const summary = [
        stage ? `阶段=${stage}` : "",
        syscall ? `syscall=${syscall}` : "",
        osCode ? `错误码=${osCode}` : "",
      ]
        .filter(Boolean)
        .join("，");
      if (summary) parts.push(summary);
    }
    if (typeof payload.request_id === "string" && payload.request_id.trim().length > 0) {
      parts.push(`req=${payload.request_id.trim()}`);
    }
    return { code, detail: parts.join(" · "), receipt: payload.approval_receipt };
  } catch {
    /* 非 JSON 错误响应。 */
  }
  return { code: `HTTP_${response.status}`, detail: "" };
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await rawRequest(path, init);
  if (!response.ok) {
    const info = await errorInfo(response);
    throw new ApiError(response.status, info.code, info.detail, info.receipt);
  }
  return (await response.json()) as T;
}

export interface AuthBootstrap {
  mode: AuthMode;
  session: AuthSessionState | null;
}

/**
 * 读取当前鉴权状态；local 模式下自动静默换取 HttpOnly 会话 Cookie。
 * 旧服务端（404）自动进入 `legacy` 兼容模式。
 */
export async function bootstrapAuth(): Promise<AuthBootstrap> {
  let response: Response;
  try {
    response = await rawRequest("/api/auth/session", { method: "GET" });
  } catch {
    return { mode: "offline", session: null };
  }
  if (response.status === 404) return { mode: "legacy", session: null };
  if (!response.ok) return { mode: "offline", session: null };

  let session = (await response.json()) as AuthSessionState;
  if (session.deployment_mode === "local" && !session.authenticated) {
    try {
      const bootstrapped = await rawRequest("/api/auth/local-bootstrap", { method: "GET" });
      if (bootstrapped.ok) session = (await bootstrapped.json()) as AuthSessionState;
    } catch {
      /* 非直连回环或服务拒绝时保持访客身份。 */
    }
  }
  return { mode: session.deployment_mode, session };
}

export async function loginWithToken(token: string): Promise<AuthSessionState> {
  return requestJson<AuthSessionState>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
}

export async function logoutSession(): Promise<AuthSessionState> {
  return requestJson<AuthSessionState>("/api/auth/logout", {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function fetchHealth(): Promise<HealthPayload> {
  return requestJson<HealthPayload>("/health");
}

export async function fetchBackgroundTasks(signal: AbortSignal) {
  const value = await requestJson<unknown>("/api/admin/background-tasks", { signal, cache: "no-store" });
  return readBackgroundSnapshot(value);
}

export async function fetchWorkspaces(includePaths = false): Promise<WorkspaceInfo[]> {
  const payload = await requestJson<{ workspaces?: WorkspaceInfo[] }>(
    includePaths ? "/api/admin/workspaces?include_paths=1" : "/api/admin/workspaces",
  );
  return Array.isArray(payload.workspaces) ? payload.workspaces : [];
}

export interface ScanResult {
  results: { workspace_id: string; scanned_files?: number; changes_count?: number }[];
  skipped_frozen?: string[];
}

export async function setFolderActivity(workspaceId: string, field: "frozen" | "auto_update", value: boolean) {
  const result = await requestJson<{ workspace_id: string; frozen: boolean; auto_update: boolean }>(
    `/api/admin/workspaces/${encodeURIComponent(workspaceId)}/activity`,
    { method: "PATCH", body: JSON.stringify({ [field]: value }) },
  );
  if (result?.workspace_id !== workspaceId || result[field] !== value ||
      typeof result.frozen !== "boolean" || typeof result.auto_update !== "boolean") {
    throw new ApiError(502, "WORKSPACE_ACTIVITY_UNAVAILABLE");
  }
  return { frozen: result.frozen, auto_update: result.auto_update };
}

export async function scanWorkspace(workspaceId?: string): Promise<ScanResult> {
  return requestJson<ScanResult>("/api/admin/scan", {
    method: "POST",
    body: JSON.stringify({
      mode: "incremental",
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
    }),
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** 本机主人：请求服务端弹出原生文件夹选择器，返回绝对路径或取消原因。 */
export async function pickWorkspaceFolder(): Promise<FolderPickResult> {
  const payload = await requestJson<Record<string, unknown>>("/api/admin/workspaces/pick-folder", {
    method: "POST",
    body: JSON.stringify({}),
  });
  const path = textOf(payload.path ?? payload.directory ?? payload.root_path);
  const fallbackName = path.split(/[\\/]/).filter((segment) => segment.length > 0).pop() ?? "";
  return {
    path,
    name: textOf(payload.name) || fallbackName,
    cancelled: payload.cancelled === true,
    unavailable: payload.unavailable === true,
    message: textOf(payload.message),
  };
}

function normalizeWorkspace(value: unknown): WorkspaceInfo | null {
  const record = asRecord(value);
  if (!record) return null;
  const id = textOf(record.id ?? record.workspace_id);
  if (id.length === 0) return null;
  return {
    id,
    name: textOf(record.name) || id,
    visibility: textOf(record.visibility) || "owner-private",
    default_depth: textOf(record.default_depth) || undefined,
    allow_owner_write: record.allow_owner_write === true,
    is_default_notes: record.is_default_notes === true,
    ...(textOf(record.root_path ?? record.path)
      ? { root_path: textOf(record.root_path ?? record.path) }
      : {}),
  };
}

/** 切换已有工作区的受控写入权限（仅本地主人模式；公开博客与默认笔记区受服务端红线保护）。 */
export async function updateWorkspaceWritePolicy(
  workspaceId: string,
  allowOwnerWrite: boolean,
): Promise<{ workspace: WorkspaceInfo | null; workspaces: WorkspaceInfo[]; persisted: boolean }> {
  const payload = await requestJson<Record<string, unknown>>(
    `/api/admin/workspaces/${encodeURIComponent(workspaceId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ allow_owner_write: allowOwnerWrite }),
    },
  );
  const rawList = Array.isArray(payload.workspaces) ? payload.workspaces : [];
  return {
    workspace: normalizeWorkspace(payload.workspace),
    workspaces: rawList
      .map(normalizeWorkspace)
      .filter((item): item is WorkspaceInfo => item !== null),
    persisted: payload.persisted === true,
  };
}

export interface QuickAttachWorkspaceInput {
  path: string;
  name?: string;
  allow_owner_write?: boolean;
  index_into_kb?: boolean;
  create_if_missing?: boolean;
}

export interface QuickAttachWorkspaceResult {
  already_existed: boolean;
  workspace: WorkspaceInfo | null;
  partition: KnowledgePartitionInfo | null;
  workspaces: WorkspaceInfo[];
  persisted: boolean;
}

/** 桌面端受控脚本验证：人工确认后调用白名单验证器执行。 */
export async function confirmDesktopVerification(
  args: Record<string, unknown>,
): Promise<VerifierConfirmResult> {
  return requestJson<VerifierConfirmResult>("/api/admin/verifier/confirm", {
    method: "POST",
    body: JSON.stringify(args),
  });
}

/** 桌面端多标签终端坞（harness-dock）：列出活跃 PTY 会话。 */
export type TerminalDirectory = { root: string; cwd: string; name: string; folders: string[] };
export function browseTerminalDirectory(input: { workspace_id?: string; root?: string; pick?: true; parts: string[] }) {
  return requestJson<TerminalDirectory | { cancelled: true }>("/api/admin/desktop/pty/directories", {
    method: "POST", body: JSON.stringify(input),
  });
}

export async function fetchDesktopPtySessions(): Promise<PtySessionInfo[]> {
  const payload = await requestJson<{ sessions?: PtySessionInfo[] }>("/api/admin/desktop/pty/sessions");
  return Array.isArray(payload.sessions) ? payload.sessions : [];
}

/** 桌面端多标签终端坞：在指定工作区或安全目录中启动新 PTY 会话。 */
export async function spawnDesktopPtySession(input: {
  workspace_id?: string;
  cwd?: string;
  preset?: PtyPreset;
  title?: string;
  cols?: number;
  rows?: number;
}): Promise<PtySessionInfo> {
  const payload = await requestJson<{ session: PtySessionInfo }>("/api/admin/desktop/pty/sessions", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return payload.session;
}

/** 桌面端多标签终端坞：按游标增量读取 PTY 输出。 */
export interface DesktopPtyFrame {
  text: string;
  cursor: number;
  replay: boolean;
  dropped: boolean;
  alive: boolean;
  exit_code?: number | null;
}

export function openDesktopPtyStream(sessionId: string, cursor: number): WebSocket {
  return new WebSocket(`/api/admin/desktop/pty/sessions/${encodeURIComponent(sessionId)}/stream?cursor=${cursor}`);
}

/** 桌面端多标签终端坞：终止并移除指定 PTY 会话。 */
export async function killDesktopPtySession(sessionId: string): Promise<void> {
  await requestJson<{ removed?: boolean }>(
    `/api/admin/desktop/pty/sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  );
}

/** 桌面端自定义无边框窗口控制（仅 Tauri 桌面端回环宿主可用）。 */
export type UpdateMode = "manual" | "check" | "download";
export type UpdateAction = "status" | "auto" | "check" | "download" | "save" | "install" | `mode-${UpdateMode}`;
export interface UpdateState {
  version: string;
  platform?: string;
  arch?: string;
  channel?: "beta" | "stable";
  installable?: boolean;
  can_download?: boolean;
  issue?: "network" | "manifest" | "signature" | "install" | "download" | "save" | null;
  phase: "idle" | "disabled" | "checking" | "current" | "available" | "downloading" | "ready" | "saving" | "saved" | "installing" | "check_failed" | "download_failed";
  mode: UpdateMode;
  next?: string | null;
  notes?: string | null;
  received: number;
  total: number | null;
}

export async function desktopUpdate(action: UpdateAction): Promise<UpdateState> {
  return requestJson<UpdateState>("/api/admin/desktop/update/" + action, { method: "POST" });
}

export type DesktopTarget = "win-x64" | "mac-x64" | "mac-arm64" | "linux-x64" | "linux-arm64";
export type DesktopBuilds = Partial<Record<DesktopTarget, { version: string; preview: boolean }>>;

export async function fetchDesktopDownloads(): Promise<DesktopBuilds> {
  const { builds } = await requestJson<{ builds: DesktopBuilds }>("/api/admin/desktop/downloads", { method: "POST" });
  return builds;
}

export async function fetchDesktopWindowState(): Promise<{ maximized: boolean }> {
  return requestJson<{ maximized: boolean }>("/api/admin/desktop/window/state");
}

export async function minimizeDesktopWindow(): Promise<void> {
  await requestJson<{ ok?: boolean }>("/api/admin/desktop/window/minimize", { method: "POST" });
}

export async function toggleMaximizeDesktopWindow(): Promise<{ maximized: boolean }> {
  return requestJson<{ maximized: boolean }>("/api/admin/desktop/window/toggle-maximize", {
    method: "POST",
  });
}

export async function closeDesktopWindow(): Promise<void> {
  await requestJson<{ ok?: boolean }>("/api/admin/desktop/window/close", { method: "POST" });
}

export type AlertDelivery = "sent" | "popup" | "quiet" | "foreground" | "disabled" | "blocked" | "restricted" | "unavailable";
export async function requestDesktopAttention(target: "main" | "companion" | "test"): Promise<AlertDelivery> {
  const action = target === "main" ? "attention" : target === "test" ? "test-attention" : "companion-attention";
  const result = await requestJson<{ delivery?: AlertDelivery }>("/api/admin/desktop/window/" + action, { method: "POST" });
  return result.delivery ?? "unavailable";
}

/** 一步快速挂载任意安全本机文件夹并绑定为对话工作区（仅本地主人模式）。 */
export async function quickAttachWorkspace(
  input: QuickAttachWorkspaceInput,
): Promise<QuickAttachWorkspaceResult> {
  const payload = await requestJson<Record<string, unknown>>("/api/admin/workspaces/quick-attach", {
    method: "POST",
    body: JSON.stringify(input),
  });
  const rawList = Array.isArray(payload.workspaces) ? payload.workspaces : [];
  const rawPartition = asRecord(payload.partition);
  return {
    already_existed: payload.already_existed === true,
    workspace: normalizeWorkspace(payload.workspace),
    partition: rawPartition ? (rawPartition as unknown as KnowledgePartitionInfo) : null,
    workspaces: rawList
      .map(normalizeWorkspace)
      .filter((item): item is WorkspaceInfo => item !== null),
    persisted: payload.persisted === true,
  };
}

function normalizeDefaultNotesWorkspace(payload: Record<string, unknown>): DefaultNotesWorkspaceInfo {
  return {
    workspace_id: textOf(payload.workspace_id) || "ws_local_notes",
    name: textOf(payload.name) || "本地笔记库",
    path: textOf(payload.path),
    resolved_path: textOf(payload.resolved_path) || textOf(payload.path),
    default_path: textOf(payload.default_path) || "./.savalet/workspaces/local-notes",
    is_custom: payload.is_custom === true,
    exists: payload.exists === true,
    editable: payload.editable === true,
  };
}

/** 获取默认笔记产出目录配置。 */
export async function fetchDefaultNotesWorkspace(): Promise<DefaultNotesWorkspaceInfo> {
  const payload = await requestJson<Record<string, unknown>>("/api/admin/workspaces/default-notes");
  return normalizeDefaultNotesWorkspace(payload);
}

/** 更新或恢复默认笔记产出目录（仅本地主人模式）。 */
export async function updateDefaultNotesWorkspace(
  input: { path?: string; reset?: boolean; create_only?: boolean },
): Promise<DefaultNotesWorkspaceInfo & { persisted: boolean }> {
  const payload = await requestJson<Record<string, unknown>>("/api/admin/workspaces/default-notes", {
    method: "PUT",
    body: JSON.stringify(input),
  });
  return {
    ...normalizeDefaultNotesWorkspace(payload),
    persisted: payload.persisted === true,
  };
}

/** 确认前只读检查本机目录：返回文件概览、大文档预警与向量估算，但不入库、不建索引。 */
export async function inspectWorkspace(path: string): Promise<WorkspaceInspectPayload> {
  const payload = await requestJson<Record<string, unknown>>("/api/admin/workspaces/inspect", {
    method: "POST",
    body: JSON.stringify({ path }),
  });
  const rawLargeFiles = Array.isArray(payload.large_files) ? payload.large_files : [];
  const largeFiles = rawLargeFiles
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null && typeof item.rel_path === "string")
    .map((item) => ({
      rel_path: textOf(item.rel_path),
      size_bytes: numberOf(item.size_bytes) ?? 0,
      ext: textOf(item.ext),
      estimated_embed_tokens: numberOf(item.estimated_embed_tokens) ?? 0,
    }));
  return {
    path: textOf(payload.path) || path,
    suggested_name: textOf(payload.suggested_name) || path,
    already_registered: payload.already_registered === true,
    supports_on_demand: payload.supports_on_demand === true,
    estimated_files: numberOf(payload.estimated_files) ?? 0,
    count_capped: payload.count_capped === true,
    top_entries: Array.isArray(payload.top_entries)
      ? payload.top_entries.filter((item): item is string => typeof item === "string")
      : [],
    will_actions: Array.isArray(payload.will_actions)
      ? payload.will_actions.filter((item): item is string => typeof item === "string")
      : [],
    total_bytes: numberOf(payload.total_bytes) ?? 0,
    estimated_embed_tokens: numberOf(payload.estimated_embed_tokens) ?? 0,
    large_files: largeFiles,
    large_files_count: numberOf(payload.large_files_count) ?? largeFiles.length,
    large_file_threshold_mb: numberOf(payload.large_file_threshold_mb) ?? 2,
    requires_large_file_confirm: payload.requires_large_file_confirm === true,
    ...(payload.embedding_mode === "remote" || payload.embedding_mode === "local_bridge" ||
        payload.embedding_mode === "local_hash" || payload.embedding_mode === "disabled"
      ? { embedding_mode: payload.embedding_mode } : {}),
    embedding_model: textOf(payload.embedding_model),
  };
}

// ---------- 知识库分区与分组 API ----------

export async function fetchKnowledgeOrg(): Promise<KnowledgeOrgPayload> {
  const payload = await requestJson<Record<string, unknown>>("/api/admin/knowledge");
  return {
    deployment_mode: payload.deployment_mode === "server" ? "server" : "local",
    can_manage_local: payload.can_manage_local === true,
    groups: Array.isArray(payload.groups) ? (payload.groups as KnowledgeGroup[]) : [],
    partitions: Array.isArray(payload.partitions)
      ? (payload.partitions as KnowledgePartitionInfo[])
      : [],
  };
}

export async function createKnowledgeGroup(input: {
  name: string;
  description?: string;
}): Promise<KnowledgeGroup> {
  const payload = await requestJson<{ group: KnowledgeGroup }>("/api/admin/groups", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return payload.group;
}

export async function updateKnowledgeGroup(
  groupId: string,
  input: { name?: string; description?: string | null },
): Promise<KnowledgeGroup> {
  const payload = await requestJson<{ group: KnowledgeGroup }>(
    `/api/admin/groups/${encodeURIComponent(groupId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(input),
    },
  );
  return payload.group;
}

export async function deleteKnowledgeGroup(groupId: string): Promise<void> {
  await requestJson<Record<string, unknown>>(
    `/api/admin/groups/${encodeURIComponent(groupId)}`,
    { method: "DELETE" },
  );
}

export interface CreatePartitionRequest {
  path: string;
  name?: string;
  description?: string;
  group_id?: string | null;
  allow_owner_write?: boolean;
  embedding_policy?: ImportEmbeddingPolicy;
  confirm_large_file_embedding?: boolean;
}

export interface PartitionMutationResult {
  persisted?: boolean;
  partition: KnowledgePartitionInfo;
  scanned_files: number;
  changes_count: number;
  profile_compiling: boolean;
}

export async function createKnowledgePartition(
  input: CreatePartitionRequest,
): Promise<PartitionMutationResult> {
  const payload = await requestJson<Record<string, unknown>>("/api/admin/partitions", {
    method: "POST",
    body: JSON.stringify(input),
  });
  const scan = asRecord(payload.scan);
  return {
    partition: payload.partition as KnowledgePartitionInfo,
    persisted: typeof payload.persisted === "boolean" ? payload.persisted : undefined,
    scanned_files: numberOf(scan?.scanned_files) ?? 0,
    changes_count: numberOf(scan?.changes_count) ?? 0,
    profile_compiling: payload.profile_compiling === true,
  };
}

export async function updateKnowledgePartition(
  partitionId: string,
  input: {
    name?: string;
    description?: string | null;
    group_id?: string | null;
    rag_overrides?: PartitionRagOverrides | null;
  },
): Promise<KnowledgePartitionInfo> {
  const payload = await requestJson<{ partition: KnowledgePartitionInfo; index_synced?: boolean }>(
    `/api/admin/partitions/${encodeURIComponent(partitionId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(input),
    },
  );
  if (payload.index_synced === false) {
    throw new Error("分区设置已保存，但数据服务尚未确认。请检查服务并重新保存，再执行扫描。");
  }
  return payload.partition;
}

export async function deleteKnowledgePartition(partitionId: string): Promise<void> {
  await requestJson<Record<string, unknown>>(
    `/api/admin/partitions/${encodeURIComponent(partitionId)}`,
    { method: "DELETE" },
  );
}

export async function addPartitionRoot(
  partitionId: string,
  input: {
    path: string;
    name?: string;
    allow_owner_write?: boolean;
    embedding_policy?: ImportEmbeddingPolicy;
    confirm_large_file_embedding?: boolean;
  },
): Promise<PartitionMutationResult & { root: PartitionRootInfo }> {
  const payload = await requestJson<Record<string, unknown>>(
    `/api/admin/partitions/${encodeURIComponent(partitionId)}/roots`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  const scan = asRecord(payload.scan);
  return {
    partition: payload.partition as KnowledgePartitionInfo,
    root: payload.root as PartitionRootInfo,
    persisted: typeof payload.persisted === "boolean" ? payload.persisted : undefined,
    scanned_files: numberOf(scan?.scanned_files) ?? 0,
    changes_count: numberOf(scan?.changes_count) ?? 0,
    profile_compiling: payload.profile_compiling === true,
  };
}

export async function removePartitionRoot(
  partitionId: string,
  workspaceId: string,
): Promise<KnowledgePartitionInfo> {
  const payload = await requestJson<{ partition: KnowledgePartitionInfo }>(
    `/api/admin/partitions/${encodeURIComponent(partitionId)}/roots/${encodeURIComponent(workspaceId)}`,
    { method: "DELETE" },
  );
  return payload.partition;
}

export async function scanPartition(
  partitionId: string,
  mode: "incremental" | "full" = "incremental",
): Promise<ScanResult & { profile_compiling: boolean }> {
  const payload = await requestJson<Record<string, unknown>>(
    `/api/admin/partitions/${encodeURIComponent(partitionId)}/scan`,
    {
      method: "POST",
      body: JSON.stringify({ mode }),
    },
  );
  return {
    results: Array.isArray(payload.results)
      ? (payload.results as ScanResult["results"])
      : [],
    skipped_frozen: Array.isArray(payload.skipped_frozen) ? payload.skipped_frozen as string[] : [],
    profile_compiling: payload.profile_compiling === true,
  };
}

// ---------- 诊断日志查询与前端上报 API ----------

export interface AdminLogQuery {
  level?: LogLevel | "";
  source?: LogSource | "";
  q?: string;
  limit?: number;
}

export async function fetchAdminLogs(query: AdminLogQuery = {}): Promise<LogQueryResult> {
  const params = new URLSearchParams();
  if (query.level) params.set("level", query.level);
  if (query.source) params.set("source", query.source);
  if (query.q && query.q.trim().length > 0) params.set("q", query.q.trim());
  params.set("limit", String(query.limit ?? 150));
  const payload = await requestJson<Record<string, unknown>>(`/api/admin/logs?${params.toString()}`);
  return {
    entries: Array.isArray(payload.entries) ? (payload.entries as LogEntry[]) : [],
    total: numberOf(payload.total) ?? 0,
    log_file: typeof payload.log_file === "string" ? payload.log_file : null,
  };
}

export async function reportClientLog(input: {
  level?: LogLevel;
  event: string;
  message: string;
  meta?: Record<string, unknown>;
}): Promise<void> {
  try {
    await requestJson<Record<string, unknown>>("/api/admin/logs/client", {
      method: "POST",
      body: JSON.stringify(input),
    });
  } catch {
    // 前端上报失败绝不影响交互流程。
  }
}

export interface CatalogQuery {
  workspace_id?: string;
  partition_id?: string;
  path?: string;
  index_state?: string;
  limit?: number;
  offset?: number;
}

function normalizeCatalogFile(value: unknown): CatalogFile | null {
  const record = asRecord(value);
  if (!record) return null;
  const docId = textOf(record.doc_id);
  const relPath = textOf(record.rel_path);
  if (docId.length === 0 && relPath.length === 0) return null;
  return {
    file_id: textOf(record.file_id) || undefined,
    doc_id: docId,
    workspace_id: textOf(record.workspace_id),
    rel_path: relPath,
    mime: textOf(record.mime) || undefined,
    size_bytes: numberOf(record.size_bytes),
    processing_depth: textOf(record.processing_depth) || undefined,
    visibility: textOf(record.visibility) || undefined,
    index_state: textOf(record.index_state ?? record.status) || "unknown",
    source_updated_at: textOf(record.source_updated_at) || null,
    indexed_at: textOf(record.indexed_at) || null,
    error_message: textOf(record.error_message) || null,
  };
}

export async function setCatalogExcluded(file: CatalogFile, excluded: boolean): Promise<{ excluded: boolean; in_catalog: boolean }> {
  const { workspace_id, file_id, doc_id, rel_path } = file;
  return requestJson("/api/admin/catalog/exclusion", {
    method: "POST", body: JSON.stringify({ workspace_id, file_id, doc_id, rel_path, excluded }),
  });
}

/** 读取已入 RAG 知识库的文件清单。 */
export async function fetchCatalog(query: CatalogQuery = {}, signal?: AbortSignal): Promise<CatalogResult> {
  const params = new URLSearchParams();
  if (query.workspace_id) params.set("workspace_id", query.workspace_id);
  if (query.partition_id) params.set("partition_id", query.partition_id);
  if (query.path) {
    params.set("q", query.path);
    // 兼容旧版控制面使用 path / path_prefix 命名的实现。
    params.set("path", query.path);
    params.set("path_prefix", query.path);
  }
  if (query.index_state) {
    params.set("index_state", query.index_state);
    // 兼容旧版控制面使用 status 命名的实现。
    params.set("status", query.index_state);
  }
  params.set("limit", String(query.limit ?? 200));
  params.set("offset", String(query.offset ?? 0));
  const payload = await requestJson<Record<string, unknown>>(`/api/admin/catalog?${params.toString()}`, { signal });
  const rawFiles = Array.isArray(payload.files) ? payload.files : [];
  const files = rawFiles
    .map(normalizeCatalogFile)
    .filter((file): file is CatalogFile => file !== null);
  const stats = asRecord(payload.stats);
  const total =
    numberOf(payload.total) ??
    numberOf(stats?.total_files) ??
    numberOf(stats?.total) ??
    files.length;
  return { files, total };
}

export interface DocumentQuery {
  doc_id: string;
  start_line?: number;
  end_line?: number;
  cursor?: string;
}

/** 读取文档切片；`next_cursor` 用于继续向后翻页。 */
export async function fetchDocumentSlice(query: DocumentQuery, signal?: AbortSignal): Promise<DocumentSlice> {
  const params = new URLSearchParams();
  params.set("doc_id", query.doc_id);
  params.set("start_line", String(query.start_line ?? 1));
  params.set("end_line", String(query.end_line ?? 120));
  if (query.cursor) params.set("cursor", query.cursor);
  const payload = await requestJson<Record<string, unknown>>(`/api/admin/document?${params.toString()}`, { signal });
  const evidence = asRecord(payload.evidence);
  const locator = asRecord(evidence?.locator);
  const startLine =
    numberOf(payload.start_line) ??
    numberOf(locator?.start_line) ??
    query.start_line ??
    1;
  const text = textOf(payload.text ?? payload.content ?? evidence?.text);
  const lines = text.length === 0 ? 0 : text.split("\n").length;
  const endLine =
    numberOf(payload.end_line) ??
    numberOf(locator?.end_line) ??
    (lines > 0 ? startLine + lines - 1 : startLine);
  const rawCursor = payload.next_cursor ?? evidence?.next_cursor;
  const nextCursor =
    typeof rawCursor === "string"
      ? rawCursor
      : typeof rawCursor === "number" && Number.isFinite(rawCursor)
        ? String(rawCursor)
        : undefined;
  return {
    doc_id: textOf(payload.doc_id ?? evidence?.doc_id) || query.doc_id,
    content_version: textOf(evidence?.content_version) || undefined,
    text,
    start_line: startLine,
    end_line: endLine,
    ...(nextCursor ? { next_cursor: nextCursor } : {}),
    truncated: payload.truncated === true,
    title: textOf(payload.title ?? locator?.title) || undefined,
    rel_path: textOf(payload.rel_path ?? locator?.path) || undefined,
    workspace_id: textOf(payload.workspace_id ?? locator?.workspace_id) || undefined,
  };
}

export type AddProfileInput = ManualProfileInput;

export async function profileScenarios(change?: ScenarioChange): Promise<ProfileScenario[]> {
  const payload = await requestJson<{ scenarios: ProfileScenario[] }>("/api/admin/profile/scenarios", change
    ? { method: "POST", body: JSON.stringify(change) } : {});
  return payload.scenarios;
}

/** 主人手动新增一条显式偏好条目（`key` 可选，由服务端自动生成）。 */
export async function addProfileEntry(input: AddProfileInput): Promise<ProfileEntry | null> {
  const payload = await requestJson<{ entry?: ProfileEntry }>("/api/admin/profile", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return payload.entry ?? null;
}

/** 读取完整画像清单及提示词注入预算元数据。 */
export async function fetchProfileSnapshot(
  status?: string,
  scope?: string,
): Promise<ProfileListPayload> {
  const query = new URLSearchParams();
  if (status) query.set("status", status);
  if (scope) query.set("scope", scope);
  const suffix = query.toString();
  const payload = await requestJson<{
    entries?: ProfileEntry[];
    active_count?: number;
    draft_count?: number;
    rejected_count?: number;
    prompt_budget?: ProfilePromptBudget;
  }>(`/api/admin/profile${suffix ? `?${suffix}` : ""}`);
  return {
    entries: Array.isArray(payload.entries) ? payload.entries : [],
    ...(typeof payload.active_count === "number" ? { active_count: payload.active_count } : {}),
    ...(typeof payload.draft_count === "number" ? { draft_count: payload.draft_count } : {}),
    ...(typeof payload.rejected_count === "number"
      ? { rejected_count: payload.rejected_count }
      : {}),
    ...(payload.prompt_budget ? { prompt_budget: payload.prompt_budget } : {}),
  };
}

/** 原地编辑画像条目（内容、标题、分类、作用域、置顶或提升为手动固定）。 */
export async function updateProfileEntry(
  entryId: string,
  patch: ProfileEntryPatch,
): Promise<ProfileEntry | null> {
  const payload = await requestJson<{ entry?: ProfileEntry }>(
    `/api/admin/profile/${encodeURIComponent(entryId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
  return payload.entry ?? null;
}

/** 从「已忽略记录」恢复条目并清除抑制墓碑。 */
export async function restoreProfileEntry(
  entryId: string,
  targetStatus: "active" | "draft" = "draft",
): Promise<ProfileEntry | null> {
  const payload = await requestJson<{ entry?: ProfileEntry }>("/api/admin/profile/restore", {
    method: "POST",
    body: JSON.stringify({ entry_id: entryId, target_status: targetStatus }),
  });
  return payload.entry ?? null;
}

export async function reviewProfile(
  entryId: string,
  action: "confirm" | "reject",
): Promise<void> {
  await requestJson<{ entry: ProfileEntry }>(`/api/admin/profile/${action}`, {
    method: "POST",
    body: JSON.stringify({ entry_id: entryId }),
  });
}

export async function reviewProfileBatch(
  entryIds: string[],
  action: "confirm" | "reject",
): Promise<{ updated: ProfileEntry[]; entries: ProfileEntry[] }> {
  return requestJson<{ updated: ProfileEntry[]; entries: ProfileEntry[] }>(
    "/api/admin/profile/review-batch",
    {
      method: "POST",
      body: JSON.stringify({ entry_ids: entryIds, action }),
    },
  );
}

export async function synthesizeProfileFromKnowledge(
  mode: "programmatic" | "hybrid" = "programmatic",
): Promise<{
  created: ProfileEntry[];
  entries: ProfileEntry[];
  scanned_workspaces: number;
  scanned_files?: number;
  scanned_sessions?: number;
  mode?: "programmatic" | "hybrid";
}> {
  return requestJson<{
    created: ProfileEntry[];
    entries: ProfileEntry[];
    scanned_workspaces: number;
    scanned_files?: number;
    scanned_sessions?: number;
    mode?: "programmatic" | "hybrid";
  }>("/api/admin/profile/synthesize", {
    method: "POST",
    body: JSON.stringify({ mode }),
  });
}

export async function deleteProfileEntry(
  entryId: string,
  options?: { purgeTombstone?: boolean },
): Promise<void> {
  const suffix = options?.purgeTombstone ? "?purge_tombstone=1" : "";
  await requestJson<{ deleted: boolean }>(
    `/api/admin/profile/${encodeURIComponent(entryId)}${suffix}`,
    {
      method: "DELETE",
    },
  );
}

export async function exportProfile(
  scope: string,
  includeDrafts: boolean,
): Promise<ProfileExportPayload> {
  const query = new URLSearchParams();
  if (scope.trim().length > 0) query.set("scope", scope.trim());
  query.set("include_drafts", includeDrafts ? "true" : "false");
  return requestJson<ProfileExportPayload>(`/api/admin/profile/export?${query.toString()}`);
}

export interface NoteConfirmInput {
  source?: "companion";
  approval_id?: string;
  workspace_id?: unknown;
  rel_path?: unknown;
  content?: unknown;
  mode?: unknown;
  scope?: unknown;
  target_text?: unknown;
  replacement_text?: unknown;
  diff_preview?: unknown;
  reason?: unknown;
}

export interface NoteConfirmResult {
  approval_receipt?: ApprovalReceipt;
  status?: string;
  rel_path?: string;
  bytes_written?: number;
  backup_path?: string;
}

export async function cancelApproval(id: string): Promise<ApprovalReceipt> {
  const result = await requestJson<{ approval_receipt: ApprovalReceipt }>("/api/admin/approvals/cancel", {
    method: "POST", body: JSON.stringify({ approval_id: id }),
  });
  return result.approval_receipt;
}

export async function confirmNote(input: NoteConfirmInput): Promise<NoteConfirmResult> {
  const target = {
    workspace_id: typeof input.workspace_id === "string" ? input.workspace_id : "",
    rel_path: typeof input.rel_path === "string" ? input.rel_path : "",
  };
  const approvalId = typeof input.approval_id === "string" && input.approval_id.trim().length > 0
    ? { approval_id: input.approval_id.trim() }
    : {};
  return requestJson<NoteConfirmResult>("/api/admin/notes/confirm", {
    method: "POST",
    body: JSON.stringify(input.mode === "patch" || typeof input.target_text === "string"
      ? {
          ...target,
          ...approvalId,
          mode: "patch",
          scope: input.scope,
          target_text: input.target_text,
          replacement_text: input.replacement_text,
          diff_preview: input.diff_preview,
          reason: input.reason,
        }
      : {
          ...target,
          ...approvalId,
          ...(typeof input.scope === "string" && input.scope.length > 0 ? { scope: input.scope } : {}),
          content: typeof input.content === "string" ? input.content : "",
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.source === "companion" ? { source: input.source } : {}),
        }),
  });
}

// ---------- 会话持久化与上下文压缩 API（仅主人） ----------

export async function fetchSessions(options?: {
  archived?: boolean;
  include_archived?: boolean;
}): Promise<SessionListPayload> {
  const qs = new URLSearchParams();
  if (options?.archived) qs.set("archived", "1");
  else if (options?.include_archived) qs.set("include_archived", "1");
  const query = qs.toString();
  const payload = await requestJson<Record<string, unknown>>(
    query ? `/api/admin/sessions?${query}` : "/api/admin/sessions",
  );
  const settings = asRecord(payload.settings);
  return {
    sessions: Array.isArray(payload.sessions) ? (payload.sessions as SessionListPayload["sessions"]) : [],
    settings: {
      auto_compact_tokens: numberOf(settings?.auto_compact_tokens) ?? 64_000,
      default_partition_id:
        typeof settings?.default_partition_id === "string" &&
        settings.default_partition_id.trim().length > 0
          ? settings.default_partition_id.trim()
          : null,
    },
    presets: Array.isArray(payload.presets)
      ? (payload.presets as number[]).filter((v) => typeof v === "number" && Number.isFinite(v))
      : [32_000, 48_000, 64_000, 96_000, 128_000],
  };
}

export async function fetchSessionDetail(sessionId: string): Promise<SessionDetailPayload> {
  return requestJson<SessionDetailPayload>(
    `/api/admin/sessions/${encodeURIComponent(sessionId)}`,
  );
}

export async function updatePersistedSession(
  sessionId: string,
  patch: {
    title?: string;
    partition_id?: string | null;
    auto_compact_tokens?: number | null;
    archived?: boolean;
  },
): Promise<SessionDetailPayload> {
  return requestJson<SessionDetailPayload>(
    `/api/admin/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export async function deletePersistedSession(sessionId: string): Promise<void> {
  await requestJson<Record<string, unknown>>(
    `/api/admin/sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  );
}

export async function compactPersistedSession(sessionId: string): Promise<SessionCompactPayload> {
  return requestJson<SessionCompactPayload>(
    `/api/admin/sessions/${encodeURIComponent(sessionId)}/compact`,
    { method: "POST" },
  );
}

export async function exportPersistedSession(
  sessionId: string,
): Promise<{ filename: string; markdown: string }> {
  return requestJson<{ filename: string; markdown: string }>(
    `/api/admin/sessions/${encodeURIComponent(sessionId)}/export`,
  );
}

export async function updateSessionSettings(
  patchOrTokens:
    | number
    | { auto_compact_tokens?: number; default_partition_id?: string | null },
): Promise<{ settings: SessionSettings; presets: number[] }> {
  const body =
    typeof patchOrTokens === "number"
      ? { auto_compact_tokens: patchOrTokens }
      : patchOrTokens;
  return requestJson<{ settings: SessionSettings; presets: number[] }>(
    "/api/admin/sessions/settings",
    {
      method: "PATCH",
      body: JSON.stringify(body),
    },
  );
}

interface ExtensionBase { id: string; enabled: boolean; name: string }
export type StandaloneExtension = ExtensionBase & (
  | { kind: "skill"; description: string; references: string[]; body?: string; files?: Record<string, string> }
  | { kind: "mcp"; url: string; readers: Array<{ name: string; description: string; field: string | null }> }
);
export interface VendorTool {
  name: string;
  description: string;
  field: string | null;
  numeric_fields?: string[];
  required_fields?: string[];
}
export interface VendorPlugin extends ExtensionBase {
  kind: "vendor";
  package_id: string;
  folder: string;
  version: string;
  format: "savalet" | "pi" | "dsh" | "skills";
  description: string;
  resources: Array<{
    kind: "skill" | "prompt"; name: string; description: string; references: string[];
    body?: string; files?: Record<string, string>;
  }>;
  warnings: string[];
  replaces?: string;
  runtime?: {
    entry: string;
    hash: string;
    tools: VendorTool[];
  };
}
export interface VendorScan {
  candidates: Array<{
    id: string;
    format: "dsh" | "pi";
    name: string;
    location: string;
    skills: boolean;
    entry?: string;
    reason?: string;
  }>;
  skipped: number;
  truncated: boolean;
}
export interface DshConnection extends ExtensionBase {
  kind: "dsh";
  name: "DSH";
  provider: "dsh-knowledge";
  scope?: "all" | "selected";
  base_count?: number;
  version: string;
  tool: "knowledge_search";
  port: number;
  fingerprint: string;
  replaces?: string;
}
export type DshHit = { title: string; excerpt: string };
export type LocalExtension = StandaloneExtension | VendorPlugin | DshConnection;
export type ExtensionAction =
  | { action: "preview_dsh"; pair: string; replace?: string }
  | { action: "test_dsh"; id: string; query: string }
  | { action: "scan_plugins" }
  | { action: "preview_candidate" | "preview_runtime"; id: string; replace?: string }
  | { action: "preview_runtime"; format: "dsh" | "pi"; folder: string; entry: string; source: string; replace?: string }
  | { action: "test_runtime"; id: string; tool: string; query?: string }
  | { action: "preview_vendor"; folder: string; files: Record<string, string>; replace?: string }
  | { action: "preview_skill"; markdown: string; references: Record<string, string> }
  | { action: "discover"; name: string; url: string }
  | { action: "grant"; id: string; confirm: true; tools?: string[] }
  | { action: "show" | "remove"; id: string }
  | { action: "toggle"; id: string; enabled: boolean };

export function localExtensions(action?: ExtensionAction, signal?: AbortSignal):
    Promise<{ entries: LocalExtension[]; preview?: LocalExtension; scan?: VendorScan; test?: { text: string } | { hits: DshHit[] } }> {
  return requestJson("/api/admin/extensions", action ? { method: "POST", body: JSON.stringify(action), signal } : { signal });
}

export function fetchAdminPlugins(signal?: AbortSignal): Promise<AdminPluginsPayload> {
  return requestJson("/api/admin/plugins", { signal });
}

export function patchAdminPlugin(
  pluginId: string,
  patch: { installed?: boolean; enabled?: boolean; settings?: Record<string, unknown> },
): Promise<{ plugin: AdminPluginView; plugins: AdminPluginView[] }> {
  return requestJson(`/api/admin/plugins/${encodeURIComponent(pluginId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function fetchMissionControl(signal?: AbortSignal): Promise<MissionControlPayload> {
  return requestJson("/api/admin/mission-control", { signal });
}

export function fetchSidebarCounts(signal?: AbortSignal): Promise<SidebarCounts> {
  return requestJson("/api/admin/mission-control/counts", { signal });
}

export function fetchProfileDraftCounts(signal?: AbortSignal): Promise<ProfileDraftCounts> {
  return requestJson("/api/admin/mission-control/counts?profile_only=1", { signal });
}

export async function fetchAgentTelemetry(
  range: AgentTelemetryRange = "7d",
): Promise<AgentTelemetrySummary> {
  const params = new URLSearchParams();
  params.set("range", range);
  return requestJson<AgentTelemetrySummary>(`/api/admin/telemetry/agents?${params.toString()}`);
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function previewDesktopFile(file: File, signal?: AbortSignal): Promise<DesktopCapture> {
  if (file.size > 16 * 1024 * 1024) throw new ApiError(413, "ATTACHMENT_TOO_LARGE");
  return requestJson<DesktopCapture>("/api/admin/desktop/capture", {
    method: "POST",
    signal,
    body: JSON.stringify({
      file_name: file.name, mime: file.type, content_base64: arrayBufferToBase64(await file.arrayBuffer()),
    }),
  });
}

export function desktopShell(command: DesktopShellRequest): Promise<DesktopShellState> {
  return requestJson<DesktopShellState>("/api/admin/desktop/shell", {
    method: "POST", body: JSON.stringify(command),
  });
}

export async function uploadAttachment(file: File): Promise<UploadedAttachment> {
  const buffer = await file.arrayBuffer();
  const contentBase64 = arrayBufferToBase64(buffer);
  const data = await requestJson<{ attachment: UploadedAttachment }>("/api/admin/attachments", {
    method: "POST",
    body: JSON.stringify({
      file_name: file.name,
      mime: file.type || "application/octet-stream",
      content_base64: contentBase64,
    }),
  });
  return data.attachment;
}

export function readPdfPage(source: PdfSource, signal: AbortSignal, ocr: boolean) {
  const query = new URLSearchParams(source.figure ? { figure: source.figure }
    : source.line ? { line: String(source.line) } : { page: String(source.page ?? 1) });
  if (ocr) query.set("ocr", "1");
  if ("attachment_id" in source) {
    return requestJson<PdfPage>(`/api/admin/attachments/${encodeURIComponent(source.attachment_id)}/pdf?${query}`, { signal });
  }
  query.set("workspace_id", source.workspace_id);
  if (source.doc_id) query.set("doc_id", source.doc_id);
  else query.set("path", source.path);
  return requestJson<PdfPage>(`/api/admin/workspace-pdf?${query}`, { signal });
}

export async function attachWorkspacePdf(source: PdfSource, hash: string) {
  if (!("workspace_id" in source)) throw new ApiError(400, "ORIGINAL_UNAVAILABLE");
  const data = await requestJson<{ attachment: UploadedAttachment }>("/api/admin/workspace-pdf", {
    method: "POST", body: JSON.stringify({ workspace_id: source.workspace_id, content_hash: hash,
      ...(source.doc_id ? { doc_id: source.doc_id } : { path: source.path }) }),
  });
  return data.attachment;
}

export async function deleteAttachment(attachmentId: string): Promise<void> {
  await requestJson<Record<string, unknown>>(
    `/api/admin/attachments/${encodeURIComponent(attachmentId)}`,
    { method: "DELETE" },
  );
}

export function listWorkTasks(session: string) {
  return requestJson<{ tasks: WorkTask[] }>("/api/admin/work-tasks?session_id=" + encodeURIComponent(session));
}

export function rollbackWorkTask({ session_id, id }: WorkTask) {
  return requestJson<{ task: WorkTask }>("/api/admin/work-tasks/rollback", {
    method: "POST", body: JSON.stringify({ session_id, id }),
  });
}

export interface ChatRequestBody {
  work_task_id?: string;
  work_task_revision?: string;
  message: string;
  session_id: string;
  page_url: string;
  workspace_id?: string;
  partition_id?: string | null;
  model_override?: ChatModelOverride | string;
  interaction_mode?: ChatInteractionMode;
  permission_mode?: ChatPermissionMode;
  strict_grounding?: boolean;
  attachment_ids?: string[];
  pdf_selections?: (PdfSelection & { attachment_id: string })[];
}

export interface RouteTracePayload {
  route: string;
  reason: string;
  model_tier: string;
}

export interface ThinkingDonePayload {
  text: string;
  duration_ms: number;
}

export interface CompactionEventPayload {
  checkpoint: CompactionCheckpoint;
  stats: SessionContextStats;
}

export interface ChatStreamHandlers {
  onStart?: (payload: ChatStreamStart) => void;
  onDelta?: (text: string) => void;
  onApproval?: (approval: PendingApproval) => void;
  onDone?: (done: ChatStreamDone) => void;
  onError?: (reasonCode: string) => void;
  /** 自动触发上下文检查点压缩时通知前端即时更新指示器与分割线。 */
  onCompacted?: (payload: CompactionEventPayload) => void;
  /** 五类路由决策；用于在消息卡片中展示路由角标与原因。 */
  onRoute?: (payload: RouteTracePayload) => void;
  /** 思考过程流式分片。 */
  onThinkingDelta?: (text: string) => void;
  /** 思考过程结束，携带完整文本与服务端耗时。 */
  onThinkingDone?: (payload: ThinkingDonePayload) => void;
  /** 单个工具调用开始。 */
  onToolStart?: (step: TraceStep) => void;
  /** 单个工具调用结束；按 `call_id` 更新同一步骤。 */
  onToolEnd?: (step: TraceStep) => void;
}

const TOOL_STATUSES: readonly TraceStepStatus[] = [
  "success",
  "denied",
  "failed",
  "pending_approval",
  "cancelled",
];

export interface StreamOutcome {
  aborted: boolean;
  interrupted?: boolean;
}

function toolStepFromPayload(payload: unknown, fallbackStatus: TraceStepStatus): TraceStep | null {
  const record = asRecord(payload);
  if (!record) return null;
  const callId = textOf(record.call_id);
  if (callId.length === 0) return null;
  const status = textOf(record.status);
  const normalizedStatus =
    fallbackStatus === "running"
      ? "running"
      : (TOOL_STATUSES.find((candidate) => candidate === status) ?? "failed");
  return {
    call_id: callId,
    tool_name: textOf(record.tool_name) || "tool",
    label: textOf(record.label) || textOf(record.tool_name) || "工具调用",
    summary: textOf(record.summary),
    status: normalizedStatus,
    ...(numberOf(record.duration_ms) !== undefined
      ? { duration_ms: numberOf(record.duration_ms) }
      : {}),
    ...(textOf(record.result_summary) ? { result_summary: textOf(record.result_summary) } : {}),
    ...(textOf(record.preview) ? { preview: textOf(record.preview) } : {}),
  };
}

/** 解析单个 SSE 事件块；导出以便单元测试覆盖思考/工具事件映射。 */
export function dispatchSseBlock(block: string, handlers: ChatStreamHandlers): void {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  if (dataLines.length === 0) return;

  let payload: unknown;
  try {
    payload = JSON.parse(dataLines.join("\n"));
  } catch {
    return;
  }
  const record = asRecord(payload);

  if (event === "start") {
    handlers.onStart?.(payload as ChatStreamStart);
  } else if (event === "delta" || event === "text_delta") {
    const text = record?.text;
    if (typeof text === "string") handlers.onDelta?.(text);
  } else if (event === "approval") {
    handlers.onApproval?.(payload as PendingApproval);
  } else if (event === "route") {
    const route = textOf(record?.route);
    if (route.length === 0) return;
    handlers.onRoute?.({
      route,
      reason: textOf(record?.reason),
      model_tier: textOf(record?.model_tier),
    });
  } else if (event === "thinking_delta") {
    const text = textOf(record?.text);
    if (text.length > 0) handlers.onThinkingDelta?.(text);
  } else if (event === "thinking_done") {
    handlers.onThinkingDone?.({
      text: textOf(record?.text),
      duration_ms: numberOf(record?.duration_ms) ?? 0,
    });
  } else if (event === "tool_start") {
    const step = toolStepFromPayload(payload, "running");
    if (step) handlers.onToolStart?.(step);
  } else if (event === "tool_end") {
    const step = toolStepFromPayload(payload, "failed");
    if (step) handlers.onToolEnd?.(step);
  } else if (event === "compacted") {
    if (record?.checkpoint && record?.stats) {
      handlers.onCompacted?.(payload as CompactionEventPayload);
    }
  } else if (event === "done") {
    handlers.onDone?.(payload as ChatStreamDone);
  } else if (event === "error") {
    const reason = record?.reason_code;
    handlers.onError?.(typeof reason === "string" ? reason : "INTERNAL_ERROR");
  }
}

/** 通过 SSE 发送对话请求；调用方用 AbortController 实现“停止生成”。 */
export async function streamChat(
  body: ChatRequestBody,
  handlers: ChatStreamHandlers,
  signal: AbortSignal,
  audience: "owner" | "public" = "owner",
): Promise<StreamOutcome> {
  const response = await rawRequest(audience === "public" ? "/api/public/chat/stream" : "/api/chat/stream", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const info = await errorInfo(response);
    throw new ApiError(response.status, info.code, info.detail);
  }
  if (!response.body) throw new ApiError(502, "STREAM_UNAVAILABLE");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawTerminal = false;
  const trackedHandlers: ChatStreamHandlers = {
    ...handlers,
    onDone: (payload) => {
      sawTerminal = true;
      handlers.onDone?.(payload);
    },
    onError: (reason) => {
      sawTerminal = true;
      handlers.onError?.(reason);
    },
  };

  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        dispatchSseBlock(buffer.slice(0, boundary), trackedHandlers);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) dispatchSseBlock(buffer, trackedHandlers);
    return { aborted: false, interrupted: !sawTerminal };
  } catch (error) {
    if (signal.aborted) return { aborted: true };
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export type { AnswerPayload };

// ---------- 多协议模型配置、连通性验证与智能路由 API ----------

export async function fetchModelRegistry(): Promise<ModelRegistrySnapshot> {
  return requestJson<ModelRegistrySnapshot>("/api/admin/models");
}

export interface TestLlmPayload {
  provider_id?: string;
  protocol: LlmProtocol;
  base_url: string;
  api_key?: string;
  model_id: string;
}

export async function testLlmModel(payload: TestLlmPayload): Promise<LlmTestResult> {
  return requestJson<LlmTestResult>("/api/admin/models/llm/test", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export interface DiscoverModelsPayload {
  kind?: "llm" | "embedding" | "rerank";
  provider_id?: string;
  protocol: LlmProtocol;
  base_url: string;
  api_key?: string;
}

export async function discoverProviderModels(
  payload: DiscoverModelsPayload,
  signal?: AbortSignal,
): Promise<DiscoverModelsResult> {
  return requestJson<DiscoverModelsResult>("/api/admin/models/discover", {
    ...(signal ? { signal } : {}),
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export interface SaveLlmModelPayload {
  id?: string;
  provider_id?: string;
  provider_name: string;
  protocol: LlmProtocol;
  base_url: string;
  api_key?: string;
  model_id: string;
  display_name?: string;
  capabilities?: Partial<ModelCapabilities>;
  favorite?: boolean;
  test_token?: string;
}

export async function saveLlmModel(
  payload: SaveLlmModelPayload,
): Promise<{ model: PublicLlmModel; registry: ModelRegistrySnapshot }> {
  return requestJson<{ model: PublicLlmModel; registry: ModelRegistrySnapshot }>(
    "/api/admin/models/llm",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export async function patchLlmModel(
  id: string,
  patch: { display_name?: string; favorite?: boolean; capabilities?: Partial<ModelCapabilities> },
): Promise<{ model: PublicLlmModel; registry: ModelRegistrySnapshot }> {
  return requestJson<{ model: PublicLlmModel; registry: ModelRegistrySnapshot }>(
    `/api/admin/models/llm/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export async function deleteLlmModel(
  id: string,
): Promise<{ deleted: boolean; registry: ModelRegistrySnapshot }> {
  return requestJson<{ deleted: boolean; registry: ModelRegistrySnapshot }>(
    `/api/admin/models/llm/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export async function updateModelRouting(
  patch: Partial<LlmRoutingConfig> & { expected_background_revision?: string },
): Promise<{ routing: LlmRoutingConfig; registry: ModelRegistrySnapshot }> {
  return requestJson<{ routing: LlmRoutingConfig; registry: ModelRegistrySnapshot }>(
    "/api/admin/models/routing",
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export interface TestEmbeddingPayload {
  protocol: EmbeddingProtocol;
  mark_weights_changed?: true;
  expected_weights_revision?: string | null;
  base_url?: string;
  api_key?: string;
  model_id?: string;
  dimensions?: number;
}

export async function testEmbeddingModel(
  payload: TestEmbeddingPayload,
): Promise<EmbeddingTestResult> {
  return requestJson<EmbeddingTestResult>("/api/admin/models/embedding/test", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export interface SaveEmbeddingPayload extends TestEmbeddingPayload {
  provider_name?: string;
  test_token?: string;
  weights_revision?: string;
}

export interface LocalModels {
  service: "ready" | "stopped" | "not_found" | "unavailable";
  version?: string;
  models: Array<{ name: string; kind: "embedding" | "chat"; installed: boolean; loaded: boolean; download_bytes: number }>;
  job?: {
    id: string; action: "start" | "pull" | "load"; model?: string;
    state: "running" | "succeeded" | "failed" | "cancelled";
    phase: "starting" | "pulling" | "verifying" | "loading" | "done";
    completed?: number; total?: number; error?: string;
  };
}

export interface SetupSettings {
  registry: ModelRegistrySnapshot;
  harness: HarnessSettingsSnapshot;
  rag: RagSettingsSnapshot;
}

export interface SetupPreview extends SetupSettings {
  remote_ids: string[];
  text_only_core?: boolean;
  hardware?: { memory_mib: number; vram_mib: number | null; unified: boolean };
  recommended?: string;
  runtime?: LocalModels;
  main_id?: string;
  revision: string;
  can_undo: boolean;
  review_usage?: { tokens: number; requests: number };
  background_usage: { calls: number; tokens: number; nonlocal: number };
}

export async function inspectSetup(signal: AbortSignal, local = false) {
  const inspect = () => requestJson<SetupPreview>(local ? "/api/admin/setup" : "/api/admin/setup?mode=api", { signal, cache: "no-store" });
  try { return await inspect(); } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "AUTH_REQUIRED") throw error;
    await requestJson("/api/auth/local-bootstrap", { signal });
    return inspect();
  }
}

export function manageOllama(signal: AbortSignal, action?: { action: "start" } |
    { action: "pull" | "load"; model: string } | { action: "cancel"; job_id: string }) {
  return requestJson<LocalModels>("/api/admin/ollama",
    { signal, cache: "no-store", ...(action && { method: "POST", body: JSON.stringify(action) }) });
}

export function saveSetup(signal: AbortSignal, input: { action: "undo"; revision: string } |
    { action: "apply"; revision: string; mode: "api"; fast_id: string; main_id: string; background: boolean } |
    { action: "apply"; revision: string; chat: string; mode: "local" | "balanced"; include_embedding: boolean; main_id?: string }) {
  return requestJson<SetupSettings & { applied: boolean }>("/api/admin/setup",
    { method: "POST", signal, body: JSON.stringify(input) });
}

export async function getEmbeddingStatus(signal: AbortSignal): Promise<EmbeddingIndexStatus> {
  return requestJson<EmbeddingIndexStatus>("/api/admin/models/embedding/status", { signal, cache: "no-store" });
}

interface SavedEmbedding {
  embedding: PublicEmbeddingConfig;
  registry: ModelRegistrySnapshot;
  applied?: boolean;
  changed?: boolean;
}

export async function saveEmbeddingModel(payload: SaveEmbeddingPayload): Promise<SavedEmbedding> {
  return requestJson<SavedEmbedding>(
    "/api/admin/models/embedding",
    {
      method: "PUT",
      body: JSON.stringify(payload),
    },
  );
}

export interface TestRerankPayload {
  base_url: string;
  api_key?: string;
  model_id: string;
}

export async function testRerankModel(payload: TestRerankPayload): Promise<RerankTestResult> {
  return requestJson<RerankTestResult>("/api/admin/models/rerank/test", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export interface SaveRerankPayload {
  enabled?: boolean;
  provider_name?: string;
  base_url?: string;
  api_key?: string;
  model_id?: string;
  test_token?: string;
}

export async function saveRerankModel(
  payload: SaveRerankPayload,
): Promise<{ rerank: PublicRerankConfig; registry: ModelRegistrySnapshot }> {
  return requestJson<{ rerank: PublicRerankConfig; registry: ModelRegistrySnapshot }>(
    "/api/admin/models/rerank",
    {
      method: "PUT",
      body: JSON.stringify(payload),
    },
  );
}

export async function clearRerankModel(): Promise<{
  rerank: PublicRerankConfig;
  registry: ModelRegistrySnapshot;
}> {
  return requestJson<{ rerank: PublicRerankConfig; registry: ModelRegistrySnapshot }>(
    "/api/admin/models/rerank",
    { method: "DELETE" },
  );
}

// ---------- RAG 检索/分块/文档解析设置与召回测试 API（仅主人） ----------

export async function fetchRagSettings(): Promise<RagSettingsSnapshot> {
  return requestJson<RagSettingsSnapshot>("/api/admin/rag-settings");
}

export interface SaveRagSettingsPayload {
  retrieval?: Partial<RagRetrievalSettings>;
  chunking?: Partial<RagChunkingSettings>;
  document_parser?: {
    provider?: "builtin" | "mineru-local" | "mineru-cloud" | "disabled";
    timeout_ms?: number;
    max_file_mb?: number;
    mineru_local_url?: string;
    mineru_api_host?: string;
    mineru_api_key?: string;
  };
}

export async function saveRagSettings(
  payload: SaveRagSettingsPayload,
): Promise<{ settings: RagSettingsSnapshot; index_synced: boolean }> {
  return requestJson<{ settings: RagSettingsSnapshot; index_synced: boolean }>(
    "/api/admin/rag-settings",
    {
      method: "PUT",
      body: JSON.stringify(payload),
    },
  );
}

export async function resetRagSettings(): Promise<{
  settings: RagSettingsSnapshot;
  index_synced: boolean;
}> {
  return requestJson<{ settings: RagSettingsSnapshot; index_synced: boolean }>(
    "/api/admin/rag-settings",
    { method: "DELETE" },
  );
}

const CHAT_FEEDBACK_PATH = "/api/admin/chat/feedback";

export function submitChatFeedback(input: {
  session_id: string;
  message_id: string;
  reason: ChatFeedbackReason;
  note: string;
  query: string;
  evidence_ids: string[];
  doc_id?: string;
  anchor_start_line?: number;
  anchor_end_line?: number;
}): Promise<{ item: ChatFeedbackItem; message: string }> {
  return requestJson(CHAT_FEEDBACK_PATH, { method: "POST", body: JSON.stringify(input) });
}

export function fetchChatFeedback(reason?: ChatFeedbackReason): Promise<ChatFeedbackListPayload> {
  const suffix = reason ? `?reason=${encodeURIComponent(reason)}` : "";
  return requestJson(CHAT_FEEDBACK_PATH + suffix);
}

export function deleteChatFeedback(feedbackId: string): Promise<{ ok: true }> {
  return requestJson(`${CHAT_FEEDBACK_PATH}/${encodeURIComponent(feedbackId)}`, { method: "DELETE" });
}

export interface RunRecallTestPayload {
  query: string;
  partition_id?: string | null;
  workspace_id?: string | null;
  overrides?: Partial<RagRetrievalSettings>;
}

export async function runRecallTest(payload: RunRecallTestPayload): Promise<RecallTestResponse> {
  return requestJson<RecallTestResponse>("/api/admin/rag/recall-test", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

// ---------- Agent Harness 个性化运行设置与本机存储分析（仅主人） ----------

export async function fetchHarnessSettings(): Promise<HarnessSettingsSnapshot> {
  return requestJson<HarnessSettingsSnapshot>("/api/admin/harness-settings");
}

export async function saveHarnessSettings(
  patch: HarnessSettingsPatch,
): Promise<{ settings: HarnessSettingsSnapshot }> {
  return requestJson<{ settings: HarnessSettingsSnapshot }>("/api/admin/harness-settings", {
    method: "PUT",
    body: JSON.stringify(patch),
  });
}

export async function resetHarnessSettings(
  section?: "instructions" | "orchestration" | "safety" | "shortcuts" | "all",
): Promise<{
  settings: HarnessSettingsSnapshot;
  reset: boolean;
}> {
  if (section && section !== "all") {
    return requestJson<{ settings: HarnessSettingsSnapshot; reset: boolean }>(
      "/api/admin/harness-settings/reset",
      {
        method: "POST",
        body: JSON.stringify({ section }),
      },
    );
  }
  return requestJson<{ settings: HarnessSettingsSnapshot; reset: boolean }>(
    "/api/admin/harness-settings",
    { method: "DELETE" },
  );
}

export async function fetchStorageOverview(): Promise<StorageOverviewSnapshot> {
  return requestJson<StorageOverviewSnapshot>("/api/admin/storage");
}

export type TransferSection = "sessions" | "profile" | "knowledge" | "annotations" | "models" | "settings" | "discovery";
export interface TransferLocation {
  path: string;
  kind: "previous" | "manual" | "safety";
  created?: string;
  sections: TransferSection[];
}
export interface TransferList {
  locations: TransferLocation[];
  available: TransferSection[];
  directory: string;
  pending: boolean;
  result: { ok: boolean; message: string; time: string; safety?: string } | null;
}
export interface TransferPreview {
  mode: "migrate" | "restore";
  counts: Record<"sessions" | "messages" | "profiles" | "partitions" | "models" | "annotations" | "articles", number>;
  duplicates: number;
  directories: { path: string; state: "skip" | "readonly" | "existing"; reason?: string }[];
  token: string;
}
type TransferInput =
  | { action: "list" | "cancel" }
  | { action: "backup"; sections: TransferSection[] }
  | { action: "inspect"; path: string }
  | { action: "preview"; path: string; sections: TransferSection[] }
  | { action: "schedule"; path: string; sections: TransferSection[]; token: string };
type TransferResponses = {
  list: TransferList;
  inspect: TransferLocation;
  preview: TransferPreview;
  backup: { path: string; counts: TransferPreview["counts"] };
  schedule: { pending: boolean };
  cancel: { pending: boolean };
};

export function storageTransfer<T extends TransferInput>(input: T) {
  return requestJson<TransferResponses[T["action"]]>("/api/admin/storage/transfer", {
    method: "POST", body: JSON.stringify(input),
  });
}

export async function runStorageMaintenance(
  action: StorageMaintenanceAction,
): Promise<StorageMaintenanceResult> {
  return requestJson<StorageMaintenanceResult>("/api/admin/storage/maintenance", {
    method: "POST",
    body: JSON.stringify({ action }),
  });
}

// ---------- 静态上下文镜像（Context Pack / 方案三） ----------

export async function fetchContextPackPreview(
  options: ContextPackSelection = {},
  signal?: AbortSignal,
): Promise<ContextPackPreviewPayload> {
  const qs = new URLSearchParams();
  if (options.domain && options.domain !== "all") qs.set("domain", options.domain);
  if (options.include_drafts) qs.set("include_drafts", "1");
  if (options.profile_only) qs.set("profile_only", "1");
  if (options.partition_id) qs.set("partition_id", options.partition_id);
  const query = qs.toString();
  const pack = await requestJson<ContextPackPreviewPayload>(
    query ? `/api/admin/context-pack/preview?${query}` : "/api/admin/context-pack/preview",
    signal ? { signal } : {},
  );
  const domain = options.domain?.trim().toLowerCase().replace(/^domain:/, "");
  if (pack.profile_only !== !!options.profile_only || pack.partition_id !== options.partition_id ||
      pack.domain_filter !== (domain && domain !== "all" ? domain : null) ||
      pack.include_drafts !== !!options.include_drafts || !/^[0-9a-f]{64}$/.test(pack.preview_hash)) {
    throw new ApiError(409, "CONTEXT_PACK_MISMATCH", "服务返回的范围和当前选择不一致，请更新服务并刷新预览。");
  }
  return pack;
}

export async function exportContextPackToDirectory(input: ContextPackSelection & {
  target_dir: string;
  preview_hash: string;
}): Promise<ContextPackExportResult> {
  return requestJson<ContextPackExportResult>("/api/admin/context-pack/export", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// ---------- 知识地图（Knowledge Atlas / D022） ----------

export async function fetchOwnerAtlas(params: {
  mode?: AtlasViewMode;
  partition_id?: string | null;
  auto_sync?: boolean;
} = {}): Promise<AtlasGraph> {
  const qs = new URLSearchParams();
  if (params.mode) qs.set("mode", params.mode);
  if (params.partition_id) qs.set("partition_id", params.partition_id);
  if (params.auto_sync === false) qs.set("auto_sync", "0");
  const query = qs.toString();
  const payload = await requestJson<{ atlas: AtlasGraph }>(
    query ? `/api/admin/atlas?${query}` : "/api/admin/atlas",
  );
  return payload.atlas;
}

export async function refreshOwnerAtlas(input: {
  strategy: "incremental" | "full";
  partition_id?: string | null;
  mode?: AtlasViewMode;
  sync_public?: boolean;
}): Promise<AtlasGraph> {
  const payload = await requestJson<{ atlas: AtlasGraph }>("/api/admin/atlas/refresh", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return payload.atlas;
}

export async function patchOwnerAtlasNode(
  nodeId: string,
  patch: AtlasNodePatchInput & { partition_id?: string | null; mode?: AtlasViewMode },
): Promise<{ atlas: AtlasGraph; synced_to_public: boolean }> {
  return requestJson<{ atlas: AtlasGraph; synced_to_public: boolean }>(
    `/api/admin/atlas/nodes/${encodeURIComponent(nodeId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export async function fetchPublicAtlas(
  mode: "semantic" | "structure" = "semantic",
): Promise<AtlasGraph> {
  const qs = new URLSearchParams();
  qs.set("mode", mode);
  const payload = await requestJson<{ atlas: AtlasGraph }>(`/api/atlas?${qs.toString()}`);
  return payload.atlas;
}

export async function fetchPublicAtlasDocument(params: {
  doc_id: string;
  start_line?: number;
  end_line?: number;
}): Promise<DocumentSlice> {
  const qs = new URLSearchParams();
  qs.set("doc_id", params.doc_id);
  if (typeof params.start_line === "number") qs.set("start_line", String(params.start_line));
  if (typeof params.end_line === "number") qs.set("end_line", String(params.end_line));
  const payload = await requestJson<Record<string, unknown>>(`/api/atlas/document?${qs.toString()}`);
  const evidence = asRecord(payload.evidence);
  const locator = asRecord(evidence?.locator);
  const start = numberOf(locator?.start_line) ?? params.start_line ?? 1;
  const end = numberOf(locator?.end_line) ?? params.end_line ?? start + 139;
  return {
    doc_id: textOf(evidence?.doc_id) || params.doc_id,
    text: textOf(evidence?.text),
    start_line: start,
    end_line: end,
    next_cursor: textOf(payload.next_cursor) || undefined,
    truncated: payload.truncated === true,
    title: textOf(evidence?.title) || undefined,
    rel_path: textOf(locator?.path) || undefined,
    workspace_id: textOf(locator?.workspace_id) || undefined,
  };
}

// ---------- 分层文档大纲（L0/L1/L2 · D023） ----------

export async function fetchDocumentOutline(
  docId: string,
  options: { max_depth?: number; use_llm?: boolean } = {},
): Promise<DocumentOutlineResponse> {
  const qs = new URLSearchParams();
  if (typeof options.max_depth === "number") qs.set("max_depth", String(options.max_depth));
  if (typeof options.use_llm === "boolean") qs.set("use_llm", options.use_llm ? "1" : "0");
  const query = qs.toString();
  const base = `/api/admin/documents/${encodeURIComponent(docId)}/outline`;
  return requestJson<DocumentOutlineResponse>(query ? `${base}?${query}` : base);
}

export async function summarizeDocumentOutline(docId: string): Promise<DocumentOutlineResponse> {
  return requestJson<DocumentOutlineResponse>(
    `/api/admin/documents/${encodeURIComponent(docId)}/outline/summarize`,
    { method: "POST", body: JSON.stringify({}) },
  );
}

// ---------- 跨 Agent 独立知识批注与漂移检测（D024） ----------

export async function fetchAnnotations(params: {
  status?: AnnotationStatus | "all";
  doc_id?: string;
  kind?: AnnotationKind;
  drift?: AnnotationDriftStatus;
  limit?: number;
  offset?: number;
} = {}, signal?: AbortSignal): Promise<AnnotationsListResponse> {
  const qs = new URLSearchParams();
  if (params.status) qs.set("status", params.status);
  if (params.doc_id) qs.set("doc_id", params.doc_id);
  if (params.kind) qs.set("kind", params.kind);
  if (params.drift) qs.set("drift", params.drift);
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.offset !== undefined) qs.set("offset", String(params.offset));
  const query = qs.toString();
  return requestJson<AnnotationsListResponse>(
    query ? `/api/admin/annotations?${query}` : "/api/admin/annotations", { signal },
  );
}

export async function createAnnotation(input: {
  doc_id: string;
  title: string;
  body: string;
  kind?: AnnotationKind;
  tags?: string[];
  anchor_start_line?: number;
  anchor_end_line?: number;
  anchor_heading?: string;
  visibility?: AnnotationVisibility;
  scope?: string;
  workspace_id?: string;
  rel_path?: string;
}): Promise<{ annotation: EnrichedDocumentAnnotation }> {
  return requestJson<{ annotation: EnrichedDocumentAnnotation }>("/api/admin/annotations", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function updateAnnotation(
  annotationId: string,
  patch: {
    title?: string;
    body?: string;
    kind?: AnnotationKind;
    tags?: string[];
    visibility?: AnnotationVisibility;
  },
): Promise<{ annotation: EnrichedDocumentAnnotation }> {
  return requestJson<{ annotation: EnrichedDocumentAnnotation }>(
    `/api/admin/annotations/${encodeURIComponent(annotationId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export async function approveAnnotation(
  annotationId: string,
  patch?: {
    title?: string;
    body?: string;
    kind?: AnnotationKind;
    visibility?: AnnotationVisibility;
  },
): Promise<{ annotation: EnrichedDocumentAnnotation }> {
  return requestJson<{ annotation: EnrichedDocumentAnnotation }>(
    `/api/admin/annotations/${encodeURIComponent(annotationId)}/approve`,
    {
      method: "POST",
      body: JSON.stringify(patch ?? {}),
    },
  );
}

export async function rejectAnnotation(
  annotationId: string,
): Promise<{ annotation: EnrichedDocumentAnnotation }> {
  return requestJson<{ annotation: EnrichedDocumentAnnotation }>(
    `/api/admin/annotations/${encodeURIComponent(annotationId)}/reject`,
    {
      method: "POST",
      body: JSON.stringify({}),
    },
  );
}

export async function archiveAnnotation(
  annotationId: string,
): Promise<{ annotation: EnrichedDocumentAnnotation }> {
  return requestJson<{ annotation: EnrichedDocumentAnnotation }>(
    `/api/admin/annotations/${encodeURIComponent(annotationId)}/archive`,
    {
      method: "POST",
      body: JSON.stringify({}),
    },
  );
}

export async function reverifyAnnotation(
  annotationId: string,
  contentVersion: string,
): Promise<{ annotation: EnrichedDocumentAnnotation }> {
  return requestJson<{ annotation: EnrichedDocumentAnnotation }>(
    `/api/admin/annotations/${encodeURIComponent(annotationId)}/reverify`,
    {
      method: "POST",
      headers: { "If-Match": JSON.stringify(contentVersion) },
      body: JSON.stringify({}),
    },
  );
}

export async function deleteAnnotation(
  annotationId: string,
): Promise<{ deleted: boolean; annotation_id: string }> {
  return requestJson<{ deleted: boolean; annotation_id: string }>(
    `/api/admin/annotations/${encodeURIComponent(annotationId)}`,
    { method: "DELETE" },
  );
}

// ---------- 一键本机 Agent 无损接入向导（D025 · 仅本地版） ----------

export type LearningClient = import("@savalet/contracts/agent-clients").LearningClient;
type HistorySource = import("@savalet/contracts/agent-clients").HistorySource;
export type LearningMode = "local" | "light" | "hybrid" | "deep";
type ModelReview = { mode: Exclude<LearningMode, "local">; model_id: string };
type ReadScope = (ModelReview & { review_version?: 2 }) | { mode?: never; model_id?: never; review_version?: never };
export type LearningAction =
  | { action: "configure"; client: LearningClient; location_id?: string; enabled: boolean; recent: boolean }
  | ({ action: "backfill"; client: HistorySource } & ReadScope)
  | { action: "set_mode"; client: HistorySource; mode: "local" }
  | ({ action: "set_mode"; client: HistorySource; since: number; review_version: 2 } & ModelReview)
  | ({ action: "deep_read_codex" } & ReadScope)
  | { action: "set_recent_default"; recent: boolean }
  | { action: "scan" };
export interface AgentLearningStatus {
  available: boolean;
  running: boolean;
  recent_default: boolean;
  model?: { id: string; label: string; host: string; route?: "simple" | "default" | "config" | "preference" };
  usage?: {
    month: string; requests: number; input_tokens: number; output_tokens: number; analyzed: number; suggestions: number;
  };
  clients: Array<{
    client: LearningClient;
    enabled: boolean;
    location_id?: string;
    directories?: string[];
    invalid_location?: string;
    location_changed?: boolean;
    since?: number;
    can_backfill?: boolean;
    mode?: LearningMode;
    model_changed?: boolean;
    legacy_mode?: boolean;
    model_error?: "unavailable" | "invalid" | "limited" | "rejected";
    pending_messages?: number;
    stats?: { sessions: number; messages: number; limited: boolean; invalid?: true; deferred?: number; distinct_messages?: number };
    candidates?: number;
    unchanged?: boolean;
    last_added?: { at: number; count: number };
    checked?: number;
    created?: number;
    error?: "missing" | "unavailable";
  }>;
}

// Settings can be closed and reopened before the save returns. A fresh view
// must read the committed value even when no client is enabled (no polling).
let learningSave: Promise<AgentLearningStatus> | undefined;
export async function agentLearningApi(action?: LearningAction, signal?: AbortSignal) {
  while (learningSave) await learningSave.catch(() => undefined);
  if (!action) signal?.throwIfAborted();
  const saving = action?.action === "set_recent_default" || action?.action === "set_mode";
  const response = requestJson<AgentLearningStatus>("/api/admin/agent-learning",
    action ? { method: "POST", body: JSON.stringify(action), keepalive: saving } : { signal });
  if (!saving) return response;
  learningSave = response;
  try { return await response; }
  finally { learningSave = undefined; }
}

export async function detectLocalAgentsApi(command = ""): Promise<{
  agents: DetectedLocalAgent[];
  candidates: { name: string; executable: string }[];
  stdio: { command: string; args: string[] };
}> {
  return requestJson("/api/admin/agents/detect" + (command ? "?command=" + encodeURIComponent(command) : ""));
}

export async function checkLocalMcp(signal: AbortSignal): Promise<McpCheck> {
  try {
    return readMcpCheck(await requestJson<unknown>("/api/admin/agents/doctor", {
      method: "POST", body: "{}", signal,
    }));
  } catch (error) {
    if (error instanceof SyntaxError) return readMcpCheck(null);
    return mcpCheckUnavailable(signal.aborted ? 408 : error instanceof ApiError ? error.status : 0);
  }
}

export async function exportLocalAgentSkill(): Promise<Blob> {
  const response = await rawRequest("/api/admin/agents/skill", { method: "POST", body: "{}" });
  if (!response.ok || response.headers.get("content-type") !== "application/zip") {
    throw new Error("无法生成本机技能包");
  }
  return response.blob();
}

export async function previewLocalAgentInstallApi(input: AgentInstallRequest): Promise<AgentInstallPreview> {
  const preview = await requestJson<AgentInstallPreview>("/api/admin/agents/preview", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (!/^[a-f0-9]{64}$/.test(preview.preview_hash)) {
    throw new ApiError(409, "AGENT_PREVIEW_UNAVAILABLE", "无法校验变更，请更新本机服务再试。");
  }
  return preview;
}

export async function applyLocalAgentInstallApi(
  input: AgentInstallRequest & { preview_hash: string },
): Promise<AgentInstallApplyResponse> {
  return requestJson<AgentInstallApplyResponse>("/api/admin/agents/apply", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
