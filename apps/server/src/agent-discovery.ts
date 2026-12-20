import { accessSync, constants, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";

export interface CommandScanOptions {
  platform?: NodeJS.Platform;
  search_dirs?: string[];
  home_dir?: string;
}

export const commandName = /^[a-z0-9][a-z0-9._+-]{0,63}$/i;

// These names are hints only. Unfamiliar commands can also be discovered by
// package metadata, conventional names or an exact, user-supplied basename.
const candidateName = /^(?:aider|goose|cline|roo|copilot|windsurf|crush|amp|kiro-cli|trae|droid|hermes|kilocode|pi|continue|grok|factory|kilo|openhands|augment|auggie|mistral-vibe|codebuddy|[a-z0-9][\w.-]*[-.](?:agent|copilot|code|assistant)(?:-cli)?)$/i;
const systemAgent = /^(?:ssh|gpg|pageant|polkit|keychain|systemd)-agent$/i;

function npmAgent(dir: string, name: string): boolean {
  // Look only at a global npm shim's own package, never arbitrary project trees.
  try {
    const path = join(dir, "node_modules", name, "package.json");
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 65536) return false;
    const pkg = JSON.parse(readFileSync(path, "utf8"));
    if (pkg.name !== name || !(typeof pkg.bin === "string" || typeof pkg.bin?.[name] === "string")) return false;
    return /\b(?:ai|llm|coding|code)[ -]+(?:agent|assistant|copilot|cli)\b/i.test(
      [pkg.description, ...(Array.isArray(pkg.keywords) ? pkg.keywords : [])].join(" "));
  } catch { return false; }
}

function runnable(path: string, windows: boolean): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || !stat.size) return false;
    if (!windows) accessSync(path, constants.X_OK);
    // Package managers sometimes leave an executable shim after uninstall.
    // Check its target without invoking the command or following shell syntax.
    if (stat.size < 32768 && (!windows || /\.(cmd|ps1|bat)$/i.test(path))) {
      const script = readFileSync(path, "utf8");
      // Desktop App shims (e.g. an Electron-hosted CLI) can outlive the app.
      const binary = script.match(/^\s*@?"%~dp0([^"%\r\n]+\.exe)"\s/im)?.[1];
      if (binary && !/^[\\/]?node\.exe$/i.test(binary) &&
          !statSync(resolve(dirname(path), ...binary.split(/[\\/]/))).isFile()) return false;
      const target = script.match(/(?:%~dp0|%dp0%|\$basedir)[\\/]?(node_modules[\\/][\w./@+-]+(?:[\\/][\w.@+-]+)*)/i)?.[1];
      if (target) {
        if (target.split(/[\\/]/).includes("..")) return false;
        const file = resolve(dirname(path), ...target.split(/[\\/]/));
        if (!statSync(file).isFile()) return false;
      }
    }
    return true;
  } catch { return false; }
}

// Desktop installs often don't export a command to PATH. Check actual binaries
// in the usual app layouts. Never launch a program, read the registry, or walk
// the home directory. Injected test roots must stay isolated.
const desktopPrograms = [
  "Codex", "WorkBuddy", "CodeBuddy", "Qoder", "ZCode", "Marvis", "Mavis",
  "Kiro", "OpenCode", "Cursor", "Antigravity",
];

