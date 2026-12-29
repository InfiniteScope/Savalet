import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  AtlasAudience,
  AtlasGraph,
  AtlasNodeOverride,
  AtlasNodePatchInput,
  AtlasPartitionOption,
  AtlasSyncStatus,
  AtlasViewMode,
  CatalogCount,
  ChangeRecord,
  FileRecord,
  KnowledgePartition,
  SavaletdClient,
} from "@savalet/contracts";
import type { LlmGateway } from "@savalet/llm-gateway";
import {
  extractDocFeatures,
  stableShortHash,
  type AtlasDocFeature,
  type PartitionResolver,
} from "./extract.ts";
import { applyPatchToOverride, readOverrides, writeOverrides } from "./overrides.ts";
import {
  compileSemanticFullWithLlm,
  compileSemanticIncrementalWithLlm,
  syncDomainsHeuristically,
} from "./semantic.ts";
import {
  buildDeterministicSemanticDomains,
  buildHybridDomains,
  buildStructureDomains,
  materializeAtlasGraph,
  type AtlasSemanticSnapshot,
  type AtlasTaxonomyDomain,
} from "./taxonomy.ts";

/**
 * Savalet 径向层次知识地图服务（D022）。
 *
 * 核心保障：
 * 1. 权限与物理缓存硬隔离：公开访客图谱固定只读 `visible_scopes = ["blog-public"]`，
 *    持久化在独立 `public-blog.semantic.json` 与 `overrides.public.json`；
 * 2. 访客防刷额度：公开 `/api/atlas` 绝不触发在线 LLM 编译，仅读已缓存语义图或返回零成本确定性图谱；
 * 3. 双级增量维护：结构/新文件变更秒级零成本吸附，后台单飞增量调用 fast 档模型；
 * 4. 人工微调无损保留：重命名与钉选独立落盘，全量重归纳时按文档重合度自动迁回。
 */

export const DEFAULT_ATLAS_DATA_DIR = join(".savalet", "data", "knowledge-atlas");
const PUBLIC_SCOPE = "blog-public" as const;
const HEURISTIC_REVISION = 2;
const RECENT_ACTIVE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const AUTO_SYNC_DEBOUNCE_MS = 2500;

async function readSemanticCache(
  file: string,
  features: readonly AtlasDocFeature[],
): Promise<AtlasSemanticSnapshot | null> {
  const snapshot = await readJsonFile<AtlasSemanticSnapshot>(file);
  if (!snapshot) return null;
  // A topic label or summary may describe a document that disappeared
  // from a mixed workspace. Filtering the leaves would still expose it in
  // the graph, in a fallback, or in the next incremental model request.
  // Retain only membership hashes for delta detection, never old text.
  const visible = new Set(features.map(f => f.doc_id));
  if (Object.keys(snapshot.doc_hashes ?? {}).some(id => !visible.has(id)) ||
      snapshot.domains.some(domain => domain.topics.some(topic => topic.doc_ids.some(id => !visible.has(id))))) {
    return {
      ...snapshot, compiler: "deterministic_semantic", domains: [], pending_doc_ids: [],
      degraded: false, degraded_reason: undefined,
    };
  }
  if (snapshot.heuristic_revision === HEURISTIC_REVISION) return snapshot;
  // 旧版兜底分类写死了领域和摘要。保留模型已归纳的专题，人工重命名和钉选仍在物化时应用。
  if (snapshot.compiler !== "llm_semantic") return null;
  const semantic = snapshot.domains.map((domain) => ({
    ...domain,
    topics: domain.topics.filter((topic) => (topic.classification ?? "semantic") === "semantic"),
  }));
  return { ...snapshot, domains: syncDomainsHeuristically(semantic, features, new Set(), false) };
}

export interface AtlasPartitionContext {
  id: string;
  name: string;
  scope: string;
  workspace_ids: string[];
}

export interface KnowledgeAtlasServiceDeps {
  ipc: SavaletdClient;
  llm?: LlmGateway;
  /** 动态获取当前是否配置了可用模型（支持 WebUI 热添加模型后立即感知）。 */
  isLlmConfigured?: () => boolean;
  /** 动态提供当前分区列表（纯内存映射，绝不越权放大 visible_scopes）。 */
  getPartitions: () => readonly AtlasPartitionContext[];
  /** 数据存储目录（单测必须传入临时目录）。 */
  data_dir?: string;
  now?: () => number;
  onLog?: (level: "info" | "warn" | "error", event: string, message: string, meta?: Record<string, unknown>) => void;
}

export interface GetOwnerAtlasOptions {
  visible_scopes: readonly string[];
  mode?: AtlasViewMode;
  partition_id?: string | null;
  /** 是否允许在存在待归类文档时触发后台异步增量整理（默认 true）。 */
  trigger_auto_sync?: boolean;
}

