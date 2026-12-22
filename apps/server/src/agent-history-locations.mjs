// Only trusted process configuration can name a client home. Requests,
// hooks, settings imports and transcript fields cannot supply paths.
import { createHash } from "node:crypto";
import { isAbsolute, join, normalize, parse, relative, resolve, sep } from "node:path";
import { historyLayout } from "./agent-history-registry.mjs";

const relocating = {
  codex: [["CODEX_HOME", "sessions"]],
  claude: [["CLAUDE_CONFIG_DIR", "projects"]],
  opencode: [["XDG_DATA_HOME", "opencode"]],
  "workbuddy-history": [["WORKBUDDY_CONFIG_DIR", "projects"]],
  "qoder-history": [["QODER_CONFIG_DIR", "projects"], ["QODERCN_CONFIG_DIR", "projects"]],
};

export function defaultRoots(home, client) {
  const list = [join(home, ...historyLayout(client).root)];
  if (client === "workbuddy-history") list.push(join(home, ".workbuddy-ai", "projects"));
  if (client === "qoder-history") list.push(join(home, ".qoder-cn", "projects"));
  return list;
}

function localDirectory(raw, home) {
  if (typeof raw !== "string" || !raw || /[\0-\x1f]/u.test(raw) || /^[\\/]{2}/.test(raw) ||
      raw.split(/[\\/]/).includes("..")) return;
  const path = /^~[\\/]/.test(raw) ? join(home, raw.slice(2)) : normalize(raw);
  if (!isAbsolute(path) || (sep === "\\" && !/^[A-Z]:\\/i.test(path))) return;
  const full = resolve(path);
  if (full === parse(full).root || !relative(full, home) ||
      (sep === "\\" && /[:*?"<>|]/.test(full.slice(2)))) return;
  return full;
}

export function historyLocation(home, client, env) {
  const defaults = defaultRoots(home, client);
  const key = "SAVALET_HISTORY_" + client.replace(/-history$/, "").replaceAll("-", "_").toUpperCase() + "_DIR";
  const explicit = env[key];
  const vars = explicit ? [[key, ""]] : relocating[client] ?? [];
  const roots = [];
  for (const [index, [name, suffix]] of vars.entries()) {
    const raw = env[name];
    if (!raw) {
      // The international and CN editions can move independently.
      if (client === "qoder-history") roots.push(defaults[index]);
      continue;
    }
    const dir = localDirectory(raw, home);
    if (!dir) return { invalid: true, name };
    const base = suffix ? join(dir, suffix) : dir;
    // An override can only narrow to a dedicated local directory, never a
    // drive, the user's home or an ancestor of it.
    const towardHome = relative(base, home);
    if (!towardHome || (!isAbsolute(towardHome) && towardHome.split(sep)[0] !== "..")) return { invalid: true, name };
    roots.push(base);
  }
  if (!roots.length || (roots.length === defaults.length &&
      roots.every((path, i) => !relative(defaults[i], path)))) return { roots: defaults };
  const unique = [...new Set(roots)];
  return { roots: unique, id: createHash("sha256").update(JSON.stringify([client, unique])).digest("hex") };
}
