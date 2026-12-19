// Shared by user-selected workspace folders, local note output and static context export.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, isAbsolute, parse as parsePath, relative, resolve, sep } from "node:path";

type WorkspaceDirectoryResult =
  | { ok: true; path: string }
  | { ok: false; error: "INVALID_ARGUMENTS" | "PATH_FORBIDDEN" };

export function workspacePathKey(path: string): string {
  return platform() === "win32" ? path.toLowerCase() : path;
}

export function pathsOverlap(first: string, second: string): boolean {
  const a = workspacePathKey(resolve(first)).replace(/[\\/]+$/, "");
  const b = workspacePathKey(resolve(second)).replace(/[\\/]+$/, "");
  if (a === b) return true;
  return a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
}

export function realPathOrSelf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

// Only for NODE_TEST_CONTEXT storage isolation. On macOS the system temporary
// path and its physical path may start with /var and /private/var respectively.
// New test storage often does not exist yet. Resolve its closest existing
// ancestor, and reject a broken link rather than assuming it stays inside.
export function insideTestDirectory(target: string, temporaryRoot: string): boolean {
  try {
    const base = realpathSync.native(resolve(temporaryRoot));
    let ancestor = resolve(target);
    while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
      const parent = dirname(ancestor);
      if (ancestor === parent) return false;
      ancestor = parent;
    }
    const path = relative(base, realpathSync.native(ancestor));
    return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
  } catch {
    return false;
  }
}

const SENSITIVE_NOTES_COMPONENTS = new Set([
  ".ssh", ".aws", ".gnupg", ".git", ".hg", ".svn", ".kube", ".docker", ".azure", "node_modules",
]);
const POSIX_SYSTEM_ROOTS = new Set([
  "bin", "boot", "dev", "etc", "lib", "lib64", "proc", "root", "run", "sbin", "sys", "usr",
]);
const WINDOWS_SYSTEM_ROOTS = new Set([
  "windows", "winnt", "program files", "program files (x86)", "programdata", "system volume information", "$recycle.bin",
]);

function isForbiddenNotesDirectory(path: string, forbidHomeAncestors: boolean): boolean {
  const root = parsePath(path).root;
  if (path === root) return true;
  const key = workspacePathKey(path);
  for (const home of [homedir(), process.env.HOME, process.env.USERPROFILE]) {
    if (!home) continue;
    const absoluteHome = resolve(home);
    const homeKeys = [absoluteHome, realPathOrSelf(absoluteHome)].map(workspacePathKey);
    if (homeKeys.some((homeKey) => key === homeKey || (forbidHomeAncestors && homeKey.startsWith(key + sep)))) {
      return true;
    }
  }

  const parts = path.slice(root.length).toLowerCase().split(sep);
  if (parts.some((part, index) => SENSITIVE_NOTES_COMPONENTS.has(part) || isPreviewSensitiveFile(part) ||
      (part === ".savalet" && (parts[index + 1] !== "workspaces" || index + 2 >= parts.length)))) {
    return true;
  }
  const first = parts[0] ?? "";
  if (platform() === "win32") {
    return WINDOWS_SYSTEM_ROOTS.has(first) || parts.some((part) =>
      /[:<>"|?*\x00-\x1f]|[ .]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part),
    );
  }
  return POSIX_SYSTEM_ROOTS.has(first) ||
    (first === "private" && (parts[1] === "etc" || parts[1] === "var" && parts[2] === "db"));
}

export function resolveNotesDirectory(
  absolute: string,
  { allowMissing = false, forbidHomeAncestors = false } = {},
): WorkspaceDirectoryResult {
  if (isForbiddenNotesDirectory(absolute, forbidHomeAncestors)) return { ok: false, error: "PATH_FORBIDDEN" };

  try {
    // Check the nearest existing ancestor before a caller creates any missing components.
    let ancestor = absolute;
    let info = lstatSync(ancestor, { throwIfNoEntry: false });
    while (!info) {
      const parent = dirname(ancestor);
      if (parent === ancestor) return { ok: false, error: "INVALID_ARGUMENTS" };
      ancestor = parent;
      info = lstatSync(ancestor, { throwIfNoEntry: false });
    }
    if (info.isSymbolicLink()) return { ok: false, error: "PATH_FORBIDDEN" };
    if (!info.isDirectory()) return { ok: false, error: "INVALID_ARGUMENTS" };
    const canonical = realpathSync.native(ancestor);
    if (workspacePathKey(canonical) !== workspacePathKey(ancestor)) {
      return { ok: false, error: "PATH_FORBIDDEN" };
    }
    if (!allowMissing && ancestor !== absolute) return { ok: false, error: "INVALID_ARGUMENTS" };
    return { ok: true, path: absolute };
  } catch {
    return { ok: false, error: "INVALID_ARGUMENTS" };
  }
}

export function resolveWorkspaceDirectory(
  input: unknown,
  cwd: string,
  mode: "existing" | "notes-output" | "quick-attach" = "existing",
  allowMissing = mode === "notes-output",
): WorkspaceDirectoryResult {
  if (typeof input !== "string" || input.trim().length === 0 || input.includes("\0")) {
    return { ok: false, error: "INVALID_ARGUMENTS" };
  }
  const absolute = resolve(cwd, input.trim());
  if (mode !== "existing") {
    if (platform() === "win32" &&
        (/^\\\\[?.]\\/.test(absolute) || /^[a-z]:(?![\\/])/i.test(input.trim()))) {
      return { ok: false, error: "PATH_FORBIDDEN" };
    }
    if (mode === "quick-attach" && platform() === "win32" && absolute.startsWith("\\\\")) {
      return { ok: false, error: "PATH_FORBIDDEN" };
    }
    return resolveNotesDirectory(absolute, { allowMissing, forbidHomeAncestors: mode === "quick-attach" });
  }
  const canonical = realPathOrSelf(absolute);
  let stats;
  try {
    stats = statSync(canonical);
  } catch {
    return { ok: false, error: "INVALID_ARGUMENTS" };
  }
  if (!stats.isDirectory()) return { ok: false, error: "INVALID_ARGUMENTS" };

  const normalized = canonical.replace(/[\\/]+$/, "");
  const root = parsePath(canonical).root.replace(/[\\/]+$/, "");
  if (normalized.length === 0 || normalized === root) {
    return { ok: false, error: "PATH_FORBIDDEN" };
  }
  let home = "";
  try {
    home = realpathSync.native(homedir()).replace(/[\\/]+$/, "");
  } catch {
    home = resolve(homedir()).replace(/[\\/]+$/, "");
  }
  const caseInsensitive = platform() === "win32" || platform() === "darwin";
  const equals = (a: string, b: string): boolean =>
    caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (home.length > 0 && equals(normalized, home)) {
    return { ok: false, error: "PATH_FORBIDDEN" };
  }
  return { ok: true, path: canonical };
}

export function isPreviewSensitiveFile(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower.endsWith(".pem") ||
    lower.endsWith(".key") ||
    lower.endsWith(".p12") ||
    lower.endsWith(".pfx")
  );
}
