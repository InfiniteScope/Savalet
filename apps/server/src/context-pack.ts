import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve, sep } from "node:path";
import type {
  CorpusProfile,
  FileRecord,
  KnowledgeGroup,
  KnowledgePartition,
  RequestContext,
  SavaletdClient,
  UserProfileExport,
} from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";
import type { CorpusProfileService } from "@savalet/profile-corpus";
import type { UserProfileService } from "@savalet/profile-user";

/**
 * 方案三：静态上下文镜像（Static Context Pack）纯程序化编译器（0 LLM 调用）。
 *
 * 产物结构：
 * - `PROFILE.md`：按全局与细分场景整理好的生效用户偏好（绝不泄露密钥、草稿默认隔离）；
 * - `MAP.md`：知识库分组、分区、文档数量与主题速览（可作为任意外部 Agent 的首屏导航）；
 * - `digests/<partition>.md`：各分区结构化目录与代表文档清单（便于云盘同步、Git 镜像或网页端 AI Projects 上传）；
 * - `MANIFEST.json`：机器可读元信息；
 * - `combined_markdown`：单文件合并简报，支持在设置页一键复制或下载到 Claude / ChatGPT / Gemini Projects。
 *
 * 安全红线：
 * - 仅允许本地主人导出（调用方必须先通过 owner 鉴权）；
 * - 导出写盘只覆盖自身清单中的 4 类文件，绝不删除目标目录内任何已有无关文件，并拒绝写入磁盘根或系统目录。
 */

export const CONTEXT_PACK_SCHEMA_VERSION = "savalet.context_pack.v1" as const;

export const CONTEXT_PACK_DOMAINS = [
  { key: "open_source", label: "开源项目与软件工程" },
  { key: "math_modeling", label: "数学建模与科研分析" },
  { key: "ai_agent", label: "AI / Agent / RAG 研发" },
  { key: "design_ui", label: "前端交互与视觉设计" },
  { key: "writing", label: "文档写作与知识整理" },
  { key: "casual_chat", label: "日常闲聊与通识探索" },
] as const;

export interface ContextPackFile {
  rel_path: string;
  content: string;
  bytes: number;
}

export interface ContextPackStats {
  groups_count: number;
  partitions_count: number;
  documents_count: number;
  profile_entries_count: number;
  files_count: number;
  total_bytes: number;
  estimated_combined_tokens: number;
  source_mode: "daemon" | "sqlite_readonly" | "unknown";
}

export interface CompiledContextPack {
  schema_version: typeof CONTEXT_PACK_SCHEMA_VERSION;
  generated_at: string;
  domain_filter: string | null;
  include_drafts: boolean;
  stats: ContextPackStats;
  files: ContextPackFile[];
  combined_markdown: string;
}

export interface CompileContextPackOptions {
  ipc: SavaletdClient;
  allowed_scopes: readonly string[];
  groups?: readonly KnowledgeGroup[];
  partitions?: readonly KnowledgePartition[];
  profile_user?: UserProfileService;
  profile_corpus?: CorpusProfileService;
  user_id?: string;
  domain?: string;
  include_drafts?: boolean;
  max_docs_per_partition?: number;
  source_mode?: "daemon" | "sqlite_readonly" | "unknown";
  now?: () => Date;
}

export interface WriteContextPackResult {
  target_dir: string;
  written_files: Array<{ rel_path: string; bytes: number }>;
  total_bytes: number;
}

export class ContextPackError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "ContextPackError";
    this.code = code;
    this.status = status;
  }
}

function estimateTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

function slugifyPartition(partition: KnowledgePartition, used: Set<string>): string {
  const raw = `${partition.scope.replace(/^ws:/, "")}-${partition.name}`
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9\u4e00-\u9fff_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 48);
  const base = raw.length > 0 ? raw : partition.id;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function makeOwnerContext(
  userId: string,
  allowedScopes: readonly string[],
  nowIso: string,
): RequestContext {
  return {
    request_id: `ctxpack_${Date.now()}`,
    session_id: "context-pack:export",
    message: "export_context_pack",
    received_at: nowIso,
    viewer: {
      role: "owner",
      user_id: userId || "owner",
      visible_scopes: [...allowedScopes],
    },
    location: { kind: "local" },
  };
}

