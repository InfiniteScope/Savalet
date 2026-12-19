import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RequestContext, SavaletdClient } from "@savalet/contracts";
import { effectiveVisibleScopes, evaluatePolicy, redactText } from "@savalet/policy-core";
import { currentVersion, digest, readImage, replaceVersion, rootIdentity, version, WorkConflict } from "./work-files.ts";

type Stage = "running" | "approval" | "paused" | "verifying" | "completed" | "rolling_back" | "restoring" | "rolled_back" | "conflict";
type Fingerprint = string | null;
type FileState = {
  workspace: string; scope: string; identity: string; path: string; plugin: string;
  before: Fingerprint; after: string;
  // Before the first write or a further edit to this file, either side
  // of the rename may be present after a crash.
  pending?: Fingerprint;
};
type Context = {
  id: string; owner: string; session: string; goal: string; partition: string | null;
  goalHash?: string; workspace?: string; attachments: string[]; strict: boolean; engineering: boolean;
  attempt: string; updated: number; stage: Stage; files: FileState[]; seen: string[];
  verification: "none" | "bytes" | "passed" | "failed";
  reason?: string; conflict?: string; required: boolean; addTests: boolean; bytes: number;
};
type Host = {
  data: string; ipc: SavaletdClient;
  workspace: (id: string) => { root: string; scope: string } | undefined;
  enabled: (plugin: string) => boolean;
  audit: (ctx: RequestContext, file: FileState, ok: boolean) => void;
};
type Request = { allowed?: ReadonlySet<string>; partition: string | null; attachments: string[]; engineering: boolean; required: boolean; addTests: boolean };
export type WorkTicket = { id: string; attempt: string };
const valid = (id: string) => /^work_[a-f0-9]{32}$/.test(id);
const key = (s: string) => process.platform === "win32" ? s.toLowerCase() : s;
const same = (file: FileState, workspace: string, path: string) =>
  file.workspace === workspace && key(file.path) === key(path);

function privateDir(parent: string, name: string) {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new WorkConflict();
  return path;
}

