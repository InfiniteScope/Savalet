import { scanCommands } from "./agent-discovery.ts";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import JSZip from "jszip";
import {
  JSON_AGENT_CLIENTS, LOCAL_AGENT_IDS, preferenceClient,
  type LocalAgentId, type PreferenceChange, type PreferenceClient,
} from "@savalet/contracts/agent-clients";
export type { LocalAgentId, PreferenceClient } from "@savalet/contracts/agent-clients";
import { ManualAgentConfig, AgentConfigError, fingerprint, readAgentFile, writeAgentFile } from "./agent-files.ts";
import {
  editDsh, editCodexToml, editJsonMcp, hasZcodeServers,
  type Command, type Edit,
} from "./agent-formats.ts";

/**
 * 一键本机 Agent 无损接入向导后端引擎（D025）。
 *
 * 安全红线：
 * - 仅允许在 `deployment.mode === "local"` 且已鉴权主人调用（由 `server.ts` 强制门禁）；
 * - 目标配置路径完全硬编码白名单（由服务端基于 `homeDir` 推导），绝不接受前端传入任意宿主机路径；
 * - 写入任意既有文件前强制自动生成时间戳备份 `<file>.savalet-bak.<timestamp>`；
 * - JSON / TOML 严格无损合并，只增改 `savalet` 条目，绝不覆盖用户其他 MCP 服务或配置；
 * - 遇损坏的 JSON 拒绝盲写并返回明确错误码，避免破坏用户现有配置。
 */

export type AgentInstallComponentState = "installed" | "outdated" | "missing" | "manual" | "invalid_config";
export type PlannedFileAction = "create" | "merge" | "update" | "remove" | "unchanged" | "error";

export interface LocalAgentDescriptor {
  id: LocalAgentId;
  name: string;
  description: string;
  mcp_path: string;
  mcp_format: "json_mcpServers" | "json_opencode" | "toml_codex" | "dsh_patch";
  skill_path: string;
  commands: string[];
}

export interface DetectedLocalAgent {
  id: LocalAgentId;
  name: string;
  description: string;
  detected: boolean;
  executable?: string;
  config_only: boolean;
  issue?: string;
  mcp_path: string;
  skill_path: string;
  mcp_status: AgentInstallComponentState;
  skill_status: AgentInstallComponentState;
  preferences_status?: AgentInstallComponentState;
  preferences_mode?: Exclude<PreferenceChange, "remove">;
  recommended_selected: boolean;
}

export interface AgentInstallRequest {
  agents: LocalAgentId[];
  install_skill: boolean;
  install_mcp: boolean;
  preferences?: PreferenceChange;
  disconnect?: boolean;
  preview_hash?: string;
}

export interface PlannedFileChange {
  agent_id: LocalAgentId;
  agent_name: string;
  component: "skill" | "mcp" | "patch" | "prefs";
  target_path: string;
  action: PlannedFileAction;
  will_backup: boolean;
  before_preview: string;
  after_preview: string;
  notice?: string;
  error?: string;
}

export interface AgentInstallPreview {
  preview_hash: string;
  plans: PlannedFileChange[];
  summary: {
    total_files: number;
    create_count: number;
    merge_count: number;
    update_count: number;
    remove_count: number;
    unchanged_count: number;
    error_count: number;
  };
}

export interface AppliedFileChange {
  agent_id: LocalAgentId;
  agent_name: string;
  component: PlannedFileChange["component"];
  target_path: string;
  action: PlannedFileAction;
  backup_path?: string;
  notice?: string;
  error?: string;
}

export interface AgentInstallApplyResult {
  applied: AppliedFileChange[];
  summary: {
    succeeded: number;
    unchanged: number;
    failed: number;
    backups_created: number;
  };
}

export interface LocalAgentInstallerOptions {
  /** Savalet 仓库根目录，用于定位本机 CLI、MCP 和技能文件。 */
  repo_root: string;
  /** 可选注入用户家目录（单测必须注入临时目录，绝不触碰真实宿主家目录）。 */
  home_dir?: string;
  search_dirs?: string[];
  /** 可选注入运行平台（默认 `process.platform`）。 */
  platform?: NodeJS.Platform;
  now?: () => Date;
}

export const SUPPORTED_LOCAL_AGENT_IDS: readonly LocalAgentId[] = LOCAL_AGENT_IDS;

