import assert from "node:assert/strict";
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  configurePreferenceClients,
  AgentPreviewChanged,
  applyLocalAgentInstall,
  detectLocalAgents,
  scanLocalClients,
  previewLocalAgentInstall,
  renderInstalledSkillMarkdown,
} from "./agent-installer.ts";

test("bundled and fallback skills lead with MCP and preserve a denial before CLI examples", t => {
  const root = mkdtempSync(join(tmpdir(), "savalet-skill-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of [root, join(import.meta.dirname, "../../..")]) {
    const text = renderInstalledSkillMarkdown(dir, "win32");
    const commands = text.indexOf("```powershell");
    assert.ok(text.includes("savalet_resume_task") && text.indexOf("savalet_resume_task") < commands);
    assert.match(text.slice(0, commands), /工具拒绝访问时停止/);
  }
});

test("scan distinguishes config leftovers, broken shims and programs without an adapter", t => {
  const root = mkdtempSync(join(tmpdir(), "savalet-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(root, ".claude.json"), "{}");
  writeFileSync(join(bin, "claude.cmd"), String.raw`@"%~dp0\node.exe" "%~dp0\node_modules\cli\index.js"`);
  writeFileSync(join(bin, "future-agent.exe"), "future");
  writeFileSync(join(bin, "newtool.exe"), "custom");
  writeFileSync(join(bin, "ssh-agent.exe"), "unrelated");
  const options = { home_dir: root, repo_root: root, platform: "win32" as const, search_dirs: [bin, bin] };
  const scan = scanLocalClients(options);
  assert.deepEqual(scan.candidates.map(p => p.name), ["future-agent"]);
  const stale = scan.agents.find(a => a.id === "claude-code")!;
  assert.equal(stale.config_only, true);
  assert.equal(stale.detected, false);
  assert.equal(stale.recommended_selected, false);
  mkdirSync(join(bin, "node_modules/cli"), { recursive: true });
  const target = join(bin, "node_modules/cli/index.js");
  writeFileSync(target, "throw new Error('scanner must not execute this')");
  const found = scanLocalClients(options, "newtool");
  assert.equal(found.agents.find(a => a.id === "claude-code")?.detected, true);
  assert.ok(found.candidates.some(c => c.name === "newtool"));
  const npm = join(root, "npm");
  const pkg = join(npm, "node_modules", "newagenttool");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "newagenttool", description: "AI coding assistant", bin: "main.js" }));
  writeFileSync(join(pkg, "main.js"), "throw 1");
  writeFileSync(join(npm, "newagenttool.cmd"), String.raw`"%~dp0\node_modules\newagenttool\main.js"`);
  writeFileSync(join(npm, "lost-agent.cmd"), String.raw`"%~dp0..\Lost App.exe" %*`);
  assert.deepEqual(scanLocalClients({ ...options, search_dirs: [npm] }).candidates.map(c => c.name), ["newagenttool"]);
  rmSync(target);
  assert.equal(scanLocalClients(options).agents.find(a => a.id === "claude-code")?.detected, false);
});