export function createWorkJournal(host: Host) {
  const active = new Set<string>();
  const base = () => privateDir(privateDir(host.data, ".savalet"), "work");
  const bucket = (owner: string, session: string) => privateDir(base(), digest(JSON.stringify([owner, session])));
  const dir = (t: Context) => {
    if (!valid(t.id)) throw new WorkConflict();
    return privateDir(bucket(t.owner,t.session), t.id);
  };
  function save(t: Context) {
    t.updated = Date.now();
    const root = dir(t);
    const tmp = join(root, randomUUID() + ".part");
    writeFileSync(tmp, JSON.stringify(t), { flag: "wx", mode: 0o600, flush: true });
    renameSync(tmp, join(root, "state"));
    return t;
  }
  function load(owner: string, session: string, id: string) {
    if (typeof id !== "string" || !valid(id) || !session) throw new WorkConflict();
    const path = join(bucket(owner, session), id);
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new WorkConflict();
    const bytes = readImage(join(path,"state"), 1024*1024);
    if (!bytes) throw new WorkConflict();
    const t: Context = JSON.parse(bytes.toString());
    if (id !== t.id || session !== t.session || owner !== t.owner) throw new WorkConflict();
    return t;
  }
  function storeImage(t: Context, data: Buffer) {
    const hash = digest(data);
    const location = join(dir(t), hash);
    if (!existsSync(location)) {
      if (t.bytes + data.length > 48 * 1024 * 1024) throw new WorkConflict();
      writeFileSync(location, data, { flag:"wx", mode:0o600, flush:true });
      t.bytes += data.length;
    }
    if (version(readImage(location)) !== hash) throw new WorkConflict();
    return hash;
  }
  function getImage(t: Context, hash: Fingerprint) {
    if (hash === null) return null;
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new WorkConflict();
    const data = readImage(join(dir(t),hash));
    if (!data || digest(data) !== hash) throw new WorkConflict();
    return data;
  }
  function bind(ctx: RequestContext, f: FileState) {
    const w = host.workspace(f.workspace);
    if (!w || w.scope !== f.scope || ctx.viewer.role !== "owner" ||
        (ctx.location?.workspace_id && ctx.location.workspace_id !== f.workspace) ||
        !effectiveVisibleScopes(ctx).includes(f.scope) || !host.enabled(f.plugin) ||
        rootIdentity(w.root) !== f.identity ||
        evaluatePolicy(ctx,"note.write",{owner_only:true,scope:w.scope,workspace_scope:w.scope,rel_path:f.path})
          .reason_code !== "APPROVAL_REQUIRED") throw new WorkConflict(f.path);
    return w.root;
  }
  async function authorize(ctx: RequestContext, f: FileState) {
    bind(ctx, f);
    const checked = await host.ipc.checkPath({
      workspace_id:f.workspace, visible_scopes:effectiveVisibleScopes(ctx), rel_path:f.path, op:"write_note",
    });
    if (!checked.allowed || (checked.resolved_rel_path && checked.resolved_rel_path !== f.path)) {
      throw new WorkConflict(f.path);
    }
    return bind(ctx, f);
  }

  // The plugin calls this barrier after the policy and IPC checks, just before
  // mutation. Only exact bytes obtained from the authorized writer are stored.
  function barrier(t: Context, ctx: RequestContext, workspace: string, plugin: string) {
    return (path: string, before: Buffer | null, after: Buffer) => {
      const w = host.workspace(workspace);
      if (!w || t.owner !== ctx.viewer.user_id || ctx.session_id !== t.session || t.stage !== "running") throw new WorkConflict(path);
      const old = t.files.find(f => same(f, workspace, path));
      const original = version(before);
      if (old && (old.after !== original || old.plugin !== plugin)) throw new WorkConflict(path);
      const f: FileState = old ?? { workspace, path, plugin, scope:w.scope, identity:rootIdentity(w.root),
        before:original, after:"" };
      if (currentVersion(bind(ctx,f), path) !== original) throw new WorkConflict(path);
      if (!old && t.files.length >= 80) throw new WorkConflict(path);
      if (before) storeImage(t,before);
      const hash = storeImage(t,after);
      f.pending = original;
      f.after = hash;
      if (!old) t.files.push(f);
      t.verification = "none";
      save(t);
    };
  }
  function reconcile(t: Context, f: FileState, actual: Fingerprint) {
    if (f.pending === undefined) return;
    if (actual !== f.after) {
      if (actual !== f.pending) throw new WorkConflict(f.path);
      if (actual === f.before) t.files.splice(t.files.indexOf(f),1);
      else if (actual !== null) f.after = actual;
    }
    delete f.pending;
  }
  function settle(t: Context, ctx: RequestContext, success: boolean) {
    for (const f of [...t.files]) {
      if (f.pending === undefined) continue;
      const actual = currentVersion(bind(ctx,f), f.path);
      if (success && actual !== f.after) throw new WorkConflict(f.path);
      reconcile(t,f,actual);
      save(t);
    }
  }
  function conflict(t: Context, file?: FileState) {
    t.stage = "conflict";
    t.conflict = file?.path;
    save(t);
    throw new WorkConflict(file?.path);
  }

  // Preflight the whole set before touching any file. No await between the
  // identity/content recheck and a replacement. Retrying an interrupted swap
  // is safe on either recorded version, never on a third-party change.
  async function transition(t: Context, ctx: RequestContext, action: "verify" | "rollback" | "resume") {
    const undo = action === "rollback";
    let current: FileState | undefined;
    try {
      const files = [...t.files];
      if (undo) files.reverse();
      const changes: { file: FileState; expected: Fingerprint; data: Buffer | null }[] = [];
      for (const f of files) {
        current = f;
        await authorize(ctx,f);
      }
      for (const f of files) {
        current = f;
        const actual = currentVersion(bind(ctx,f),f.path);
        reconcile(t,f,actual);
        if (!t.files.includes(f)) continue;
        const next = undo ? f.before : f.after;
        if (actual === next) continue;
        if (action === "verify" || actual !== (undo ? f.after : f.before)) throw new WorkConflict(f.path);
        changes.push({file:f,expected:actual,data:getImage(t,next)});
      }
      if (undo) t.stage = "rolling_back";
      if (action === "resume") t.stage = "restoring";
      save(t);
      for (const {file,expected,data} of changes) {
        current = file;
        replaceVersion(bind(ctx,file),file.path,expected,data);
        host.audit(ctx,file,true);
      }
      delete t.conflict;
      if (undo) {
        t.stage = "rolled_back";
        t.verification = "none";
      } else if (t.files.length && t.verification === "none") t.verification = "bytes";
      save(t);
    } catch {
      if (current) host.audit(ctx,current,false);
      conflict(t,current);
    }
  }

  function view(t: Context) {
    const running = active.has(t.id);
    const stage = t.stage === "restoring" && running ? "running" : !running && ["running","verifying","rolling_back","restoring"].includes(t.stage) ? "paused" : t.stage;
    return {
      id:t.id, session_id:t.session, updated:t.updated, stage, goal:t.goal, partition_id:t.partition,
      requires_auto: ["rolled_back","rolling_back","restoring"].includes(t.stage) && t.files.length > 0,
      workspace_id:t.workspace, strict_grounding:t.strict, attachment_ids:t.attachments,
      read_count:t.seen.length, files:t.files.map(f => f.path), verification:t.verification,
      reason:t.reason, conflict:t.conflict, needs_verification:t.required,
      plan: ["inspect", t.engineering ? "implement" : "write", ...(t.addTests ? ["tests"] : []),
        "verify", ...(t.required ? ["execute"] : []), "deliver"],
      inspected: t.seen,
      can_resume: !running && stage !== "completed" && stage !== "conflict" && (!t.goalHash || digest(t.goal) === t.goalHash),
      can_rollback: !running && t.files.length > 0 && stage !== "rolled_back",
    };
  }
  function ids(ctx: RequestContext) {
    if (ctx.viewer.role !== "owner" || !ctx.session_id) return [];
    const parent = join(host.data,".savalet","work",digest(JSON.stringify([ctx.viewer.user_id,ctx.session_id])));
    if (!existsSync(parent)) return [];
    return readdirSync(bucket(ctx.viewer.user_id,ctx.session_id)).filter(valid);
  }
  function busy(ctx: RequestContext) {
    return ids(ctx).some(id => active.has(id));
  }
  // Remove only files created by this journal inside the bound private bucket.
  // Never follow links or remove any workspace files during session deletion.
  function forget(ctx: RequestContext) {
    for (const id of ids(ctx)) {
      if (active.has(id)) throw new WorkConflict();
      const root = privateDir(bucket(ctx.viewer.user_id,ctx.session_id), id);
      for (const name of readdirSync(root)) {
        if (!/^(?:state|[a-f0-9]{64}|[a-f0-9-]{36}\.part)$/.test(name)) continue;
        const file = join(root, name);
        if (lstatSync(file).isFile()) unlinkSync(file);
      }
      if (!readdirSync(root).length) rmdirSync(root);
    }
  }
  function list(ctx: RequestContext) {
    const items = [];
    for (const id of ids(ctx)) {
      try {
        const t = load(ctx.viewer.user_id,ctx.session_id,id);
        if (t.files.every(f => effectiveVisibleScopes(ctx).includes(f.scope))) items.push(view(t));
      } catch { /* A damaged checkpoint must not block other tasks. */ }
    }
    return items.sort((a,b)=>b.updated-a.updated).slice(0,20);
  }
  async function begin(ctx: RequestContext, req: Request, auto: boolean, resume?: string) {
    if (ctx.viewer.role !== "owner" || !ctx.session_id) throw new WorkConflict();
    const { allowed, ...fields } = req;
    const t: Context = resume ? load(ctx.viewer.user_id,ctx.session_id,resume) : {
      ...fields, id:"work_"+randomUUID().replaceAll("-",""), owner:ctx.viewer.user_id, session:ctx.session_id,
      goalHash:digest(ctx.message), goal:redactText(ctx.message,{preserve_line_breaks:true}), workspace:ctx.location?.workspace_id,
      strict:!!ctx.strict_grounding, updated:0, attempt:"", stage:"running", files:[], seen:[], verification:"none", bytes:0,
    };
    if (active.has(t.id) || (resume && (t.goal !== ctx.message || (t.goalHash && digest(ctx.message) !== t.goalHash) ||
        (allowed && t.files.some(f => !allowed.has(f.workspace))) || t.stage === "completed" || t.stage === "conflict" ||
        t.partition !== req.partition || t.workspace !== ctx.location?.workspace_id || t.strict !== !!ctx.strict_grounding ||
        JSON.stringify(t.attachments) !== JSON.stringify(req.attachments)))) throw new WorkConflict();
    const restore = ["rolled_back", "rolling_back", "restoring"].includes(t.stage);
    if (restore && t.files.length && !auto) throw new WorkConflict();
    active.add(t.id);
    try {
      t.attempt = randomUUID();
      if (resume) await transition(t,ctx,restore ? "resume" : "verify");
      t.stage = "running";
      delete t.reason;
      save(t);
      return t;
    } catch (error) { active.delete(t.id); throw error; }
  }
  function note(t: Context, path: string) {
    if (path.length > 256 || t.seen.includes(path) || t.seen.length >= 80) return;
    t.seen.push(redactText(path));
    save(t);
  }
  async function finish(t: Context, ctx: RequestContext, auto: boolean, error?: string, approval = false) {
    try {
      t.reason = error;
      if (error && auto && t.files.length) {
        await transition(t,ctx,"rollback");
      } else {
        t.stage = "verifying";
        await transition(t,ctx,"verify");
        t.stage = approval ? "approval" : error || !t.files.length || (t.required && t.verification !== "passed") ? "paused" : "completed";
        if (!error && !approval && t.required && t.verification !== "passed") t.reason = "TESTS_PENDING";
        save(t);
      }
    } catch {
      t.stage = "conflict";
      save(t);
    } finally { active.delete(t.id); }
    return view(t);
  }
  async function rollback(ctx: RequestContext, id: string) {
    const t = load(ctx.viewer.user_id,ctx.session_id,id);
    if (active.has(id) || !t.files.length) throw new WorkConflict();
    if (t.stage === "rolled_back") return view(t);
    active.add(id);
    try {
      t.attempt = randomUUID();
      await transition(t,ctx,"rollback");
      t.reason = "OWNER_ROLLBACK";
      return view(save(t));
    } finally { active.delete(id); }
  }
  async function confirm(ctx: RequestContext, ticket: WorkTicket) {
    const t = load(ctx.viewer.user_id,ctx.session_id,ticket.id);
    if (active.has(t.id) || t.attempt !== ticket.attempt || t.stage !== "approval") throw new WorkConflict();
    active.add(t.id);
    try {
      // The user may leave a proposal open while editing another task file.
      // Verify the whole task before running a script or the next approved write.
      if (t.files.length) await transition(t, ctx, "verify");
      t.stage = "running";
      return save(t);
    } catch (error) {
      active.delete(t.id);
      throw error;
    }
  }
  async function confirmed(t: Context, ctx: RequestContext, ok: boolean, verifier = false) {
    if (verifier) {
      t.required = true;
      t.verification = ok ? "passed" : "failed";
    }
    // Controlled edits never inherit an old auto-write grant. A failed verifier
    // keeps the rollback choice explicit because the script may also have edited files.
    try { settle(t,ctx,ok); } catch { ok = false; }
    return finish(t,ctx,false,!ok ? (verifier ? "TEST_FAILED" : "APPROVAL_FAILED") :
      !verifier && t.engineering ? "CONTINUE" : undefined);
  }
  function cancel(owner: string, session: string, ticket: WorkTicket) {
    const t = load(owner,session,ticket.id);
    if (t.attempt === ticket.attempt && t.stage === "approval" && !active.has(t.id)) {
      t.stage = "paused";
      t.reason = "CANCELLED";
      save(t);
    }
  }
  return {begin,finish,note,view,barrier,settle,confirm,confirmed,cancel,list,rollback,forget,busy};
}
export type WorkRun = Awaited<ReturnType<ReturnType<typeof createWorkJournal>["begin"]>>;
