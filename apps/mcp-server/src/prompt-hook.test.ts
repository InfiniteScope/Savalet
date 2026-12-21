import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PROMPT_HOOKS, type PromptHook } from "@savalet/contracts/agent-clients";
import { promptInput, submitPrompt } from "./prompt-hook.ts";

const text = "我写周报时喜欢先说遇到的问题，再列下一步。帮我拟一段开头。";
const event = (source: PromptHook) => source === "windsurf" ?
  { agent_action_name: "pre_user_prompt", tool_info: { user_prompt: text } } :
  { hook_event_name: source === "cursor" ? "beforeSubmitPrompt" : "UserPromptSubmit", prompt: text };
const buffer = async function* (obj: unknown) { yield Buffer.from(JSON.stringify(obj)); };

test("only explicit user events can submit a prompt; no tool, attachment or file fallback", () => {
  for (const id of Object.keys(PROMPT_HOOKS) as PromptHook[]) {
    assert.equal(promptInput(id, event(id)), text);
    for (const extra of [{ role: "assistant" }, { subagent_id: "other" }, { isSidechain: true },
      { attachments: [{}] }, { tool_input: { text } }, { synthetic: true }]) {
      assert.equal(promptInput(id, { ...event(id), ...extra }), undefined);
    }
    assert.equal(promptInput(id, { hook_event_name: "Stop", prompt: text, transcript_path: "/a/log" }), undefined);
  }
  assert.equal(promptInput("kiro", { hook_event_name: "UserPromptSubmit", prompt: "" }), undefined);
  assert.equal(promptInput("qoder", event("cursor")), undefined);
  assert.equal(promptInput("cursor", event("windsurf")), undefined);
});

test("hook grants are per client, revocable in flight and produce only a single draft", async t => {
  const home = mkdtempSync(join(tmpdir(), "sv-hook-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const profile = join(home, "user-profile.json");
  const consent = join(home, "agent-learning.json");
  const controls = join(home, "harness-settings.json");
  const grant = JSON.stringify({ workbuddy: { since: Date.now(), handled: [] } });
  const env = { SAVALET_HOME: home, SAVALET_PROFILE_USER_PATH: profile };
  assert.equal(await submitPrompt("workbuddy", buffer(event("workbuddy")), env), false);
  writeFileSync(consent, grant);
  for (const settings of ['{"safety":{"auto_extract_profile_drafts":false}}', '{', 'null']) {
    writeFileSync(controls, settings);
    assert.equal(await submitPrompt("workbuddy", buffer(event("workbuddy")), env), false);
    assert.equal(existsSync(profile), false);
  }
  writeFileSync(controls, '{"safety":{"auto_extract_profile_drafts":true}}');
  assert.equal(await submitPrompt("codebuddy-shared", buffer(event("codebuddy-shared")), env), false);
  for (const prompt of ["这次写周报先说遇到的问题。", "以后称呼我为小朔。别记住。", "我习惯先看例子。API key 在这。", "x".repeat(35000)]) {
    assert.equal(await submitPrompt("workbuddy", buffer({ ...event("workbuddy"), prompt }), env), false);
  }
  async function* revoked() {
    yield* buffer(event("workbuddy"));
    writeFileSync(consent, "{}");
  }
  assert.equal(await submitPrompt("workbuddy", revoked(), env), false);
  assert.equal(existsSync(profile), false);
  writeFileSync(consent, grant);
  assert.equal(await submitPrompt("workbuddy", buffer(event("workbuddy")), env), true);
  await submitPrompt("workbuddy", buffer(event("workbuddy")), env);
  const raw = readFileSync(profile, "utf8");
  const { entries } = JSON.parse(raw);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, "draft");
  assert.equal(entries[0].evidence.source_session_id, "agent:workbuddy");
  assert.doesNotMatch(raw, /拟一段开头|API key/);
  const path = fileURLToPath(new URL("./main.ts", import.meta.url));
  const result = spawnSync(process.execPath, [path, "--prompt-hook=cursor"], {
    input: JSON.stringify(event("cursor")), encoding: "utf8", env: { ...process.env, ...env }, timeout: 6000,
  });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { continue: true });
  assert.equal(result.stderr, "");
  assert.equal(readFileSync(profile, "utf8"), raw);
});
