import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { isPreferenceClient, preferenceClient } from "@savalet/contracts/agent-clients";
import JSZip from "jszip";
import { parse as parseJsonc } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import {
  AgentPreviewChanged, applyLocalAgentInstall, portableAgentSkill, previewLocalAgentInstall,
  scanLocalClients, SUPPORTED_LOCAL_AGENT_IDS, type AgentInstallRequest,
} from "./agent-installer.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "savalet-agent-targets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = { home_dir: join(root, "example"), repo_root: join(root, "Savalet 开发版"), platform: "win32" as const };
  const path = (file: string) => join(options.home_dir, file);
  function write(file: string, value: string) {
    mkdirSync(dirname(path(file)), { recursive: true });
    writeFileSync(path(file), value);
  }
  const read = (file: string) => readFileSync(path(file), "utf8");
  const apply = (request: AgentInstallRequest) => {
    const preview = previewLocalAgentInstall(options, request);
    assert.deepEqual(preview.plans.filter(plan => plan.action === "error"), []);
    assert.doesNotMatch(JSON.stringify(preview), /otherSecret/);
    const result = applyLocalAgentInstall(options, { ...request, preview_hash: preview.preview_hash });
    assert.deepEqual(result.applied.filter(item => item.action === "error"), []);
    return result;
  };
  return { options, path, write, read, apply };
}

test("desktop and CLI binaries can be found outside PATH without treating stale configs or Marvis as writable", (t) => {
  const { options, write } = fixture(t);
  write("AppData/Local/OpenAI/Codex/bin/version-1/codex.exe", "example");
  write("AppData/Local/Programs/WorkBuddy/WorkBuddy.exe", "example");
  write("AppData/Local/Programs/Tencent/Marvis/Marvis.exe", "example");
  write("AppData/Local/Programs/Tencent/CodeBuddy/CodeBuddy.exe", "example");
  write(".local/bin/qodercli.exe", "example");
  write(".local/bin/zcode.cmd", '"%~dp0node_modules\\zcode\\main.js"');
  write(".codebuddy/mcp.json", "{}");
  write(".zcode/cli/config.json", "{}");
  const scan = scanLocalClients(options);
  assert.deepEqual(scan.agents.filter(a => a.detected).map(a => a.id).sort(), ["codebuddy-ide", "codex", "qoder", "workbuddy"]);
  assert.deepEqual(scan.agents.filter(a => a.config_only).map(a => a.id).sort(), ["codebuddy", "zcode"]);
  assert.deepEqual(scan.candidates.map(c => c.name), ["marvis"]);
  write("AppData/Local/Programs/WorkBuddy/WorkBuddy.exe", "");
  assert.equal(scanLocalClients(options).agents.find(a => a.id === "workbuddy")?.detected, false);
});

