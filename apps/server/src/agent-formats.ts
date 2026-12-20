import { isDeepStrictEqual } from "node:util";
import { isAbsolute, relative } from "node:path";
import { ManualAgentConfig, AgentConfigError } from "./agent-files.ts";

export type Command = { command: string; args: string[] };
export type PreferenceClient = "opencode" | "dsh-headless" | "dsh-desktop";
export type PreferenceChange = "read" | "feedback" | "remove";
export type Edit = { content: string; preview: string; present: boolean; notice?: string };

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseAgentJson(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/, "")); }
  catch { throw new AgentConfigError("现有配置不是合法 JSON，已保留原件。"); }
  if (!object(parsed)) throw new AgentConfigError("原配置不是 JSON 对象，已保留原件。");
  return parsed;
}

export function jsonEdit(
  raw: string, config: Record<string, unknown>, preview: unknown, changed: boolean, present: boolean,
): Edit {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  return {
    present, preview: JSON.stringify(preview, null, 2),
    content: changed ? bom + JSON.stringify(config, null, 2).replace(/\n/g, eol) + eol : raw,
  };
}

export function editOpenCode(
  raw: string, spec: Command, preference?: PreferenceChange, alternate?: Command,
): Edit {
  const config = parseAgentJson(raw);
  if (config.mcp !== undefined && !object(config.mcp)) throw new AgentConfigError("OpenCode 的 mcp 配置格式不符，已保留。");
  const mcp = config.mcp ?? {};
  // Keep V1 installations usable. New configs and existing V2 trees use mcp.servers.
  const v2 = Object.hasOwn(mcp, "servers") || !Object.keys(mcp).length ||
    Object.keys(mcp).every(key => ["timeout", "disabled", "codemode", "protocol", "pool"].includes(key));
  const name = preference ? "prefs" : "savalet";
  if (v2 && (Object.hasOwn(mcp, name) || (mcp.servers !== undefined && !object(mcp.servers)))) {
    throw new AgentConfigError("OpenCode 的 MCP 配置存在冲突，请手动核对。");
  }
  const servers = v2 ? (object(mcp.servers) ? mcp.servers : {}) : mcp;
  const entry = (cmd: Command) => ({
    type: "local", command: [cmd.command, ...cmd.args],
    ...(v2 ? (preference ? { codemode: false } : {}) : { enabled: true }),
  });
  const present = Object.hasOwn(servers, name);
  const desired = entry(spec);
  const previous = servers[name];
  const current = isDeepStrictEqual(previous, desired);
  if (!preference && present && !current &&
      (!object(previous) || previous.type !== "local" || !Array.isArray(previous.command) ||
       previous.disabled === true || previous.enabled === false ||
       Object.keys(previous).some(key => !["command", "type", "enabled", "disabled"].includes(key)))) {
    throw new ManualAgentConfig("OpenCode 中已有自定义 savalet 服务，请手动合并。");
  }
  if (preference && present && !current &&
      !(alternate && isDeepStrictEqual(previous, entry(alternate)))) {
    throw new ManualAgentConfig("OpenCode 中已有不同的 prefs 配置，已保留。");
  }
  if (preference === "remove") {
    delete servers.prefs;
    return jsonEdit(raw, config, { remove: v2 ? "mcp.servers.prefs" : "mcp.prefs" }, present, present);
  }
  servers[name] = desired;
  if (v2) mcp.servers = servers;
  config.mcp = mcp;
  const preview = { [name]: desired };
  return jsonEdit(raw, config, { mcp: v2 ? { servers: preview } : preview }, !current, present);
}

function dshMcpLines(cmd: Command, prefs: boolean): string[] {
  return [
    "- insert:", "    - id: " + (prefs ? "mcp-savalet-preferences" : "mcp-savalet"),
    "      name: '@deepseek-ai/dsh-mcp-client'", "      config:",
    "        serverName: " + (prefs ? "prefs" : "savalet"), "        transport: stdio",
    "        command: " + JSON.stringify(cmd.command),
    "        args: " + JSON.stringify(cmd.args),
  ];
}

// DSH may pretty-print the JSON argv array inside an otherwise unchanged
// managed entry. Keep YAML keys, indentation, command and argument order strict.
// Never evaluate YAML or accept extra fields, comments, tags or nested entries.
function matchesDshEntry(raw: string, expected: string[]): boolean {
  const lines = raw.split(/\r?\n/).map(line => line.replace(/ +$/, "")).filter(Boolean);
  const args = "        args:";
  const last = expected.length - 1;
  if (!expected[last]!.startsWith(args)) return isDeepStrictEqual(lines, expected);
  if (!isDeepStrictEqual(lines.slice(0, last), expected.slice(0, last))) return false;
  const field = lines[last];
  if (!field || !(field === args || field.startsWith(args + " "))) return false;
  const continuation = lines.slice(last + 1);
  if (!continuation.every(line => /^ {9,}\S/.test(line))) return false;
  try {
    const argv: unknown = JSON.parse([field.slice(args.length), ...continuation].join("\n"));
    return Array.isArray(argv) && argv.every(value => typeof value === "string") &&
      JSON.stringify(argv) === expected[last]!.slice(args.length + 1);
  } catch { return false; }
}

