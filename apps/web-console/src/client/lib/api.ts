/**
 * 统一后端请求层。
 *
 * 所有网络请求都集中在本次模块内，统一：
 * - `credentials: "same-origin"`，自动携带 HttpOnly 会话 Cookie；
 * - 兼容模式仅在 `sessionStorage` 有 Token 时附加 `Authorization: Bearer`；
 * - 统一错误结构与 SSE 解析，避免各组件自行拼接请求。
 */

import { readLegacyToken } from "./storage.ts";
import type {
  AnswerPayload,
  AuthMode,
  AuthSessionState,
  ChatStreamDone,
  ChatStreamStart,
  HealthPayload,
  PendingApproval,
  ProfileEntry,
  ProfileExportPayload,
  WorkspaceInfo,
} from "./types.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(`${status} ${code}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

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
  return fetch(path, { ...init, headers, credentials: "same-origin" });
}

async function errorCode(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown };
    if (typeof payload.error === "string" && payload.error.length > 0) return payload.error;
  } catch {
    /* 非 JSON 错误响应。 */
  }
  return `HTTP_${response.status}`;
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await rawRequest(path, init);
  if (!response.ok) throw new ApiError(response.status, await errorCode(response));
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

export async function fetchWorkspaces(): Promise<WorkspaceInfo[]> {
  const payload = await requestJson<{ workspaces?: WorkspaceInfo[] }>("/api/admin/workspaces");
  return Array.isArray(payload.workspaces) ? payload.workspaces : [];
}

export interface ScanResult {
  results: { workspace_id: string; scanned_files?: number; changes_count?: number }[];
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

export async function fetchProfile(status?: string, scope?: string): Promise<ProfileEntry[]> {
  const query = new URLSearchParams();
  if (status) query.set("status", status);
  if (scope) query.set("scope", scope);
  const suffix = query.toString();
  const payload = await requestJson<{ entries?: ProfileEntry[] }>(
    `/api/admin/profile${suffix ? `?${suffix}` : ""}`,
  );
  return Array.isArray(payload.entries) ? payload.entries : [];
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
  workspace_id?: unknown;
  rel_path?: unknown;
  content?: unknown;
  mode?: unknown;
}

export interface NoteConfirmResult {
  status?: string;
  rel_path?: string;
  bytes_written?: number;
}

export async function confirmNote(input: NoteConfirmInput): Promise<NoteConfirmResult> {
  return requestJson<NoteConfirmResult>("/api/admin/notes/confirm", {
    method: "POST",
    body: JSON.stringify({
      workspace_id: typeof input.workspace_id === "string" ? input.workspace_id : "",
      rel_path: typeof input.rel_path === "string" ? input.rel_path : "",
      content: typeof input.content === "string" ? input.content : "",
      mode: input.mode === "append" ? "append" : "create",
    }),
  });
}

export interface ChatRequestBody {
  message: string;
  session_id: string;
  page_url: string;
  workspace_id?: string;
}

export interface ChatStreamHandlers {
  onStart?: (payload: ChatStreamStart) => void;
  onDelta?: (text: string) => void;
  onApproval?: (approval: PendingApproval) => void;
  onDone?: (done: ChatStreamDone) => void;
  onError?: (reasonCode: string) => void;
}

export interface StreamOutcome {
  aborted: boolean;
}

function dispatchSseBlock(block: string, handlers: ChatStreamHandlers): void {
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
  if (event === "start") {
    handlers.onStart?.(payload as ChatStreamStart);
  } else if (event === "delta") {
    const text = (payload as { text?: unknown }).text;
    if (typeof text === "string") handlers.onDelta?.(text);
  } else if (event === "approval") {
    handlers.onApproval?.(payload as PendingApproval);
  } else if (event === "done") {
    handlers.onDone?.(payload as ChatStreamDone);
  } else if (event === "error") {
    const reason = (payload as { reason_code?: unknown }).reason_code;
    handlers.onError?.(typeof reason === "string" ? reason : "INTERNAL_ERROR");
  }
}

/** 通过 SSE 发送对话请求；调用方用 AbortController 实现“停止生成”。 */
export async function streamChat(
  body: ChatRequestBody,
  handlers: ChatStreamHandlers,
  signal: AbortSignal,
): Promise<StreamOutcome> {
  const response = await rawRequest("/api/chat/stream", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new ApiError(response.status, await errorCode(response));
  if (!response.body) throw new ApiError(502, "STREAM_UNAVAILABLE");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        dispatchSseBlock(buffer.slice(0, boundary), handlers);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) dispatchSseBlock(buffer, handlers);
    return { aborted: false };
  } catch (error) {
    if (signal.aborted) return { aborted: true };
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export type { AnswerPayload };