test("local agent installer detects installed agents, previews diffs, creates backups, and merges JSON/TOML without clobbering existing entries", (t) => {
  const root = mkdtempSync(join(tmpdir(), "savalet-agent-inst-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const homeDir = join(root, "home");
  const repoRoot = join(root, "repo");
  mkdirSync(join(repoRoot, "skills", "savalet-context"), { recursive: true });
  writeFileSync(
    join(repoRoot, "skills", "savalet-context", "SKILL.md"),
    "---\nname: savalet-context\n---\n# Savalet Skill\n",
    "utf8",
  );

  // 预先模拟已安装 Claude Code（带其他 MCP 服务）、OpenCode 与 Codex（带其他 TOML 配置）
  mkdirSync(join(homeDir, ".claude"), { recursive: true });
  writeFileSync(
    join(homeDir, ".claude.json"),
    JSON.stringify({
      theme: "dark",
      mcpServers: {
        otherServer: { command: "npx", args: ["-y", "other-mcp"] },
      },
    }),
    "utf8",
  );
  mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
  writeFileSync(
    join(homeDir, ".config", "opencode", "opencode.json"),
    JSON.stringify({ model: "deepseek", mcp: { existing: { type: "local", command: ["foo"] } } }),
    "utf8",
  );
  mkdirSync(join(homeDir, ".codex"), { recursive: true });
  writeFileSync(
    join(homeDir, ".codex", "config.toml"),
    'model = "o3"\n\n[mcp_servers.other]\ncommand = "other"\n',
    "utf8",
  );

  const opts = {
    repo_root: repoRoot,
    home_dir: homeDir,
    platform: "win32" as const,
    now: () => new Date("2026-12-04T12:00:00Z"),
  };

  // A config folder alone must not make an uninstalled program look available.
  const bin = join(homeDir, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["claude.exe", "codex.exe"]) writeFileSync(join(bin, name), "executable");
  // 1) 自动探测
  const detected = detectLocalAgents(opts);
  const claude = detected.find((a) => a.id === "claude-code");
  const codex = detected.find((a) => a.id === "codex");
  const kimi = detected.find((a) => a.id === "kimi-code");
  assert.equal(claude?.detected, true);
  assert.equal(claude?.mcp_status, "missing");
  assert.equal(codex?.detected, true);
  assert.equal(kimi?.detected, false);

  // 2) 预览变更（绝不写盘）
  const req = {
    agents: ["claude-code", "opencode", "codex"] as const,
    install_skill: true,
    install_mcp: true,
  };
  const preview = previewLocalAgentInstall(opts, {
    agents: [...req.agents],
    install_skill: true,
    install_mcp: true,
  });
  assert.equal(preview.summary.total_files, 6);
  assert.equal(preview.summary.create_count, 3); // 3 个新 Skill
  assert.equal(preview.summary.merge_count, 3); // 3 个既有 MCP 配置合并
  assert.equal(preview.summary.error_count, 0);
  assert.equal(existsSync(join(homeDir, ".claude", "skills", "savalet-context", "SKILL.md")), false);

  // 3) 执行安全接入并验证自动备份与原配置完整保留
  const applied = applyLocalAgentInstall(opts, {
    agents: [...req.agents],
    install_skill: true,
    install_mcp: true,
  });
  assert.equal(applied.summary.succeeded, 6);
  assert.equal(applied.summary.backups_created, 3);
  assert.equal(applied.summary.failed, 0);

  // Claude Code 原配置 `theme` 与 `otherServer` 完好无损，并生成了 .savalet-bak 备份
  const claudeJson = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8"));
  assert.equal(claudeJson.theme, "dark");
  assert.deepEqual(claudeJson.mcpServers.otherServer, { command: "npx", args: ["-y", "other-mcp"] });
  assert.equal(claudeJson.mcpServers.savalet.command, process.execPath);
  assert.deepEqual(claudeJson.mcpServers.savalet.args, [join(repoRoot, "apps", "mcp-server", "src", "main.ts")]);
  assert.equal(existsSync(join(homeDir, ".claude.json.savalet-bak.20261204-120000")), true);
  const skill = readFileSync(join(homeDir, ".claude/skills/savalet-context/SKILL.md"), "utf8");
  assert.match(skill, /```powershell\n& '.*savalet\.cmd' brief/);

  // OpenCode 合并保留 `existing`
  const opencodeJson = JSON.parse(
    readFileSync(join(homeDir, ".config", "opencode", "opencode.json"), "utf8"),
  );
  assert.equal(opencodeJson.model, "deepseek");
  assert.ok(opencodeJson.mcp.existing);
  assert.equal(opencodeJson.mcp.savalet.type, "local");

  // Codex TOML 合并保留 `model = "o3"` 与 `[mcp_servers.other]`
  const codexToml = readFileSync(join(homeDir, ".codex", "config.toml"), "utf8");
  assert.match(codexToml, /model = "o3"/);
  assert.match(codexToml, /\[mcp_servers\.other\]/);
  assert.match(codexToml, /\[mcp_servers\.savalet\]/);

  // 4) 幂等复检：再次探测全部为 installed，再次应用全部 unchanged（0 新增备份）
  const afterDetect = detectLocalAgents(opts);
  for (const id of req.agents) {
    const entry = afterDetect.find((a) => a.id === id);
    assert.equal(entry?.mcp_status, "installed");
    assert.equal(entry?.skill_status, "installed");
  }
  const secondApply = applyLocalAgentInstall(opts, {
    agents: [...req.agents],
    install_skill: true,
    install_mcp: true,
  });
  assert.equal(secondApply.summary.unchanged, 6);
  assert.equal(secondApply.summary.backups_created, 0);
  const custom = codexToml + 'enabled = false\n';
  writeFileSync(join(homeDir, ".codex", "config.toml"), custom);
  assert.equal(applyLocalAgentInstall(opts, {
    agents: ["codex"], install_skill: false, install_mcp: true,
  }).summary.failed, 1);
  assert.equal(readFileSync(join(homeDir, ".codex", "config.toml"), "utf8"), custom);

  // 5) 损坏的 JSON 文件必须拒绝覆盖
  mkdirSync(join(homeDir, ".kimi"), { recursive: true });
  writeFileSync(join(homeDir, ".kimi", "mcp.json"), "{ invalid json", "utf8");
  const badPreview = previewLocalAgentInstall(opts, {
    agents: ["kimi-code"],
    install_skill: false,
    install_mcp: true,
  });
  assert.equal(badPreview.plans[0]?.action, "error");
  assert.match(badPreview.plans[0]?.error ?? "", /合法 JSON/);
});

test("read-only preferences use existing OpenCode and DSH profiles and preserve unrelated entries", t => {
  const home = mkdtempSync(join(tmpdir(), "savalet-prefs-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const opts = { home_dir: home, repo_root: join(home, "my repo") };
  const clients = ["opencode", "dsh-headless", "dsh-desktop"] as const;
  const dir = join(home, ".config/opencode");
  mkdirSync(dir, { recursive: true });
  const oc = join(dir, "opencode.json");
  const initial = { model: "my-model", mcp: { savalet: { type: "remote", enabled: true } } };
  writeFileSync(oc, JSON.stringify(initial));
  for (const profile of ["headless", "desktop"]) {
    const path = join(home, ".dsh/profiles", profile);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "cordis.patch.yml"), profile === "desktop" ? "- id: existing\n  disabled: true\n" : "# header\n[]\n");
  }
  const preview = configurePreferenceClients(opts, [...clients]);
  assert.equal(preview.length, 3);
  assert.ok(!JSON.stringify(preview).includes("my-model"));
  assert.deepEqual(JSON.parse(readFileSync(oc, "utf8")), initial);
  const results = configurePreferenceClients(opts, [...clients], "apply");
  for (const result of results) {
    assert.ok(existsSync(result.backup_path!));
    assert.match(readFileSync(result.target_path, "utf8"), /--preferences-only/);
  }
  assert.ok(configurePreferenceClients(opts, [...clients], "apply").every(p => p.action === "unchanged"));
  for (const result of configurePreferenceClients(opts, [...clients], "apply", true)) {
    assert.ok(existsSync(result.backup_path!));
    assert.ok(readFileSync(result.target_path, "utf8").includes("--feedback-client=" + result.agent_name));
  }
  assert.ok(configurePreferenceClients(opts, [...clients], "apply", true).every(p => p.action === "unchanged"));
  for (const result of configurePreferenceClients(opts, [...clients], "apply")) {
    assert.match(readFileSync(result.target_path, "utf8"), /--preferences-only/);
  }
  const removed = configurePreferenceClients(opts, [...clients], "remove");
  assert.deepEqual(removed.map(r => [r.agent_name, r.action, r.error]), clients.map(client => [client, "remove", undefined]));
  assert.deepEqual(JSON.parse(readFileSync(oc, "utf8")), initial);
  assert.equal(readFileSync(results[1]!.target_path, "utf8"), "# header\n[]\n");
  assert.equal(readFileSync(results[2]!.target_path, "utf8"), "- id: existing\n  disabled: true\n");
  writeFileSync(oc, '{"mcp":{"prefs":{"enabled":false}}}');
  assert.throws(() => configurePreferenceClients(opts, ["opencode"], "apply"), /保留/);
});

test("Windows preference removal retries only a busy replacement and keeps the original backup", {
  skip: process.platform !== "win32",
}, t => {
  const home = mkdtempSync(join(tmpdir(), "savalet-prefs-lock-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const scenario of ["transient", "persistent", "conflict", "staged", "backup", "unrelated"]) {
    const opts = { home_dir: join(home, scenario), repo_root: home, now: () => new Date("2026-12-04T12:00:00Z") };
    const dir = join(opts.home_dir, ".dsh/profiles/headless");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "cordis.patch.yml");
    const original = "# header\n[]\n";
    writeFileSync(path, original);
    const [installed] = configurePreferenceClients(opts, ["dsh-headless"], "apply");
    const before = readFileSync(path, "utf8");
    assert.match(before, /--preferences-only/);
    const newBackups = () => fs.readdirSync(dir).map(name => join(dir, name))
      .filter(file => file.startsWith(path + ".savalet-bak.") && file !== installed!.backup_path);
    let attempts = 0;
    const rename = fs.renameSync;
    const blocked = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === path && (++attempts === 1 || scenario === "persistent")) {
        if (scenario === "conflict") writeFileSync(path, "# concurrent edit\n[]\n");
        if (scenario === "staged") writeFileSync(from, "# changed staging file\n");
        if (scenario === "backup") writeFileSync(newBackups()[0]!, "# changed backup\n");
        const code = scenario === "unrelated" ? "ENOSPC" : scenario === "persistent" ? "EBUSY" : "EPERM";
        throw Object.assign(new Error("replace failed"), { code });
      }
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      const [result] = configurePreferenceClients(opts, ["dsh-headless"], "remove");
      assert.equal(result!.action, scenario === "transient" ? "remove" : "error", scenario);
      if (scenario === "transient") assert.ok(attempts >= 2 && attempts <= 3);
      else assert.equal(attempts, scenario === "persistent" ? 3 : 1, scenario);
      if (["conflict", "staged", "backup"].includes(scenario)) assert.match(result!.error!, /重新预览/);
    } finally {
      blocked.mock.restore();
      syncBuiltinESMExports();
    }
    const expected = scenario === "transient" ? original : scenario === "conflict" ? "# concurrent edit\n[]\n" : before;
    assert.equal(readFileSync(path, "utf8"), expected);
    assert.equal(readFileSync(installed!.backup_path!, "utf8"), original);
    const backups = newBackups();
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(backups[0]!, "utf8"), scenario === "backup" ? "# changed backup\n" : before);
  }
});

test("client previews only include managed entries and do not accept a changed selection or file", t => {
  const home = mkdtempSync(join(tmpdir(), "savalet-preview-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const opts = { home_dir: home, repo_root: join(home, "我的 repo") };
  const dir = join(home, ".config/opencode");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "opencode.json");
  const initial = { provider: { secret: "private-value" }, mcp: { servers: { myTool: { type: "remote", url: "private-url" } } } };
  writeFileSync(path, JSON.stringify(initial));
  const request = { agents: ["opencode" as const], install_skill: false, install_mcp: true, preferences: "read" as const };
  const preview = previewLocalAgentInstall(opts, request);
  assert.match(preview.plans[0]!.after_preview, /--preferences-only/);
  assert.doesNotMatch(JSON.stringify(preview), /private-url|private-value|myTool|original_hash|full_after/);
  const before = { ...request, preview_hash: preview.preview_hash };
  assert.throws(() => applyLocalAgentInstall(opts, { ...before, preferences: "remove" }), AgentPreviewChanged);
  writeFileSync(path, JSON.stringify(initial) + "\r\n");
  assert.throws(() => applyLocalAgentInstall(opts, before), AgentPreviewChanged);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), initial);
  const apply = applyLocalAgentInstall(opts, { ...request, preview_hash: previewLocalAgentInstall(opts, request).preview_hash });
  assert.equal(apply.summary.succeeded, 1);
  assert.equal(apply.summary.backups_created, 1);
  const v2 = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(v2.mcp.servers.myTool, initial.mcp.servers.myTool);
  assert.equal(v2.mcp.servers.prefs.codemode, false);
  assert.equal(v2.mcp.servers.prefs.command.at(-1), "--preferences-only");
  assert.equal(v2.mcp.prefs, undefined);
  assert.equal(v2.mcp.servers.savalet, undefined);
  assert.equal(detectLocalAgents(opts).find(client => client.id === "opencode")?.preferences_status, "installed");
  applyLocalAgentInstall(opts, { ...request, preferences: "remove" });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), initial);
  applyLocalAgentInstall(opts, { ...request, preferences: undefined });
  const full = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(full.mcp.servers.myTool, initial.mcp.servers.myTool);
  assert.equal(full.mcp.servers.savalet.command[0], process.execPath);
  writeFileSync(path, '{"mcp":{"servers":false}}');
  assert.equal(applyLocalAgentInstall(opts, { ...request, preferences: undefined }).summary.failed, 1);
  assert.equal(readFileSync(path, "utf8"), '{"mcp":{"servers":false}}');
});

test("DSH patches keep desktop and headless separate and preserve unrelated entries and read-only prefs", t => {
  const home = mkdtempSync(join(tmpdir(), "savalet-dsh-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const opts = { home_dir: home, repo_root: join(home, "my repo") };
  const dir = join(home, ".dsh/profiles/headless");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "cordis.patch.yml");
  const existing = "- id: other\r\n  disabled: true\r\n  # private-value\r\n";
  writeFileSync(path, existing);
  assert.equal(detectLocalAgents(opts).find(a => a.id === "dsh-headless")?.config_only, true);
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, process.platform === "win32" ? "dsh.cmd" : "dsh"), "test", { mode: 0o755 });
  const agents = detectLocalAgents(opts);
  assert.equal(agents.find(a => a.id === "deepseek-harness")?.detected, false);
  assert.equal(agents.find(a => a.id === "dsh-headless")?.detected, true);
  const request = { agents: ["dsh-headless" as const], install_mcp: true, install_skill: true };
  assert.equal(applyLocalAgentInstall(opts, { ...request, agents: ["deepseek-harness"] }).summary.failed, 1);
  assert.equal(existsSync(join(home, ".deepseek-harness")), false);
  const preview = previewLocalAgentInstall(opts, request);
  assert.equal(preview.summary.total_files, 1);
  assert.doesNotMatch(JSON.stringify(preview), /private-value/);
  assert.equal(applyLocalAgentInstall(opts, request).summary.succeeded, 1);
  const current = readFileSync(path, "utf8");
  assert.ok(current.startsWith(existing));
  assert.match(current, /customSkillDirs:/);
  assert.match(current, /serverName: savalet\r\n/);
  assert.doesNotMatch(current, /(?<!\r)\n/);
  assert.equal(applyLocalAgentInstall(opts, request).summary.unchanged, 1);
  assert.equal(applyLocalAgentInstall(opts, { ...request, preferences: "read" }).summary.succeeded, 1);
  assert.match(readFileSync(path, "utf8"), /--preferences-only/);
  assert.equal(applyLocalAgentInstall(opts, request).summary.unchanged, 1);
  assert.equal(applyLocalAgentInstall(opts, { ...request, preferences: "remove" }).summary.succeeded, 1);
  assert.equal(readFileSync(path, "utf8"), current);
  const prior = "- id: skill-filesystem\n  config:\n    customSkillDirs:\n      - " +
    JSON.stringify(join(opts.repo_root, "skills")) + "\n";
  writeFileSync(path, prior);
  assert.equal(applyLocalAgentInstall(opts, request).summary.succeeded, 1);
  const combined = readFileSync(path, "utf8");
  assert.ok(combined.startsWith(prior));
  assert.equal(combined.match(/customSkillDirs:/g)?.length, 1);
  assert.match(combined, /serverName: savalet/);
  assert.equal(applyLocalAgentInstall(opts, request).summary.unchanged, 1);
  const packaged = { ...opts, repo_root: join(home, "packaged") };
  writeFileSync(path, prior);
  const extra = previewLocalAgentInstall(packaged, request);
  assert.match(extra.plans[0]?.notice ?? "", /仅处理 MCP/);
  const connected = applyLocalAgentInstall(packaged, { ...request, preview_hash: extra.preview_hash });
  assert.equal(connected.summary.succeeded, 1);
  assert.equal(connected.applied[0]?.notice, extra.plans[0]?.notice);
  assert.ok(readFileSync(path, "utf8").startsWith(prior));
  assert.equal(applyLocalAgentInstall(packaged, request).summary.unchanged, 1);
  assert.equal(applyLocalAgentInstall(packaged, { ...request, install_mcp: false }).summary.failed, 1);
  for (const custom of [existing + "- id: skill-filesystem\n", existing + "- insert:\n    - id: mcp-savalet\n",
    current.replace("serverName: savalet", "serverName: custom")]) {
    writeFileSync(path, custom);
    assert.equal(applyLocalAgentInstall(opts, request).summary.failed, 1);
    assert.equal(readFileSync(path, "utf8"), custom);
  }
});

test("one click applies safe plans even when a different client has a conflicting configuration", t => {
  const home = mkdtempSync(join(tmpdir(), "savalet-mixed-agent-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const opts = { home_dir: home, repo_root: join(home, "repo") };
  const path = join(home, ".config", "opencode");
  mkdirSync(path, { recursive: true });
  const conflict = join(path, "opencode.jsonc");
  writeFileSync(conflict, "// keep this\n{}");
  writeFileSync(join(path, "opencode.json"), "{}");
  writeFileSync(join(home, ".claude.json"), '{"keep":true}');
  const req = { agents: ["opencode" as const, "claude-code" as const], install_skill: true, install_mcp: true };
  const checked = previewLocalAgentInstall(opts, req);
  assert.equal(checked.summary.error_count, 1);
  const result = applyLocalAgentInstall(opts, { ...req, preview_hash: checked.preview_hash });
  assert.deepEqual(result.summary, { succeeded: 3, failed: 1, unchanged: 0, backups_created: 1 });
  assert.equal(readFileSync(conflict, "utf8"), "// keep this\n{}");
  assert.equal(readFileSync(join(path, "opencode.json"), "utf8"), "{}");
  assert.ok(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).keep);
  assert.throws(() => applyLocalAgentInstall(opts, { ...req, preview_hash: checked.preview_hash }), AgentPreviewChanged);
});

test("installer skips linked files and redirected directories without including their contents", t => {
  const home = mkdtempSync(join(tmpdir(), "savalet-redirect-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const opts = { home_dir: home, repo_root: join(home, "repo") };
  const keep = join(home, "separate");
  mkdirSync(keep);
  const secret = join(keep, "config.toml");
  writeFileSync(secret, "private-value\n");
  symlinkSync(keep, join(home, ".codex"), process.platform === "win32" ? "junction" : "dir");
  linkSync(secret, join(home, ".claude.json"));
  const request = { agents: ["codex" as const, "claude-code" as const], install_skill: false, install_mcp: true };
  const preview = previewLocalAgentInstall(opts, request);
  assert.equal(preview.summary.error_count, 2);
  assert.doesNotMatch(JSON.stringify(preview), /private-value/);
  assert.equal(applyLocalAgentInstall(opts, request).summary.failed, 2);
  assert.equal(readFileSync(secret, "utf8"), "private-value\n");
});
