import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { englishChinesePack } from "@savalet/web-tools";

export type Part = { name: typeof englishChinesePack[number]["name"]; size: number; sha256: string };
export type FirefoxCache = Map<Part["name"], string>;

function profileRoots() {
  const home = homedir();
  if (process.platform === "win32") {
    const roaming = process.env.APPDATA || join(home, "AppData", "Roaming");
    const local = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
    return [join(roaming, "Mozilla/Firefox/Profiles"),
      join(local, "Packages/Mozilla.Firefox_n80bbvh6b1yt2/LocalCache/Roaming/Mozilla/Firefox/Profiles")];
  }
  if (process.platform === "darwin") return [join(home, "Library/Application Support/Firefox/Profiles")];
  return [".mozilla/firefox", ".config/mozilla/firefox", "snap/firefox/common/.mozilla/firefox",
    ".var/app/org.mozilla.firefox/.mozilla/firefox"].map(path => join(home, path));
}

export async function matchesPart(file: FileHandle, part: Part, start: number, signal?: AbortSignal) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(256 * 1024);
  for (let offset = 0; offset < part.size;) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, part.size - offset), start + offset);
    if (!bytesRead) return false;
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest("hex") === part.sha256;
}

async function directDirectory(path: string) {
  const resolved = await realpath(path).catch(() => "");
  return resolved !== "" && (process.platform === "win32"
    ? resolved.toLowerCase() === resolve(path).toLowerCase() : resolved === resolve(path));
}

async function openCandidate(path: string, size: number) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size !== size || stat.nlink !== 1) return;
  const handle = await open(path, "r");
  try {
    const opened = await handle.stat();
    if (opened.isFile() && opened.size === size && opened.dev === stat.dev && opened.ino === stat.ino) return handle;
  } catch { /* Firefox can evict attachments while we scan. */ }
  await handle.close();
}

// Only inspect Remote Settings blobs. Never open a profile database or read browsing data.
// Numbered IndexedDB files are not stable IDs; a length match alone does not establish identity.
export async function findFirefoxParts(
  signal: AbortSignal, roots = profileRoots(), parts: readonly Part[] = englishChinesePack,
): Promise<FirefoxCache> {
  const found: FirefoxCache = new Map();
  let budget = 128 * 1024 * 1024;
  for (const root of roots) {
    if (!await directDirectory(root)) continue;
    const profiles = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const profile of profiles.filter(e => e.isDirectory()).slice(0, 16)) {
      signal.throwIfAborted();
      const dir = join(root, profile.name, "storage/permanent/chrome/idb/3870112724rsegmnoittet-es.files");
      if (!await directDirectory(dir)) continue;
      const blobs = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of blobs.slice(0, 4096)) {
        signal.throwIfAborted();
        if (!entry.isFile() || !/^\d+$/.test(entry.name)) continue;
        const path = join(dir, entry.name);
        const stat = await lstat(path).catch(() => undefined);
        const part = parts.find(p => p.size === stat?.size && !found.has(p.name));
        if (!part || budget < part.size) continue;
        budget -= part.size;
        const handle = await openCandidate(path, part.size).catch(() => undefined);
        if (!handle) continue;
        try {
          if (await matchesPart(handle, part, 0, signal)) found.set(part.name, path);
        } catch { signal.throwIfAborted(); }
        finally { await handle.close(); }
        if (found.size === parts.length) return found;
      }
    }
  }
  return found;
}

// Recheck the content before import. A browser cache can change after the preview.
// Return verified public bytes only; never persist unrelated browser data to the partial pack.
export async function readFirefoxPart(path: string, part: Part, signal: AbortSignal) {
  if (!await directDirectory(dirname(path))) return;
  const file = await openCandidate(path, part.size).catch(() => undefined);
  if (!file) return;
  try {
    const bytes = Buffer.allocUnsafe(part.size);
    for (let offset = 0; offset < bytes.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, Math.min(256 * 1024, bytes.length - offset), offset);
      if (!bytesRead) return;
      offset += bytesRead;
    }
    return createHash("sha256").update(bytes).digest("hex") === part.sha256 ? bytes : undefined;
  } catch { signal.throwIfAborted(); }
  finally { await file.close(); }
}