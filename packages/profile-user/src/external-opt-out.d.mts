export function externalOptOut(text: string): boolean;
export function wholeConversationRefusal(text: string, previous?: { role: string; text: string }): boolean;
export function unfinishedFragment(text: string): boolean;
export function adjacentUserSpans(turns: readonly { role: string; text: string }[], end: number, text: string):
  Iterable<{ start: number; text: string }>;
export function earlierRefusal(text: string): "all" | "previous" | undefined;
export function withoutEarlierRefusals<T extends { partition_id?: string | null; updated_at?: string;
  turns: readonly { role: string; created_at?: string }[] }>(sessions: T[],
  refusals: { time: number; scope: "all" | "previous"; partition?: string | null }[]): T[];
