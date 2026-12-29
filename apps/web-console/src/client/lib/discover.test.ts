import { test } from "node:test";
import { strict as assert } from "node:assert";
import type { DiscoveryEntry, DiscoveryState } from "@savalet/contracts";
import { availableSuggestions, deviceTranslate, initialFilters, inputTopics, readingList } from "./discover.ts";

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
  const chosen = inputTopics([], "摄影 ｜ Photography、编织");
  assert.deepEqual(chosen, ["摄影 | Photography", "编织"]);
  assert.deepEqual(availableSuggestions(["ＰＨＯＴＯＧＲＡＰＨＹ", "摄影", "编织", "书法"], chosen), ["书法"]);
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

test("Chinese source filters intersect topics, keep publisher links and deduplicate community reposts", () => {
  const journal: DiscoveryEntry = { ...entry, id: "journal", title: "光学与遥感", matches: ["光学", "遥感"],
    blog: { source: "aas", name: "自动化学报", url: "https://www.aas.net.cn/article/doi/10.16383/j.aas.c001" } };
  const blog: DiscoveryEntry = { ...entry, id: "blog", title: "前端设计", matches: ["设计"],
    blog: { source: "meituan", name: "美团技术团队", url: "https://tech.meituan.com/2025/01/02/web.html" } };
  const community: DiscoveryEntry = { ...entry, id: "community", title: "摄影与光线", matches: ["摄影"],
    blog: { source: "sspai", name: "少数派", url: "https://sspai.com/post/23" } };
  const related: DiscoveryEntry = { ...blog, id: "related",
    blog: { source: "hackernews", name: "Hacker News", url: blog.blog!.url + "?utm_source=forum#topic" } };
  const digest: DiscoveryState = { ...state, sources: ["arxiv", "meituan", "hackernews", "sspai", "aas"],
    papers: [entry, journal, blog, community, related], other: [] };
  const list = (source: string, topic = "") => readingList(digest, { ...initialFilters, source, topic }, new Map()).items.map(p => p.id);
  assert.deepEqual(list("papers"), [entry.id, "journal"]);
  assert.deepEqual(list("zh"), ["journal", "blog", "community"]);
  assert.deepEqual(list("zh-journals", "遥感"), ["journal"]);
  assert.deepEqual(list("zh-community"), ["community"]);
  assert.deepEqual(list("zh-engineering", "光学"), []);
  assert.deepEqual(list("blogs"), ["blog", "community"]);
  assert.deepEqual(list("hackernews"), ["related"]);
  blog.mark = "hidden";
  assert.deepEqual(list(""), [entry.id, "journal", "community"]);
});

test("search uses only the selected translation, including when both caches contain the entry", () => {
  const papers = [{ ...entry, translation: { title: "模型译文", summary: "" } }];
  const device = new Map([[entry.id, { title: "本机译文", summary: "" }]]);
  const matches = (query: string, translation_mode?: DiscoveryState["translation_mode"]) =>
    readingList({ ...state, papers, translation_mode }, { ...initialFilters, query }, device).items.length;
  assert.equal(matches("本机译文"), 1);
  assert.equal(matches("模型译文", "local"), 0);
  assert.equal(matches("本机译文", "llm"), 0);
  assert.equal(matches("模型译文", "llm"), 1);
  assert.equal(matches("SQL", "llm"), 1);
});

test("device translation preserves Hacker News labels and releases the device translator", async () => {
  const calls: string[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "Translator");
  Object.defineProperty(globalThis, "Translator", { configurable: true, value: {
    async create() {
      return {
        async translate(text: string) { calls.push(text); return "机器学习新闻"; },
        destroy() { calls.push("destroy"); },
      };
    },
  } });
  try {
    const item = { ...state.other[0]!, title: "Show HN: ML News" };
    const result = await deviceTranslate(item, new AbortController().signal, () => {});
    assert.deepEqual(result, { title: "Show HN: 机器学习新闻", summary: "" });
    assert.deepEqual(calls, ["ML News", "destroy"]);
  } finally {
    if (previous) Object.defineProperty(globalThis, "Translator", previous);
    else Reflect.deleteProperty(globalThis, "Translator");
  }
});
