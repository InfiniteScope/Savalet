import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AgentConfigError, fingerprint, readAgentFile, writeAgentFile } from "./agent-files.ts";
import {
  editDsh, editOpenCode, jsonEdit, parseAgentJson,
  type Command, type Edit, type PreferenceChange, type PreferenceClient,
} from "./agent-formats.ts";
export type { PreferenceClient } from "./agent-formats.ts";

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

export type LocalAgentId =
  | "antigravity"
  | "claude-code"
  | "opencode"
  | "codex"
  | "kimi-code"
  | "deepseek-harness"
  | "dsh-headless";

export type AgentInstallComponentState = "installed" | "outdated" | "missing" | "invalid_config";
export type PlannedFileAction = "create" | "merge" | "update" | "unchanged" | "error";

export interface LocalAgentDescriptor {
  id: LocalAgentId;
  name: string;
  description: string;
  mcp_path: string;
  mcp_format: "json_mcpServers" | "json_opencode" | "toml_codex" | "dsh_patch";
  preference_client?: PreferenceClient;
  skill_path: string;
  detect_paths: string[];
}

export interface DetectedLocalAgent {
  id: LocalAgentId;
  name: string;
  description: string;
  detected: boolean;
  mcp_path: string;
  skill_path: string;
  mcp_status: AgentInstallComponentState;
  skill_status: AgentInstallComponentState;
  preferences_status?: AgentInstallComponentState;
  recommended_selected: boolean;
}

export interface AgentInstallRequest {
  agents: LocalAgentId[];
  install_skill: boolean;
  install_mcp: boolean;
  preferences?: "read" | "remove";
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
  /** 可选注入运行平台（默认 `process.platform`）。 */
  platform?: NodeJS.Platform;
  now?: () => Date;
}

export const SUPPORTED_LOCAL_AGENT_IDS: readonly LocalAgentId[] = [
  "antigravity",
  "claude-code",
  "opencode",
  "codex",
  "kimi-code",
  "deepseek-harness",
  "dsh-headless",
];

