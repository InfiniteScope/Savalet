import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  KnowledgeGroup,
  KnowledgeOrganization,
  KnowledgePartition,
  PartitionRagOverrides,
  PartitionRoot,
} from "@savalet/contracts";
import { DEFAULT_NOTES_WORKSPACE_ID, type WorkspaceConfig } from "./config.ts";
import { normalizePartitionRagOverrides } from "./rag-settings.ts";

/**
 * 知识库分区（Partition）与分组（Group）持久化存储。
 *
 * 设计原则（借鉴 dsh-knowledge，严守 Savalet 安全边界）：
 * - 分区（KnowledgePartition）是知识库的逻辑归属单元，对应唯一的 `scope`（如 `ws:infblog` 或
 *   `blog-public`），内部可挂载 1 个或多个本机根目录（`PartitionRoot`），同分区内所有目录共享
 *   同一 `scope`，共同参与 RAG 检索与统一 `corpus_profile` 归纳；
 * - 分组（KnowledgeGroup）纯作视觉与心智归类（如“开源项目”），绝不参与 `visible_scopes`、
 *   权限判定或证据溯源；删除分组仅把成员分区退回“未分组”，绝不删除分区或文件。
 */

const SCHEMA_VERSION = "savalet.knowledge_org.v1" as const;

export class KnowledgeOrgError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "KnowledgeOrgError";
    this.code = code;
    this.status = status;
  }
}

export interface KnowledgeOrgStoreOptions {
  file_path?: string;
  /** 是否持久化到磁盘；缺省在传入 `file_path` 时为 `true`，单测隔离模式可设为 `false` 仅驻留内存。 */
  persist?: boolean;
  now?: () => Date;
}

export interface CreateGroupInput {
  name: string;
  description?: string;
}

export interface UpdateGroupInput {
  name?: string;
  description?: string | null;
}

export interface CreatePartitionInput {
  name: string;
  description?: string;
  scope: string;
  group_id?: string | null;
  protected?: boolean;
  root: PartitionRoot;
}

export interface UpdatePartitionInput {
  name?: string;
  description?: string | null;
  group_id?: string | null;
  /** 分区级 RAG 独立覆盖配置；传入 `null` 或空对象则清空并恢复继承全局设置。 */
  rag_overrides?: PartitionRagOverrides | null;
}

interface KnowledgePartitionRoot extends PartitionRoot {
  is_default_notes: boolean;
}

interface HydratedKnowledgePartition extends KnowledgePartition {
  roots: KnowledgePartitionRoot[];
}

export interface KnowledgeOrgStore {
  readonly file_path: string;
  syncWithWorkspaces(workspaces: readonly WorkspaceConfig[], options?: { persist?: boolean }): void;
  list(): { groups: KnowledgeGroup[]; partitions: HydratedKnowledgePartition[] };
  findGroup(groupId: string): KnowledgeGroup | undefined;
  findPartition(partitionId: string): KnowledgePartition | undefined;
  findPartitionByScope(scope: string): KnowledgePartition | undefined;
  findPartitionByWorkspace(workspaceId: string): KnowledgePartition | undefined;
  createGroup(input: CreateGroupInput): KnowledgeGroup;
  updateGroup(groupId: string, input: UpdateGroupInput): KnowledgeGroup;
  deleteGroup(groupId: string): { deleted: KnowledgeGroup; ungrouped_partition_ids: string[] };
  createPartition(input: CreatePartitionInput): KnowledgePartition;
  updatePartition(partitionId: string, input: UpdatePartitionInput): KnowledgePartition;
  deletePartition(partitionId: string): KnowledgePartition;
  addRoot(partitionId: string, root: PartitionRoot): KnowledgePartition;
  removeRoot(partitionId: string, workspaceId: string): KnowledgePartition;
}

function slugify(value: string, fallback: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()
    .slice(0, 28);
  return slug.length > 0 ? slug : fallback;
}

function deterministicPartitionId(scope: string): string {
  if (scope === "blog-public") return "pt_blog_public";
  const hash = createHash("sha256").update(scope).digest("hex").slice(0, 6);
  return `pt_${slugify(scope.replace(/^ws:/, ""), "partition")}_${hash}`;
}

function newRandomId(prefix: "grp" | "pt", name: string): string {
  const suffix = randomBytes(4).toString("hex");
  return `${prefix}_${slugify(name, prefix)}_${suffix}`;
}

function isPublicScope(scope: string): boolean {
  return scope === "blog-public" || scope.startsWith("blog-public:");
}

