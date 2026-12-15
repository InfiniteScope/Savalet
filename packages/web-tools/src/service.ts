import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Evidence, RequestContext } from "@savalet/contracts";
import type { WebFetchResult, WebToolsConfig, WebToolsService } from "./index.ts";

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
}

const MAX_REDIRECTS = 3;
const MAX_MARKDOWN_CHARS = 60_000;
const USER_AGENT = "Savalet/0.1 (+https://github.com/InfiniteScope/savalet)";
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

function clampMarkdown(value: string): { markdown: string; truncated: boolean } {
  if (value.length <= MAX_MARKDOWN_CHARS) return { markdown: value, truncated: false };
  return {
    markdown: `${value.slice(0, MAX_MARKDOWN_CHARS)}\n…[truncated]`,
    truncated: true,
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
  return match?.[1] ? stripTags(match[1]).slice(0, 200) : "";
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

function parseSearchResults(html: string, baseUrl: string): SearchResult[] {
  const results: SearchResult[] = [];
  const anchorRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(html)) !== null) {
    const attributes = match[1] ?? "";
    const className = /class\s*=\s*["']([^"']*)["']/i.exec(attributes)?.[1] ?? "";
    if (!/result__a/i.test(className)) continue;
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
      /<(?:a|div|span|td)\b[^>]*class\s*=\s*["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span|td)>/i.exec(
        tail,
      );
    const snippet = snippetMatch?.[1] ? stripTags(snippetMatch[1]).slice(0, 600) : "";
    results.push({ url: candidate.toString(), title, snippet });
    if (results.length >= 8) break;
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

function buildSearchEvidence(result: SearchResult, index: number): Evidence {
  const contentVersion = `sha256:${sha256(`${result.url}\n${result.title}\n${result.snippet}`)}`;
  const urlHash = sha256(result.url).slice(0, 16);
  return {
    evidence_id: `ev_web_${urlHash}_${index}`,
    doc_id: `d_web_${urlHash}`,
    source_type: "web",
    source_id: `web-search:${new URL(result.url).hostname}`,
    title: result.title || result.url,
    locator: { workspace_id: null, path: null, url: result.url },
    text: `${result.title}\n\n${result.snippet}`.trim().slice(0, 2000),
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
              accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.8,*/*;q=0.1",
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
          : contentType.length > 0 && !HTML_CONTENT_TYPES.has(contentType) && !TEXT_CONTENT_TYPES.has(contentType)) {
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
        bytes,
        text,
        contentType,
        title,
        truncated: hop.truncated,
      };
    }

    throw new WebToolsError("TOO_MANY_REDIRECTS", `重定向超过 ${MAX_REDIRECTS} 次`);
  }

  async function fetchUrl(rawUrl: string): Promise<WebFetchResult> {
    const document = await fetchDocument(rawUrl);
    const looksLikeHtml =
      (document.contentType.length === 0 || document.contentType === "text/plain") &&
      /^\s*<(?:!doctype|html|head|body)\b/i.test(document.text);
    const isHtml = HTML_CONTENT_TYPES.has(document.contentType) || looksLikeHtml;
    const converted = isHtml
      ? htmlToMarkdown(document.text, document.finalUrl)
      : document.text.trim();
    const limited = clampMarkdown(converted);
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
      evidence,
    };
  }

  // Fixed public snapshot. Filter size and freshness locally. Never interpret
  // active-parameter suffixes (e.g. 24B-A2B) as total model size.
  async function modelCatalog(size: number | undefined): Promise<SearchResult[]> {
    const doc = await fetchDocument("https://huggingface.co/api/models?pipeline_tag=text-generation&sort=downloads&direction=-1&limit=200&expand[]=lastModified&expand[]=createdAt", "catalog");
    const rows: unknown = JSON.parse(doc.text);
    if (!Array.isArray(rows) || doc.truncated) return [];
    const picks = new Map<string, SearchResult>();
    for (const row of rows.slice(0, 200)) {
      if (typeof row?.id !== "string" || !/^[\w-]{1,64}\/[\w][\w.-]{1,120}$/.test(row.id) ||
          typeof row.createdAt !== "string" || !Number.isFinite(Date.parse(row.createdAt))) continue;
      const total = /[-_](\d+(?:\.\d+)?)B(?:[-_]|$)/i.exec(row.id);
      if (!total || /[-_]A\d+(?:\.\d+)?B|[-_]\d+x\d+|embedding|reranker|[-_]base\b/i.test(row.id)) continue;
      const params = Number(total[1]);
      if (params <= 0 || (size ? Math.abs(params - size) > size * 0.25 : params > 4)) continue;
      const family = row.id.replace(/[-_](?:GGUF|GPTQ|AWQ|MLX|Int[48])\b.*/i, "").toLowerCase();
      const date = new Date(row.createdAt).toISOString().slice(0, 10);
      if (!picks.has(family)) picks.set(family, { title: row.id, url: "https://huggingface.co/" + row.id,
        snippet: date + " 创建于 Hugging Face 的文本生成模型仓库。名称标称 " + params + "B。" });
    }
    return [...picks.values()].sort((a, b) => b.snippet.localeCompare(a.snippet)).slice(0, 5);
  }

  async function searchRelated(
    ctx: RequestContext,
    localTopics: readonly string[],
  ): Promise<{ evidences: Evidence[]; warnings: string[] }> {
    assertEnabled();
    const warnings: string[] = [];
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
    const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    let parsed: SearchResult[] = [];
    try {
      const document = await fetchDocument(searchUrl);
      parsed = parseSearchResults(document.text, document.finalUrl);
      if (document.truncated) warnings.push("WEB_SEARCH_RESPONSE_TRUNCATED");
    } catch (error) {
      const code = error instanceof WebToolsError ? error.code : "FETCH_FAILED";
      warnings.push(`WEB_SEARCH_FAILED:${code}`);
    }

    const catalog = /^small language models (?:([1-9](?:\.\d)?)B )?local inference recent releases$/.exec(query);
    if (!parsed.length && ctx?.viewer?.role === "owner" && catalog) {
      try {
        parsed = await modelCatalog(catalog[1] ? Number(catalog[1]) : undefined);
        if (parsed.length) warnings.push("WEB_SEARCH_CATALOG_FALLBACK");
      } catch {
        warnings.push("WEB_CATALOG_UNAVAILABLE");
      }
    }
    if (!parsed.length && ctx?.viewer?.role === "owner" && options.feed_search && !catalog) {
      try {
        parsed = (await options.feed_search(topics)).slice(0, 5);
        if (parsed.length) warnings.push("WEB_SEARCH_FEED_FALLBACK");
      } catch {
        warnings.push("WEB_FEED_UNAVAILABLE");
      }
    }

    const evidences: Evidence[] = [];
    for (const [index, result] of parsed.entries()) {
      try {
        await validateTarget(result.url);
      } catch (error) {
        const code = error instanceof WebToolsError ? error.code : "PRIVATE_NETWORK_BLOCKED";
        warnings.push(`WEB_SEARCH_RESULT_BLOCKED:${code}`);
        continue;
      }
      evidences.push(buildSearchEvidence(result, index));
      if (evidences.length >= 5) break;
    }

    if (evidences.length === 0) {
      return {
        evidences: [],
        warnings: uniqueStrings([...warnings, "WEB_SEARCH_EMPTY_RESULTS", "EXTERNAL_EVIDENCE_UNTRUSTED"]),
      };
    }
    warnings.push("WEB_SEARCH_RESULTS_UNTRUSTED", "EXTERNAL_EVIDENCE_UNTRUSTED");
    if (ctx?.viewer?.role !== "owner" && ctx?.viewer?.role !== "guest") {
      warnings.push("WEB_SEARCH_CONTEXT_INVALID");
    }
    return { evidences, warnings: uniqueStrings(warnings) };
  }

  return { fetchUrl, searchRelated, fetchDocument };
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

export const BLOG_FEEDS = {
  huggingface: { name: "Hugging Face", feed: "https://huggingface.co/blog/feed.xml", prefix: "/blog/" },
  cloudflare: { name: "Cloudflare", feed: "https://blog.cloudflare.com/rss/", prefix: "/" },
  github: { name: "GitHub", feed: "https://blog.github.com/feed/", prefix: "/" },
} as const;

export type BlogSource = keyof typeof BLOG_FEEDS;

/** 仅允许固定订阅源或同站文章。沿用 DNS、响应大小、超时检查并拒绝跳转。 */
export async function fetchBlogDocument(config: WebToolsConfig, source: BlogSource, article?: string, options: WebToolsOptions = {}) {
  const site = BLOG_FEEDS[source];
  const url = new URL(article ?? site.feed);
  if (url.origin !== new URL(site.feed).origin || url.username || url.password ||
      !url.pathname.startsWith(site.prefix) || url.search || url.hash) throw new WebToolsError("INVALID_URL", "不是受支持的博客地址");
  const service = createService({ ...config, block_private_networks: true,
    max_response_bytes: Math.min(config.max_response_bytes, 2_097_152) }, options);
  return service.fetchDocument(url.href, true);
}

export function createWebToolsService(
  config: WebToolsConfig,
  options: WebToolsOptions = {},
): WebToolsService {
  const { fetchUrl, searchRelated } = createService(config, options);
  return { fetchUrl, searchRelated };
}