export function editDsh(
  raw: string, options: { skillDir?: string; mcp?: Command; preference?: PreferenceChange; alternate?: Command },
): Edit {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  let content = raw.slice(bom.length);
  const preview: string[] = [];
  let present = false;
  const remove = options.preference === "remove";
  // Append bounded, separately owned list entries. Never parse or run !!js.
  function patch(label: string, body: string[], collision: RegExp, alternate?: string[]) {
    const start = "# Savalet " + label + " begin";
    const end = "# Savalet " + label + " end";
    const block = (lines: string[]) => [start, ...lines, end, ""].join(eol);
    const intended = block(body);
    const existing = content.includes(start) || content.includes(end);
    let rest = content;
    let previous = "";
    let current = false;
    if (existing) {
      const from = content.indexOf(start);
      const to = content.indexOf(end);
      const after = to + end.length;
      const newline = content.slice(after).match(/^(?:\r?\n|$)/)?.[0];
      const invalid = () => new AgentConfigError("DSH 的 Savalet 接入项已改动，已保留。");
      if (from < 0 || to <= from || content.lastIndexOf(start) !== from || content.lastIndexOf(end) !== to ||
          (from > 0 && content[from - 1] !== "\n") || content[to - 1] !== "\n" || newline === undefined ||
          !/^\r?\n/.test(content.slice(from + start.length))) throw invalid();
      const owned = content.slice(from + start.length, to);
      current = matchesDshEntry(owned, body);
      if (!current && !(alternate && matchesDshEntry(owned, alternate))) throw invalid();
      const next = after + newline.length;
      const suffix = content.slice(next);
      // A comment does not close a YAML mapping. Reject fields attached just
      // beyond the end marker, including when the managed entry is removed.
      const following = suffix.split(/\r?\n/).find(line => !/^\s*(?:#|$)/.test(line));
      if (following !== undefined && !/^- /.test(following)) throw invalid();
      previous = content.slice(from, next);
      rest = content.slice(0, from) + suffix;
    }
    const visible = rest.replace(/^\s*#.*$/gm, "").trim();
    if ((visible && visible !== "[]" && !visible.startsWith("- ")) || /^(?:---|\.\.\.)/m.test(rest) ||
        collision.test(visible)) {
      throw new AgentConfigError("DSH 补丁格式或命名冲突，已保留原配置。");
    }
    present ||= existing;
    if (remove) {
      if (existing) content = rest + (visible ? "" : "[]" + eol);
      preview.push("仅移除 Savalet 管理的 prefs 服务");
    } else {
      preview.push(intended);
      if (existing) {
        if (!current) content = content.replace(previous, () => intended);
      } else {
        const base = visible === "[]" ? content.replace(/^[ \t]*\[\][ \t]*(?=\r?$|#)\r?\n?/m, "") : content;
        content = base + (base && !base.endsWith("\n") ? eol : "") + intended;
      }
    }
  }
  // Never replace an unmanaged DSH skills list. Its paths can point at a
  // development checkout even when the currently running app is packaged.
  const skillDir = options.skillDir;
  let notice: string | undefined;
  const mounts = Array.from(content.matchAll(/^    customSkillDirs:[ \t]*\r?\n((?:      - [^\n]+(?:\n|$))+)/gm));
  const external = skillDir && !content.includes("# Savalet skill ") &&
    content.match(/^- id:[ \t]*['"]?skill-filesystem['"]?[ \t]*\r?$/gm)?.length === 1 && mounts.length === 1;
  if (external) {
    const paths = mounts[0]![1]!.trimEnd().split(/\r?\n/).map(line => {
      const item = line.slice(8).trim();
      try {
        const dir = item.startsWith('"') ? JSON.parse(item) : item.replace(/^'([^']+)'$/, "$1");
        return typeof dir === "string" && isAbsolute(dir) ? dir : null;
      } catch { return null; }
    });
    if (paths.some(dir => dir && relative(skillDir, dir) === "")) {
      present = true;
      preview.push("已有相同的技能目录，保留原配置。");
    } else if (options.mcp && paths.every(Boolean)) {
      notice = "已保留自定义技能目录，仅处理 MCP。";
    } else {
      throw new ManualAgentConfig("已有自定义技能目录，请手动合并技能。");
    }
  } else if (skillDir) {
    patch("skill", [
      "- id: skill-filesystem", "  config:", "    customSkillDirs:", "      - " + JSON.stringify(skillDir),
    ], /customSkillDirs\s*:|\bid:\s*['"]?skill-filesystem\b/);
  }
  if (options.mcp) {
    const prefs = !!options.preference;
    patch(prefs ? "preferences" : "MCP", dshMcpLines(options.mcp, prefs), prefs
      ? /mcp-savalet-preferences\b|serverName:\s*['"]?prefs\b/
      : /\bmcp-savalet(?![-\w])|serverName:\s*['"]?savalet\b/,
    prefs && options.alternate ? dshMcpLines(options.alternate, true) : undefined);
  }
  return { content: bom + content, preview: preview.join(eol), present, ...(notice ? { notice } : {}) };
}