function cleanName(value: unknown, maxLen = 80): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function cleanDescription(value: unknown, maxLen = 240): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, maxLen);
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeLoadedState(raw: unknown): KnowledgeOrganization {
  const empty: KnowledgeOrganization = {
    schema_version: SCHEMA_VERSION,
    groups: [],
    partitions: [],
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return empty;
  const record = raw as Record<string, unknown>;
  const groups: KnowledgeGroup[] = [];
  const groupIds = new Set<string>();
  if (Array.isArray(record.groups)) {
    for (const item of record.groups) {
      if (typeof item !== "object" || item === null) continue;
      const g = item as Record<string, unknown>;
      const id = typeof g.id === "string" ? g.id.trim() : "";
      const name = cleanName(g.name);
      if (!id || !name || groupIds.has(id)) continue;
      groupIds.add(id);
      const description = cleanDescription(g.description);
      groups.push({
        id,
        name,
        ...(description ? { description } : {}),
        created_at: typeof g.created_at === "string" ? g.created_at : new Date(0).toISOString(),
        updated_at: typeof g.updated_at === "string" ? g.updated_at : new Date(0).toISOString(),
      });
    }
  }

  const partitions: KnowledgePartition[] = [];
  const partitionIds = new Set<string>();
  if (Array.isArray(record.partitions)) {
    for (const item of record.partitions) {
      if (typeof item !== "object" || item === null) continue;
      const p = item as Record<string, unknown>;
      const id = typeof p.id === "string" ? p.id.trim() : "";
      const name = cleanName(p.name);
      const scope = typeof p.scope === "string" ? p.scope.trim() : "";
      if (!id || !name || !scope || partitionIds.has(id)) continue;
      partitionIds.add(id);
      const rawRoots = Array.isArray(p.roots) ? p.roots : [];
      const roots: PartitionRoot[] = [];
      const seenWs = new Set<string>();
      for (const rItem of rawRoots) {
        if (typeof rItem !== "object" || rItem === null) continue;
        const r = rItem as Record<string, unknown>;
        const workspaceId = typeof r.workspace_id === "string" ? r.workspace_id.trim() : "";
        const rootName = cleanName(r.name);
        const rootPath = typeof r.path === "string" ? r.path.trim() : "";
        if (!workspaceId || !rootPath || seenWs.has(workspaceId)) continue;
        seenWs.add(workspaceId);
        roots.push({
          workspace_id: workspaceId,
          name: rootName || workspaceId,
          path: rootPath,
          allow_owner_write: r.allow_owner_write === true,
          added_at: typeof r.added_at === "string" ? r.added_at : new Date(0).toISOString(),
        });
      }
      const groupId =
        typeof p.group_id === "string" && groupIds.has(p.group_id) ? p.group_id : null;
      const description = cleanDescription(p.description);
      const ragOverrides = normalizePartitionRagOverrides(p.rag_overrides);
      partitions.push({
        id,
        name,
        ...(description ? { description } : {}),
        scope,
        group_id: groupId,
        ...(p.protected === true || isPublicScope(scope) ? { protected: true } : {}),
        roots,
        ...(ragOverrides ? { rag_overrides: ragOverrides } : {}),
        created_at: typeof p.created_at === "string" ? p.created_at : new Date(0).toISOString(),
        updated_at: typeof p.updated_at === "string" ? p.updated_at : new Date(0).toISOString(),
      });
    }
  }

  return {
    schema_version: SCHEMA_VERSION,
    groups,
    partitions,
  };
}

function atomicWriteJson(filePath: string, data: KnowledgeOrganization): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tempPath, serialized, "utf8");
    try {
      renameSync(tempPath, filePath);
    } catch {
      writeFileSync(filePath, serialized, "utf8");
      rmSync(tempPath, { force: true });
    }
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

