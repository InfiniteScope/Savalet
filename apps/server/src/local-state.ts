import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// A Windows reader can briefly block replacement. Retry only the final rename.
// Each caller must revalidate the same inputs before another attempt.
export function replaceStagedFile(temp: string, target: string, recheck: () => void): void {
  for (let retry = 0; ; retry++) {
    try {
      renameSync(temp, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || retry >= 2 || (code !== "EPERM" && code !== "EBUSY")) throw error;
    }
    recheck();
  }
}

// Compare local state without rereading a potentially large session on each save.
function stamp(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1n) throw new Error("Invalid local state file");
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

// Only for private app state. Workspace documents and client configurations
// have their own path, authorization, version and backup requirements.
export function writeLocalState(path: string, content: string, options: {
  flush?: boolean;
  beforeReplace?: () => void;
} = {}): void {
  const temp = join(dirname(path), randomUUID() + ".part");
  const before = process.platform === "win32" ? stamp(path) : undefined;
  writeFileSync(temp, content, { flag: "wx", mode: 0o600, flush: options.flush ?? false });
  try {
    options.beforeReplace?.();
    replaceStagedFile(temp, path, () => {
      if (!stamp(temp) || readFileSync(temp, "utf8") !== content || stamp(path) !== before) {
        throw new Error("Local state changed during replacement");
      }
    });
  } catch (error) {
    try { unlinkSync(temp); } catch { /* Preserve the original error. */ }
    throw error;
  }
}

export class SettingsFileChanged extends Error {
  constructor() { super("SETUP_STORAGE_CHANGED"); }
}

// Small settings files are cached for the lifetime of a server. Compare the
// exact bytes we loaded/saved, not a public snapshot (it omits credentials)
// or a timestamp (two writes may share one). Never publish this fingerprint.
export function createSettingsFile(path?: string) {
  const digest = (content?: string) => content === undefined ? undefined :
    createHash("sha256").update(content).digest("hex");
  let version: string | undefined;
  const read = () => path && stamp(path) ? readFileSync(path, "utf8") : undefined;
  function isCurrent() {
    try { return digest(read()) === version; }
    catch { return false; } // An unreadable file is not an absent one.
  }
  return {
    load() {
      const content = read();
      version = digest(content);
      return content;
    },
    isCurrent,
    write(content: string, conflict?: (latest?: string) => Error) {
      if (!path) return;
      mkdirSync(dirname(path), { recursive: true });
      // Also cover another process committing during the staging write.
      const beforeReplace = () => {
        let latest: string | undefined;
        try { latest = read(); } catch { throw new SettingsFileChanged(); }
        if (digest(latest) !== version) throw conflict?.(latest) ?? new SettingsFileChanged();
      };
      beforeReplace();
      writeLocalState(path, content, { beforeReplace });
      version = digest(content);
    },
  };
}
