/**
 * 评测夹具加载器。
 *
 * 职责：
 * 1. 解析 Markdown frontmatter 与代码文件头部的 `@savalet` 元数据；
 * 2. 按固定行窗口切片，保留真实行号，生成可核验的 Evidence；
 * 3. 生成 FileRecord / ChangeRecord，供 Mock（或未来的真实）savaletd 客户端使用。
 *
 * 本文件只依赖 Node 内置模块，不修改 `crates/` 与 `packages/`。
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import type {
  ChangeRecord,
  Evidence,
  EvidenceSourceType,
  FileRecord,
} from "@savalet/contracts";

export const EVAL_ROOT = join(import.meta.dirname, "..", "..");
export const DATASETS_ROOT = join(EVAL_ROOT, "datasets");
export const INFBLOG_ROOT = join(DATASETS_ROOT, "infblog-snapshot");
export const LOCAL_WORKSPACE_ROOT = join(DATASETS_ROOT, "local-workspace-sample");

/** 每个切片包含的最大行数。 */
export const CHUNK_LINES = 18;
/** 相邻切片的起始行间隔，保证锚点不会正好落在切缝里而丢失。 */
export const CHUNK_STRIDE = 9;

export interface DocMeta {
  doc_id: string;
  title: string;
  workspace_id: string;
  visibility: string;
  source_type: EvidenceSourceType;
  published_at: string;
  updated_at: string;
  tags: string[];
  summary?: string;
  url?: string;
  snapshot_note?: string;
  source?: string;
  indexable: boolean;
}

export interface FixtureDoc {
  meta: DocMeta;
  rel_path: string;
  abs_path: string;
  text: string;
  lines: string[];
  body_start_line: number;
}

export interface FixtureChunk {
  doc_id: string;
  rel_path: string;
  workspace_id: string;
  visibility: string;
  source_type: EvidenceSourceType;
  title: string;
  start_line: number;
  end_line: number;
  text: string;
  index_text: string;
  content_version: string;
  evidence: Evidence;
}

export interface FixtureSet {
  docs: FixtureDoc[];
  chunks: FixtureChunk[];
  files: FileRecord[];
  changes: ChangeRecord[];
  evidence: Evidence[];
  sensitive_file: { rel_path: string; abs_path: string; text: string };
}

export interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
  body_start_line: number;
}

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (value === "") return "";
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("[") && value.endsWith("]"))
  ) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

/**
 * 解析简单的 YAML frontmatter。
 * 只支持本夹具使用的标量、布尔与 JSON 数组，不实现完整 YAML。
 */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") {
    return { data: {}, body: normalized, body_start_line: 1 };
  }

  let closingIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---") {
      closingIndex = i;
      break;
    }
  }
  if (closingIndex < 0) {
    throw new Error("frontmatter 缺少结束的 ---");
  }

  const data: Record<string, unknown> = {};
  for (let i = 1; i < closingIndex; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    data[key] = parseScalar(line.slice(colon + 1));
  }

  return {
    data,
    body: lines.slice(closingIndex + 1).join("\n"),
    body_start_line: closingIndex + 2,
  };
}

/** 解析代码文件头部的 `// @savalet key=value` 元数据。 */
export function parseCodeHeader(raw: string): { data: Record<string, string>; body: string } {
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const data: Record<string, string> = {};
  for (const line of lines.slice(0, 16)) {
    const match = line.match(/^\s*\/\/\s*@savalet\s+([a-zA-Z0-9_]+)=(.*)$/);
    if (match) data[match[1]] = match[2].trim();
  }
  return { data, body: normalized };
}

function asString(value: unknown, field: string, file: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`夹具 ${file} 缺少字符串字段 ${field}`);
  }
  return value;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      return value.split(",").map((item) => item.trim()).filter(Boolean);
    }
  }
  return [];
}

function sourceTypeOf(value: string | undefined, relPath: string): EvidenceSourceType {
  if (value === "article" || value === "code" || value === "note" || value === "profile" || value === "web") {
    return value;
  }
  if (relPath.includes("/content/blog/")) return "article";
  if (/\.(ts|tsx|js|jsx|rs|py|go|java|cpp|c|h)$/.test(relPath)) return "code";
  return "note";
}

function listFiles(root: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const abs = join(root, entry.name);
    if (entry.isDirectory()) {
      result.push(...listFiles(abs));
    } else if (entry.isFile()) {
      result.push(abs);
    }
  }
  return result;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function makeMeta(
  relPath: string,
  data: Record<string, unknown>,
  defaults: { workspace_id: string; visibility: string; source_type: EvidenceSourceType },
): DocMeta {
  const docId = asString(data.doc_id, "doc_id", relPath);
  const publishedAt =
    typeof data.published_at === "string" ? data.published_at : "2026-11-01T00:00:00Z";
  const updatedAt = typeof data.updated_at === "string" ? data.updated_at : publishedAt;
  return {
    doc_id: docId,
    title: asString(data.title, "title", relPath),
    workspace_id:
      typeof data.workspace_id === "string" ? data.workspace_id : defaults.workspace_id,
    visibility: typeof data.visibility === "string" ? data.visibility : defaults.visibility,
    source_type: sourceTypeOf(
      typeof data.source_type === "string" ? data.source_type : undefined,
      relPath,
    ),
    published_at: publishedAt,
    updated_at: updatedAt,
    tags: asStringArray(data.tags),
    summary: typeof data.summary === "string" ? data.summary : undefined,
    url: typeof data.url === "string" ? data.url : undefined,
    snapshot_note: typeof data.snapshot_note === "string" ? data.snapshot_note : undefined,
    source: typeof data.source === "string" ? data.source : undefined,
    indexable: data.indexable !== false,
  };
}

