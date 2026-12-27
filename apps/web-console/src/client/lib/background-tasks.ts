// Only allow known labels and quantities into the live display. IDs are
// opaque keys for reconciliation, never names or navigation targets.
const labels = {
  indexing: ["知识库索引", "Indexing the library"],
  embedding: ["索引与向量化", "Indexing & embeddings"],
  tool_catalog: ["准备工具目录", "Preparing tool catalog"],
  agent_learning: ["整理外部对话", "Processing agent conversations"],
  agent_review: ["归纳偏好", "Reviewing preferences"],
  profile: ["更新画像", "Updating profile"],
  chat: ["生成回复", "Generating a reply"],
  work: ["执行任务", "Work task"],
  translation: ["翻译", "Translation"],
  backup: ["备份数据", "Backing up data"],
  migration: ["迁移数据", "Migrating data"],
  discovery: ["更新发现", "Refreshing Discover"],
  import: ["导入资料", "Importing documents"],
  compression: ["压缩上下文", "Compacting context"],
  verification: ["运行验证", "Running verification"],
} as const;

const updateLabels = {
  checking: ["检查桌面更新", "Checking for updates"],
  downloading: ["下载更新", "Downloading update"],
  saving: ["保存安装包", "Saving installer"],
  installing: ["安装更新", "Installing update"],
} as const;

const states = {
  running: ["进行中", "Running"],
  queued: ["排队中", "Queued"],
  completed: ["已完成", "Completed"],
  failed: ["失败", "Failed"],
} as const;

const units = {
  documents: ["份文档", "document"],
  chunks: ["个文本块", "chunk"],
  files: ["个文件", "file"],
  messages: ["条消息", "message"],
  clients: ["个客户端", "client"],
  bytes: ["字节", "byte"],
  steps: ["步", "step"],
  items: ["项", "item"],
} as const;

type Kind = keyof typeof labels;
type Phase = keyof typeof updateLabels;
type Issue = "incomplete_vectors" | "failed_files";
type Progress = { done: number; total: number; unit: keyof typeof units };
export type Task = {
  id: string; kind: Kind | Phase; state: keyof typeof states;
  progress?: Progress; current_progress?: Progress; issue?: Issue;
  started_at?: string; finished_at?: string;
};
export type BackgroundSnapshot = { observed_at: string; tasks: Task[]; unavailable: Kind[] };
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
function member<T extends object>(dict: T, key: unknown): key is Extract<keyof T, string> {
  return typeof key === "string" && Object.hasOwn(dict, key);
}
const time = (s: unknown) => typeof s === "string" && Number.isFinite(Date.parse(s)) ? s : undefined;
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function readProgress(value: unknown): Progress | undefined {
  if (!record(value)) return;
  const { done, total, unit } = value;
  if (count(done) && count(total) && total > 0 && done <= total && member(units, unit)) return { done, total, unit };
}

export function readBackgroundSnapshot(value: unknown): BackgroundSnapshot {
  if (!record(value) || !time(value.observed_at) || !Array.isArray(value.tasks) ||
      (value.unavailable !== undefined && !Array.isArray(value.unavailable))) throw new Error("INVALID_BACKGROUND_TASKS");
  const tasks = new Map<string, Task>();
  for (const row of value.tasks) {
    if (!record(row) || typeof row.id !== "string" || !row.id || !member(labels, row.kind) || !member(states, row.state)) {
      // Do not turn an unknown or incompatible response into a successful empty list.
      throw new Error("INVALID_BACKGROUND_TASK");
    }
    const detail = readProgress(row.current_progress);
    tasks.set(row.id, {
      id: row.id, kind: row.kind, state: row.state, progress: readProgress(row.progress),
      current_progress: row.kind === "embedding" && detail?.unit === "chunks" ? detail : undefined,
      issue: row.issue === "incomplete_vectors" || row.issue === "failed_files" ? row.issue : undefined,
      started_at: time(row.started_at), finished_at: time(row.finished_at),
    });
  }
  const unavailable = new Set<Kind>();
  for (const kind of value.unavailable ?? []) {
    if (!member(labels, kind)) throw new Error("INVALID_BACKGROUND_SOURCE");
    unavailable.add(kind);
  }
  return { observed_at: time(value.observed_at)!, tasks: [...tasks.values()], unavailable: [...unavailable] };
}

// Desktop updates are observed in the main window only. Never copy host
// metadata, release notes or other fields to the companion.
export function desktopUpdateTask(value: unknown): Task | undefined {
  if (!record(value) || !member(updateLabels, value.phase)) return;
  return {
    id: "desktop-update", kind: value.phase, state: "running",
    progress: value.phase === "downloading"
      ? readProgress({ done: value.received, total: value.total, unit: "bytes" }) : undefined,
  };
}

