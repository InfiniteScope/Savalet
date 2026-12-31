import { checkGrant, docKey } from "./library.js";

// On-demand extractive reading. No corpus index, native dependencies, network,
// or prompt. Only process the current document and keep the best short spans.
const fold = s => s.normalize("NFKC").toLowerCase();
const latinStop = new Set(("a an and any are as at be can could did do does explain for from give how i in is it list me my of " +
  "on or please show tell that the their there these this to what when where which who why will with would you about by was were " +
  "between document article paper summarize summary overview main point many much find details").split(" "));
const hanStop = /帮我|请问|告诉我|介绍一下|解释一下|有没有|能不能|是什么|什么是|什么|哪些|哪个|多少|为啥|为什么|如何|怎样|怎么|这篇|这个|那篇|本机|资料里|文中|相关|一下|总结|概括|主要内容|说了|[的呢嘛吗和与是了在]/gu;
const han = /\p{Script=Han}/u;
const tokens = /[\p{Script=Han}]+|[^\p{Script=Han}\p{P}\p{Z}\p{S}\p{C}]+/gu;

function queryTerms(query) {
  const words = new Set();
  for (const word of fold(query).replace(hanStop, " ").match(tokens) ?? []) {
    if (word.length >= 2 && !latinStop.has(word)) words.add(word);
    if (words.size === 16) break;
  }
  const terms = [];
  for (const word of words) {
    if (han.test(word)) {
      // A contiguous phrase beats dispersed characters. Overlapping pairs
      // handle compounds and suffixes without tokenizing the whole library.
      const chars = Array.from(word).slice(0, 36);
      const pairs = chars.slice(1).map((char, i) => chars[i] + char);
      terms.push(text => {
        if (text.includes(word)) return 1;
        if (pairs.length < 2) return 0;
        let found = 0;
        for (const pair of pairs) if (text.includes(pair)) found++;
        return found >= 2 ? 0.9 * found / pairs.length : 0;
      });
    } else {
      // Only the query is tokenized. Require word boundaries (art ≠ cart).
      const root = /^[a-z]{4,}s$/u.test(word) && !word.endsWith("ss") ? word.slice(0, -1) : word;
      const plural = /^[a-z]{4,}$/u.test(root) ? "s?" : "";
      const literal = root.replace(/[.*+?^$()|[\]\\]/gu, "\\$&");
      const re = new RegExp("(?:^|[^\\p{L}\\p{N}]|\\p{Script=Han})" + literal + plural +
        "(?=$|[^\\p{L}\\p{N}]|\\p{Script=Han})", "u");
      terms.push(text => text.includes(root) && re.test(text) ? 1 : 0);
    }
  }
  return terms;
}

function score(text, terms) {
  let total = 0;
  for (const match of terms) total += match(text);
  return total / terms.length;
}

function snippet(text, start, end) {
  // Never split a UTF-16 surrogate pair. Keep omissions visible.
  if (start && /[\udc00-\udfff]/u.test(text[start])) start--;
  if (end < text.length && /[\udc00-\udfff]/u.test(text[end])) end--;
  return (start ? "…" : "") + text.slice(start, end).trim().replace(/\s+/gu, " ") +
    (end < text.length ? "…" : "");
}

// Prefer a complete sentence containing the match. Keep a little adjacent
// context for definitions and answers on the line after a heading.
function focus(text, start, end, terms) {
  if (!terms.length || end - start <= 120) return { start, end };
  // A heading can land at the very end of a scoring window. Let its answer
  // continue into the next one without scanning the same document twice.
  const through = Math.min(text.length, end + 96);
  const fragment = text.slice(start, through);
  let best;
  for (const m of fragment.matchAll(/[^。！？!?\n]+?(?:[。！？!?\n]|\.(?=\s)|$)/gu)) {
    const rank = score(fold(m[0]), terms);
    if (rank && (!best || rank > best.rank)) best = { rank, from: m.index, to: m.index + m[0].length };
  }
  if (!best || best.rank < score(fold(fragment), terms)) return { start, end };
  if (best.to - best.from > 200) {
    const limit = best.to;
    for (let i = best.from; i < limit; i += 80) {
      if (score(fold(fragment.slice(i, i + 128)), terms) < best.rank) continue;
      return { start: start + i, end: Math.min(through, start + i + 160) };
    }
  }
  const context = best.to - best.from < 60 ? 80 : 0;
  return { start: start + best.from, end: Math.min(through, start + best.to + context) };
}

function* passages(text, terms) {
  // The overlap keeps an answer on either side of a window boundary findable.
  const size = 380;
  for (let i = 0; i < text.length; i += 280) {
    const end = Math.min(text.length, i + size);
    yield { start: i, end, rank: score(fold(text.slice(i, end)), terms) };
    if (end === text.length) break;
  }
}

function matchesScope(item, scope) {
  return (!scope.workspaceId || scope.workspaceId === item.workspaceId) &&
    (!scope.docId || (item.docId === scope.docId && item.version === scope.version));
}

