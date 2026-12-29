import { createHash } from "node:crypto";
import { englishChinesePack } from "./translation-pack.ts";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Evidence, RequestContext } from "@savalet/contracts";
import { discoveryFeedOnly } from "@savalet/contracts/discovery";
import type {
  WebFetchOptions,
  WebFetchResult,
  WebSearchFreshness,
  WebSearchOptions,
  WebSearchOutput,
  WebSearchProviderKind,
  WebToolsConfig,
  WebToolsService,
} from "./index.ts";

export type WebToolsErrorCode =
  | "CONFIG_ERROR"
  | "DISABLED"
  | "INVALID_URL"
  | "PROTOCOL_FORBIDDEN"
  | "CREDENTIALS_FORBIDDEN"
  | "PRIVATE_NETWORK_BLOCKED"
  | "DNS_LOOKUP_FAILED"
  | "TIMEOUT"
  | "TOO_MANY_REDIRECTS"
  | "REDIRECT_WITHOUT_LOCATION"
  | "HTTP_ERROR"
  | "FEED_TOO_LARGE"
  | "UNSUPPORTED_CONTENT_TYPE"
  | "FETCH_FAILED";

export class WebToolsError extends Error {
  readonly code: WebToolsErrorCode;
  readonly status: number | undefined;

  constructor(code: WebToolsErrorCode, message: string, status?: number) {
    super(message);
    this.name = "WebToolsError";
    this.code = code;
    this.status = status;
  }
}

export interface WebDnsRecord {
  address: string;
  family?: number;
}

export type WebDnsLookup = (hostname: string) => Promise<readonly WebDnsRecord[]>;

export interface WebToolsOptions {
  fetch_impl?: typeof fetch;
  dns_lookup?: WebDnsLookup;
  /** Local matching against fixed public feeds. No query sent to feed hosts. */
  feed_search?: (topics: readonly string[]) => Promise<SearchResult[]>;
  /** 可选环境变量映射，用于读取搜索 API Key（默认读取 process.env）。 */
  env?: Record<string, string | undefined>;
}

const MAX_REDIRECTS = 3;
const MAX_MARKDOWN_CHARS = 60_000;
const USER_AGENT = "Savalet/0.1 (+https://github.com/InfiniteScope/savalet)";
const DEFAULT_ACCEPT_LANGUAGE = "zh-CN,zh;q=0.9,en;q=0.8";
const RSS_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "application/rss+xml",
  "application/atom+xml",
  "application/xml",
  "text/xml",
]);
const HTML_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "text/html",
  "application/xhtml+xml",
  "application/xml",
  "text/xml",
]);
const TEXT_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/ld+json",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".home.arpa",
  ".lan",
];

const BLOCKED_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "metadata.google.internal",
  "instance-data",
  "metadata",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  laquo: "«",
  raquo: "»",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  middot: "·",
  bull: "•",
  times: "×",
  divide: "÷",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
  pound: "£",
  yen: "¥",
  deg: "°",
  plusmn: "±",
  frac12: "½",
  frac14: "¼",
  frac34: "¾",
  sup2: "²",
  sup3: "³",
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  pi: "π",
  sigma: "σ",
  omega: "ω",
};

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => typeof value === "string" && value.length > 0))];
}

function clampMarkdown(
  value: string,
  maxChars: number = MAX_MARKDOWN_CHARS,
  offset = 0,
): { markdown: string; truncated: boolean; totalChars: number } {
  const safeMax = Math.max(500, Math.min(MAX_MARKDOWN_CHARS, Math.floor(maxChars)));
  const safeOffset = Math.max(0, Math.floor(offset));
  const totalChars = value.length;
  const sliced = safeOffset > 0 ? value.slice(safeOffset) : value;
  if (sliced.length <= safeMax) {
    return { markdown: sliced, truncated: false, totalChars };
  }
  return {
    markdown: `${sliced.slice(0, safeMax)}\n…[truncated]`,
    truncated: true,
    totalChars,
  };
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
      try {
        return String.fromCodePoint(Number.parseInt(hex, 16));
      } catch {
        return "";
      }
    })
    .replace(/&#(\d+);/g, (_match, decimal: string) => {
      try {
        return String.fromCodePoint(Number.parseInt(decimal, 10));
      } catch {
        return "";
      }
    })
    .replace(/&([a-z][a-z0-9]+);/gi, (match: string, name: string) =>
      NAMED_ENTITIES[name.toLowerCase()] ?? match,
    );
}

function stripTags(value: string): string {
  return decodeEntities(value.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function safeHttpUrl(raw: string, base?: string): string | null {
  try {
    const url = new URL(raw, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username.length > 0 || url.password.length > 0) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function extractPrimaryHtmlRegion(html: string): string {
  if (!/<body\b/i.test(html)) return html;
  for (const tag of ["article", "main"] as const) {
    const regex = new RegExp(`<\\s*${tag}\\b[^>]*>([\\s\\S]*?)<\\s*\\/\\s*${tag}\\s*>`, "gi");
    const blocks: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = regex.exec(html)) !== null) {
      if (match[1]) blocks.push(match[1]);
    }
    if (blocks.length > 0) {
      const joined = blocks.join("\n");
      if (stripTags(joined).length >= 240) {
        return joined;
      }
    }
  }
  return html;
}

export function htmlToMarkdown(html: string, baseUrl?: string): string {
  if (typeof html !== "string" || html.length === 0) return "";
  let output = html.replace(/\r\n?/g, "\n");

  output = output
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!doctype[^>]*>/gi, "")
    .replace(
      /<\s*(script|style|noscript|iframe|object|embed|svg|canvas|template)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
      "",
    )
    .replace(/<\s*head[^>]*>[\s\S]*?<\s*\/\s*head\s*>/gi, "");

  output = extractPrimaryHtmlRegion(output);

  // 对完整网页剔除导航栏、页脚与侧边栏噪声；仅在剩余正文充足时生效，避免误删简短页面。
  const withoutChrome = output.replace(
    /<\s*(nav|footer|aside|form|dialog)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
    "",
  );
  if (stripTags(withoutChrome).length >= 120) {
    output = withoutChrome;
  }

  output = output.replace(
    /<\s*a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\s*\/\s*a\s*>/gi,
    (_match: string, doubleQuoted: string | undefined, singleQuoted: string | undefined, bare: string | undefined, inner: string) => {
      const text = stripTags(inner);
      const rawHref = doubleQuoted ?? singleQuoted ?? bare ?? "";
      const resolved = safeHttpUrl(decodeEntities(rawHref), baseUrl);
      if (!text) return resolved ?? "";
      return resolved ? `[${text}](${resolved})` : text;
    },
  );

  output = output.replace(
    /<\s*img\b[^>]*alt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi,
    (_match: string, doubleQuoted: string | undefined, singleQuoted: string | undefined, bare: string | undefined) => {
      const alt = decodeEntities(doubleQuoted ?? singleQuoted ?? bare ?? "").trim();
      return alt ? `![${alt}]` : "";
    },
  );
  output = output.replace(/<\s*img\b[^>]*>/gi, "");

  output = output.replace(
    /<\s*pre\b[^>]*>([\s\S]*?)<\s*\/\s*pre\s*>/gi,
    (_match: string, inner: string) => {
      const code = decodeEntities(inner.replace(/<[^>]*>/g, "")).trim();
      return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : "\n";
    },
  );
  output = output.replace(
    /<\s*code\b[^>]*>([\s\S]*?)<\s*\/\s*code\s*>/gi,
    (_match: string, inner: string) => {
      const code = stripTags(inner);
      return code ? `\`${code}\`` : "";
    },
  );

  for (let level = 1; level <= 6; level += 1) {
    const heading = new RegExp(
      `<\\s*h${level}\\b[^>]*>([\\s\\S]*?)<\\s*\\/\\s*h${level}\\s*>`,
      "gi",
    );
    output = output.replace(heading, (_match: string, inner: string) => {
      const text = stripTags(inner);
      return text ? `\n\n${"#".repeat(level)} ${text}\n\n` : "\n";
    });
  }

  output = output
    .replace(/<\s*blockquote\b[^>]*>/gi, "\n\n> ")
    .replace(/<\s*\/\s*blockquote\s*>/gi, "\n\n")
    .replace(/<\s*li\b[^>]*>/gi, "\n- ")
    .replace(/<\s*\/\s*li\s*>/gi, "\n")
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*hr\s*\/?\s*>/gi, "\n\n---\n\n")
    .replace(/<\s*(strong|b)\b[^>]*>([\s\S]*?)<\s*\/\s*\1\s*>/gi, "**$2**")
    .replace(/<\s*(em|i)\b[^>]*>([\s\S]*?)<\s*\/\s*\1\s*>/gi, "*$2*")
    .replace(/<\s*(p|div|section|article|header|main|aside|nav|footer|tr|table|ul|ol)\b[^>]*>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|section|article|header|main|aside|nav|footer|tr|table|ul|ol)\s*>/gi, "\n")
    .replace(/<\s*(td|th)\b[^>]*>/gi, " | ")
    .replace(/<\s*\/\s*(td|th)\s*>/gi, " ")
    .replace(/<[^>]+>/g, "");

  output = decodeEntities(output)
    .replace(/\u00a0/g, " ")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return output;
}