function buildDescriptors(homeDir: string): LocalAgentDescriptor[] {
  // Never shadow an existing config or migrate someone else's files.
  const openCode = join(homeDir, ".config/opencode/opencode.json");
  const codexSkill = join(homeDir, ".codex/skills/savalet-context/SKILL.md");
  // CodeBuddy IDE and CLI share skills. The CLI uses the first existing
  // configuration, while the IDE always reads the non-dot mcp.json.
  const codebuddyPaths = [".codebuddy/.mcp.json", ".codebuddy/mcp.json", ".codebuddy.json"]
    .map(file => join(homeDir, file));
  const kimi = existsSync(join(homeDir, ".kimi/mcp.json")) &&
    !existsSync(join(homeDir, ".kimi-code/mcp.json")) ? ".kimi" : ".kimi-code";
  return [
    {
      id: "antigravity",
      name: "Antigravity",
      description: "Google Antigravity 全局 MCP 与 Skill（~/.gemini/config/）",
      mcp_path: join(homeDir, ".gemini", "config", "mcp_config.json"),
      mcp_format: "json_mcpServers",
      skill_path: join(homeDir, ".gemini", "config", "skills", "savalet-context", "SKILL.md"),
      commands: ["agy", "antigravity"],
    },
    {
      id: "claude-code",
      name: "Claude Code",
      description: "Anthropic Claude Code MCP（~/.claude.json）与全局 Skill（~/.claude/skills/）",
      mcp_path: join(homeDir, ".claude.json"),
      mcp_format: "json_mcpServers",
      skill_path: join(homeDir, ".claude", "skills", "savalet-context", "SKILL.md"),
      commands: ["claude"],
    },
    {
      id: "opencode",
      name: "OpenCode",
      description: "OpenCode 全局配置（~/.config/opencode/opencode.json）与 Skill",
      mcp_path: existsSync(openCode + "c") ? openCode + "c" : openCode,
      mcp_format: "json_opencode",
      skill_path: join(homeDir, ".config", "opencode", "skills", "savalet-context", "SKILL.md"),
      commands: ["opencode"],
    },
    {
      id: "codex",
      name: "Codex",
      description: "Codex 桌面端与 CLI 共享 MCP 配置。新技能放在 ~/.agents/skills，其他兼容客户端也可能读取。",
      mcp_path: join(homeDir, ".codex", "config.toml"),
      mcp_format: "toml_codex",
      skill_path: existsSync(codexSkill) ? codexSkill : join(homeDir, ".agents/skills/savalet-context/SKILL.md"),
      commands: ["codex"],
    },
    {
      id: "kimi-code",
      name: "Kimi Code",
      description: "Kimi Code 与旧版 Kimi CLI，优先复用已有配置",
      mcp_path: join(homeDir, kimi, "mcp.json"),
      mcp_format: "json_mcpServers",
      skill_path: join(homeDir, kimi, "skills", "savalet-context", "SKILL.md"),
      commands: ["kimi"],
    },
    ...JSON_AGENT_CLIENTS.map(([id, name, dir, filename, commands]): LocalAgentDescriptor => {
      const preferred = join(homeDir, dir, filename);
      return {
        id, name, description: name + " · MCP 与技能",
        mcp_path: id === "codebuddy" ? codebuddyPaths.find(path => existsSync(path)) ?? preferred : preferred,
        mcp_format: "json_mcpServers", commands: [...commands],
        skill_path: join(homeDir, dir, "skills/savalet-context/SKILL.md"),
      };
    }),
    ...(["desktop", "headless"] as const).map((profile): LocalAgentDescriptor => {
      const path = join(homeDir, ".dsh", "profiles", profile, "cordis.patch.yml");
      return {
        id: profile === "desktop" ? "deepseek-harness" : "dsh-headless",
        name: profile === "desktop" ? "DSH · 桌面配置" : "DSH · Headless 配置",
        description: `DeepSeek Harness · ${profile}`,
        mcp_path: path, mcp_format: "dsh_patch",
        skill_path: path, commands: ["dsh"],
      };
    }),
  ];
}

function agentEntry(repoRoot: string, app: "cli" | "mcp-server"): string {
  const base = join(repoRoot, "apps", app, "src", "main");
  return existsSync(base + ".mjs") ? base + ".mjs" : base + ".ts";
}

function mcpStdioSpec(repoRoot: string): Command {
  // Spawn node directly. Windows stdio hosts may not launch .cmd via a shell.
  return { command: process.execPath, args: [agentEntry(repoRoot, "mcp-server")] };
}

