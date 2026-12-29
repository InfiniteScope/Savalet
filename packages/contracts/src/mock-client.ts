import { buildDocumentOutline } from "./outline.ts";
import { catalogSnapshot } from "./catalog-snapshot.ts";
import { IpcClientError } from "./http-client.ts";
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
  WorkspaceActivity,
} from "./types.ts";

export interface MockDataset {
  workspaces?: WorkspaceActivity[];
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
  const activity = new Map<string, WorkspaceActivity>();
  function register(id: string | null | undefined) {
    if (id && !activity.has(id)) activity.set(id, { workspace_id: id, frozen: false, auto_update: true });
  }
  const removed = new Set<string>();
  const infer = (id: string | null | undefined) => {
    if (id && !dataset.workspaces && !removed.has(id)) register(id);
  };
  function syncDataset() {
    for (const file of files) infer(file.workspace_id);
    for (const change of changes) infer(change.workspace_id);
    for (const ev of evidences) infer(ev.locator.workspace_id);
  }
  syncDataset();
  for (const row of dataset.workspaces ?? []) activity.set(row.workspace_id, { ...row });
  const active = (id: string) => {
    infer(id);
    return activity.get(id)?.frozen === false;
  };
  const available = (ev: Evidence) => {
    const id = ev.locator.workspace_id ?? files.find(file => file.doc_id === ev.doc_id)?.workspace_id;
    return id ? active(id) : !Array.from(activity.values()).some(row => row.frozen);
  };

  return {
    async indexActivity() { return { jobs: [] }; },
    async health(): Promise<HealthResult> {
      return {
        version: "0.1.0-mock",
        workspaces_ready: activity.size,
        index_queue_depth: 0,
      };
    },

    async workspaceActivity({ workspace_id }) {
      // A server fixture can supply its registrations solely via config.
      // Pass workspaces: [] to model an explicitly empty daemon.
      if (workspace_id === undefined) syncDataset();
      else infer(workspace_id);
      return { workspaces: Array.from(activity.values())
        .filter(row => workspace_id === undefined || row.workspace_id === workspace_id)
        .map(row => ({ ...row })) };
    },
    async setWorkspaceActivity(patch) {
      const row = activity.get(patch.workspace_id);
      if (!row) throw new IpcClientError("WORKSPACE_NOT_FOUND", "目录不存在");
      if ((patch.frozen === undefined && patch.auto_update === undefined) ||
          (patch.frozen !== undefined && typeof patch.frozen !== "boolean") ||
          (patch.auto_update !== undefined && typeof patch.auto_update !== "boolean") ||
          Object.keys(patch).some(key => !["workspace_id", "auto_update", "frozen"].includes(key))) {
        throw new IpcClientError("INVALID_PARAMS", "目录状态无效");
      }
      row.frozen = patch.frozen ?? row.frozen;
      row.auto_update = patch.auto_update ?? row.auto_update;
      return { ...row };
    },

    async scanWorkspace(params: WorkspaceScanParams): Promise<WorkspaceScanResult> {
      const state = activity.get(params.workspace_id);
      if (params.background && (state?.frozen || state?.auto_update === false))
        return { scanned_files: 0, changes_count: 0, dirty_dirs: [] };
      if (state?.frozen) throw new IpcClientError("WORKSPACE_FROZEN", "工作区已冻结");
      const matched = files.filter((f) => f.workspace_id === params.workspace_id);
      return {
        scanned_files: matched.length,
        changes_count: 0,
        dirty_dirs: [],
      };
    },

    async catalogSummary(params) {
      if (!params.visible_scopes.length) return { workspaces: [] };
      const visible = files.filter(file => active(file.workspace_id) && file.index_state !== "deleted" &&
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
          active(f.workspace_id) &&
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
        active(c.workspace_id) &&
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
          !available(ev) ||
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
        (ev) => ev.doc_id === params.doc_id && available(ev) && params.visible_scopes.includes(ev.visibility) &&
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
        (item) => item.doc_id === params.doc_id && active(item.workspace_id) && params.visible_scopes.includes(item.visibility) &&
            (!params.workspace_id || item.workspace_id === params.workspace_id),
      );
      const matchedEvs = evidences.filter(
        (ev) => ev.doc_id === params.doc_id && available(ev) && params.visible_scopes.includes(ev.visibility) &&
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
      removed.delete(params.workspace_id);
      register(params.workspace_id);
      return {
        workspace_id: params.workspace_id,
        scanned_files: 0,
        changes_count: 0,
      };
    },

    async unregisterWorkspace(params) {
      removed.add(params.workspace_id);
      activity.delete(params.workspace_id);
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