function buildDescriptors(homeDir: string): LocalAgentDescriptor[] {
  return [
    {
      id: "antigravity",
      name: "Antigravity",
      description: "Google Antigravity 全局 MCP 与 Skill（~/.gemini/config/）",
      mcp_path: join(homeDir, ".gemini", "config", "mcp_config.json"),
      mcp_format: "json_mcpServers",
      skill_path: join(homeDir, ".gemini", "config", "skills", "savalet-context", "SKILL.md"),
      detect_paths: [join(homeDir, ".gemini")],
    },
    {
      id: "claude-code",
      name: "Claude Code",
      description: "Anthropic Claude Code MCP（~/.claude.json）与全局 Skill（~/.claude/skills/）",
      mcp_path: join(homeDir, ".claude.json"),
      mcp_format: "json_mcpServers",
      skill_path: join(homeDir, ".claude", "skills", "savalet-context", "SKILL.md"),
      detect_paths: [join(homeDir, ".claude"), join(homeDir, ".claude.json")],
    },
    {
      id: "opencode",
      name: "OpenCode",
      description: "OpenCode 全局配置（~/.config/opencode/opencode.json）与 Skill",
      mcp_path: join(homeDir, ".config", "opencode", "opencode.json"),
      mcp_format: "json_opencode",
      preference_client: "opencode",
      skill_path: join(homeDir, ".config", "opencode", "skills", "savalet-context", "SKILL.md"),
      detect_paths: [join(homeDir, ".config", "opencode")],
    },
    {
      id: "codex",
      name: "Codex CLI",
      description: "OpenAI Codex CLI（~/.codex/config.toml）与全局 Skill",
      mcp_path: join(homeDir, ".codex", "config.toml"),
      mcp_format: "toml_codex",
      skill_path: join(homeDir, ".codex", "skills", "savalet-context", "SKILL.md"),
      detect_paths: [join(homeDir, ".codex")],
    },
    {
      id: "kimi-code",
      name: "Kimi Code",
      description: "Kimi Code / Kimi CLI（~/.kimi/mcp.json）与全局 Skill",
      mcp_path: join(homeDir, ".kimi", "mcp.json"),
      mcp_format: "json_mcpServers",
      skill_path: join(homeDir, ".kimi", "skills", "savalet-context", "SKILL.md"),
      detect_paths: [join(homeDir, ".kimi")],
    },
    ...(["desktop", "headless"] as const).map((profile): LocalAgentDescriptor => {
      const path = join(homeDir, ".dsh", "profiles", profile, "cordis.patch.yml");
      return {
        id: profile === "desktop" ? "deepseek-harness" : "dsh-headless",
        name: profile === "desktop" ? "DSH 桌面版" : "DSH Headless",
        description: `DeepSeek Harness · ${profile}`,
        mcp_path: path, mcp_format: "dsh_patch", preference_client: `dsh-${profile}`,
        skill_path: path, detect_paths: [path],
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
    `${cliCmd} brief "你的查询词" --domain open_source`,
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
    "description: 查询用户本地 Savalet 知识库（论文、笔记、代码）、获取长文档 L0/L1 章节大纲、按行切片精读，并提交受控知识批注与分域用户画像。",
    "---",
    "",
    "# Savalet 本地知识大脑协作技能",
    "",
    "优先使用以下零守护进程命令（支持常驻 IPC 与离线只读 SQLite 自动切换）：",
    "",
    examples,
    "",
    "如已挂载 Savalet MCP 工具，可按 `savalet_brief` → `savalet_get_outline` → `savalet_slice_evidence` → `savalet_propose_annotation` 顺序协作。",
    "",
  ].join("\n");
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildCodexTomlBlock(spec: { command: string; args: string[] }): string {
  const argsList = spec.args.map((a) => `"${escapeTomlString(a)}"`).join(", ");
  return [
    "[mcp_servers.savalet]",
    `command = "${escapeTomlString(spec.command)}"`,
    `args = [${argsList}]`,
  ].join("\n");
}

function mergeCodexToml(existing: string, block: string): { content: string; changed: boolean } {
  // Only replace simple command/args sections previously generated by the
  // installer. Custom permissions, environment and other client options belong
  // to the owner. Ambiguous TOML is left for the manual editor.
  const normalized = existing.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const sections = lines.map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => /^\[\s*["']?mcp_servers["']?\s*\.\s*["']?savalet\b/.test(line));
  if (!sections.length) {
    const separator = !normalized || normalized.endsWith("\n\n") ? "" : normalized.endsWith("\n") ? "\n" : "\n\n";
    return { content: normalized + separator + block + "\n", changed: true };
  }
  const first = sections[0]!;
  const old = lines.slice(first.index, first.index + 3);
  const rest = lines.slice(first.index + 3).find(line => line.trim());
  if (sections.length !== 1 || first.line !== "[mcp_servers.savalet]" ||
      !/^command = "[^\n]*"$/.test(old[1] ?? "") || !/^args = \[.*\]$/.test(old[2] ?? "") ||
      (rest && !rest.trim().startsWith("["))) {
    throw new AgentConfigError("Codex 中已有自定义 Savalet 配置，请手动合并。");
  }
  lines.splice(first.index, old.length, block);
  const content = lines.join("\n");
  return { content, changed: content !== normalized };
}
function mergeMcpConfig(desc: LocalAgentDescriptor, raw: string, spec: Command): Edit {
  if (desc.mcp_format === "toml_codex") {
    const block = buildCodexTomlBlock(spec);
    const present = /^\s*\[mcp_servers\.savalet\]\s*$/m.test(raw);
    const merged = mergeCodexToml(raw, block);
    return {
      content: merged.changed ? merged.content.replace(/\n/g, raw.includes("\r\n") ? "\r\n" : "\n") : raw,
      present, preview: block,
    };
  }
  if (desc.mcp_format === "json_opencode") return editOpenCode(raw, spec);
  if (desc.mcp_format === "dsh_patch") return editDsh(raw, { mcp: spec });
  const config = parseAgentJson(raw);
  if (config.mcpServers !== undefined &&
      (!config.mcpServers || Array.isArray(config.mcpServers) || typeof config.mcpServers !== "object")) {
    throw new AgentConfigError("原 mcpServers 不是对象，已保留原配置。");
  }
  const servers = (config.mcpServers ?? {}) as Record<string, unknown>;
  const present = Object.hasOwn(servers, "savalet");
  const changed = !isDeepStrictEqual(servers.savalet, spec);
  const previous = servers.savalet;
  if (present && changed && (!previous || typeof previous !== "object" ||
      !("command" in previous) || Object.keys(previous).some(key => key !== "command" && key !== "args"))) {
    throw new AgentConfigError("已有自定义 savalet 服务，请手动合并。");
  }
  config.mcpServers = { ...servers, savalet: spec };
  return jsonEdit(raw, config, { mcpServers: { savalet: spec } }, changed, present);
}

function preferenceEdit(desc: LocalAgentDescriptor, raw: string, spec: Command, change: PreferenceChange): Edit {
  if (!desc.preference_client) throw new AgentConfigError("此客户端暂不支持独立偏好服务。");
  const readOnly = { command: spec.command, args: [...spec.args, "--preferences-only"] };
  const withFeedback = { command: spec.command, args: [...spec.args, "--feedback-client=" + desc.preference_client] };
  const [desired, alternate] = change === "feedback" ? [withFeedback, readOnly] : [readOnly, withFeedback];
  return desc.mcp_format === "json_opencode"
    ? editOpenCode(raw, desired, change, alternate)
    : editDsh(raw, { mcp: desired, preference: change, alternate });
}

function state(raw: string | null, edit: (text: string) => Edit): AgentInstallComponentState {
  if (raw === null) return "missing";
  try {
    const next = edit(raw);
    if (!next.present) return "missing";
    return raw === next.content ? "installed" : "outdated";
  } catch { return "invalid_config"; }
}

function readConfig(home: string, desc: LocalAgentDescriptor) {
  if (desc.id === "opencode" && existsSync(desc.mcp_path + "c")) {
    throw new AgentConfigError("检测到 opencode.jsonc，请使用手动配置，避免多份配置冲突。");
  }
  return readAgentFile(home, desc.mcp_path);
}

function backupTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

export function detectLocalAgents(options: LocalAgentInstallerOptions): DetectedLocalAgent[] {
  const home = resolve(options.home_dir ?? homedir());
  const repo = resolve(options.repo_root);
  const spec = mcpStdioSpec(repo);
  const skill = renderInstalledSkillMarkdown(repo, options.platform ?? process.platform);
  return buildDescriptors(home).map(desc => {
    const detected = desc.detect_paths.some(p => existsSync(p));
    let skillStatus: AgentInstallComponentState = "invalid_config";
    let mcpStatus: AgentInstallComponentState = "invalid_config";
    let preferences: AgentInstallComponentState = "invalid_config";
    try {
      const raw = readConfig(home, desc);
      mcpStatus = state(raw, existing => mergeMcpConfig(desc, existing, spec));
      if (desc.preference_client) preferences = state(raw, existing => preferenceEdit(desc, existing, spec, "read"));
      if (desc.mcp_format === "dsh_patch") {
        skillStatus = state(raw, existing => editDsh(existing, { skillDir: join(repo, "skills") }));
      }
    } catch { /* Report an unreadable or linked file without exposing its contents. */ }
    if (desc.mcp_format !== "dsh_patch") {
      try {
        const raw = readAgentFile(home, desc.skill_path);
        skillStatus = raw === null ? "missing" : raw.replace(/\r\n/g, "\n") === skill ? "installed" : "outdated";
      } catch { /* Keep invalid_config. */ }
    }
    return {
      id: desc.id, name: desc.name, description: desc.description, detected, recommended_selected: detected,
      mcp_path: desc.mcp_path, skill_path: desc.skill_path, mcp_status: mcpStatus, skill_status: skillStatus,
      ...(desc.preference_client ? { preferences_status: preferences } : {}),
    };
  });
}

type Plan = PlannedFileChange & { original_hash?: string | null; content?: string };

function planFile(
  desc: LocalAgentDescriptor, target: string, component: PlannedFileChange["component"],
  read: () => string | null, makeEdit: (raw: string | null) => Edit,
): Plan {
  const base = { agent_id: desc.id, agent_name: desc.name, component, target_path: target };
  try {
    const raw = read();
    const edit = makeEdit(raw);
    const action = raw === null ? "create" :
      raw === edit.content ? "unchanged" : edit.present ? "update" : "merge";
    return {
      ...base, action, will_backup: raw !== null && action !== "unchanged",
      before_preview: "", after_preview: edit.preview,
      original_hash: fingerprint(raw), content: edit.content,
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
    if (preference || desc.mcp_format === "dsh_patch") {
      plans.push(planFile(desc, desc.mcp_path, preference ? "prefs" : "patch", read, raw => {
        if (raw === null) throw new AgentConfigError("请先启动对应的客户端，完成初次配置后重新扫描。");
        if (preference) return preferenceEdit(desc, raw, spec, preference);
        return editDsh(raw, {
          ...(request.install_skill ? { skillDir: join(repo, "skills") } : {}),
          ...(request.install_mcp ? { mcp: spec } : {}),
        });
      }));
      continue;
    }
    if (request.install_skill) {
      plans.push(planFile(desc, desc.skill_path, "skill", () => readAgentFile(home, desc.skill_path),
        raw => ({
          content: raw !== null && raw.replace(/\r\n/g, "\n") === skill ? raw : skill,
          present: raw !== null, preview: "savalet-context · 本地知识检索、偏好与批注操作说明",
        })));
    }
    if (request.install_mcp) {
      plans.push(planFile(desc, desc.mcp_path, "mcp", read, raw => mergeMcpConfig(desc, raw ?? "", spec)));
    }
  }
  return plans;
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
    const base = { agent_id, agent_name, component, target_path };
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

/** Local CLI and desktop share the same preference adapter. Only the CLI can opt into feedback. */
export function configurePreferenceClients(
  options: LocalAgentInstallerOptions,
  clients: PreferenceClient[],
  mode: "preview" | "apply" | "remove" = "preview",
  feedback = false,
): AppliedFileChange[] {
  const descriptors = buildDescriptors(resolve(options.home_dir ?? homedir()));
  const agents = [...new Set(clients)].map(client => {
    const desc = descriptors.find(item => item.preference_client === client);
    if (!desc) throw new Error("未知客户端");
    return desc.id;
  });
  const plans = buildPlannedChanges(options, { agents, install_skill: false, install_mcp: true },
    mode === "remove" ? "remove" : feedback ? "feedback" : "read");
  for (const plan of plans) {
    if (plan.error) throw new AgentConfigError(plan.error);
    plan.agent_name = descriptors.find(item => item.id === plan.agent_id)!.preference_client!;
  }
  if (mode === "preview") return plans.map(({ agent_id, agent_name, component, target_path, action }) =>
    ({ agent_id, agent_name, component, target_path, action }));
  return applyPlans(options, plans).applied;
}