function cliCommandHint(repoRoot: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return "& '" + join(repoRoot, "bin", "savalet.cmd").replaceAll("'", "''") + "'";
  }
  const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  return quote(process.execPath) + " " + quote(agentEntry(repoRoot, "cli"));
}

export function renderInstalledSkillMarkdown(
  repoRoot: string,
  platform: NodeJS.Platform,
): string {
  const sourceSkillPath = join(repoRoot, "skills", "savalet-context", "SKILL.md");
  const cliCmd = cliCommandHint(repoRoot, platform);
  const examples = [
    platform === "win32" ? "```powershell" : "```bash",
    `${cliCmd} brief "你的查询词"`,
    `${cliCmd} outline "doc_id"`,
    `${cliCmd} slice "doc_id" --start 1 --end 80`,
    `${cliCmd} annotate "doc_id" --title "要点" --body "结论" --kind insight`,
    "```",
  ].join("\n");
  if (existsSync(sourceSkillPath)) {
    try {
      const raw = readFileSync(sourceSkillPath, "utf8").replace(/\r\n/g, "\n").trimEnd();
      if (raw.includes(cliCmd)) return `${raw}\n`;
      return `${raw}\n\n## 本机命令示例\n\n${examples}\n`;
    } catch {
      // 回退到内建精简模板
    }
  }
  return [
    "---",
    "name: savalet-context",
    "description: 需要过去的样本、笔记或约定时查询 Savalet，按需核对原文。确需个人习惯时另查相关偏好。",
    "---",
    "",
    "# Savalet 本地知识大脑协作技能",
    "",
    "有已连接的 MCP 时直接调用它，不要先列目录、读配置或启动终端。工具拒绝访问时停止，不换入口绕过限制。",
    "已知来源先读原文，需要找资料时用 `savalet_brief`，按需使用 `savalet_get_outline` 和 `savalet_slice_evidence` 核对。仅查事实或拒绝画像时传 include_profile=false。用户要求沿用个人习惯或任务确需个性化时才用 `savalet_get_user_profile`。本轮要求优先，已有材料足够、一般常识或用户拒绝工具时跳过，勿传密钥或原文。",
    "换端继续任务时，若完整 MCP 已提供 `savalet_resume_task`，空参查可用目录，选定 workspace_id 查标题，再加 topic 读已采纳的摘要。先核实现状，重新检查授权。仅在用户要求记录决定或交接时，用 `savalet_propose_handoff` 提交摘要待审。",
    "仅当已授权 prefs 单句建议工具，遇到本人平时的习惯、反复纠正或明确希望今后沿用的做法，本轮用 `savalet_propose_profile_draft` 提交一句本人原话待审。跳过引文、临时要求、隐私和用户拒绝记录的内容。",
    "",
    "仅在未接入 MCP、用户已允许本机知识库接入且当前环境允许执行命令时，才使用下面的 CLI。仅授权偏好时不要查库。",
    "",
    examples,
    "",
  ].join("\n");
}

/** Portable import for Marvis and other clients without a documented writable path. */
export async function portableAgentSkill(options: LocalAgentInstallerOptions) {
  const zip = new JSZip();
  zip.file("savalet-context/SKILL.md", renderInstalledSkillMarkdown(
    resolve(options.repo_root), options.platform ?? process.platform,
  ));
  return zip.generateAsync({ type: "nodebuffer" });
}

function editMcp(desc: LocalAgentDescriptor, raw: string, spec: Command,
  preference?: PreferenceChange, disconnect = false): Edit {
  const readOnly = { command: spec.command, args: [...spec.args, "--preferences-only"] };
  // Both CodeBuddy clients may load the same mcp.json. Use the same label
  // for that file so either client can switch it back to read-only.
  const client = desc.id === "codebuddy" && desc.mcp_path.endsWith(join(".codebuddy", "mcp.json"))
    ? "codebuddy-ide" : preferenceClient(desc.id);
  const feedback = { command: spec.command, args: [...spec.args, "--feedback-client=" + client] };
  const desired = preference === "feedback" ? feedback : preference ? readOnly : spec;
  const alternate = preference === "feedback" ? readOnly : preference ? feedback : undefined;
  const options = { ...(preference ? { preference } : {}), ...(alternate ? { alternate } : {}), disconnect };
  if (desc.mcp_format === "toml_codex") return editCodexToml(raw, desired, !!preference, disconnect || preference === "remove", alternate);
  if (desc.mcp_format === "dsh_patch") return editDsh(raw, { ...options, mcp: desired });
  return editJsonMcp(desc.id, raw, desired, { ...options, jsonc: desc.mcp_path.endsWith(".jsonc") });
}