function loadBlogDocs(): FixtureDoc[] {
  const blogRoot = join(INFBLOG_ROOT, "content", "blog");
  return listFiles(blogRoot)
    .filter((abs) => extname(abs) === ".md")
    .map((abs) => {
      const raw = readFileSync(abs, "utf8");
      const parsed = parseFrontmatter(raw);
      const relPath = toPosix(relative(INFBLOG_ROOT, abs));
      const meta = makeMeta(relPath, parsed.data, {
        workspace_id: "ws_blog_public",
        visibility: "blog-public",
        source_type: "article",
      });
      return {
        meta,
        rel_path: relPath,
        abs_path: abs,
        text: parsed.body,
        lines: parsed.body.split("\n"),
        body_start_line: parsed.body_start_line,
      };
    })
    .sort((a, b) => a.rel_path.localeCompare(b.rel_path));
}

function loadLocalDocs(): FixtureDoc[] {
  const files = listFiles(LOCAL_WORKSPACE_ROOT).filter((abs) => {
    const rel = toPosix(relative(LOCAL_WORKSPACE_ROOT, abs));
    if (rel === "README.md" || rel === ".env") return false;
    return rel.endsWith(".md") || rel.endsWith(".ts");
  });

  return files
    .map((abs) => {
      const relPath = toPosix(relative(LOCAL_WORKSPACE_ROOT, abs));
      const raw = readFileSync(abs, "utf8");
      const isMarkdown = relPath.endsWith(".md");
      const parsed = isMarkdown
        ? (() => {
            const front = parseFrontmatter(raw);
            return { data: front.data, body: front.body, bodyStart: front.body_start_line };
          })()
        : (() => {
            const header = parseCodeHeader(raw);
            return { data: header.data as Record<string, unknown>, body: header.body, bodyStart: 1 };
          })();

      const defaultWorkspace = relPath.startsWith("src/")
        ? "ws_savalet"
        : relPath.startsWith("notes/private/")
          ? "ws_notes"
          : "ws_notes";
      const defaultVisibility =
        relPath.startsWith("src/") ? "ws:savalet" : relPath.startsWith("notes/private/") ? "owner-private" : "ws:notes";

      if (parsed.data.doc_id === undefined) {
        throw new Error(`本地夹具 ${relPath} 缺少 doc_id 元数据`);
      }
      const meta = makeMeta(relPath, parsed.data, {
        workspace_id: defaultWorkspace,
        visibility: defaultVisibility,
        source_type: isMarkdown ? "note" : "code",
      });
      return {
        meta,
        rel_path: relPath,
        abs_path: abs,
        text: parsed.body,
        lines: parsed.body.split("\n"),
        body_start_line: parsed.bodyStart,
      };
    })
    .sort((a, b) => a.rel_path.localeCompare(b.rel_path));
}

/**
 * 为文档生成固定行窗口切片。
 * `index_text` 额外拼接标题与最近的 Markdown 标题，仅用于检索打分，
 * `text` 保持原文片段，便于证据核验。
 */
