import type { Evidence } from "./types.ts";
import { PARSED_EXTENSIONS } from "./document-formats.ts";

// Recognise names of documents rather than arbitrary dotted tokens such as
// host names, package names, API methods, versions or programming identifiers.
const suffix = new RegExp("\\.(?:" + PARSED_EXTENSIONS.join("|") +
  "|md|markdown|mdx|txt|rst|org|adoc|tex|csv|tsv|json|jsonl|yaml|yml|log|rtf|xls|odt|ods|odp|html?)" +
  "(?![a-z0-9_-]|\\.[a-z0-9_-])", "igu");
const opening = /^(?:(?:请(?:你)?\s*)?(?:帮我\s*)?(?:(?:仅|只|严格)?(?:根据|依据|按照|依照|参照|查阅|阅读|打开|读取|总结|概括|查看|读一下|看一下)|(?:仅限|只看|仅看|从|在|参考|查看文件)(?=\s|[《“"'「『\x60]))|(?:please\s+)?(?:according\s+to|based\s+on|using|use|read|open|summari[sz]e|refer\s+to|from|within|in)\s+(?:(?:only|the)\s+){0,2})\s*/iu;
const quoteEnd = new Map([["《","》"],["“","”"],['"','"'],["‘","’"],["'","'"],["\x60","\x60"],["「","」"],["『","』"],["«","»"]]);
// A location can be at the end of a question, too. Delimiters give a
// reliable left boundary even for compound filenames and non-Latin scripts.
const location = /(?:根据|依据|参照|只看|仅看|仅限|查阅|阅读|读取|在|从|见|\b(?:in|within|from|according to|based on|dans|selon|d'après|en|según|del|im|aus|laut|em|no arquivo|nel|dal)\b)\s*(?:(?:only|the)\s+)?$/iu;
const contrast = /(?:除(?:了|去)?|而非|不要|忽略|排除|提及|提到|引用|包含|查找文件|另存为|重命名|删除|移动|复制|替换|文件名)\s*$|\b(?:mention\w*|cit(?:e|es|ing)|exclud\w*|except|without|ignore|rename|delete|move|copy|replace|not)\b\s*(?:the\s+)?$/iu;
const otherTopic = /^(?:和|与|及|或|、|除|以外|而非|在其他|只是|是(?:一|文件)|不要|被(?:提及|引用)|的(?:引用|文件名)|这个文件名|(?:and|or|not|(?:(?:is|was)\s+)?(?:mentioned|cited|referenced|listed)|except|excluded|appears|as a filename)\b)/iu;
const ambiguous = /对比|比较|排除|而非|忽略|除外|之外|另[一个]|或者|\b(?:ignore|except|exclude|instead|rather|compare|versus|vs)\b/iu;
const mention = /提及|提到|引用|哪(?:些|个)文件|不(?:要|含|用|看|参考|是|根据)|\b(?:about|and|or|not|mention\w*|cit(?:e|es|ed|ing)|refer\w*|contain\w*)\b/iu;

/** A relative index key, never a host path or an access grant. */
export function sourcePath(value: unknown, limit = 512): string | undefined {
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
  const extensions = [...input.matchAll(suffix)];
  if (extensions.length !== 1) return;
  const match = extensions[0]!;
  const end = match.index! + match[0].length;
  const opener = [...quoteEnd].find(([, c]) => c === input[end])?.[0];
  const start = opener ? input.lastIndexOf(opener, match.index! - 1) : -1;
  const prefix = input.match(opening)?.[0] ?? "";
  let before = "";
  let candidate: string;
  if (opener) {
    if (start < 0) return;
    const left = input.slice(0, start);
    if (left !== prefix && left.trim()) {
      if (ambiguous.test(left) || contrast.test(left)) return;
      const at = left.match(location);
      if (!at) return;
      before = left.slice(0, at.index).trim();
      if (contrast.test(before)) return;
    }
    candidate = input.slice(start + 1, end);
  } else {
    if (quoteEnd.has(input[prefix.length]!)) return;
    candidate = input.slice(prefix.length, end);
  }
  const tail = input.slice(end + (opener ? 1 : 0));
  const rest = tail.trim().replace(/^[.。!?！？]+$/u, "");
  if (!opener && /^[a-z0-9.-]+\.org$/iu.test(candidate)) return;
  if (/(?:^|[\\/])\.[^.\\/]+$|[《》「」“”‘’"\x60|<>?*]/u.test(candidate) || /^www\./iu.test(candidate)) return;
  // Bare names cannot be distinguished from arbitrary prose ending in a
  // filename if spaces are accepted. Require paired delimiters in that case.
  if (!opener && (ambiguous.test(candidate) || mention.test(candidate) || /[\s，。！？、,;；]/u.test(candidate) ||
      /^(?:查找|搜索|检索|哪些|有没有|哪个|是否|包含|查一下|找出|不要|关于|解释|谁|帮我|请)/u.test(candidate))) return;
  if (rest) {
    // "file name.ext" topic is a common agent query. No such inference
    // for a bare mention surrounded by prose, exclusions or comparisons.
    const separated = !!opener && (/^[\s,，:：—-]/u.test(tail) ||
      /^(?:中|里|内|的|说|规定|提到|如何|の|で|に|から)/u.test(rest));
    if ((!prefix && !before && !separated) || ambiguous.test(rest) ||
        otherTopic.test(rest.replace(/^[,，:：]\s*/u, ""))) return;
  }
  const path = sourcePath(candidate);
  if (!path) return;
  const after = rest.replace(/^[\s,:，：、。]+/u, "")
    .replace(/^(?:中|里|内)(?:的|提到的|有关)(?=.{2})/u, "").trim();
  return { path, topic: [before, after].filter(Boolean).join(" ") };
}
