import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AtlasNode, AtlasNodeOverride, AtlasNodePatchInput } from "@savalet/contracts";

/**
 * 人工编辑（重命名 / 钉选）持久化与无损迁移模块。
 *
 * 规则（对标 D006）：
 * - 人工编辑独立存放于 overrides 文件，与自动编译图谱物理分离；
 * - 主人编辑（overrides.owner.json）与公开策展（overrides.public.json）严格分开，
 *   私有工作区节点与 anchor_doc_ids 绝不混入公开文件；
 * - 全量重新归纳导致主题 ID 变化时，按 anchor_doc_ids 的 Jaccard 相似度（>= 0.5）
 *   自动把用户的重命名与钉选迁回新主题。
 */

interface OverrideFile {
  schema_version: "savalet.atlas_overrides.v1";
  overrides: Record<string, AtlasNodeOverride>;
}

const SCHEMA_VERSION = "savalet.atlas_overrides.v1" as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export async function readOverrides(filePath: string): Promise<Map<string, AtlasNodeOverride>> {
  const map = new Map<string, AtlasNodeOverride>();
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.overrides)) return map;
    for (const [key, val] of Object.entries(parsed.overrides)) {
      if (!isRecord(val) || typeof val.node_id !== "string") continue;
      const entry: AtlasNodeOverride = {
        node_id: val.node_id,
        ...(typeof val.custom_label === "string" && val.custom_label.trim().length > 0
          ? { custom_label: val.custom_label.trim().slice(0, 64) }
          : {}),
        ...(typeof val.pinned === "boolean" ? { pinned: val.pinned } : {}),
        ...(Array.isArray(val.anchor_doc_ids)
          ? {
              anchor_doc_ids: val.anchor_doc_ids
                .filter((id): id is string => typeof id === "string" && id.length > 0)
                .slice(0, 60),
            }
          : {}),
        updated_at: typeof val.updated_at === "string" ? val.updated_at : new Date().toISOString(),
      };
      map.set(key, entry);
    }
  } catch {
    // 文件尚不存在或损坏时返回空表。
  }
  return map;
}

export async function writeOverrides(
  filePath: string,
  overrides: ReadonlyMap<string, AtlasNodeOverride>,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const record: Record<string, AtlasNodeOverride> = {};
  for (const [key, val] of overrides.entries()) {
    if (val.custom_label || val.pinned) {
      record[key] = val;
    }
  }
  const payload: OverrideFile = {
    schema_version: SCHEMA_VERSION,
    overrides: record,
  };
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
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

export function applyPatchToOverride(
  existing: AtlasNodeOverride | undefined,
  nodeId: string,
  patch: AtlasNodePatchInput,
  anchorDocIds: readonly string[],
  nowIso: string,
): AtlasNodeOverride | null {
  const nextLabel =
    patch.custom_label === null
      ? undefined
      : typeof patch.custom_label === "string"
        ? patch.custom_label.trim().slice(0, 64) || undefined
        : existing?.custom_label;
  const nextPinned =
    typeof patch.pinned === "boolean" ? patch.pinned : existing?.pinned ?? false;

  if (!nextLabel && !nextPinned) return null;
  return {
    node_id: nodeId,
    ...(nextLabel ? { custom_label: nextLabel } : {}),
    ...(nextPinned ? { pinned: true } : {}),
    ...(anchorDocIds.length > 0
      ? { anchor_doc_ids: [...new Set(anchorDocIds)].slice(0, 60) }
      : existing?.anchor_doc_ids
        ? { anchor_doc_ids: existing.anchor_doc_ids }
        : {}),
    updated_at: nowIso,
  };
}

function jaccard(a: readonly string[], b: ReadonlySet<string>): number {
  if (a.length === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const item of a) {
    if (b.has(item)) inter += 1;
  }
  const union = a.length + b.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * 将人工编辑（重命名与钉选）应用到图谱节点列表：
 * 1. 先按精确 `node_id` 匹配；
 * 2. 若某条未命中的主题 override 拥有 `anchor_doc_ids`，则对同级别（domain/topic）节点
 *    计算文档重合度，找到最高且 >= 0.5 的节点无损迁回。
 */
export function applyOverridesToNodes(
  nodes: AtlasNode[],
  overrides: ReadonlyMap<string, AtlasNodeOverride>,
  nodeMemberDocs: ReadonlyMap<string, ReadonlySet<string>>,
): AtlasNode[] {
  if (overrides.size === 0) return nodes;
  const matchedOverrideKeys = new Set<string>();
  const matchedNodeIds = new Set<string>();

  const result = nodes.map((node) => {
    const direct = overrides.get(node.id);
    if (!direct) return node;
    matchedOverrideKeys.add(node.id);
    matchedNodeIds.add(node.id);
    return decorateNodeWithOverride(node, direct);
  });

  // 对尚未命中的主题类 override 执行 anchor_doc_ids 迁移匹配。
  for (const [key, ov] of overrides.entries()) {
    if (matchedOverrideKeys.has(key)) continue;
    if (!ov.anchor_doc_ids || ov.anchor_doc_ids.length === 0) continue;
    const wantKind = key.startsWith("domain:")
      ? "domain"
      : key.startsWith("topic:")
        ? "topic"
        : null;
    if (!wantKind) continue;

    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < result.length; i += 1) {
      const candidate = result[i]!;
      if (candidate.kind !== wantKind || matchedNodeIds.has(candidate.id)) continue;
      const members = nodeMemberDocs.get(candidate.id);
      if (!members || members.size === 0) continue;
      const score = jaccard(ov.anchor_doc_ids, members);
      if (score >= 0.5 && score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      const target = result[bestIdx]!;
      matchedNodeIds.add(target.id);
      result[bestIdx] = decorateNodeWithOverride(target, ov);
    }
  }

  return result;
}

function decorateNodeWithOverride(node: AtlasNode, ov: AtlasNodeOverride): AtlasNode {
  const customLabel =
    typeof ov.custom_label === "string" && ov.custom_label.trim().length > 0
      ? ov.custom_label.trim()
      : undefined;
  const renamed = Boolean(customLabel && customLabel !== node.label);
  return {
    ...node,
    ...(renamed ? { original_label: node.original_label ?? node.label, label: customLabel!, renamed: true } : {}),
    pinned: ov.pinned === true ? true : node.pinned,
  };
}