function extractHtmlTitle(html: string): string {
  const match = /<\s*title\b[^>]*>([\s\S]*?)<\s*\/\s*title\s*>/i.exec(html);
  if (match?.[1]) return stripTags(match[1]).slice(0, 200);
  const ogTitle =
    /<\s*meta\b[^>]*property\s*=\s*["']og:title["'][^>]*content\s*=\s*["']([^"']+)["'][^>]*>/i.exec(
      html,
    ) ??
    /<\s*meta\b[^>]*content\s*=\s*["']([^"']+)["'][^>]*property\s*=\s*["']og:title["'][^>]*>/i.exec(
      html,
    );
  return ogTitle?.[1] ? decodeEntities(ogTitle[1]).trim().slice(0, 200) : "";
}

function normalizeIsoDate(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < 6) return undefined;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return new Date(parsed).toISOString().slice(0, 10);
}

function extractHtmlMetadata(html: string): { description?: string; published_at?: string } {
  const descMatch =
    /<\s*meta\b[^>]*name\s*=\s*["'](?:description|twitter:description)["'][^>]*content\s*=\s*["']([^"']+)["'][^>]*>/i.exec(
      html,
    ) ??
    /<\s*meta\b[^>]*content\s*=\s*["']([^"']+)["'][^>]*name\s*=\s*["'](?:description|twitter:description)["'][^>]*>/i.exec(
      html,
    ) ??
    /<\s*meta\b[^>]*property\s*=\s*["']og:description["'][^>]*content\s*=\s*["']([^"']+)["'][^>]*>/i.exec(
      html,
    );
  const description = descMatch?.[1] ? decodeEntities(descMatch[1]).replace(/\s+/g, " ").trim().slice(0, 400) : undefined;

  const dateMatch =
    /<\s*meta\b[^>]*(?:property|name)\s*=\s*["'](?:article:published_time|datePublished|publishdate|pubdate|DC\.date\.issued)["'][^>]*content\s*=\s*["']([^"']+)["'][^>]*>/i.exec(
      html,
    ) ??
    /<\s*time\b[^>]*datetime\s*=\s*["']([^"']+)["'][^>]*>/i.exec(html);
  const published_at = normalizeIsoDate(dateMatch?.[1]);
  return {
    ...(description ? { description } : {}),
    ...(published_at ? { published_at } : {}),
  };
}

function parseIpv4(value: string): number[] | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const numbers = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (numbers.some((item) => !Number.isInteger(item) || item < 0 || item > 255)) return null;
  return numbers;
}

function parseIpv6(value: string): number[] | null {
  let text = value.toLowerCase().replace(/^\[|\]$/g, "");
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  if (!text.includes(":")) return null;

  if (text.includes(".")) {
    const lastColon = text.lastIndexOf(":");
    const ipv4 = parseIpv4(text.slice(lastColon + 1));
    if (!ipv4) return null;
    const high = ((ipv4[0]! << 8) | ipv4[1]!).toString(16);
    const low = ((ipv4[2]! << 8) | ipv4[3]!).toString(16);
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 0) return null;
  const groups = [
    ...left,
    ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"),
    ...right,
  ];
  if (groups.length !== 8) return null;
  const parsed = groups.map((group) =>
    /^[0-9a-f]{1,4}$/i.test(group) ? Number.parseInt(group, 16) : Number.NaN,
  );
  if (parsed.some((item) => !Number.isInteger(item) || item < 0 || item > 0xffff)) return null;
  return parsed;
}

/** 判断 IP 是否属于内网、环回、链路本地、保留或组播地址。 */
export function isBlockedAddress(address: string): boolean {
  const normalized = typeof address === "string" ? address.trim().replace(/^\[|\]$/g, "") : "";
  const family = isIP(normalized);
  if (family === 4) {
    const octets = parseIpv4(normalized);
    if (!octets) return true;
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b! >= 64 && b! <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a === 192 && b === 88 && c === 99) return true;
    if (a! >= 224) return true;
    return false;
  }

  if (family === 6) {
    const groups = parseIpv6(normalized);
    if (!groups) return true;
    // IPv4-compatible（::/96，含 ::、::1 与 ::127.0.0.1）：全部拒绝。
    if (groups.slice(0, 6).every((group) => group === 0)) return true;
    // IPv4-mapped（::ffff:0:0/96）：提取内嵌 IPv4 并按 IPv4 规则校验。
    if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
      const ipv4 = `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.${groups[7]! & 0xff}`;
      return isBlockedAddress(ipv4);
    }

    // 仅允许明确分配的公网单播段 2000::/3；其余 fec0::/10（site-local）、fc00::/7、fe80::/10、ff00::/8、64:ff9b::/96、100::/64 等保留/私网/未来段默认全拒。
    const first = groups[0]!;
    if ((first & 0xe000) !== 0x2000) return true;

    // 2000::/3 内仍需剔除文档、IETF 特殊用途（含 Teredo/ORCHID/基准测试）、6to4 与废弃 6bone。
    if (first === 0x2001 && groups[1] === 0x0db8) return true; // 2001:db8::/32 documentation
    if (first === 0x2001 && (groups[1]! & 0xfe00) === 0x0000) return true; // 2001:0::/23 IETF protocol assignments (Teredo/ORCHID/benchmarking)
    if (first === 0x2002) return true; // 2002::/16 6to4
    if (first === 0x3ffe) return true; // 3ffe::/16 deprecated 6bone
    return false;
  }

  // 非 IP 字符串交给 DNS 校验；这里保守拒绝明显脏值。
  return normalized.length === 0;
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (BLOCKED_HOSTS.has(host)) return true;
  return BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

interface ValidatedTarget {
  url: URL;
  addresses: string[];
}

interface FetchDocument {
  finalUrl: string;
  status: number;
  bytes: Uint8Array;
  text: string;
  contentType: string;
  title: string;
  truncated: boolean;
}

interface SearchResult {
  url: string;
  title: string;
  snippet: string;
  published_at?: string;
}

function withDeadline<T>(promise: Promise<T>, deadline: number, message: string): Promise<T> {
  const remaining = Math.max(1, deadline - Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new WebToolsError("TIMEOUT", message)), remaining);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function decodeBody(bytes: Uint8Array, contentType: string): string {
  const charsetMatch = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
  const charset = charsetMatch?.[1]?.trim().toLowerCase() ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

async function readLimitedBody(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      if (total + chunk.byteLength > maxBytes) {
        const take = Math.max(0, maxBytes - total);
        if (take > 0) {
          chunks.push(chunk.slice(0, take));
          total += take;
        }
        truncated = true;
        break;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    if (truncated) {
      await reader.cancel().catch(() => undefined);
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

function isDuckDuckGoChallenge(html: string): boolean {
  return /anomaly\.js|bots use duckduckgo|challenge-form|cc=botnet/i.test(html);
}

function parseSearchResults(html: string, baseUrl: string): SearchResult[] {
  if (!html || isDuckDuckGoChallenge(html)) return [];
  const results: SearchResult[] = [];
  const anchorRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(html)) !== null) {
    const attributes = match[1] ?? "";
    const className = /class\s*=\s*["']([^"']*)["']/i.exec(attributes)?.[1] ?? "";
    if (!/(?:result__a|result-link)/i.test(className)) continue;
    const href =
      /href\s*=\s*["']([^"']+)["']/i.exec(attributes)?.[1] ??
      /href\s*=\s*([^\s>]+)/i.exec(attributes)?.[1];
    if (!href) continue;

    let candidate: URL;
    try {
      candidate = new URL(decodeEntities(href), baseUrl);
    } catch {
      continue;
    }
    if (
      candidate.hostname.endsWith("duckduckgo.com") &&
      candidate.pathname.startsWith("/l/")
    ) {
      const uddg = candidate.searchParams.get("uddg");
      if (uddg) {
        try {
          candidate = new URL(uddg);
        } catch {
          continue;
        }
      }
    }
    if (candidate.protocol !== "http:" && candidate.protocol !== "https:") continue;
    if (candidate.username.length > 0 || candidate.password.length > 0) continue;

    const title = stripTags(match[2] ?? "").slice(0, 200);
    if (title.length === 0) continue;

    const tail = html.slice(anchorRegex.lastIndex, anchorRegex.lastIndex + 4000);
    const snippetMatch =
      /<(?:a|div|span|td)\b[^>]*class\s*=\s*["'][^"']*(?:result__snippet|result-snippet)[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span|td)>/i.exec(
        tail,
      );
    const snippet = snippetMatch?.[1] ? stripTags(snippetMatch[1]).slice(0, 600) : "";
    results.push({ url: candidate.toString(), title, snippet });
    if (results.length >= 10) break;
  }
  return results;
}

function unwrapCdata(raw: string): string {
  const trimmed = raw.trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(trimmed);
  return cdata?.[1] ?? trimmed;
}

function unwrapBingLink(rawUrl: string): string | null {
  let candidate: URL;
  try {
    candidate = new URL(rawUrl);
  } catch {
    return null;
  }
  if (candidate.hostname.endsWith("bing.com") && candidate.pathname.startsWith("/ck/a")) {
    const encoded = candidate.searchParams.get("u");
    if (encoded && encoded.startsWith("a1")) {
      try {
        const b64 = encoded.slice(2).replace(/-/g, "+").replace(/_/g, "/");
        const decoded = Buffer.from(b64, "base64").toString("utf8");
        candidate = new URL(decoded);
      } catch {
        return null;
      }
    }
  }
  if (candidate.protocol !== "http:" && candidate.protocol !== "https:") return null;
  if (candidate.username.length > 0 || candidate.password.length > 0) return null;
  return candidate.toString();
}

/** 解析 Bing RSS 搜索结果（结构化 XML，无需抓取不稳定 HTML 类名）。 */
export function parseBingRss(xml: string, maxResults = 10): SearchResult[] {
  if (typeof xml !== "string" || !/<item\b/i.test(xml)) return [];
  const results: SearchResult[] = [];
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const titleRaw = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(block)?.[1] ?? "";
    const linkRaw = /<link\b[^>]*>([\s\S]*?)<\/link>/i.exec(block)?.[1] ?? "";
    const descRaw = /<description\b[^>]*>([\s\S]*?)<\/description>/i.exec(block)?.[1] ?? "";
    const dateRaw = /<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i.exec(block)?.[1];

    const url = unwrapBingLink(decodeEntities(unwrapCdata(linkRaw)).trim());
    if (!url) continue;
    const title = stripTags(unwrapCdata(titleRaw)).slice(0, 200);
    if (!title) continue;
    const snippet = stripTags(unwrapCdata(descRaw)).slice(0, 800);
    const published_at = normalizeIsoDate(dateRaw ? unwrapCdata(dateRaw) : undefined);
    results.push({
      url,
      title,
      snippet,
      ...(published_at ? { published_at } : {}),
    });
    if (results.length >= maxResults) break;
  }
  return results;
}

function sanitizeTopic(value: string): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/(?:[A-Za-z]:[\\/]|\/)[^\s，。；;]+/g, " ")
    .replace(/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g, " ")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16})\b/g, " ")
    .replace(/\b(api[_-]?key|access[_-]?key|secret|password|passwd|token)\b\s*[:=]\s*[^\s,;]+/gi, " ")
    .replace(/\.env\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

/** 清洗发往站外搜索引擎的查询词，剥离本地路径、邮箱、密钥与控制字符。 */
export function sanitizeSearchQuery(value: string): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/(?:[A-Za-z]:[\\/]|\/)[^\s，。；;]+/g, " ")
    .replace(/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g, " ")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}|tvly-[A-Za-z0-9_-]{8,})\b/g, " ")
    .replace(/\b(api[_-]?key|access[_-]?key|secret|password|passwd|token)\b\s*[:=]\s*[^\s,;]+/gi, " ")
    .replace(/\.env\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function canonicalResultKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`.toLowerCase();
  } catch {
    return rawUrl.toLowerCase();
  }
}

function buildSearchEvidence(result: SearchResult, index: number, provider?: string): Evidence {
  const datePrefix = result.published_at ? `[发布日期: ${result.published_at}] ` : "";
  const body = `${result.title}\n\n${datePrefix}${result.snippet}`.trim().slice(0, 2400);
  const contentVersion = `sha256:${sha256(`${result.url}\n${result.title}\n${result.snippet}`)}`;
  const urlHash = sha256(result.url).slice(0, 16);
  const host = (() => {
    try {
      return new URL(result.url).hostname;
    } catch {
      return "unknown";
    }
  })();
  return {
    evidence_id: `ev_web_${urlHash}_${index}`,
    doc_id: `d_web_${urlHash}`,
    source_type: "web",
    source_id: provider ? `web-search:${provider}:${host}` : `web-search:${host}`,
    title: result.title || result.url,
    locator: { workspace_id: null, path: null, url: result.url },
    text: body,
    content_version: contentVersion,
    visibility: "external-untrusted",
    score: null,
  };
}

function createService(config: WebToolsConfig, options: WebToolsOptions = {}) {
  if (!config || typeof config !== "object") {
    throw new WebToolsError("CONFIG_ERROR", "缺少 WebToolsConfig");
  }
  if (typeof config.timeout_ms !== "number" || !Number.isFinite(config.timeout_ms) || config.timeout_ms <= 0) {
    throw new WebToolsError("CONFIG_ERROR", "timeout_ms 必须大于 0");
  }
  if (
    typeof config.max_response_bytes !== "number" ||
    !Number.isFinite(config.max_response_bytes) ||
    config.max_response_bytes <= 0
  ) {
    throw new WebToolsError("CONFIG_ERROR", "max_response_bytes 必须大于 0");
  }
  // 防 SSRF 是硬防线（D014/D011）：`block_private_networks` 只是兼容字段，
  // 传 false 也不能关闭内网/环回/保留地址拦截。

  const timeoutMs = Math.floor(config.timeout_ms);
  const maxBytes = Math.floor(config.max_response_bytes);
  const envMap = options.env ?? process.env;
  const fetchImpl = options.fetch_impl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new WebToolsError("CONFIG_ERROR", "当前 Node.js 运行时不支持原生 fetch");
  }
  const dnsLookup: WebDnsLookup =
    options.dns_lookup ??
    (async (hostname: string) => {
      const records = await lookup(hostname, { all: true, verbatim: true });
      return records.map((record) => ({ address: record.address, family: record.family }));
    });

  function assertEnabled(): void {
    if (config.enabled !== true) {
      throw new WebToolsError("DISABLED", "web-tools 当前未启用");
    }
  }

  async function validateTarget(raw: string): Promise<ValidatedTarget> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new WebToolsError("INVALID_URL", "URL 格式无效");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new WebToolsError("PROTOCOL_FORBIDDEN", `仅允许 http/https，收到 ${url.protocol}`);
    }
    if (url.username.length > 0 || url.password.length > 0) {
      throw new WebToolsError("CREDENTIALS_FORBIDDEN", "URL 不允许携带用户名或密码");
    }
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (hostname.length === 0 || isBlockedHostname(hostname)) {
      throw new WebToolsError("PRIVATE_NETWORK_BLOCKED", `拒绝访问本机或内部主机：${hostname}`);
    }

    const literalFamily = isIP(hostname);
    let addresses: string[];
    if (literalFamily !== 0) {
      addresses = [hostname];
    } else {
      let records: readonly WebDnsRecord[];
      try {
        records = await dnsLookup(hostname);
      } catch {
        throw new WebToolsError("DNS_LOOKUP_FAILED", `无法解析主机名：${hostname}`);
      }
      addresses = uniqueStrings(
        (Array.isArray(records) ? records : [])
          .map((record) => (typeof record === "string" ? record : record?.address))
          .filter((record): record is string => typeof record === "string" && record.length > 0),
      );
      if (addresses.length === 0) {
        throw new WebToolsError("DNS_LOOKUP_FAILED", `主机名没有可用地址：${hostname}`);
      }
    }

    for (const address of addresses) {
      if (isBlockedAddress(address)) {
        throw new WebToolsError(
          "PRIVATE_NETWORK_BLOCKED",
          `拒绝访问内网/保留地址：${hostname} -> ${address}`,
        );
      }
    }
    return { url, addresses };
  }

  async function requestHop(
    url: URL,
    deadline: number,
  ): Promise<{
    response: Response;
    bytes: Uint8Array | null;
    truncated: boolean;
  }> {
    if (Date.now() >= deadline) {
      throw new WebToolsError("TIMEOUT", "网页抓取超出总超时时间");
    }
    const remaining = Math.max(1, deadline - Date.now());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      let response: Response;
      try {
        response = await withDeadline(
          fetchImpl(url.toString(), {
            method: "GET",
            redirect: "manual",
            signal: controller.signal,
            headers: {
              accept: "text/html,application/xhtml+xml,application/rss+xml,application/xml,text/plain,application/json;q=0.8,*/*;q=0.1",
              "accept-language": DEFAULT_ACCEPT_LANGUAGE,
              "user-agent": USER_AGENT,
            },
          }),
          deadline,
          "网页抓取超时",
        );
      } catch (error) {
        if (error instanceof WebToolsError) throw error;
        if (controller.signal.aborted) throw new WebToolsError("TIMEOUT", "网页抓取超时");
        throw new WebToolsError("FETCH_FAILED", "无法连接目标网站");
      }

      if (isRedirectStatus(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        return { response, bytes: null, truncated: false };
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new WebToolsError("HTTP_ERROR", `目标网站返回 HTTP ${response.status}`, response.status);
      }
      if (response.status === 204 || response.status === 205) {
        return { response, bytes: new Uint8Array(0), truncated: false };
      }

      const limited = await withDeadline(
        readLimitedBody(response, maxBytes),
        deadline,
        "读取网页正文超时",
      );
      return { response, bytes: limited.bytes, truncated: limited.truncated };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  async function fetchDocument(rawUrl: string, feed: boolean | "catalog" = false): Promise<FetchDocument> {
    assertEnabled();
    if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
      throw new WebToolsError("INVALID_URL", "URL 不能为空");
    }
    const deadline = Date.now() + timeoutMs;
    let current = rawUrl.trim();

    for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
      const target = await validateTarget(current);
      const hop = await requestHop(target.url, deadline);
      if (isRedirectStatus(hop.response.status)) {
        if (feed) throw new WebToolsError("INVALID_URL", "订阅源不接受重定向");
        if (redirect >= MAX_REDIRECTS) {
          throw new WebToolsError("TOO_MANY_REDIRECTS", `重定向超过 ${MAX_REDIRECTS} 次`);
        }
        const location = hop.response.headers.get("location");
        if (!location) {
          throw new WebToolsError("REDIRECT_WITHOUT_LOCATION", "重定向响应缺少 Location");
        }
        try {
          current = new URL(location, target.url).toString();
        } catch {
          throw new WebToolsError("INVALID_URL", "重定向 Location 不是合法 URL");
        }
        continue;
      }

      const contentType = (hop.response.headers.get("content-type") ?? "")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      if (feed === "catalog" ? contentType !== "application/json"
          : feed ? !["application/atom+xml", "application/rss+xml", "text/xml", "application/xml", "text/html"].includes(contentType)
          : contentType.length > 0 && !HTML_CONTENT_TYPES.has(contentType) && !TEXT_CONTENT_TYPES.has(contentType) && !RSS_CONTENT_TYPES.has(contentType)) {
        throw new WebToolsError(
          "UNSUPPORTED_CONTENT_TYPE",
          `不支持的内容类型：${contentType}`,
        );
      }

      const bytes = hop.bytes ?? new Uint8Array(0);
      const text = decodeBody(bytes, hop.response.headers.get("content-type") ?? "");
      const title = HTML_CONTENT_TYPES.has(contentType) ? extractHtmlTitle(text) : "";
      return {
        finalUrl: target.url.toString(),
        status: hop.response.status,
        bytes,
        text,
        contentType,
        title,
        truncated: hop.truncated,
      };
    }

    throw new WebToolsError("TOO_MANY_REDIRECTS", `重定向超过 ${MAX_REDIRECTS} 次`);
  }

  async function requestJsonApi(
    rawUrl: string,
    init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string },
    deadline: number,
  ): Promise<unknown> {
    assertEnabled();
    const target = await validateTarget(rawUrl);
    if (Date.now() >= deadline) {
      throw new WebToolsError("TIMEOUT", "搜索接口请求超时");
    }
    const remaining = Math.max(1, deadline - Date.now());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      let response: Response;
      try {
        response = await withDeadline(
          fetchImpl(target.url.toString(), {
            method: init.method,
            redirect: "manual",
            signal: controller.signal,
            headers: {
              accept: "application/json",
              "user-agent": USER_AGENT,
              ...(init.headers ?? {}),
            },
            ...(init.body !== undefined ? { body: init.body } : {}),
          }),
          deadline,
          "搜索接口请求超时",
        );
      } catch (error) {
        if (error instanceof WebToolsError) throw error;
        if (controller.signal.aborted) throw new WebToolsError("TIMEOUT", "搜索接口请求超时");
        throw new WebToolsError("FETCH_FAILED", "无法连接搜索服务");
      }

      if (isRedirectStatus(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        throw new WebToolsError("INVALID_URL", "搜索 API 不允许重定向");
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new WebToolsError("HTTP_ERROR", `搜索服务返回 HTTP ${response.status}`, response.status);
      }
      const limited = await withDeadline(
        readLimitedBody(response, maxBytes),
        deadline,
        "读取搜索结果超时",
      );
      const rawText = decodeBody(limited.bytes, response.headers.get("content-type") ?? "application/json");
      return JSON.parse(rawText) as unknown;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  async function fetchUrl(rawUrl: string, fetchOptions?: WebFetchOptions): Promise<WebFetchResult> {
    const document = await fetchDocument(rawUrl);
    const looksLikeHtml =
      (document.contentType.length === 0 || document.contentType === "text/plain") &&
      /^\s*<(?:!doctype|html|head|body)\b/i.test(document.text);
    const isHtml = HTML_CONTENT_TYPES.has(document.contentType) || looksLikeHtml;
    const meta = isHtml ? extractHtmlMetadata(document.text) : {};
    let converted = isHtml
      ? htmlToMarkdown(document.text, document.finalUrl)
      : document.text.trim();
    if (converted.length < 40 && meta.description) {
      converted = converted.length > 0 ? `${meta.description}\n\n${converted}` : meta.description;
    }
    const limited = clampMarkdown(converted, fetchOptions?.max_chars, fetchOptions?.offset);
    const markdown = limited.markdown.length > 0 ? limited.markdown : "(无正文)";
    const truncated = document.truncated || limited.truncated;
    const contentHash = sha256(document.bytes);
    const urlHash = sha256(document.finalUrl).slice(0, 16);
    const title =
      document.title ||
      (looksLikeHtml ? extractHtmlTitle(document.text) : "") ||
      (() => {
        try {
          return new URL(document.finalUrl).hostname;
        } catch {
          return document.finalUrl;
        }
      })();

    const evidence: Evidence = {
      evidence_id: `ev_web_${urlHash}_${contentHash.slice(0, 8)}`,
      doc_id: `d_web_${urlHash}`,
      source_type: "web",
      source_id: `web:${(() => {
        try {
          return new URL(document.finalUrl).hostname;
        } catch {
          return "unknown";
        }
      })()}`,
      title: title.slice(0, 300),
      locator: { workspace_id: null, path: null, url: document.finalUrl },
      text: markdown,
      content_version: `sha256:${contentHash}`,
      visibility: "external-untrusted",
      score: null,
    };

    return {
      url: document.finalUrl,
      title: evidence.title,
      markdown,
      truncated,
      total_chars: limited.totalChars,
      ...(meta.published_at ? { published_at: meta.published_at } : {}),
      evidence,
    };
  }

  function resolveApiKey(provider: "tavily" | "exa" | "brave" | "bocha"): string | undefined {
    const candidates: string[] = [];
    if (config.search_provider === provider && config.search_api_key_env) {
      candidates.push(config.search_api_key_env);
    }
    if (provider === "tavily") candidates.push("SAVALET_TAVILY_API_KEY", "TAVILY_API_KEY");
    if (provider === "exa") candidates.push("SAVALET_EXA_API_KEY", "EXA_API_KEY");
    if (provider === "brave") candidates.push("SAVALET_BRAVE_API_KEY", "BRAVE_API_KEY");
    if (provider === "bocha") candidates.push("SAVALET_BOCHA_API_KEY", "BOCHA_API_KEY");
    for (const keyName of candidates) {
      const val = envMap[keyName];
      if (typeof val === "string" && val.trim().length > 0) return val.trim();
    }
    return undefined;
  }

  async function searchTavily(
    query: string,
    maxResults: number,
    freshness: WebSearchFreshness | undefined,
    deadline: number,
  ): Promise<SearchResult[]> {
    const apiKey = resolveApiKey("tavily");
    if (!apiKey) throw new WebToolsError("CONFIG_ERROR", "未配置 Tavily API Key");
    const body: Record<string, unknown> = {
      api_key: apiKey,
      query,
      search_depth: "basic",
      max_results: maxResults,
      include_answer: false,
      ...(freshness ? { time_range: freshness } : {}),
    };
    const data = (await requestJsonApi(
      "https://api.tavily.com/search",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      deadline,
    )) as { results?: Array<Record<string, unknown>> };
    const rows = Array.isArray(data?.results) ? data.results : [];
    const results: SearchResult[] = [];
    for (const row of rows) {
      const url = typeof row?.url === "string" ? safeHttpUrl(row.url) : null;
      const title = typeof row?.title === "string" ? row.title.trim().slice(0, 200) : "";
      const snippet = typeof row?.content === "string" ? row.content.replace(/\s+/g, " ").trim().slice(0, 1000) : "";
      const published_at = normalizeIsoDate(typeof row?.published_date === "string" ? row.published_date : undefined);
      if (!url || !title) continue;
      results.push({ url, title, snippet, ...(published_at ? { published_at } : {}) });
      if (results.length >= maxResults) break;
    }
    return results;
  }

  async function searchExa(
    query: string,
    maxResults: number,
    freshness: WebSearchFreshness | undefined,
    deadline: number,
  ): Promise<SearchResult[]> {
    const apiKey = resolveApiKey("exa");
    if (!apiKey) throw new WebToolsError("CONFIG_ERROR", "未配置 Exa API Key");
    const daysMap: Record<WebSearchFreshness, number> = { day: 1, week: 7, month: 30, year: 365 };
    const startPublishedDate = freshness
      ? new Date(Date.now() - daysMap[freshness] * 86_400_000).toISOString()
      : undefined;
    const body: Record<string, unknown> = {
      query,
      numResults: maxResults,
      contents: { text: { maxCharacters: 1200 } },
      ...(startPublishedDate ? { startPublishedDate } : {}),
    };
    const data = (await requestJsonApi(
      "https://api.exa.ai/search",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": apiKey },
        body: JSON.stringify(body),
      },
      deadline,
    )) as { results?: Array<Record<string, unknown>> };
    const rows = Array.isArray(data?.results) ? data.results : [];
    const results: SearchResult[] = [];
    for (const row of rows) {
      const url = typeof row?.url === "string" ? safeHttpUrl(row.url) : null;
      const title = typeof row?.title === "string" ? row.title.trim().slice(0, 200) : "";
      const rawText = typeof row?.text === "string" ? row.text : typeof row?.summary === "string" ? row.summary : "";
      const snippet = rawText.replace(/\s+/g, " ").trim().slice(0, 1000);
      const published_at = normalizeIsoDate(typeof row?.publishedDate === "string" ? row.publishedDate : undefined);
      if (!url || !title) continue;
      results.push({ url, title, snippet, ...(published_at ? { published_at } : {}) });
      if (results.length >= maxResults) break;
    }
    return results;
  }

  async function searchBrave(
    query: string,
    maxResults: number,
    freshness: WebSearchFreshness | undefined,
    deadline: number,
  ): Promise<SearchResult[]> {
    const apiKey = resolveApiKey("brave");
    if (!apiKey) throw new WebToolsError("CONFIG_ERROR", "未配置 Brave Search API Key");
    const freshnessParam: Record<WebSearchFreshness, string> = { day: "pd", week: "pw", month: "pm", year: "py" };
    const url = new URL("https://api.search.brave.com/res/v1/web/search");
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(maxResults));
    if (freshness) url.searchParams.set("freshness", freshnessParam[freshness]);
    const data = (await requestJsonApi(
      url.toString(),
      { method: "GET", headers: { "x-subscription-token": apiKey } },
      deadline,
    )) as { web?: { results?: Array<Record<string, unknown>> } };
    const rows = Array.isArray(data?.web?.results) ? data.web.results : [];
    const results: SearchResult[] = [];
    for (const row of rows) {
      const itemUrl = typeof row?.url === "string" ? safeHttpUrl(row.url) : null;
      const title = typeof row?.title === "string" ? stripTags(row.title).slice(0, 200) : "";
      const snippet = typeof row?.description === "string" ? stripTags(row.description).slice(0, 1000) : "";
      const published_at = normalizeIsoDate(typeof row?.page_age === "string" ? row.page_age : undefined);
      if (!itemUrl || !title) continue;
      results.push({ url: itemUrl, title, snippet, ...(published_at ? { published_at } : {}) });
      if (results.length >= maxResults) break;
    }
    return results;
  }

  async function searchBocha(
    query: string,
    maxResults: number,
    freshness: WebSearchFreshness | undefined,
    deadline: number,
  ): Promise<SearchResult[]> {
    const apiKey = resolveApiKey("bocha");
    if (!apiKey) throw new WebToolsError("CONFIG_ERROR", "未配置 Bocha API Key");
    const freshnessMap: Record<WebSearchFreshness, string> = {
      day: "oneDay",
      week: "oneWeek",
      month: "oneMonth",
      year: "oneYear",
    };
    const body: Record<string, unknown> = {
      query,
      count: maxResults,
      summary: true,
      freshness: freshness ? freshnessMap[freshness] : "noLimit",
    };
    const data = (await requestJsonApi(
      "https://api.bochaai.com/v1/web-search",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
      },
      deadline,
    )) as { data?: { webPages?: { value?: Array<Record<string, unknown>> } } };
    const rows = Array.isArray(data?.data?.webPages?.value) ? data.data.webPages.value : [];
    const results: SearchResult[] = [];
    for (const row of rows) {
      const itemUrl = typeof row?.url === "string" ? safeHttpUrl(row.url) : null;
      const title = typeof row?.name === "string" ? row.name.trim().slice(0, 200) : "";
      const rawSnippet = typeof row?.summary === "string" && row.summary.trim().length > 0
        ? row.summary
        : typeof row?.snippet === "string" ? row.snippet : "";
      const snippet = rawSnippet.replace(/\s+/g, " ").trim().slice(0, 1000);
      const published_at = normalizeIsoDate(typeof row?.datePublished === "string" ? row.datePublished : undefined);
      if (!itemUrl || !title) continue;
      results.push({ url: itemUrl, title, snippet, ...(published_at ? { published_at } : {}) });
      if (results.length >= maxResults) break;
    }
    return results;
  }

  async function searchSearxng(
    query: string,
    maxResults: number,
    freshness: WebSearchFreshness | undefined,
    deadline: number,
  ): Promise<SearchResult[]> {
    const base = typeof config.searxng_url === "string" ? config.searxng_url.trim() : "";
    if (!base) throw new WebToolsError("CONFIG_ERROR", "未配置 searxng_url");
    const url = new URL("/search", base);
    url.searchParams.set("format", "json");
    url.searchParams.set("q", query);
    if (freshness) url.searchParams.set("time_range", freshness);
    const data = (await requestJsonApi(url.toString(), { method: "GET" }, deadline)) as {
      results?: Array<Record<string, unknown>>;
    };
    const rows = Array.isArray(data?.results) ? data.results : [];
    const results: SearchResult[] = [];
    for (const row of rows) {
      const itemUrl = typeof row?.url === "string" ? safeHttpUrl(row.url) : null;
      const title = typeof row?.title === "string" ? stripTags(row.title).slice(0, 200) : "";
      const snippet = typeof row?.content === "string" ? stripTags(row.content).slice(0, 1000) : "";
      const published_at = normalizeIsoDate(typeof row?.publishedDate === "string" ? row.publishedDate : undefined);
      if (!itemUrl || !title) continue;
      results.push({ url: itemUrl, title, snippet, ...(published_at ? { published_at } : {}) });
      if (results.length >= maxResults) break;
    }
    return results;
  }

  async function searchBingRss(
    query: string,
    maxResults: number,
    language: "auto" | "zh" | "en",
  ): Promise<{ results: SearchResult[]; truncated: boolean }> {
    const prefersZh = language === "zh" || (language === "auto" && /[\u4e00-\u9fa5]/.test(query));
    const hosts = prefersZh ? ["cn.bing.com", "www.bing.com"] : ["www.bing.com", "cn.bing.com"];
    let lastError: unknown;
    for (const host of hosts) {
      const rssUrl = `https://${host}/search?format=rss&q=${encodeURIComponent(query)}`;
      try {
        const doc = await fetchDocument(rssUrl);
        const parsed = parseBingRss(doc.text, maxResults);
        if (parsed.length > 0) {
          return { results: parsed, truncated: doc.truncated };
        }
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError) throw lastError;
    return { results: [], truncated: false };
  }

  async function searchDuckDuckGo(
    query: string,
    maxResults: number,
  ): Promise<{ results: SearchResult[]; truncated: boolean }> {
    const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const document = await fetchDocument(searchUrl);
    if (document.status === 202 || isDuckDuckGoChallenge(document.text)) {
      return { results: [], truncated: document.truncated };
    }
    return {
      results: parseSearchResults(document.text, document.finalUrl).slice(0, maxResults),
      truncated: document.truncated,
    };
  }

  function resolveSearchProviders(): Array<Exclude<WebSearchProviderKind, "auto">> {
    const configured = config.search_provider ?? "auto";
    const apiOrder: Array<"tavily" | "exa" | "brave" | "bocha"> = ["tavily", "exa", "brave", "bocha"];
    const order: Array<Exclude<WebSearchProviderKind, "auto">> = [];
    const pushUnique = (provider: Exclude<WebSearchProviderKind, "auto">) => {
      if (!order.includes(provider)) order.push(provider);
    };

    if (configured !== "auto") {
      pushUnique(configured);
    }
    for (const apiProvider of apiOrder) {
      if (resolveApiKey(apiProvider)) pushUnique(apiProvider);
    }
    if (typeof config.searxng_url === "string" && config.searxng_url.trim().length > 0) {
      pushUnique("searxng");
    }
    pushUnique("bing");
    pushUnique("duckduckgo");
    return order;
  }

  // Fixed public snapshot. Filter size and freshness locally. Never interpret
  // active-parameter suffixes (e.g. 24B-A2B) as total model size.
  async function modelCatalog(size: number | undefined): Promise<SearchResult[]> {
    const doc = await fetchDocument(
      "https://huggingface.co/api/models?pipeline_tag=text-generation&sort=downloads&direction=-1&limit=200&expand[]=lastModified&expand[]=createdAt",
      "catalog",
    );
    const rows: unknown = JSON.parse(doc.text);
    if (!Array.isArray(rows) || doc.truncated) return [];
    const picks = new Map<string, SearchResult>();
    for (const row of rows.slice(0, 200)) {
      if (
        typeof row?.id !== "string" ||
        !/^[\w-]{1,64}\/[\w][\w.-]{1,120}$/.test(row.id) ||
        typeof row.createdAt !== "string" ||
        !Number.isFinite(Date.parse(row.createdAt))
      ) {
        continue;
      }
      const total = /[-_](\d+(?:\.\d+)?)B(?:[-_]|$)/i.exec(row.id);
      if (!total || /[-_]A\d+(?:\.\d+)?B|[-_]\d+x\d+|embedding|reranker|[-_]base\b/i.test(row.id)) {
        continue;
      }
      const params = Number(total[1]);
      if (params <= 0 || (size ? Math.abs(params - size) > size * 0.25 : params > 4)) continue;
      const family = row.id.replace(/[-_](?:GGUF|GPTQ|AWQ|MLX|Int[48])\b.*/i, "").toLowerCase();
      const date = new Date(row.createdAt).toISOString().slice(0, 10);
      if (!picks.has(family)) {
        picks.set(family, {
          title: row.id,
          url: "https://huggingface.co/" + row.id,
          snippet: date + " 创建于 Hugging Face 的文本生成模型仓库。名称标称 " + params + "B。",
        });
      }
    }
    return [...picks.values()].sort((a, b) => b.snippet.localeCompare(a.snippet)).slice(0, 5);
  }

  async function executeWebSearch(
    ctx: RequestContext,
    rawQuery: string,
    searchOptions: WebSearchOptions = {},
    topicsForFallback?: readonly string[],
  ): Promise<WebSearchOutput> {
    assertEnabled();
    const warnings: string[] = [];
    const query = sanitizeSearchQuery(rawQuery);
    if (query.length < 2) {
      return { evidences: [], warnings: ["WEB_SEARCH_EMPTY_QUERY"], query };
    }
    const maxResults = Math.max(1, Math.min(10, Math.floor(searchOptions.max_results ?? 6)));
    const freshness = searchOptions.freshness;
    const language = searchOptions.language ?? "auto";
    const providers = resolveSearchProviders();
    const deadline = Date.now() + timeoutMs * 2;

    let parsed: SearchResult[] = [];
    let usedProvider: string | undefined;
    const providerFailures: string[] = [];
    for (const provider of providers) {
      if (Date.now() >= deadline) break;
      try {
        if (provider === "tavily") {
          parsed = await searchTavily(query, maxResults, freshness, deadline);
        } else if (provider === "exa") {
          parsed = await searchExa(query, maxResults, freshness, deadline);
        } else if (provider === "brave") {
          parsed = await searchBrave(query, maxResults, freshness, deadline);
        } else if (provider === "bocha") {
          parsed = await searchBocha(query, maxResults, freshness, deadline);
        } else if (provider === "searxng") {
          parsed = await searchSearxng(query, maxResults, freshness, deadline);
        } else if (provider === "bing") {
          const bing = await searchBingRss(query, maxResults, language);
          parsed = bing.results;
          if (bing.truncated) warnings.push("WEB_SEARCH_RESPONSE_TRUNCATED");
        } else {
          const ddg = await searchDuckDuckGo(query, maxResults);
          parsed = ddg.results;
          if (ddg.truncated) warnings.push("WEB_SEARCH_RESPONSE_TRUNCATED");
        }
        if (parsed.length > 0) {
          usedProvider = provider;
          break;
        }
      } catch (error) {
        const code = error instanceof WebToolsError ? error.code : "FETCH_FAILED";
        providerFailures.push(`${provider}:${code}`);
      }
    }
    if (parsed.length === 0 && providerFailures.length > 0) {
      const lastFailure = providerFailures.at(-1) ?? "FETCH_FAILED";
      const code = lastFailure.split(":")[1] ?? "FETCH_FAILED";
      warnings.push(`WEB_SEARCH_FAILED:${code}`);
    }

    const catalog = /^small language models (?:([1-9](?:\.\d)?)B )?local inference recent releases$/.exec(query);
    if (!parsed.length && ctx?.viewer?.role === "owner" && catalog) {
      try {
        parsed = await modelCatalog(catalog[1] ? Number(catalog[1]) : undefined);
        if (parsed.length) {
          usedProvider = "hf-catalog";
          warnings.push("WEB_SEARCH_CATALOG_FALLBACK");
        }
      } catch {
        warnings.push("WEB_CATALOG_UNAVAILABLE");
      }
    }
    if (!parsed.length && ctx?.viewer?.role === "owner" && options.feed_search && !catalog) {
      try {
        const feedTopics = topicsForFallback && topicsForFallback.length > 0 ? topicsForFallback : [query];
        parsed = (await options.feed_search(feedTopics)).slice(0, 5);
        if (parsed.length) {
          usedProvider = "feed";
          warnings.push("WEB_SEARCH_FEED_FALLBACK");
        }
      } catch {
        warnings.push("WEB_FEED_UNAVAILABLE");
      }
    }

    const evidences: Evidence[] = [];
    const seenUrls = new Set<string>();
    for (const [index, result] of parsed.entries()) {
      const key = canonicalResultKey(result.url);
      if (seenUrls.has(key)) continue;
      try {
        await validateTarget(result.url);
      } catch (error) {
        const code = error instanceof WebToolsError ? error.code : "PRIVATE_NETWORK_BLOCKED";
        warnings.push(`WEB_SEARCH_RESULT_BLOCKED:${code}`);
        continue;
      }
      seenUrls.add(key);
      evidences.push(buildSearchEvidence(result, index, usedProvider));
      if (evidences.length >= maxResults) break;
    }

    if (evidences.length === 0) {
      return {
        evidences: [],
        warnings: uniqueStrings([...warnings, "WEB_SEARCH_EMPTY_RESULTS", "EXTERNAL_EVIDENCE_UNTRUSTED"]),
        query,
        ...(usedProvider ? { provider: usedProvider } : {}),
      };
    }
    warnings.push("WEB_SEARCH_RESULTS_UNTRUSTED", "EXTERNAL_EVIDENCE_UNTRUSTED");
    if (ctx?.viewer?.role !== "owner" && ctx?.viewer?.role !== "guest") {
      warnings.push("WEB_SEARCH_CONTEXT_INVALID");
    }
    return {
      evidences,
      warnings: uniqueStrings(warnings),
      query,
      ...(usedProvider ? { provider: usedProvider } : {}),
    };
  }

  async function searchWeb(
    ctx: RequestContext,
    query: string,
    searchOptions?: WebSearchOptions,
  ): Promise<WebSearchOutput> {
    return executeWebSearch(ctx, query, searchOptions);
  }

  async function searchRelated(
    ctx: RequestContext,
    localTopics: readonly string[],
  ): Promise<{ evidences: Evidence[]; warnings: string[] }> {
    assertEnabled();
    const topics = uniqueStrings(
      (Array.isArray(localTopics) ? localTopics : [])
        .map((topic) => sanitizeTopic(topic))
        .filter((topic) => topic.length >= 2),
    ).slice(0, 5);
    if (topics.length === 0) {
      return { evidences: [], warnings: ["WEB_SEARCH_EMPTY_QUERY"] };
    }
    // 只发送经过清洗的主题词，不把本地原文、路径或密钥带到站外。
    const query = topics.join(" ").slice(0, 200);
    const out = await executeWebSearch(ctx, query, { max_results: 5 }, topics);
    return { evidences: out.evidences, warnings: out.warnings };
  }

  // A language pack is a fixed-size binary download, separate from the page reader.
  // Keep it out of the model's WebToolsService and never accept a caller-provided URL.
  async function* downloadPart(name: string, offset: number, cancel: AbortSignal) {
    assertEnabled();
    cancel.throwIfAborted();
    const part = englishChinesePack.find(p => p.name === name);
    if (!part || !Number.isSafeInteger(offset) || offset < 0 || offset >= part.size) {
      throw new WebToolsError("CONFIG_ERROR", "语言包分段无效");
    }
    const base = "https://firefox-settings-attachments.cdn.mozilla.net/main-workspace/";
    const bucket = part.name === "engine" ? "translations-wasm/" : "translations-models-v2/";
    const { url } = await validateTarget(base + bucket + part.file);
    // A slow transfer can take minutes. Only time out when traffic actually stalls.
    const stalled = new AbortController();
    const timeout = setTimeout(() => stalled.abort(), 60_000).unref();
    const signal = AbortSignal.any([cancel, stalled.signal]);
    const request = (range: boolean) => fetchImpl(url.href, {
      signal, redirect: "error", credentials: "omit",
      headers: { "Accept-Encoding": "identity", ...(range ? { Range: "bytes=" + offset + "-" } : {}) },
    });
    try {
      let response = await request(offset > 0);
      if (offset && response.status === 416) {
        await response.body?.cancel();
        response = await request(false);
      }
      const partial = response.status === 206 && offset > 0 &&
        response.headers.get("content-range") === "bytes " + offset + "-" + (part.size - 1) + "/" + part.size;
      const expected = part.size - (partial ? offset : 0);
      if ((!partial && response.status !== 200) || response.redirected || !response.body ||
          (response.headers.has("content-length") && Number(response.headers.get("content-length")) !== expected)) {
        await response.body?.cancel();
        throw new WebToolsError("HTTP_ERROR", "语言包下载失败", response.status);
      }
      // A mirror ignoring Range must never append a second copy of the prefix.
      let position = partial ? offset : 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          timeout.refresh();
          const { done, value } = await reader.read();
          if (done) break;
          signal.throwIfAborted();
          if (position + value.length > part.size) throw new WebToolsError("FETCH_FAILED", "语言包大小异常");
          const skip = Math.max(0, offset - position);
          position += value.length;
          if (skip < value.length) yield value.subarray(skip);
        }
      } finally { await reader.cancel().catch(() => {}); }
      if (position !== part.size) throw new WebToolsError("FETCH_FAILED", "语言包分段不完整");
    } finally { clearTimeout(timeout); }
  }
  return { fetchUrl, searchWeb, searchRelated, fetchDocument, downloadPart };
}

