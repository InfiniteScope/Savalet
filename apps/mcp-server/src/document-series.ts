import type { Evidence, FileRecord, IndexSearchParams, SavaletdClient } from "@savalet/contracts";

// Limit the extra catalogue read to open-ended requests for past examples.
// Literal references, specific years and comparisons need the original ranking.
const HISTORY = /(?:往年|历年|历届|往届|以往|过往|近几年|过去几年|past years?|previous years?)/iu;
const YEAR = /(?:^|\D)((?:19|20)\d{2})(?!\d)/u;
const REQUEST = /(?:按照|参考|参照|根据|借鉴|基于|按|给我|帮我|请|一套|一份|一张|一个|出个|[出写做拟]一[份套个张]?|生成|整理|列出|找出|的|[^\p{L}\p{N}]+)/gu;
const SAMPLE = /(?:题目|试卷|试题|真题|题型|分值|考试|报告|总结|模板|样本|记录|范例|样例|案例|数据|资料|原文|样稿)/gu;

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

function seriesQuery(query: string) {
  if (!HISTORY.test(query) || YEAR.test(query) ||
      /[《》“”"'‘’<>/\\+]|对比|比较|分别|除了|不要|无需|不参考/u.test(query)) return;
  // Exclude trailing formatting instructions, not subject constraints.
  const core = query.replace(/[，,。；;]\s*(?:只(?:列|写|给|输出)|用表格|分点|限\d|\d+\s*字).*$/u, "");
  if (/(?:和|与|及).{2}/u.test(core)) return;
  const pieces = core.replace(HISTORY, " ").replace(/期[中末](?=考试|试卷|试题)/gu, "").split(REQUEST);
  const terms = pieces.flatMap(p => p.split(SAMPLE)).filter(p => p.length >= 2);
  // A separate document subsection can be useful when choosing a chunk, but
  // it should not displace the subject. Do not fold other topics into one.
  const sections = terms.filter(p => /^(?:选择|判断|填空|计算|简答|论述|解答|分析|综合)题$/u.test(p));
  const topics = [...new Set(terms.filter(p => !sections.includes(p) &&
    !/^.{0,4}(?:方案|提纲|清单|大纲|草稿)$/u.test(p)))].sort((a, b) => b.length - a.length);
  const [topic, alias] = topics;
  if (!topic || topic.length > 32 || topics.length > 2 || (alias && !shortName(alias, topic))) return;
  const samples = pieces.join(" ").match(SAMPLE) ?? [];
  const kind = samples.some(s => /^(?:题目|试卷|试题|真题|题型|分值|考试)$/u.test(s)) ? "试卷" : samples[0];
  return { topic, alias, kind, sections };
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

export async function findDocumentSeries(
  ipc: SavaletdClient, params: Search, limit: number, original: Evidence[],
  allowCatalog: () => boolean, usable: (hit: Evidence) => boolean,
): Promise<Evidence[] | undefined> {
  if (params.mode === "vector") return;
  const request = seriesQuery(params.query);
  if (!request || !allowCatalog()) return;
  const { topic, alias, kind, sections } = request;
  const { workspace_id, visible_scopes } = params;
  const catalog = await ipc.listCatalog({
    visible_scopes, ...(workspace_id ? { workspace_id } : {}),
    filters: { name_contains: topic, index_state: "indexed" }, limit: 100, offset: 0,
  });
  const files = catalog.files.filter(f => visible_scopes.includes(f.visibility) &&
    (!workspace_id || f.workspace_id === workspace_id) && f.index_state === "indexed" && f.rel_path.includes(topic));
  const subject = resolveTopic(topic, files);
  if (!subject) return;
  // When both forms are in a query, require co-occurrence in the catalogue
  // before treating them as one subject.
  if (alias && !files.some(f => pathTerms(f.rel_path).some(p => p.includes(alias)))) return;
  // Lexical only: no second embedding call. Never return a catalogue row as evidence.
  const result = await ipc.searchIndex({
    ...params, query: [subject, kind].filter(Boolean).join(" "), mode: "lexical", top_k: 40, max_chunks_per_doc: 1,
  });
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