function normalizePathKey(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function createKnowledgeOrgStore(
  options: KnowledgeOrgStoreOptions = {},
): KnowledgeOrgStore {
  const filePath = typeof options.file_path === "string" ? options.file_path.trim() : "";
  const shouldPersist = options.persist !== false && filePath.length > 0;
  const clock = options.now ?? (() => new Date());

  let state: KnowledgeOrganization = {
    schema_version: SCHEMA_VERSION,
    groups: [],
    partitions: [],
  };

  if (shouldPersist && existsSync(filePath)) {
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      state = normalizeLoadedState(raw);
    } catch {
      // 文件损坏时退回空组织态，由后续 syncWithWorkspaces 兜底恢复。
    }
  }

  function persist(): void {
    if (!shouldPersist) return;
    atomicWriteJson(filePath, state);
  }

  function syncWithWorkspaces(
    workspaces: readonly WorkspaceConfig[],
    syncOptions: { persist?: boolean } = {},
  ): void {
    // 保护性护栏：当传入工作区列表为空且已有持久化分区时，绝不静默清空用户已配置的分组与分区元数据
    // （避免启动瞬态配置异常或空配置把所有分区重置回「未分组」）。
    if (workspaces.length === 0 && state.partitions.length > 0) {
      return;
    }

    const nowIso = clock().toISOString();
    const before = JSON.stringify(state);
    const validIds = new Set(workspaces.map((ws) => ws.id));
    const validGroups = new Set(state.groups.map((group) => group.id));

    // 在按 workspace_id 裁剪前备份既有分区的元数据（按 scope 与规范化路径索引），
    // 即使某工作区的 workspace_id 因配置迁移发生变化，也能无损保留其 group_id、自定义名称、描述与 RAG 覆盖。
    const previousByScope = new Map<string, KnowledgePartition>();
    const previousByPath = new Map<string, KnowledgePartition>();
    for (const partition of state.partitions) {
      if (!previousByScope.has(partition.scope)) {
        previousByScope.set(partition.scope, partition);
      }
      for (const root of partition.roots) {
        const key = normalizePathKey(root.path);
        if (key && !previousByPath.has(key)) {
          previousByPath.set(key, partition);
        }
      }
    }

    // 1. 剔除已从配置中移除的目录根，并清理悬空分组引用。
    const nextPartitions: KnowledgePartition[] = [];
    for (const partition of state.partitions) {
      const survivingRoots = partition.roots.filter((root) => validIds.has(root.workspace_id));
      if (survivingRoots.length === 0) continue;
      nextPartitions.push({
        ...partition,
        group_id:
          partition.group_id && validGroups.has(partition.group_id) ? partition.group_id : null,
        ...(partition.protected || isPublicScope(partition.scope) ? { protected: true } : {}),
        roots: survivingRoots,
      });
    }

    // 2. 把当前配置中的每个工作区同步到对应分区（相同 visibility 自动归入同一分区）。
    for (const ws of workspaces) {
      const byWs = nextPartitions.find((partition) =>
        partition.roots.some((root) => root.workspace_id === ws.id),
      );
      if (byWs) {
        const root = byWs.roots.find((item) => item.workspace_id === ws.id);
        if (root) {
          root.path = ws.path;
          root.allow_owner_write = ws.allow_owner_write;
          if (!root.name) root.name = ws.name;
        }
        continue;
      }

      const byScope = nextPartitions.find((partition) => partition.scope === ws.visibility);
      if (byScope) {
        byScope.roots.push({
          workspace_id: ws.id,
          name: ws.name,
          path: ws.path,
          allow_owner_write: ws.allow_owner_write,
          added_at: nowIso,
        });
        byScope.updated_at = nowIso;
        continue;
      }

      // 若按 scope 或规范化目录路径能匹配到迁移前的旧分区，则继承其分组、自定义名称、描述与 RAG 覆盖。
      const inherited =
        previousByScope.get(ws.visibility) ?? previousByPath.get(normalizePathKey(ws.path));
      const inheritedGroupId =
        inherited?.group_id && validGroups.has(inherited.group_id) ? inherited.group_id : null;
      let id =
        inherited && !nextPartitions.some((partition) => partition.id === inherited.id)
          ? inherited.id
          : deterministicPartitionId(ws.visibility);
      while (nextPartitions.some((partition) => partition.id === id)) {
        id = newRandomId("pt", ws.name);
      }
      nextPartitions.push({
        id,
        name: inherited?.name || ws.name,
        ...(inherited?.description ? { description: inherited.description } : {}),
        scope: ws.visibility,
        group_id: inheritedGroupId,
        ...(inherited?.protected || isPublicScope(ws.visibility) ? { protected: true } : {}),
        roots: [
          {
            workspace_id: ws.id,
            name: ws.name,
            path: ws.path,
            allow_owner_write: ws.allow_owner_write,
            added_at: nowIso,
          },
        ],
        ...(inherited?.rag_overrides ? { rag_overrides: structuredClone(inherited.rag_overrides) } : {}),
        created_at: inherited?.created_at ?? nowIso,
        updated_at: nowIso,
      });
    }

    state = {
      schema_version: SCHEMA_VERSION,
      groups: state.groups,
      partitions: nextPartitions,
    };

    const changed = JSON.stringify(state) !== before;
    if (shouldPersist && (syncOptions.persist === true || (changed && existsSync(filePath)))) {
      persist();
    }
  }

  function list(): ReturnType<KnowledgeOrgStore["list"]> {
    return {
      groups: structuredClone(state.groups),
      partitions: structuredClone(state.partitions).map((partition) => ({
        ...partition,
        roots: partition.roots.map((root) => ({
          ...root,
          is_default_notes: root.workspace_id === DEFAULT_NOTES_WORKSPACE_ID,
        })),
      })),
    };
  }

  function findGroup(groupId: string): KnowledgeGroup | undefined {
    const found = state.groups.find((group) => group.id === groupId);
    return found ? structuredClone(found) : undefined;
  }

  function findPartition(partitionId: string): KnowledgePartition | undefined {
    const found = state.partitions.find((partition) => partition.id === partitionId);
    return found ? structuredClone(found) : undefined;
  }

  function findPartitionByScope(scope: string): KnowledgePartition | undefined {
    const found = state.partitions.find((partition) => partition.scope === scope);
    return found ? structuredClone(found) : undefined;
  }

  function findPartitionByWorkspace(workspaceId: string): KnowledgePartition | undefined {
    const found = state.partitions.find((partition) =>
      partition.roots.some((root) => root.workspace_id === workspaceId),
    );
    return found ? structuredClone(found) : undefined;
  }

  function createGroup(input: CreateGroupInput): KnowledgeGroup {
    const name = cleanName(input.name);
    if (!name) {
      throw new KnowledgeOrgError("INVALID_ARGUMENTS", "分组名称不能为空。", 400);
    }
    if (state.groups.some((group) => group.name.toLowerCase() === name.toLowerCase())) {
      throw new KnowledgeOrgError("GROUP_EXISTS", `分组“${name}”已存在。`, 409);
    }
    const nowIso = clock().toISOString();
    const description = cleanDescription(input.description);
    let id = newRandomId("grp", name);
    while (state.groups.some((group) => group.id === id)) {
      id = newRandomId("grp", name);
    }
    const group: KnowledgeGroup = {
      id,
      name,
      ...(description ? { description } : {}),
      created_at: nowIso,
      updated_at: nowIso,
    };
    state.groups.push(group);
    persist();
    return structuredClone(group);
  }

  function updateGroup(groupId: string, input: UpdateGroupInput): KnowledgeGroup {
    const group = state.groups.find((item) => item.id === groupId);
    if (!group) {
      throw new KnowledgeOrgError("GROUP_NOT_FOUND", "分组不存在。", 404);
    }
    if (input.name !== undefined) {
      const name = cleanName(input.name);
      if (!name) {
        throw new KnowledgeOrgError("INVALID_ARGUMENTS", "分组名称不能为空。", 400);
      }
      if (
        state.groups.some(
          (item) => item.id !== groupId && item.name.toLowerCase() === name.toLowerCase(),
        )
      ) {
        throw new KnowledgeOrgError("GROUP_EXISTS", `分组“${name}”已存在。`, 409);
      }
      group.name = name;
    }
    if (input.description !== undefined) {
      const desc = input.description === null ? undefined : cleanDescription(input.description);
      if (desc) group.description = desc;
      else delete group.description;
    }
    group.updated_at = clock().toISOString();
    persist();
    return structuredClone(group);
  }

  function deleteGroup(
    groupId: string,
  ): { deleted: KnowledgeGroup; ungrouped_partition_ids: string[] } {
    const index = state.groups.findIndex((item) => item.id === groupId);
    if (index < 0) {
      throw new KnowledgeOrgError("GROUP_NOT_FOUND", "分组不存在。", 404);
    }
    const [deleted] = state.groups.splice(index, 1);
    const nowIso = clock().toISOString();
    const ungrouped: string[] = [];
    for (const partition of state.partitions) {
      if (partition.group_id === groupId) {
        partition.group_id = null;
        partition.updated_at = nowIso;
        ungrouped.push(partition.id);
      }
    }
    persist();
    return {
      deleted: structuredClone(deleted!),
      ungrouped_partition_ids: ungrouped,
    };
  }

  function createPartition(input: CreatePartitionInput): KnowledgePartition {
    const name = cleanName(input.name);
    const scope = typeof input.scope === "string" ? input.scope.trim() : "";
    if (!name || !scope) {
      throw new KnowledgeOrgError("INVALID_ARGUMENTS", "分区名称与作用域不能为空。", 400);
    }
    if (state.partitions.some((partition) => partition.scope === scope)) {
      throw new KnowledgeOrgError("SCOPE_CONFLICT", `作用域 ${scope} 已被其他分区占用。`, 409);
    }
    const groupId = input.group_id ?? null;
    if (groupId !== null && !state.groups.some((group) => group.id === groupId)) {
      throw new KnowledgeOrgError("GROUP_NOT_FOUND", "指定的分组不存在。", 404);
    }
    const nowIso = clock().toISOString();
    const description = cleanDescription(input.description);
    let id = newRandomId("pt", name);
    while (state.partitions.some((partition) => partition.id === id)) {
      id = newRandomId("pt", name);
    }
    const partition: KnowledgePartition = {
      id,
      name,
      ...(description ? { description } : {}),
      scope,
      group_id: groupId,
      ...(input.protected === true || isPublicScope(scope) ? { protected: true } : {}),
      roots: [structuredClone(input.root)],
      created_at: nowIso,
      updated_at: nowIso,
    };
    state.partitions.push(partition);
    persist();
    return structuredClone(partition);
  }

  function updatePartition(partitionId: string, input: UpdatePartitionInput): KnowledgePartition {
    const partition = state.partitions.find((item) => item.id === partitionId);
    if (!partition) {
      throw new KnowledgeOrgError("PARTITION_NOT_FOUND", "分区不存在。", 404);
    }
    if (input.name !== undefined) {
      const name = cleanName(input.name);
      if (!name) {
        throw new KnowledgeOrgError("INVALID_ARGUMENTS", "分区名称不能为空。", 400);
      }
      partition.name = name;
    }
    if (input.description !== undefined) {
      const desc = input.description === null ? undefined : cleanDescription(input.description);
      if (desc) partition.description = desc;
      else delete partition.description;
    }
    if (input.group_id !== undefined) {
      if (
        input.group_id !== null &&
        !state.groups.some((group) => group.id === input.group_id)
      ) {
        throw new KnowledgeOrgError("GROUP_NOT_FOUND", "指定的分组不存在。", 404);
      }
      partition.group_id = input.group_id;
    }
    if (input.rag_overrides !== undefined) {
      if (input.rag_overrides === null) {
        delete partition.rag_overrides;
      } else {
        const normalized = normalizePartitionRagOverrides(input.rag_overrides);
        if (normalized) partition.rag_overrides = normalized;
        else delete partition.rag_overrides;
      }
    }
    partition.updated_at = clock().toISOString();
    persist();
    return structuredClone(partition);
  }

  function deletePartition(partitionId: string): KnowledgePartition {
    const index = state.partitions.findIndex((item) => item.id === partitionId);
    if (index < 0) {
      throw new KnowledgeOrgError("PARTITION_NOT_FOUND", "分区不存在。", 404);
    }
    const target = state.partitions[index]!;
    if (target.protected || isPublicScope(target.scope)) {
      throw new KnowledgeOrgError("PARTITION_PROTECTED", "受保护的公开分区不可删除。", 403);
    }
    state.partitions.splice(index, 1);
    persist();
    return structuredClone(target);
  }

  function addRoot(partitionId: string, root: PartitionRoot): KnowledgePartition {
    const partition = state.partitions.find((item) => item.id === partitionId);
    if (!partition) {
      throw new KnowledgeOrgError("PARTITION_NOT_FOUND", "分区不存在。", 404);
    }
    if (partition.roots.some((item) => item.workspace_id === root.workspace_id)) {
      throw new KnowledgeOrgError("WORKSPACE_EXISTS", "该目录已存在于此分区中。", 409);
    }
    partition.roots.push(structuredClone(root));
    partition.updated_at = clock().toISOString();
    persist();
    return structuredClone(partition);
  }

  function removeRoot(partitionId: string, workspaceId: string): KnowledgePartition {
    const partition = state.partitions.find((item) => item.id === partitionId);
    if (!partition) {
      throw new KnowledgeOrgError("PARTITION_NOT_FOUND", "分区不存在。", 404);
    }
    const rootIndex = partition.roots.findIndex((item) => item.workspace_id === workspaceId);
    if (rootIndex < 0) {
      throw new KnowledgeOrgError("WORKSPACE_NOT_FOUND", "目录不在此分区中。", 404);
    }
    if (partition.roots.length <= 1) {
      throw new KnowledgeOrgError(
        "LAST_ROOT_FORBIDDEN",
        "最后一个目录不可单独移除，请直接删除该分区。",
        409,
      );
    }
    partition.roots.splice(rootIndex, 1);
    partition.updated_at = clock().toISOString();
    persist();
    return structuredClone(partition);
  }

  return {
    file_path: filePath,
    syncWithWorkspaces,
    list,
    findGroup,
    findPartition,
    findPartitionByScope,
    findPartitionByWorkspace,
    createGroup,
    updateGroup,
    deleteGroup,
    createPartition,
    updatePartition,
    deletePartition,
    addRoot,
    removeRoot,
  };
}
