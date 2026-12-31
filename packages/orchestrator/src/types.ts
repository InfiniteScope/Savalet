import type {
  CorpusProfile,
  EnrichedDocumentAnnotation,
  Evidence,
  EvidenceCalibration,
  EvidenceSummary,
  ExecutionTraceEvent,
  RequestContext,
  ReasoningEffort,
  RouteDecision,
  SavaletdClient,
  SearchMode,
  ToolCall,
  ToolResult,
  UserProfileCategory,
  UserProfileEntry,
  UserProfileEntryMeta,
  UserProfileOrigin,
  UserProfileStatus,
} from "@savalet/contracts";
import type { AuditTrail, SlidingWindowRateLimiter } from "@savalet/policy-core";
import type { LlmGateway, UsageMeter } from "@savalet/llm-gateway";
import type { ToolDiscovery, ToolRuntime } from "@savalet/tool-runtime";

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
  key?: string;
  label?: string;
  value: string;
  origin: UserProfileOrigin;
  source_session_id: string;
  excerpt: string;
  confidence?: number;
  pinned?: boolean;
  meta?: UserProfileEntryMeta;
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
    options: import("@savalet/profile-user").UserProfileExportOptions,
  ): Promise<import("@savalet/profile-user").ScopedUserProfileExport>;
  listEntries?(
    ctx: RequestContext,
    filter?: { scope?: string; status?: UserProfileStatus },
  ): Promise<UserProfileEntry[]>;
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
  fetchUrl?(
    url: string,
    options?: { max_chars?: number; offset?: number },
  ): Promise<{
    url: string;
    title: string;
    markdown: string;
    truncated: boolean;
    total_chars?: number;
    published_at?: string;
    evidence: Evidence;
  }>;
  searchWeb?(
    ctx: RequestContext,
    query: string,
    options?: {
      max_results?: number;
      freshness?: "day" | "week" | "month" | "year";
      language?: "auto" | "zh" | "en";
    },
  ): Promise<{ evidences: Evidence[]; warnings: string[]; provider?: string; query: string }>;
  searchRelated(
    ctx: RequestContext,
    localTopics: readonly string[],
  ): Promise<{ evidences: Evidence[]; warnings: string[] }>;
}

/** 单次对话/检索生效的 RAG 调优参数（支持全局默认 + 分区覆盖）。 */
export interface RagRetrievalRuntimeConfig {
  top_k: number;
  adjacent_chunks: number;
  parent_child_enabled?: boolean;
  preference_embedding_enabled?: boolean;
  search_mode: SearchMode;
  rrf_vector_weight: number;
  vector_min_score: number;
  max_chunks_per_doc: number;
  rerank_enabled: boolean;
}

/** 可选重排执行器抽象，保持 orchestrator 与具体 HTTP 重排实现解耦。 */
export interface RerankExecutionInput {
  query: string;
  hits: readonly Evidence[];
  top_k: number;
  enabled: boolean;
}

export interface RerankExecutionOutput {
  hits: Evidence[];
  reranked: boolean;
  status: {
    configured: boolean;
    enabled: boolean;
    model: string;
    status: "applied" | "disabled" | "not_needed" | "degraded";
    candidate_count: number;
    elapsed_ms?: number;
    error_code?: string;
    error_message?: string;
  };
}

export type RerankExecutor = (input: RerankExecutionInput) => Promise<RerankExecutionOutput>;

/** 单次请求生效的主人级 Harness 个性化运行配置（仅对 owner 生效，guest 永远隔离）。 */
export interface HarnessRuntimeConfig {
  tone?: "partner" | "concise" | "deep" | "academic";
  output_language?: "auto" | "zh" | "en";
  citation_density?: "standard" | "strict" | "minimal";
  custom_prompt?: string;
  max_agent_steps?: number;
  max_output_tokens?: number;
  temperature?: number;
  reasoning_effort?: ReasoningEffort;
  step_timeout_sec?: number;
  enable_model_router_fallback?: boolean;
  auto_extract_profile_drafts?: boolean;
}

/** 可选：跨 Agent 知识批注查询器，检索命中文档时自动浮现已生效批注与漂移告警。 */
export interface AnnotationLookupService {
  listActiveForDocs(
    ctx: RequestContext,
    docIds: readonly string[],
    hashByDocId: ReadonlyMap<string, string>,
  ): Promise<EnrichedDocumentAnnotation[]> | EnrichedDocumentAnnotation[];
}

