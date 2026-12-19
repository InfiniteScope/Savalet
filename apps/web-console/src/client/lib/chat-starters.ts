import type { KnowledgePartitionInfo } from "./types.ts";

export type StartingPoint = "folder" | "model" | "agents" | "discover" | "atlas" | "select" | "ask" | "recent" | "plan" | "attachment";

export interface StarterContext {
  configured: boolean;
  canManageLocal: boolean;
  partitions: KnowledgePartitionInfo[];
  activeId: string;
  onlyLibrary: boolean;
  work: boolean;
  hasAttachment: boolean;
}

export function startingPoints({
  configured, canManageLocal, partitions, activeId, onlyLibrary, work, hasAttachment,
}: StarterContext) {
  const selected = activeId ? partitions.find(partition => partition.id === activeId) : null;
  const available = selected ? [selected] : partitions.filter(item => item.rag_overrides?.include_in_default_search !== false);
  const indexed = available.some(item => item.indexed_count > 0);
  const missing = !!activeId && !selected;
  const newLibrary = partitions.length === 0;
  const actions: StartingPoint[] = [];
  if (missing) actions.push("select");
  if (!configured) actions.push("model");
  if (!missing && configured && hasAttachment) actions.push("attachment");
  if (canManageLocal && newLibrary) actions.push("folder");
  if (!missing && configured && !hasAttachment) {
    if (work && (!onlyLibrary || indexed)) actions.push("plan");
    if (indexed) actions.push("ask", "recent");
    else if (!onlyLibrary && !work) actions.push("plan");
    else if (onlyLibrary && !newLibrary) actions.push("select");
  }
  if (!configured || (newLibrary && onlyLibrary)) actions.push("agents");
  if (canManageLocal) actions.push("discover");
  if (indexed) actions.push("atlas");
  if (!actions.includes("agents")) actions.push("agents");
  return { actions: actions.slice(0, 3), indexed, newLibrary, missing };
}

// A blank between the brackets is selected in the composer for the user to replace.
export const promptSeeds = {
  ask: ["关于「 」，我的资料里有哪些不同说法？请标出出处。",
    "Which sources in my library disagree about [ ]? Cite the original passages."],
  recent: ["最近更新了哪些资料？按时间列出重点和出处。",
    "Which files changed recently? List the key points and sources by date."],
  plan: ["我准备「 」。先帮我理清需要做的事和先后顺序。",
    "I’m planning to [ ]. Help me decide what to do first and what can wait."],
  attachment: ["概括附件的主要内容，再列出三处值得回到原文核对的细节。",
    "Summarize the attachments and point out three details worth checking in the original."],
} as const;
