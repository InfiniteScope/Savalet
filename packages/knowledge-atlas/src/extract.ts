import { createHash } from "node:crypto";
import type { FileRecord, SavaletdClient } from "@savalet/contracts";

/**
 * 轻量文档特征提取器（按 content_hash 增量缓存）。
 *
 * 只读取每篇文档前 28 行提取标题、frontmatter tags/categories、目录线索与简短摘要，
 * 避免全量灌入大模型，确保增量图谱编译高速低成本。
 */

export interface AtlasDocFeature {
  doc_id: string;
  workspace_id: string;
  partition_id: string;
  partition_name: string;
  visibility: string;
  rel_path: string;
  mime: string;
  size_bytes: number;
  content_hash: string;
  source_updated_at: string | null;
  title: string;
  summary: string;
  tags: string[];
  categories: string[];
  dir_segments: string[];
  keywords: string[];
}

const SLICE_LINES = 28;
const MAX_SNIPPET_CHARS = 240;
const EXTRACT_CONCURRENCY = 6;
const MAX_FRESH_SLICES_PER_PASS = 48;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "about", "using", "based",
  "notes", "note", "docs", "doc", "index", "readme", "file", "page", "src", "lib", "app",
  "apps", "packages", "crates", "dist", "build", "test", "tests", "spec", "draft", "final",
  "copy", "new", "old", "v1", "v2", "v3", "md", "txt", "pdf", "docx", "pptx", "xlsx",
  "json", "yaml", "yml", "ts", "tsx", "js", "jsx", "rs", "py", "html", "css",
  "一个", "一些", "关于", "基于", "使用", "如何", "总结", "笔记", "记录", "文档", "资料",
  "内容", "部分", "主要", "通过", "以及", "可以", "进行", "实现", "分析", "说明", "介绍",
]);

export function stableShortHash(input: string, len = 10): string {
  return createHash("sha256").update(input).digest("hex").slice(0, len);
}

