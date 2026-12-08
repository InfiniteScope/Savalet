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
    title: "公开博客只读插件",
    description: "检索公开博客并读取原文证据。",
    availability: "all",
    category: "knowledge",
    defaultEnabled: true,
    security_boundary: "严格只读 · 仅限 blog-public",
  },
  {
    id: "local-notes",
    title: "本地受控笔记插件",
    description: "在授权的本地工作区创建笔记。",
    availability: "local_only",
    category: "writing",
    defaultEnabled: true,
    security_boundary: "逐次审批 · 零删除 · 仅可写区",
  },
  {
    id: "research-agent",
    title: "类 Pi 轻量研究 Agent",
    description: "按大纲取证、提出知识批注草稿，以及在本地预览并确认笔记修订。",
    availability: "all",
    category: "agent",
    defaultEnabled: false,
    security_boundary: "多步只读研读 · 写笔记需 Diff 审批 · 零 Shell",
  },
  {
    id: "harness-dock",
    title: "多 CLI Agent 终端坞",
    description: "在桌面端集中查看本地 CLI Agent 会话。",
    availability: "desktop_only",
    category: "interop",
    defaultEnabled: false,
    planned: true,
    security_boundary: "阶段二 Tauri 桌面端本地可选插件 · Web/服务器版物理禁用（零 Shell 红线）",
  },
];

type PluginSettingsPatch = { enabled?: boolean; settings?: Record<string, unknown> };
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
  planned: boolean;
  toggleable: boolean;
  settings: Record<string, unknown>;
}

export function findOfficialPlugin(id: string): OfficialPlugin | undefined {
  return OFFICIAL_PLUGINS.find((plugin) => plugin.id === id);
}

export function canEnablePlugin(plugin: OfficialPlugin, mode: DeploymentMode): boolean {
  return !plugin.planned && plugin.availability !== "desktop_only" &&
    (plugin.availability !== "local_only" || mode === "local");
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
): AdminPluginView[] {
  const live = new Map(host.list().map((plugin) => [plugin.id, plugin]));
  return OFFICIAL_PLUGINS.map((plugin) => {
    const { id, title, description, availability, category, security_boundary } = plugin;
    const status = availability === "desktop_only" ? undefined : live.get(id);
    return {
      id, title, description, availability, category, security_boundary,
      installed: status !== undefined,
      planned: plugin.planned ?? false,
      toggleable: status !== undefined && canEnablePlugin(plugin, mode),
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
