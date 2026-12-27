import type { IndexActivity, SavaletdClient } from "@savalet/contracts";

type Kind = "indexing" | "embedding" | "agent_learning" | "agent_review" | "profile" | "chat" | "work"
  | "translation" | "backup" | "migration" | "discovery" | "import" | "compression" | "verification" | "tool_catalog";
type Unit = "files" | "chunks" | "clients" | "messages" | "bytes" | "steps" | "items" | "documents";
type Progress = { done: number; total: number; unit: Unit };
type Task = {
  id: string;
  kind: Kind;
  state: "queued" | "running" | "completed" | "failed";
  started_at: string;
  finished_at?: string;
  progress?: Progress;
  current_progress?: Progress;
  issue?: "incomplete_vectors" | "failed_files";
};

type Snapshot = { observed_at: string; tasks: Task[]; unavailable?: Kind[] };
type Outcome = "completed" | "failed" | "discard";
export interface Activity {
  progress(done: number, total: number, unit: Unit): void;
  finish(outcome?: Outcome): void;
}

function indexTasks(activity: IndexActivity): Task[] {
  return activity.jobs.map(job => ({
    id: "i-" + job.id + "-" + Date.parse(job.started_at),
    kind: job.embedding ? "embedding" : "indexing",
    state: !job.finished_at ? "running" : job.issue ? "failed" : "completed",
    started_at: job.started_at,
    ...(job.finished_at && { finished_at: job.finished_at }),
    ...(job.issue && { issue: job.issue }),
    ...(job.files_total > 0 && { progress: { done: job.files_done, total: job.files_total, unit: "files" } }),
    ...(job.chunks_total > 0 && { current_progress: { done: job.chunks_done, total: job.chunks_total, unit: "chunks" } }),
  }));
}

/**
 * One instance per local server. Intentionally accepts no names, payloads,
 * workspace IDs or error strings. Active work never depends on polling.
 */
export class BackgroundTasks {
  private readonly active = new Map<string, Task>();
  private readonly recent: Array<{ until: number; row: Task }> = [];
  private next = 0;
  private readonly now: () => number;
  private readonly ipc: Pick<SavaletdClient, "indexActivity">;
  private reading?: Promise<Task[] | undefined>;
  private last?: { until: number; tasks?: Task[] };

  constructor(ipc: Pick<SavaletdClient, "indexActivity">, now = Date.now) {
    this.ipc = ipc;
    this.now = now;
  }

  start(kind: Kind): Activity {
    const start = this.now();
    const id = "b-" + ++this.next;
    const row: Task = { id, kind, state: "running", started_at: new Date(start).toISOString() };
    this.active.set(id, row);
    return {
      progress(done, total, unit) {
        if (!Number.isSafeInteger(done) || !Number.isSafeInteger(total) || done < 0 || total <= 0 || done > total
          || row.state !== "running") return;
        row.progress = { done, total, unit };
      },
      finish: (outcome = "completed") => {
        if (!this.active.delete(id) || outcome === "discard") return;
        const end = this.now();
        // Don't populate the list with sub-second background health checks.
        if (outcome === "completed" && end - start < 300) return;
        row.state = outcome;
        row.finished_at = new Date(end).toISOString();
        this.recent.unshift({ until: end + (outcome === "failed" ? 60_000 : 15_000), row });
        if (this.recent.length > 16) this.recent.length = 16;
      },
    };
  }

  async run<T>(kind: Kind, action: (task: Activity) => Promise<T>, succeeded?: (value: T) => boolean): Promise<T> {
    const task = this.start(kind);
    try {
      const value = await action(task);
      task.finish(succeeded && !succeeded(value) ? "failed" : "completed");
      return value;
    } catch (error) {
      task.finish("failed");
      throw error;
    }
  }

  // Both windows often refresh at once. The IPC client's independent short
  // timeout bounds this request, even when the daemon is an older version.
  private async index(): Promise<Task[] | undefined> {
    if (this.last && this.now() < this.last.until) return this.last.tasks;
    if (!this.ipc.indexActivity) return;
    if (!this.reading) {
      this.reading = Promise.resolve().then(() => this.ipc.indexActivity!()).then(indexTasks)
        .catch(() => undefined)
        .then(tasks => {
          this.last = { until: this.now() + 750, tasks };
          this.reading = undefined;
          return tasks;
        });
    }
    return this.reading;
  }

  async snapshot(): Promise<Snapshot> {
    const index = await this.index();
    const now = this.now();
    const tasks = [...this.active.values(), ...(index ?? [])];
    for (const entry of this.recent) if (entry.until > now) tasks.push(entry.row);
    return {
      observed_at: new Date(now).toISOString(),
      tasks: tasks.map(row => ({ ...row })),
      ...(!index && { unavailable: ["indexing", "embedding"] }),
    };
  }
}