export function normalizeTag(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^#+/, "")
    .replace(/^["'`[\]()]+|["'`[\](),.;:]+$/g, "")
    .replace(/\s+/g, "-")
    .toLowerCase();
  if (cleaned.length < 2 || cleaned.length > 32) return "";
  if (/^\d+$/.test(cleaned)) return "";
  return cleaned;
}

export function stemFromRelPath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? normalized;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return stem
    .replace(/^\d{4}[-_.]\d{2}[-_.]\d{2}[-_.\s]+/, "")
    .replace(/[_-]+/g, " ")
    .trim() || base;
}

export function dirSegmentsOf(relPath: string): string[] {
  const parts = relPath.replace(/\\/g, "/").split("/").filter((s) => s.length > 0);
  return parts.length > 1 ? parts.slice(0, -1) : [];
}

function parseFrontmatter(text: string): {
  title?: string;
  tags: string[];
  categories: string[];
  bodyStartIndex: number;
} {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if ((lines[0] ?? "").trim() !== "---") {
    return { tags: [], categories: [], bodyStartIndex: 0 };
  }
  let end = -1;
  for (let i = 1; i < Math.min(lines.length, 32); i += 1) {
    if ((lines[i] ?? "").trim() === "---") {
      end = i;
      break;
    }
  }
  if (end < 0) return { tags: [], categories: [], bodyStartIndex: 0 };

  let title: string | undefined;
  const tags: string[] = [];
  const categories: string[] = [];
  let activeList: "tags" | "categories" | null = null;

  for (let i = 1; i < end; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (activeList && /^-\s+/.test(trimmed)) {
      const val = trimmed.replace(/^-\s+/, "").replace(/^["']|["']$/g, "").trim();
      if (val) {
        if (activeList === "tags") tags.push(val);
        else categories.push(val);
      }
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) {
      activeList = null;
      continue;
    }
    const key = (kv[1] ?? "").toLowerCase();
    const rawVal = (kv[2] ?? "").trim();
    activeList = null;

    if (key === "title" && rawVal.length > 0) {
      title = rawVal.replace(/^["']|["']$/g, "").trim();
    } else if (key === "tags" || key === "tag" || key === "keywords") {
      if (rawVal.length === 0) {
        activeList = "tags";
      } else {
        const inline = rawVal.replace(/^\[|\]$/g, "");
        for (const piece of inline.split(/[,，]/)) {
          const item = piece.replace(/^["']|["']$/g, "").trim();
          if (item) tags.push(item);
        }
      }
    } else if (key === "category" || key === "categories" || key === "series" || key === "topic") {
      if (rawVal.length === 0) {
        activeList = "categories";
      } else {
        const inline = rawVal.replace(/^\[|\]$/g, "");
        for (const piece of inline.split(/[,，]/)) {
          const item = piece.replace(/^["']|["']$/g, "").trim();
          if (item) categories.push(item);
        }
      }
    }
  }

  return { title, tags, categories, bodyStartIndex: end + 1 };
}

export function extractKeywords(text: string, limit = 10): string[] {
  const counts = new Map<string, number>();
  // 英文/技术标识符
  const enMatches = text.match(/[A-Za-z][A-Za-z0-9_+#-]{1,24}/g) ?? [];
  for (const token of enMatches) {
    const lower = token.toLowerCase();
    if (lower.length < 2 || STOP_WORDS.has(lower)) continue;
    counts.set(lower, (counts.get(lower) ?? 0) + 1);
  }
  // 中文 2–4 字高频词片段（按标点切分提取紧凑短语）
  const zhChunks = text.match(/[\u4e00-\u9fa5]{2,8}/g) ?? [];
  for (const chunk of zhChunks) {
    if (STOP_WORDS.has(chunk)) continue;
    const key = chunk.length <= 4 ? chunk : chunk.slice(0, 4);
    if (STOP_WORDS.has(key)) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([word]) => word);
}

function extractInlineHashTags(text: string): string[] {
  const matches = text.match(/(?:^|\s)#[\p{L}\p{N}_-]{2,24}(?![\p{L}\p{N}_-])/gu) ?? [];
  const out: string[] = [];
  for (const m of matches) {
    const norm = normalizeTag(m);
    if (norm) out.push(norm);
  }
  return out;
}

export function buildFeatureFromSlice(
  file: FileRecord,
  partitionId: string,
  partitionName: string,
  sliceText: string | null,
): AtlasDocFeature {
  const fallbackTitle = stemFromRelPath(file.rel_path);
  const dirs = dirSegmentsOf(file.rel_path);
  if (!sliceText || sliceText.trim().length === 0) {
    const keywords = extractKeywords(`${fallbackTitle} ${dirs.join(" ")}`, 8);
    return {
      doc_id: file.doc_id,
      workspace_id: file.workspace_id,
      partition_id: partitionId,
      partition_name: partitionName,
      visibility: file.visibility,
      rel_path: file.rel_path,
      mime: file.mime,
      size_bytes: file.size_bytes,
      content_hash: file.content_hash,
      source_updated_at: file.source_updated_at,
      title: fallbackTitle,
      summary: "",
      tags: [],
      categories: [],
      dir_segments: dirs,
      keywords,
    };
  }

  const fm = parseFrontmatter(sliceText);
  const lines = sliceText.replace(/\r\n/g, "\n").split("\n").slice(fm.bodyStartIndex);
  let headingTitle: string | undefined;
  const bodyLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^##\s*Page\s+\d+/i.test(line)) continue;
    if (!headingTitle && /^#\s+(.+)/.test(line)) {
      headingTitle = line.replace(/^#+\s+/, "").replace(/[*`#]+/g, "").trim().slice(0, 80);
      continue;
    }
    if (line.startsWith("```") || line.startsWith("---")) continue;
    const plain = line
      .replace(/^#+\s+/, "")
      .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[*_`>]+/g, "")
      .trim();
    if (plain.length >= 4) bodyLines.push(plain);
    if (bodyLines.join(" ").length >= MAX_SNIPPET_CHARS) break;
  }

  const title = (fm.title || headingTitle || fallbackTitle).slice(0, 80);
  const summary = bodyLines.join(" ").slice(0, MAX_SNIPPET_CHARS).trim();
  const tagSet = new Set<string>();
  for (const t of [...fm.tags, ...extractInlineHashTags(lines.slice(0, 15).join("\n"))]) {
    const norm = normalizeTag(t);
    if (norm) tagSet.add(norm);
  }
  const categories = [...new Set(fm.categories.map((c) => c.trim()).filter((c) => c.length > 0))].slice(0, 4);
  const keywords = extractKeywords(
    `${title} ${categories.join(" ")} ${[...tagSet].join(" ")} ${dirs.join(" ")} ${summary}`,
    12,
  );

  return {
    doc_id: file.doc_id,
    workspace_id: file.workspace_id,
    partition_id: partitionId,
    partition_name: partitionName,
    visibility: file.visibility,
    rel_path: file.rel_path,
    mime: file.mime,
    size_bytes: file.size_bytes,
    content_hash: file.content_hash,
    source_updated_at: file.source_updated_at,
    title,
    summary,
    tags: [...tagSet].slice(0, 8),
    categories,
    dir_segments: dirs,
    keywords,
  };
}

export interface PartitionResolver {
  partitionIdFor(file: Pick<FileRecord, "workspace_id" | "visibility">): string;
  partitionNameFor(file: Pick<FileRecord, "workspace_id" | "visibility">): string;
}

/**
 * 批量提取文档特征：
 * - content_hash 未变化的文档直接命中内存/磁盘缓存（0 次 IPC slice）；
 * - 新增或变更文档按并发上限局部切片，超出单次切片预算时先以路径/标题构造轻量特征，
 *   防止超大知识库首次打开阻塞。
 */
export async function extractDocFeatures(params: {
  ipc: SavaletdClient;
  visibleScopes: readonly string[];
  files: readonly FileRecord[];
  cached: ReadonlyMap<string, AtlasDocFeature>;
  resolver: PartitionResolver;
  allowSlice: boolean;
  maxFreshSlices?: number;
}): Promise<{ features: AtlasDocFeature[]; updatedCache: Map<string, AtlasDocFeature> }> {
  const maxFresh = params.maxFreshSlices ?? MAX_FRESH_SLICES_PER_PASS;
  const updatedCache = new Map<string, AtlasDocFeature>();
  const toSlice: Array<{ index: number; file: FileRecord; partId: string; partName: string }> = [];
  const features: AtlasDocFeature[] = new Array(params.files.length);

  for (let i = 0; i < params.files.length; i += 1) {
    const file = params.files[i]!;
    const partId = params.resolver.partitionIdFor(file);
    const partName = params.resolver.partitionNameFor(file);
    const hit = params.cached.get(file.doc_id);
    if (hit && hit.content_hash === file.content_hash) {
      const refreshed: AtlasDocFeature = {
        ...hit,
        partition_id: partId,
        partition_name: partName,
        source_updated_at: file.source_updated_at,
      };
      features[i] = refreshed;
      updatedCache.set(file.doc_id, refreshed);
    } else if (params.allowSlice && file.index_state === "indexed" && toSlice.length < maxFresh) {
      toSlice.push({ index: i, file, partId, partName });
    } else {
      const quick = buildFeatureFromSlice(file, partId, partName, null);
      features[i] = quick;
      // 未真正切片时仅在非 indexed 文件上缓存，indexed 文件待下次增量切片补全。
      if (file.index_state !== "indexed") {
        updatedCache.set(file.doc_id, quick);
      }
    }
  }

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < toSlice.length) {
      const item = toSlice[cursor];
      cursor += 1;
      if (!item) break;
      let text: string | null = null;
      try {
        const sliced = await params.ipc.sliceDocument({
          visible_scopes: [...params.visibleScopes],
          doc_id: item.file.doc_id,
          start_line: 1,
          end_line: SLICE_LINES,
        });
        if (
          sliced.evidence &&
          typeof sliced.evidence.text === "string" &&
          params.visibleScopes.includes(sliced.evidence.visibility)
        ) {
          text = sliced.evidence.text;
        }
      } catch {
        text = null;
      }
      const feature = buildFeatureFromSlice(item.file, item.partId, item.partName, text);
      features[item.index] = feature;
      updatedCache.set(item.file.doc_id, feature);
    }
  };

  const workers = Array.from(
    { length: Math.min(EXTRACT_CONCURRENCY, toSlice.length) },
    () => worker(),
  );
  await Promise.all(workers);

  return { features, updatedCache };
}
