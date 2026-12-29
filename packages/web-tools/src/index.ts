import type { Evidence, RequestContext } from "@savalet/contracts";

export const WEB_TOOLS_MODULE = "@savalet/web-tools";

export type WebSearchProviderKind =
  | "auto"
  | "bing"
  | "duckduckgo"
  | "tavily"
  | "exa"
  | "brave"
  | "bocha"
  | "searxng";

export type WebSearchFreshness = "day" | "week" | "month" | "year";

export interface WebToolsConfig {
  enabled: boolean;
  timeout_ms: number;
  max_response_bytes: number;
  block_private_networks: boolean;
  /** 搜索后端：auto 自动按已配置 API 密钥 → Bing RSS → DuckDuckGo 降级。 */
  search_provider?: WebSearchProviderKind;
  /** 可选自定义搜索 API Key 环境变量名（不填则自动识别各厂商标准环境变量）。 */
  search_api_key_env?: string;
  /** 可选 SearXNG 公网实例地址（仅 search_provider="searxng" 或 auto 时使用，仍受 SSRF 校验）。 */
  searxng_url?: string;
}

export interface WebFetchOptions {
  /** 返回正文的最大字符数（默认 60000，最小 500）。 */
  max_chars?: number;
  /** 字符偏移量，用于长网页续读。 */
  offset?: number;
}

export interface WebFetchResult {
  url: string;
  title: string;
  markdown: string;
  truncated: boolean;
  /** 可选：网页总 Markdown 字符长度与发布时间元信息。 */
  total_chars?: number;
  published_at?: string;
  evidence: Evidence;
}

export interface WebSearchOptions {
  /** 返回结果条数（1–10，默认 6）。 */
  max_results?: number;
  /** 时效过滤提示（支持 Tavily/Exa/Brave/Bocha 与搜索引擎查询增强）。 */
  freshness?: WebSearchFreshness;
  /** 语言偏好提示（auto | zh | en）。 */
  language?: "auto" | "zh" | "en";
}

export interface WebSearchOutput {
  evidences: Evidence[];
  warnings: string[];
  provider?: string;
  query: string;
}

export interface WebToolsService {
  /**
   * OpenCode 风格轻量安全网页抓取（仅允许 http/https，内置防 SSRF、重定向复检、主正文提取与体积截断）。
   * 返回的 Evidence 必须标记 source_type: "web" 与 visibility: "external-untrusted"。
   */
  fetchUrl(url: string, options?: WebFetchOptions): Promise<WebFetchResult>;

  /**
   * 面向模型工具调用与 WEB_SEARCH 路由的结构化网页搜索（支持多后端与自动容错降级）。
   */
  searchWeb?(
    ctx: RequestContext,
    query: string,
    options?: WebSearchOptions,
  ): Promise<WebSearchOutput>;

  /**
   * 面向 WEB_SEARCH 路由的站外推荐/搜索适配（保留主题词数组签名，内部复用多后端搜索引擎）。
   */
  searchRelated(
    ctx: RequestContext,
    localTopics: readonly string[],
  ): Promise<{ evidences: Evidence[]; warnings: string[] }>;
}

export {
  createWebToolsService,
  downloadEnglishChinesePart,
  fetchArxivFeed,
  fetchArxivAbstract,
  BLOG_FEEDS,
  publisherArticle,
  fetchBlogDocument,
  type BlogSource,
  htmlToMarkdown,
  isBlockedAddress,
  parseBingRss,
  sanitizeSearchQuery,
  WebToolsError,
} from "./service.ts";
export type {
  WebDnsLookup,
  WebDnsRecord,
  WebToolsErrorCode,
  WebToolsOptions,
} from "./service.ts";

export { englishChinesePack } from "./translation-pack.ts";