export interface RefreshOwnerAtlasOptions {
  visible_scopes: readonly string[];
  partition_id?: string | null;
  strategy: "incremental" | "full";
  mode?: AtlasViewMode;
  /** 是否同时顺带刷新公开 blog-public 独立缓存（当包含公开分区时默认 true）。 */
  sync_public?: boolean;
}

export interface PatchOwnerAtlasNodeOptions {
  visible_scopes: readonly string[];
  node_id: string;
  patch: AtlasNodePatchInput;
  partition_id?: string | null;
  mode?: AtlasViewMode;
}

export interface GetPublicAtlasOptions {
  mode?: AtlasViewMode;
}

export interface KnowledgeAtlasService {
  getOwnerAtlas(options: GetOwnerAtlasOptions): Promise<AtlasGraph>;
  refreshOwnerAtlas(options: RefreshOwnerAtlasOptions): Promise<AtlasGraph>;
  patchOwnerNode(options: PatchOwnerAtlasNodeOptions): Promise<{
    graph: AtlasGraph;
    override: AtlasNodeOverride | null;
    synced_to_public: boolean;
  }>;
  /** 严格只读公开博客图谱：硬编码 visible_scopes = ["blog-public"]，绝不触发在线 LLM 编译。 */
  getPublicAtlas(options?: GetPublicAtlasOptions): Promise<AtlasGraph>;
  /** 供服务端在扫描/增删目录后调用：去抖异步增量更新（含公开图谱独立更新）。 */
  scheduleAutoSync(visibleScopes: readonly string[], partitionId?: string | null): void;
  /** 关闭待执行的去抖定时器（便于进程与单测干净退出）。 */
  dispose(): void;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function computeFilesSnapshot(files: readonly FileRecord[]): string {
  const joined = files
    .map((f) => `${f.doc_id}:${f.content_hash}`)
    .sort((a, b) => a.localeCompare(b))
    .join("\n");
  return `sha256:${sha256(joined)}`;
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await rename(tmp, filePath);
  } catch (error) {
    await rm(filePath, { force: true }).catch(() => undefined);
    try {
      await rename(tmp, filePath);
    } catch {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

const MAX_ATLAS_FILES = 4000;

async function listAtlasFiles(
  ipc: SavaletdClient,
  visibleScopes: readonly string[],
  workspaceId?: string,
  maxFiles = MAX_ATLAS_FILES,
): Promise<FileRecord[]> {
  if (visibleScopes.length === 0) return [];
  const pageSize = 200;
  const files: FileRecord[] = [];
  for (let offset = 0; offset < maxFiles; offset += pageSize) {
    const limit = Math.min(pageSize, maxFiles - offset);
    const page = await ipc.listCatalog({
      visible_scopes: [...visibleScopes],
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
      limit,
      offset,
    });
    const batch = Array.isArray(page.files) ? page.files : [];
    for (const file of batch) {
      if (file.index_state !== "deleted" && visibleScopes.includes(file.visibility)
        && (!workspaceId || file.workspace_id === workspaceId)) {
        files.push(file);
      }
    }
    if (batch.length < limit || offset + batch.length >= page.total) break;
  }
  return files;
}

async function collectRecentActiveDocIds(
  ipc: SavaletdClient,
  visibleScopes: readonly string[],
  files: readonly FileRecord[],
  nowMs: number,
): Promise<Set<string>> {
  const active = new Set<string>();
  const cutoff = nowMs - RECENT_ACTIVE_WINDOW_MS;
  const byFileId = new Map(files.map((f) => [f.file_id, f.doc_id]));

  for (const file of files) {
    const ts = file.source_updated_at ? Date.parse(file.source_updated_at) : Number.NaN;
    if (!Number.isNaN(ts) && ts >= cutoff) active.add(file.doc_id);
  }

  try {
    const recent = await ipc.recentChanges({
      visible_scopes: [...visibleScopes],
      since: new Date(cutoff).toISOString(),
      limit: 120,
    });
    const changes: readonly ChangeRecord[] = Array.isArray(recent.changes) ? recent.changes : [];
    for (const ch of changes) {
      if (ch.change_type === "deleted") continue;
      if (!visibleScopes.includes(ch.visibility)) continue;
      const docId = byFileId.get(ch.file_id);
      if (docId) active.add(docId);
    }
  } catch {
    // 变更接口不可用时退回 source_updated_at 判断，不阻断图谱展示。
  }
  return active;
}

export function partitionsToAtlasContexts(
  partitions: readonly KnowledgePartition[],
): AtlasPartitionContext[] {
  return partitions.map((p) => ({
    id: p.id,
    name: p.name,
    scope: p.scope,
    workspace_ids: p.roots.map((r) => r.workspace_id),
  }));
}

export function createKnowledgeAtlasService(
  deps: KnowledgeAtlasServiceDeps,
): KnowledgeAtlasService {
  const dataDir = deps.data_dir ?? DEFAULT_ATLAS_DATA_DIR;
  const now = deps.now ?? (() => Date.now());
  const inFlight = new Map<string, Promise<void>>();
  const featureMemory = new Map<AtlasAudience, Map<string, AtlasDocFeature>>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function llmAvailable(): boolean {
    if (!deps.llm) return false;
    if (deps.isLlmConfigured) return deps.isLlmConfigured();
    return true;
  }

  function semanticCachePath(audience: AtlasAudience, partitionId: string | null): string {
    if (audience === "public") return join(dataDir, "public-blog.semantic.json");
    if (!partitionId) return join(dataDir, "owner-all.semantic.json");
    return join(dataDir, `owner-part-${stableShortHash(partitionId, 16)}.semantic.json`);
  }

  function featureCachePath(audience: AtlasAudience): string {
    return join(dataDir, `doc-features.${audience}.json`);
  }

  function overridePath(audience: AtlasAudience): string {
    return join(dataDir, `overrides.${audience}.json`);
  }

  async function loadFeatureCache(audience: AtlasAudience): Promise<Map<string, AtlasDocFeature>> {
    const mem = featureMemory.get(audience);
    if (mem) return mem;
    const raw = await readJsonFile<{ features?: Record<string, AtlasDocFeature> }>(
      featureCachePath(audience),
    );
    const map = new Map<string, AtlasDocFeature>();
    if (raw && raw.features && typeof raw.features === "object") {
      for (const [docId, feat] of Object.entries(raw.features)) {
        if (feat && typeof feat.doc_id === "string" && typeof feat.content_hash === "string") {
          map.set(docId, feat);
        }
      }
    }
    featureMemory.set(audience, map);
    return map;
  }

  async function saveFeatureCache(
    audience: AtlasAudience,
    map: Map<string, AtlasDocFeature>,
  ): Promise<void> {
    featureMemory.set(audience, map);
    const record: Record<string, AtlasDocFeature> = {};
    for (const [k, v] of map.entries()) record[k] = v;
    await writeJsonFile(featureCachePath(audience), {
      schema_version: "savalet.atlas_features.v1",
      features: record,
    }).catch(() => undefined);
  }

  function buildResolver(partitions: readonly AtlasPartitionContext[]): PartitionResolver {
    const byWs = new Map<string, AtlasPartitionContext>();
    const byScope = new Map<string, AtlasPartitionContext>();
    for (const p of partitions) {
      byScope.set(p.scope, p);
      for (const wsId of p.workspace_ids) byWs.set(wsId, p);
    }
    return {
      partitionIdFor(file): string {
        return byWs.get(file.workspace_id)?.id ?? byScope.get(file.visibility)?.id ?? `ws:${file.workspace_id}`;
      },
      partitionNameFor(file): string {
        return byWs.get(file.workspace_id)?.name ?? byScope.get(file.visibility)?.name ?? file.workspace_id;
      },
    };
  }

  function buildPartitionOptions(
    allFiles: readonly (FileRecord | CatalogCount)[],
    partitions: readonly AtlasPartitionContext[],
    resolver: PartitionResolver,
    audience: AtlasAudience,
  ): AtlasPartitionOption[] {
    const counts = new Map<string, number>();
    for (const f of allFiles) {
      const pid = resolver.partitionIdFor(f);
      counts.set(pid, (counts.get(pid) ?? 0) + ("file_count" in f ? f.file_count : 1));
    }

    const list: AtlasPartitionOption[] = [];
    const seen = new Set<string>();
    for (const p of partitions) {
      if (audience === "public" && p.scope !== PUBLIC_SCOPE) continue;
      seen.add(p.id);
      list.push({
        id: p.id,
        name: p.name,
        scope: p.scope,
        doc_count: counts.get(p.id) ?? 0,
        is_public: p.scope === PUBLIC_SCOPE,
      });
    }
    for (const [pid, count] of counts.entries()) {
      if (seen.has(pid)) continue;
      const sample = allFiles.find((f) => resolver.partitionIdFor(f) === pid);
      if (audience === "public" && sample?.visibility !== PUBLIC_SCOPE) continue;
      list.push({
        id: pid,
        name: sample ? resolver.partitionNameFor(sample) : pid,
        scope: sample?.visibility ?? pid,
        doc_count: count,
        is_public: sample?.visibility === PUBLIC_SCOPE,
      });
    }
    return list;
  }

  async function readAtlasCatalog(
    visibleScopes: readonly string[],
    partitionId: string | null,
    audience: AtlasAudience,
  ) {
    const partitions = deps.getPartitions();
    const resolver = buildResolver(partitions);
    // Count from the authorized catalog, independently of the bounded graph.
    // Older IPC clients may only support listing, in which case keep the
    // previous bounded behavior without requesting any new scopes.
    const summary = visibleScopes.length
      ? await deps.ipc.catalogSummary?.({ visible_scopes: [...visibleScopes] }).catch(() => undefined)
      : undefined;
    const counts = summary?.workspaces.filter(row => visibleScopes.includes(row.visibility));
    const fallback = counts ? [] : await listAtlasFiles(deps.ipc, visibleScopes);
    const partitionOptions = buildPartitionOptions(counts ?? fallback, partitions, resolver, audience);
    const activePartition = partitionOptions.find(p => p.id === partitionId) ?? null;
    if (partitionId && !activePartition) throw new Error("Atlas partition unavailable");
    let files: FileRecord[];
    if (counts && activePartition) {
      const selected = counts.filter(row => resolver.partitionIdFor(row) === activePartition.id);
      const scopes = [...new Set(selected.map(row => row.visibility))];
      const sameScopes = counts.filter(row => scopes.includes(row.visibility));
      if (sameScopes.length > selected.length && sameScopes.reduce((sum, row) => sum + row.file_count, 0) > MAX_ATLAS_FILES) {
        // Several workspaces can share the same visibility. A large sibling
        // must not exhaust this partition's entire page budget.
        files = [];
        for (const workspace of new Set(selected.map(row => row.workspace_id))) {
          if (files.length >= MAX_ATLAS_FILES) break;
          files.push(...await listAtlasFiles(deps.ipc, scopes, workspace, MAX_ATLAS_FILES - files.length));
        }
      } else {
        files = await listAtlasFiles(deps.ipc, scopes);
      }
    } else if (counts) {
      files = await listAtlasFiles(deps.ipc, visibleScopes);
    } else {
      files = fallback;
    }
    const scopedFiles = activePartition ? files.filter(f => resolver.partitionIdFor(f) === activePartition.id) : files;
    return { resolver, partitionOptions, activePartition, scopedFiles };
  }

  // Feature extraction can span many RPCs. Check the current catalog
  // again before sending a batch or returning a graph assembled earlier.
  async function verifyRoots(files: readonly FileRecord[], visibleScopes: readonly string[]) {
    if (!files.length || !deps.ipc.catalogSummary) return;
    const latest = await deps.ipc.catalogSummary({ visible_scopes: [...visibleScopes] }).catch(error => {
      if (error?.code === "METHOD_NOT_FOUND") return undefined;
      throw error;
    });
    if (!latest) return;
    const visible = new Set(latest.workspaces.map(row => JSON.stringify([row.workspace_id, row.visibility])));
    if (files.some(f => !visible.has(JSON.stringify([f.workspace_id, f.visibility])))) {
      throw new Error("Atlas partition unavailable");
    }
  }

  function computeDeltaDocIds(
    files: readonly FileRecord[],
    cached: AtlasSemanticSnapshot | null,
  ): { addedOrChanged: string[]; removed: string[] } {
    const currentById = new Map(files.map((f) => [f.doc_id, f.content_hash]));
    const prevHashes = cached?.doc_hashes ?? {};
    const prevPending = new Set(cached?.pending_doc_ids ?? []);
    const addedOrChanged: string[] = [];
    const removed: string[] = [];

    for (const [docId, hash] of currentById.entries()) {
      if (prevHashes[docId] !== hash || prevPending.has(docId)) {
        addedOrChanged.push(docId);
      }
    }
    for (const docId of Object.keys(prevHashes)) {
      if (!currentById.has(docId)) removed.push(docId);
    }
    return { addedOrChanged, removed };
  }

  async function runSemanticCompile(params: {
    audience: AtlasAudience;
    visibleScopes: readonly string[];
    partitionId: string | null;
    partitionName: string;
    files: readonly FileRecord[];
    features: readonly AtlasDocFeature[];
    strategy: "incremental" | "full";
  }): Promise<AtlasSemanticSnapshot> {
    const cacheFile = semanticCachePath(params.audience, params.partitionId);
    const scopeKey = `${params.audience}:${params.partitionId ?? "all"}`;
    const snapshotHash = computeFilesSnapshot(params.files);
    const nowIso = new Date(now()).toISOString();
    const cached = await readSemanticCache(cacheFile, params.features);
    const docHashes: Record<string, string> = {};
    for (const f of params.files) docHashes[f.doc_id] = f.content_hash;

    if (params.features.length === 0) {
      const empty: AtlasSemanticSnapshot = {
        schema_version: "savalet.atlas_semantic_cache.v1",
        heuristic_revision: HEURISTIC_REVISION,
        scope_key: scopeKey,
        compiler: "deterministic_semantic",
        degraded: false,
        source_snapshot: snapshotHash,
        compiled_at: nowIso,
        doc_hashes: docHashes,
        pending_doc_ids: [],
        domains: [],
      };
      await writeJsonFile(cacheFile, empty).catch(() => undefined);
      return empty;
    }

    if (!llmAvailable() || !deps.llm) {
      const domains = buildDeterministicSemanticDomains(params.features);
      const degradedSnap: AtlasSemanticSnapshot = {
        schema_version: "savalet.atlas_semantic_cache.v1",
        heuristic_revision: HEURISTIC_REVISION,
        scope_key: scopeKey,
        compiler: "deterministic_semantic",
        degraded: true,
        degraded_reason: "尚未配置可用大模型，当前使用零成本确定性主题归纳",
        source_snapshot: snapshotHash,
        compiled_at: nowIso,
        doc_hashes: docHashes,
        pending_doc_ids: [],
        domains,
      };
      await writeJsonFile(cacheFile, degradedSnap).catch(() => undefined);
      return degradedSnap;
    }

    const delta = computeDeltaDocIds(params.files, cached);
    // A visibility-only reduction (including freeze) must not incur a
    // full model run. Reads build a deterministic view until a new edit
    // or an explicit full refresh. Unfreezing can reuse the original tree.
    if (params.strategy === "incremental" && cached && !delta.addedOrChanged.length && delta.removed.length) {
      return cached;
    }
    await verifyRoots(params.files, params.visibleScopes);
    const canIncremental =
      params.strategy === "incremental" &&
      cached !== null &&
      cached.compiler === "llm_semantic" &&
      cached.domains.length > 0;

    // 若增量变更超过总文档的 50% 或新增文档 > 40 篇，自动升级为全量语义归纳以保持顶层结构均衡。
    const useIncremental =
      canIncremental &&
      delta.addedOrChanged.length <= 40 &&
      delta.addedOrChanged.length <= Math.max(8, Math.floor(params.files.length * 0.5));

    try {
      let domains: AtlasTaxonomyDomain[] | null = null;
      if (useIncremental && delta.addedOrChanged.length === 0) {
        domains = cached!.domains;
      } else if (useIncremental) {
        domains = await compileSemanticIncrementalWithLlm(
          deps.llm,
          cached!.domains,
          params.features,
          delta.addedOrChanged,
          params.partitionName,
        );
      } else {
        domains = await compileSemanticFullWithLlm(deps.llm, params.features, params.partitionName);
      }

      if (domains && domains.length > 0) {
        const fresh: AtlasSemanticSnapshot = {
          schema_version: "savalet.atlas_semantic_cache.v1",
          heuristic_revision: HEURISTIC_REVISION,
          scope_key: scopeKey,
          compiler: "llm_semantic",
          degraded: false,
          source_snapshot: snapshotHash,
          compiled_at: nowIso,
          doc_hashes: docHashes,
          pending_doc_ids: [],
          domains,
        };
        await writeJsonFile(cacheFile, fresh).catch(() => undefined);
        deps.onLog?.("info", "atlas_compiled", `图谱语义整理完成（${params.partitionName}）`, {
          audience: params.audience,
          strategy: useIncremental ? "incremental" : "full",
          docs: params.features.length,
          domains: domains.length,
        });
        return fresh;
      }
      throw new Error("模型未返回有效主题结构");
    } catch (error) {
      const reason = error instanceof Error ? error.message : "模型归纳异常";
      deps.onLog?.("warn", "atlas_compile_degraded", `图谱语义归纳已降级：${reason}`, {
        audience: params.audience,
        partition_id: params.partitionId,
      });
      // 若之前有成功的 LLM 分类树，保留旧树并把变动文档做确定性吸附；否则纯确定性构建。
      const fallbackDomains =
        cached && cached.domains.length > 0
          ? syncDomainsHeuristically(
              cached.domains,
              params.features,
              new Set(delta.addedOrChanged),
              true,
            )
          : buildDeterministicSemanticDomains(params.features);
      const fallbackSnap: AtlasSemanticSnapshot = {
        schema_version: "savalet.atlas_semantic_cache.v1",
        heuristic_revision: HEURISTIC_REVISION,
        scope_key: scopeKey,
        compiler:
          cached && cached.compiler === "llm_semantic" ? "llm_semantic" : "deterministic_semantic",
        degraded: true,
        degraded_reason: `模型归纳暂不可用（${reason.slice(0, 60)}），已平滑降级为确定性主题聚类`,
        source_snapshot: snapshotHash,
        compiled_at: nowIso,
        doc_hashes: cached?.doc_hashes ?? docHashes,
        pending_doc_ids: delta.addedOrChanged,
        domains: fallbackDomains,
      };
      await writeJsonFile(cacheFile, fallbackSnap).catch(() => undefined);
      return fallbackSnap;
    }
  }

  function triggerBackgroundCompile(
    key: string,
    task: () => Promise<void>,
  ): boolean {
    if (inFlight.has(key)) return false;
    const promise = task()
      .catch(() => undefined)
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, promise);
    return true;
  }

  async function buildGraphForRequest(params: {
    audience: AtlasAudience;
    readonly: boolean;
    visibleScopes: readonly string[];
    mode: AtlasViewMode;
    partitionId: string | null;
    allowBackgroundLlm: boolean;
  }): Promise<AtlasGraph> {
    const { resolver, partitionOptions, activePartition, scopedFiles } =
      await readAtlasCatalog(params.visibleScopes, params.partitionId, params.audience);
    const effectivePartitionId = activePartition ? activePartition.id : null;
    const partitionName =
      params.audience === "public"
        ? activePartition?.name ?? "公开博客"
        : activePartition
          ? activePartition.name
          : "全部知识库";

    const cachedFeatures = await loadFeatureCache(params.audience);
    const { features, updatedCache } = await extractDocFeatures({
      ipc: deps.ipc,
      visibleScopes: params.visibleScopes,
      files: scopedFiles,
      cached: cachedFeatures,
      resolver,
      // 公开请求允许按 content_hash 切片补全轻量元数据（极低开销、无 LLM），但严控单次上限
      allowSlice: true,
      maxFreshSlices: params.audience === "public" ? 24 : 48,
    });
    if (updatedCache.size > 0) {
      await saveFeatureCache(params.audience, updatedCache);
    }

    const recentActiveIds = await collectRecentActiveDocIds(
      deps.ipc,
      params.visibleScopes,
      scopedFiles,
      now(),
    );
    const overrides = await readOverrides(overridePath(params.audience));
    await verifyRoots(scopedFiles, params.visibleScopes);
    const nowIso = new Date(now()).toISOString();
    const currentSnapshot = computeFilesSnapshot(scopedFiles);
    const flightKey = `${params.audience}:${effectivePartitionId ?? "all"}`;

    // 纯结构视图：0 LLM 成本，毫秒直出
    if (params.mode === "structure") {
      const domains = buildStructureDomains(features, effectivePartitionId !== null);
      return materializeAtlasGraph({
        audience: params.audience,
        readonly: params.readonly,
        mode: "structure",
        partitionId: effectivePartitionId,
        partitionName,
        partitions: partitionOptions,
        domains,
        features,
        recentlyActiveDocIds: recentActiveIds,
        overrides,
        sync: {
          compiling: inFlight.has(flightKey),
          compiler: "structure",
          degraded: false,
          pending_docs: 0,
          last_compiled_at: nowIso,
          source_snapshot: currentSnapshot,
        },
        nowIso,
      });
    }

    // 语义视图 / 混合视图：优先读取持久化语义缓存并做零成本实时同步
    const cacheFile = semanticCachePath(params.audience, effectivePartitionId);
    const cachedSemantic = await readSemanticCache(cacheFile, features);
    const delta = computeDeltaDocIds(scopedFiles, cachedSemantic);
    const reducedOnly = delta.removed.length > 0 && !delta.addedOrChanged.length;
    const hasDrift =
      !cachedSemantic ||
      cachedSemantic.source_snapshot !== currentSnapshot ||
      delta.addedOrChanged.length > 0 ||
      delta.removed.length > 0 ||
      (llmAvailable() && cachedSemantic.compiler !== "llm_semantic" && scopedFiles.length > 0);

    let semanticDomains: AtlasTaxonomyDomain[];
    let compilerMode: AtlasSyncStatus["compiler"] = "deterministic_semantic";
    let degraded = false;
    let degradedReason: string | undefined;
    let pendingDocs = 0;
    let lastCompiledAt: string | null = cachedSemantic?.compiled_at ?? null;

    if (cachedSemantic && cachedSemantic.domains.length > 0 &&
        (cachedSemantic.compiler === "llm_semantic" || !hasDrift)) {
      const deltaSet = new Set(delta.addedOrChanged);
      semanticDomains =
        delta.addedOrChanged.length > 0 || delta.removed.length > 0
          ? syncDomainsHeuristically(cachedSemantic.domains, features, deltaSet, llmAvailable())
          : cachedSemantic.domains;
      compilerMode = cachedSemantic.compiler;
      degraded = cachedSemantic.degraded;
      degradedReason = cachedSemantic.degraded_reason;
      pendingDocs = llmAvailable() ? delta.addedOrChanged.length : 0;
    } else {
      semanticDomains = buildDeterministicSemanticDomains(features);
      compilerMode = "deterministic_semantic";
      degraded = !llmAvailable() && scopedFiles.length > 0;
      degradedReason = degraded
        ? "尚未配置可用大模型，当前展示零成本确定性主题聚类"
        : undefined;
      pendingDocs = llmAvailable() && !reducedOnly ? scopedFiles.length : 0;
    }

    // 仅允许主人请求在有变更/待升级时异步触发后台增量整理；公开访客请求绝不触发在线 LLM！
    let compiling = inFlight.has(flightKey);
    if (params.allowBackgroundLlm && hasDrift && !reducedOnly && scopedFiles.length > 0 && llmAvailable()) {
      triggerBackgroundCompile(flightKey, async () => {
        await runSemanticCompile({
          audience: params.audience,
          visibleScopes: params.visibleScopes,
          partitionId: effectivePartitionId,
          partitionName,
          files: scopedFiles,
          features,
          strategy: cachedSemantic?.compiler === "llm_semantic" ? "incremental" : "full",
        });
      });
      compiling = true;
    }

    const finalDomains =
      params.mode === "hybrid"
        ? buildHybridDomains(features, semanticDomains)
        : semanticDomains;

    return materializeAtlasGraph({
      audience: params.audience,
      readonly: params.readonly,
      mode: params.mode,
      partitionId: effectivePartitionId,
      partitionName,
      partitions: partitionOptions,
      domains: finalDomains,
      features,
      recentlyActiveDocIds: recentActiveIds,
      overrides,
      sync: {
        compiling,
        compiler: compilerMode,
        degraded,
        ...(degradedReason ? { degraded_reason: degradedReason } : {}),
        pending_docs: pendingDocs,
        last_compiled_at: lastCompiledAt,
        source_snapshot: currentSnapshot,
      },
      nowIso,
    });
  }

  async function getOwnerAtlas(options: GetOwnerAtlasOptions): Promise<AtlasGraph> {
    const mode: AtlasViewMode = options.mode ?? "semantic";
    return buildGraphForRequest({
      audience: "owner",
      readonly: false,
      visibleScopes: options.visible_scopes,
      mode,
      partitionId: options.partition_id ?? null,
      allowBackgroundLlm: options.trigger_auto_sync !== false,
    });
  }

  async function refreshOwnerAtlas(options: RefreshOwnerAtlasOptions): Promise<AtlasGraph> {
    const { resolver, activePartition, scopedFiles } =
      await readAtlasCatalog(options.visible_scopes, options.partition_id ?? null, "owner");
    const effectivePartitionId = activePartition ? activePartition.id : null;
    const partitionName = activePartition ? activePartition.name : "全部知识库";

    const cachedFeatures = await loadFeatureCache("owner");
    const { features, updatedCache } = await extractDocFeatures({
      ipc: deps.ipc,
      visibleScopes: options.visible_scopes,
      files: scopedFiles,
      cached: cachedFeatures,
      resolver,
      allowSlice: true,
      maxFreshSlices: 80,
    });
    await saveFeatureCache("owner", updatedCache);

    await runSemanticCompile({
      audience: "owner",
      visibleScopes: options.visible_scopes,
      partitionId: effectivePartitionId,
      partitionName,
      files: scopedFiles,
      features,
      strategy: options.strategy,
    });

    // 若本次刷新涵盖了公开博客范围，顺带独立编译 `public-blog.semantic.json`（只喂 blog-public 文件）
    const includesPublic =
      options.sync_public !== false &&
      options.visible_scopes.includes(PUBLIC_SCOPE) &&
      (!activePartition || activePartition.is_public);
    if (includesPublic) {
      const publicFiles = activePartition || scopedFiles.length >= MAX_ATLAS_FILES
        ? await listAtlasFiles(deps.ipc, [PUBLIC_SCOPE])
        : scopedFiles.filter((f) => f.visibility === PUBLIC_SCOPE);
      if (publicFiles.length > 0) {
        const pubCached = await loadFeatureCache("public");
        const pubExtracted = await extractDocFeatures({
          ipc: deps.ipc,
          visibleScopes: [PUBLIC_SCOPE],
          files: publicFiles,
          cached: pubCached,
          resolver,
          allowSlice: true,
          maxFreshSlices: 60,
        });
        await saveFeatureCache("public", pubExtracted.updatedCache);
        await runSemanticCompile({
          audience: "public",
          visibleScopes: [PUBLIC_SCOPE],
          partitionId: null,
          partitionName: "公开博客",
          files: publicFiles,
          features: pubExtracted.features,
          strategy: options.strategy,
        });
      }
    }

    return getOwnerAtlas({
      visible_scopes: options.visible_scopes,
      mode: options.mode ?? "semantic",
      partition_id: effectivePartitionId,
      trigger_auto_sync: false,
    });
  }

  async function patchOwnerNode(options: PatchOwnerAtlasNodeOptions): Promise<{
    graph: AtlasGraph;
    override: AtlasNodeOverride | null;
    synced_to_public: boolean;
  }> {
    const mode = options.mode ?? "semantic";
    const currentGraph = await getOwnerAtlas({
      visible_scopes: options.visible_scopes,
      mode,
      partition_id: options.partition_id ?? null,
      trigger_auto_sync: false,
    });

    const targetNode = currentGraph.nodes.find((n) => n.id === options.node_id);
    if (!targetNode || targetNode.kind === "center") {
      throw new Error("ATLAS_NODE_NOT_FOUND");
    }

    // 计算该节点的锚点文档集合，用于全量重编译时无损迁回重命名与钉选
    const anchorDocs: string[] = [];
    if (targetNode.kind === "document" && targetNode.doc_id) {
      anchorDocs.push(targetNode.doc_id);
    } else if (targetNode.kind === "topic") {
      for (const n of currentGraph.nodes) {
        if (n.kind === "document" && n.parent_id === targetNode.id && n.doc_id) {
          anchorDocs.push(n.doc_id);
        }
      }
    } else if (targetNode.kind === "domain") {
      const childTopics = new Set(
        currentGraph.nodes.filter((n) => n.kind === "topic" && n.parent_id === targetNode.id).map((n) => n.id),
      );
      for (const n of currentGraph.nodes) {
        if (n.kind === "document" && n.parent_id && childTopics.has(n.parent_id) && n.doc_id) {
          anchorDocs.push(n.doc_id);
        }
      }
    }

    const nowIso = new Date(now()).toISOString();
    const ownerOverrides = await readOverrides(overridePath("owner"));
    const nextOverride = applyPatchToOverride(
      ownerOverrides.get(options.node_id),
      options.node_id,
      options.patch,
      anchorDocs,
      nowIso,
    );
    if (nextOverride) ownerOverrides.set(options.node_id, nextOverride);
    else ownerOverrides.delete(options.node_id);
    await writeOverrides(overridePath("owner"), ownerOverrides);

    // 仅当主人正在策展公开分区（blog-public）且所有锚点文档均为公开文档时，同步写入公开策展 override，
    // 严格防止任何私有节点名或私有 doc_id 进入 overrides.public.json！
    let syncedToPublic = false;
    const editingPublicPartition =
      options.partition_id !== null &&
      options.partition_id !== undefined &&
      currentGraph.partitions.some((p) => p.id === options.partition_id && p.is_public);
    const editingPublicDoc =
      targetNode.kind === "document" &&
      targetNode.partition_id !== undefined &&
      currentGraph.partitions.some((p) => p.id === targetNode.partition_id && p.is_public);

    if (editingPublicPartition || editingPublicDoc) {
      const publicOverrides = await readOverrides(overridePath("public"));
      const publicAnchorDocs = anchorDocs.filter((docId) => {
        const docNode = currentGraph.nodes.find((n) => n.kind === "document" && n.doc_id === docId);
        return (
          docNode?.partition_id !== undefined &&
          currentGraph.partitions.some((p) => p.id === docNode.partition_id && p.is_public)
        );
      });
      const nextPubOv = applyPatchToOverride(
        publicOverrides.get(options.node_id),
        options.node_id,
        options.patch,
        publicAnchorDocs,
        nowIso,
      );
      if (nextPubOv) publicOverrides.set(options.node_id, nextPubOv);
      else publicOverrides.delete(options.node_id);
      await writeOverrides(overridePath("public"), publicOverrides);
      syncedToPublic = true;
    }

    const updatedGraph = await getOwnerAtlas({
      visible_scopes: options.visible_scopes,
      mode,
      partition_id: options.partition_id ?? null,
      trigger_auto_sync: false,
    });
    return { graph: updatedGraph, override: nextOverride, synced_to_public: syncedToPublic };
  }

  async function getPublicAtlas(options: GetPublicAtlasOptions = {}): Promise<AtlasGraph> {
    const mode: AtlasViewMode = options.mode === "structure" ? "structure" : "semantic";
    // 硬性安全边界：公开访客永远锁死 visible_scopes = ["blog-public"] 且严禁触发在线 LLM！
    return buildGraphForRequest({
      audience: "public",
      readonly: true,
      visibleScopes: [PUBLIC_SCOPE],
      mode,
      partitionId: null,
      allowBackgroundLlm: false,
    });
  }

  function scheduleAutoSync(visibleScopes: readonly string[], partitionId?: string | null): void {
    if (!llmAvailable()) return;
    const key = partitionId ?? "all";
    const existing = debounceTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      debounceTimers.delete(key);
      triggerBackgroundCompile(`auto:${key}`, async () => {
        await refreshOwnerAtlas({
          visible_scopes: [...visibleScopes],
          partition_id: partitionId ?? null,
          strategy: "incremental",
          sync_public: true,
        });
      });
    }, AUTO_SYNC_DEBOUNCE_MS);
    if (typeof timer.unref === "function") timer.unref();
    debounceTimers.set(key, timer);
  }

  function dispose(): void {
    for (const timer of debounceTimers.values()) clearTimeout(timer);
    debounceTimers.clear();
  }

  return {
    getOwnerAtlas,
    refreshOwnerAtlas,
    patchOwnerNode,
    getPublicAtlas,
    scheduleAutoSync,
    dispose,
  };
}
