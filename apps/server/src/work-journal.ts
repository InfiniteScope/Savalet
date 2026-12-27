import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { IpcClientError, type RequestContext, type SavaletdClient, type ToolCall, type ToolResult } from "@savalet/contracts";
import { literalTargets, planWork, testEdit, type RootTarget } from "@savalet/orchestrator";
import { correctedOfficeSource, LOCAL_NOTES_PLUGIN_ID, LOCAL_NOTES_TOOL_NAME } from "@savalet/plugin-local-notes";
import { RESEARCH_AGENT_PLUGIN_ID } from "@savalet/plugin-research-agent";
import { effectiveVisibleScopes, evaluatePolicy, redactText } from "@savalet/policy-core";
import { currentVersion, digest, fileIdentity, readImage, replaceVersion, rootIdentity, version, WorkConflict } from "./work-files.ts";
import { comparisonBytes, quantityChanges, quantityFile, visibleText } from "./work-journal-quantities.ts";
import { writeLocalState } from "./local-state.ts";

type Stage = "running" | "approval" | "paused" | "verifying" | "completed" | "rolling_back" | "restoring" | "rolled_back" | "conflict";
type Fingerprint = string | null;
type FileState = {
  workspace: string; scope: string; identity: string; path: string; plugin: string;
  additionalWriter?: string;
  before: Fingerprint; after: string;
  packageIdentity?: string;
  // Before the first write or a further edit to this file, either side
  // of the rename may be present after a crash.
  pending?: Fingerprint;
  // Keep only digests of applied patch pairs, tied to this exact task/file.
  // A crash before the rename must not mark a proposal as committed.
  pendingPatch?: string;
  appliedPatches?: string[];
  originalRead?: string;
};
type Context = {
  id: string; owner: string; session: string; goal: string; partition: string | null;
  partitionBinding?: string;
  goalHash?: string; workspace?: string; attachments: string[]; strict: boolean; engineering: boolean;
  attempt: string; updated: number; stage: Stage; files: FileState[]; seen: string[];
  verification: "none" | "bytes" | "passed" | "failed";
  reason?: string; conflict?: string; required: boolean; addTests: boolean; bytes: number;
  expected?: string[];
  rootTargets?: RootTarget[];
  minimumFiles?: number;
  reviewAfterApproval?: boolean;
  testEdit?: boolean;
  readsBeforeWrite?: string[];
};
type Host = {
  data: string; ipc: SavaletdClient;
  workspace: (id: string) => { root: string; scope: string; visibility?:string } | undefined;
  partition?(id: string): { scope: string; roots: { id: string; root: string; added: string; writeScope: string | null }[] } | undefined;
  enabled: (plugin: string) => boolean;
  audit: (ctx: RequestContext, file: FileState, ok: boolean, failure?: "POLICY_ERROR") => void;
};
type Request = { allowed?: ReadonlySet<string>; partition: string | null; attachments: string[]; engineering: boolean; required: boolean; addTests: boolean;
  expected?: string[]; rootTargets?: RootTarget[]; minimumFiles?: number; reviewAfterApproval?: boolean };
export type WorkTicket = { id: string; attempt: string };
export class WorkCheckUnavailable extends Error {
  readonly code: "IPC_NETWORK_ERROR" | "IPC_TIMEOUT";
  constructor(code: WorkCheckUnavailable["code"]) {
    super(code);
    this.code = code;
  }
}
const valid = (id: string) => /^work_[a-f0-9]{32}$/.test(id);
// Optimistic concurrency only. Never expose the approval ticket's attempt ID.
const resumeRevision = (t: Context) => digest(JSON.stringify([t.id, t.attempt, t.stage, t.reason, t.updated]));
const key = (s: string) => process.platform === "win32" ? s.toLowerCase() : s;
const same = (file: FileState, workspace: string, path: string) =>
  file.workspace === workspace && key(file.path) === key(path);