const localNote = note => note.local && !note.libraryId && typeof note.text === "string";
export function localAvailable(state) {
  if (state.peer && !state.peer.confirmRequired && state.offline.length) return true;
  for (const note of state.notes.values()) if (localNote(note)) return true;
  return false;
}

// Validate at read time *and* just before returning results. A user may
// revoke a folder or replace a copy while a different file is being scanned.
export async function lookupLocal({ state, getText, query, scope = {}, cancelled = () => false, search = false }) {
  const initial = state();
  const peer = initial.peer;
  const terms = queryTerms(query);
  const literal = fold(query.trim());
  const specific = !!scope.docId;
  if (specific && (!scope.workspaceId || !scope.version)) throw Error("changed");
  if (scope.workspaceId) checkGrant(peer, peer, scope.workspaceId);
  const copies = peer && !peer.confirmRequired ? initial.offline.filter(item => matchesScope(item, scope)) : [];
  if (specific && !copies.length) throw Error("document_changed");
  const hits = [];
  let time = performance.now(), examined = 0;
  function check() {
    if (cancelled()) throw Error("cancelled");
    if (peer?.token !== state().peer?.token) throw Error("changed");
  }
  async function pause() {
    await new Promise(resolve => setTimeout(resolve, 0));
    check();
    time = performance.now();
  }
  async function consider(text, source, note = false) {
    examined++;
    const title = note ? "" : fold(source.title);
    const name = search && (title.includes(literal) || fold(source.path).includes(literal));
    const titleRank = terms.length ? score(title, terms) : 0;
    let start = 0, end = Math.min(380, text.length), rank = 0;
    if (terms.length) {
      let count = 0;
      for (const passage of passages(text, terms)) {
        if (passage.rank > rank) ({ start, end, rank } = passage);
        if (rank === 1) break;
        if (++count % 24 === 0 && performance.now() - time > 9) await pause();
      }
    } else if (search && literal) {
      const pos = fold(text).indexOf(literal);
      if (pos !== -1) {
        rank = 1;
        start = Math.max(0, pos - 68);
        end = Math.min(start + 380, text.length);
      }
    } else if (specific && /总结|概括|主要内容|说了什么|\b(?:summary|summarize|overview|main point)\b/iu.test(query)) {
      rank = 1;
    }
    // A title match by itself is sufficient to *find* a file, not to cite
    // the first paragraph of that file as the answer to a question.
    if (name || rank >= 0.5 || (rank >= 0.34 && rank + titleRank >= 1)) {
      if (rank) ({ start, end } = focus(text, start, end, terms));
      const excerpt = rank ? snippet(text, start, end) : "";
      const locator = !note && rank && start ? { ...source, focusStart: start, focusEnd: end } : source;
      hits.push({ source: locator, excerpt, rank: rank + titleRank * 0.18 + Number(!!name) });
      if (!search && hits.length > 4) {
        hits.sort((a, b) => b.rank - a.rank);
        hits.pop();
      }
    }
    if (performance.now() - time > 9) await pause();
  }
  check();
  for (const item of copies) {
    check();
    checkGrant(state().peer, peer, item.workspaceId);
    const text = await getText(peer, item);
    check();
    await consider(text, item);
  }
  if (!search && !scope.workspaceId) {
    for (const note of initial.notes.values()) {
      if (!localNote(note)) continue;
      check();
      await consider(note.text, { noteId: note.id, title: snippet(note.text, 0, Math.min(42, note.text.length)) }, true);
    }
  }
  check();
  const byId = new Map(state().offline.map(item => [docKey(item), item.version]));
  for (const { source } of hits) {
    if (source.noteId) {
      const note = state().notes.get(source.noteId);
      if (!note || !localNote(note) || note.text !== initial.notes.get(source.noteId)?.text) throw Error("changed");
    } else {
      checkGrant(state().peer, peer, source.workspaceId);
      if (byId.get(docKey(source)) !== source.version) throw Error("changed");
    }
  }
  return { hits: hits.sort((a, b) => b.rank - a.rank), examined };
}

export async function localAnswer(options) {
  const { hits, examined } = await lookupLocal(options);
  const en = options.locale === "en";
  if (!hits.length) {
    const empty = en ? "No local material in this selection. Download files while connected or add a note."
      : "所选范围没有本机资料。可连接电脑后下载正文，或在手机上记一条笔记。";
    const missing = en ? "No matching passage here. Try a term from the original or ask the computer when connected."
      : "本机没找到匹配的原文。请换用资料中的关键词，或连接电脑后再问。";
    return { text: examined ? missing : empty, sources: [] };
  }
  const unique = hits.filter((h, i) => hits.findIndex(x => x.excerpt === h.excerpt) === i);
  // Render with textContent only: linked or executable document syntax is inert.
  const text = [en ? "From this phone · original passages" : "本机资料 · 原文摘录",
    ...unique.map(({ excerpt }, index) => (index + 1) + ". " + excerpt)].join("\n\n");
  return { text, sources: unique.map(item => item.source) };
}
