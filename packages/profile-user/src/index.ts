import type {
  RejectedProfileTombstone,
  RequestContext,
  SqliteEmbeddingEndpoint,
  UserProfileCategory,
  UserProfileEntry,
  UserProfileEntryMeta,
  UserProfileExport,
  UserProfileOrigin,
  UserProfileStatus,
} from "@savalet/contracts";
import type { LlmGateway } from "@savalet/llm-gateway";
import type { HistoryDraftBatch } from "./history-drafts.ts";

export const PROFILE_USER_MODULE = "@savalet/profile-user";
export { forProfileTask } from "./semantic.ts";
import type { ProfileScenario, ScenarioChange } from "./scenarios.ts";
export type { ProfileScenario, ScenarioChange } from "./scenarios.ts";

export type ScopedUserProfileExport = UserProfileExport & {
  scenario_labels?: Record<string, string>;
  matched_scenario?: string | null;
};
export type ScopedUserProfileEntry = UserProfileEntry;

export interface UpsertProfileInput {
  user_id: string;
  scope: string;
  category: UserProfileCategory;
  /** 可选：未提供时由 `category` + `meta.alias_from` / `label` / `value` 自动生成稳定键名。 */
  key?: string;
  /** 可选：人类可读展示标题（例如 `周报 → 每周进度记录`）。 */
  label?: string;
  value: string;
  origin: UserProfileOrigin;
  source_session_id: string;
  excerpt: string;
  confidence?: number;
  pinned?: boolean;
  meta?: UserProfileEntryMeta;
  supersedes_entry_id?: string;
  /** 可选：批量对话分析已统计到的跨会话观察次数与会话集合。 */
  observation_count?: number;
  session_ids?: string[];
}

export interface UpdateProfileEntryPatch {
  scope?: string;
  category?: UserProfileCategory;
  label?: string | null;
  value?: string;
  pinned?: boolean;
  meta?: UserProfileEntryMeta | null;
  /** 将系统归纳条目固定提升为显式手动偏好（origin=explicit, status=active, confidence=1）。 */
  promote_to_explicit?: boolean;
}

export interface DeleteProfileEntryOptions {
  /**
   * 删除时是否写入永久忽略墓碑：
   * - 对 `inferred` 条目默认 `true`，避免下次扫描/对话再次弹出相同建议；
   * - 对 `explicit` 条目默认 `false`，允许用户随时重新添加。
   */
  suppress?: boolean;
  /** 删除已忽略记录时是否同步清除对应墓碑（默认 `false`，传 `true` 表示允许未来重新归纳）。 */
  purge_tombstone?: boolean;
}

export interface UserProfileExportOptions {
  /** Explicit all-scenario export, independent of the selected workspace. */
  all_domains?: boolean;
  /** Internal task lookup only. Never set on an explicit scope request. */
  scenario_query?: { text: string; fallback: string | null; embedding?: SqliteEmbeddingEndpoint | null };
  scope_filter: string[];
  include_drafts?: boolean;
  /** 仅供进程内按任务渲染使用，省去完整 Markdown 构造。 */
  omit_markdown?: boolean;
}

export interface PromptProfileSnapshotOptions {
  now?: number;
  /** 注入提示词的字符预算上限（默认 1600 字，约 500–600 Token）。 */
  max_chars?: number;
  /** 当前提问命中到的细分场景作用域（如 `domain:math_modeling`），用于生成动态场景增量块。 */
  active_domain?: string | null;
  scenario_labels?: Record<string, string>;
}

export interface PromptProfileSnapshot {
  /** 会话级稳定的核心画像块（钉选 + 术语简称 + 默认专业语境 + 全局风格与红线），适合放入 stable_prefix。 */
  core_block: string;
  /** 按当前提问动态选中的场景专属增量块（无匹配时为空串），适合放入 dynamic_suffix。 */
  domain_block: string;
  /** 本次实际注入的条目数。 */
  injected_count: number;
  /** 实际使用的字符数（core_block + domain_block）。 */
  used_chars: number;
  /** 生效的字符预算上限。 */
  budget_chars: number;
  /** 全部生效的个人术语/简称映射，可供主人检索前做零模型查询扩展。 */
  active_aliases: Array<{ from: string; to: string }>;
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
  /** Local reader identity for detecting rotation. Never included in wire samples. */
  history_identity?: string;
  title: string;
  partition_id?: string | null;
  updated_at?: string;
  turns: ConversationProfileTurn[];
}

