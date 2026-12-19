import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { desktopDataParent } from "@savalet/contracts/desktop-paths";
import { isPublicWorkspace, type WorkspaceConfig } from "./config.ts";
import { pathsOverlap, resolveWorkspaceDirectory, workspacePathKey } from "./local-directory.ts";
import {
  available, capture, checkDir, describe, digest, plain, readText, replaceFiles, selection,
  subset, TransferError, validate, writeAtomic, type Section, type Snapshot,
} from "./transfer-snapshot.ts";

type Context = {
  cwd: string;
  dataDir: string;
  workspaces: WorkspaceConfig[];
  locationsDir?: string;
  attached?: boolean;
};
const filename = "savalet-backup.json";
const bundleLimit = 300 * 1024 * 1024;
const locationDir = () => desktopDataParent();
const transferDir = (ctx: Context) => join(ctx.dataDir, "transfers");
const registryFile = (root: string) => join(root, "Savalet", "data-locations.json");
const stamp = () => new Date().toISOString().replace(/[-:.]/g, "") + "-" + randomUUID().slice(0, 8);
const sameDir = (a: string, b: string) => !relative(resolve(a), resolve(b));
const normalizeRoots = (ctx: Context) => ctx.workspaces.map(w => ({ ...w, path: resolve(ctx.cwd, w.path) }));

function remembered(root: string): string[] {
  try {
    const paths = JSON.parse(readText(registryFile(root), 16384));
    return Array.isArray(paths) ? paths.filter(p => typeof p === "string").slice(0, 12) : [];
  } catch { return []; }
}

// Record only a path on this device. This lets an installed desktop find a
// development checkout on any drive without crawling user folders.
export function rememberDataLocation(dir: string, root = locationDir()) {
  try {
    const path = checkDir(dir);
    const previous = remembered(root);
    if (previous[0] === path) return;
    const file = registryFile(root);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    checkDir(dirname(file));
    writeAtomic(file, JSON.stringify([path, ...previous.filter(p => !sameDir(p, path))].slice(0, 12)));
  } catch { /* discovery is optional */ }
}

type Bundle = {
  format: "savalet.backup.v1";
  created: string;
  reason: "manual" | "safety";
  snapshot: Snapshot;
};
function pack(data: unknown) {
  const serialized = JSON.stringify({ data, sha256: digest(data) });
  if (Buffer.byteLength(serialized) > bundleLimit) throw new TransferError("数据过多，请分批备份。");
  return serialized;
}
function unpack<T>(path: string): T {
  const wrapper = JSON.parse(readText(path, bundleLimit));
  if (!wrapper?.data || wrapper.sha256 !== digest(wrapper.data)) throw new TransferError("校验失败，文件可能已修改或损坏。");
  return wrapper.data as T;
}

function backup(ctx: Context, snapshot: Snapshot, reason: Bundle["reason"]) {
  const dir = join(transferDir(ctx), reason + "-" + stamp());
  const data: Bundle = { format: "savalet.backup.v1", created: new Date().toISOString(), reason, snapshot };
  const payload = pack(data);
  mkdirSync(dir, { mode: 0o700 });
  try {
    writeAtomic(join(dir, filename), payload);
    writeAtomic(join(dir, "summary.json"), JSON.stringify({ created: data.created, sections: snapshot.sections }));
  } catch (error) {
    // This folder was created exclusively for the current operation.
    rmSync(join(dir, filename), { force: true });
    throw error;
  }
  return dir;
}
function loadBackup(dir: string) {
  const bundle = unpack<Bundle>(join(dir, filename));
  if (bundle.format !== "savalet.backup.v1" || !["manual", "safety"].includes(bundle.reason) ||
      !Number.isFinite(Date.parse(bundle.created))) throw new TransferError("不支持此备份版本。");
  validate(bundle.snapshot);
  return bundle;
}

function prepareDir(ctx: Context, create: boolean) {
  const root = transferDir(ctx);
  checkDir(ctx.dataDir);
  if (!plain(root, true) && create) mkdirSync(root, { mode: 0o700 });
  return root;
}

