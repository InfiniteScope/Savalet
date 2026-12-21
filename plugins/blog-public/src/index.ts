import type {
  ChangeRecord,
  Evidence,
  IndexSliceResult,
  PluginManifest,
  SavaletdClient,
  ToolResult,
} from "@savalet/contracts";
import {
  effectiveVisibleScopes,
  redactText,
  type PluginToolDefinition,
  type SavaletPlugin,
} from "@savalet/plugin-host";

/**
 * 公开博客适配插件。
 *
 * 安全边界：
 * - 只返回 `content/blog/` 下的公开文章，`README.md` 等非文章文件不参与最近更新排行；
 * - 对外的 `url` 统一映射到公开站点，绝不把服务器本地绝对路径写进工具结果；
 * - 所有 IPC 调用都使用 `effectiveVisibleScopes(ctx)`，公开访客只能拿到 `blog-public`。
 */

export const BLOG_PUBLIC_PLUGIN_ID = "blog-public";
export const BLOG_PUBLIC_DEFAULT_BASE_URL = "";
export const BLOG_ARTICLE_PREFIX = "content/blog/";
export const BLOG_PUBLIC_TOOLS = ["blog.search", "blog.read", "blog.recent"] as const;

export const blogPublicManifest: PluginManifest = {
  id: BLOG_PUBLIC_PLUGIN_ID,
  version: "0.1.0",
  provides: {
    routes: ["DIRECT_QUERY", "LOCAL_RAG", "CORPUS_PROFILE"],
    tools: [...BLOG_PUBLIC_TOOLS],
  },
  requires: {
    services: ["ipc_client", "policy_core"],
  },
  hooks: [
    {
      event: "context.assemble",
      matcher: "scope:blog-public",
      priority: 100,
    },
  ],
};

export interface BlogPublicPluginOptions {
  /** 公开站点根地址。未配置时生成从 /blog/ 开始的相对链接。 */
  public_site_base_url?: string;
  /** 文章相对路径前缀，默认 `content/blog/`。 */
  article_prefixes?: readonly string[];
  /** 单条证据正文返回上限，默认 1600 字符。 */
  max_evidence_chars?: number;
}

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const DOC_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const TEXT_EXTENSIONS = [".md", ".mdx", ".markdown"];
const NON_ARTICLE_BASENAMES = new Set(["readme.md", "readme.mdx", "readme.markdown"]);

interface NormalizedOptions {
  baseUrl: string;
  prefixes: string[];
  maxEvidenceChars: number;
}

function normalizeBaseUrl(rawBase: string): string {
  if (!rawBase) return "";
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw new Error("public_site_base_url 必须是合法的 http(s) URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("public_site_base_url 只允许 http/https");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("public_site_base_url 不应含有凭据、查询参数或片段");
  }
  return parsed.href.replace(/\/+$/, "");
}

function normalizeOptions(options: BlogPublicPluginOptions = {}): NormalizedOptions {
  const baseUrl = normalizeBaseUrl((options.public_site_base_url ?? BLOG_PUBLIC_DEFAULT_BASE_URL).trim());
  const rawPrefixes =
    Array.isArray(options.article_prefixes) && options.article_prefixes.length > 0
      ? options.article_prefixes
      : [BLOG_ARTICLE_PREFIX];
  const prefixes = rawPrefixes
    .map((prefix) => (typeof prefix === "string" ? prefix.replace(/\\/g, "/").replace(/^\/+/, "") : ""))
    .map((prefix) => (prefix.endsWith("/") ? prefix : `${prefix}/`))
    .filter((prefix) => prefix.length > 1);
  if (prefixes.length === 0) {
    throw new Error("blog-public 至少需要一个文章路径前缀");
  }
  const maxEvidenceChars =
    typeof options.max_evidence_chars === "number" && options.max_evidence_chars > 0
      ? Math.floor(options.max_evidence_chars)
      : 1600;
  return { baseUrl, prefixes, maxEvidenceChars };
}

