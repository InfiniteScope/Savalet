import { isDeepStrictEqual } from "node:util";
import { isAbsolute, relative } from "node:path";
import { applyEdits, modify, parse, visit, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { jsonAgentEntry, type LocalAgentId, type PreferenceChange } from "@savalet/contracts/agent-clients";
import { ManualAgentConfig, AgentConfigError } from "./agent-files.ts";

export type Command = { command: string; args: string[] };
export type Edit = { content: string; preview: string; present: boolean; notice?: string };

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function jsonDocument(raw: string, jsonc: boolean) {
  const errors: ParseError[] = [];
  const options = { allowTrailingComma: jsonc, disallowComments: !jsonc };
  const data: unknown = parse(raw, errors, options);
  if (errors.length || !object(data)) throw new AgentConfigError("现有配置不是合法 JSON 对象，已保留原件。");
  // Duplicate keys are ambiguous: the parser and a client may choose different entries.
  const keys: Set<string>[] = [];
  const comments: string[] = [];
  visit(raw, {
    onObjectBegin: () => { keys.push(new Set()); },
    onObjectEnd: () => { keys.pop(); },
    onObjectProperty(key) {
      const scope = keys.at(-1)!;
      if (scope.has(key) || key === "__proto__") throw new ManualAgentConfig("配置键有歧义，请手动合并。");
      scope.add(key);
    },
    onComment: (start, length) => { comments.push(raw.slice(start, start + length)); },
  }, options);
  return { data, comments };
}

function objectField(data: Record<string, unknown>, key: string) {
  const value = data[key];
  if (value === undefined) return {};
  if (!object(value)) throw new AgentConfigError(key + " 应为对象，已保留原配置。");
  return value;
}

export function hasZcodeServers(raw: string | null) {
  if (!raw?.trim()) return false;
  const { data } = jsonDocument(raw.replace(/^\uFEFF/, ""), false);
  return Object.keys(objectField(objectField(data, "mcp"), "servers")).length > 0;
}

export function editJsonMcp(
  id: LocalAgentId, raw: string, spec: Command,
  options: { preference?: PreferenceChange; alternate?: Command; disconnect?: boolean; jsonc?: boolean } = {},
): Edit {
  const name = options.preference ? "prefs" : "savalet";
  const remove = options.disconnect || options.preference === "remove";
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = raw.trim() ? raw.slice(bom.length) : "{}\n";
  const jsonc = !!options.jsonc;
  const { data, comments } = jsonDocument(source, jsonc);
  let path: string[] = ["mcpServers"];
  let entry = (cmd: Command) => jsonAgentEntry(id, cmd);
  if (id === "zcode") path = ["mcp", "servers"];
  if (id === "opencode") {
    const mcp = objectField(data, "mcp");
    // Keep V1 configurations usable. New installs use the V2 server map.
    const v2 = Object.hasOwn(mcp, "servers") ||
      Object.keys(mcp).every(key => ["timeout", "disabled", "codemode", "protocol", "pool"].includes(key));
    if (v2 && Object.hasOwn(mcp, name)) throw new ManualAgentConfig("OpenCode 有两种 MCP 配置，请手动核对。");
    path = v2 ? ["mcp", "servers"] : ["mcp"];
    entry = cmd => ({
      type: "local", command: [cmd.command, ...cmd.args],
      ...(v2 ? (options.preference ? { codemode: false } : {}) : { enabled: true }),
    });
  }
  let servers = data;
  for (const key of path) servers = objectField(servers, key);
  const present = Object.hasOwn(servers, name);
  const desired = entry(spec);
  const current = isDeepStrictEqual(servers[name], desired);
  if (present && !current && !(options.alternate && isDeepStrictEqual(servers[name], entry(options.alternate)))) {
    throw new ManualAgentConfig("同名 " + name + " 服务配置不同，已保留，请手动合并。");
  }
  const location = [...path, name];
  const preview = JSON.stringify(remove ? { remove: location.join(".") } :
    location.reduceRight<object>((value, key) => ({ [key]: value }), desired), null, 2);
  if (remove ? !present : current) return { content: raw, preview, present };
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const next = applyEdits(source, modify(source, location, remove ? undefined : desired, {
    formattingOptions: { tabSize: 2, insertSpaces: true, eol },
  }));
  // Splice only the requested property. Preserve comments, large numeric literals
  // and unrelated options including any credentials. Never show them in previews.
  const checked = jsonDocument(next, jsonc);
  let expected = data;
  for (const key of path) {
    const child = objectField(expected, key);
    expected[key] = child;
    expected = child;
  }
  if (remove) delete expected[name];
  else expected[name] = desired;
  if (!isDeepStrictEqual(data, checked.data) || !isDeepStrictEqual(comments, checked.comments)) {
    throw new ManualAgentConfig("无法无损合并配置，请手动处理。");
  }
  return { content: bom + next, preview, present };
}

export function editCodexToml(raw: string, spec: Command, preferences: boolean, remove: boolean, alternate?: Command): Edit {
  const name = preferences ? "prefs" : "savalet";
  const section = "[mcp_servers." + name + "]";
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const render = (cmd: Command) => [section, "command = " + JSON.stringify(cmd.command),
    "args = " + JSON.stringify(cmd.args)].join(eol);
  const block = render(spec);
  const parseTable = (source: string) => {
    try { return parseToml(source.replace(/^\uFEFF/, "")); }
    catch { throw new AgentConfigError("Codex 配置无法解析为 TOML，已保留原件。"); }
  };
  // Compare parsed tables on both sides, including on Node 22 where the
  // deep equality helper cannot ignore the table's null prototype.
  const before: Record<string, unknown> = parseTable(raw);
  const servers = before.mcp_servers === undefined
    ? Object.create(null) as Record<string, unknown> : objectField(before, "mcp_servers");
  const desired = objectField(parseTable(block), "mcp_servers")[name];
  const present = Object.hasOwn(servers, name);
  const switching = present && !isDeepStrictEqual(servers[name], desired);
  let managed = block;
  if (switching) {
    if (!preferences || !alternate ||
        !isDeepStrictEqual(servers[name], objectField(parseTable(render(alternate)), "mcp_servers")[name])) {
      throw new ManualAgentConfig("Codex 中已有自定义 " + name + " 服务，请手动合并。");
    }
    managed = render(alternate);
  }
  const preview = remove ? "移除 " + section : block;
  if (present !== remove && !switching) return { content: raw, preview, present };
  let content: string;
  if (remove || switching) {
    // Change only an exact generated section, never user comments or other tables.
    const index = raw.indexOf(managed);
    const rest = raw.slice(index + managed.length);
    if (index < 0 || (index > 0 && raw[index - 1] !== "\n") || (rest && !rest.startsWith(eol))) {
      throw new ManualAgentConfig("Codex 配置已被编辑，请手动移除该服务。");
    }
    content = raw.slice(0, index) + (remove ? rest.slice(eol.length) : block + rest);
    if (remove) delete servers[name];
    else servers[name] = desired;
  } else {
    const separator = !raw || raw.endsWith(eol + eol) ? "" : raw.endsWith(eol) ? eol : eol + eol;
    content = raw + separator + block + eol;
    servers[name] = desired;
    before.mcp_servers = servers;
  }
  const after = parseTable(content);
  if (remove && Object.keys(servers).length === 0 && !Object.hasOwn(after, "mcp_servers")) {
    delete before.mcp_servers;
  }
  if (!isDeepStrictEqual(after, before)) {
    throw new ManualAgentConfig("无法单独修改 Codex 服务，请手动处理。");
  }
  return { content, preview, present };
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
  raw: string, options: { skillDir?: string; mcp?: Command; preference?: PreferenceChange; alternate?: Command; disconnect?: boolean },
): Edit {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  let content = raw.slice(bom.length);
  const preview: string[] = [];
  let present = false;
  const remove = options.disconnect || options.preference === "remove";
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
      preview.push("仅移除 Savalet 管理的 " + label + " 配置");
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
