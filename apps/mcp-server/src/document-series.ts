import type { Evidence, FileRecord, IndexSearchParams, SavaletdClient } from "@savalet/contracts";
import { ipcDenialCode } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";
import { textPrefix } from "./text.ts";

// Limit the extra catalogue read to open-ended requests for past examples.
// Literal references, specific years and comparisons need the original ranking.
const HISTORY = /(?:往年|历年|历届|往届|以往|过往|近几年|过去几年|past years?|previous years?)/iu;
const YEAR = /(?:^|\D)((?:19|20)\d{2})(?!\d)/u;
const REQUEST = /(?:按照|参考|参照|根据|借鉴|基于|按|给我|帮我|请|一套|一份|一张|一个|出个|[出写做拟]一[份套个张]?|生成|整理|列出|找出|的|[^\p{L}\p{N}]+)/gu;
const SAMPLE = /(?:题目|试卷|试题|真题|题型|分值|考试题?|期[中末]卷|卷子|报告|总结|模板|样本|记录|范例|样例|案例|数据|资料|原文|样稿)/gu;
const OUTPUT = /(?:年份|日期|时间|标题|来源|要点|出处|依据|结构|章节|目录|格式|大题|页码|行号|题型|分值|提纲|框架)/gu;
// Remove counts before looking for dates or splitting into clauses. An
// explicit unit is required, so a standalone year still pins the search.
const LENGTH_LIMIT = /(?:字数(?:限制)?[为在]?\s*)?(?:(?:不超过|控制在|至多|最多|限于?|约|少于|<=|≤)\s*)?\d{1,6}\s*(?:个字|字符|字|words?)(?:\s*(?:以内|之内|内|左右|上下|以下))?(?=$|[^\p{L}\p{N}])/giu;

// Series already has its own scope-checked expansion. Never bypass its
// disambiguation or catalogue permission by retrying split topic words.
export function hasHistoryQualifier(query: string) { return HISTORY.test(query); }

function shortName(short: string, full: string): boolean {
  if (!/^\p{Script=Han}{2,3}$/u.test(short) || !full.startsWith(short[0]!)) return false;
  let index = 0;
  for (const ch of short) {
    const found = full.indexOf(ch, index);
    if (found < 0) return false;
    index = found + ch.length;
  }
  return true;
}

