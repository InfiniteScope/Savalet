/**
 * User-level integration targets shared by the desktop UI, setup service and CLI.
 * Only the service resolves paths. A client can request an ID, never a filename.
 * Marvis imports a skill/MCP entry through its own UI and has no writable target.
 */
export const JSON_AGENT_CLIENTS = [
  ["workbuddy", "WorkBuddy", ".workbuddy", "mcp.json", ["workbuddy"]],
  ["codebuddy", "CodeBuddy CLI", ".codebuddy", ".mcp.json", ["codebuddy", "codebuddy-code"]],
  ["codebuddy-ide", "CodeBuddy IDE", ".codebuddy", "mcp.json", ["codebuddy-ide"]],
  ["qoder", "Qoder", ".qoder", "settings.json", ["qoder", "qodercli", "qoder-cli"]],
  ["zcode", "ZCode", ".zcode", "cli/config.json", ["zcode", "zcode-cli"]],
  ["copilot-cli", "GitHub Copilot CLI", ".copilot", "mcp-config.json", ["copilot"]],
  ["kiro", "Kiro", ".kiro", "settings/mcp.json", ["kiro", "kiro-cli"]],
  ["gemini-cli", "Gemini CLI", ".gemini", "settings.json", ["gemini"]],
  ["qwen-code", "Qwen Code", ".qwen", "settings.json", ["qwen"]],
  ["cursor", "Cursor", ".cursor", "mcp.json", ["cursor", "cursor-agent"]],
] as const;

export type JsonAgentId = (typeof JSON_AGENT_CLIENTS)[number][0];
export const LOCAL_AGENT_IDS = [
  "antigravity", "claude-code", "opencode", "codex", "kimi-code",
  ...JSON_AGENT_CLIENTS.map(client => client[0]), "deepseek-harness", "dsh-headless",
] as const;
export type LocalAgentId = typeof LOCAL_AGENT_IDS[number];
export type PreferenceChange = "read" | "feedback" | "remove";

// Keep the existing CLI names and the source labels of previous suggestions.
// This is an allow-list of labels only. It does not grant profile access.
export function preferenceClient(id: LocalAgentId) {
  return id === "deepseek-harness" ? "dsh-desktop" : id;
}
export type PreferenceClient = ReturnType<typeof preferenceClient>;
export const PREFERENCE_CLIENTS = LOCAL_AGENT_IDS.map(preferenceClient);
export function isPreferenceClient(id: unknown): id is PreferenceClient {
  return PREFERENCE_CLIENTS.some(client => client === id);
}

export function jsonAgentEntry(id: LocalAgentId, spec: object) {
  if (id === "copilot-cli") return { type: "url" in spec ? "http" : "local", ...spec, tools: ["*"] };
  if ("url" in spec) {
    if (id === "qwen-code" || id === "gemini-cli") {
      const { url, ...rest } = spec;
      return { httpUrl: url, ...rest };
    }
    if (id === "qoder" || id === "codebuddy") return { type: "http", ...spec };
    if (id === "codebuddy-ide") return { type: "streamableHttp", ...spec };
  }
  return spec;
}

export function jsonAgentSnippet(id: JsonAgentId, spec: object) {
  return id === "zcode"
    ? { mcp: { servers: { savalet: spec } } }
    : { mcpServers: { savalet: jsonAgentEntry(id, spec) } };
}

/** Local history consent is independent from MCP installation and tool access. */
export const HISTORY_SOURCES = {
  codex: "Codex", opencode: "OpenCode", dsh: "DSH", claude: "Claude Code",
  antigravity: "Antigravity", "antigravity-cli": "Antigravity CLI",
  "workbuddy-history": "WorkBuddy", "qoder-history": "Qoder",
  "gemini-cli": "Gemini CLI", "kimi-code": "Kimi Code", "qwen-code": "Qwen Code", "copilot-cli": "GitHub Copilot CLI",
  cline: "Cline CLI", "roo-code": "Roo Code CLI",
} as const;
export type HistorySource = keyof typeof HISTORY_SOURCES;
export const historySources = Object.keys(HISTORY_SOURCES) as HistorySource[];
export function isHistorySource(value: unknown): value is HistorySource {
  return typeof value === "string" && Object.hasOwn(HISTORY_SOURCES, value);
}

// Prompt hooks do not grant filesystem access or start directory watchers.
export const PROMPT_HOOKS = {
  // Both CodeBuddy surfaces read ~/.codebuddy/settings.json. One hook cannot distinguish them.
  workbuddy: "WorkBuddy", "codebuddy-shared": "CodeBuddy CLI / IDE",
  qoder: "Qoder", zcode: "ZCode", cursor: "Cursor", windsurf: "Windsurf",
  kiro: "Kiro CLI",
} as const;
export type PromptHook = keyof typeof PROMPT_HOOKS;
export type LearningClient = HistorySource | PromptHook;
export const learningClients: LearningClient[] = [...historySources, ...Object.keys(PROMPT_HOOKS) as PromptHook[]];
export function isPromptHook(value: unknown): value is PromptHook {
  return typeof value === "string" && Object.hasOwn(PROMPT_HOOKS, value);
}
export function isLearningClient(value: unknown): value is LearningClient {
  return isHistorySource(value) || isPromptHook(value);
}