function sourceDir(input: unknown, ctx: Context) {
  if (typeof input !== "string" || input.trim().length > 2048) throw new TransferError("请选择数据来源。");
  const picked = input.trim();
  const dir = checkDir(basename(picked) === filename ? dirname(picked) : picked);
  for (const path of [dir, join(dir, ".savalet", "data"), join(dir, "data")]) {
    if (!existsSync(path)) continue;
    const source = checkDir(path);
    if (sameDir(source, ctx.dataDir)) throw new TransferError("这是当前数据目录，请选择旧版数据或备份。");
    if (plain(join(source, filename))) return { path: source, backup: true };
    if (available(source).length) return { path: source, backup: false };
  }
  throw new TransferError("未找到可迁移的数据。请选择旧版的 .savalet/data 或备份文件夹。");
}

type Location = { path: string; kind: "previous" | "manual" | "safety"; sections: Section[]; created?: string };
function inspect(input: unknown, ctx: Context): Location {
  const source = sourceDir(input, ctx);
  if (!source.backup) return { path: source.path, kind: "previous", sections: available(source.path) };
  const bundle = loadBackup(source.path);
  return { path: source.path, kind: bundle.reason, sections: bundle.snapshot.sections, created: bundle.created };
}

function discover(ctx: Context) {
  const locations: Location[] = [];
  const root = ctx.locationsDir ?? locationDir();
  const dir = prepareDir(ctx, false);
  const legacyRoot = join(homedir(), ".local", "share");
  const previous = !ctx.locationsDir && process.platform !== "win32" && !sameDir(root, legacyRoot)
    ? remembered(legacyRoot) : [];
  const candidates = [...remembered(root), ...previous, join(root, "io.infinitescope.savalet", ".savalet", "data"),
    join(homedir(), ".savalet", "data"), join(ctx.cwd, ".savalet", "data")];
  const seen = new Set([workspacePathKey(ctx.dataDir)]);
  for (const path of [...candidates, ctx.dataDir]) {
    if (!existsSync(path)) continue;
    try {
      const resolved = checkDir(path);
      const key = workspacePathKey(resolved);
      if (!seen.has(key)) {
        seen.add(key);
        locations.push(inspect(resolved, ctx));
      }
      const legacy = dirname(resolved);
      if (basename(legacy) === ".savalet") {
        for (const name of readdirSync(legacy).filter(n => /^backup-[\d-]+$/.test(n)).sort().reverse().slice(0, 10)) {
          const entry = join(legacy, name);
          if (!seen.has(workspacePathKey(entry))) {
            seen.add(workspacePathKey(entry));
            try { locations.push(inspect(entry, ctx)); } catch { /* not a complete legacy copy */ }
          }
        }
      }
      const backups = join(resolved, "transfers");
      if (plain(backups, true)) {
        for (const name of readdirSync(backups).filter(n => /^(manual|safety)-[a-z0-9-]+$/i.test(n))) {
          const path = join(backups, name);
          if (seen.has(workspacePathKey(path))) continue;
          seen.add(workspacePathKey(path));
          try {
            checkDir(path);
            if (!plain(join(path, filename))) continue;
            const meta = JSON.parse(readText(join(path, "summary.json"), 4096));
            locations.push({ path, kind: name.startsWith("safety") ? "safety" : "manual",
              created: String(meta.created), sections: selection(meta.sections) });
          } catch { /* an incomplete backup must not appear as usable */ }
        }
      }
    } catch { /* a stale, disconnected or linked location is not a source */ }
  }
  const receipt = join(dir, "result.json");
  return { locations: locations.sort((a,b) => (b.created ?? "").localeCompare(a.created ?? "")),
    available: available(ctx.dataDir), directory: dir,
    pending: plain(join(dir, "pending.json")),
    result: plain(receipt) ? JSON.parse(readText(receipt, 16384)) : null };
}

function rootPlan(snapshot: Snapshot, ctx: Context) {
  const current = normalizeRoots(ctx);
  const next = [...current];
  const details: { path: string; state: "existing" | "readonly" | "skip"; reason?: string }[] = [];
  for (const root of snapshot.workspaces) {
    const prior = next.find(w => w.id === root.id || sameDir(w.path, root.path));
    if (prior && sameDir(prior.path, root.path) && prior.id === root.id && prior.visibility === root.visibility) {
      details.push({ path: root.path, state: "existing" });
      continue;
    }
    const target = resolveWorkspaceDirectory(root.path, ctx.cwd, "quick-attach", false);
    const reason = prior ? "目录或标识与现有分区冲突"
      : root.visibility !== "owner-private" && !/^ws:[a-zA-Z0-9_.:-]+$/.test(root.visibility) ? "公开或非个人目录"
      : !target.ok ? "目录不存在、含链接或受保护"
      : pathsOverlap(ctx.dataDir, target.path) ||
        next.some(w => isPublicWorkspace(w.visibility) && pathsOverlap(w.path, target.path)) ? "与受保护目录重叠"
      : undefined;
    if (reason || !target.ok) {
      details.push({ path: root.path, state: "skip", reason: reason ?? "目录不可用" });
      continue;
    }
    const depth = (["catalog-only", "deep-index", "code-aware", "metadata", "manifest-only"] as const).find(d => d === root.default_depth);
    next.push({ id: root.id, name: root.name.slice(0, 120), path: target.path, visibility: root.visibility,
      default_depth: depth ?? "metadata", allow_owner_write: false, embed_enabled: false, embed_default: false });
    details.push({ path: target.path, state: "readonly" });
  }
  return { details, next, added: next.length - current.length };
}