function desktopBinaries(home: string, platform: NodeJS.Platform, isolated: boolean, found: Map<string, string>) {
  for (const app of desktopPrograms) {
    const command = app === "CodeBuddy" ? "codebuddy-ide" : app.toLowerCase();
    if (found.has(command)) continue;
    const targets: string[] = [];
    if (platform === "win32") {
      const roots = [join(home, "AppData/Local/Programs"), join(home, "AppData/Local")];
      if (!isolated && process.env.ProgramFiles) roots.push(process.env.ProgramFiles);
      for (const root of roots) {
        targets.push(join(root, app, app + ".exe"), join(root, "Tencent", app, app + ".exe"));
      }
      if (command === "codex") {
        const bin = join(home, "AppData/Local/OpenAI/Codex/bin");
        try {
          if (!lstatSync(bin).isSymbolicLink()) {
            for (const version of readdirSync(bin, { withFileTypes: true }).slice(0, 64)) {
              if (version.isDirectory() && /^[a-z0-9.-]+$/i.test(version.name)) {
                targets.push(join(bin, version.name, "codex.exe"));
              }
            }
          }
        } catch { /* Not installed in the desktop bundle layout. */ }
      }
    } else if (platform === "darwin") {
      for (const root of [join(home, "Applications"), ...(!isolated ? ["/Applications"] : [])]) {
        const path = join(root, app + ".app/Contents/MacOS");
        targets.push(join(path, app), join(path, "Electron"));
      }
    } else if (platform === "linux" && !isolated) {
      const binary = app.toLowerCase();
      targets.push(join("/opt", app, binary), join("/opt", binary, binary));
    }
    const executable = targets.find(path => runnable(path, platform === "win32"));
    if (executable) found.set(command, executable);
  }
}

// Profiles and config folders are not proof that a program is still installed.
// Scan only immediate PATH entries and known per-user executable directories.
export function scanCommands(options: CommandScanOptions, known: readonly string[], lookup?: string) {
  const home = options.home_dir ?? homedir();
  const platform = options.platform ?? process.platform;
  const win = platform === "win32";
  const dirs = options.search_dirs ?? [
    ...(options.home_dir ? [] : (process.env.PATH ?? "").split(delimiter)),
    join(home, ".local", "bin"), join(home, ".kimi-code", "bin"),
    join(home, ".opencode", "bin"), join(home, ".cargo", "bin"),
    ...(!win ? [".bun/bin", ".volta/bin", ".local/share/pnpm", "bin"].map(p => join(home, p)) : []),
    ...(platform === "darwin" ? [join(home, "Library/pnpm"),
      ...(options.home_dir ? [] : ["/opt/homebrew/bin", "/usr/local/bin"])] : []),
    ...(win ? ["AppData/Local/Programs/cursor", "AppData/Local/Programs/Antigravity",
      "AppData/Local/agy/bin", "AppData/Roaming/npm", "AppData/Local/Microsoft/WinGet/Links"]
      .map(p => join(home, p)) : []),
  ];
  const names = new Set([...known, "marvis", "mavis"]);
  if (lookup && commandName.test(lookup)) names.add(lookup.toLowerCase());
  const found = new Map<string, string>();
  const visited = new Set<string>();
  let manifestBudget = 64;
  for (const dir of dirs.slice(0, 128)) {
    const path = dir.trim().replace(/^"|"$/g, "");
    if (!isAbsolute(path) || /^(?:\\\\|\/\/)/.test(path)) continue;
    const key = win ? path.toLowerCase() : path;
    if (visited.has(key)) continue;
    visited.add(key);
    let entries: string[];
    try { entries = readdirSync(path); } catch { continue; }
    const npmDir = entries.includes("node_modules") && /[\\/]npm[\\/]?$/i.test(path);
    for (const file of entries) {
      if (win && !/\.(exe|cmd|bat|ps1)$/i.test(file)) continue;
      const name = (win ? file.replace(/\.(exe|cmd|bat|ps1)$/i, "") : file).toLowerCase();
      if (found.has(name) || !commandName.test(name)) continue;
      if (!names.has(name)) {
        if (systemAgent.test(name)) continue;
        if (!candidateName.test(name) && !(npmDir && (!win || /\.cmd$/i.test(file)) &&
            manifestBudget-- > 0 && npmAgent(path, name))) continue;
      }
      const full = join(path, file);
      if (runnable(full, win)) found.set(name, full);
    }
  }
  if (!options.search_dirs) desktopBinaries(home, platform, !!options.home_dir, found);
  return found;
}
