import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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
export function writeLocalState(path: string, content: string, options: { flush?: boolean } = {}): void {
  const temp = join(dirname(path), randomUUID() + ".part");
  const before = process.platform === "win32" ? stamp(path) : undefined;
  writeFileSync(temp, content, { flag: "wx", mode: 0o600, flush: options.flush ?? false });
  try {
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