/** Range reads are unverified until the installer verifies the complete frame on disk. */
export function downloadEnglishChinesePart(
  config: WebToolsConfig, name: typeof englishChinesePack[number]["name"], offset: number, signal: AbortSignal,
  options: WebToolsOptions = {},
) {
  return createService(config, options).downloadPart(name, offset, signal);
}

/** 固定公开学科，不将个人兴趣、画像或知识库内容发给第三方。 */
export async function fetchArxivFeed(config: WebToolsConfig, page: "atom" | "ai" | "lg", options: WebToolsOptions = {}) {
  const source = page === "ai" ? "https://arxiv.org/list/cs.AI/recent?show=100"
    : page === "lg" ? "https://arxiv.org/list/cs.LG/recent?show=100"
    : "https://rss.arxiv.org/atom/cs.AI+cs.LG+cs.MA";
  const service = createService({ ...config, max_response_bytes: Math.min(config.max_response_bytes, 2_097_152) }, options);
  const doc = await service.fetchDocument(source, true);
  if (doc.truncated) throw new WebToolsError("FEED_TOO_LARGE", "订阅源超出响应上限");
  return doc.text;
}

/** Only fetch a numeric arXiv entry and verify its citation metadata before returning text. */
export async function fetchArxivAbstract(config: WebToolsConfig, id: string, options: WebToolsOptions = {}) {
  if (!/^\d{4}\.\d{4,5}$/.test(id)) throw new WebToolsError("INVALID_URL", "无效的 arXiv 编号");
  const service = createService({ ...config, block_private_networks: true,
    max_response_bytes: Math.min(config.max_response_bytes, 256 * 1024) }, options);
  const doc = await service.fetchDocument("https://arxiv.org/abs/" + id, true);
  const citation = doc.text.match(/<meta\s+name="citation_arxiv_id"\s+content="([^"]+)"/i)?.[1];
  const abstract = doc.text.match(/<meta\s+name="citation_abstract"\s+content="([^"]+)"/i)?.[1];
  if (citation !== id || !abstract?.trim()) throw new Error("ABSTRACT_UNAVAILABLE");
  return decodeEntities(abstract).replace(/\s+/g, " ").trim().slice(0, 1800);
}

