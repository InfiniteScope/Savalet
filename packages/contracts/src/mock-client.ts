import { buildDocumentOutline } from "./outline.ts";
import { catalogSnapshot } from "./catalog-snapshot.ts";
import type {
  CatalogCount,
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
  IndexOutlineParams,
  IndexOutlineResult,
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
    async indexActivity() { return { jobs: [] }; },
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

    async catalogSummary(params) {
      if (!params.visible_scopes.length) return { workspaces: [] };
      const visible = files.filter(file => file.index_state !== "deleted" &&
        params.visible_scopes.includes(file.visibility) &&
        (params.workspace_id === undefined || file.workspace_id === params.workspace_id));
      const counts = new Map<string, CatalogCount>();
      for (const { workspace_id, visibility, index_state } of visible) {
        const key = workspace_id + "\0" + visibility;
        const row = counts.get(key) ?? { workspace_id, visibility, file_count: 0, indexed_count: 0 };
        row.file_count++;
        if (index_state === "indexed") row.indexed_count++;
        counts.set(key, row);
      }
      return { workspaces: [...counts.values()], ...(params.include_snapshot ? { source_snapshot: catalogSnapshot(visible) } : {}) };
    },

    async listCatalog(params: CatalogListParams): Promise<CatalogListResult> {
      const filters = params.filters;
      const fold = (s: string) => s.replace(/\\/g, "/").replace(/[A-Z]/g, (c) => c.toLowerCase());
      const prefix = fold(filters?.path_prefix ?? "");
      const needle = fold(filters?.name_contains ?? "");
      const scoped = files.filter(
        (f) =>
          params.visible_scopes.includes(f.visibility) &&
          (!params.workspace_id || f.workspace_id === params.workspace_id) &&
          (!filters?.processing_depth || f.processing_depth === filters.processing_depth) &&
          (!filters?.index_state || f.index_state === filters.index_state) &&
          f.index_state !== "deleted" &&
          (!filters?.extension || fold(f.rel_path).endsWith("." + fold(filters.extension.replace(/^\.+/, "")))) &&
          (!prefix || fold(f.rel_path).startsWith(prefix)) &&
          (!needle || fold(f.rel_path).includes(needle)),
      );
      const sliced = scoped.slice(params.offset, params.offset + params.limit);
      return { files: sliced, total: scoped.length };
    },

    async recentChanges(params: ChangesRecentParams): Promise<ChangesRecentResult> {
      const time = (c: ChangeRecord) => Date.parse(c.source_time ?? c.detected_at);
      const scoped = changes.filter((c) =>
        params.visible_scopes.includes(c.visibility) &&
        (!params.workspace_id || c.workspace_id === params.workspace_id) &&
        (!params.since || time(c) >= Date.parse(params.since)) &&
        (!params.until || time(c) < Date.parse(params.until)) &&
        (!params.change_type || c.change_type === params.change_type) &&
        (!params.extension || c.rel_path.toLowerCase().endsWith("." + params.extension.replace(/^\.+/, "").toLowerCase()))
      ).sort((a, b) => time(b) - time(a));
      return {
        changes: scoped.slice(0, params.limit), pending_count: 0,
        ...(params.include_total ? { total: scoped.length, file_count: new Set(scoped.map(c => c.file_id)).size } : {}),
      };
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
        (ev) => ev.doc_id === params.doc_id && params.visible_scopes.includes(ev.visibility) &&
            (!params.workspace_id || ev.locator.workspace_id === params.workspace_id),
      );
      if (!found) {
        throw new Error(`SCOPE_FORBIDDEN or not found: ${params.doc_id}`);
      }
      return {
        evidence: found,
        truncated: false,
      };
    },

    async getOutline(params: IndexOutlineParams): Promise<IndexOutlineResult> {
      const file = files.find(
        (item) => item.doc_id === params.doc_id && params.visible_scopes.includes(item.visibility) &&
            (!params.workspace_id || item.workspace_id === params.workspace_id),
      );
      const matchedEvs = evidences.filter(
        (ev) => ev.doc_id === params.doc_id && params.visible_scopes.includes(ev.visibility) &&
            (!params.workspace_id || ev.locator.workspace_id === params.workspace_id),
      );
      if (!file && matchedEvs.length === 0) {
        throw new Error(`SCOPE_FORBIDDEN or not found: ${params.doc_id}`);
      }
      const text = matchedEvs.map((ev) => ev.text).join("\n\n");
      const firstEv = matchedEvs[0];
      return {
        outline: buildDocumentOutline({
          doc_id: params.doc_id,
          file_id: file?.file_id ?? params.doc_id,
          workspace_id: file?.workspace_id ?? firstEv?.locator.workspace_id ?? "ws_mock",
          rel_path: file?.rel_path ?? firstEv?.locator.path ?? `${params.doc_id}.md`,
          title: firstEv?.title,
          mime: file?.mime ?? "text/markdown",
          visibility: file?.visibility ?? firstEv?.visibility ?? params.visible_scopes[0] ?? "blog-public",
          content_hash: file?.content_hash ?? firstEv?.content_version ?? "blake3:mock",
          text,
          ...(params.max_depth !== undefined ? { max_depth: params.max_depth } : {}),
          ...(params.max_nodes !== undefined ? { max_nodes: params.max_nodes } : {}),
        }),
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
