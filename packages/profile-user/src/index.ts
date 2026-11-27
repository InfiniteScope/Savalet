import type {
  RequestContext,
  UserProfileCategory,
  UserProfileEntry,
  UserProfileExport,
  UserProfileOrigin,
  UserProfileStatus,
} from "@savalet/contracts";
import type { LlmGateway } from "@savalet/llm-gateway";

export const PROFILE_USER_MODULE = "@savalet/profile-user";
export type ScopedUserProfileExport = UserProfileExport;
export type ScopedUserProfileEntry = UserProfileEntry;

export interface UpsertProfileInput {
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

export interface UserProfileExportOptions {
  scope_filter: string[];
  include_drafts?: boolean;
}

export interface KnowledgeFileMetadata {
  rel_path: string;
  mime: string;
  title?: string;
  size_bytes?: number;
  source_updated_at?: string;
}

export interface KnowledgeProfileSource {
  workspace_id: string;
  workspace_name: string;
  visibility: string;
  file_count: number;
  sample_files: KnowledgeFileMetadata[];
  excerpts: Array<{ rel_path: string; text: string }>;
}

export interface ConversationProfileTurn {
  role: "user" | "assistant";
  text: string;
  created_at?: string;
  evidence_refs?: string[];
  route?: string;
}

export interface ConversationProfileSource {
  session_id: string;
  title: string;
  partition_id?: string | null;
  updated_at?: string;
  turns: ConversationProfileTurn[];
}

export interface ProfileSynthesisOptions {
  /** 历史会话列表（含用户提问与 Savalet 回复），用于程序化归纳对话偏好、高频主题与协作方式。 */
  conversations?: readonly ConversationProfileSource[];
  /**
   * 归纳模式：
   * - "programmatic"：纯程序化分析目录与对话（0 LLM 调用），快速稳定且零额度开销；
   * - "hybrid"：在程序化分析之上，可选叠加一次轻量 LLM 补充润色（若无模型则自动回退）。
   */
  mode?: "programmatic" | "hybrid";
}

export interface UserProfileService {
  /**
   * 写入条目：explicit 直接记为 active；inferred 默认记为 draft（D005）。
   * 若 ctx.viewer.role === "guest" 必须直接拒绝。
   */
  upsertEntry(ctx: RequestContext, input: UpsertProfileInput): Promise<UserProfileEntry>;

  /** 审核流转：将 draft 确认为 active 或驳回为 rejected。 */
  reviewDraft(
    ctx: RequestContext,
    entryId: string,
    decision: Exclude<UserProfileStatus, "draft">,
  ): Promise<UserProfileEntry>;

  /** 批量审核草稿（仅对当前处于 draft 状态的条目生效，原子落盘一次）。 */
  reviewDraftsBatch?(
    ctx: RequestContext,
    entryIds: readonly string[],
    decision: Exclude<UserProfileStatus, "draft">,
  ): Promise<UserProfileEntry[]>;

  /** 删除指定条目（允许主人清理历史误判或过期画像；guest 永远禁止）。 */
  deleteEntry?(ctx: RequestContext, entryId: string): Promise<boolean>;

  /** 列出条目（按作用域或状态筛选；guest 永远禁止）。 */
  listEntries(
    ctx: RequestContext,
    filter?: { scope?: string; status?: UserProfileStatus },
  ): Promise<UserProfileEntry[]>;

  /** 按工作区覆盖全局的规则合并并导出 JSON + Markdown 片段。 */
  exportProfile(
    ctx: RequestContext,
    options: UserProfileExportOptions,
  ): Promise<UserProfileExport>;

  /** 在本地对话结束后提炼隐式偏好草稿（程序化预筛 + 规范键名兜底）。 */
  extractImplicitDrafts(
    ctx: RequestContext,
    conversationSnippet: string,
  ): Promise<UserProfileEntry[]>;

  /** 基于已索引私有知识库目录、文件清单、正文摘录与历史对话归纳用户画像草稿。 */
  synthesizeFromKnowledge?(
    ctx: RequestContext,
    sources: readonly KnowledgeProfileSource[],
    options?: ProfileSynthesisOptions,
  ): Promise<UserProfileEntry[]>;
}

export interface UserProfileServiceDeps {
  llm?: LlmGateway;
  /** 专用本地存储文件路径（默认放在 .savalet/data/user-profile.json 或独立 SQLite，绝不混入公开库）。 */
  storage_path?: string;
}

export {
  createUserProfileService,
  DEFAULT_USER_PROFILE_STORAGE_PATH,
  UserProfileError,
} from "./service.ts";
export type { UserProfileErrorCode } from "./service.ts";
export {
  buildAgentProfileMarkdown,
  CATEGORY_TITLES,
  humanizeProfileKey,
  isLegacyHashKey,
} from "./formatter.ts";
export {
  allBuiltinDomainScopes,
  classifyScenarioDomain,
  DOMAIN_SCOPE_PATTERN,
  getDomainLabel,
  getDomainShortLabel,
  isDomainScope,
  isExplicitGlobalDirective,
  normalizeProfileScopeInput,
  PROFILE_DOMAIN_SPECS,
  type BuiltinProfileDomainSlug,
  type ProfileDomainSpec,
} from "./domains.ts";
export {
  analyzeKnowledgeSourcesProgrammatically,
  type ProgrammaticCandidate,
} from "./knowledge-analyzer.ts";
export {
  analyzeConversationHistoryProgrammatically,
  extractCanonicalDialogueDrafts,
  hasPotentialPreferenceCue,
  isFollowUpStyleAdjustment,
  isInterrogativeQuestion,
} from "./conversation-analyzer.ts";
