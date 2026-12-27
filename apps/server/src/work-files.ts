import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { checkRelativePathSafety, SAFE_WRITABLE_TEXT_EXTENSIONS } from "@savalet/policy-core";

export const digest = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
export const version = (data: Buffer | null) => data === null ? null : digest(data);
const limits = 9 * 1024 * 1024;
const extensions = new Set([...SAFE_WRITABLE_TEXT_EXTENSIONS, ".docx", ".xlsx", ".pptx"]);

export class WorkConflict extends Error {
  constructor(path?: string) { super(path || "WORK_TASK_CONFLICT"); }
}

export function rootIdentity(root: string) {
  const info = lstatSync(root, { bigint: true });
  const real = realpathSync.native(root);
  if (!info.isDirectory() || info.isSymbolicLink() || relative(root, real)) throw new WorkConflict();
  return digest(JSON.stringify([real, String(info.dev), String(info.ino), String(info.birthtimeNs)]));
}

// Snapshot paths are derived from hashes, never from model input. Check every
// component again immediately before an exchange, including the workspace root.
function targetOf(root: string, path: string) {
  const checked = checkRelativePathSafety(path);
  if (!checked.allowed || checked.normalized !== path || !extensions.has(extname(path).toLowerCase())) {
    throw new WorkConflict(path);
  }
  const target = resolve(root, path);
  let parent = root;
  for (const part of path.split("/").slice(0, -1)) {
    parent = join(parent, part);
    const info = lstatSync(parent);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new WorkConflict(path);
  }
  if (relative(dirname(target), realpathSync.native(parent))) throw new WorkConflict(path);
  return target;
}

export function readImage(path: string, cap = limits) {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before) return null;
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > cap) throw new WorkConflict();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (before.dev !== info.dev || before.ino !== info.ino || before.size !== info.size || !info.isFile()) throw new WorkConflict();
    const bytes = readFileSync(fd);
    if (bytes.length !== info.size) throw new WorkConflict();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

// A byte-identical copy is still a different file. A generated package may
// only be corrected or rolled back while we still own that directory entry.
export function fileIdentity(root:string, path:string) {
  const info=lstatSync(targetOf(root,path),{bigint:true});
  if (!info.isFile() || info.isSymbolicLink() || info.nlink!==1n) throw new WorkConflict(path);
  return digest(JSON.stringify([String(info.dev),String(info.ino),String(info.birthtimeNs),String(info.mtimeNs)]));
}

export function currentVersion(root: string, path: string, identity?:string) {
  const data=readImage(targetOf(root, path));
  if (data && identity && fileIdentity(root,path)!==identity) throw new WorkConflict(path);
  return version(data);
}

export function replaceVersion(root: string, path: string, expected: string | null, data: Buffer | null, identity?:string) {
  const target = targetOf(root, path);
  const assertCurrent = () => {
    if (currentVersion(root, path,identity) !== expected) throw new WorkConflict(path);
  };
  assertCurrent();
  if (data === null) {
    // Undo a creation by retaining the generated artifact beside the original location.
    // No file-deletion capability is exposed to the model.
    if (expected !== null) renameSync(target, target + ".savalet-bak." + Date.now() + "." + randomUUID());
  } else if (expected === null) {
    writeFileSync(target, data, { flag: "wx", mode: 0o600, flush: true });
  } else {
    const scratch = target + ".savalet-tmp." + randomUUID();
    writeFileSync(scratch, data, { flag: "wx", mode: lstatSync(target).mode & 0o777, flush: true });
    try {
      assertCurrent();
      renameSync(scratch, target);
    } catch (error) {
      try { unlinkSync(scratch); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }
  if (currentVersion(root, path) !== version(data)) throw new WorkConflict(path);
}
