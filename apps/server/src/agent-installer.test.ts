import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  configurePreferenceClients,
  applyLocalAgentInstall,
  detectLocalAgents,
  previewLocalAgentInstall,
} from "./agent-installer.ts";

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
  assert.match(claudeJson.mcpServers.savalet.command, /savalet-mcp\.cmd$/);
  assert.equal(existsSync(join(homeDir, ".claude.json.savalet-bak.20261204-120000")), true);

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
  configurePreferenceClients(opts, [...clients], "remove");
  assert.deepEqual(JSON.parse(readFileSync(oc, "utf8")), initial);
  assert.equal(readFileSync(results[1]!.target_path, "utf8"), "# header\n[]\n");
  assert.equal(readFileSync(results[2]!.target_path, "utf8"), "- id: existing\n  disabled: true\n");
  writeFileSync(oc, '{"mcp":{"prefs":{"enabled":false}}}');
  assert.throws(() => configurePreferenceClients(opts, ["opencode"], "apply"), /保留/);
});