type Pending = { mode: "migrate" | "restore"; snapshot: Snapshot; rootsHash: string };
function incoming(input: Record<string, unknown>, ctx: Context) {
  const selected = selection(input.sections);
  const src = sourceDir(input.path, ctx);
  let snapshot: Snapshot;
  if (src.backup) snapshot = subset(loadBackup(src.path).snapshot, selected);
  else {
    const detected = available(src.path);
    if (selected.some(s => !detected.includes(s))) throw new TransferError("请选择来源中可用的项目。");
    snapshot = capture(src.path, selected);
  }
  const mode = src.backup ? "restore" : "migrate";
  const roots = rootPlan(snapshot, ctx);
  const pending: Pending = { mode, snapshot, rootsHash: digest(roots.details) };
  const duplicates = Object.keys(snapshot.files).filter(n =>
    n.startsWith("sessions/") && n !== "sessions/settings.json" && existsSync(join(ctx.dataDir, n))).length;
  const preview = { mode, counts: describe(snapshot), duplicates, directories: roots.details,
    token: digest([ctx.dataDir, src.path, pending]) };
  return { pending, preview };
}

export function transferRequest(ctx: Context, input: Record<string, unknown>) {
  const dir = prepareDir(ctx, false);
  if (input.action === "list") return discover(ctx);
  if (input.action === "inspect") return inspect(input.path, ctx);
  if (input.action === "preview") return incoming(input, ctx).preview;
  if (input.action === "backup") {
    const selected = selection(input.sections);
    const snapshot = capture(ctx.dataDir, selected, normalizeRoots(ctx));
    prepareDir(ctx, true);
    return { path: backup(ctx, snapshot, "manual"), counts: describe(snapshot) };
  }
  if (input.action !== "cancel" && input.action !== "schedule") throw new TransferError("不支持的操作。");
  if (ctx.attached) throw new TransferError("请先退出常驻核心，再从独立桌面端操作。");
  if (plain(join(dir, "journal.json"))) throw new TransferError("上次恢复尚未完成，请重新启动。");
  const path = join(dir, "pending.json");
  if (input.action === "cancel") {
    if (plain(path)) rmSync(path);
    return { pending: false };
  }
  if (plain(path)) throw new TransferError("已有待生效的迁移，请先取消或重启。");
  const { pending, preview } = incoming(input, ctx);
  if (input.token !== preview.token) throw new TransferError("数据或目录已改变，请重新预览。");
  prepareDir(ctx, true);
  writeAtomic(path, pack(pending));
  return { pending: true };
}

