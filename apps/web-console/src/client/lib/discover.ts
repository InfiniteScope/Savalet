import { discoveryGroup, rankDiscovery, topicKey, topicTerms, translationTitle } from "@savalet/contracts/discovery";
import type { DiscoveryEntry, DiscoveryMark, DiscoverySource, DiscoveryState, DiscoveryTranslation } from "@savalet/contracts";

const normalize = (s: string) => s.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");

export function inputTopics(existing: string[], raw: string) {
  const terms = new Map<string, string>();
  for (const item of [...existing, ...raw.split(/[,，、;\n；]+/)]) {
    const topic = item.trim().replace(/\s+/g, " ").replaceAll("｜", "|");
    if (topic && !terms.has(topicKey(topic))) terms.set(topicKey(topic), topic);
  }
  return [...terms.values()];
}

export function availableSuggestions(suggestions: string[], topics: string[]) {
  const selected = new Set(topics.flatMap(topic => topic.split("|").map(topicKey)));
  return suggestions.filter(name => !selected.has(topicKey(name)));
}

export type ReadingTab = "recommended" | "explore" | "updates" | "all" | "saved" | "hidden";
export type ReadingFilters = { tab: ReadingTab; query: string; source: string; topic: string; newest: boolean };
export const initialFilters: ReadingFilters = { tab: "recommended", query: "", source: "", topic: "", newest: false };

export const sourceGroups = [
  ["zh-journals", "中文期刊", "Chinese journals"],
  ["zh-engineering", "中文技术博客", "Chinese engineering blogs"],
  ["zh-community", "中文社区", "Chinese communities"],
  ["international", "国际来源", "International sources"],
] as const;

export function includesSource(filter: string, id: DiscoverySource) {
  const group = discoveryGroup(id);
  const paper = id === "arxiv" || group === "zh-journals";
  if (filter === "papers") return paper;
  if (filter === "blogs") return !paper;
  if (filter === "zh") return group !== "international";
  return !filter || filter === group || filter === id;
}

function canonicalLink(entry: DiscoveryEntry) {
  if (!entry.blog || !URL.canParse(entry.blog.url)) return entry.id;
  const link = new URL(entry.blog.url);
  link.hash = "";
  for (const key of [...link.searchParams.keys()]) if (/^utm_/i.test(key)) link.searchParams.delete(key);
  return link.href;
}

export function applyDiscoveryMark(state: DiscoveryState, id: string, mark: DiscoveryMark): DiscoveryState {
  const entries = [...state.papers, ...state.other].flatMap(p => {
    if (p.id !== id) return [p];
    if (mark === "none" && !state.sources.includes(p.blog?.source ?? "arxiv")) return [];
    return [{ ...p, mark }];
  });
  return { ...state, ...rankDiscovery(entries, state.topics, state.use_feedback !== false) };
}

