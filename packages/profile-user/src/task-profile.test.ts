import test from "node:test";
import assert from "node:assert/strict";
import type { UserProfileEntry } from "@savalet/contracts";
import { selectTaskPreferences } from "./task-profile.ts";

test("task hints cover short algorithm requests, preserve language overrides and scope topical analogies", () => {
  const now = new Date().toISOString();
  const language: UserProfileEntry = {
    user_id: "u", scope: "global", status: "active", visibility: "owner-private", category: "coding_style",
    key: "preferred_language", entry_id: "language", value: "默认使用 Kotlin。", origin: "explicit",
    evidence: { source_session_id: "sample", excerpt: "Kotlin" }, confidence: 1, created_at: now, updated_at: now,
  };
  const example: UserProfileEntry = { ...language, entry_id: "topic", category: "communication",
    key: "example", value: "讲动态规划时用爬楼梯的例子。" };
  const select = (query: string) => selectTaskPreferences([example, language, { ...language, status: "draft" }], {
    user_id: "u", scopes: ["global"], query, domain: null,
  }).map(entry => entry.entry_id);
  assert.deepEqual(select("给个数组排序的例子"), ["language"]);
  assert.deepEqual(select("查找最大值的算法示例"), ["language"]);
  assert.deepEqual(select("sample for recursive binary search"), ["language"]);
  assert.deepEqual(select("给个示例，队列为空返回 null"), ["language"]);
  assert.deepEqual(select("查找一下上次的会议记录"), []);
  assert.deepEqual(select("Rust 函数实现"), []);
  assert.deepEqual(select("这次只用 Python 写函数"), []);
  assert.deepEqual(select("讲讲动态规划"), ["topic"]);
  assert.deepEqual(select("不用我的偏好，写个函数"), []);
  assert.deepEqual(select("推荐两篇论文"), []);
});