function normalizeDomain(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed === "all") return null;
  if (trimmed === "global") return "global";
  const stripped = trimmed.startsWith("domain:") ? trimmed.slice(7) : trimmed;
  if (!/^[a-z0-9_-]{2,40}$/.test(stripped)) {
    throw new ContextPackError("INVALID_DOMAIN", `场景领域格式不合法：${raw}`);
  }
  return stripped;
}

async function listPartitionFiles(
  ipc: SavaletdClient,
  scopes: readonly string[],
  workspaceIds: readonly string[],
  maxDocs: number,
): Promise<{ files: FileRecord[]; total: number }> {
  const all: FileRecord[] = [];
  let total = 0;
  for (const wsId of workspaceIds) {
    try {
      const res = await ipc.listCatalog({
        visible_scopes: [...scopes],
        workspace_id: wsId,
        limit: Math.min(200, Math.max(20, maxDocs)),
        offset: 0,
      });
      total += res.total;
      for (const file of res.files) {
        if (all.length < maxDocs) all.push(file);
      }
    } catch {
      // 单工作区暂不可读时不阻断整体镜像导出。
    }
  }
  return { files: all, total };
}

async function safeGetCorpusProfile(
  service: CorpusProfileService | undefined,
  ctx: RequestContext,
  scope: string,
  workspaceId: string | undefined,
): Promise<CorpusProfile | null> {
  if (!service || !workspaceId) return null;
  try {
    return await service.getProfile(ctx, scope, workspaceId);
  } catch {
    return null;
  }
}

async function compileProfileMarkdown(
  profileUser: UserProfileService | undefined,
  ctx: RequestContext,
  allowedScopes: readonly string[],
  domainFilter: string | null,
  includeDrafts: boolean,
  nowIso: string,
): Promise<{ markdown: string; entryCount: number }> {
  if (!profileUser) {
    return {
      markdown: [
        "# Savalet 用户偏好画像（PROFILE）",
        `> 生成时间：${nowIso}`,
        "",
        "（当前未启用或暂无已保存的用户偏好画像）",
        "",
      ].join("\n"),
      entryCount: 0,
    };
  }

  const lines: string[] = [
    "# Savalet 用户偏好画像（PROFILE）",
    `> 生成时间：${nowIso} · 模式：${includeDrafts ? "包含待审核草稿" : "仅已生效（active）偏好"}`,
    "> 用途：可直接粘贴为外部 Agent 系统提示词，或放入 Claude / ChatGPT / Gemini Projects 知识文件。",
    "",
  ];
  const seenIds = new Set<string>();

  const exportBlock = async (scopeFilter: string[]): Promise<UserProfileExport | null> => {
    try {
      return await profileUser.exportProfile(ctx, {
        scope_filter: scopeFilter,
        include_drafts: includeDrafts,
      });
    } catch {
      return null;
    }
  };

  if (domainFilter) {
    const filter = domainFilter === "global" ? ["global"] : ["global", `domain:${domainFilter}`];
    const exp = await exportBlock(filter);
    if (exp && exp.entries.length > 0) {
      exp.entries.forEach((e) => seenIds.add(e.entry_id));
      lines.push(redactText(exp.markdown_snippet).trim(), "");
    } else {
      lines.push(`（场景 \`${domainFilter}\` 下暂无生效偏好条目）`, "");
    }
    return { markdown: lines.join("\n"), entryCount: seenIds.size };
  }

  // 1) 全局通用偏好
  const globalExp = await exportBlock(["global"]);
  if (globalExp && globalExp.entries.length > 0) {
    globalExp.entries.forEach((e) => seenIds.add(e.entry_id));
    lines.push("## 全局通用偏好（global）", "", redactText(globalExp.markdown_snippet).trim(), "");
  }

  // 2) 各细分场景专属偏好
  for (const domain of CONTEXT_PACK_DOMAINS) {
    const scope = `domain:${domain.key}`;
    const exp = await exportBlock([scope]);
    const ownEntries = (exp?.entries ?? []).filter((e) => e.scope === scope);
    if (ownEntries.length === 0) continue;
    ownEntries.forEach((e) => seenIds.add(e.entry_id));
    lines.push(`## 场景：${domain.label}（\`${domain.key}\`）`, "");
    for (const entry of ownEntries) {
      const badge = entry.status === "draft" ? "[草稿] " : "";
      lines.push(`- ${badge}**${redactText(entry.key)}**：${redactText(entry.value)}`);
    }
    lines.push("");
  }

  // 3) 工作区级偏好（若有）
  const wsScopes = allowedScopes.filter((s) => s.startsWith("ws:"));
  if (wsScopes.length > 0) {
    const wsExp = await exportBlock(wsScopes);
    const wsOwn = (wsExp?.entries ?? []).filter((e) => !seenIds.has(e.entry_id));
    if (wsOwn.length > 0) {
      wsOwn.forEach((e) => seenIds.add(e.entry_id));
      lines.push("## 工作区定向偏好", "");
      for (const entry of wsOwn) {
        const badge = entry.status === "draft" ? "[草稿] " : "";
        lines.push(
          `- ${badge}\`${entry.scope}\` · **${redactText(entry.key)}**：${redactText(entry.value)}`,
        );
      }
      lines.push("");
    }
  }

  if (seenIds.size === 0) {
    lines.push("（当前暂无生效的用户偏好条目；可在 Savalet「用户画像」中一键从知识库归纳或手动添加）", "");
  }

  return { markdown: lines.join("\n"), entryCount: seenIds.size };
}