function combine(snapshot: Snapshot, before: Snapshot, mode: Pending["mode"], roots: WorkspaceConfig[]) {
  const files = { ...snapshot.files };
  if (mode === "migrate") {
    for (const [name, data] of Object.entries(before.files)) {
      if (name.startsWith("sessions/") || !(name in files)) files[name] = data;
    }
  }
  if (snapshot.sections.includes("settings") && !files["harness-settings.json"] && before.files["harness-settings.json"]) {
    files["harness-settings.json"] = JSON.stringify({ safety: JSON.parse(before.files["harness-settings.json"]).safety });
  }
  if (files["harness-settings.json"]) {
    const settings = JSON.parse(files["harness-settings.json"]);
    const safety = JSON.parse(before.files["harness-settings.json"] ?? "{}").safety;
    // A backup cannot enable new permissions or external access on another device.
    settings.safety = safety ?? { auto_approve_local_agent_annotations: false, allow_web_search: false };
    files["harness-settings.json"] = JSON.stringify(settings);
  }
  if (snapshot.sections.includes("knowledge")) {
    const key = "knowledge-org.json";
    const previous = JSON.parse(before.files[key] ?? '{"groups":[],"partitions":[]}');
    const org = JSON.parse(files[key] ?? '{"schema_version":"savalet.knowledge_org.v1","groups":[],"partitions":[]}');
    const allowed = new Set(snapshot.workspaces.filter(src =>
      roots.some(w => w.id === src.id && w.visibility === src.visibility && sameDir(w.path, src.path))
    ).map(w => w.id));
    const used = new Set<string>();
    type Partition = { id: string; scope: string; roots: { workspace_id: string; path: string; allow_owner_write: boolean }[] };
    const merged: Partition[] = [];
    const incoming: Partition[] = org.partitions.map((p: Partition) =>
      ({ ...p, roots: p.roots.filter(r => allowed.has(r.workspace_id)) }));
    const partitions = mode === "migrate" ? [...previous.partitions, ...incoming] : [...incoming, ...previous.partitions];
    for (const part of partitions as Partition[]) {
      const valid = part.roots.flatMap(r => {
        const w = roots.find(ws => ws.id === r.workspace_id && ws.visibility === part.scope);
        if (!w || used.has(w.id)) return [];
        used.add(w.id);
        return [{ ...r, path: w.path, allow_owner_write: w.allow_owner_write }];
      });
      if (!valid.length) continue;
      const found = merged.find(p => p.scope === part.scope);
      if (found) found.roots.push(...valid);
      else merged.push({ ...part, roots: valid });
    }
    org.partitions = merged;
    const groups = mode === "migrate" ? [...previous.groups, ...org.groups] : [...org.groups, ...previous.groups];
    org.groups = groups.filter((g, i) => groups.findIndex(other => other.id === g.id) === i);
    files[key] = JSON.stringify(org);
  }
  return { ...snapshot, files };
}

export function activateTransfer(ctx: Context, persist: (roots: WorkspaceConfig[]) => void) {
  const base = transferDir(ctx);
  if (ctx.attached || !existsSync(base)) return;
  prepareDir(ctx, false);
  const path = join(base, "pending.json");
  const journal = join(base, "journal.json");
  const receipt = join(base, "result.json");
  const report = (ok: boolean, message: string, safety?: string) =>
    writeAtomic(receipt, JSON.stringify({ ok, message, safety, time: new Date().toISOString() }));
  function rollback(restoreConfig = true) {
    const state = unpack<{ safety: string; changedConfig: boolean }>(journal);
    if (!/^safety-[a-z0-9-]+$/i.test(state.safety)) throw new Error("Invalid safety backup");
    const source = checkDir(join(base, state.safety));
    const prior = loadBackup(source);
    if (prior.reason !== "safety") throw new Error("Invalid safety backup");
    const previous = prior.snapshot;
    replaceFiles(ctx.dataDir, previous);
    if (restoreConfig && state.changedConfig) persist(previous.workspaces);
    if (plain(path)) rmSync(path);
    rmSync(journal);
    report(false, "迁移未完成，已恢复操作前的数据。", source);
  }
  if (plain(journal)) { rollback(); return; }
  if (!plain(path)) return;
  let configWritten = false;
  try {
    const pending = unpack<Pending>(path);
    validate(pending.snapshot);
    const plan = rootPlan(pending.snapshot, ctx);
    if (digest(plan.details) !== pending.rootsHash) throw new TransferError("工作区已变化，请重新预览迁移。");
    const previous = capture(ctx.dataDir, pending.snapshot.sections, normalizeRoots(ctx));
    const next = combine(pending.snapshot, previous, pending.mode, plan.next);
    validate(next);
    const safety = backup(ctx, previous, "safety");
    writeAtomic(journal, pack({ safety: basename(safety), changedConfig: plan.added > 0 }));
    replaceFiles(ctx.dataDir, next);
    if (plan.added) {
      persist(plan.next);
      configWritten = true;
    }
    rmSync(path);
    rmSync(journal);
    report(true, pending.mode === "restore" ? "所选数据已恢复。" : "所选数据已迁移。", safety);
  } catch (e) {
    if (plain(journal)) rollback(configWritten);
    else {
      if (plain(path)) rmSync(path);
      report(false, e instanceof TransferError ? e.message : "无法完成迁移，请检查数据和剩余磁盘空间。");
    }
  }
}