export const active = (task: Task) => task.state === "running" || task.state === "queued";
export const taskLabel = (kind: Task["kind"], en: boolean) =>
  (member(labels, kind) ? labels[kind] : updateLabels[kind])[en ? 1 : 0];

export function taskTitle(task: Task, en: boolean) {
  // Offline pack installs report bytes. Text translation never does.
  return task.kind === "translation" && task.progress?.unit === "bytes"
    ? en ? "Installing translation pack" : "安装离线翻译包"
    : taskLabel(task.kind, en);
}

// Keep duplicates distinct when one moves from running to recent. A
// snapshot may interleave both groups. Never surface raw job IDs.
export function taskTitles(tasks: readonly Task[], en: boolean) {
  const groups = new Map<string, Task[]>();
  for (const task of tasks) {
    const title = taskTitle(task, en);
    const group = groups.get(title);
    if (group) group.push(task);
    else groups.set(title, [task]);
  }
  const titles = new Map<Task, string>();
  for (const [title, group] of groups) {
    group.sort((a, b) => (a.started_at ? Date.parse(a.started_at) : 0) - (b.started_at ? Date.parse(b.started_at) : 0)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    group.forEach((task, index) => titles.set(task, group.length > 1 ? title + " · " + (index + 1) : title));
  }
  return titles;
}

// A file counts as processed even if indexing failed. Do not infer a
// successful count from files_done or turn a partial result into a full one.
export function displayState(task: Task) {
  if (active(task)) return task.state;
  const p = task.progress;
  if (task.issue === "failed_files" || (task.state === "completed" && p?.unit === "files" && p.done < p.total)) {
    return "incomplete";
  }
  return task.issue === "incomplete_vectors" ? "partial" : task.state;
}

export function stateLabel(task: Task, en: boolean) {
  const state = displayState(task);
  if (state === "partial") return en ? "Partial" : "部分完成";
  if (state === "incomplete") return en ? "Incomplete" : "未全部完成";
  return states[state][en ? 1 : 0];
}

export function progressLabel({ done, total, unit }: Progress, en: boolean) {
  if (unit === "bytes" && total >= 1024) {
    const power = Math.min(3, Math.floor(Math.log2(total) / 10));
    const display = (n: number) => (n / 1024 ** power).toLocaleString(en ? "en" : "zh", { maximumFractionDigits: 2 });
    return display(done) + " / " + display(total) + " " + ["B", "KiB", "MiB", "GiB"][power];
  }
  return done.toLocaleString(en ? "en" : "zh") + " / " + total.toLocaleString(en ? "en" : "zh") + " " +
    (en ? units[unit][1] + (total === 1 ? "" : "s") : units[unit][0]);
}

// Aggregate work only when every active task reports comparable measurements.
// For one pending file, the inner chunk count is more informative. A closed
// ring always requires confirmation from the service, even on the last chunk.
export function ringFraction(tasks: Task[]): number | undefined {
  if (!tasks.length) return;
  const first = tasks[0]!;
  if (tasks.length === 1 && first.progress?.unit === "files" && first.progress.total === 1 &&
      first.progress.done === 0 && first.current_progress) {
    return Math.min(0.97, first.current_progress.done / first.current_progress.total);
  }
  let done = 0;
  let total = 0;
  for (const { progress } of tasks) {
    if (!progress || progress.unit !== first.progress?.unit) return;
    done += progress.done;
    total += progress.total;
  }
  if (!Number.isSafeInteger(total)) return;
  return Math.min(0.97, done / total);
}

export function pollDelay(running: boolean, open: boolean, failures: number) {
  if (failures) return Math.min(60_000, 5_000 * 2 ** Math.min(failures - 1, 4));
  return open || running ? 2_500 : 15_000;
}

// A disappearing row may have been cancelled, expired or superseded by
// another server process. Only a matching terminal receipt closes the arc.
export function justFinished(previous: BackgroundSnapshot | undefined, current: BackgroundSnapshot) {
  if (!previous || previous.unavailable.length || current.unavailable.length ||
      current.tasks.some(task => displayState(task) !== "completed")) return false;
  const pending = previous.tasks.filter(active);
  if (!pending.length) return false;
  const receipts = new Map(current.tasks.map(row => [row.id, row]));
  return pending.every(task => {
    const done = receipts.get(task.id);
    return done && done.kind === task.kind && done.started_at && done.started_at === task.started_at && done.finished_at &&
      Date.parse(done.started_at) <= Date.parse(done.finished_at) &&
      Date.parse(done.finished_at) <= Date.parse(current.observed_at) &&
      (!done.progress || done.progress.done === done.progress.total);
  });
}