test("all adapters round-trip tools and independent preference servers while preserving other settings and backups", (t) => {
  const { options, path, write, read, apply } = fixture(t);
  const codex = '# owner comment\r\n[mcp_servers.other]\r\ncommand = "otherSecret"\r\n';
  const opencode = '// otherSecret\n{ "mcp": { "servers": { "other": { "type": "local", "command": ["test"] }, }, }, }\n';
  const json = '{"number":9007199254740993,"mcpServers":{"other":{"command":"otherSecret"}}}';
  const zcode = '{"mcp":{"timeout":12,"servers":{"other":{"command":"otherSecret"}}}}';
  write(".codex/config.toml", codex);
  write(".config/opencode/opencode.jsonc", opencode);
  write(".zcode/cli/config.json", zcode);
  write(".dsh/profiles/headless/cordis.patch.yml", "[]\n");
  write(".dsh/profiles/desktop/cordis.patch.yml", "[]\n");
  const standard = [".codebuddy/.mcp.json", ".codebuddy/mcp.json", ".qoder/settings.json", ".workbuddy/mcp.json",
    ".kiro/settings/mcp.json", ".copilot/mcp-config.json", ".kimi-code/mcp.json",
    ".gemini/settings.json", ".qwen/settings.json", ".cursor/mcp.json"];
  for (const file of standard) write(file, json);
  const connect = { agents: [...SUPPORTED_LOCAL_AGENT_IDS], install_mcp: true, install_skill: true };
  const result = apply(connect);
  // Two DSH patches combine skill + MCP, and the two CodeBuddy clients share a skill.
  assert.equal(result.summary.succeeded, connect.agents.length * 2 - 3);
  const backup = result.applied.find(p => p.target_path === path(".workbuddy/mcp.json"))?.backup_path;
  assert.equal(readFileSync(backup!, "utf8"), json);
  assert.equal(apply(connect).summary.unchanged, result.summary.succeeded);
  assert.ok(scanLocalClients(options).agents.every(a => a.mcp_status === "installed" && a.skill_status === "installed"));
  const spec = scanLocalClients(options).stdio;
  assert.ok(existsSync(path(".agents/skills/savalet-context/SKILL.md")));
  assert.ok(read(".codex/config.toml").startsWith(codex));
  assert.ok(read(".config/opencode/opencode.jsonc").includes("// otherSecret"));
  assert.ok(!existsSync(path(".config/opencode/opencode.json")));
  assert.deepEqual(parseJsonc(read(".config/opencode/opencode.jsonc")).mcp.servers.savalet.command, [spec.command, ...spec.args]);
  assert.deepEqual(JSON.parse(read(".zcode/cli/config.json")).mcp.servers.savalet, spec);
  const preferences = { ...connect, install_skill: false, preferences: "read" as const };
  assert.equal(apply(preferences).summary.succeeded, connect.agents.length);
  assert.equal(apply(preferences).summary.unchanged, connect.agents.length);
  for (const file of standard) {
    const servers = JSON.parse(read(file)).mcpServers;
    assert.equal(servers.other.command, "otherSecret");
    assert.equal(servers.savalet.command, spec.command);
    assert.deepEqual(servers.prefs.args, [...spec.args, "--preferences-only"]);
    assert.ok(read(file).includes("9007199254740993"));
  }
  assert.equal(JSON.parse(read(".copilot/mcp-config.json")).mcpServers.savalet.type, "local");
  const disconnect = { ...connect, disconnect: true };
  const removed = apply(disconnect);
  assert.equal(removed.summary.backups_created, result.summary.succeeded);
  assert.ok(!existsSync(path(".agents/skills/savalet-context/SKILL.md")));
  assert.ok(removed.applied.every(a => a.backup_path && existsSync(a.backup_path)));
  assert.ok(scanLocalClients(options).agents.every(a => a.preferences_status === "installed" &&
    a.mcp_status === "missing" && a.skill_status === "missing"));
  assert.equal(apply(disconnect).summary.unchanged, result.summary.succeeded);
  assert.equal(apply({ ...preferences, preferences: "remove" }).summary.succeeded, connect.agents.length);
  for (const file of standard) assert.deepEqual(JSON.parse(read(file)), JSON.parse(json));
  assert.deepEqual(JSON.parse(read(".zcode/cli/config.json")), JSON.parse(zcode));
  assert.deepEqual(parseToml(read(".codex/config.toml")), parseToml(codex));
  assert.deepEqual(parseJsonc(read(".config/opencode/opencode.jsonc")), parseJsonc(opencode));
  assert.equal(read(".dsh/profiles/desktop/cordis.patch.yml").trim(), "[]");
});

test("retain legacy locations and refuse ambiguous or owner-edited files, including changes made after preview", (t) => {
  const { options, path, write, read, apply } = fixture(t);
  write(".codebuddy/mcp.json", "{}");
  write(".kimi/mcp.json", "{}");
  write(".qoder/settings.json", '{"mcpServers":{},"mcpServers":{}}');
  write(".workbuddy/mcp.json", '{"mcpServers":{"savalet":{"command":"otherSecret"}}}');
  write(".codex/config.toml", '[mcp_servers."savalet"]\ncommand = "otherSecret"');
  const request: AgentInstallRequest = { agents: ["codebuddy", "codebuddy-ide", "kimi-code"], install_mcp: true, install_skill: true };
  assert.equal(apply(request).summary.succeeded, 4);
  assert.ok(JSON.parse(read(".codebuddy/mcp.json")).mcpServers.savalet);
  assert.ok(JSON.parse(read(".kimi/mcp.json")).mcpServers.savalet);
  assert.ok(!existsSync(path(".codebuddy/.mcp.json")));
  assert.ok(!existsSync(path(".kimi-code/mcp.json")));
  const disconnect = { ...request, disconnect: true };
  const preview = previewLocalAgentInstall(options, disconnect);
  write(".codebuddy/skills/savalet-context/SKILL.md", "otherSecret");
  assert.throws(() => applyLocalAgentInstall(options, { ...disconnect, preview_hash: preview.preview_hash }), AgentPreviewChanged);
  assert.ok(JSON.parse(read(".kimi/mcp.json")).mcpServers.savalet);
  const protectedFiles = applyLocalAgentInstall(options, {
    ...disconnect, agents: ["qoder", "workbuddy", "codex", "codebuddy"],
  });
  assert.equal(protectedFiles.summary.failed, 4);
  assert.doesNotMatch(JSON.stringify(protectedFiles), /otherSecret/);
  assert.equal(read(".codebuddy/skills/savalet-context/SKILL.md"), "otherSecret");
  assert.ok(read(".workbuddy/mcp.json").includes("otherSecret"));
  assert.ok(read(".codex/config.toml").includes("otherSecret"));
});