export interface OrchestratorDeps {
  ipc: SavaletdClient;
  /** Internal per-turn veto. Can only narrow automatic profile reads. */
  skipTaskProfile?: boolean;
  signal?: AbortSignal;
  llm?: LlmGateway;
  images?: import("@savalet/llm-gateway").GatewayRequestOptions["images"];
  tools?: ToolRuntime;
  /** Transient local-owner ranking context. Never persisted or forwarded to a gateway. */
  toolDiscovery?: ToolDiscovery;
  /** Local owner Work only. The host resolves a literal /skill request against this turn's active grants. */
  requestedSkill?: string;
  /** Direct /plugin invocation. The server owns all arguments and the grant. */
  requestedPlugin?: boolean;
  /** A terminal-only, isolated turn. No history, retrieval or profile context. */
  agentDelegation?: boolean;
  /** Host guarantees individual human review of every file diff. */
  controlledFileReview?: boolean;
  /** Effective host restriction, including any automatic narrowing. */
  fileReadOnly?: boolean;
  /** Explanation only. The host narrowed this turn pending a scope clarification. */
  readOnlyForScope?: boolean;
  workCheckpoint?: {
    done: string[];
    /** Verified partition receipts and explicitly named destinations. Neither grants access. */
    roots?: {
      done: readonly {workspace: string; path: string}[];
      expected: readonly {workspace: string; path: string}[];
    };
    testEdit?: boolean;
    seen: string[];
    onRead(path: string): void;
    /** Only real runtime reads may establish a baseline. Host reauthorizes
     * every comparison before inclusion in a model request. */
    recordRead?(call:ToolCall,result:ToolResult):void;
    compare?():Promise<readonly {
      path:string; changes:readonly {line:number;column:number;before:string;after:string}[];
    }[] | "missing_original" | undefined>;
    /** Independent source/refusal sentences that survived final answer review. */
    onReadAnswer?(text:string):void;
    verified(workspace: unknown, path: string): boolean;
    repeatedPatch?(workspace:unknown,path:string,target:unknown,replacement:unknown):boolean;
    /** Per-request candidates only. The host revalidates the full write independently. */
    officeCorrections?:{
      available():readonly string[];
      accepts(call:ToolCall):boolean;
    };
  };
  /** Workspace and capability guidance for owner prompts and the agent loop. */
  agentLoopNotes?: (ctx: RequestContext) => Promise<readonly string[]>;
  /** Matched by the host against a settled receipt and this turn's selected workspace. */
  fileFollowUp?: { kind: "continue" | "read_back"; workspace_id: string; paths: readonly string[] };
  /** Set false when the active model lacks tool-calling support so Chat skips `switch_to_work`. */
  allowWorkEscalation?: boolean;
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
  /** Saved local endpoint only. A remote knowledge model never receives profile text. */
  preferenceReview?: import("@savalet/profile-user").PreferenceReviewer;
  profile_embedding?: import("@savalet/contracts").SqliteEmbeddingEndpoint | null;
  /** 由服务端已选择的分区提供，仅在用户画像流程中收窄范围。 */
  selectedProfileScope?: string;
  /** 可选：跨 Agent 知识批注只读查询器（按角色与作用域过滤，附漂移状态）。 */
  annotations?: AnnotationLookupService;
  /** 可选：当前请求生效的 RAG 检索参数（Top-K、相邻分块、向量权重等）。 */
  ragConfig?: RagRetrievalRuntimeConfig;
  /** 可选：重排模型执行器（配置且启用时对初召回候选精排，失败平滑降级）。 */
  rerank?: RerankExecutor;
  /** 可选：主人级 Harness 个性化设置（全局自定义指令、温度、步数预算等；访客自动忽略）。 */
  harnessConfig?: HarnessRuntimeConfig;
  /** 便于单元测试注入确定时钟。 */
  now?: () => number;
  /** 可选：实时轨迹事件；SSE 入口据此推送路由、思考与工具进度。 */
  onTrace?: (event: ExecutionTraceEvent) => void;
  /** 可选：主人本轮对话实时捕获新偏好/术语草稿时的回调（公开访客永远不触发）。 */
  onProfileHints?: (drafts: UserProfileEntry[]) => void;
}

export interface RouteOutcome {
  text: string;
  evidence_ids: string[];
  escalated_to_work?: true;
  escalation_reason?: string;
  /** 可选：经终审校验且脱敏后的证据摘要。 */
  evidences?: EvidenceSummary[];
  calibration?: EvidenceCalibration;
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
