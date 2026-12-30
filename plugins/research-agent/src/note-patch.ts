import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { DeploymentMode, FilesystemErrorDetail, PolicyReasonCode, RequestContext, SavaletdClient } from "@savalet/contracts";
import { checkRelativePathSafety, describeFilesystemError, effectiveVisibleScopes, SAFE_WRITABLE_TEXT_EXTENSIONS } from "@savalet/plugin-host";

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

export interface NotePatchParams extends NotePatchArgs {
  confirmed_by: string;
  expected_sha256?: string;
}

type PatchReason = PolicyReasonCode | "CONFIRMATION_REQUIRED" | "INVALID_ARGUMENTS" |
  "WORKSPACE_UNAVAILABLE" | "TARGET_NOT_FOUND" | "TARGET_AMBIGUOUS" | "TARGET_CHANGED" |
  "CONTENT_TOO_LARGE" | "READ_FAILED" | "WRITE_FAILED";

type PatchFailure = { status: "denied" | "failed"; reason_code: PatchReason; error_detail?: FilesystemErrorDetail };
type PatchStage = "workspace_lstat" | "workspace_realpath" | "path_components" | "target_realpath" |
  "target_lstat" | "target_open" | "target_read" | "target_close" | "backup_write" | "scratch_write" | "checkpoint" | "rename";
type PathCheck = "allowed" | "denied" | "not_called";

type PatchDeps = {
  deployment_mode?: DeploymentMode;
  resolve_workspace?: (workspaceId: string) => NotePatchWorkspace | undefined;
};