test("opt-in feedback can switch back to read-only, or disconnect, for every managed client", t => {
  const { options, apply, read, write } = fixture(t);
  write(".codebuddy/.mcp.json", "{}");
  write(".codebuddy/mcp.json", "{}");
  write(".dsh/profiles/headless/cordis.patch.yml", "[]\n");
  write(".dsh/profiles/desktop/cordis.patch.yml", "[]\n");
  const original = '[model_providers.example]\r\nname = "otherSecret"\r\n';
  write(".codex/config.toml", original);
  const agents = [...SUPPORTED_LOCAL_AGENT_IDS];
  const prefs = { agents, install_skill: false, install_mcp: true, preferences: "read" as const };
  const feedback = { ...prefs, preferences: "feedback" as const };
  const scan = () => scanLocalClients(options).agents;
  assert.ok(agents.every(agent => isPreferenceClient(preferenceClient(agent))));
  assert.equal(apply(prefs).summary.succeeded, agents.length);
  const before = previewLocalAgentInstall(options, prefs);
  assert.throws(() => applyLocalAgentInstall(options, { ...feedback, preview_hash: before.preview_hash }), AgentPreviewChanged);
  assert.ok(scan().every(agent => agent.preferences_mode === "read"));
  const preview = previewLocalAgentInstall(options, feedback);
  for (const plan of preview.plans) {
    assert.equal(plan.action, "update");
    assert.equal(plan.will_backup, true);
    assert.ok(plan.after_preview.includes("--feedback-client=" + preferenceClient(plan.agent_id)));
  }
  assert.equal(apply(feedback).summary.succeeded, agents.length);
  assert.equal(apply(feedback).summary.unchanged, agents.length);
  assert.ok(scan().every(a => a.preferences_mode === "feedback" && a.mcp_status === "missing" && a.skill_status === "missing"));
  assert.equal(apply(prefs).summary.succeeded, agents.length);
  assert.ok(scan().every(agent => agent.preferences_mode === "read"));
  assert.equal(apply(feedback).summary.succeeded, agents.length);
  assert.equal(apply({ ...prefs, preferences: "remove" }).summary.succeeded, agents.length);
  assert.ok(scan().every(agent => agent.preferences_status === "missing" && !agent.preferences_mode));
  assert.ok(read(".codex/config.toml").startsWith(original));
});

test("shared preferences keep a single source label and edits to managed prefs are protected", t => {
  const { options, apply, write, read } = fixture(t);
  write(".codebuddy/mcp.json", "{}");
  const prefs: AgentInstallRequest = {
    agents: ["codebuddy", "codebuddy-ide", "codex"], install_skill: false, install_mcp: true, preferences: "feedback",
  };
  assert.equal(apply(prefs).summary.succeeded, 2);
  assert.ok(scanLocalClients(options).agents.filter(a => prefs.agents.includes(a.id)).every(a => a.preferences_mode === "feedback"));
  const edited = read(".codex/config.toml").replace("args =", "# custom\nargs =");
  write(".codex/config.toml", edited);
  assert.equal(applyLocalAgentInstall(options, { ...prefs, preferences: "read" }).summary.failed, 1);
  assert.equal(read(".codex/config.toml"), edited);
  assert.ok(read(".codebuddy/mcp.json").includes("--preferences-only"));
});

test("guard shared ZCode services and update only unchanged generated skills", (t) => {
  const { options, write, path, apply, read } = fixture(t);
  write(".agents/mcp.json", '{"mcpServers":{"existing":{"command":"test"}}}');
  const zcode = previewLocalAgentInstall(options, { agents: ["zcode"], install_mcp: true, install_skill: false });
  assert.equal(zcode.summary.error_count, 1);
  assert.ok(!existsSync(path(".zcode/cli/config.json")));
  const skill: AgentInstallRequest = { agents: ["codex"], install_mcp: false, install_skill: true };
  apply(skill);
  const source = join(options.repo_root, "skills/savalet-context/SKILL.md");
  mkdirSync(dirname(source), { recursive: true });
  writeFileSync(source, "New version");
  const target = ".agents/skills/savalet-context/SKILL.md";
  assert.equal(previewLocalAgentInstall(options, skill).summary.update_count, 1);
  assert.equal(apply(skill).summary.backups_created, 1);
  assert.ok(read(target).includes("New version"));
  write(target, read(target).replace("New version", "Edited"));
  assert.equal(previewLocalAgentInstall(options, skill).summary.error_count, 1);
  assert.equal(previewLocalAgentInstall(options, { ...skill, disconnect: true }).summary.error_count, 1);
});

test("Marvis import archive contains only the local skill, never workspace files or credentials", async (t) => {
  const { options, write } = fixture(t);
  write(".claude.json", '{"apiKey":"otherSecret"}');
  const zip = await JSZip.loadAsync(await portableAgentSkill(options));
  const files = Object.values(zip.files).filter(f => !f.dir);
  assert.deepEqual(files.map(f => f.name), ["savalet-context/SKILL.md"]);
  const markdown = await files[0]!.async("text");
  assert.match(markdown, /name: savalet-context/);
  assert.doesNotMatch(markdown, /otherSecret/);
});
