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

export interface KnowledgeProfileSource {
  workspace_id: string;
  workspace_name: string;
  visibility: string;
  file_count: number;
  sample_files: Array<{ rel_path: string; mime: string }>;
  excerpts: Array<{ rel_path: string; text: string }>;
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

  /** 在本地对话结束后用快模型异步/按需提炼隐式偏好草稿。 */
  extractImplicitDrafts(
    ctx: RequestContext,
    conversationSnippet: string,
  ): Promise<UserProfileEntry[]>;

  /** 基于已索引私有知识库目录、文件清单与正文摘录归纳用户兴趣、技术栈与工作流草稿。 */
  synthesizeFromKnowledge?(
    ctx: RequestContext,
    sources: readonly KnowledgeProfileSource[],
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
