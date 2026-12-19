import { test } from "node:test";
import { strict as assert } from "node:assert";
import type { DiscoveryEntry, DiscoveryState } from "@savalet/contracts";
import { initialFilters, inputTopics, readingList } from "./discover.ts";

const entry: DiscoveryEntry = {
  id: "2612.01000", authors: ["Ada Lovelace"], published: "2026-11-01", title: "SQL for beginners",
  summary: "query planner", mark: "none", matches: ["SQL"],
};
const state: DiscoveryState = {
  sources: ["arxiv", "hackernews"], source_options: [], topics: ["SQL"], configured: true,
  suggestions: [], show_suggestions: true, daily: false, checked_at: null, issue: null,
  papers: [entry, { ...entry, id: "bookmark", mark: "saved" }, { ...entry, id: "ignored", mark: "hidden" }],
  other: [{ ...entry, id: "post", summary: "", matches: [], title: "Rust at work", authors: ["SQLite"], published: "2026-12-01",
    blog: { name: "Hacker News", url: "https://blog.example.org/rust", source: "hackernews" } }],
};

test("custom topics accept pasted lists and preserve aliases without duplicating a term", () => {
  assert.deepEqual(inputTopics(["SQL"], "sql， Rust、数据库 | sqlite\n Query   Planner;Ｒｕｓｔ"),
    ["SQL", "Rust", "数据库 | sqlite", "Query Planner"]);
  assert.deepEqual(inputTopics([], ""), []);
});

test("local reading filters separate interests, search across the cache and never surface hidden posts by default", () => {
  const search = (filters: Partial<typeof initialFilters>) =>
    readingList(state, { ...initialFilters, ...filters }, new Map([["post", { title: "工作中的 Rust", summary: "" }]])).items.map(p => p.id);
  assert.deepEqual(search({}), [entry.id]);
  assert.deepEqual(search({ tab: "all" }), [entry.id, "bookmark", "post"]);
  assert.deepEqual(search({ tab: "all", newest: true }), ["post", entry.id, "bookmark"]);
  assert.deepEqual(search({ tab: "all", query: "数据库" }), ["post"]);
  assert.deepEqual(search({ tab: "all", query: "BLOG.example.org 工作 Rust" }), ["post"]);
  assert.deepEqual(search({ tab: "all", query: '"Rust work"' }), []);
  assert.deepEqual(search({ tab: "all", query: 'lovelace "query planner"', topic: "SQL", source: "arxiv" }), [entry.id, "bookmark"]);
  assert.deepEqual(search({ tab: "hidden", query: "beginners" }), ["ignored"]);
  assert.deepEqual(search({ tab: "all", source: "blogs" }), ["post"]);
});
