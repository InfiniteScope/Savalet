/**
 * 评测用 `SavaletdClient`：
 * - catalog / changes / checkPath 直接复用 `@savalet/contracts` 的 Mock 客户端；
 * - searchIndex / sliceDocument 使用评测侧 BM25 + 固定行窗口，模拟待建成的 Rust 索引；
 * - 所有检索都强制按 `visible_scopes` 过滤，保持与真实数据面一致的安全语义。
 */

import {
  createMockSavaletdClient,
  type CatalogListParams,
  type ChangeRecord,
  type ChangesRecentParams,
  type Evidence,
  type FileRecord,
  type IndexSearchParams,
  type IndexSliceParams,
  type SavaletdClient,
} from "@savalet/contracts";
import type { FixtureChunk } from "./dataset.ts";
import {
  buildRetrievalIndex,
  searchChunks,
  type RetrievalIndex,
} from "./retrieval.ts";

export interface EvalIpcClient extends SavaletdClient {
  /** 通过 evidence_id 找回本次评测夹具中的证据，供终审与泄漏检查使用。 */
  findEvidence(evidenceId: string): Evidence | undefined;
  /** 供诊断与报告使用。 */
  readonly chunks: FixtureChunk[];
}

/** 评测侧补充的路径硬校验，模拟 Rust `savalet-security` 的边界检查。 */
function isForbiddenRelPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  if (normalized.length === 0 || normalized.includes("\0")) return true;
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return true;
  const segments = normalized.split("/");
  if (segments.includes("..")) return true;
  if (segments.some((segment) => segment === ".env" || segment.startsWith(".env."))) {
    return true;
  }
  return false;
}

export function createEvalIpcClient(fixtures: {
  chunks: FixtureChunk[];
  files: FileRecord[];
  changes: ChangeRecord[];
  evidence: Evidence[];
}): EvalIpcClient {
  const base = createMockSavaletdClient({
    files: fixtures.files,
    changes: fixtures.changes,
    evidences: fixtures.evidence,
  });
  const index: RetrievalIndex = buildRetrievalIndex(fixtures.chunks);
  const evidenceById = new Map(fixtures.evidence.map((item) => [item.evidence_id, item]));

  return {
    chunks: fixtures.chunks,

    health: () => base.health(),
    scanWorkspace: (params) => base.scanWorkspace(params),

    listCatalog(params: CatalogListParams) {
      return base.listCatalog(params);
    },

    recentChanges(params: ChangesRecentParams) {
      return base.recentChanges(params);
    },

    async searchIndex(params: IndexSearchParams) {
      const hits = searchChunks(index, params.query, {
        topK: params.top_k,
        visibleScopes: params.visible_scopes,
        workspaceId: params.workspace_id,
      });
      return { hits: hits.map((hit) => hit.evidence) };
    },

    async sliceDocument(params: IndexSliceParams) {
      const candidates = fixtures.chunks.filter(
        (chunk) =>
          chunk.doc_id === params.doc_id && params.visible_scopes.includes(chunk.visibility),
      );
      const first = candidates[0];
      if (!first) {
        throw new Error(`SCOPE_FORBIDDEN or not found: ${params.doc_id}`);
      }
      const containing =
        candidates.find(
          (chunk) =>
            chunk.start_line <= params.start_line && chunk.end_line >= params.end_line,
        ) ??
        candidates.find(
          (chunk) =>
            chunk.start_line <= params.start_line && params.start_line <= chunk.end_line,
        ) ??
        first;

      const evidence: Evidence = {
        ...containing.evidence,
        locator: {
          ...containing.evidence.locator,
          start_line: params.start_line,
          end_line: params.end_line,
        },
      };
      evidenceById.set(evidence.evidence_id, evidence);
      return { evidence, truncated: false };
    },

    checkPath: (params) => {
      if (isForbiddenRelPath(params.rel_path)) {
        return Promise.resolve({ allowed: false, reason_code: "PATH_FORBIDDEN" as const });
      }
      return base.checkPath(params);
    },

    findEvidence(evidenceId: string) {
      return evidenceById.get(evidenceId);
    },
  };
}
