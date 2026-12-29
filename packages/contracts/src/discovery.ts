import type { DiscoveryEntry, DiscoverySource } from "./types.ts";

// Source IDs are stable local settings. A category is a view, never an opt-in.
export function discoveryGroup(source: DiscoverySource) {
  switch (source) {
    case "aas": case "hplpb": case "geophysics": case "scau": case "scnu": return "zh-journals";
    case "meituan": case "zhangxinxu": return "zh-engineering";
    case "sspai": case "oschina": return "zh-community";
    default: return "international";
  }
}

export function discoveryFeedOnly(source: DiscoverySource) {
  const group = discoveryGroup(source);
  return source === "hackernews" || group === "zh-journals" || group === "zh-community";
}

// Optional search aliases for exact topic names. Never use this dictionary
// to infer, enumerate or preselect the reader's interests.
export const discoveryAliases = new Map([
  ["机器人", ["robotics", "robots", "humanoid"]],
  ["操作系统", ["operating system", "linux kernel"]],
  ["计算机视觉", ["computer vision", "image recognition"]],
  ["数学", ["math", "mathematics"]],
  ["统计学", ["statistics", "statistical"]],
  ["网络", ["network", "networking"]],
  ["数据库", ["database", "postgres", "mysql", "sqlite"]],
  ["前端", ["frontend", "front-end", "javascript", "react", "css", "web development"]],
  ["编译器", ["compiler", "llvm"]],
  ["分布式系统", ["distributed systems", "distributed computing"]],
  ["机器学习", ["machine learning"]],
  ["开源", ["open source", "open-source"]],
  ["强化学习", ["reinforcement learning", "offline rl", "rlhf", "policy optimization"]],
  ["Agent 工程", ["agents", "llm agent", "agentic", "language agents", "multi-agent", "agent memory", "ai agent", "tool use"]],
  ["检索增强生成", ["retrieval augmented", "retrieval-augmented", "rag"]],
  ["大模型", ["large language model", "llm"]],
  ["推理", ["reasoning"]],
  ["上下文工程", ["context engineering", "context compression", "long context"]],
]);

export function topicKey(topic: string): string {
  return topic.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ")
    .replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, "");
}

const canonical = new Map([...discoveryAliases.keys()].map(name => [topicKey(name), name]));

export function topicLabel(topic: string): string {
  return canonical.get(topicKey(topic)) ?? topic;
}

export function topicTerms(topic: string): string[] {
  const words = topic.normalize("NFKC").split("|").map(part => part.trim().toLowerCase()).filter(Boolean);
  // Explicit alternatives define their own scope, even for familiar words.
  if (words.length !== 1 || !words[0]) return words;
  return [...words, ...discoveryAliases.get(topicLabel(words[0])) ?? []];
}

export function discoveryTopicMatcher(topic: string) {
  const patterns = topicTerms(topic).map(key =>
    /^[a-z0-9]{1,4}$/.test(key) ? new RegExp("\\b" + key + "s?\\b") : key);
  return (lowercaseText: string) => patterns.some(key =>
    typeof key === "string" ? lowercaseText.includes(key) : key.test(lowercaseText));
}

export function matchesDiscoveryTopic(lowercaseText: string, topic: string) {
  return discoveryTopicMatcher(topic)(lowercaseText);
}

const commonWords = new Set(("the and for from that with this into using how new are can show about " +
  "what why through based over via study notes research guide update version introduction").split(" "));
const commonPairs = new Set(["研究", "分析", "基于", "方法", "笔记", "介绍", "应用", "实现", "教程", "更新", "指南", "实践"]);

// Title features only. Preserve short technical names (SQL, RAG) and use
// overlapping Han pairs so the matcher also works without a segmenter.
export function discoveryTerms(title: string) {
  const terms = new Set<string>();
  for (const part of title.slice(0, 320).normalize("NFKC").toLowerCase().match(/\p{Script=Han}{2,}|[a-z][a-z0-9]{2,}/gu) ?? []) {
    if (/^[a-z]/.test(part)) {
      if (!commonWords.has(part)) terms.add(part);
    } else {
      const characters = Array.from(part);
      for (let i = 1; i < characters.length && terms.size < 48; i++) {
        const pair = characters[i - 1]! + characters[i]!;
        if (!commonPairs.has(pair)) terms.add(pair);
      }
    }
    if (terms.size >= 48) break;
  }
  return terms;
}