export const BLOG_FEEDS = {
  hackernews: { name: "Hacker News", feed: "https://news.ycombinator.com/rss", prefix: "/" },
  simon: { name: "Simon Willison", feed: "https://simonwillison.net/atom/everything/", prefix: "/" },
  jvns: { name: "Julia Evans", feed: "https://jvns.ca/atom.xml", prefix: "/blog/" },
  rust: { name: "Rust Blog", feed: "https://blog.rust-lang.org/feed.xml", prefix: "/" },
  go: { name: "Go Blog", feed: "https://go.dev/blog/feed.atom", prefix: "/blog/" },
  mozilla: { name: "Mozilla Hacks", feed: "https://hacks.mozilla.org/feed/", prefix: "/" },
  huggingface: { name: "Hugging Face", feed: "https://huggingface.co/blog/feed.xml", prefix: "/blog/" },
  cloudflare: { name: "Cloudflare", feed: "https://blog.cloudflare.com/rss/", prefix: "/" },
  github: { name: "GitHub", feed: "https://blog.github.com/feed/", prefix: "/" },
  aas: { name: "自动化学报", feed: "https://www.aas.net.cn/rss/current.xml", prefix: "/article/doi/" },
  hplpb: { name: "强激光与粒子束", feed: "https://www.hplpb.com.cn/rss/current.xml", prefix: "/article/doi/" },
  geophysics: { name: "石油物探", feed: "https://www.geophysics.cn/rss/current.xml", prefix: "/article/doi/" },
  scau: { name: "华南农业大学学报", feed: "https://journal.scau.edu.cn/rss/current.xml", prefix: "/article/doi/" },
  scnu: { name: "华南师范大学学报（社会科学版）", feed: "https://journal-s.scnu.edu.cn/rss/current.xml", prefix: "/article/id/" },
  meituan: { name: "美团技术团队", feed: "https://tech.meituan.com/rss.xml", prefix: "/" },
  zhangxinxu: { name: "张鑫旭的博客", feed: "https://www.zhangxinxu.com/wordpress/feed/", prefix: "/wordpress/" },
  oschina: { name: "OSCHINA", feed: "https://www.oschina.net/news/rss", prefix: "/" },
  sspai: { name: "少数派", feed: "https://sspai.com/feed", prefix: "/post/" },
} as const;