function summarizeTopFolders(files: readonly FileRecord[]): Array<{ dir: string; count: number }> {
  const counts = new Map<string, number>();
  for (const file of files) {
    const normalized = file.rel_path.replace(/\\/g, "/");
    const firstSlash = normalized.indexOf("/");
    const top = firstSlash > 0 ? normalized.slice(0, firstSlash) : "(根目录)";
    counts.set(top, (counts.get(top) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([dir, count]) => ({ dir, count }))
    .sort((a, b) => b.count - a.count || a.dir.localeCompare(b.dir))
    .slice(0, 12);
}

/**
 * 纯程序化编译静态上下文镜像（0 LLM 调用）。
 */
export async function compileContextPack(
  options: CompileContextPackOptions,
): Promise<CompiledContextPack> {
  const nowDate = options.now ? options.now() : new Date();
  const nowIso = nowDate.toISOString();
  const domainFilter = normalizeDomain(options.domain);
  const includeDrafts = options.include_drafts === true;
  const maxDocsPerPartition = Math.min(200, Math.max(10, options.max_docs_per_partition ?? 80));
  const allowedScopes = [...new Set(options.allowed_scopes.filter((s) => typeof s === "string" && s.length > 0))];
  const ctx = makeOwnerContext(options.user_id ?? "owner", allowedScopes, nowIso);

  // 1) 编译 PROFILE.md
  const profileResult = await compileProfileMarkdown(
    options.profile_user,
    ctx,
    allowedScopes,
    domainFilter,
    includeDrafts,
    nowIso,
  );

  // 2) 编译各分区摘要与知识库地图 MAP.md
  const groups = options.groups ?? [];
  const groupNameById = new Map(groups.map((g) => [g.id, g.name]));
  const partitions: KnowledgePartition[] =
    options.partitions && options.partitions.length > 0
      ? [...options.partitions]
      : [];

  // 若未传入 partitions（例如最小测试环境），按 allowed_scopes + catalog 反推基础分区列表
  const fallbackFilesByWs = new Map<string, { scope: string; files: FileRecord[] }>();
  if (partitions.length === 0 && allowedScopes.length > 0) {
    try {
      const cat = await options.ipc.listCatalog({
        visible_scopes: allowedScopes,
        limit: 200,
        offset: 0,
      });
      for (const file of cat.files) {
        const entry = fallbackFilesByWs.get(file.workspace_id) ?? {
          scope: file.visibility,
          files: [],
        };
        entry.files.push(file);
        fallbackFilesByWs.set(file.workspace_id, entry);
      }
    } catch {
      // ignore
    }
    for (const [wsId, info] of fallbackFilesByWs.entries()) {
      partitions.push({
        id: `pt_${wsId}`,
        name: wsId.replace(/^ws_/, ""),
        scope: info.scope,
        group_id: null,
        roots: [
          {
            workspace_id: wsId,
            name: wsId,
            path: "",
            allow_owner_write: false,
            added_at: nowIso,
          },
        ],
        created_at: nowIso,
        updated_at: nowIso,
      });
    }
  }

  const usedSlugs = new Set<string>();
  const digestFiles: ContextPackFile[] = [];
  const mapEntries: Array<{
    partition: KnowledgePartition;
    groupName: string;
    slug: string;
    totalDocs: number;
    sampleDocs: FileRecord[];
    corpus: CorpusProfile | null;
  }> = [];

  let totalDocuments = 0;

  for (const partition of partitions) {
    if (!allowedScopes.includes(partition.scope)) continue;
    const wsIds = partition.roots.map((r) => r.workspace_id);
    const { files, total } = await listPartitionFiles(
      options.ipc,
      [partition.scope],
      wsIds,
      maxDocsPerPartition,
    );
    totalDocuments += total;
    const slug = slugifyPartition(partition, usedSlugs);
    const corpus = await safeGetCorpusProfile(
      options.profile_corpus,
      ctx,
      partition.scope,
      wsIds[0],
    );
    const groupName = partition.group_id ? groupNameById.get(partition.group_id) ?? "未分组" : "未分组";

    mapEntries.push({
      partition,
      groupName,
      slug,
      totalDocs: total,
      sampleDocs: files,
      corpus,
    });

    const digestLines: string[] = [
      `# 分区摘要：${redactText(partition.name)}`,
      `- 作用域：\`${partition.scope}\``,
      `- 所属分组：${redactText(groupName)}`,
      `- 已索引文档总数：${total}`,
      ...(partition.description ? [`- 分区说明：${redactText(partition.description)}`] : []),
      "",
    ];

    if (corpus?.summary) {
      digestLines.push("## 内容概览", "", redactText(corpus.summary).trim(), "");
    }
    if (corpus && corpus.themes.length > 0) {
      digestLines.push("## 核心主题");
      for (const theme of corpus.themes.slice(0, 12)) {
        digestLines.push(`- ${redactText(theme.name)}`);
      }
      digestLines.push("");
    }

    const folders = summarizeTopFolders(files);
    if (folders.length > 0) {
      digestLines.push("## 目录结构分布");
      for (const f of folders) {
        digestLines.push(`- \`${redactText(f.dir)}\`（${f.count} 篇样本）`);
      }
      digestLines.push("");
    }

    digestLines.push(`## 代表文档清单（前 ${files.length} / ${total} 篇）`, "");
    if (files.length === 0) {
      digestLines.push("（该分区暂未入库文档）", "");
    } else {
      for (const file of files) {
        const updated = file.source_updated_at?.slice(0, 10) ?? file.indexed_at?.slice(0, 10) ?? "-";
        digestLines.push(
          `- \`${redactText(file.rel_path)}\` · \`${file.doc_id}\` · ${file.index_state} · ${updated}`,
        );
      }
      digestLines.push("");
    }

    const digestContent = digestLines.join("\n");
    digestFiles.push({
      rel_path: `digests/${slug}.md`,
      content: digestContent,
      bytes: Buffer.byteLength(digestContent, "utf8"),
    });
  }

  // 构建 MAP.md
  const mapLines: string[] = [
    "# Savalet 知识库地图（MAP）",
    `> 生成时间：${nowIso} · 分区数：${mapEntries.length} · 编目文档总数：${totalDocuments}`,
    "> 提示：本文件不含宿主机绝对路径与任何密钥，可安全用于跨设备同步或网页端 AI Projects 导航。",
    "",
  ];

  // 按分组归类展示
  const byGroup = new Map<string, typeof mapEntries>();
  for (const item of mapEntries) {
    const list = byGroup.get(item.groupName) ?? [];
    list.push(item);
    byGroup.set(item.groupName, list);
  }
  for (const [groupName, items] of byGroup.entries()) {
    mapLines.push(`## 分组：${redactText(groupName)}`, "");
    for (const item of items) {
      const themesText =
        item.corpus && item.corpus.themes.length > 0
          ? ` · 主题：${item.corpus.themes
              .slice(0, 4)
              .map((t) => redactText(t.name))
              .join(" / ")}`
          : "";
      mapLines.push(
        `### ${redactText(item.partition.name)}（\`${item.partition.scope}\` · ${item.totalDocs} 篇）`,
      );
      mapLines.push(
        `- 详细清单：\`digests/${item.slug}.md\`${themesText}`,
      );
      if (item.partition.description) {
        mapLines.push(`- 说明：${redactText(item.partition.description)}`);
      }
      const top5 = item.sampleDocs.slice(0, 5);
      if (top5.length > 0) {
        mapLines.push(
          `- 近期/代表文件：${top5.map((f) => `\`${redactText(f.rel_path)}\``).join("、")}`,
        );
      }
      mapLines.push("");
    }
  }
  if (mapEntries.length === 0) {
    mapLines.push("（当前尚未挂载任何知识库分区）", "");
  }

  const mapContent = mapLines.join("\n");
  const profileContent = profileResult.markdown;

  // 单文件合并简报（适合 1-click 复制 / 上传到 Claude Projects / ChatGPT / Gemini Gems）
  const combinedSections = [
    profileContent.trim(),
    "---",
    mapContent.trim(),
    "",
  ];
  const combinedMarkdown = combinedSections.join("\n\n");

  const coreFiles: ContextPackFile[] = [
    {
      rel_path: "PROFILE.md",
      content: profileContent,
      bytes: Buffer.byteLength(profileContent, "utf8"),
    },
    {
      rel_path: "MAP.md",
      content: mapContent,
      bytes: Buffer.byteLength(mapContent, "utf8"),
    },
    ...digestFiles,
  ];

  const manifestObj = {
    schema_version: CONTEXT_PACK_SCHEMA_VERSION,
    generated_at: nowIso,
    domain_filter: domainFilter,
    include_drafts: includeDrafts,
    source_mode: options.source_mode ?? "unknown",
    groups_count: groups.length,
    partitions_count: mapEntries.length,
    documents_count: totalDocuments,
    profile_entries_count: profileResult.entryCount,
    files: coreFiles.map((f) => ({ rel_path: f.rel_path, bytes: f.bytes })),
  };
  const manifestContent = `${JSON.stringify(manifestObj, null, 2)}\n`;
  const allFiles: ContextPackFile[] = [
    ...coreFiles,
    {
      rel_path: "MANIFEST.json",
      content: manifestContent,
      bytes: Buffer.byteLength(manifestContent, "utf8"),
    },
  ];
  const totalBytes = allFiles.reduce((sum, f) => sum + f.bytes, 0);

  return {
    schema_version: CONTEXT_PACK_SCHEMA_VERSION,
    generated_at: nowIso,
    domain_filter: domainFilter,
    include_drafts: includeDrafts,
    stats: {
      groups_count: groups.length,
      partitions_count: mapEntries.length,
      documents_count: totalDocuments,
      profile_entries_count: profileResult.entryCount,
      files_count: allFiles.length,
      total_bytes: totalBytes,
      estimated_combined_tokens: estimateTokens(combinedMarkdown),
      source_mode: options.source_mode ?? "unknown",
    },
    files: allFiles,
    combined_markdown: combinedMarkdown,
  };
}

function normalizeDirPath(p: string): string {
  return resolve(p).replace(/[\\/]+$/, "").toLowerCase();
}

/**
 * 校验导出目标目录：拒绝文件系统根、用户家目录根与敏感系统目录，
 * 且只写入 Context Pack 自身的清单文件，绝不删除目标目录内其他文件。
 */
export function validateContextPackTargetDir(rawDir: string): string {
  if (typeof rawDir !== "string" || rawDir.trim().length === 0) {
    throw new ContextPackError("INVALID_TARGET_DIR", "请提供有效的导出目录路径");
  }
  if (/[\u0000-\u001f\u007f]/.test(rawDir)) {
    throw new ContextPackError("INVALID_TARGET_DIR", "目录路径包含非法控制字符");
  }
  const abs = resolve(rawDir.trim());
  const parsed = parse(abs);
  if (normalizeDirPath(abs) === normalizeDirPath(parsed.root)) {
    throw new ContextPackError("FORBIDDEN_TARGET_DIR", "禁止直接导出到磁盘根目录，请指定子文件夹");
  }
  const home = homedir();
  if (home && normalizeDirPath(abs) === normalizeDirPath(home)) {
    throw new ContextPackError("FORBIDDEN_TARGET_DIR", "禁止直接导出到用户家目录根，请指定专门的子目录（如 savalet-context-pack）");
  }
  const lower = abs.replace(/\\/g, "/").toLowerCase();
  if (
    lower === "/etc" ||
    lower.startsWith("/etc/") ||
    lower === "/usr" ||
    lower.startsWith("/usr/") ||
    lower === "/bin" ||
    lower.startsWith("/bin/") ||
    lower.startsWith("c:/windows") ||
    lower.startsWith("c:/program files")
  ) {
    throw new ContextPackError("FORBIDDEN_TARGET_DIR", "禁止导出到系统受保护目录");
  }
  return abs;
}

export function writeContextPackToDir(
  pack: CompiledContextPack,
  rawTargetDir: string,
): WriteContextPackResult {
  const targetDir = validateContextPackTargetDir(rawTargetDir);
  mkdirSync(targetDir, { recursive: true });

  const written: Array<{ rel_path: string; bytes: number }> = [];
  let totalBytes = 0;

  for (const file of pack.files) {
    const safeRel = file.rel_path.replace(/\\/g, "/");
    if (safeRel.startsWith("/") || safeRel.includes("..")) {
      throw new ContextPackError("INVALID_PACK_PATH", `非法包内路径：${file.rel_path}`);
    }
    const dest = resolve(targetDir, safeRel);
    const prefix = targetDir.endsWith(sep) ? targetDir : `${targetDir}${sep}`;
    if (!dest.startsWith(prefix)) {
      throw new ContextPackError("INVALID_PACK_PATH", `包内路径越界：${file.rel_path}`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, file.content, "utf8");
    written.push({ rel_path: safeRel, bytes: file.bytes });
    totalBytes += file.bytes;
  }

  return {
    target_dir: targetDir,
    written_files: written,
    total_bytes: totalBytes,
  };
}

/** 从 `<data_dir>/models.json` 读取本机回环 Embedding 端点（如 Ollama），绝不触碰远端密钥。 */
export function discoverLoopbackEmbeddingEndpoint(
  dataDir: string,
): { url: string; model: string } | null {
  const modelsPath = join(dataDir, "models.json");
  if (!existsSync(modelsPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(modelsPath, "utf8")) as Record<string, unknown>;
    const emb = raw.embedding as Record<string, unknown> | undefined;
    if (!emb || emb.protocol !== "openai") return null;
    const baseUrl = typeof emb.base_url === "string" ? emb.base_url.trim() : "";
    const model = typeof emb.model_id === "string" ? emb.model_id.trim() : "";
    if (!baseUrl || !model) return null;
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const isLoopback =
      host === "localhost" || host === "::1" || host === "127.0.0.1" || /^127\./.test(host);
    if (!isLoopback) return null;
    const clean = baseUrl.replace(/\/+$/, "");
    const url = /\/(?:embeddings|api\/embed(?:dings)?)$/i.test(clean)
      ? clean
      : `${clean}/embeddings`;
    return { url, model };
  } catch {
    return null;
  }
}