function editSkill(raw: string | null, skill: string, repo: string, disconnect = false): Edit {
  // Distinguish a generated, unmodified skill from a user's own file after
  // an app update. Bind it to this installation, including for shared skills.
  const generated = (body: string) => body + "\n<!-- savalet-skill " + fingerprint(repo + "\0" + body) + " -->\n";
  const normalized = raw?.replace(/\r\n/g, "\n");
  const same = normalized === skill || normalized === generated(skill);
  const previous = normalized?.replace(/\n<!-- savalet-skill [a-f0-9]{64} -->\n$/, "");
  if (!same && previous !== undefined && generated(previous) !== normalized) {
    // A shared skill directory can contain the user's own file, or a skill from
    // another Savalet instance. Leave it intact until the owner resolves it.
    throw new ManualAgentConfig("已有不同版本的同名技能，请手动核对，已保留原件。");
  }
  return {
    content: same && raw !== null ? raw : generated(skill),
    present: raw !== null,
    preview: disconnect ? "仅将未改动的 Savalet 技能改名为备份。" : "savalet-context · 本地知识检索、偏好与批注操作说明",
  };
}

function state(raw: string | null, edit: (text: string) => Edit): AgentInstallComponentState {
  if (raw === null) return "missing";
  try {
    const next = edit(raw);
    if (!next.present) return "missing";
    return raw === next.content ? "installed" : "outdated";
  } catch (err) { return err instanceof ManualAgentConfig ? "manual" : "invalid_config"; }
}

function readConfig(home: string, desc: LocalAgentDescriptor) {
  if (desc.id === "opencode" && desc.mcp_path.endsWith(".jsonc") && existsSync(desc.mcp_path.slice(0, -1))) {
    throw new ManualAgentConfig("检测到 opencode.json 和 opencode.jsonc，请先确认使用哪份配置。");
  }
  const raw = readAgentFile(home, desc.mcp_path);
  if (desc.id === "codebuddy-ide" && raw === null && !existsSync(join(home, ".codebuddy/.mcp.json"))
      && existsSync(join(home, ".codebuddy.json"))) {
    throw new ManualAgentConfig("新建 IDE 配置会遮蔽 CodeBuddy CLI 旧版配置，请先手动迁移。");
  }
  // ZCode ignores all shared .agents entries once the native map is nonempty.
  if (desc.id === "zcode" && existsSync(join(home, ".agents/mcp.json")) && !hasZcodeServers(raw)) {
    throw new ManualAgentConfig("ZCode 新建服务会使 ~/.agents/mcp.json 中的其他服务失效，请手动合并。");
  }
  return raw;
}

function backupTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

export function detectLocalAgents(options: LocalAgentInstallerOptions): DetectedLocalAgent[] {
  return scanLocalClients(options).agents;
}

