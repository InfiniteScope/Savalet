import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { DeploymentMode, PolicyReasonCode, RequestContext, SavaletdClient } from "@savalet/contracts";
import { checkRelativePathSafety, effectiveVisibleScopes, SAFE_WRITABLE_TEXT_EXTENSIONS } from "@savalet/plugin-host";

const TEXT_EXTENSIONS = new Set(SAFE_WRITABLE_TEXT_EXTENSIONS);
const MAX_NOTE_BYTES = 256 * 1024;
const MAX_DIFF_BYTES = 8 * 1024;

export interface NotePatchWorkspace {
  root: string;
  scope: string;
  visibility: string;
}

export interface NotePatchArgs {
  workspace_id: string;
  scope: string;
  rel_path: string;
  target_text: string;
  replacement_text: string;
  reason?: string;
}

type PatchReason = PolicyReasonCode | "CONFIRMATION_REQUIRED" | "INVALID_ARGUMENTS" |
  "WORKSPACE_UNAVAILABLE" | "TARGET_NOT_FOUND" | "TARGET_AMBIGUOUS" | "TARGET_CHANGED" |
  "CONTENT_TOO_LARGE" | "READ_FAILED" | "WRITE_FAILED";

type PatchFailure = { status: "denied" | "failed"; reason_code: PatchReason };
type PathCheck = "allowed" | "denied" | "not_called";

type PatchDeps = {
  deployment_mode?: DeploymentMode;
  resolve_workspace?: (workspaceId: string) => NotePatchWorkspace | undefined;
};

interface ApprovedPatchDeps extends PatchDeps {
  now?: () => Date;
  still_enabled?: () => boolean;
}

interface NotePatchAudit {
  audit_id: string;
  timestamp: string;
  action: "note.write";
  mode: "patch";
  workspace_id: string;
  scope: string;
  rel_path: string;
  confirmed_by: string;
  allowed: boolean;
  reason_code: PatchReason;
  bytes: number;
  path_check: PathCheck;
}

export interface NotePatchResult {
  status: "success" | "denied" | "failed";
  reason_code: PatchReason;
  rel_path: string;
  backup_path?: string;
  bytes_written: number;
  audit: NotePatchAudit;
}

class PatchError extends Error {
  readonly reason_code: PatchReason;
  readonly status: PatchFailure["status"];

  constructor(reasonCode: PatchReason, status: PatchFailure["status"] = "failed") {
    super(reasonCode);
    this.reason_code = reasonCode;
    this.status = status;
  }
}

function patchFailure(error: unknown, fallback: PatchReason): PatchFailure {
  if (error instanceof PatchError) return { status: error.status, reason_code: error.reason_code };
  return { status: "failed", reason_code: fallback };
}

function safeTextPath(path: string): string {
  const check = checkRelativePathSafety(path);
  if (!check.allowed || !check.normalized || !TEXT_EXTENSIONS.has(extname(check.normalized).toLowerCase())) {
    throw new PatchError("PATH_FORBIDDEN", "denied");
  }
  return check.normalized;
}

function publicScope(scope: string): boolean {
  return scope === "blog-public" || scope.startsWith("blog-public:");
}

function validatePatch(ctx: RequestContext, args: NotePatchArgs, deps: PatchDeps): string {
  if (ctx.viewer.role !== "owner" || !ctx.viewer.user_id || deps.deployment_mode !== "local") {
    throw new PatchError("ACTION_FORBIDDEN", "denied");
  }
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(args.workspace_id) ||
      typeof args.target_text !== "string" || args.target_text.length === 0 ||
      typeof args.replacement_text !== "string" || args.target_text === args.replacement_text ||
      args.target_text.includes("\0") || args.replacement_text.includes("\0") ||
      !args.target_text.isWellFormed() || !args.replacement_text.isWellFormed() ||
      (args.reason !== undefined && (typeof args.reason !== "string" || args.reason.length > 512))) {
    throw new PatchError("INVALID_ARGUMENTS", "denied");
  }
  if (Buffer.byteLength(args.target_text) + Buffer.byteLength(args.replacement_text) > MAX_DIFF_BYTES) {
    throw new PatchError("CONTENT_TOO_LARGE", "denied");
  }
  if (args.workspace_id === "ws_blog_public" || args.scope === "global" || publicScope(args.scope) ||
      !effectiveVisibleScopes(ctx).includes(args.scope)) {
    throw new PatchError("SCOPE_FORBIDDEN", "denied");
  }
  return safeTextPath(args.rel_path);
}

