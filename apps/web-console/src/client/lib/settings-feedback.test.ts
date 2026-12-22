import assert from "node:assert/strict";
import test from "node:test";
import { logMessage, settingsMessage } from "./settings-feedback.ts";
import { settingsDestinations } from "./settings-search.ts";

test("settings translate known service notices without translating paths or configuration", () => {
  for (const [zh, en] of [
    ["未找到数据目录。", "Data folder not found."],
    ["所选数据已恢复。", "Selected data restored."],
    ["移除 [mcp_servers.prefs]", "Remove [mcp_servers.prefs]"],
    ["数据格式有误，无法读取 项目.json", "Invalid data format in 项目.json"],
    ["Codex 中已有自定义 savalet 服务，请手动合并。", "Codex already has a custom savalet service. Merge it manually."],
  ] as const) {
    assert.equal(settingsMessage(zh, true), en);
    assert.equal(settingsMessage(zh, false), zh);
  }
  const original = '[mcp_servers.savalet]\ncommand = "项目目录/command"';
  assert.equal(settingsMessage(original, true), original);
});

test("diagnostics localize known system events while retaining model names and original data", () => {
  const message = "已验证并保存模型 我的模型 (openai)";
  const row = { source: "server", event: "model_llm_saved", message } as const;
  assert.equal(logMessage(row, true), "Verified and saved model 我的模型 (openai)");
  assert.equal(logMessage(row, false), message);
  assert.equal(logMessage({ ...row, source: "webui" }, true), message);
  assert.equal(logMessage({ ...row, event: "unknown" }, true), message);
  assert.equal(row.message, message);
});

test("English settings search matches the visible labels and keeps local history local", () => {
  for (const [query, id] of [
    ["Chat models", "llm"], ["Reranker", "rerank"], ["MinerU", "rag"],
    ["Response language", "persona"], ["Reasoning effort", "budget"],
  ] as const) {
    assert.equal(settingsDestinations(query, "en", true)[0]?.id, id);
  }
  for (const query of ["Local history", "Smart", "本机记录", "新消息事件"]) {
    assert.equal(settingsDestinations(query, "en", true, false, true)[0]?.id, "local");
    assert.deepEqual(settingsDestinations(query, "en", false, false, true), []);
    assert.deepEqual(settingsDestinations(query, "en", true, false, false), []);
  }
});