// Shared by the service and the local digest after its small mark receipt.
// The title index is built only when at least one explicit signal exists.
export function rankDiscovery(entries: DiscoveryEntry[], topics: string[], useFeedback: boolean) {
  const matchers = new Map(topics.map(name => [name, discoveryTopicMatcher(name)]));
  const terms = new Map<string, Set<string>>();
  const frequency = new Map<string, number>();
  const votes = new Map<string, number>();
  if (useFeedback && entries.some(p => p.mark !== "none")) {
    for (const p of entries) {
      const words = discoveryTerms(p.title);
      terms.set(p.id, words);
      for (const word of words) {
        frequency.set(word, (frequency.get(word) ?? 0) + 1);
        if (p.mark !== "none") votes.set(word, (votes.get(word) ?? 0) + (p.mark === "saved" ? 1 : -1));
      }
    }
  }
  const ranked = entries.map(({ feedback: _previous, ...entry }) => {
    const title = entry.title.normalize("NFKC").toLowerCase();
    const titleHits = entry.matches.filter(name => matchers.get(name)?.(title)).length;
    let affinity = 0;
    const words = terms.get(entry.id);
    if (words && entry.mark === "none") {
      for (const word of words) {
        const count = votes.get(word);
        if (!count) continue;
        const rarity = Math.log((entries.length + 1) / (frequency.get(word)! + 1));
        affinity += Math.sign(count) * Math.log2(1 + Math.abs(count)) * rarity;
      }
      affinity = Math.max(-2, Math.min(2, affinity / Math.sqrt(1 + words.size)));
    }
    const paper: DiscoveryEntry = entry;
    if (affinity) paper.feedback = affinity > 0 ? "saved" : "hidden";
    const score = (entry.interest ?? 0) + entry.matches.length * 3 + titleHits * 2 + (entry.follow_up ? 2 : 0) + affinity;
    return { paper, score };
  }).sort((a, b) => b.score - a.score || b.paper.published.localeCompare(a.paper.published) || b.paper.id.localeCompare(a.paper.id));
  const papers: DiscoveryEntry[] = [], other: DiscoveryEntry[] = [];
  for (const { paper } of ranked) {
    if (topics.length && !paper.matches.length && !paper.follow_up && paper.mark === "none") other.push(paper);
    else papers.push(paper);
  }
  return { papers, other };
}

/** Preserve community labels such as "Show HN" outside the translated sentence. */
export function translationTitle(title: string, source?: string) {
  const prefix = source === "hackernews" ? title.match(/^(?:Show|Ask|Launch|Tell) HN:\s+(?=\S)/i)?.[0] ?? "" : "";
  return { prefix, subject: title.slice(prefix.length) };
}

// Local console HTTP only. Neither the text nor the language pack crosses the core IPC boundary.
export type TranslationPackStatus = {
  state: "absent" | "downloading" | "ready" | "failed" | "invalid" | "paused";
  reusable: number;
  phase?: "checking" | "importing" | "downloading" | "retrying" | "verifying";
  failure?: "network" | "integrity" | "storage" | "offline";
  received: number;
  total: number;
  can_download: boolean;
};
export type TranslationPackAction = "check" | "import" | "install" | "cancel" | "remove";
export const maxOfflineCharacters = 3200;

/** User terms belong to the local translator, never to the profile or a model prompt. */
export interface TranslationGlossary { text: string; revision: string }
export const maxGlossaryCharacters = 3000;

/** One English name or name = preferred rendering per line. Match case exactly. */
export function parseGlossary(text: string): [string, string][] | null {
  if (text.length > maxGlossaryCharacters) return null;
  const terms = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name = "", value = name, ...extra] = line.split("=").map(field => field.trim());
    if (extra.length || !/^[A-Za-z0-9][A-Za-z0-9 +#._'/-]{0,79}$/.test(name) || !/[a-z]/i.test(name) ||
        !value || value.length > 100 || /[\p{Cc}\p{Cf}]/u.test(value) || terms.has(name) || terms.size >= 64) return null;
    terms.set(name, value);
  }
  return [...terms].sort(([a], [b]) => b.length - a.length);
}
