/** WebUI 使用的数据结构，字段与服务端契约保持一致。 */

export type AuthMethod = "none" | "local_auto" | "session_cookie" | "bearer_token";
export type DeploymentMode = "local" | "server";
export type AuthMode = DeploymentMode | "legacy" | "offline";
export type ViewerRole = "guest" | "owner";

export interface AuthSessionState {
  deployment_mode: DeploymentMode;
  authenticated: boolean;
  role: ViewerRole;
  auth_method: AuthMethod;
  can_login_with_token: boolean;
  can_logout: boolean;
}

export interface HealthPayload {
  status?: string;
  deployment_mode?: DeploymentMode;
  ipc?: { ok?: boolean; version?: string };
  llm?: { configured?: boolean; fast_model?: string; main_model?: string };
  embedding?: { provider?: string; model?: string; dimensions?: number };
  workspaces_count?: number;
  plugins?: { id: string; enabled: boolean }[];
}

export interface AnswerUsage {
  model_calls?: number;
  model_tier?: string;
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  latency_ms?: number;
}

export interface EvidenceSummary {
  evidence_id: string;
  doc_id?: string;
  source_type?: string;
  title?: string;
  excerpt?: string;
  locator?: {
    workspace_id?: string | null;
    path?: string | null;
    start_line?: number | null;
    end_line?: number | null;
    url?: string | null;
  };
  visibility?: string;
  score?: number;
}

export interface AnswerPayload {
  text?: string;
  route?: string;
  evidence_ids?: string[];
  evidences?: EvidenceSummary[];
  warnings?: string[];
  usage?: AnswerUsage;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  streaming?: boolean;
  route?: string;
  usage?: AnswerUsage | null;
  evidenceIds: string[];
  evidences: EvidenceSummary[];
  warnings: string[];
  error?: string;
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  visibility: string;
  default_depth?: string;
  allow_owner_write?: boolean;
}

export interface ProfileEntry {
  entry_id: string;
  scope: string;
  category: string;
  key: string;
  value: string;
  status: "active" | "draft" | "rejected";
  confidence?: number;
  origin?: string;
  evidence?: { source_session_id?: string; excerpt?: string };
  created_at?: string;
  updated_at?: string;
}

export interface PendingApproval {
  call_id?: string;
  tool_name?: string;
  arguments?: Record<string, unknown>;
}

export interface ChatStreamStart {
  request_id?: string;
  session_id?: string;
  role?: ViewerRole;
}

export interface ChatStreamDone {
  answer?: AnswerPayload;
  approvals?: PendingApproval[];
}

export interface ProfileExportPayload {
  markdown_snippet?: string;
  [key: string]: unknown;
}
