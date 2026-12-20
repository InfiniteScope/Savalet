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
export type LocalAgentId = JsonAgentId | "codex" | "claude-code" | "opencode" | "kimi-code" |
  "antigravity" | "deepseek-harness" | "dsh-headless";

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
