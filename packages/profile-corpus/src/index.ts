import type {
  ChangeRecord,
  CorpusProfile,
  FileRecord,
  RequestContext,
  SavaletdClient,
} from "@savalet/contracts";
import type { LlmGateway } from "@savalet/llm-gateway";

export const PROFILE_CORPUS_MODULE = "@savalet/profile-corpus";
export type CorpusProfileView = CorpusProfile;

export interface CorpusLintIssue {
  code: "STALE_PROFILE" | "MISSING_EVIDENCE_DOC" | "ORPHAN_OVERRIDE";
  message: string;
  doc_id?: string;
}

export interface LibraryRenderOptions {
  /** 单独保存的手工备注（override），重新生成 LIBRARY.md 时必须保留不被覆盖（D006）。 */
  manual_override?: string;
}

export interface CorpusProfileService {
  /** 仅返回范围及内容指纹仍匹配的缓存，导出时不调用模型或写盘。 */
  readCurrent(
    ctx: RequestContext, workspaceId: string, scope: string, allowedWorkspaceIds: readonly string[],
  ): Promise<CorpusProfile | null>;

  /** 读取或按内容快照按需编译指定工作区目录画像（未变化时不重复调用模型）。 */
  getOrCompile(
    ctx: RequestContext,
    workspaceId: string,
    scope: string,
  ): Promise<CorpusProfile | null>;

  /** 生成面向人与 Agent 导航的 LIBRARY.md 派生视图。 */
  renderLibraryMarkdown(
    profile: CorpusProfile,
    files: readonly FileRecord[],
    changes: readonly ChangeRecord[],
    options?: LibraryRenderOptions,
  ): string;

  /** 一致性 Lint：检查过期指纹、已删除文档残留等。 */
  lint(
    profile: CorpusProfile,
    activeFiles: readonly FileRecord[],
  ): CorpusLintIssue[];
}

export interface CorpusProfileServiceDeps {
  ipc: SavaletdClient;
  llm?: LlmGateway;
  /** 持久化存储目录（存放编译缓存与人工 override 备注）。 */
  data_dir?: string;
}

export {
  computeCorpusSnapshot,
  corpusManualOverridePath,
  createCorpusProfileService,
  representativeFiles,
  CorpusProfileError,
  DEFAULT_CORPUS_PROFILE_DATA_DIR,
} from "./service.ts";
