import type { Evidence } from "./types.ts";
import { PARSED_EXTENSIONS } from "./document-formats.ts";

// Recognise names of documents rather than arbitrary dotted tokens such as
// host names, package names, API methods, versions or programming identifiers.
const suffix = new RegExp("\\.(?:" + PARSED_EXTENSIONS.join("|") +
  "|md|markdown|mdx|txt|rst|org|adoc|tex|csv|tsv|json|jsonl|yaml|yml|log|rtf|xls|odt|ods|odp|html?)" +
  "(?![a-z0-9_-]|\\.[a-z0-9_-])", "igu");
const opening = /^(?:(?:请(?:你)?\s*)?(?:帮我\s*)?(?:(?:仅|只|严格)?(?:根据|依据|按照|依照|参照|查阅|阅读|打开|读取|总结|概括|查看|读一下)|从(?=[《“「]))|(?:please\s+)?(?:according\s+to|based\s+on|using|use|read|open|summari[sz]e|refer\s+to|from)\s+)\s*/iu;
const quoteEnd = new Map([["《","》"],["“","”"],['"','"'],["‘","’"],["'","'"],["\x60","\x60"],["「","」"]]);
const ambiguous = /对比|比较|排除|而非|忽略|除外|之外|另[一个]|或者|\b(?:ignore|except|exclude|instead|rather|compare|versus|vs)\b/iu;
const mention = /提及|提到|引用|哪(?:些|个)文件|不(?:要|含|用|看|参考|是|根据)|\b(?:about|and|or|not|mention\w*|cit(?:e|es|ed|ing)|refer\w*|contain\w*)\b/iu;

/** A relative index key, never a host path or an access grant. */
export function sourcePath(value: string, limit = 512): string | undefined {
  if (typeof value !== "string" || !value || value.length > limit || value !== value.trim() ||
      /^[~\\/]|[:\x00-\x1f\x7f]/u.test(value)) return;
  const pieces = value.replaceAll("\\", "/").split("/");
  if (pieces.some(s => !s || s === "." || s === "..")) return;
  return pieces.join("/");
}

export function sourceMatches(hit: Evidence, name: string): boolean {
  const raw = hit?.locator?.path;
  if (typeof raw !== "string" || hit.source_type === "web" || !hit.doc_id ||
      typeof hit.text !== "string" || !hit.text.trim()) return false;
  // A short basename can address a document deep in the index.
  const path = sourcePath(raw, 32_768);
  if (!path) return false;
  // SQLite NOCASE folds ASCII only. Do not collapse different Unicode paths.
  const fold = (s: string) => s.replace(/[A-Z]/g, c => c.toLowerCase());
  return fold(name.includes("/") ? path : path.split("/").at(-1)!) === fold(name);
}

/** A single explicit source. A file mentioned in passing is still a normal
 * search term. Do not infer paths from evidence text, titles or tool output. */
export function sourceReference(query: string): { path: string; topic: string } | undefined {
  if (!query.includes(".")) return;
  const input = query.trim();
  if (!input || input.length > 2048) return;
  const prefix = input.match(opening)?.[0] ?? "";
  const remainder = input.slice(prefix.length);
  const extensions = [...remainder.matchAll(suffix)];
  if (extensions.length !== 1) return;
  const match = extensions[0]!;
  const end = match.index! + match[0].length;
  const close = quoteEnd.get(remainder[0]!);
  if (close && remainder[end] !== close) return;
  const candidate = remainder.slice(close ? 1 : 0, end);
  const rest = remainder.slice(end + (close ? 1 : 0)).trim().replace(/^[.。]+$/u, "");
  if (!close && /^[a-z0-9.-]+\.org$/iu.test(candidate)) return;
  if (/(?:^|[\\/])\.[^.\\/]+$|[《》「」“”‘’"\x60|<>?*]/u.test(candidate) || /^www\./iu.test(candidate)) return;
  // Bare names cannot be distinguished from arbitrary prose ending in a
  // filename if spaces are accepted. Require paired delimiters in that case.
  if (!close && (ambiguous.test(candidate) || mention.test(candidate) || /[\s，。！？、,;；]/u.test(candidate) ||
      /^(?:查找|搜索|检索|哪些|有没有|哪个|是否|包含|查一下|找出|不要|关于|解释|谁|帮我|请)/u.test(candidate))) return;
  if (rest && ((!prefix && !(close && /^(?:中|里|内|的|说|规定|提到|如何)/u.test(rest))) ||
      ambiguous.test(rest) || /^(?:和|与|及|或|、|and\b|or\b)/iu.test(rest))) return;
  const path = sourcePath(candidate);
  if (!path) return;
  return { path, topic: rest.replace(/^[\s,:，：、。]+/u, "").trim() };
}