interface ApprovedPatchDeps extends PatchDeps {
  /** Synchronous write-ahead barrier, after authorization and before atomic replacement. */
  before_write?: (relPath: string, original: Buffer, updated: Buffer) => void;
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
  error_detail?: FilesystemErrorDetail;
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

function patchFailure(error: unknown, fallback: PatchReason, stage?: PatchStage): PatchFailure {
  if (error instanceof PatchError) return { status: error.status, reason_code: error.reason_code };
  const detail = stage ? describeFilesystemError(stage, error) : undefined;
  const reason = stage === "workspace_lstat" || stage === "workspace_realpath" ? "WORKSPACE_UNAVAILABLE" :
    detail?.code === "ENOENT" && stage !== "backup_write" && stage !== "scratch_write" && stage !== "checkpoint" && stage !== "rename"
      ? "TARGET_NOT_FOUND" : fallback;
  return { status: "failed", reason_code: reason, ...(detail ? { error_detail: detail } : {}) };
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

function validatePatch(ctx: RequestContext, args: NotePatchArgs, deps: PatchDeps, byteLimit = MAX_DIFF_BYTES): string {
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
  if (Buffer.byteLength(args.target_text) + Buffer.byteLength(args.replacement_text) > byteLimit) {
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

function readNote(
  root: string, relPath: string, setStage: (stage: PatchStage) => void, expectedSha256?: string,
) {
  setStage("workspace_lstat");
  const rootInfo = lstatSync(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new PatchError("PATH_FORBIDDEN", "denied");
  setStage("workspace_realpath");
  const rootReal = realpathSync.native(root);
  let target = rootReal;
  setStage("path_components");
  for (const component of relPath.split("/")) {
    target = resolve(target, component);
    const info = lstatSync(target);
    if (info.isSymbolicLink()) throw new PatchError("PATH_FORBIDDEN", "denied");
  }
  setStage("target_realpath");
  const rel = relative(rootReal, realpathSync.native(target));
  if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new PatchError("PATH_FORBIDDEN", "denied");
  }
  setStage("target_lstat");
  const before = lstatSync(target);
  if (!before.isFile() || before.isSymbolicLink()) throw new PatchError("PATH_FORBIDDEN", "denied");
  setStage("target_open");
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let failed = false;
  try {
    setStage("target_read");
    const info = fstatSync(fd);
    if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev ||
        relative(target, realpathSync.native(target)) !== "") {
      throw new PatchError("PATH_FORBIDDEN", "denied");
    }
    const oversized = () => expectedSha256 === undefined
      ? new PatchError("CONTENT_TOO_LARGE", "denied") : new PatchError("TARGET_CHANGED");
    if (info.size > MAX_NOTE_BYTES) throw oversized();
    const buffer = Buffer.alloc(MAX_NOTE_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, null);
      if (read === 0) break;
      size += read;
    }
    if (size > MAX_NOTE_BYTES) throw oversized();
    const bytes = buffer.subarray(0, size);
    if (expectedSha256 !== undefined && createHash("sha256").update(bytes).digest("hex") !== expectedSha256) {
      throw new PatchError("TARGET_CHANGED");
    }
    const text = bytes.toString("utf8");
    if (text.includes("\0") || !Buffer.from(text).equals(bytes)) throw new PatchError("PATH_FORBIDDEN", "denied");
    return { target, bytes, text, info };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (!failed) setStage("target_close");
    try {
      closeSync(fd);
    } catch (error) {
      if (!failed) throw error;
    }
  }
}

function applyPatch(text: string, args: NotePatchArgs): string {
  // read_file presents LF. Match in the file's own convention without
  // rewriting untouched bytes or making mixed-EOL matches ambiguous.
  const crlf = text.includes("\r\n") && !/(?:^|[^\r])\n|\r(?!\n)/.test(text);
  const native = (part: string) => crlf ? part.replace(/\r?\n/g, "\r\n") : part;
  const target = native(args.target_text);
  const replacement = native(args.replacement_text);
  if (target === replacement) throw new PatchError("INVALID_ARGUMENTS", "denied");
  const at = text.indexOf(target);
  if (at < 0) throw new PatchError("TARGET_NOT_FOUND");
  if (text.indexOf(target, at + 1) >= 0) throw new PatchError("TARGET_AMBIGUOUS");
  const updated = text.slice(0, at) + replacement + text.slice(at + target.length);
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
  let stage: PatchStage | undefined;
  try {
    const relPath = validatePatch(ctx, args, deps);
    configuredWorkspace(args, deps);
    await checkPath(ipc, ctx, args, relPath);
    const note = readNote(configuredWorkspace(args, deps).root, relPath, (next) => { stage = next; });
    const updated = applyPatch(note.text, args);
    return {
      status: "pending_approval" as const,
      content: {
        ...args, mode: "patch", rel_path: relPath, diff_preview: diffPreview(relPath, note.text, updated),
        expected_sha256: createHash("sha256").update(note.bytes).digest("hex"),
        reason_code: "APPROVAL_REQUIRED",
        approval_prompt: "请核对笔记修订差异。确认后会先保留原文件备份。",
      },
    };
  } catch (error) {
    const { status, ...content } = patchFailure(error, "READ_FAILED", stage);
    return { status, content };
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
export function executeApprovedNotePatch(
  ctx: RequestContext, ipc: SavaletdClient, args: NotePatchParams, deps: ApprovedPatchDeps,
): Promise<NotePatchResult> {
  return applyApproved(ctx, ipc, args, deps, false);
}

// Independent of the model patch tool. The owner reviewed the complete replacement
// in the mobile inbox. Never use this path for a fragment or for a caller-supplied flag.
export function executeApprovedMobileRevision(
  ctx: RequestContext, ipc: SavaletdClient, args: NotePatchParams & { expected_sha256: string }, deps: ApprovedPatchDeps,
): Promise<NotePatchResult> {
  return applyApproved(ctx, ipc, args, deps, true);
}

async function applyApproved(
  ctx: RequestContext, ipc: SavaletdClient, args: NotePatchParams, deps: ApprovedPatchDeps, fullNote: boolean,
): Promise<NotePatchResult> {
  let relPath = args.rel_path;
  let pathCheck: PathCheck = "not_called";
  let backupPath: string | undefined;
  let bytesWritten = 0;
  const now = (deps.now ?? (() => new Date()))();
  let outcome: Pick<NotePatchResult, "status" | "reason_code" | "error_detail">;
  let stage: PatchStage | undefined;
  const setStage = (next: PatchStage) => { stage = next; };
  try {
    relPath = validatePatch(ctx, args, deps, fullNote ? 64 * 1024 : MAX_DIFF_BYTES);
    if (fullNote && (!/^Mobile-[0-9a-f-]{36}\.md$/.test(relPath) || !args.expected_sha256 ||
        args.replacement_text.length > 8192 || !args.replacement_text.trim() || !deps.still_enabled))
      throw new PatchError("INVALID_ARGUMENTS", "denied");
    if (args.confirmed_by !== ctx.viewer.user_id) throw new PatchError("CONFIRMATION_REQUIRED", "denied");
    if (args.expected_sha256 !== undefined &&
        (typeof args.expected_sha256 !== "string" || !/^[a-fA-F0-9]{64}$/.test(args.expected_sha256))) {
      throw new PatchError("INVALID_ARGUMENTS", "denied");
    }
    configuredWorkspace(args, deps);
    pathCheck = "denied";
    await checkPath(ipc, ctx, args, relPath);
    pathCheck = "allowed";
    if (deps.still_enabled?.() === false) throw new PatchError("ACTION_FORBIDDEN", "denied");
    const workspace = configuredWorkspace(args, deps);
    const note = readNote(workspace.root, relPath, setStage, args.expected_sha256?.toLowerCase());
    if (fullNote && note.text !== args.target_text) throw new PatchError("TARGET_CHANGED");
    const updated = applyPatch(note.text, args);
    if (!fullNote) diffPreview(relPath, note.text, updated);

    const id = randomUUID();
    const suffix = ".savalet-bak." + now.getTime() + "." + id;
    const temp = note.target + ".savalet-tmp." + id;
    setStage("backup_write");
    writeExclusive(note.target + suffix, note.bytes, 0o600);
    backupPath = relPath + suffix;
    setStage("scratch_write");
    writeExclusive(temp, updated, note.info.mode & 0o777);
    try {
      const current = readNote(workspace.root, relPath, setStage);
      // Recheck the identity and original bytes before replacing the current file.
      if (current.target !== note.target || current.info.dev !== note.info.dev ||
          current.info.ino !== note.info.ino || !current.bytes.equals(note.bytes)) {
        throw new PatchError("TARGET_CHANGED");
      }
      setStage("checkpoint");
      deps.before_write?.(relPath, note.bytes, Buffer.from(updated));
      setStage("rename");
      renameSync(temp, note.target);
    } catch (error) {
      discardScratchFile(temp);
      throw error;
    }
    bytesWritten = Buffer.byteLength(updated);
    outcome = { status: "success", reason_code: "ALLOWED" };
  } catch (error) {
    outcome = patchFailure(error, "WRITE_FAILED", stage);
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
