import { isPromptHook, type PromptHook } from "@savalet/contracts/agent-clients";

export interface LocalLaunch { command: string; args: string[] }

export const hookConfigLocation: Record<PromptHook, string> = {
  workbuddy: "~/.workbuddy/settings.json",
  "codebuddy-shared": "~/.codebuddy/settings.json",
  qoder: "~/.qoder/settings.json",
  zcode: "~/.zcode/cli/config.json",
  cursor: "~/.cursor/hooks.json",
  windsurf: "~/.codeium/windsurf/hooks.json",
  kiro: "~/.kiro/hooks/savalet.json",
};

// Only display the host-provided launcher. Never interpolate a prompt, a
// user-supplied directory or dynamically evaluated placeholders in a command.
export function hookSnippet(id: PromptHook, launch?: LocalLaunch): string {
  if (!launch || !isPromptHook(id) || !launch.command || launch.args.length !== 1) return "";
  const args = [...launch.args, "--prompt-hook=" + id];
  const json = (value: object) => JSON.stringify(value, null, 2);
  if (id === "zcode") return json({
    hooks: { events: { UserPromptSubmit: [{ hooks: [{ type: "process", command: launch.command, args }] }] } },
  });
  const parts = [launch.command, ...args];
  if (parts.some(s => /[\u0000-\u001f"$%!\x60&|<>^]/u.test(s) || s.endsWith("\\"))) return "";
  const command = parts.map(s => '"' + s + '"').join(" ");
  if (id === "cursor") return json({ version: 1, hooks: { beforeSubmitPrompt: [{ command }] } });
  if (id === "windsurf") return json({ hooks: { pre_user_prompt: [{ command }] } });
  if (id === "kiro") return json({
    version: "v1", hooks: [{ name: "savalet", trigger: "UserPromptSubmit", action: { type: "command", command } }],
  });
  return json({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command }] }] } });
}
