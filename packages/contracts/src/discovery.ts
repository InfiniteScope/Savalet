// Local topic expansion shared by subscription matching and the search box.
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

export function topicTerms(topic: string): string[] {
  return topic.split("|").map(part => part.trim()).filter(Boolean)
    .flatMap(part => [part.toLowerCase(), ...discoveryAliases.get(part.replace(/agent\s*工程/i, "Agent 工程")) ?? []]);
}

export function matchesDiscoveryTopic(lowercaseText: string, topic: string) {
  return topicTerms(topic).some(key =>
    /^[a-z0-9]{1,4}$/.test(key) ? new RegExp("\\b" + key + "s?\\b").test(lowercaseText) : lowercaseText.includes(key));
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