export function readingList(state: DiscoveryState, filters: ReadingFilters, translations: Map<string, DiscoveryTranslation>) {
  const { source, topic, tab, query, newest } = filters;
  const words = normalize(query).match(/"[^"]+"|[^\s"]+/g)?.map(w => w.startsWith('"') ? [w.slice(1, -1)] : topicTerms(w)) ?? [];
  const rows: { item: DiscoveryEntry; score: number }[] = [];
  const counts = { recommended: 0, explore: 0, updates: 0, all: 0, saved: 0, hidden: 0 };
  const active = new Set(state.sources);
  const entries = [...state.papers, ...state.other];
  // Do not re-suggest a link already saved or hidden via another feed.
  const seen = new Set(entries.filter(item => item.mark !== "none" &&
    includesSource(source, item.blog?.source ?? "arxiv")).map(canonicalLink));
  for (const item of entries) {
    const id = item.blog?.source ?? "arxiv";
    if (!includesSource(source, id)) continue;
    if (topic && !item.matches.includes(topic)) continue;
    let score = 0;
    if (words.length) {
      const translated = state.translation_mode === "llm" ? item.translation : translations.get(item.id);
      const title = normalize([item.title, translated?.title].join(" "));
      const fields = normalize([item.id, item.blog?.name ?? "arXiv", item.blog?.url, ...item.authors,
        ...item.matches, item.summary, translated?.summary].join(" "));
      if (!words.every(group => group.some(word => title.includes(word) || fields.includes(word)))) continue;
      score = words.filter(group => group.some(word => title.includes(word))).length;
    }
    // A community and the publisher can link to the same article. Keep the
    // original entries for per-source filtering and never merge marked records.
    if (item.mark === "none" && active.has(id)) {
      const link = canonicalLink(item);
      if (seen.has(link)) continue;
      seen.add(link);
    }
    const fresh = item.mark === "none" && active.has(id);
    const recommended = fresh && (!state.topics.length || !!item.matches.length || !!item.follow_up);
    const explore = fresh && !item.matches.length && !item.follow_up;
    const updates = fresh && !!item.follow_up;
    const all = item.mark !== "hidden" && (active.has(id) || item.mark === "saved");
    const eligible = { recommended, explore, updates, all, saved: item.mark === "saved", hidden: item.mark === "hidden" };
    if (recommended) counts.recommended++;
    if (explore) counts.explore++;
    if (updates) counts.updates++;
    if (all) counts.all++;
    if (item.mark !== "none") counts[item.mark]++;
    if (eligible[tab]) rows.push({ item, score });
  }
  // Interleave sources inside each feedback tier, keeping the server's
  // ordering within a source. Search and explicit date order take priority.
  if (tab === "explore" && !newest && !words.length) {
    const offsets = new Map<string, number>();
    for (const row of rows) {
      const source = row.item.blog?.source ?? "arxiv";
      const key = source + ":" + (row.item.feedback === "hidden");
      const turn = offsets.get(key) ?? 0;
      offsets.set(key, turn + 1);
      row.score = turn + (row.item.feedback === "hidden" ? rows.length : 0);
    }
    rows.sort((a, b) => a.score - b.score);
  }
  // Stable sort preserves the server's personal ranking on ties.
  if (newest || words.length) rows.sort((a, b) =>
    (newest ? 0 : b.score - a.score) || b.item.published.localeCompare(a.item.published));
  return { counts, items: rows.map(r => r.item) };
}

// A missing device model never initiates a download or a remote request.
type LanguagePair = { sourceLanguage: string; targetLanguage: string };
type DeviceTranslator = {
  availability(pair: LanguagePair): Promise<string>;
  create(options: LanguagePair & { signal: AbortSignal; monitor: (events: EventTarget) => void }): Promise<{
    translate(input: string, options: { signal: AbortSignal }): Promise<string>;
    destroy(): void;
  }>;
};
const pair = { sourceLanguage: "en", targetLanguage: "zh" };
const device = () => (globalThis as typeof globalThis & { Translator?: DeviceTranslator }).Translator;

export async function deviceTranslationStatus() {
  try { return await device()?.availability(pair) ?? "unavailable"; }
  catch { return "unavailable"; }
}

export async function deviceTranslate(item: DiscoveryEntry, signal: AbortSignal, progress: (percent: number) => void): Promise<DiscoveryTranslation> {
  const translator = await device()?.create({ ...pair, signal, monitor(events) {
    events.addEventListener("downloadprogress", event => {
      const fraction = (event as ProgressEvent).loaded;
      if (!signal.aborted && Number.isFinite(fraction)) progress(Math.round(fraction * 100));
    });
  } });
  if (!translator) throw new Error("TRANSLATOR_UNAVAILABLE");
  try {
    const { prefix, subject } = translationTitle(item.title, item.blog?.source);
    const title = await translator.translate(subject, { signal });
    const summary = item.summary ? await translator.translate(item.summary, { signal }) : "";
    if (!title.trim() || (item.summary && !summary.trim())) throw new Error("EMPTY_TRANSLATION");
    return { title: prefix + title.trim(), summary };
  } finally { translator.destroy(); }
}
