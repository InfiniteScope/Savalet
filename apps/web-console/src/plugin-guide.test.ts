import assert from "node:assert/strict";
import test from "node:test";
import { pluginGuide } from "./client/lib/plugin-guide.ts";
import type { AdminPluginView } from "./client/lib/types.ts";

const plugin: AdminPluginView = {
  id: "local-notes", title: "本地文件写入", description: "写入文件", category: "writing",
  availability: "local_only", security_boundary: "仅授权目录", installed: true, planned: false,
  toggleable: true, enabled: true, version: null, error: null, tools: [], hooks: [], requires: [], settings: {},
};

test("plugin help reflects the host and never offers a terminal command to an agent", () => {
  const dock = { ...plugin, id: "harness-dock", availability: "desktop_only" as const };
  assert.equal(pluginGuide({ ...dock, toggleable: false }, "local", "zh").unavailable, "仅桌面版");
  assert.equal(pluginGuide(dock, "local", "en").unavailable, "");
  assert.equal(pluginGuide(dock, "local", "en").example, undefined);
  assert.match(pluginGuide(dock, "local", "en").boundary, /ends all sessions/);
  assert.match(pluginGuide({ ...dock, id: "desktop-verifier" }, "local", "en").boundary, /Each run/);
  const review = { ...plugin, id: "research-agent", availability: "all" as const };
  assert.match(pluginGuide(review, "server", "zh").boundary, /不能修改文件/);
  assert.match(pluginGuide(review, "server", "en").boundary, /cannot edit files/);
});

test("examples and reasons for unavailable plugins are localized", () => {
  assert.equal(pluginGuide(plugin, "server", "zh").unavailable, "仅本机");
  assert.equal(pluginGuide({ ...plugin, installed: false }, "local", "en").unavailable, "Not installed");
  const local = pluginGuide(plugin, "local", "zh");
  assert.equal(local.title, plugin.title);
  assert.equal(local.boundary, plugin.security_boundary);
  assert.match(local.example!, /当前可写目录/);
  assert.match(pluginGuide(plugin, "local", "en").example!, /writable folder/);
  assert.equal(pluginGuide({ ...plugin, id: "other" }, "local", "en").example, undefined);
});
