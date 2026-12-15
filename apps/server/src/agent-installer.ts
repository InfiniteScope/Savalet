import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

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
  | "deepseek-harness";

export type AgentInstallComponentState = "installed" | "outdated" | "missing" | "invalid_config";
export type PlannedFileAction = "create" | "merge" | "update" | "unchanged" | "error";

export interface LocalAgentDescriptor {
  id: LocalAgentId;
  name: string;
  description: string;
  mcp_path: string;
  mcp_format: "json_mcpServers" | "json_opencode" | "toml_codex";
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
  recommended_selected: boolean;
}

export interface AgentInstallRequest {
  agents: LocalAgentId[];
  install_skill: boolean;
  install_mcp: boolean;
}

export interface PlannedFileChange {
  agent_id: LocalAgentId;
  agent_name: string;
  component: "skill" | "mcp";
  target_path: string;
  action: PlannedFileAction;
  will_backup: boolean;
  before_preview: string;
  after_preview: string;
  error?: string;
}

export interface AgentInstallPreview {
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
  component: "skill" | "mcp";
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
  /** Savalet 仓库根目录（用于定位 `bin/savalet-mcp.cmd`、`bin/savalet.cmd` 与 `skills/savalet-context/SKILL.md`）。 */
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
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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
    {
      id: "deepseek-harness",
      name: "DeepSeek Harness",
      description: "DeepSeek Harness（~/.deepseek-harness/mcp.json）与全局 Skill",
      mcp_path: join(homeDir, ".deepseek-harness", "mcp.json"),
      mcp_format: "json_mcpServers",
      skill_path: join(homeDir, ".deepseek-harness", "skills", "savalet-context", "SKILL.md"),
      detect_paths: [join(homeDir, ".deepseek-harness")],
    },
  ];
}

function mcpStdioSpec(
  repoRoot: string,
  platform: NodeJS.Platform,
): { command: string; args: string[] } {
  if (platform === "win32") {
    return {
      command: join(repoRoot, "bin", "savalet-mcp.cmd"),
      args: [],
    };
  }
  return {
    command: "node",
    args: [join(repoRoot, "apps", "mcp-server", "src", "main.ts")],
  };
}

function cliCommandHint(repoRoot: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return join(repoRoot, "bin", "savalet.cmd");
  }
  return `node ${join(repoRoot, "apps", "cli", "src", "main.ts")}`;
}

export function renderInstalledSkillMarkdown(
  repoRoot: string,
  platform: NodeJS.Platform,
): string {
  const sourceSkillPath = join(repoRoot, "skills", "savalet-context", "SKILL.md");
  const cliCmd = cliCommandHint(repoRoot, platform);
  if (existsSync(sourceSkillPath)) {
    try {
      const raw = readFileSync(sourceSkillPath, "utf8").replace(/\r\n/g, "\n").trimEnd();
      if (raw.includes(cliCmd)) return `${raw}\n`;
      return `${raw}\n\n## 本机直连绝对路径（由 Savalet 一键向导自动写入）\n\n\`\`\`bash\n"${cliCmd}" brief "<查询词>" --domain open_source\n"${cliCmd}" outline <doc_id>\n"${cliCmd}" slice <doc_id> --start 1 --end 80\n"${cliCmd}" annotate <doc_id> --title "<要点>" --body "<结论>" --kind insight\n\`\`\`\n`;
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
    "```bash",
    `"${cliCmd}" brief "<查询词>" --domain open_source`,
    `"${cliCmd}" outline <doc_id>`,
    `"${cliCmd}" slice <doc_id> --start 1 --end 80`,
    `"${cliCmd}" annotate <doc_id> --title "<要点>" --body "<结论>" --kind pitfall`,
    "```",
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
  const normalized = existing.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  let startIdx = -1;
  let endIdx = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (startIdx < 0) {
      if (trimmed === "[mcp_servers.savalet]") {
        startIdx = i;
      }
    } else if (/^\[[^\]]+\]/.test(trimmed)) {
      endIdx = i;
      break;
    }
  }

  let next: string;
  if (startIdx >= 0) {
    const before = lines.slice(0, startIdx).join("\n").trimEnd();
    const after = lines.slice(endIdx).join("\n").trimStart();
    const parts = [before, block, after].filter((p) => p.length > 0);
    next = `${parts.join("\n\n")}\n`;
  } else {
    const base = normalized.trimEnd();
    next = base.length > 0 ? `${base}\n\n${block}\n` : `${block}\n`;
  }

  return { content: next, changed: next !== (normalized.endsWith("\n") ? normalized : `${normalized}\n`) };
}