export interface ProfileExtractionOptions {
  /** 仅将需要模型判断的发言转交宿主跟踪。明确反馈在返回前即可审核。 */
  defer?: (work: Promise<unknown>) => void;
  /** 宿主检查开关、清空和会话权限是否仍然有效。 */
  canLearn?: () => boolean;
  /** 由服务端确认的分区，用于限制跨轮学习的历史来源。 */
  partition_id?: string | null;
}

export interface ProfileSynthesisOptions {
  /** A quick chat pass has no document snapshot. Preserve existing catalog evidence. */
  conversations_only?: boolean;
  /** 自动归纳在写入之前重新确认本轮仍获授权。 */
  canLearn?: () => boolean;
  /** 历史会话列表（含用户提问与 Savalet 回复），用于程序化归纳对话偏好、高频主题与协作方式。 */
  conversations?: readonly ConversationProfileSource[];
  /**
   * 归纳模式：
   * - "programmatic"：纯程序化分析目录与对话（0 LLM 调用），快速稳定且零额度开销；
   * - "hybrid"：在程序化分析之上，可选叠加一次轻量 LLM 补充润色（若无模型则自动回退）。
   */
  mode?: "programmatic" | "hybrid";
}

export type MobileProfileChange =
  | { op: "withdraw"; id: string; version: string }
  | { op: "propose"; category: UserProfileCategory; label?: string; value: string; id?: string; version?: string };

export interface UserProfileService {
  /** Drop transient catalog counts when the host stops automatic learning. */
  clearScenarioCache?(): void;
  listScenarios?(ctx: RequestContext): Promise<ProfileScenario[]>;
  manageScenario?(ctx: RequestContext, change: ScenarioChange): Promise<ProfileScenario[]>;
  /**
   * 写入条目：explicit 直接记为 active 并清除对应墓碑；inferred 默认记为 draft（D005），
   * 命中已忽略墓碑或 rejected 条目时直接跳过，绝不反复复活。
   * 若 ctx.viewer.role === "guest" 必须直接拒绝。
   */
  upsertEntry(ctx: RequestContext, input: UpsertProfileInput): Promise<UserProfileEntry>;
  /** A paired device may replace or withdraw only its own untouched pending suggestions. */
  proposeFromMobile?(ctx: RequestContext, change: MobileProfileChange, canWrite: () => boolean): Promise<void>;

  /** 按 entry_id 原地编辑条目的内容、标题、分类、作用域、钉选状态或提升为手动偏好。 */
  updateEntry?(
    ctx: RequestContext,
    entryId: string,
    patch: UpdateProfileEntryPatch,
  ): Promise<UserProfileEntry>;

  /** 审核流转：将 draft 确认为 active（若含 supersedes_entry_id 则原子替换旧条目）或永久忽略为 rejected 并写入墓碑。 */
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

  /** 恢复已忽略（rejected）条目，同时清除对应的永久忽略墓碑。 */
  restoreEntry?(
    ctx: RequestContext,
    entryId: string,
    targetStatus?: "active" | "draft",
  ): Promise<UserProfileEntry>;

  /** 删除指定条目（支持控制是否写入或清除永久忽略墓碑；guest 永远禁止）。 */
  deleteEntry?(
    ctx: RequestContext,
    entryId: string,
    options?: DeleteProfileEntryOptions,
  ): Promise<boolean>;

  /** 列出条目（按作用域或状态筛选；guest 永远禁止）。 */
  listEntries(
    ctx: RequestContext,
    filter?: { scope?: string; status?: UserProfileStatus; for_brief?: boolean },
  ): Promise<UserProfileEntry[]>;

  /** 列出当前已记录的永久忽略墓碑（仅 owner 可读）。 */
  listTombstones?(ctx: RequestContext): Promise<RejectedProfileTombstone[]>;

