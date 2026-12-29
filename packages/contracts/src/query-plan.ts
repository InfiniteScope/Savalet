import type { Evidence } from "./types.ts";
import { oneEdit } from "./spelling.ts";

/** Local-only query planning. Keep literal offsets for extensions separate
 * from normalized search terms. No plugin output is a source of new intent. */
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const han = /\p{Script=Han}/u;
const skip = new Set([
  ..."我的 请从 之前 给我 其中 有关 请帮 查查 请 请帮忙".split(" "),
  ..."我 我们 帮我 帮忙 请问 一下 帮 忙 能否 如何 什么 为什么 哪些 多少 哪个 怎么 能不能 可以 告诉 告诉我 能够 这个 那个 一些 一个 哪儿 现在 具体 这里 里面 根据 分别 一起 关于 以及 是否 或者 进行 通过 需要 搜索 查询 检索 找到 看看 查找 查一下 列出 提供 总结 整理 说说 介绍 回答 比较 对比 解释 简要 资料 笔记 文档 文件 知识库".split(" "),
  ..."a an the is are was were am will shall can would could should there these those this that in on of what how why who where when which whose from to into through between among about with by for and or my me we i you our your please tell give help find show list check search look up explain compare summarize using according provide notes files documents".split(" "),
]);
const quotes = /[《“"「\x60]([^》”"」\x60\r\n]{2,70})[》”"」\x60]/gu;
const word = /[\p{Script=Han}]+|[a-zA-Z0-9]+(?:[._+-][a-zA-Z0-9]+)*/gu;
const isPinned = (s: string) => /\d|[._+-]/.test(s) || /^[A-Z]{2,}$/.test(s);
const identifierIntent = /编号|型号|代号|序列号|订单号|标识符|批号|版本|原样|精确|逐字|\b(?:id|sku|serial|ref(?:erence)?|model|version|exact(?:ly)?|literal|verbatim)\b/iu;
let segmenter: Intl.Segmenter | undefined;

function split(run: string) {
  if (run.length <= 2) return [run];
  segmenter ??= new Intl.Segmenter("zh", { granularity: "word" });
  const words = Array.from(segmenter.segment(run), seg => seg.segment);
  const terms: string[] = [];
  let singles = "";
  // ICU can return the characters of a rare compound separately. Join
  // contiguous fragments without ever bridging a real word or a stop word.
  for (const part of [...words, ""]) {
    if (part.length === 1 && !/[的了吗呢吧和及与在是有从再将]/u.test(part) && !skip.has(part)) {
      singles += part;
      continue;
    }
    if (singles.length > 5) terms.push(...(singles.match(/.{2}/gu) ?? []));
    else if (singles.length >= 2) terms.push(singles);
    singles = "";
    if (part.length >= 2 && !skip.has(part)) terms.push(part);
  }
  return terms;
}

function parts(source: string) {
  const quoted = [...source.matchAll(quotes)].map(m => m[1]!.trim()).filter(s => s.length > 1);
  const tokens = [...source.replace(quotes, " ").matchAll(word)].map(m => m[0]);
  const pinned = [...quoted], other: string[] = [];
  for (const token of tokens) {
    if (token.length < 2 || skip.has(token.toLowerCase())) continue;
    if (han.test(token)) other.push(...split(token));
    else if (isPinned(token)) pinned.push(token);
    else other.push(token);
  }
  return { pinned: [...new Set(pinned)], other: [...new Set(other)] };
}

/** Advisory only, never dispatch. The original validator must still approve
 * each literal. No transliteration, joins across gaps or generated spellings. */
export function querySuggestions(redacted: string, allows: (q: string) => boolean, previous?: string) {
  const { pinned, other } = parts(redacted.slice(0, 4096));
  const choices = [...pinned, ...other.sort((a, b) => b.length - a.length)];
  return [...new Set(choices)].filter(q => q !== previous?.trim() && q.length <= 64 &&
    !/^(?:dsh|mcp|savalet|skill|plugin)$/i.test(q) &&
    !/^\d+$/.test(q) && redacted.includes(q) && allows(q)).slice(0, 4);
}

export interface SearchPlan {
  pins: string[];
  terms: string[];
  probe: string;
  corrected?: boolean;
}

function independent(terms: string[]) {
  return terms.some(t => terms.some(k => !k.includes(t) && !t.includes(k)));
}

// An intact prefix plus a single other concept is usually enough to
// recognize a typing error. At the start of a word require two independent
// concepts *and* a transposition, not a substitution or an inferred name.
function localSpelling(term: string, context: string[], snippets: string[]) {
  let found: string | undefined;
  for (const text of snippets) {
    for (const m of text.matchAll(/(?<![\w.@/\\-])[a-z]{5,33}(?![\w@/\\-]|\.\w)/g)) {
      const word = m[0];
      if (word === found || !oneEdit(term, word) || context.includes(word)) continue;
      const near = text.slice(Math.max(0, m.index - 160), m.index + word.length + 160);
      const anchors = context.filter(k => !word.includes(k) && !k.includes(word) && containsTerm(near, k));
      if (!anchors.length) continue;
      if (word.slice(0, 3) !== term.slice(0, 3) && (!independent(anchors) ||
          term.length !== word.length || [...term].sort().join("") !== [...word].sort().join(""))) continue;
      if (found) return;
      found = word;
    }
  }
  return found;
}

function header(hit: Evidence) {
  return normalize([hit.title, hit.heading, hit.locator?.path].join("\n"));
}

// Scope is always supplied by the caller. Phrases pointing at the user's
// collection are useful in conversation but match almost every title in it.
// Remove only the retrieval frame, never a named collection or identifier.
function subjectTerms(input: string, pinned: string[], other: string[]) {
  if (input.length < 10 || /[\\/@]|仅限|只看|排除|不要|忽略|\b(?:except|only|exclude)\b/iu.test(input)) return other;
  const collection = /(?:我(?:们)?(?:的)?|本地|现有|个人|已)(?:之前|以前|曾经)?(?:收集|收藏|保存|整理|上传|导入|存档|记录|读|看)?(?:过)?的?(?:知识库|库|笔记|文档|资料|材料|书签|附件|文件|文章|课件|教材|课程|讲义|记录)(?:中|里|里面)?(?:查找|查|搜索|找|检索)?/gu;
  const english = /\b(?:in|from|through|using|search|check)\s+(?:my|our|the local)\s+(?:saved\s+|uploaded\s+|personal\s+)?(?:notes|library|collection|archive|documents|files|knowledge base)\b/giu;
  const body = input.replace(quotes, " ");
  const focus = body.replace(collection, " ").replace(english, " ")
    .replace(/^\s*(?:[Ww]hat|[Ww]hy|[Ww]hen|[Ww]here|[Hh]ow)\s+(?:do|does|did)\s+/u, "")
    .replace(/^\s*(?:请(?:你|问)?|能否|可以|能不能|麻烦你?|帮我|给我|查一下|找一下|有没有|关于|[从在](?=\s)){1,6}\s*/u, "")
    .replace(/(?:是怎样的|是什么样的|有哪些|是多少|怎么回事|是怎么说的|有什么说法|具体是什么)[?？。]*$/u, "");
  if (focus === body) return other;
  const parsed = parts(focus);
  if (parsed.pinned.some(p => !pinned.includes(p))) return other;
  return parsed.other.length + pinned.length >= 2 ? parsed.other : other;
}

export function planSearch(query: string, authorized: readonly Evidence[]): SearchPlan {
  const input = query.normalize("NFKC").slice(0, 1000);
  const { pinned, other } = parts(input);
  const pins = [...new Set(pinned.map(normalize))];
  let ordinary = [...new Set(subjectTerms(input, pinned, other).map(normalize))].filter(s => !pins.includes(s)).slice(0, 20);
  let probe = "";
  let corrected = false;
  if (pins.length <= 6 && !/[\\/@]|https?:/iu.test(input)) {
    // Only recover a misspelt word that co-occurs with another literal.
    // Never infer an identifier, version, name in quotes or a new subject.
    if (authorized.length && !identifierIntent.test(input) && pins.length + ordinary.length >= 2 &&
        ordinary.some(t => /^[a-z]{6,32}$/.test(t))) {
      const literals = authorized.map(h => normalize(h.text.slice(0, 8192)) + "\n" + header(h));
      let snippets: string[] | undefined;
      for (const term of ordinary) {
        if (!/^[a-z]{6,32}$/.test(term) || literals.some(text => containsTerm(text, term))) continue;
        snippets ??= authorized.map(h => readingText(h.text.slice(0, 8192)));
        if (snippets.some(text => containsTerm(text, term))) continue;
        const context = [...pins, ...ordinary].filter(t => t !== term);
        const fix = localSpelling(term, context, snippets);
        if (!fix || context.includes(fix)) continue;
        ordinary = ordinary.map(t => t === term ? fix : t);
        corrected = true;
        break;
      }
    }
    const compact = [...pins, ...ordinary].join(" ");
    if (compact.length >= 4 && compact.length <= 500 && compact !== normalize(query)) probe = compact;
  }
  return { pins, terms: [...pins, ...ordinary], probe, corrected };
}

export function containsTerm(text: string, token: string) {
  if (!/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(token)) return text.includes(token);
  // In particular, NX-7 is not NX-70. A full stop still ends a sentence.
  for (let pos = text.indexOf(token); pos !== -1; pos = text.indexOf(token, pos + 1)) {
    const before = text[pos - 1] ?? "";
    const after = text[pos + token.length] ?? "";
    if (/[a-z0-9_]/.test(before + after)) continue;
    if (/\d/.test(token) && (after === "." && /\d/.test(text[pos + token.length + 1] ?? "") ||
        before === "." && /\d/.test(text[pos - 2] ?? ""))) continue;
    return true;
  }
  return false;
}

/** Collapse scanner artefacts only for ordinary words. Exact references,
 * versions, named constraints and the text ultimately cited stay literal. */
function readingText(s: string) {
  return normalize(s.replace(/\u00ad/g, "").replace(/([a-z])-\r?\n(?=[a-z])/giu, "$1"))
    .replace(/(\p{Script=Han}) (?=\p{Script=Han})/gu, "$1");
}

// A heading or a standalone question can repeat every word without
// supplying a passage. Do not make this inference for truncated text,
// a table containing answers, or an adjacent window with more context.
function cueOnly(hit: Evidence, literal: string) {
  if (hit.context_before || hit.context_after || hit.text.length > 512) return false;
  if ((hit.heading && literal === normalize(hit.heading)) || literal === normalize(hit.title)) return true;
  const lines = hit.text.trim().split(/\r?\n/u).filter(s => s.trim());
  return lines.length > 0 && lines.every(line =>
    /^\s*(?:#{1,6}\s+[^:：。！？?!]+|(?:[-*]\s+)?\[[^\]]+\]\([^)]+\)|[^.:：。！？?!|]+[?？])\s*$/u.test(line));
}

function nearby(body: string, terms: string[]) {
  let count = 0;
  if (terms.length < 2) return count;
  for (let i = 0; i < body.length; i += 160) {
    const fragment = body.slice(i, i + 320);
    count = Math.max(count, terms.filter(k => containsTerm(fragment, k)).length);
    if (count === terms.length) break;
  }
  return count;
}

export function querySupport(plan: SearchPlan, hit: Evidence) {
  const raw = hit.text.slice(0, 8192);
  const literal = normalize(raw);
  const body = readingText(raw);
  const heading = header(hit);
  const inBody = plan.terms.filter(key => containsTerm(plan.pins.includes(key) ? literal : body, key));
  const matched = new Set(plan.terms.filter(k => inBody.includes(k) || containsTerm(heading, k)));
  const pins = plan.pins.filter(k => matched.has(k)).length;
  const together = nearby(body, inBody);
  const cue = cueOnly(hit, literal);
  // Some importers repeat the heading as the first line of every
  // passage. Keep that evidence, but a repeated heading should not give
  // an unrelated paragraph a co-occurrence bonus over the actual text.
  let direct = cue ? 0 : together;
  const eol = raw.indexOf("\n");
  if (direct && eol > 0 && eol <= 256) {
    const first = normalize(raw.slice(0, eol));
    if (/^#{1,6}\s/u.test(first) || first === normalize(hit.title) || (hit.heading && first === normalize(hit.heading))) {
      direct = nearby(readingText(raw.slice(eol + 1)), inBody);
    }
  }
  return { hit, pins, matched: matched.size, body: inBody.length, together, direct, inBody, cue };
}

type Support = ReturnType<typeof querySupport>;

/**
 * Reject dominated lexical matches only when another authorized passage
 * actually connects the terms. A document title alone, or one repeated
 * word in otherwise unrelated material, should not fill the remaining
 * slots. A new detail, named entity, version or nearby context can still
 * matter. This is never a gate on vector matches.
 */
export function lexicalSupport(plan: SearchPlan, rows: Support[]) {
  if (plan.terms.length < 2 || rows.length < 2) return;
  const anchors = rows.filter(row => row.direct >= 2 && corroborated(plan, row));
  if (!anchors.length) return;
  const covered = new Set(anchors.flatMap(row => row.inBody));
  const versions = new Map<string, Set<string>>();
  const family = (hit: Evidence) => JSON.stringify([hit.visibility, hit.locator.workspace_id, hit.doc_id]);
  for (const { hit } of rows) {
    const key = family(hit);
    if (!versions.has(key)) versions.set(key, new Set());
    versions.get(key)!.add(hit.content_version);
  }
  return new Set(rows.filter(row => {
    const hit = row.hit;
    if (versions.get(family(hit))!.size > 1 || hit.score_breakdown?.vector_score != null) return true;
    if (row.cue && anchors.some(a => row.inBody.every(t => a.inBody.includes(t)))) return false;
    if (row.body >= 2 || row.inBody.some(t => !covered.has(t) || plan.pins.includes(t)) ||
        (row.body > 0 && row.matched === plan.terms.length)) return true;
    // Adjacent text is returned to the reader too. Do not discard the
    // anchor of an adjacent passage that adds support to this query.
    if (!hit.context_before && !hit.context_after) return false;
    const near = normalize((hit.context_before ?? "").slice(-4096) + "\n" + (hit.context_after ?? "").slice(0, 4096));
    return plan.terms.some(t => !row.inBody.includes(t) && containsTerm(near, t));
  }).map(row => row.hit));
}

/** If an ordinary word has no literal support, try its two or more
 * independent neighbours. Nothing from the corpus enters this probe.
 * The caller still has to verify the spelling on the returned page. */
export function contextProbe(query: string, plan: SearchPlan, rows: readonly Support[]) {
  if (plan.corrected || plan.terms.length < 3 || plan.pins.length > 4 ||
      /[\\/@]|https?:/iu.test(query) || identifierIntent.test(query)) return;
  const absent = plan.terms.filter(t => /^[a-z]{6,32}$/.test(t) && !plan.pins.includes(t) &&
    !rows.some(r => r.inBody.includes(t) || containsTerm(header(r.hit), t)));
  if (absent.length !== 1) return;
  const word = absent[0]!;
  const rest = plan.terms.filter(t => t !== word);
  if (!independent(rest.filter(k => han.test(k) || k.length >= 3))) return;
  return { probe: rest.join(" "), word };
}

/** A second, purely lexical reading for one OCR-like word inside a longer
 * question. Preserve exact identifiers, quotations, model/version syntax,
 * and any spelling the first authorized page actually supports. */
export function scanAlternative(query: string, plan: SearchPlan, rows: readonly Support[]) {
  if (plan.terms.length < 2 || plan.pins.length > 4 || plan.corrected ||
      /[\\/@]|https?:/iu.test(query) || identifierIntent.test(query)) return;
  const quoted = [...query.matchAll(quotes)].map(m => normalize(m[1]!));
  const doubtful = plan.pins.filter(t => /^[a-z]+[0158][a-z]+$/.test(t) && t.length >= 5 && t.length <= 32);
  if (doubtful.length !== 1) return;
  const token = doubtful[0]!;
  if (quoted.includes(token) || rows.some(({hit,inBody}) => inBody.includes(token) ||
      containsTerm(header(hit), token))) return;
  const digit = token.match(/[0158]/)![0]!;
  const choices = digit === "1" ? ["l","i"] : [digit === "0" ? "o" : digit === "5" ? "s" : "b"];
  const alternatives = choices.map(c => token.replace(digit,c)).filter(t => !plan.terms.includes(t));
  if (!alternatives.length) return;
  const rest = plan.terms.filter(t => t !== token);
  const probe = [...alternatives, ...rest].join(" ");
  if (probe.length > 500) return;
  const variants = alternatives.map(t => ({
    ...plan, pins: plan.pins.map(k => k === token ? t : k), terms: [t, ...rest], probe,
  }));
  return { probe, variants };
}

// A short acronym is far more ambiguous than a word. Do not generate a
// dictionary of near neighbours. Look up only the remaining literal context,
// and accept at most one spelling actually present with independent anchors
// in an authorized passage. Exact searches and identifier fields opt out.
export function acronymProbe(query: string, plan: SearchPlan, rows: readonly Support[]) {
  if (plan.pins.length !== 1 || plan.terms.length < 3 || plan.corrected ||
      /[\\/@《“"「\x60]/u.test(query) || identifierIntent.test(query)) return;
  const token = plan.pins[0]!;
  const letters = /^[a-z]{3,5}$/.test(token);
  const scan = /^[a-z]+[0158][a-z]+$/.test(token) && token.length <= 4;
  if ((!letters && !scan) || !query.normalize("NFKC").includes(token.toUpperCase()) || rows.some(r => r.pins)) return;
  const rest = plan.terms.filter(t => t !== token);
  const anchors = rest.filter(t => han.test(t) || t.length >= 3);
  if (anchors.length < 2) return;
  const matches = (s: string) => {
    if (s.length !== token.length || rest.includes(s)) return false;
    if (letters) {
      // A single substitution often denotes a related but distinct entity.
      // Only a transposition preserves every letter of the original term.
      const i = [...token].findIndex((c,j) => s[j] !== c);
      return i >= 0 && s[i] === token[i+1] && s[i+1] === token[i] && s.slice(i+2) === token.slice(i+2);
    }
    return s === token.replace("0","o").replace("5","s").replace("8","b").replace("1","i") ||
      s === token.replace("1","l");
  };
  function resolve(hits: readonly Evidence[]) {
    if (hits.some(hit => querySupport(plan,hit).pins)) return;
    const alternatives = new Set<string>();
    const supported = new Set<Evidence>();
    for (const hit of hits) {
      const text = hit.text.slice(0,8192).normalize("NFKC");
      for (const m of text.matchAll(/(?<![\w.-])[A-Z]{3,5}(?![\w-]|\.\w)/g)) {
        const term = m[0].toLowerCase();
        if (!matches(term)) continue;
        const nearby = readingText(text.slice(Math.max(0,m.index - 160),m.index + 160));
        const found = anchors.filter(t => containsTerm(nearby,t));
        // Substrings of one compound cannot corroborate one another.
        if (!independent(found)) continue;
        alternatives.add(term);
        supported.add(hit);
        if (alternatives.size > 1) return;
      }
    }
    const [replacement] = alternatives;
    if (!replacement) return;
    return { plan: { pins:[replacement], terms:[replacement,...rest], probe:"", corrected:true }, supported };
  }
  return {probe:rest.join(" "),resolve};
}

export function corroborated(plan: SearchPlan, row: Support) {
  // A second probe is a precision fallback. Include weak matches only from
  // the original search, never from a short reformulation.
  return row.pins === plan.pins.length && row.body > 0 &&
    row.matched >= Math.max(2, Math.ceil(plan.terms.length * 0.5));
}

export function weakCoverage(plan: SearchPlan, rows: Support[]) {
  if (!plan.probe || plan.terms.length < 2) return false;
  if (!rows.length || plan.corrected) return true;
  // Keep short topical searches cheap. The vector search may correctly
  // recover paraphrases even when the heading and body use different words.
  if (plan.pins.length && !rows.some(r => r.pins === plan.pins.length)) return true;
  return rows.every(r => r.cue) ||
    (plan.terms.length >= 3 && !rows.some(r => !r.cue && corroborated(plan, r)));
}

/** Work on fully scope-filtered candidates only. Preserve order unless a
 * clear improvement can make a difference. No score-scale assumptions. */
export function orderBySupport(plan: SearchPlan, rows: Support[]) {
  if (plan.terms.length < 2) return rows.map(r => r.hit);
  if (!rows.some(r => corroborated(plan, r))) return rows.map(r => r.hit);
  const n = plan.terms.length;
  // Estimate specificity within this authorized page only. A rare body
  // match can disambiguate a common title shared by every passage.
  const counts = new Map<string, number>();
  for (const row of rows) for (const term of row.inBody) counts.set(term, (counts.get(term) ?? 0) + 1);
  const score = (row: Support) => {
    const sparse = row.inBody.reduce((sum, term) => sum + Math.log2((rows.length + 1) / (counts.get(term)! + 1)), 0);
    return 4 * row.pins + 6 * row.matched / n + 3 * row.body / n +
      (row.together >= 2 ? 4 * row.together / n : 0) + Math.min(2, sparse / n);
  };
  // Rank is a prior, not a linear penalty. A fully supported result found
  // during the follow-up must still be able to beat a page of partial hits.
  const ranked = rows.map((row, rank) => ({
    row, weight: score(row) + Number(corroborated(plan, row)) - Math.log2(1 + rank),
  })).sort((a, b) => b.weight - a.weight);
  // Break a heading-led tie only with a corroborated passage. The
  // original lead may contain a unique term that shouldn't be displaced.
  const lead = ranked[0]!.row;
  if (lead.direct < 2 && (lead.cue || lead.together >= 2 || lead.matched > lead.body)) {
    const i = ranked.findIndex(({ row }) => row.direct >= 2 && corroborated(plan, row) &&
      lead.inBody.every(t => row.inBody.includes(t)));
    if (i > 0) ranked.unshift(...ranked.splice(i, 1));
  }
  return ranked.map(({ row }) => row.hit);
}