async function checkPath(
  ipc: SavaletdClient, ctx: RequestContext, args: NotePatchArgs, relPath: string,
): Promise<void> {
  const checked = await ipc.checkPath({
    visible_scopes: effectiveVisibleScopes(ctx),
    workspace_id: args.workspace_id,
    rel_path: relPath,
    op: "write_note",
  }).catch(() => { throw new PatchError("POLICY_ERROR", "denied"); });
  if (!checked?.allowed) throw new PatchError(checked?.reason_code ?? "PATH_FORBIDDEN", "denied");
  if (checked.resolved_rel_path && safeTextPath(checked.resolved_rel_path) !== relPath) {
    throw new PatchError("PATH_FORBIDDEN", "denied");
  }
}

function configuredWorkspace(args: NotePatchArgs, deps: PatchDeps): NotePatchWorkspace {
  const workspace = deps.resolve_workspace?.(args.workspace_id);
  if (!workspace) throw new PatchError("WORKSPACE_UNAVAILABLE");
  if (publicScope(workspace.visibility) || workspace.scope !== args.scope) {
    throw new PatchError("SCOPE_FORBIDDEN", "denied");
  }
  return workspace;
}

function readNote(root: string, relPath: string) {
  const rootInfo = lstatSync(root, { throwIfNoEntry: false });
  if (!rootInfo) throw new PatchError("WORKSPACE_UNAVAILABLE");
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new PatchError("PATH_FORBIDDEN", "denied");
  const rootReal = realpathSync(root);
  let target = rootReal;
  for (const component of relPath.split("/")) {
    target = resolve(target, component);
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (!info) throw new PatchError("TARGET_NOT_FOUND");
    if (info.isSymbolicLink()) throw new PatchError("PATH_FORBIDDEN", "denied");
  }
  const rel = relative(rootReal, realpathSync(target));
  if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new PatchError("PATH_FORBIDDEN", "denied");
  }
  const before = lstatSync(target);
  if (!before.isFile() || before.isSymbolicLink()) throw new PatchError("PATH_FORBIDDEN", "denied");
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev || realpathSync(target) !== target) {
      throw new PatchError("PATH_FORBIDDEN", "denied");
    }
    if (info.size > MAX_NOTE_BYTES) throw new PatchError("CONTENT_TOO_LARGE", "denied");
    const buffer = Buffer.alloc(MAX_NOTE_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, null);
      if (read === 0) break;
      size += read;
    }
    if (size > MAX_NOTE_BYTES) throw new PatchError("CONTENT_TOO_LARGE", "denied");
    const bytes = buffer.subarray(0, size);
    const text = bytes.toString("utf8");
    if (text.includes("\0") || !Buffer.from(text).equals(bytes)) throw new PatchError("PATH_FORBIDDEN", "denied");
    return { target, bytes, text, info };
  } finally {
    closeSync(fd);
  }
}

function applyPatch(text: string, args: NotePatchArgs): string {
  const at = text.indexOf(args.target_text);
  if (at < 0) throw new PatchError("TARGET_NOT_FOUND");
  if (text.indexOf(args.target_text, at + 1) >= 0) throw new PatchError("TARGET_AMBIGUOUS");
  const updated = text.slice(0, at) + args.replacement_text + text.slice(at + args.target_text.length);
  if (Buffer.byteLength(updated) > MAX_NOTE_BYTES) throw new PatchError("CONTENT_TOO_LARGE", "denied");
  return updated;
}

function diffPreview(relPath: string, before: string, after: string): string {
  const lines = (text: string) => text ? text.split(/(?<=\n)/) : [];
  const oldLines = lines(before);
  const newLines = lines(after);
  let start = 0;
  while (start < Math.min(oldLines.length, newLines.length) && oldLines[start] === newLines[start]) start++;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const hunkRange = (end: number) => end === start ? start + ",0" : (start + 1) + "," + (end - start);
  const mark = (line: string, prefix: string) =>
    prefix + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
  const diff = "--- a/" + relPath + "\n+++ b/" + relPath + "\n" +
    "@@ -" + hunkRange(oldEnd) + " +" + hunkRange(newEnd) + " @@\n" +
    oldLines.slice(start, oldEnd).map((line) => mark(line, "-")).join("") +
    newLines.slice(start, newEnd).map((line) => mark(line, "+")).join("");
  if (Buffer.byteLength(diff) > MAX_DIFF_BYTES) throw new PatchError("CONTENT_TOO_LARGE", "denied");
  return diff;
}

