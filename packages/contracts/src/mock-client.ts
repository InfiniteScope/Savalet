import type {
  CatalogListParams,
  CatalogListResult,
  ChangeRecord,
  ChangesRecentParams,
  ChangesRecentResult,
  Evidence,
  FileRecord,
  HealthResult,
  IndexConfigureParams,
  IndexConfigureResult,
  IndexSearchParams,
  IndexSearchResult,
  IndexSliceParams,
  IndexSliceResult,
  SavaletdClient,
  SecurityCheckPathParams,
  SecurityCheckPathResult,
  WorkspaceScanParams,
  WorkspaceScanResult,
} from "./types.ts";

export interface MockDataset {
  files?: FileRecord[];
  changes?: ChangeRecord[];
  evidences?: Evidence[];
}

/**
 * 内存模拟 Rust 守护进程客户端。
 * 供工作包 B 在不启动真实 `savaletd` 进程时做独立单元测试；
 * 仍强制执行 `visible_scopes` 过滤与基础路径穿越拦截，保证测试贴近真实安全语义。
 */
export function createMockSavaletdClient(dataset: MockDataset = {}): SavaletdClient {
  const files = dataset.files ?? [];
  const changes = dataset.changes ?? [];
  const evidences = dataset.evidences ?? [];

  return {
    async health(): Promise<HealthResult> {
      return {
        version: "0.1.0-mock",
        workspaces_ready: new Set(files.map((f) => f.workspace_id)).size,
        index_queue_depth: 0,
      };
    },

    async scanWorkspace(params: WorkspaceScanParams): Promise<WorkspaceScanResult> {
      const matched = files.filter((f) => f.workspace_id === params.workspace_id);
      return {
        scanned_files: matched.length,
        changes_count: 0,
        dirty_dirs: [],
      };
    },

    async listCatalog(params: CatalogListParams): Promise<CatalogListResult> {
      const filters = params.filters;
      const prefix = filters?.path_prefix?.replace(/\\/g, "/");
      const scoped = files.filter(
        (f) =>
          params.visible_scopes.includes(f.visibility) &&
          (!params.workspace_id || f.workspace_id === params.workspace_id) &&
          (!filters?.processing_depth || f.processing_depth === filters.processing_depth) &&
          (!filters?.index_state || f.index_state === filters.index_state) &&
          (!prefix || f.rel_path.startsWith(prefix)),
      );
      const sliced = scoped.slice(params.offset, params.offset + params.limit);
      return { files: sliced, total: scoped.length };
    },

    async recentChanges(params: ChangesRecentParams): Promise<ChangesRecentResult> {
      const scoped = changes
        .filter(
          (c) =>
            params.visible_scopes.includes(c.visibility) &&
            (!params.workspace_id || c.workspace_id === params.workspace_id),
        )
        .slice(0, params.limit);
      return { changes: scoped, pending_count: 0 };
    },

    async searchIndex(params: IndexSearchParams): Promise<IndexSearchResult> {
      const started = Date.now();
      const q = params.query.toLowerCase();
      const perDocCap =
        typeof params.max_chunks_per_doc === "number" && params.max_chunks_per_doc > 0
          ? Math.floor(params.max_chunks_per_doc)
          : 0;
      const docCounts = new Map<string, number>();
      const matched: Evidence[] = [];
      for (const ev of evidences) {
        if (
          !params.visible_scopes.includes(ev.visibility) ||
          (params.workspace_id && ev.locator.workspace_id !== params.workspace_id)
        ) {
          continue;
        }
        if (!(ev.title.toLowerCase().includes(q) || ev.text.toLowerCase().includes(q))) {
          continue;
        }
        if (perDocCap > 0) {
          const count = docCounts.get(ev.doc_id) ?? 0;
          if (count >= perDocCap) continue;
          docCounts.set(ev.doc_id, count + 1);
        }
        matched.push({
          ...ev,
          ...(params.include_diagnostics && !ev.score_breakdown
            ? {
                score_breakdown: {
                  fused_score: typeof ev.score === "number" ? ev.score : 0.5,
                  lexical_rank: matched.length + 1,
                  quality_weight: 1.0,
                },
              }
            : {}),
        });
        if (matched.length >= params.top_k) break;
      }
      return {
        hits: matched,
        ...(params.include_diagnostics
          ? {
              diagnostics: {
                effective_mode: params.mode,
                lexical_hits: matched.length,
                vector_hits: 0,
                vector_available: false,
                elapsed_ms: Math.max(0, Date.now() - started),
              },
            }
          : {}),
      };
    },

    async sliceDocument(params: IndexSliceParams): Promise<IndexSliceResult> {
      const found = evidences.find(
        (ev) => ev.doc_id === params.doc_id && params.visible_scopes.includes(ev.visibility),
      );
      if (!found) {
        throw new Error(`SCOPE_FORBIDDEN or not found: ${params.doc_id}`);
      }
      return {
        evidence: found,
        truncated: false,
      };
    },

    async checkPath(params: SecurityCheckPathParams): Promise<SecurityCheckPathResult> {
      if (params.rel_path.includes("..") || params.rel_path.startsWith("/") || params.rel_path.includes(".env")) {
        return { allowed: false, reason_code: "PATH_FORBIDDEN" };
      }
      if (params.visible_scopes.length === 0) {
        return { allowed: false, reason_code: "SCOPE_FORBIDDEN" };
      }
      return {
        allowed: true,
        resolved_rel_path: params.rel_path.replace(/\\/g, "/"),
        reason_code: "ALLOWED",
      };
    },

    async registerWorkspace(params) {
      return {
        workspace_id: params.workspace_id,
        scanned_files: 0,
        changes_count: 0,
      };
    },

    async unregisterWorkspace(params) {
      return {
        workspace_id: params.workspace_id,
        removed_files: 0,
      };
    },

    async configureIndex(params: IndexConfigureParams): Promise<IndexConfigureResult> {
      return {
        ok: true,
        applied_workspaces: Array.isArray(params.workspace_overrides)
          ? params.workspace_overrides.length
          : 0,
      };
    },
  };
}