// Bind an extra version check to the exact, live request object. It is not
// a read capability. The ordinary workspace reader owns policy, path checks,
// disk access, page limits and audit. No journal image is sent to a model.
type PackageCheck = (bytes: Buffer) => boolean;
const generatedPackages = new WeakMap<RequestContext,(workspace:string,path:string)=>PackageCheck|undefined>();
export function generatedOfficeCheck(ctx: RequestContext, workspace: string, path: string) {
  return generatedPackages.get(ctx)?.(workspace,path);
}

function patchId(target:unknown,replacement:unknown) {
  if (typeof target !== "string" || typeof replacement !== "string") return;
  return digest(JSON.stringify([target.replace(/\r\n/g,"\n"),replacement.replace(/\r\n/g,"\n")]));
}

function privateDir(parent: string, name: string) {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new WorkConflict();
  return path;
}

export function createWorkJournal(host: Host) {
  const active = new Set<string>();
  const fresh = new WeakMap<Context,Map<string,string>>();
  // A partition-level checkpoint must never infer its original roots from a
  // receipt, a shared visibility label, or the current directory list alone.
  // Only the digest is durable. Revalidate live identities and permissions.
  function partitionBinding(ctx: RequestContext, id: string, required: string[], allowed?: ReadonlySet<string>) {
    const partition = host.partition?.(id);
    if (!partition || partition.roots.length < 2 || !effectiveVisibleScopes(ctx).includes(partition.scope)) {
      throw new WorkConflict();
    }
    const ids = new Set(partition.roots.map(root => root.id));
    if (ids.size !== partition.roots.length || required.some(root => !ids.has(root)) ||
        (allowed && (allowed.size !== ids.size || [...ids].some(root => !allowed.has(root))))) throw new WorkConflict();
    const roots = partition.roots.map(root => [root.id, root.added, root.writeScope, rootIdentity(root.root)]);
    return digest(JSON.stringify([id, partition.scope, roots]));
  }
  function checkTarget(t: Context, ctx: RequestContext, target = ctx.location?.workspace_id, allowed?: ReadonlySet<string>) {
    if (t.workspace && target && t.workspace !== target) throw new WorkConflict();
    if (!t.partition || t.workspace) return;
    const required = t.files.map(f => f.workspace);
    if (target) required.push(target);
    if (!t.partitionBinding || t.partitionBinding !== partitionBinding(ctx, t.partition, required, allowed)) throw new WorkConflict();
  }
  const base = () => privateDir(privateDir(host.data, ".savalet"), "work");
  const bucket = (owner: string, session: string) => privateDir(base(), digest(JSON.stringify([owner, session])));
  const dir = (t: Context) => {
    if (!valid(t.id)) throw new WorkConflict();
    return privateDir(bucket(t.owner,t.session), t.id);
  };
  // Error handlers may themselves save a conflict. A failed checkpoint must
  // be reloaded from disk before any further writes from that attempt.
  const saveErrors = new WeakMap<Context, unknown>();
  function save(t: Context) {
    if (saveErrors.has(t)) throw saveErrors.get(t);
    const updated = Date.now();
    try {
      writeLocalState(join(dir(t), "state"), JSON.stringify({ ...t, updated }), { flush: true });
    } catch (error) {
      saveErrors.set(t, error);
      throw error;
    }
    t.updated = updated;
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
    // Older checkpoints could close at the first approval if names were in
    // different sentences. Only an intact original goal can reopen one.
    // Listing does not mutate disk. A resume still performs all version,
    // workspace, approval, account and permission checks before continuing.
    if (t.minimumFiles === undefined && t.stage === "completed" && t.files.length > 0 &&
        t.goalHash && digest(t.goal) === t.goalHash) {
      const goals = literalTargets(t.goal, planWork(t.goal));
      if (t.files.length < goals.minimum || (goals.outputs.size > 1 &&
          [...goals.outputs].some(path => !t.files.some(f => key(f.path) === key(path))))) {
        t.stage = "paused";
        t.reason = "CONTINUE";
        t.minimumFiles = goals.minimum;
        t.expected = [...goals.outputs];
        t.reviewAfterApproval = goals.reviewAfterApproval;
      }
    }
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
        (f.additionalWriter !== undefined && !host.enabled(f.additionalWriter)) ||
        rootIdentity(w.root) !== f.identity ||
        evaluatePolicy(ctx,"note.write",{owner_only:true,scope:w.scope,workspace_scope:w.scope,rel_path:f.path})
          .reason_code !== "APPROVAL_REQUIRED") throw new WorkConflict(f.path);
    return w.root;
  }
  async function authorize(ctx: RequestContext, f: FileState) {
    bind(ctx, f);
    let checked;
    try {
      checked = await host.ipc.checkPath({
        workspace_id:f.workspace, visible_scopes:effectiveVisibleScopes(ctx), rel_path:f.path, op:"write_note",
      });
    } catch (error) {
      // A transport failure has no policy verdict. Never reinterpret a daemon
      // response, including a denial carrying the same code, as a lost link.
      if (error instanceof IpcClientError && error.http_status === undefined && error.reason_code === undefined &&
          (error.code === "IPC_NETWORK_ERROR" || error.code === "IPC_TIMEOUT")) throw new WorkCheckUnavailable(error.code);
      throw error;
    }
    if (!checked.allowed || (checked.resolved_rel_path && checked.resolved_rel_path !== f.path)) {
      throw new WorkConflict(f.path);
    }
    return bind(ctx, f);
  }

  // Authorization of a write does not imply the old content was ever read.
  // Bind a full, unredacted runtime observation to the exact file image
  // supplied by the writer. Only the digest survives an approval or restart.
  function proof(t:Context,path:string,identity:string,scope:string,raw:string,visible:string) {
    return digest(JSON.stringify([t.id,t.owner,t.session,t.workspace,t.partition,identity,scope,path,raw,digest(visible)]));
  }
  function readable(ctx:RequestContext,workspace:string,path:string) {
    const w=host.workspace(workspace);
    const scope=w?.visibility ?? w?.scope;
    if (w && scope && effectiveVisibleScopes(ctx).includes(w.scope) &&
        effectiveVisibleScopes(ctx).includes(scope) &&
        evaluatePolicy(ctx,"index.read",{owner_only:true,scope,rel_path:path}).allowed) return {root:w.root,scope};
  }
  function bound(t:Context,ctx:RequestContext) {
    return active.has(t.id) && t.stage==="running" && ctx.viewer.role==="owner" && ctx.viewer.user_id===t.owner &&
      ctx.session_id===t.session && !ctx.strict_grounding && !t.strict && !t.attachments.length &&
      t.workspace && ctx.location?.workspace_id===t.workspace && t.goalHash===digest(ctx.message);
  }
  function recordRead(t:Context,ctx:RequestContext,call:ToolCall,result:ToolResult) {
    const path=call.arguments.rel_path;
    if (call.tool_name!=="workspace.read_file" || call.arguments.workspace_id!==t.workspace ||
        typeof path!=="string" || !quantityFile(path) || !t.workspace) return;
    const latest=fresh.get(t) ?? new Map<string,string>();
    latest.delete(path);
    fresh.set(t,latest);
    const r=result.content;
    if (!bound(t,ctx) || result.status!=="success" || result.truncated || result.next_cursor || r.truncated ||
        r.source!==undefined || r.workspace_id!==t.workspace || r.rel_path!==path || typeof r.content!=="string" ||
        r.start_line!==1 || (r.start_column??1)!==1 || r.end_line!==r.total_lines ||
        r.total_lines!==r.content.split("\n").length || r.content.length>comparisonBytes) return;
    try {
      const w=readable(ctx,t.workspace,path);
      if (!w) return;
      const raw=currentVersion(w.root,path);
      if (!raw) return;
      const id=proof(t,path,rootIdentity(w.root),w.scope,raw,r.content);
      latest.set(path,id);
      if (!t.files.some(f=>same(f,t.workspace!,path)) && !t.readsBeforeWrite?.includes(id)) {
        (t.readsBeforeWrite??=[]).push(id);
        if (t.readsBeforeWrite.length>24) t.readsBeforeWrite.shift();
      }
    } catch { /* No usable read witness. Normal read/write policy remains in effect. */ }
  }

  async function compare(t:Context,ctx:RequestContext) {
    const files=t.files.filter(f=>f.before!==null && quantityFile(f.path) && f.before!==f.after);
    if (!files.length) return [];
    if (files.length>6 || !bound(t,ctx)) return;
    const goals=literalTargets(ctx.message,planWork(ctx.message));
    if (!goals.compareEdits) return;
    try {
      for (const f of files) {
        if (f.pending!==undefined || f.workspace!==t.workspace ||
            !goals.outputs.has(f.path) || goals.creations.has(f.path) || !fresh.get(t)?.has(f.path) ||
            !readable(ctx,f.workspace,f.path)) return;
        if (!f.originalRead) return "missing_original" as const;
        await authorize(ctx,f);
        const allowed=await host.ipc.checkPath({
          workspace_id:f.workspace,visible_scopes:effectiveVisibleScopes(ctx),rel_path:f.path,op:"read",
        });
        if (!allowed.allowed || (allowed.resolved_rel_path!==undefined && allowed.resolved_rel_path!==f.path)) return;
      }
      if (!bound(t,ctx)) return;
      const result=[];
      for (const f of files) {
        const w=readable(ctx,f.workspace,f.path);
        if (!w || !f.before || currentVersion(bind(ctx,f),f.path)!==f.after) return;
        const before=visibleText(getImage(t,f.before)!);
        const after=visibleText(getImage(t,f.after)!);
        if (before===undefined || after===undefined ||
            proof(t,f.path,f.identity,w.scope,f.before,before)!==f.originalRead ||
            proof(t,f.path,f.identity,w.scope,f.after,after)!==fresh.get(t)?.get(f.path)) return;
        const changes=quantityChanges(f.path,before,after);
        if (!changes) return;
        result.push({path:f.path,changes});
      }
      return JSON.stringify(result).length<=3200 ? result : undefined;
    } catch { return; }
  }

  // The plugin calls this barrier after the policy and IPC checks, just before
  // mutation. Only exact bytes obtained from the authorized writer are stored.
  function repeatedPatch(t:Context,workspace:unknown,path:string,target:unknown,replacement:unknown) {
    const id=patchId(target,replacement);
    return !!(id && typeof workspace==="string" && t.files.some(f =>
      same(f,workspace,path) && f.pending===undefined && f.appliedPatches?.includes(id)));
  }
  function barrier(t: Context, ctx: RequestContext, workspace: string, plugin: string,
      operation?: {target_text:unknown;replacement_text:unknown}) {
    return (path: string, before: Buffer | null, after: Buffer) => {
      const w = host.workspace(workspace);
      if (!w || t.owner !== ctx.viewer.user_id || ctx.session_id !== t.session || t.stage !== "running") throw new WorkConflict(path);
      checkTarget(t, ctx, workspace);
      const destinations = t.rootTargets?.filter(item => key(item.path) === key(path));
      if (destinations?.length && !destinations.some(item => item.workspace === workspace)) throw new WorkConflict();
      const old = t.files.find(f => same(f, workspace, path));
      const original = version(before);
      if (old && (old.pending !== undefined || old.after !== original)) throw new WorkConflict(path);
      const id=operation && patchId(operation.target_text,operation.replacement_text);
      if (id && old?.appliedPatches?.includes(id)) throw new WorkConflict(path);
      // The same file may be created by local-notes and patched via research.
      // Keep the original image and require BOTH trusted writers to stay
      // enabled at every barrier, resume, verification and rollback.
      const writers = [LOCAL_NOTES_PLUGIN_ID, RESEARCH_AGENT_PLUGIN_ID];
      const crossing = old && old.plugin !== plugin;
      if (crossing && (!writers.includes(old.plugin) || !writers.includes(plugin) ||
          !host.enabled(plugin) || (old.additionalWriter && old.additionalWriter !== plugin))) throw new WorkConflict(path);
      const f: FileState = old ?? { workspace, path, plugin, scope:w.scope, identity:rootIdentity(w.root),
        before:original, after:"" };
      if (currentVersion(bind(ctx,f), path,f.packageIdentity) !== original) throw new WorkConflict(path);
      if (!old && t.files.length >= 80) throw new WorkConflict(path);
      if (before) storeImage(t,before);
      if (!old && before && original && t.readsBeforeWrite?.length && quantityFile(path)) {
        const text=visibleText(before);
        if (text!==undefined) {
          const read=proof(t,path,f.identity,w.visibility ?? w.scope,original,text);
          if (t.readsBeforeWrite.includes(read)) f.originalRead=read;
        }
      }
      const hash = storeImage(t,after);
      if (crossing) f.additionalWriter = plugin;
      f.pending = original;
      if (id) f.pendingPatch=id;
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
    } else if (f.pendingPatch) (f.appliedPatches ??= []).push(f.pendingPatch);
    delete f.pendingPatch;
    delete f.pending;
  }
  function settle(t: Context, ctx: RequestContext, success: boolean) {
    for (const f of [...t.files]) {
      if (f.pending === undefined) continue;
      const root=bind(ctx,f);
      const actual = currentVersion(root, f.path,f.packageIdentity);
      if (success && actual !== f.after) throw new WorkConflict(f.path);
      if (success && f.before===null && !f.packageIdentity && /\.(?:xlsx|pptx|docx)$/i.test(f.path))
        f.packageIdentity=fileIdentity(root,f.path);
      reconcile(t,f,actual);
      save(t);
    }
  }
  // This ephemeral source never enters a checkpoint or a future approval.
  // A candidate needs BOTH a new automatic creation and an independent,
  // authorized extraction of the exact generated bytes in this same turn.
  function officeCorrections(t:Context,ctx:RequestContext,targets:ReadonlySet<string>) {
    if (!bound(t,ctx) || t.files.length || ![...targets].some(path=>/\.(docx|xlsx|pptx)$/i.test(path))) return;
    const drafts=new Map<string,{source:string;version:string;page?:string}>();
    let stopped=false;
    function observe(request:RequestContext,call:ToolCall,result:ToolResult) {
      if (request!==ctx || stopped) return;
      if (result.status==="denied" || result.status==="cancelled") {
        drafts.clear();
        stopped=true;
        return;
      }
      const {rel_path:path,workspace_id:workspace,mode,content}=call.arguments;
      const actual=result.content;
      if (workspace!==t.workspace || typeof path!=="string" || !targets.has(path) ||
          !/\.(docx|xlsx|pptx)$/i.test(path) || !bound(t,ctx)) return;
      if (result.status!=="success" || actual.workspace_id!==workspace || actual.rel_path!==path || actual.package_verified!==true) {
        if (call.tool_name==="workspace.read_file") drafts.delete(path);
        return;
      }
      const f=t.files.find(item=>item.path===path && item.workspace===workspace);
      if (!f || f.before!==null || f.pending!==undefined || f.plugin!==LOCAL_NOTES_PLUGIN_ID || f.additionalWriter) return;
      if (call.tool_name===LOCAL_NOTES_TOOL_NAME && actual.auto_approved===true &&
          (mode==="create" || mode===undefined) && typeof content==="string") {
        drafts.set(path,{source:content,version:f.after});
      } else if (call.tool_name==="workspace.read_file" && actual.source==="local_parser" &&
                 typeof actual.content==="string" && actual.content.trim()) {
        const draft=drafts.get(path);
        if (draft && draft.version===f.after) draft.page=actual.content;
      }
    }
    function amendment(request:RequestContext,call:ToolCall) {
      const {rel_path:path,workspace_id:workspace,mode,content}=call.arguments;
      if (stopped || request!==ctx || call.tool_name!==LOCAL_NOTES_TOOL_NAME || mode!=="correct_generated" ||
          typeof path!=="string" || typeof workspace!=="string" || workspace!==t.workspace || !bound(t,ctx)) return;
      const draft=drafts.get(path);
      if (!draft?.page || !readable(ctx,workspace,path)) return;
      const source=correctedOfficeSource(extname(path).toLowerCase(),draft.source,draft.page,content);
      if (source) return {draft,path,workspace,source};
    }
    function prepare(request:RequestContext,call:ToolCall) {
      const edit=amendment(request,call);
      if (!edit) return;
      const {draft,path,workspace,source}=edit;
      drafts.delete(path);
      let used=false;
      return {
        // Run the corrected specification through the same plugin validation,
        // policy, audit, enabled checks, IPC and renderer as a new package.
        call:{...call,arguments:{...call.arguments,mode:"create",content:source}},
        commit:(rel:string,bytes:Buffer)=>{
          const f=t.files.find(item=>item.path===path && item.workspace===workspace);
          if (used || stopped || rel!==path || !bound(t,ctx) || !readable(ctx,workspace,path) ||
              !f || f.before!==null || f.pending!==undefined || f.plugin!==LOCAL_NOTES_PLUGIN_ID ||
              f.additionalWriter || !f.packageIdentity || f.after!==draft.version) throw new WorkConflict(path);
          used=true;
          const root=bind(ctx,f);
          // The existing journal entry keeps its original before=null.
          // Its immediately preceding package is only a crash-recovery point.
          barrier(t,ctx,workspace,LOCAL_NOTES_PLUGIN_ID)(path,getImage(t,draft.version),bytes);
          replaceVersion(root,path,draft.version,bytes,f.packageIdentity);
          f.packageIdentity=fileIdentity(root,path);
        },
      };
    }
    return {observe,prepare,menu:{
      available:()=>[...drafts].filter(([,d])=>d.page).map(([path])=>path),
      accepts:(call:ToolCall)=>!!amendment(ctx,call),
    }};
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
      // An approval binds the writer to its single target. For a proven
      // multi-root task, check each older receipt in its own original root.
      // This projection is used for verification only, never for a mutation.
      const verificationContext = (f: FileState): RequestContext =>
        action === "verify" && t.partitionBinding && t.partition && !t.workspace && ctx.location?.workspace_id
          ? { ...ctx, location: { kind: "local", workspace_id: f.workspace } }
          : ctx;
      if (!undo) checkTarget(t, ctx);
      const changes: { file: FileState; expected: Fingerprint; data: Buffer | null }[] = [];
      for (const f of files) {
        current = f;
        await authorize(verificationContext(f),f);
      }
      if (!undo) checkTarget(t, ctx);
      for (const f of files) {
        current = f;
        const actual = currentVersion(bind(verificationContext(f),f),f.path,f.packageIdentity);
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
        const root=bind(ctx,file);
        replaceVersion(root,file.path,expected,data,file.packageIdentity);
        if (file.packageIdentity && data) file.packageIdentity=fileIdentity(root,file.path);
        host.audit(ctx,file,true);
      }
      delete t.conflict;
      if (undo) {
        t.stage = "rolled_back";
        t.verification = "none";
      } else if (t.files.length && t.verification === "none") t.verification = "bytes";
      save(t);
    } catch (error) {
      if (current) host.audit(ctx,current,false,error instanceof WorkCheckUnavailable ? "POLICY_ERROR" : undefined);
      // Only a stable checkpoint before the *first* swap is safe to retry.
      // Post-write verification, interrupted batches and lost write receipts
      // stay blocked. A retry starts from disk and checks the entire set again.
      if (error instanceof WorkCheckUnavailable && ["paused", "approval", "completed", "rolled_back"].includes(t.stage) &&
          t.files.every(f => f.pending === undefined && f.pendingPatch === undefined)) {
        if (t.stage === "approval") {
          t.stage = "paused";
          t.reason = "CONTINUE";
          save(t);
        }
        throw error;
      }
      conflict(t,current);
    }
  }

  function view(t: Context) {
    if (saveErrors.has(t)) throw saveErrors.get(t);
    const running = active.has(t.id);
    const missingBinding = !!t.partition && !t.workspace && !t.partitionBinding && t.stage !== "completed";
    const stage = t.stage === "restoring" && running ? "running" : !running && ["running","verifying","rolling_back","restoring"].includes(t.stage) ? "paused" : t.stage;
    return {
      id:t.id, session_id:t.session, updated:t.updated, stage, goal:t.goal, partition_id:t.partition,
      resume_revision:resumeRevision(t),
      requires_auto: ["rolled_back","rolling_back","restoring"].includes(t.stage) && t.files.length > 0,
      workspace_id:t.workspace, strict_grounding:t.strict, attachment_ids:t.attachments,
      read_count:t.seen.length, files:t.files.map(f => f.path), verification:t.verification,
      reason:missingBinding ? "WORK_SCOPE_UNAVAILABLE" : t.reason, conflict:t.conflict, needs_verification:t.required,
      plan: ["inspect", t.engineering ? "implement" : "write", ...(t.addTests ? ["tests"] : []),
        "verify", ...(t.required ? ["execute"] : []), "deliver"],
      inspected: t.seen,
      can_resume: !missingBinding && !running && stage !== "completed" && stage !== "conflict" && (!t.goalHash || digest(t.goal) === t.goalHash),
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
  async function begin(ctx: RequestContext, req: Request, auto: boolean, resume?: string, revision?: string) {
    if (ctx.viewer.role !== "owner" || !ctx.session_id) throw new WorkConflict();
    const { allowed, ...fields } = req;
    const t: Context = resume ? load(ctx.viewer.user_id,ctx.session_id,resume) : {
      ...fields, id:"work_"+randomUUID().replaceAll("-",""), owner:ctx.viewer.user_id, session:ctx.session_id,
      goalHash:digest(ctx.message), goal:redactText(ctx.message,{preserve_line_breaks:true}), workspace:ctx.location?.workspace_id,
      strict:!!ctx.strict_grounding, updated:0, attempt:"", stage:"running", files:[], seen:[], verification:"none", bytes:0,
    };
    // No await between loading this checkpoint, testing the precondition and
    // taking the active slot. An old review can never replay a cancelled action.
    if (revision !== undefined && (!resume || t.reason === "CANCELLED" || resumeRevision(t) !== revision)) {
      throw new WorkConflict();
    }
    if (active.has(t.id) || (resume && (t.goal !== ctx.message || (t.goalHash && digest(ctx.message) !== t.goalHash) ||
        (allowed && t.files.some(f => !allowed.has(f.workspace))) || t.stage === "completed" || t.stage === "conflict" ||
        t.partition !== req.partition || t.workspace !== ctx.location?.workspace_id || t.strict !== !!ctx.strict_grounding ||
        JSON.stringify(t.attachments) !== JSON.stringify(req.attachments)))) throw new WorkConflict();
    const restore = ["rolled_back", "rolling_back", "restoring"].includes(t.stage);
    if (restore && t.files.length && !auto) throw new WorkConflict();
    if (t.partition && !t.workspace) {
      if (!allowed) throw new WorkConflict();
      if (resume) checkTarget(t, ctx, undefined, allowed);
      else t.partitionBinding = partitionBinding(ctx, t.partition, [], allowed);
    }
    active.add(t.id);
    try {
      t.attempt = randomUUID();
      delete t.readsBeforeWrite;
      if (resume) await transition(t,ctx,restore ? "resume" : "verify");
      if (resume && t.goalHash === digest(ctx.message)) {
        // Re-plan only from an intact goal. An older parser sometimes counted
        // a labelled starting document as a missing deliverable. Only retire
        // a target now known to be input-only. Preserve all other obligations.
        const goals = literalTargets(ctx.message,planWork(ctx.message));
        const expected = new Set(t.expected?.filter(p => !goals.inputs.has(p) || goals.outputs.has(p)));
        for (const path of req.expected ?? []) expected.add(path);
        t.expected = [...expected];
        t.rootTargets ??= req.rootTargets;
        t.minimumFiles = Math.max(t.minimumFiles ?? 0,req.minimumFiles ?? 0);
        t.reviewAfterApproval ||= req.reviewAfterApproval;
      }
      if (resume && t.addTests) t.testEdit = hasTests(t);
      t.stage = "running";
      delete t.reason;
      save(t);
      if (bound(t,ctx)) generatedPackages.set(ctx,(workspace,path)=>{
        if (workspace !== t.workspace || !/\.(?:docx|xlsx|pptx)$/i.test(path)) return;
        const f = t.files.find(file => file.workspace === workspace && file.path === path);
        if (!f || f.pending !== undefined || f.before !== null || f.plugin !== LOCAL_NOTES_PLUGIN_ID ||
            f.additionalWriter !== undefined) return;
        const expected = f.after;
        return bytes => {
          try {
            return !!bound(t,ctx) && !!readable(ctx,workspace,path) && f.pending === undefined &&
              expected === f.after && digest(bytes) === expected && currentVersion(bind(ctx,f),path,f.packageIdentity) === expected;
          } catch { return false; }
        };
      });
      return t;
    } catch (error) { active.delete(t.id); throw error; }
  }
  function note(t: Context, path: string) {
    if (path.length > 256 || t.seen.includes(path) || t.seen.length >= 80) return;
    t.seen.push(redactText(path));
    save(t);
  }
  function hasTests(t: Context) {
    return t.addTests && t.files.some(f => f.pending === undefined && f.after !== f.before &&
      (testEdit(f.path) || testEdit(f.path, getImage(t, f.after)?.toString(), getImage(t, f.before)?.toString())));
  }
  async function finish(t: Context, ctx: RequestContext, auto: boolean, error?: string, approval = false, reviewPending = false) {
    generatedPackages.delete(ctx);
    if (error === "ABORTED") approval = false;
    try {
      // The goal list can only prevent completion. Approval of one file is
      // never approval of another; automatic batches stay all-or-nothing.
      const settled = t.files.filter(f => (!t.workspace || f.workspace === t.workspace) && f.pending === undefined);
      if (!approval && !error && t.files.length && (settled.length < (t.minimumFiles ?? 0) ||
          t.rootTargets?.some(item => !settled.some(f => same(f, item.workspace, item.path))) ||
          t.expected?.some(path => !settled.some(f => key(f.path) === key(path))))) {
        error = auto ? "WORK_INCOMPLETE" : "CONTINUE";
      }
      t.reason = error;
      if (error && auto && t.files.length) {
        await transition(t,ctx,"rollback");
      } else {
        t.stage = "verifying";
        await transition(t,ctx,"verify");
        t.stage = approval ? "approval" : error || !t.files.length || (t.required && t.verification !== "passed") ? "paused" : "completed";
        if (!error && !approval && t.required && t.verification !== "passed") t.reason = "TESTS_PENDING";
        if (t.stage === "completed" && t.addTests && !hasTests(t)) {
          t.stage = "paused";
          t.reason = "CONTINUE";
        }
        // Only pause *after* every ordinary completion check, including
        // the actual disk versions. A semantic review cannot mask failure.
        if (t.stage === "completed" && reviewPending) {
          t.stage = "paused";
          t.reason = "WORK_REVIEW_PENDING";
        }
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
      save(t);
    } finally { active.delete(id); }
    return view(t);
  }
  async function confirm(ctx: RequestContext, ticket: WorkTicket, target = ctx.location?.workspace_id) {
    const t = load(ctx.viewer.user_id,ctx.session_id,ticket.id);
    if (active.has(t.id) || t.attempt !== ticket.attempt || t.stage !== "approval") throw new WorkConflict();
    checkTarget(t, ctx, target);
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
      !verifier && (t.engineering || t.reviewAfterApproval) ? "CONTINUE" : undefined);
  }
  function cancel(owner: string, session: string, ticket: WorkTicket, reason: "CANCELLED" | "ABORTED" = "CANCELLED") {
    const t = load(owner,session,ticket.id);
    if (t.attempt === ticket.attempt && t.stage === "approval" && !active.has(t.id)) {
      t.stage = "paused";
      t.reason = reason;
      save(t);
    }
  }
  return {begin,finish,note,recordRead,compare,officeCorrections,view,barrier,repeatedPatch,settle,confirm,confirmed,cancel,list,rollback,forget,busy};
}
export type WorkRun = Awaited<ReturnType<ReturnType<typeof createWorkJournal>["begin"]>>;
export type OfficeCorrections = ReturnType<ReturnType<typeof createWorkJournal>["officeCorrections"]>;
