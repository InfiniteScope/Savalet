import assert from "node:assert/strict";
import { test } from "node:test";
import { PROMPT_HOOKS, type PromptHook } from "@savalet/contracts/agent-clients";
import { hookSnippet, hookConfigLocation } from "./client/lib/prompt-hooks.ts";

test("copyable hook fragments use the local executable without interpolating typed prompts", () => {
  const launch = { command: "C:\\Program Files\\Savalet\\node.exe", args: ["C:\\app\\main.mjs"] };
  for (const source of Object.keys(PROMPT_HOOKS) as PromptHook[]) {
    const text = hookSnippet(source, launch);
    assert.ok(JSON.parse(text).hooks);
    assert.ok(text.includes("--prompt-hook=" + source));
    assert.doesNotMatch(text, /https?:|API_KEY|transcript_path|--feedback-client/);
  }
  assert.equal(hookSnippet("windsurf", { ...launch, command: 'bad"arg' }), "");
  assert.equal(hookSnippet("cursor", { ...launch, args: ["$(run)"] }), "");
  assert.equal(hookSnippet("cursor"), "");
  assert.equal(hookSnippet("unknown" as PromptHook, launch), "");
});

test("shared settings map to a single grant and Kiro V3 has a versioned standalone hook", () => {
  const locations = Object.values(hookConfigLocation);
  assert.equal(new Set(locations).size, locations.length);
  const launch = { command: "/opt/Savalet/node", args: ["/opt/Savalet/main.mjs"] };
  const kiro = JSON.parse(hookSnippet("kiro", launch));
  assert.equal(kiro.version, "v1");
  assert.equal(kiro.hooks[0].trigger, "UserPromptSubmit");
  assert.equal(kiro.hooks[0].action.type, "command");
  assert.equal(hookConfigLocation["codebuddy-shared"], "~/.codebuddy/settings.json");
});
