import type {
  CorpusProfile,
  Evidence,
  EvidenceSummary,
  ExecutionTraceEvent,
  RequestContext,
  RouteDecision,
  SavaletdClient,
  UserProfileCategory,
  UserProfileEntry,
  UserProfileExport,
  UserProfileOrigin,
} from "@savalet/contracts";
import type { AuditTrail, SlidingWindowRateLimiter } from "@savalet/policy-core";
import type { LlmGateway, UsageMeter } from "@savalet/llm-gateway";
import type { ToolRuntime } from "@savalet/tool-runtime";

export interface CorpusProfileProvider {
  load(ctx: RequestContext): Promise<CorpusProfile | null>;
}

export interface WebEvidenceBatch {
  evidences: Evidence[];
  warnings?: string[];
}

export interface WebSearchProvider {
  search(ctx: RequestContext): Promise<WebEvidenceBatch>;
}

export type CorpusProfileSource =
  | CorpusProfile
  | CorpusProfileProvider
  | ((ctx: RequestContext) => Promise<CorpusProfile | null>);

export type WebSearchSource =
  | WebSearchProvider
  | ((ctx: RequestContext) => Promise<WebEvidenceBatch>);

export interface UpsertUserProfileInput {
  user_id: string;
  scope: string;
  category: UserProfileCategory;
  key: string;
  value: string;
  origin: UserProfileOrigin;
  source_session_id: string;
  excerpt: string;
  confidence?: number;
}

/**
 * 与 `@savalet/profile-user` 的 `UserProfileService` 结构化兼容的最小接口。
 *
 * 使用结构化类型而不是跨包运行时依赖，避免控制面为了类型导入新增安装依赖；
 * 真实服务实例可以直接注入，行为仍由 `profile-user` 的权限检查负责。
 */
export interface UserProfileService {
  exportProfile(
    ctx: RequestContext,
    options: { scope_filter: string[]; include_drafts?: boolean },
  ): Promise<UserProfileExport>;
  upsertEntry?(ctx: RequestContext, input: UpsertUserProfileInput): Promise<UserProfileEntry>;
  extractImplicitDrafts?(
    ctx: RequestContext,
    conversationSnippet: string,
  ): Promise<UserProfileEntry[]>;
}

/** 与 `@savalet/profile-corpus` 的 `CorpusProfileService` 结构化兼容的最小接口。 */
export interface CorpusProfileService {
  getOrCompile(
    ctx: RequestContext,
    workspaceId: string,
    scope: string,
  ): Promise<CorpusProfile | null>;
}

/** 与 `@savalet/web-tools` 的 `WebToolsService` 结构化兼容的最小接口。 */
export interface WebToolsService {
  searchRelated(
    ctx: RequestContext,
    localTopics: readonly string[],
  ): Promise<{ evidences: Evidence[]; warnings: string[] }>;
}

export interface OrchestratorDeps {
  ipc: SavaletdClient;
  llm?: LlmGateway;
  tools?: ToolRuntime;
  audit?: AuditTrail;
  rateLimiter?: SlidingWindowRateLimiter;
  /** 默认使用 `viewer.user_id`；入口可注入基于 IP 的限流键。 */
  rateLimitKey?: (ctx: RequestContext) => string;
  corpusProfile?: CorpusProfileSource;
  /** 可直接注入 profile-corpus 服务；未提供 `corpusProfile` 时使用。 */
  corpusProfileService?: CorpusProfileService;
  webSearch?: WebSearchSource;
  /** 可直接注入 web-tools 服务；未提供 `webSearch` 时使用。 */
  webTools?: WebToolsService;
  /** 仅允许主人注入已确认的 user_profile；访客路径永远不会读取。 */
  userProfile?: UserProfileService;
  /** 便于单元测试注入确定时钟。 */
  now?: () => number;
  /** 可选：实时轨迹事件；SSE 入口据此推送路由、思考与工具进度。 */
  onTrace?: (event: ExecutionTraceEvent) => void;
}

export interface RouteOutcome {
  text: string;
  evidence_ids: string[];
  /** 可选：经终审校验且脱敏后的证据摘要。 */
  evidences?: EvidenceSummary[];
  /** 可选：模型思考过程（已脱敏）。 */
  reasoning?: string;
  content_version: string;
  warnings: string[];
}

export type RouteHandler = (
  ctx: RequestContext,
  deps: OrchestratorDeps,
  decision: RouteDecision,
  meter: UsageMeter,
  start: number,
) => Promise<RouteOutcome>;