function mergeMcpConfig(
  descriptor: LocalAgentDescriptor,
  existingRaw: string | null,
  spec: { command: string; args: string[] },
): { ok: true; content: string; action: PlannedFileAction; before: string } | { ok: false; error: string; before: string } {
  const before = existingRaw ?? "";
  if (descriptor.mcp_format === "toml_codex") {
    const block = buildCodexTomlBlock(spec);
    if (existingRaw === null) {
      return { ok: true, content: `${block}\n`, action: "create", before: "" };
    }
    const merged = mergeCodexToml(existingRaw, block);
    return {
      ok: true,
      content: merged.content,
      action: merged.changed ? "merge" : "unchanged",
      before,
    };
  }

  let parsed: Record<string, unknown> = {};
  if (existingRaw !== null && existingRaw.trim().length > 0) {
    try {
      const rawObj: unknown = JSON.parse(existingRaw.replace(/^\uFEFF/, ""));
      if (!isRecord(rawObj)) {
        return { ok: false, error: "现有配置文件根节点不是 JSON 对象，已跳过以免覆盖。", before };
      }
      parsed = rawObj;
    } catch {
      return { ok: false, error: "现有配置文件不是合法 JSON，已拒绝覆写以保护原配置。", before };
    }
  }

  const next = structuredClone(parsed);
  if (descriptor.mcp_format === "json_opencode") {
    const existingMcp = isRecord(next.mcp) ? { ...next.mcp } : {};
    const desiredEntry = {
      type: "local",
      command: [spec.command, ...spec.args],
      enabled: true,
    };
    const same = JSON.stringify(existingMcp.savalet) === JSON.stringify(desiredEntry);
    existingMcp.savalet = desiredEntry;
    next.mcp = existingMcp;
    const content = `${JSON.stringify(next, null, 2)}\n`;
    return {
      ok: true,
      content,
      action: existingRaw === null ? "create" : same ? "unchanged" : "merge",
      before,
    };
  }

  // Standard `mcpServers.savalet` (Antigravity, Claude Code, Kimi Code, DeepSeek Harness)
  const existingServers = isRecord(next.mcpServers) ? { ...next.mcpServers } : {};
  const desiredEntry = {
    command: spec.command,
    args: spec.args,
  };
  const same = JSON.stringify(existingServers.savalet) === JSON.stringify(desiredEntry);
  existingServers.savalet = desiredEntry;
  next.mcpServers = existingServers;
  const content = `${JSON.stringify(next, null, 2)}\n`;
  return {
    ok: true,
    content,
    action: existingRaw === null ? "create" : same ? "unchanged" : "merge",
    before,
  };
}

function inspectMcpStatus(
  descriptor: LocalAgentDescriptor,
  spec: { command: string; args: string[] },
): AgentInstallComponentState {
  if (!existsSync(descriptor.mcp_path)) return "missing";
  let raw = "";
  try {
    raw = readFileSync(descriptor.mcp_path, "utf8");
  } catch {
    return "invalid_config";
  }

  if (descriptor.mcp_format === "toml_codex") {
    if (!raw.includes("[mcp_servers.savalet]")) return "missing";
    const expected = buildCodexTomlBlock(spec);
    return raw.replace(/\r\n/g, "\n").includes(expected) ? "installed" : "outdated";
  }

  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!isRecord(parsed)) return "invalid_config";
    if (descriptor.mcp_format === "json_opencode") {
      const mcp = isRecord(parsed.mcp) ? parsed.mcp : null;
      const entry = mcp && isRecord(mcp.savalet) ? mcp.savalet : null;
      if (!entry) return "missing";
      const desired = { type: "local", command: [spec.command, ...spec.args], enabled: true };
      return JSON.stringify(entry) === JSON.stringify(desired) ? "installed" : "outdated";
    }
    const servers = isRecord(parsed.mcpServers) ? parsed.mcpServers : null;
    const entry = servers && isRecord(servers.savalet) ? servers.savalet : null;
    if (!entry) return "missing";
    const desired = { command: spec.command, args: spec.args };
    return JSON.stringify(entry) === JSON.stringify(desired) ? "installed" : "outdated";
  } catch {
    return "invalid_config";
  }
}