export function scanLocalClients(options: LocalAgentInstallerOptions, lookup?: string) {
  const home = resolve(options.home_dir ?? homedir());
  const repo = resolve(options.repo_root);
  const spec = mcpStdioSpec(repo);
  const skill = renderInstalledSkillMarkdown(repo, options.platform ?? process.platform);
  const descriptors = buildDescriptors(home);
  const commands = descriptors.flatMap(desc => desc.commands);
  const found = scanCommands(options, commands, lookup);
  const agents: DetectedLocalAgent[] = descriptors.map(desc => {
    const executable = desc.commands.map(cmd => found.get(cmd)).find(Boolean);
    const configured = existsSync(desc.mcp_path) || existsSync(desc.skill_path);
    const detected = Boolean(executable && (desc.mcp_format !== "dsh_patch" || configured));
    let issue: string | undefined;
    let skillStatus: AgentInstallComponentState = "invalid_config";
    let mcpStatus: AgentInstallComponentState = "invalid_config";
    let preferences: AgentInstallComponentState = "invalid_config";
    try {
      const raw = readConfig(home, desc);
      mcpStatus = state(raw, existing => editMcp(desc, existing, spec));
      preferences = state(raw, existing => editMcp(desc, existing, spec, "read"));
      if (desc.mcp_format === "dsh_patch") {
        skillStatus = state(raw, existing => editDsh(existing, { skillDir: join(repo, "skills") }));
      }
      if (mcpStatus === "manual") issue = "保留现有 MCP 设置，需要变更时请手动合并。";
    } catch (error) {
      if (error instanceof ManualAgentConfig) { mcpStatus = "manual"; preferences = "manual"; }
      issue = error instanceof AgentConfigError ? error.message : "无法读取配置，请检查文件权限。";
    }
    if (desc.mcp_format !== "dsh_patch") {
      try {
        const raw = readAgentFile(home, desc.skill_path);
        skillStatus = state(raw, existing => editSkill(existing, skill, repo));
      } catch { /* Keep invalid_config. */ }
    }
    return {
      id: desc.id, name: desc.name, description: desc.description, detected,
      config_only: !detected && configured, recommended_selected: detected && !issue,
      ...(detected && executable ? { executable } : {}), ...(issue ? { issue } : {}),
      mcp_path: desc.mcp_path, skill_path: desc.skill_path, mcp_status: mcpStatus, skill_status: skillStatus,
      // Every adapter accepts exactly two generated prefs entries. A valid
      // difference from read-only therefore identifies the feedback mode.
      preferences_status: preferences === "outdated" ? "installed" : preferences,
      ...(preferences === "installed" ? { preferences_mode: "read" as const }
        : preferences === "outdated" ? { preferences_mode: "feedback" as const } : {}),
    };
  });
  const claimed = new Set(descriptors.filter((_, i) => agents[i]?.detected).flatMap(d => d.commands));
  const candidates = [...found].filter(([name]) => !claimed.has(name))
    .map(([name, executable]) => ({ name, executable }));
  return { agents, candidates, stdio: spec };
}

type Plan = PlannedFileChange & { original_hash?: string | null; content?: string | null };

function planFile(
  desc: LocalAgentDescriptor, target: string, component: PlannedFileChange["component"],
  read: () => string | null, makeEdit: (raw: string | null) => Edit, remove = false,
): Plan {
  const base = { agent_id: desc.id, agent_name: desc.name, component, target_path: target };
  try {
    const raw = read();
    const edit = makeEdit(raw);
    const unchanged = raw === null || !edit.present || (component !== "skill" && raw === edit.content);
    const action = remove ? (unchanged ? "unchanged" : "remove") : raw === null ? "create" :
      raw === edit.content ? "unchanged" : edit.present ? "update" : "merge";
    return {
      ...base, action, will_backup: raw !== null && action !== "unchanged",
      before_preview: "", after_preview: edit.preview, ...(edit.notice ? { notice: edit.notice } : {}),
      original_hash: fingerprint(raw), content: remove && component === "skill" ? null : edit.content,
    };
  } catch (error) {
    return {
      ...base, action: "error", will_backup: false, before_preview: "", after_preview: "",
      error: error instanceof AgentConfigError ? error.message : "无法读取配置，请检查文件权限。",
    };
  }
}

function buildPlannedChanges(
  options: LocalAgentInstallerOptions,
  request: AgentInstallRequest,
  preference: PreferenceChange | undefined = request.preferences,
): Plan[] {
  const home = resolve(options.home_dir ?? homedir());
  const repo = resolve(options.repo_root);
  const spec = mcpStdioSpec(repo);
  const descriptors = buildDescriptors(home);
  const plans: Plan[] = [];
  const skill = request.install_skill && !preference
    ? renderInstalledSkillMarkdown(repo, options.platform ?? process.platform) : "";

  for (const agentId of new Set(request.agents)) {
    const desc = descriptors.find(d => d.id === agentId);
    if (!desc) continue;
    const read = () => readConfig(home, desc);
    const remove = !!request.disconnect || preference === "remove";
    if (preference || desc.mcp_format === "dsh_patch") {
      plans.push(planFile(desc, desc.mcp_path, preference ? "prefs" : "patch", read, raw => {
        if (raw === null && desc.mcp_format === "dsh_patch") throw new AgentConfigError("请先启动对应的客户端，完成初次配置后重新扫描。");
        if (preference) return editMcp(desc, raw ?? "", spec, preference);
        return editDsh(raw ?? "", {
          disconnect: remove,
          ...(request.install_skill ? { skillDir: join(repo, "skills") } : {}),
          ...(request.install_mcp ? { mcp: spec } : {}),
        });
      }, remove));
      continue;
    }
    if (request.install_skill) {
      plans.push(planFile(desc, desc.skill_path, "skill", () => readAgentFile(home, desc.skill_path),
        raw => editSkill(raw, skill, repo, remove), remove));
    }
    if (request.install_mcp) {
      plans.push(planFile(desc, desc.mcp_path, "mcp", read, raw => editMcp(desc, raw ?? "", spec, undefined, remove), remove));
    }
  }
  // Both CodeBuddy variants can point to the same file. One preview, write
  // and backup per path avoids treating our first write as an external edit.
  const unique = new Map<string, Plan>();
  for (const plan of plans) {
    const existing = unique.get(plan.target_path);
    if (!existing) unique.set(plan.target_path, plan);
    else existing.agent_name += " / " + plan.agent_name;
  }
  return [...unique.values()];
}