function seriesQuery(input: string) {
  const query = input.replace(LENGTH_LIMIT, " ");
  if (!HISTORY.test(query) || YEAR.test(query) ||
      /[《》“”"'‘’<>/\\+]|对比|比较|分别|除了|不要|无需|不参考/u.test(query)) return;
  const first = query.split(/[，,。；;]/u, 1)[0]!;
  const anchored = HISTORY.test(first) && Boolean(first.match(SAMPLE));
  const qualifiers = new Set<string>();
  // A request often names the collection in clause one, then repeats it
  // when specifying fields. Preserve unknown labels for catalogue checks,
  // rather than growing a dictionary of imperative verbs.
  const core = query.replace(new RegExp(HISTORY, "giu"), " ")
    .split(/[，,。；;]/u).filter((part, i) => {
      if (i === 0) return true;
      if (/^\s*(?:别编|勿编造|用表格|分点)\s*$/u.test(part)) return false;
      const residual = part.replace(OUTPUT, " ").replace(SAMPLE, " ")
        .split(/(?:列出|附上|注明|标注|给出|写明|说明|输出|只[列写给]?|[用和与及、的\s])/gu).filter(Boolean);
      if (!residual.length) return false;
      if (!anchored || !part.match(OUTPUT)) return true;
      for (const label of residual) if (label.length >= 2) qualifiers.add(label);
      return false;
    }).join(" ");
  if (qualifiers.size > 2 || /(?:和|与|及).{2}/u.test(core)) return;
  const pieces = core.replace(/期[中末](?=考试|试卷|试题)/gu, "").split(REQUEST);
  const terms = pieces.flatMap(p => p.split(SAMPLE)).filter(p => p.length >= 2);
  // A separate document subsection can be useful when choosing a chunk, but
  // it should not displace the subject. Do not fold other topics into one.
  const sections = terms.filter(p => /^(?:选择|判断|填空|计算|简答|论述|解答|分析|综合)题$/u.test(p));
  const topics = [...new Set(terms.filter(p => !sections.includes(p) && p.replace(OUTPUT, "") &&
    !/^.{0,4}(?:方案|提纲|清单|大纲|草稿)$/u.test(p)))].sort((a, b) => b.length - a.length);
  const [topic, alias] = topics;
  if (!topic || topic.length > 32 || topics.length > 2 || (alias && !shortName(alias, topic))) return;
  const samples = pieces.join(" ").match(SAMPLE) ?? [];
  const kind = samples.some(s => /^(?:题目|试卷|试题|真题|题型|分值|考试题?|期[中末]卷|卷子)$/u.test(s)) ? "试卷" : samples[0];
  return { topic, alias, kind, sections, qualifiers };
}

function pathTerms(path: string): string[] {
  // A common parent "finance+sales" is not a subject label for every child.
  return path.split(/[\\/]/u).filter(s => !/[+、,，&＆｜|]/u.test(s));
}

function resolveTopic(topic: string, files: FileRecord[]): string | undefined {
  const terms = files.map(f => pathTerms(f.rel_path));
  const direct = terms.filter(parts => parts.some(p => p.includes(topic))).length;
  if (direct < 3) return;
  if (!/^\p{Script=Han}{2,3}$/u.test(topic)) return topic;
  // Infer a short form only from repeated co-occurrence in the user's own
  // indexed paths. A matching initial alone, or a tie, is not enough.
  const counts = new Map<string, number>();
  for (const parts of terms) {
    if (!parts.some(p => p.includes(topic))) continue;
    const words = new Set(parts.flatMap(p => p.match(/\p{Script=Han}{4,18}/gu) ?? []));
    for (const word of words) {
      if (word.includes(topic) || !shortName(topic, word)) continue;
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  const [best, next] = [...counts].sort((a, b) => b[1] - a[1]);
  if (!best || best[1] < 3) return topic;
  if (next && next[1] * 1.5 >= best[1]) return;
  return best[0];
}

type Search = Omit<IndexSearchParams, "top_k" | "max_chunks_per_doc">;

export function wantsSeriesOutline(query: string): boolean {
  return HISTORY.test(query) && /结构|提纲|大纲|目录|题型|分值|章节|框架|outline|structure/iu.test(query);
}

// Extract line-addressable section labels even when PDF/Office conversion
// leaves short table cells in front. Never make up missing labels or totals.
function sectionExcerpt(evidence: Evidence, includeIntro: boolean): Evidence | undefined {
  const clean = redactText(evidence.text, { preserve_line_breaks: true });
  const lines = clean.split(/\r?\n/);
  const offset = evidence.locator.start_line ?? 1;
  const labels: string[] = [];
  const intro: string[] = [];
  const numbered: string[] = [];
  for (const [index, line] of lines.entries()) {
    const text = line.trim().replace(/\s+/gu, " ");
    if (!text) continue;
    const address = "L" + (offset + index) + " ";
    // Office tables can run straight into a heading on the same source line.
    // Respect actual cell boundaries, without matching arbitrary prose mid-line.
    const titleCell = line.match(/\t[^\S\t]*(?=(?:第[一二三四五六七八九十百\d]+[章节篇部]|[一二三四五六七八九十]{1,3}[、.．])\s*\S)/u);
    const candidate = titleCell ? line.slice(titleCell.index).trim().replace(/\s+/gu, " ") : text;
    const marker = candidate.match(/^(?:#{1,6}\s+(?!Page\s+\d+$).+|(?:chapter|section|part)\s+[\w.]+.+)|(?:^|^\S.{0,12}?\s)(第[一二三四五六七八九十百\d]+[章节篇部].+|[一二三四五六七八九十]{1,3}[、.．]\s*\S.+)$/iu);
    const heading = marker?.[1] ?? marker?.[0];
    if (heading) {
      const title = heading.split(/[。；;]/u, 1)[0]!;
      labels.push(address + (title.length > 96 ? textPrefix(title, 95) + "…" : title));
    } else if (/^\d{1,2}(?:\.\d+){0,3}[.．、\s]\s*\p{L}.{1,64}$/u.test(text)) {
      numbered.push(address + text);
    } else if (includeIntro && index < 6 && (YEAR.test(text) || intro.length === 0) && text.length <= 96) {
      intro.push(address + text);
    }
  }
  if (!labels.length && numbered.length >= 2) labels.push(...numbered);
  if (labels.length < (includeIntro ? 2 : 1)) return;
  return { ...evidence, text: [...intro, ...labels.slice(0, 16)].join("\n") };
}

export async function findDocumentSeries(
  ipc: SavaletdClient, params: Search, limit: number, original: Evidence[],
  allowCatalog: () => boolean, usable: (hit: Evidence) => boolean,
  allowSlice?: (scope: string) => boolean,
  signal?: AbortSignal,
): Promise<Evidence[] | undefined> {
  if (params.mode === "vector") return;
  const request = seriesQuery(params.query);
  if (!request) return;
  const { alias, kind, sections } = request;
  const { workspace_id, visible_scopes } = params;
  const lookup = async (label: string) => {
    signal?.throwIfAborted();
    if (!allowCatalog()) return;
    const catalog = await ipc.listCatalog({
      visible_scopes, ...(workspace_id ? { workspace_id } : {}),
      filters: { name_contains: label, index_state: "indexed" }, limit: 400, offset: 0,
    }, signal);
    return catalog.files.filter(f => visible_scopes.includes(f.visibility) &&
      (!workspace_id || f.workspace_id === workspace_id) && f.index_state === "indexed" && f.rel_path.includes(label));
  };
  let topic = request.topic;
  let files = await lookup(topic);
  // A verb may be glued to a Chinese noun with no separator. Prefer the
  // exact name (e.g. 写作技巧), retry once only on zero matches and require
  // the shorter label to be independently supported by the same catalogue.
  if (files?.length === 0 && !alias) {
    const noun = topic.replace(/^(?:撰写|起草|编写|重写|准备|设计|制作|梳理|归纳|查找|[拟写编出做列查找看])[份篇套个张]?(?=\p{Script=Han}{2})/u, "");
    if (noun !== topic) {
      topic = noun;
      files = await lookup(topic);
    }
  }
  if (!files) return;
  const subject = resolveTopic(topic, files);
  if (!subject) return;
  // Do not silently drop a second subject. A qualifier can name another
  // collection outside the first lookup. Re-authorize each bounded read.
  for (const label of request.qualifiers) {
    if ([topic, subject, alias].includes(label)) continue;
    const candidates = await lookup(label);
    if (!candidates || candidates.some(f => pathTerms(f.rel_path).some(p => p.includes(label)))) return;
  }
  // When both forms are in a query, require co-occurrence in the catalogue
  // before treating them as one subject.
  if (alias && !files.some(f => pathTerms(f.rel_path).some(p => p.includes(alias)))) return;
  // When filenames identify complete dated originals, go straight to their
  // bodies. Running a long request through OR search first can drown out the
  // subject with unrelated formatting words and scan a very large corpus.
  if (allowSlice && kind && wantsSeriesOutline(params.query) && limit >= 2) {
    const byYear = new Map<string, FileRecord>();
    for (const file of files) {
      const name = file.rel_path.split(/[\\/]/u).at(-1) ?? "";
      const year = name.match(YEAR)?.[1];
      if (!year || !name.includes(subject) || /答案|评分|确认表|审批|批注|解析|模板|样表|空表/u.test(name)) continue;
      if (kind === "试卷" ? !/卷|试题|真题/u.test(name) : !name.includes(kind)) continue;
      if (!byYear.has(year)) byYear.set(year, file);
    }
    if (byYear.size >= 2) {
      const chosen = [...byYear].sort(([a], [b]) => b.localeCompare(a)).slice(0, limit);
      const snippets: Evidence[] = [];
      for (const [, file] of chosen) {
        if (snippets.length >= limit) break;
        let start = 1;
        for (let page = 0; page < 2; page++) {
          signal?.throwIfAborted();
          if (!allowSlice(file.visibility)) break;
          try {
            const { evidence, total_lines } = await ipc.sliceDocument({
              visible_scopes: [file.visibility], workspace_id: file.workspace_id,
              doc_id: file.doc_id, start_line: start, end_line: start + 199,
            }, signal);
            if (!usable(evidence) || evidence.doc_id !== file.doc_id ||
              evidence.content_version !== file.content_hash || evidence.visibility !== file.visibility ||
              evidence.locator.workspace_id !== file.workspace_id || evidence.locator.path !== file.rel_path ||
              evidence.locator.start_line !== start || !evidence.text.trim()) break;
            const section = sectionExcerpt(evidence, page === 0);
            if (!page || section) snippets.push(section ?? evidence);
            const end = evidence.locator.end_line;
            if (!end || !total_lines || end >= total_lines || end < start || snippets.length >= limit ||
                (snippets.length === 1 && limit === 2)) break;
            start = end + 1;
          } catch (error) {
            if (ipcDenialCode(error)) throw error;
            break;
          }
        }
      }
      if (new Set(snippets.map(s => s.doc_id)).size >= 2) return snippets;
    }
  }
  // Lexical only: no second embedding call. Never return a catalogue row as evidence.
  signal?.throwIfAborted();
  const result = await ipc.searchIndex({
    ...params, query: [subject, kind].filter(Boolean).join(" "), mode: "lexical", top_k: 40, max_chunks_per_doc: 1,
  }, signal);
  const years = new Map<string, Evidence>();
  const extra: Evidence[] = [];
  const seen = new Set<string>();
  // Prefer a date on the document itself over an ancestor's batch date.
  // An answer key or approval record is weaker than the original sample.
  const priority = (h: Evidence) => {
    const name = h.locator?.path?.split(/[\\/]/u).at(-1) ?? "";
    const specific = sections.some(s => h.text.includes(s) || name.includes(s));
    return (specific ? 6 : 0) + (YEAR.test(name) ? 4 : 0) + (h.locator?.start_line === 1 ? 1 : 0) -
      (/答案|评分|确认表|审批|批注|解析/u.test(name) ? 3 : 0);
  };
  const ranked = [...original, ...result.hits.filter(usable)]
    .map(hit => ({ hit, score: priority(hit) }))
    .sort((a, b) => b.score - a.score);
  for (const { hit } of ranked) {
    const path = hit.locator?.path;
    if (!path || !hit.text.trim()) continue;
    const parts = pathTerms(path);
    const name = path.split(/[\\/]/u).at(-1);
    if (!name) continue;
    if (kind && !hit.text.includes(kind)) {
      const related = kind === "试卷" ? /卷|试题|真题/u.test(name) : parts.some(p => p.includes(kind));
      if (!related) continue;
    }
    if (!parts.some(p => p.includes(subject)) &&
      !(subject !== topic && parts.some(p => p === topic) && hit.text.includes(subject))) continue;
    const year = name.match(YEAR)?.[1] ?? parts.at(-2)?.match(/^((?:19|20)\d{2})(?:年|级)?$/u)?.[1];
    const document = [hit.visibility, hit.locator.workspace_id, year, name].join("\0");
    if (!year || seen.has(document)) continue;
    seen.add(document);
    if (years.has(year)) extra.push(hit);
    else years.set(year, hit);
  }
  if (years.size < 2) return;
  return [...years.values(), ...extra].slice(0, limit);
}