  /** 按显式/钉选优先、工作区覆盖全局的规则合并并导出 JSON + Markdown 片段。 */
  exportProfile(
    ctx: RequestContext,
    options: UserProfileExportOptions,
  ): Promise<ScopedUserProfileExport>;

  /** 在本地对话结束后提炼隐式偏好草稿（含术语/简称、默认专业语境与追问纠偏）。 */
  extractImplicitDrafts(
    ctx: RequestContext,
    conversationSnippet: string,
    recentHistory?: () => readonly ConversationProfileSource[] | Promise<readonly ConversationProfileSource[]>,
    options?: ProfileExtractionOptions,
  ): Promise<UserProfileEntry[]>;

  /** 本机已授权的外部记录。写锁内再检查授权，固定为待审建议。 */
  proposeFromLocalHistory?(
    ctx: RequestContext, inputs: UpsertProfileInput[], canLearn: () => boolean,
    batch?: HistoryDraftBatch,
  ): Promise<UserProfileEntry[]>;

  /** 基于已索引私有知识库目录、文件清单、正文摘录与历史对话归纳用户画像草稿。 */
  synthesizeFromKnowledge?(
    ctx: RequestContext,
    sources: readonly KnowledgeProfileSource[],
    options?: ProfileSynthesisOptions,
  ): Promise<UserProfileEntry[]>;
}

export interface UserProfileServiceDeps {
  core?: Pick<import("@savalet/contracts").CoreClient, "read" | "save">;
  llm?: LlmGateway;
  /** 专用本地存储文件路径（默认放在 .savalet/data/user-profile.json 或独立 SQLite，绝不混入公开库）。 */
  storage_path?: string;
}

export { USER_PROFILE_CATEGORIES } from "@savalet/contracts";
export {
  createUserProfileService,
  DEFAULT_USER_PROFILE_STORAGE_PATH,
  UserProfileError,
} from "./service.ts";
export type { UserProfileErrorCode } from "./service.ts";
export {
  buildAgentProfileBrief,
  buildAgentProfileMarkdown,
  CATEGORY_TITLES,
  formatPromptProfileSnapshot,
  formatOwnerPortrait,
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
  extractDomainContextCandidates,
  extractTerminologyCandidates,
  hasPotentialPreferenceCue,
  isFollowUpStyleAdjustment,
  isInterrogativeQuestion,
  isTemporaryPreference,
  parsePersonalStatement,
} from "./conversation-analyzer.ts";
export { durableStatement, parseRoutine } from "./experiences.ts";
export { behaviorSuggestions, excludedFeedback, observeStyle } from "./behavior.ts";
export { externalOptOut, externalPreference, externalTurnStatement, safeExternalStatement } from "./external-feedback.ts";
export { externalHistorySuggestions } from "./external-history.ts";
export { prepareHistoryDrafts, type DraftReceipt } from "./history-drafts.ts";
export { confirmedInterestTopics, isCurrentInterest, parseInterestStatement } from "./interests.ts";
export {
  declinesTaskProfile, exampleContextHint, formatTaskBrief, selectTaskPreferences, selectTaskContext, taskSupplementScopes, type TaskProfileOptions,
} from "./task-profile.ts";
export {
  decideTaskContext, declinesLocalLookup, type TaskContextInput, type TaskContextDecision,
} from "./task-context.ts";
export {
  buildTombstoneFromEntry,
  computeCompoundedConfidence,
  computeEntrySalience,
  computeProfileFingerprint,
  detectExclusiveDimension,
  EXCLUSIVE_DIMENSIONS,
  extractAliasPair,
  generateAutoProfileKey,
  matchesRejectedTombstone,
  mergeSessionIds,
  normalizeProfileKey,
  tokenizeNormalizedText,
  type ExclusiveDimensionSpec,
} from "./lifecycle.ts";

export { isLesson, matchesLesson, parseLesson, projectStatement } from "./lessons.ts";
export type { PreferenceReviewer } from "./compact-recall.ts";
export { reviewHistory, type ReviewMemory, type ReviewStats } from "./history-review.ts";
export { behaviorProof } from "./history-window.ts";
export { decision as behaviorDecision } from "./behavior-ledger.ts";
export { historyWindow, type HistoryMode, historyDigest } from "./history-window.ts";
