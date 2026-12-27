import assert from "node:assert/strict";
import { test } from "node:test";
import { guideTopics, helpTopics, matchesTopic } from "./client/lib/handbook.ts";

const desktop = { language: "zh", local: true, desktop: true } as const;

test("the first-run guide and the searchable handbook share destinations in both languages", () => {
  for (const language of ["zh", "en"] as const) {
    for (const [local, isDesktop, count] of [[true, true, 8], [true, false, 7], [false, false, 6]] as const) {
      const env = { language, local, desktop: isDesktop };
      const chapters = guideTopics(env);
      const library = helpTopics(env);
      assert.equal(chapters.length, count);
      assert.equal(new Set(library.map(row => row.id)).size, library.length);
      assert.equal(chapters.some(row => row.id === "discovery"), local);
      assert.equal(chapters.some(row => row.destination === "desktop"), isDesktop);
      assert.equal(library.some(row => row.id === "backup"), local);
      assert.equal(library.some(row => row.id === "terminal"), isDesktop);
      assert.equal(chapters.some(row => row.id === "interop"), true);
      assert.equal(chapters.some(row => row.id === "plugins"), true);
      assert.equal(chapters.some(row => row.id === "plugins" && matchesTopic(row, "vendor")), local);
      for (const topic of chapters) {
        assert.equal(library.find(row => row.id === topic.id)?.destination, topic.destination);
      }
      for (const topic of library) {
        assert.ok(topic.steps.length >= 2 && topic.steps.every(Boolean));
        assert.ok(matchesTopic(topic, topic.title));
      }
    }
  }
});

test("help accepts common questions, mixed case, abbreviations and multiword queries", () => {
  const library = helpTopics(desktop);
  for (const [q, id] of [
    ["搜不到资料", "recall"], ["旧版  备份", "backup"], [" MCP opencode ", "interop"],
    ["只读偏好", "interop"], ["断点", "work"], ["翻译", "discovery"], ["托盘", "desktop"],
    ["归档", "archive"], ["怎样接入第一个对话模型", "models"],
    ["未发送 草稿", "navigation"], ["更多工具", "navigation"], ["F2", "archive"],
  ]) assert.ok(library.some(row => row.id === id && matchesTopic(row, q)), q);
  assert.equal(library.some(row => matchesTopic(row, "abcxyz")), false);
  assert.equal(library.every(row => matchesTopic(row, "  ")), true);
});
