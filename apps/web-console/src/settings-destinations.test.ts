import assert from "node:assert/strict";
import { test } from "node:test";
import { settingsDestinations, settingsMatch } from "./client/lib/settings-search.ts";

test("common tasks resolve to the actual setting without requiring a tab name", () => {
  for (const [query, tab, id] of [
    ["旧版数据", "storage", "transfer"],
    ["归档", "storage", "archive"],
    ["笔记目录", "storage", "notes"],
    ["APIKey", "models", "llm"],
    ["Claude Code 扫描", "interop", "local"],
    ["一键接入", "interop", "local"],
    ["系统终端", "plugins", "harness-dock"],
    ["脚本验证", "plugins", "desktop-verifier"],
    ["官方插件", "plugins", "official"],
    ["导入插件", "plugins", "vendor"],
    ["手动下载", "about", "updates"],
    ["GitHub Releases", "about", "updates"],
    ["下载链接", "about", "updates"],
    ["温度", "orchestration", "budget"],
    ["上下文 压缩", "orchestration", "compaction"],
    ["system prompt", "instructions", "prompt"],
  ]) {
    const hit = settingsDestinations(query, "zh", true, true)[0];
    assert.deepEqual([hit?.tab, hit?.id], [tab, id], query);
    assert.deepEqual(settingsDestinations(query, "en", false, true), [], query);
  }
  assert.ok(settingsMatch("  prompt  风格", "回答风格", "System Prompt"));
  assert.ok(!settingsMatch("pi", "API key"));
});

test("remote, local and desktop search only offer relevant actions", () => {
  for (const [query, id] of [["MCP", "local"], ["restore", "transfer"], ["annotation", "autoAnnotate"], ["skills", "extensions"], ["vendor", "vendor"]]) {
    assert.ok(!settingsDestinations(query, "en", true, false, false).some(hit => hit.id === id));
    assert.ok(settingsDestinations(query, "en", true, false, true).some(hit => hit.id === id));
  }
  for (const query of ["floating window", "terminal", "tray", "verifier", "manual download"]) {
    assert.ok(settingsDestinations(query, "en", true, true).length > 0);
    assert.deepEqual(settingsDestinations(query, "en", true, false, true), []);
  }
});