function inspectSkillStatus(skillPath: string, desiredContent: string): AgentInstallComponentState {
  if (!existsSync(skillPath)) return "missing";
  try {
    const current = readFileSync(skillPath, "utf8").replace(/\r\n/g, "\n");
    return current === desiredContent.replace(/\r\n/g, "\n") ? "installed" : "outdated";
  } catch {
    return "invalid_config";
  }
}

function clipPreview(text: string, maxChars = 1600): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…[已截断，共 ${text.length} 字符]`;
}

function backupTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

export function detectLocalAgents(options: LocalAgentInstallerOptions): DetectedLocalAgent[] {
  const homeDir = resolve(options.home_dir ?? homedir());
  const repoRoot = resolve(options.repo_root);
  const platform = options.platform ?? process.platform;
  const spec = mcpStdioSpec(repoRoot, platform);
  const skillContent = renderInstalledSkillMarkdown(repoRoot, platform);
  const descriptors = buildDescriptors(homeDir);

  return descriptors.map((desc) => {
    const detected = desc.detect_paths.some((p) => existsSync(p));
    const mcpStatus = inspectMcpStatus(desc, spec);
    const skillStatus = inspectSkillStatus(desc.skill_path, skillContent);
    return {
      id: desc.id,
      name: desc.name,
      description: desc.description,
      detected,
      mcp_path: desc.mcp_path,
      skill_path: desc.skill_path,
      mcp_status: mcpStatus,
      skill_status: skillStatus,
      recommended_selected: detected,
    };
  });
}

function buildPlannedChanges(
  options: LocalAgentInstallerOptions,
  request: AgentInstallRequest,
): Array<PlannedFileChange & { full_after_content?: string }> {
  const homeDir = resolve(options.home_dir ?? homedir());
  const repoRoot = resolve(options.repo_root);
  const platform = options.platform ?? process.platform;
  const spec = mcpStdioSpec(repoRoot, platform);
  const skillContent = renderInstalledSkillMarkdown(repoRoot, platform);
  const descriptorsById = new Map(buildDescriptors(homeDir).map((d) => [d.id, d]));

  const requestedIds = [
    ...new Set(
      (Array.isArray(request.agents) ? request.agents : []).filter((id): id is LocalAgentId =>
        descriptorsById.has(id),
      ),
    ),
  ];

  const plans: Array<PlannedFileChange & { full_after_content?: string }> = [];

  for (const agentId of requestedIds) {
    const desc = descriptorsById.get(agentId)!;

    if (request.install_skill) {
      const exists = existsSync(desc.skill_path);
      const before = exists ? readFileSync(desc.skill_path, "utf8").replace(/\r\n/g, "\n") : "";
      const action: PlannedFileAction = !exists
        ? "create"
        : before === skillContent
          ? "unchanged"
          : "update";
      plans.push({
        agent_id: desc.id,
        agent_name: desc.name,
        component: "skill",
        target_path: desc.skill_path,
        action,
        will_backup: exists && action !== "unchanged",
        before_preview: clipPreview(before),
        after_preview: clipPreview(skillContent),
        full_after_content: skillContent,
      });
    }

    if (request.install_mcp) {
      const exists = existsSync(desc.mcp_path);
      const existingRaw = exists ? readFileSync(desc.mcp_path, "utf8") : null;
      const merged = mergeMcpConfig(desc, existingRaw, spec);
      if (!merged.ok) {
        plans.push({
          agent_id: desc.id,
          agent_name: desc.name,
          component: "mcp",
          target_path: desc.mcp_path,
          action: "error",
          will_backup: false,
          before_preview: clipPreview(merged.before),
          after_preview: "",
          error: merged.error,
        });
      } else {
        plans.push({
          agent_id: desc.id,
          agent_name: desc.name,
          component: "mcp",
          target_path: desc.mcp_path,
          action: merged.action,
          will_backup: exists && merged.action !== "unchanged",
          before_preview: clipPreview(merged.before),
          after_preview: clipPreview(merged.content),
          full_after_content: merged.content,
        });
      }
    }
  }

  return plans;
}

export function previewLocalAgentInstall(
  options: LocalAgentInstallerOptions,
  request: AgentInstallRequest,
): AgentInstallPreview {
  const internalPlans = buildPlannedChanges(options, request);
  const plans: PlannedFileChange[] = internalPlans.map(({ full_after_content: _ignored, ...rest }) => rest);

  return {
    plans,
    summary: {
      total_files: plans.length,
      create_count: plans.filter((p) => p.action === "create").length,
      merge_count: plans.filter((p) => p.action === "merge").length,
      update_count: plans.filter((p) => p.action === "update").length,
      unchanged_count: plans.filter((p) => p.action === "unchanged").length,
      error_count: plans.filter((p) => p.action === "error").length,
    },
  };
}

export function applyLocalAgentInstall(
  options: LocalAgentInstallerOptions,
  request: AgentInstallRequest,
): AgentInstallApplyResult {
  return applyPlans(options, buildPlannedChanges(options, request));
}

function applyPlans(
  options: LocalAgentInstallerOptions,
  internalPlans: Array<PlannedFileChange & { full_after_content?: string }>,
): AgentInstallApplyResult {
  const clock = options.now ?? (() => new Date());
  const stamp = backupTimestamp(clock());

  const applied: AppliedFileChange[] = [];
  let succeeded = 0;
  let unchanged = 0;
  let failed = 0;
  let backupsCreated = 0;

  for (const plan of internalPlans) {
    if (plan.action === "error") {
      failed += 1;
      applied.push({
        agent_id: plan.agent_id,
        agent_name: plan.agent_name,
        component: plan.component,
        target_path: plan.target_path,
        action: "error",
        ...(plan.error ? { error: plan.error } : {}),
      });
      continue;
    }

    if (plan.action === "unchanged") {
      unchanged += 1;
      applied.push({
        agent_id: plan.agent_id,
        agent_name: plan.agent_name,
        component: plan.component,
        target_path: plan.target_path,
        action: "unchanged",
      });
      continue;
    }

    try {
      mkdirSync(dirname(plan.target_path), { recursive: true });
      let backupPath: string | undefined;
      if (plan.will_backup && existsSync(plan.target_path)) {
        backupPath = `${plan.target_path}.savalet-bak.${stamp}`;
        if (existsSync(backupPath)) backupPath += "." + process.hrtime.bigint();
        copyFileSync(plan.target_path, backupPath);
        backupsCreated += 1;
      }

      const tmp = `${plan.target_path}.savalet-tmp.${process.pid}.${Date.now()}`;
      writeFileSync(tmp, plan.full_after_content ?? "", "utf8");
      renameSync(tmp, plan.target_path);

      succeeded += 1;
      applied.push({
        agent_id: plan.agent_id,
        agent_name: plan.agent_name,
        component: plan.component,
        target_path: plan.target_path,
        action: plan.action,
        ...(backupPath ? { backup_path: backupPath } : {}),
      });
    } catch (error) {
      failed += 1;
      applied.push({
        agent_id: plan.agent_id,
        agent_name: plan.agent_name,
        component: plan.component,
        target_path: plan.target_path,
        action: "error",
        error: error instanceof Error ? error.message : "写入配置文件失败",
      });
    }
  }

  return {
    applied,
    summary: {
      succeeded,
      unchanged,
      failed,
      backups_created: backupsCreated,
    },
  };
}

export type PreferenceClient = "opencode" | "dsh-headless" | "dsh-desktop";

/** 本地命令专用。只给已有客户端添加偏好服务，不改变其他 MCP、模型、权限或插件。 */
export function configurePreferenceClients(
  options: LocalAgentInstallerOptions,
  clients: PreferenceClient[],
  mode: "preview" | "apply" | "remove" = "preview",
  feedback = false,
): AppliedFileChange[] {
  const home = options.home_dir ?? homedir();
  const entry = resolve(options.repo_root, "apps/mcp-server/src/main.ts");

  const plans = [...new Set(clients)].map(client => {
    const oc = client === "opencode";
    const readOnly = [process.execPath, entry, "--preferences-only"];
    const withFeedback = [process.execPath, entry, "--feedback-client=" + client];
    const command = feedback ? withFeedback : readOnly;
    const alternate = feedback ? readOnly : withFeedback;
    if (!oc && client !== "dsh-headless" && client !== "dsh-desktop") throw new Error("未知客户端");
    const file = oc ? join(home, ".config/opencode/opencode.json")
      : join(home, ".dsh/profiles", client === "dsh-headless" ? "headless" : "desktop", "cordis.patch.yml");
    const raw = readFileSync(file, "utf8");
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    let next = raw;
    if (oc) {
      let data: unknown;
      try { data = JSON.parse(raw); } catch { throw new Error("请检查 opencode.json 格式"); }
      if (!isRecord(data) || (data.mcp !== undefined && !isRecord(data.mcp))) throw new Error("OpenCode 配置格式不符");
      const mcp = isRecord(data.mcp) ? data.mcp : {};
      const desired = { type: "local", command, enabled: true };
      const isCurrent = JSON.stringify(mcp.prefs) === JSON.stringify(desired);
      const isAlternate = JSON.stringify(mcp.prefs) === JSON.stringify({ ...desired, command: alternate });
      if (Object.hasOwn(mcp, "prefs") && !isCurrent && !isAlternate) {
        throw new Error("OpenCode 中已有不同的 prefs 配置，已保留");
      }
      if (mode === "remove" ? Object.hasOwn(mcp, "prefs") : !isCurrent) {
        if (mode === "remove") delete mcp.prefs;
        else mcp.prefs = desired;
        data.mcp = mcp;
        next = JSON.stringify(data, null, 2).replace(/\n/g, eol) + eol;
      }
    } else {
      const begin = "# Savalet preferences begin";
      const renderBlock = (args: string[]) => [
        begin, "- insert:", "    - id: mcp-savalet-preferences",
        "      name: '@deepseek-ai/dsh-mcp-client'", "      config:",
        "        serverName: prefs", "        transport: stdio",
        "        command: " + JSON.stringify(command[0]),
        "        args: " + JSON.stringify(args.slice(1)),
        "# Savalet preferences end", "",
      ].join(eol);
      const block = renderBlock(command);
      if (raw.includes(begin)) {
        const previous = raw.includes(block) ? block : renderBlock(alternate);
        if (!raw.includes(previous)) throw new Error(client + " 的 Savalet 接入项已改动，已保留");
        next = raw.replace(previous, block);
        if (mode === "remove") {
          next = raw.replace(previous, "");
          if (!next.replace(/^\s*#.*$/gm, "").trim()) next += "[]" + eol;
        }
      } else if (mode !== "remove") {
        const body = raw.replace(/^\s*#.*$/gm, "").trim();
        if ((body && body !== "[]" && !body.startsWith("- ")) ||
            /mcp-savalet-preferences|serverName:\s*['"]?prefs\b|^(?:---|\.\.\.)/m.test(raw)) {
          throw new Error(client + " 的补丁格式或命名冲突，已保留");
        }
        const base = body === "[]" ? raw.replace(/^\[\][ \t]*\r?\n?/m, "") : raw;
        next = base + (base && !base.endsWith("\n") ? eol : "") + block;
      }
    }
    return {
      agent_id: (oc ? "opencode" : "deepseek-harness") as LocalAgentId,
      agent_name: client, component: "mcp" as const, target_path: file,
      action: (next === raw ? "unchanged" : "merge") as PlannedFileAction,
      will_backup: next !== raw, before_preview: "", after_preview: "", full_after_content: next,
    };
  });
  if (mode === "preview") return plans.map(({ agent_id, agent_name, component, target_path, action }) =>
    ({ agent_id, agent_name, component, target_path, action }));
  return applyPlans(options, plans).applied;
}
