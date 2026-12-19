import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DeploymentMode } from "@savalet/contracts";
import type { PluginHost, PluginStatus } from "@savalet/plugin-host";

interface OfficialPlugin {
  id: string;
  title: string;
  description: string;
  availability: "all" | "local_only" | "desktop_only";
  category: "knowledge" | "writing" | "agent" | "interop";
  defaultEnabled: boolean;
  security_boundary: string;
  planned?: boolean;
}

export const OFFICIAL_PLUGINS: readonly OfficialPlugin[] = [
  {
    id: "blog-public",
    title: "公开问答",
    description: "为网站提供基于公开资料的问答与图谱。停用后关闭匿名访问。",
    availability: "all",
    category: "knowledge",
    defaultEnabled: true,
    security_boundary: "只读已公开的资料，不能发布文章或公开私人笔记。",
  },
  {
    id: "local-notes",
    title: "本地文件写入",
    description: "新建或精确修订文本和代码，生成 Word、Excel 和 PowerPoint 文件。",
    availability: "local_only",
    category: "writing",
    defaultEnabled: true,
    security_boundary: "仅在可写目录内操作，默认逐次确认。本机主人可选择自动写入。修订自动备份，Office 文件仅可新建。不能删除文件。",
  },
  {
    id: "research-agent",
    title: "文档研读",
    description: "按章节阅读长文，标记待核对的观点，起草批注或修订。",
    availability: "all",
    category: "agent",
    defaultEnabled: false,
    security_boundary: "批注先存为草稿。仅可修订本机可写文件，默认确认差异，自动写入时也保留备份。",
  },
  {
    id: "desktop-companion",
    title: "桌面悬浮窗",
    description: "在其他应用旁快速提问、随手记，或拖入文件整理到知识库。",
    availability: "desktop_only",
    category: "interop",
    defaultEnabled: false,
    security_boundary: "拖入的文件只在本机解析，确认后才新建笔记。不会读取剪贴板或改动原件。",
  },
  {
    id: "harness-dock",
    title: "系统终端",
    description: "在同一栏切换对话与终端，选择目录后启动命令行或 CLI Agent。",
    availability: "desktop_only",
    category: "interop",
    defaultEnabled: false,
    security_boundary: "知侍不能向终端发送命令。切回对话时保留会话，停用插件会结束所有终端会话。",
  },
  {
    id: "desktop-verifier",
    title: "脚本验证",
    description: "在 Work 中核对脚本和命令，确认后运行 Python、Node 或项目测试。",
    availability: "desktop_only",
    category: "agent",
    defaultEnabled: false,
    security_boundary: "仅运行支持的验证命令，最长 30 秒。每次都需要你确认，包括自动写入模式。",
  },
];

type PluginSettingsPatch = { installed?: boolean; enabled?: boolean; settings?: Record<string, unknown> };
type PluginSettingsEntry = PluginSettingsPatch & { updated_at: string };

export interface PluginSettingsStore {
  get(id: string): PluginSettingsEntry | undefined;
  update(id: string, patch: PluginSettingsPatch): PluginSettingsEntry;
}

export interface AdminPluginView extends Omit<PluginStatus, "version"> {
  version: string | null;
  title: string;
  description: string;
  availability: OfficialPlugin["availability"];
  category: OfficialPlugin["category"];
  security_boundary: string;
  installed: boolean;
  reinstallable: boolean;
  planned: boolean;
  toggleable: boolean;
  settings: Record<string, unknown>;
}

export function findOfficialPlugin(id: string): OfficialPlugin | undefined {
  return OFFICIAL_PLUGINS.find((plugin) => plugin.id === id);
}

export function canEnablePlugin(plugin: OfficialPlugin, mode: DeploymentMode, desktopHost = false): boolean {
  if (plugin.planned) return false;
  if (plugin.availability === "desktop_only") return mode === "local" && desktopHost;
  return plugin.availability === "all" || mode === "local";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createPluginSettingsStore(options: {
  data_dir: string;
  storage_path?: string;
  now?: () => Date;
}): PluginSettingsStore {
  const path = options.storage_path ??
    (process.env.NODE_TEST_CONTEXT ? undefined : join(options.data_dir, "plugin-settings.json"));
  const now = options.now ?? (() => new Date());
  let entries: Record<string, PluginSettingsEntry> = {};
  if (path) {
    try {
      const contents: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (isRecord(contents)) {
        for (const { id } of OFFICIAL_PLUGINS) {
          const entry = contents[id];
          if (!isRecord(entry) || typeof entry.updated_at !== "string") continue;
          entries[id] = {
            ...(typeof entry.installed === "boolean" ? { installed: entry.installed } : {}),
            ...(typeof entry.enabled === "boolean" ? { enabled: entry.enabled } : {}),
            ...(isRecord(entry.settings) ? { settings: entry.settings } : {}),
            updated_at: entry.updated_at,
          };
        }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }

  return {
    get(id) {
      return findOfficialPlugin(id) ? structuredClone(entries[id]) : undefined;
    },
    update(id, patch) {
      if (!findOfficialPlugin(id)) throw new Error("PLUGIN_NOT_FOUND");
      const entry = { ...entries[id], ...structuredClone(patch), updated_at: now().toISOString() };
      const next = { ...entries, [id]: entry };
      if (path) {
        mkdirSync(dirname(path), { recursive: true });
        const temp = `${path}.${randomUUID()}.tmp`;
        try {
          writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
          renameSync(temp, path);
        } catch (error) {
          rmSync(temp, { force: true });
          throw error;
        }
      }
      entries = next;
      return structuredClone(entry);
    },
  };
}

export function listAdminPlugins(
  host: PluginHost,
  store: PluginSettingsStore,
  mode: DeploymentMode,
  desktopHost = false,
): AdminPluginView[] {
  const live = new Map(host.list().map((plugin) => [plugin.id, plugin]));
  return OFFICIAL_PLUGINS.filter(p => p.id !== "blog-public" || live.has(p.id) || host.canReinstall(p.id)).map((plugin) => {
    const { id, title, description, availability, category, security_boundary } = plugin;
    const eligible = canEnablePlugin(plugin, mode, desktopHost);
    const status = availability === "desktop_only" && !eligible ? undefined : live.get(id);
    return {
      id, title, description, availability, category, security_boundary,
      installed: status !== undefined,
      reinstallable: eligible && host.canReinstall(id),
      planned: plugin.planned ?? false,
      toggleable: status !== undefined && eligible,
      enabled: status?.enabled ?? false,
      version: status?.version ?? null,
      error: status?.error ?? null,
      tools: status?.tools ?? [],
      hooks: status?.enabled ? status.hooks : [],
      requires: status?.requires ?? [],
      settings: store.get(id)?.settings ?? {},
    };
  });
}
