import type { Evidence, RequestContext } from "@savalet/contracts";

export const WEB_TOOLS_MODULE = "@savalet/web-tools";

export interface WebToolsConfig {
  enabled: boolean;
  timeout_ms: number;
  max_response_bytes: number;
  block_private_networks: boolean;
}

export interface WebFetchResult {
  url: string;
  title: string;
  markdown: string;
  truncated: boolean;
  evidence: Evidence;
}

export interface WebToolsService {
  /**
   * OpenCode 风格轻量安全网页抓取（仅允许 http/https，内置防 SSRF、重定向复检与体积截断）。
   * 返回的 Evidence 必须标记 source_type: "web" 与 visibility: "external-untrusted"。
   */
  fetchUrl(url: string): Promise<WebFetchResult>;

  /**
   * 面向 WEB_SEARCH 路由的站外推荐/搜索适配（可基于公开搜索页抓取或配置端点，失败时安全降级）。
   */
  searchRelated(
    ctx: RequestContext,
    localTopics: readonly string[],
  ): Promise<{ evidences: Evidence[]; warnings: string[] }>;
}

export {
  createWebToolsService,
  fetchArxivFeed,
  BLOG_FEEDS,
  fetchBlogDocument,
  type BlogSource,
  htmlToMarkdown,
  isBlockedAddress,
  WebToolsError,
} from "./service.ts";
export type {
  WebDnsLookup,
  WebDnsRecord,
  WebToolsErrorCode,
  WebToolsOptions,
} from "./service.ts";