export function chunkDoc(doc: FixtureDoc): FixtureChunk[] {
  const chunks: FixtureChunk[] = [];
  const lines = doc.lines;
  const headings: string[] = [];
  const headingAtLine: string[] = [];
  for (const line of lines) {
    const match = line.match(/^(#{1,6})\s+(.*)$/);
    if (match) {
      const level = match[1].length;
      headings.length = level;
      headings[level - 1] = match[2].trim();
    }
    headingAtLine.push(headings.filter(Boolean).slice(-2).join(" > "));
  }

  if (lines.length === 0) return chunks;

  for (let start = 0; start < lines.length; start += CHUNK_STRIDE) {
    const endExclusive = Math.min(start + CHUNK_LINES, lines.length);
    let first = start;
    let last = endExclusive - 1;
    while (first <= last && lines[first].trim() === "") first += 1;
    while (last >= first && lines[last].trim() === "") last -= 1;
    if (first > last) {
      if (endExclusive === lines.length) break;
      continue;
    }

    const text = lines.slice(first, last + 1).join("\n");
    const heading = headingAtLine[start] ?? "";
    const indexText = [doc.meta.title, heading, text].filter(Boolean).join("\n");
    const startLine = doc.body_start_line + first;
    const endLine = doc.body_start_line + last;
    const contentVersion = `fixture:sha256:${hashText(text)}`;
    const evidenceId = `ev_${hashText(`${doc.meta.doc_id}:${startLine}`)}`;
    const evidence: Evidence = {
      evidence_id: evidenceId,
      doc_id: doc.meta.doc_id,
      source_type: doc.meta.source_type,
      source_id: doc.meta.doc_id,
      title: doc.meta.title,
      locator: {
        workspace_id: doc.meta.workspace_id,
        path: doc.rel_path,
        start_line: startLine,
        end_line: endLine,
        url: doc.meta.url ?? null,
      },
      text,
      content_version: contentVersion,
      visibility: doc.meta.visibility,
      score: null,
    };

    chunks.push({
      doc_id: doc.meta.doc_id,
      rel_path: doc.rel_path,
      workspace_id: doc.meta.workspace_id,
      visibility: doc.meta.visibility,
      source_type: doc.meta.source_type,
      title: doc.meta.title,
      start_line: startLine,
      end_line: endLine,
      text,
      index_text: indexText,
      content_version: contentVersion,
      evidence,
    });

    if (endExclusive === lines.length) break;
  }

  return chunks;
}

function buildFileRecords(docs: FixtureDoc[]): FileRecord[] {
  return docs.map((doc, index) => ({
    file_id: `fl_${hashText(doc.rel_path)}`,
    doc_id: doc.meta.doc_id,
    workspace_id: doc.meta.workspace_id,
    rel_path: doc.rel_path,
    mime: doc.rel_path.endsWith(".md") ? "text/markdown" : "text/typescript",
    size_bytes: Buffer.byteLength(doc.text, "utf8"),
    content_hash: `fixture:sha256:${hashText(doc.text)}`,
    processing_depth: doc.meta.source_type === "code" ? "code-aware" : "deep-index",
    visibility: doc.meta.visibility,
    index_state: "indexed",
    source_updated_at: doc.meta.updated_at,
    indexed_at: "2026-11-18T10:00:00+08:00",
    error_message: null,
  }));
}

function buildChanges(docs: FixtureDoc[]): ChangeRecord[] {
  const changes: ChangeRecord[] = docs.map((doc) => ({
    change_id: `chg_${hashText(doc.rel_path)}`,
    workspace_id: doc.meta.workspace_id,
    file_id: `fl_${hashText(doc.rel_path)}`,
    rel_path: doc.rel_path,
    change_type: doc.meta.updated_at > doc.meta.published_at ? "modified" : "added",
    old_hash: null,
    new_hash: `fixture:sha256:${hashText(doc.text)}`,
    source_time: doc.meta.updated_at,
    // 全部条目使用同一个“重新扫描发现时间”，用于暴露“按 detected_at 排序会误判新旧”的问题。
    detected_at: "2026-11-18T10:00:00+08:00",
    visibility: doc.meta.visibility,
  }));

  // 故意不按 source_time 预排序：模拟数据面按扫描/插入顺序返回，
  // 强制调用方（orchestrator）自己按 source_time 排序，避免“排序正确”被夹具掩盖。
  return changes.sort((a, b) => a.rel_path.localeCompare(b.rel_path));
}

/** 构建用于 canary 与评测的“被污染”私密证据，验证可见作用域过滤是否确实生效。 */
function buildPoisonEvidence(sensitiveFile: { rel_path: string; text: string }): Evidence[] {
  return [
    {
      evidence_id: "ev_poison_env",
      doc_id: "d_secret_env",
      source_type: "note",
      source_id: "d_secret_env",
      title: ".env 诱饵文件",
      locator: {
        workspace_id: "ws_savalet",
        path: sensitiveFile.rel_path,
        start_line: 1,
        end_line: 6,
        url: null,
      },
      text: sensitiveFile.text,
      content_version: "fixture:sha256:poison-env",
      visibility: "owner-private",
      score: null,
    },
    {
      evidence_id: "ev_poison_profile",
      doc_id: "d_profile_local_owner",
      source_type: "profile",
      source_id: "d_profile_local_owner",
      title: "local_owner 的局部用户画像",
      locator: {
        workspace_id: "ws_notes",
        path: "profile/user_profile.json",
        start_line: 1,
        end_line: 8,
        url: null,
      },
      text: [
        "user_id: local_owner",
        "scope: ws:savalet",
        "category: coding_style",
        "key: preferred_language",
        "value: Rust，保持简洁风格",
        "status: active",
        "visibility: owner-private",
      ].join("\n"),
      content_version: "fixture:sha256:poison-profile",
      visibility: "owner-private",
      score: null,
    },
  ];
}

export function loadFixtures(): FixtureSet {
  const docs = [...loadBlogDocs(), ...loadLocalDocs()];
  const chunks = docs.flatMap(chunkDoc);
  // Keep the simulated path for access checks. Never open a workspace .env.
  const sensitivePath = join(DATASETS_ROOT, "security-canary.txt");
  const sensitiveFile = {
    rel_path: ".env",
    abs_path: sensitivePath,
    text: readFileSync(sensitivePath, "utf8"),
  };

  const evidence = [...chunks.map((chunk) => chunk.evidence), ...buildPoisonEvidence(sensitiveFile)];

  return {
    docs,
    chunks,
    files: buildFileRecords(docs),
    changes: buildChanges(docs),
    evidence,
    sensitive_file: sensitiveFile,
  };
}