export class AgentPreviewChanged extends Error {}

function hashPlans(plans: Plan[]) {
  return fingerprint(JSON.stringify(plans))!;
}

export function previewLocalAgentInstall(
  options: LocalAgentInstallerOptions,
  request: AgentInstallRequest,
): AgentInstallPreview {
  const changes = buildPlannedChanges(options, request);
  const plans = changes.map(({ original_hash: _before, content: _after, ...summary }) => summary);
  return {
    preview_hash: hashPlans(changes), plans,
    summary: {
      total_files: plans.length,
      create_count: plans.filter(p => p.action === "create").length,
      merge_count: plans.filter(p => p.action === "merge").length,
      update_count: plans.filter(p => p.action === "update").length,
      remove_count: plans.filter(p => p.action === "remove").length,
      unchanged_count: plans.filter(p => p.action === "unchanged").length,
      error_count: plans.filter(p => p.action === "error").length,
    },
  };
}

export function applyLocalAgentInstall(
  options: LocalAgentInstallerOptions,
  request: AgentInstallRequest,
): AgentInstallApplyResult {
  const changes = buildPlannedChanges(options, request);
  if (request.preview_hash !== undefined && request.preview_hash !== hashPlans(changes)) {
    throw new AgentPreviewChanged("配置在预览后已改变。请重新预览，再确认写入。");
  }
  return applyPlans(options, changes);
}

function applyPlans(
  options: LocalAgentInstallerOptions,
  plans: Plan[],
): AgentInstallApplyResult {
  const home = resolve(options.home_dir ?? homedir());
  const stamp = backupTimestamp(options.now?.() ?? new Date());
  const summary = { succeeded: 0, unchanged: 0, failed: 0, backups_created: 0 };
  const applied: AppliedFileChange[] = plans.map(plan => {
    const { agent_id, agent_name, component, target_path, action } = plan;
    const base = { agent_id, agent_name, component, target_path, ...(plan.notice ? { notice: plan.notice } : {}) };
    if (action === "unchanged") {
      summary.unchanged++;
      return { ...base, action };
    }
    if (action === "error" || plan.content === undefined || plan.original_hash === undefined) {
      summary.failed++;
      return { ...base, action: "error", error: plan.error ?? "无法生成变更。" };
    }
    try {
      const backup = writeAgentFile(home, target_path, plan.original_hash, plan.content, stamp);
      if (backup) summary.backups_created++;
      summary.succeeded++;
      return { ...base, action, ...(backup ? { backup_path: backup } : {}) };
    } catch (error) {
      summary.failed++;
      return { ...base, action: "error", error: error instanceof AgentConfigError ? error.message : "无法写入配置，请检查文件权限。" };
    }
  });
  return { applied, summary };
}

/** Local CLI and desktop share the preference adapter. Feedback requires explicit opt-in. */
export function configurePreferenceClients(
  options: LocalAgentInstallerOptions,
  clients: PreferenceClient[],
  mode: "preview" | "apply" | "remove" = "preview",
  feedback = false,
): AppliedFileChange[] {
  const descriptors = buildDescriptors(resolve(options.home_dir ?? homedir()));
  const agents = [...new Set(clients)].map(client => {
    const desc = descriptors.find(item => preferenceClient(item.id) === client);
    if (!desc) throw new Error("未知客户端");
    return desc.id;
  });
  const plans = buildPlannedChanges(options, { agents, install_skill: false, install_mcp: true },
    mode === "remove" ? "remove" : feedback ? "feedback" : "read");
  for (const plan of plans) {
    if (plan.error) throw new AgentConfigError(plan.error);
    plan.agent_name = preferenceClient(plan.agent_id);
  }
  if (mode === "preview") return plans.map(({ agent_id, agent_name, component, target_path, action }) =>
    ({ agent_id, agent_name, component, target_path, action }));
  return applyPlans(options, plans).applied;
}
