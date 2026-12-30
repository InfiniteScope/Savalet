import type { AccessManager } from "./device-access.ts";
import { PeerError } from "./library.ts";

export type Source = {
  workspaceId: string; docId: string; title: string; path: string; version: string;
  readable: boolean; excerpt?: string; partial?: boolean;
};
export type Selection = { workspaceId?: string; docId?: string; version?: string };

export function selection(value: unknown): Selection {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PeerError(400, "invalid_request");
  const v = value as Record<string, unknown>;
  const valid = (s: unknown) => typeof s === "string" && !!s && s.length <= 512;
  const keys = Object.keys(v);
  if (!keys.length || (valid(v.workspaceId) && (keys.length === 1 ||
      (keys.length === 3 && valid(v.docId) && valid(v.version))))) return value as Selection;
  throw new PeerError(400, "invalid_request");
}

const clip = (text: string, count: number) => text.slice(0, count).replace(/[\ud800-\udbff]$/, "");

// The phone sends identifiers, never a trusted excerpt, path or claimed scope.
// Re-read at send time and attach only the user's selected scope to this turn.
export async function evidence(scope: ReturnType<AccessManager["scope"]>, choice: Selection, message: string, signal: AbortSignal) {
  const sources: Source[] = [];
  const quotes: string[] = [];
  function add(item: Source, raw: string, truncated: boolean, matches: string[] = []) {
    const text = raw.trim();
    if (!text || !item.readable) return;
    const { workspaceId, docId, title, path, version, readable } = item;
    sources.push({ workspaceId, docId, title, path, version, readable, partial: truncated,
      excerpt: clip(matches[0] ?? text, 280) });
    quotes.push(JSON.stringify({ source: sources.length, title, partial: truncated, text,
      ...(matches.length && { additionalExcerpts: matches }) }));
  }
  if (choice.docId) {
    let cursor: string | undefined;
    let text = "";
    let item: Source | undefined;
    // Small articles usually fit in a single page. Bound large reads independently
    // of the on-device reader, which can continue to the end of the document.
    for (let i = 0; i < 4 && text.length < 16_000; i++) {
      const page = await scope.query({ op: "read", ...choice, ...(cursor && { cursor }) }, signal);
      if (!("item" in page) || page.item.docId !== choice.docId || page.item.workspaceId !== choice.workspaceId ||
          page.item.version !== choice.version) throw new PeerError(409, "document_changed");
      item = page.item;
      text += page.text;
      cursor = page.next;
      if (!cursor) break;
    }
    const partial = !!cursor || text.length > 16_000;
    const start = clip(text, 16_000);
    const matches: string[] = [];
    if (item && partial) {
      // Search only inside this exact revision. A relevant section can be far
      // beyond the preview. Never substitute evidence from a sibling file.
      const result = await scope.query({ op: "search", ...choice, q: clip(message.trim(), 180) }, signal);
      if (!("items" in result)) throw new PeerError(503, "unavailable");
      for (const hit of result.items) {
        if (hit.workspaceId !== item.workspaceId || hit.docId !== item.docId || hit.version !== item.version ||
            !hit.readable || hit.path !== item.path) throw new PeerError(409, "document_changed");
        const excerpt = clip(hit.excerpt?.trim() ?? "", 420);
        if (excerpt && !start.includes(excerpt) && !matches.includes(excerpt)) matches.push(excerpt);
        if (matches.length === 3) break;
      }
    }
    if (item) add(item, start, partial, matches);
  } else {
    const result = await scope.query({ op: "search", ...choice, q: clip(message.trim(), 180) }, signal);
    if (!("items" in result)) throw new PeerError(503, "unavailable");
    for (const item of result.items) {
      if (sources.length >= 6) break;
      add(item, clip(item.excerpt ?? "", 1500), true);
    }
  }
  if (!sources.length) throw new PeerError(404, "knowledge_empty");
  return { sources, text: quotes.join("\n") };
}