export async function prepareNotePatch(
  ctx: RequestContext, ipc: SavaletdClient, args: NotePatchArgs, deps: PatchDeps,
) {
  try {
    const relPath = validatePatch(ctx, args, deps);
    configuredWorkspace(args, deps);
    await checkPath(ipc, ctx, args, relPath);
    const note = readNote(configuredWorkspace(args, deps).root, relPath);
    const updated = applyPatch(note.text, args);
    return {
      status: "pending_approval" as const,
      content: {
        ...args, mode: "patch", rel_path: relPath, diff_preview: diffPreview(relPath, note.text, updated),
        reason_code: "APPROVAL_REQUIRED",
        approval_prompt: "请核对笔记修订差异。确认后会先保留原文件备份。",
      },
    };
  } catch (error) {
    const failure = patchFailure(error, "READ_FAILED");
    return { status: failure.status, content: { reason_code: failure.reason_code } };
  }
}

function writeExclusive(path: string, bytes: Buffer | string, mode: number) {
  const fd = openSync(path, "wx", mode);
  try {
    try {
      if (process.platform !== "win32") fchmodSync(fd, mode);
      writeFileSync(fd, bytes, { encoding: "utf8", flush: true });
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    discardScratchFile(path);
    throw error;
  }
}

function discardScratchFile(path: string) {
  // The file was created exclusively by this operation.
  try { unlinkSync(path); } catch { /* Preserve the original error. */ }
}

/** The HTTP owner confirmation supplies confirmed_by and a trusted workspace resolver. */
export async function executeApprovedNotePatch(
  ctx: RequestContext, ipc: SavaletdClient, args: NotePatchArgs & { confirmed_by: string },
  deps: ApprovedPatchDeps,
): Promise<NotePatchResult> {
  let relPath = args.rel_path;
  let pathCheck: PathCheck = "not_called";
  let backupPath: string | undefined;
  let bytesWritten = 0;
  const now = (deps.now ?? (() => new Date()))();
  let outcome: Pick<NotePatchResult, "status" | "reason_code">;
  try {
    relPath = validatePatch(ctx, args, deps);
    if (args.confirmed_by !== ctx.viewer.user_id) throw new PatchError("CONFIRMATION_REQUIRED", "denied");
    configuredWorkspace(args, deps);
    pathCheck = "denied";
    await checkPath(ipc, ctx, args, relPath);
    pathCheck = "allowed";
    if (deps.still_enabled?.() === false) throw new PatchError("ACTION_FORBIDDEN", "denied");
    const workspace = configuredWorkspace(args, deps);
    const note = readNote(workspace.root, relPath);
    const updated = applyPatch(note.text, args);
    diffPreview(relPath, note.text, updated);

    const id = randomUUID();
    const suffix = ".savalet-bak." + now.getTime() + "." + id;
    const temp = note.target + ".savalet-tmp." + id;
    writeExclusive(note.target + suffix, note.bytes, 0o600);
    backupPath = relPath + suffix;
    writeExclusive(temp, updated, note.info.mode & 0o777);
    try {
      const current = readNote(workspace.root, relPath);
      // Recheck the match and original bytes before replacing the current file.
      applyPatch(current.text, args);
      if (current.target !== note.target || current.info.dev !== note.info.dev ||
          current.info.ino !== note.info.ino || !current.bytes.equals(note.bytes)) {
        throw new PatchError("TARGET_CHANGED");
      }
      renameSync(temp, note.target);
    } catch (error) {
      discardScratchFile(temp);
      throw error;
    }
    bytesWritten = Buffer.byteLength(updated);
    outcome = { status: "success", reason_code: "ALLOWED" };
  } catch (error) {
    outcome = patchFailure(error, "WRITE_FAILED");
  }
  return {
    ...outcome, rel_path: relPath, bytes_written: bytesWritten,
    ...(backupPath ? { backup_path: backupPath } : {}),
    audit: {
      audit_id: "note_audit_" + randomUUID(),
      timestamp: now.toISOString(),
      action: "note.write",
      mode: "patch",
      workspace_id: args.workspace_id,
      scope: args.scope,
      rel_path: relPath,
      confirmed_by: args.confirmed_by,
      allowed: outcome.status === "success",
      reason_code: outcome.reason_code,
      bytes: bytesWritten,
      path_check: pathCheck,
    },
  };
}