export type BlogSource = keyof typeof BLOG_FEEDS;

const articleFormats: Partial<Record<BlogSource, RegExp>> = {
  aas: /^10\.16383\/[\w.-]+$/,
  hplpb: /^10\.11884\/[\w.-]+$/,
  geophysics: /^10\.12431\/[\w.-]+$/,
  scau: /^10\.7671\/[\w.-]+$/,
  scnu: /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i,
  meituan: /^\d{4}\/\d{2}\/\d{2}\/[\w.-]+\.html$/,
  zhangxinxu: /^\d{4}\/\d{2}\/[\w-]+\/$/,
  oschina: /^(?:news|doc)\/\d+$/,
  sspai: /^\d+$/,
};

/** Only recognised publisher landing pages. The feed itself is not a URL grant. */
export function publisherArticle(source: BlogSource, href: string): string | undefined {
  if (!Object.hasOwn(BLOG_FEEDS, source) || source === "hackernews" || !href || href.length > 1024) return;
  const site = BLOG_FEEDS[source];
  let url: URL;
  try { url = new URL(href); } catch { return; }
  if (url.origin !== new URL(site.feed).origin || url.username || url.password ||
      !url.pathname.startsWith(site.prefix) || url.pathname === site.prefix) return;
  // Link to the publisher's DOI page, independent of RSS language.
  if (url.search && !(source === "aas" && /^\?pageType=(?:en|cn)$/.test(url.search))) return;
  const format = articleFormats[source];
  if (format && !format.test(url.pathname.slice(site.prefix.length))) return;
  return url.origin + url.pathname;
}