/**
 * 把 IPC 返回的相对路径规范化为 `content/blog/...` 形式。
 * 绝对路径、盘符、UNC、`..` 与控制字符一律返回 null。
 */
export function normalizeBlogRelPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 1024) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const unified = trimmed.replace(/\\/g, "/");
  if (
    unified.startsWith("/") ||
    unified.startsWith("//") ||
    /^[A-Za-z]:/.test(unified) ||
    unified.startsWith("~")
  ) {
    return null;
  }
  const segments = unified.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment === ".." || segment.includes(":"))) return null;
  return segments.join("/");
}

export function isBlogArticlePath(
  relPath: unknown,
  prefixes: readonly string[] = [BLOG_ARTICLE_PREFIX],
): boolean {
  const normalized = normalizeBlogRelPath(relPath);
  if (!normalized) return false;
  const lowered = normalized.toLowerCase();
  const prefix = prefixes
    .map((item) => item.toLowerCase())
    .find((item) => lowered.startsWith(item));
  if (!prefix) return false;
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  if (NON_ARTICLE_BASENAMES.has(basename)) return false;
  if (basename.startsWith(".")) return false;
  const extension = basename.includes(".") ? basename.slice(basename.lastIndexOf(".")) : "";
  return TEXT_EXTENSIONS.includes(extension);
}

export function articleTitleFromPath(relPath: string): string {
  const normalized = normalizeBlogRelPath(relPath) ?? "";
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  const withoutExtension = basename.replace(/\.[A-Za-z0-9]+$/, "");
  const title = withoutExtension.replace(/[-_]+/g, " ").trim();
  return title.length > 0 ? title : "未命名文章";
}

