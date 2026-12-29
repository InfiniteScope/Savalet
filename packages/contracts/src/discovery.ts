import type { DiscoverySource } from "./types.ts";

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