/** 仅允许固定订阅源或同站文章。沿用 DNS、响应大小、超时检查并拒绝跳转。 */
export async function fetchBlogDocument(config: WebToolsConfig, source: BlogSource, article?: string, options: WebToolsOptions = {}) {
  if (!Object.hasOwn(BLOG_FEEDS, source) || (article !== undefined &&
      (discoveryFeedOnly(source) || publisherArticle(source, article) !== article))) {
    throw new WebToolsError("INVALID_URL", "该来源只支持订阅");
  }
  const site = BLOG_FEEDS[source];
  const url = new URL(article ?? site.feed);
  if (url.origin !== new URL(site.feed).origin || url.username || url.password ||
      (article !== undefined && !url.pathname.startsWith(site.prefix)) || url.search || url.hash) throw new WebToolsError("INVALID_URL", "不是受支持的博客地址");
  const service = createService({ ...config, block_private_networks: true,
    max_response_bytes: Math.min(config.max_response_bytes, 2_097_152) }, options);
  return service.fetchDocument(url.href, true);
}

export function createWebToolsService(
  config: WebToolsConfig,
  options: WebToolsOptions = {},
): WebToolsService {
  const { fetchUrl, searchWeb, searchRelated } = createService(config, options);
  return { fetchUrl, searchWeb, searchRelated };
}