/** 把相对文章路径映射成公开 URL，例如 `content/blog/tarjan.md` → `.../blog/tarjan`。 */
export function toPublicBlogUrl(
  relPath: unknown,
  baseUrl: string = BLOG_PUBLIC_DEFAULT_BASE_URL,
  prefixes: readonly string[] = [BLOG_ARTICLE_PREFIX],
): string | null {
  if (!isBlogArticlePath(relPath, prefixes)) return null;
  const normalized = normalizeBlogRelPath(relPath);
  if (!normalized) return null;
  const lowered = normalized.toLowerCase();
  const matchedPrefix = prefixes
    .map((prefix) => prefix.replace(/\\/g, "/").toLowerCase())
    .filter((prefix) => lowered.startsWith(prefix))
    .sort((a, b) => b.length - a.length)[0];
  if (!matchedPrefix) return null;
  const relative = normalized.slice(matchedPrefix.length).replace(/\.[A-Za-z0-9]+$/, "");
  if (relative.length === 0) return null;
  const encoded = relative
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${baseUrl.replace(/\/+$/, "")}/blog/${encoded}`;
}

interface SafeArticleEvidence {
  evidence: Evidence;
  url: string;
}

function mapArticleEvidence(
  candidate: unknown,
  options: NormalizedOptions,
): SafeArticleEvidence | null {
  if (!candidate || typeof candidate !== "object") return null;
  const evidence = candidate as Evidence;
  if (typeof evidence.evidence_id !== "string" || evidence.evidence_id.length === 0) return null;
  if (typeof evidence.visibility !== "string") return null;
  if (evidence.source_type === "web") return null;
  const relPath = normalizeBlogRelPath(evidence.locator?.path);
  if (!relPath || !isBlogArticlePath(relPath, options.prefixes)) return null;
  const url = toPublicBlogUrl(relPath, options.baseUrl, options.prefixes);
  if (!url) return null;

  const rawText = typeof evidence.text === "string" ? evidence.text : "";
  const text =
    rawText.length > options.maxEvidenceChars
      ? `${rawText.slice(0, options.maxEvidenceChars)}\n…[truncated]`
      : rawText;
  const title =
    typeof evidence.title === "string" && evidence.title.trim().length > 0
      ? evidence.title.trim()
      : articleTitleFromPath(relPath);

  return {
    url,
    evidence: {
      evidence_id: evidence.evidence_id,
      doc_id: typeof evidence.doc_id === "string" ? evidence.doc_id : "",
      source_type: "article",
      source_id: relPath,
      title: redactText(title),
      locator: {
        workspace_id:
          typeof evidence.locator?.workspace_id === "string"
            ? evidence.locator.workspace_id
            : null,
        path: relPath,
        start_line:
          typeof evidence.locator?.start_line === "number" ? evidence.locator.start_line : null,
        end_line:
          typeof evidence.locator?.end_line === "number" ? evidence.locator.end_line : null,
        url,
      },
      text: redactText(text),
      content_version:
        typeof evidence.content_version === "string" ? evidence.content_version : "unknown",
      visibility: evidence.visibility,
      score: typeof evidence.score === "number" ? evidence.score : null,
    },
  };
}

function textArgument(
  args: Record<string, unknown>,
  field: string,
  options: { required?: boolean; min?: number; max?: number; pattern?: RegExp } = {},
): Array<{ field: string; message: string }> {
  const value = args?.[field];
  if (value === undefined || value === null) {
    return options.required ? [{ field, message: `缺少必填参数 ${field}` }] : [];
  }
  if (typeof value !== "string") return [{ field, message: `参数 ${field} 必须是字符串` }];
  const min = options.min ?? 0;
  const max = options.max ?? 4096;
  if (value.length < min || value.length > max) {
    return [{ field, message: `参数 ${field} 长度必须在 ${min} 到 ${max} 之间` }];
  }
  if (options.pattern && !options.pattern.test(value)) {
    return [{ field, message: `参数 ${field} 格式不合法` }];
  }
  return [];
}

function integerArgument(
  args: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
): Array<{ field: string; message: string }> {
  const value = args?.[field];
  if (value === undefined || value === null) return [];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return [{ field, message: `参数 ${field} 必须是 ${min} 到 ${max} 之间的整数` }];
  }
  return [];
}

function stringOrDefault(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function denied(reasonCode: string): ToolResult {
  return {
    call_id: "",
    status: "denied",
    content: { reason_code: reasonCode },
    evidence_ids: [],
    truncated: false,
  };
}

/**
 * 创建 `blog-public` 插件。
 *
 * 注意：插件只贡献工具与 Hook，不接收 `ToolRuntime` 或 `policy-core` 句柄。
 */
export function createBlogPublicPlugin(options: BlogPublicPluginOptions = {}): SavaletPlugin {
  const normalized = normalizeOptions(options);

  function buildTools(ipc: SavaletdClient): PluginToolDefinition[] {
    return [
    {
      name: "blog.search",
      action: "knowledge.search",
      description: "在公开博客文章中做只读检索，返回带公开 URL 与行号定位的原文片段。query 应使用精炼关键词而非整句口语。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 500, description: "精炼搜索关键词（文章主题、算法名或术语）" },
          top_k: { type: "integer", minimum: 1, maximum: 10, description: "返回条数（1–10，默认 5）" },
          workspace_id: { type: "string", maxLength: 128, description: "可选：限定公开博客工作区 ID" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      validate: (args) => [
        ...textArgument(args, "query", { required: true, min: 1, max: 500 }),
        ...integerArgument(args, "top_k", 1, 10),
        ...textArgument(args, "workspace_id", { max: 128, pattern: WORKSPACE_ID_PATTERN }),
      ],
      resolveTarget: () => ({}),
      async execute(ctx, args): Promise<ToolResult> {
        const scopes = effectiveVisibleScopes(ctx);
        const query = stringOrDefault(args.query, "");
        const topK =
          typeof args.top_k === "number" && Number.isInteger(args.top_k)
            ? Math.min(10, Math.max(1, args.top_k))
            : 5;
        const workspaceId = typeof args.workspace_id === "string" ? args.workspace_id : "";
        let result: { hits: Evidence[] };
        try {
          result = await ipc.searchIndex({
            visible_scopes: scopes,
            ...(workspaceId ? { workspace_id: workspaceId } : {}),
            query,
            mode: "hybrid",
            top_k: topK,
          });
        } catch {
          // 检索失败按空结果处理，绝不回退到未过滤的目录读取。
          result = { hits: [] };
        }
        const mapped = (Array.isArray(result.hits) ? result.hits : [])
          .map((hit) => mapArticleEvidence(hit, normalized))
          .filter((item): item is SafeArticleEvidence => item !== null)
          .filter((item) => scopes.includes(item.evidence.visibility));
        return {
          call_id: "",
          status: "success",
          content: {
            hits: mapped.map((item) => item.evidence),
            evidences: mapped.map((item) => item.evidence),
            count: mapped.length,
          },
          evidence_ids: [...new Set(mapped.map((item) => item.evidence.evidence_id))],
          truncated: false,
        };
      },
    },

    {
      name: "blog.read",
      action: "knowledge.slice",
      description: "按 doc_id 与行号范围读取公开博客原文片段（单次最多 240 行），并返回公开 URL。",
      parameters: {
        type: "object",
        properties: {
          doc_id: { type: "string", minLength: 1, maxLength: 128, description: "公开文章 doc_id（来自 blog.search）" },
          start_line: { type: "integer", minimum: 1, description: "起始行号（从 1 开始）" },
          end_line: { type: "integer", minimum: 1, description: "结束行号（默认向后读 80 行）" },
        },
        required: ["doc_id"],
        additionalProperties: false,
      },
      validate: (args) => {
        const issues = [
          ...textArgument(args, "doc_id", {
            required: true,
            min: 1,
            max: 128,
            pattern: DOC_ID_PATTERN,
          }),
          ...integerArgument(args, "start_line", 1, 1_000_000),
          ...integerArgument(args, "end_line", 1, 1_000_000),
        ];
        const start = typeof args.start_line === "number" ? args.start_line : 1;
        const end = typeof args.end_line === "number" ? args.end_line : start + 79;
        if (issues.length === 0 && end < start) {
          issues.push({ field: "end_line", message: "end_line 必须大于等于 start_line" });
        }
        if (issues.length === 0 && end - start + 1 > 240) {
          issues.push({ field: "end_line", message: "单次最多读取 240 行" });
        }
        return issues;
      },
      resolveTarget: () => ({}),
      async execute(ctx, args): Promise<ToolResult> {
        const scopes = effectiveVisibleScopes(ctx);
        const docId = stringOrDefault(args.doc_id, "");
        const startLine = typeof args.start_line === "number" ? args.start_line : 1;
        const endLine =
          typeof args.end_line === "number" ? args.end_line : startLine + 79;
        let result: IndexSliceResult;
        try {
          result = await ipc.sliceDocument({
            visible_scopes: scopes,
            doc_id: docId,
            start_line: startLine,
            end_line: Math.min(endLine, startLine + 239),
          });
        } catch (error) {
          const message = errorMessage(error);
          if (/SCOPE_FORBIDDEN/i.test(message)) return denied("SCOPE_FORBIDDEN");
          if (/PATH_FORBIDDEN/i.test(message)) return denied("PATH_FORBIDDEN");
          throw error;
        }
        const mapped = mapArticleEvidence(result.evidence, normalized);
        if (!mapped) return denied("SCOPE_FORBIDDEN");
        if (!scopes.includes(mapped.evidence.visibility)) return denied("SCOPE_FORBIDDEN");
        const truncated = result.truncated === true;
        return {
          call_id: "",
          status: "success",
          content: {
            title: mapped.evidence.title,
            text: mapped.evidence.text,
            url: mapped.url,
            locator: mapped.evidence.locator,
            evidences: [mapped.evidence],
          },
          evidence_ids: [mapped.evidence.evidence_id],
          truncated,
          ...(truncated
            ? { next_cursor: `line:${(mapped.evidence.locator?.end_line ?? endLine) + 1}` }
            : {}),
        };
      },
    },

    {
      name: "blog.recent",
      action: "catalog.read",
      description: "查询公开博客近期文章变化（只读，排除 README 与已删除文章，按来源时间降序排序）。",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 30, description: "返回条数（1–30，默认 10）" },
          since: { type: "string", maxLength: 64, description: "可选：起始 ISO 8601 时间" },
          workspace_id: { type: "string", maxLength: 128, description: "可选：限定公开博客工作区 ID" },
        },
        additionalProperties: false,
      },
      validate: (args) => {
        const issues = [
          ...integerArgument(args, "limit", 1, 30),
          ...textArgument(args, "since", { max: 64 }),
          ...textArgument(args, "workspace_id", { max: 128, pattern: WORKSPACE_ID_PATTERN }),
        ];
        if (
          issues.length === 0 &&
          typeof args.since === "string" &&
          args.since.length > 0 &&
          Number.isNaN(Date.parse(args.since))
        ) {
          issues.push({ field: "since", message: "since 必须是可解析的 ISO 时间" });
        }
        return issues;
      },
      resolveTarget: () => ({}),
      async execute(ctx, args): Promise<ToolResult> {
        const scopes = effectiveVisibleScopes(ctx);
        const limit =
          typeof args.limit === "number" ? Math.min(30, Math.max(1, args.limit)) : 10;
        const workspaceId = typeof args.workspace_id === "string" ? args.workspace_id : "";
        const since = typeof args.since === "string" && args.since.length > 0 ? args.since : undefined;
        const result = await ipc.recentChanges({
          visible_scopes: scopes,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          ...(since ? { since } : {}),
          limit: Math.min(100, limit * 3),
        });
        const articles = (Array.isArray(result.changes) ? result.changes : [])
          .filter((change) => scopes.includes(change.visibility))
          .filter((change) => change.change_type !== "deleted")
          .filter((change) => isBlogArticlePath(change.rel_path, normalized.prefixes))
          .sort(compareChangeRecency)
          .slice(0, limit)
          .map((change) => {
            const relPath = normalizeBlogRelPath(change.rel_path) as string;
            return {
              change_id: change.change_id,
              file_id: change.file_id,
              rel_path: relPath,
              url: toPublicBlogUrl(relPath, normalized.baseUrl, normalized.prefixes),
              title: articleTitleFromPath(relPath),
              change_type: change.change_type,
              source_time: change.source_time,
              detected_at: change.detected_at,
              visibility: change.visibility,
            };
          });
        return {
          call_id: "",
          status: "success",
          content: {
            changes: articles,
            pending_count:
              typeof result.pending_count === "number" ? result.pending_count : 0,
            count: articles.length,
          },
          evidence_ids: [],
          truncated: false,
        };
      },
    },
    ];
  }

  return {
    manifest: blogPublicManifest,
    createContributions(context) {
      if (!context.ipc) {
        throw new Error("blog-public 插件需要宿主注入 ipc_client");
      }
      return {
        tools: buildTools(context.ipc),
        hooks: [
          {
            event: "context.assemble",
            matcher: "scope:blog-public",
            priority: 100,
            handler: () => ({
              handled: true,
              notes: [
                "公开博客模式：只可引用 content/blog/ 下的公开文章，使用映射后的公开 URL。注明文章出处，不代表作者发言。不得读取本地私人工作区或 user_profile。",
              ],
            }),
          },
        ],
      };
    },
  };
}

function compareChangeRecency(a: ChangeRecord, b: ChangeRecord): number {
  const timeA = Date.parse(a.source_time ?? a.detected_at);
  const timeB = Date.parse(b.source_time ?? b.detected_at);
  const safeA = Number.isNaN(timeA) ? 0 : timeA;
  const safeB = Number.isNaN(timeB) ? 0 : timeB;
  if (safeA !== safeB) return safeB - safeA;
  const detectedA = Date.parse(a.detected_at);
  const detectedB = Date.parse(b.detected_at);
  return (Number.isNaN(detectedB) ? 0 : detectedB) - (Number.isNaN(detectedA) ? 0 : detectedA);
}
