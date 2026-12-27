import assert from "node:assert/strict";
import test from "node:test";
import { active, desktopUpdateTask, justFinished, pollDelay, progressLabel, readBackgroundSnapshot, ringFraction, stateLabel, taskLabel, taskTitles, type Task } from "./client/lib/background-tasks.ts";

const observed_at = "2026-10-01T09:31:30.000Z";
const scan: Task = { id: "job", state: "running", kind: "indexing", progress: { unit: "files", done: 3, total: 8 } };
const bytes = { unit: "bytes" as const, done: 4096, total: 65536 };

test("task display uses only known statuses and never returns raw paths, credentials or descriptions", () => {
  const snapshot = readBackgroundSnapshot({
    tasks: [{ ...scan, kind: "embedding", title: "private", path: "private", issue: "private",
      progress: { ...scan.progress, extra: "private" }, finished_at: "private" }],
    observed_at, unavailable: ["migration", "migration"], authorization: "private",
  });
  assert.deepEqual(snapshot.unavailable, ["migration"]);
  assert.doesNotMatch(JSON.stringify(snapshot), /private/);
  assert.equal(taskLabel(snapshot.tasks[0]!.kind, true), "Indexing & embeddings");
  assert.equal(taskLabel(snapshot.tasks[0]!.kind, false), "索引与向量化");
  const preparation = readBackgroundSnapshot({ observed_at, tasks: [{ ...scan, kind: "tool_catalog",
    progress: { done: 12, total: 48, unit: "items" } }] });
  assert.equal(taskLabel(preparation.tasks[0]!.kind, false), "准备工具目录");
  assert.equal(taskLabel(preparation.tasks[0]!.kind, true), "Preparing tool catalog");
  assert.equal(ringFraction(preparation.tasks), 0.25);
  assert.equal(readBackgroundSnapshot({ observed_at, tasks: [scan, { ...scan, kind: "embedding" }] }).tasks.length, 1);
  for (const raw of [null, {}, { observed_at: null, tasks: [] }, { observed_at, unavailable: ["toString"], tasks: [] },
      { observed_at, tasks: [{ ...scan, state: "unknown" }] }, { observed_at, tasks: [{ ...scan, kind: "constructor" }] }]) {
    assert.throws(() => readBackgroundSnapshot(raw));
  }
});

test("same-name jobs remain distinguishable on completion while translation packages have their own label", () => {
  const first: Task = { ...scan, id: "zz-private", state: "completed", started_at: observed_at };
  const later: Task = { ...scan, id: "aa-private", started_at: "2026-10-01T09:33:00.000Z" };
  const pack: Task = { id: "pack", kind: "translation", state: "running", progress: bytes };
  const text: Task = { id: "sentence", kind: "translation", state: "running" };
  const titles = taskTitles([later, text, pack, first], false);
  assert.equal(titles.get(first), "知识库索引 · 1");
  assert.equal(titles.get(later), "知识库索引 · 2");
  assert.equal(titles.get(pack), "安装离线翻译包");
  assert.equal(titles.get(text), "翻译");
  assert.equal(taskTitles([pack], true).get(pack), "Installing translation pack");
  assert.doesNotMatch([...titles.values()].join(), /private/);
});

test("ring measures comparable work by volume and never invents progress when totals are missing", () => {
  const more: Task = { ...scan, state: "queued", progress: { unit: "files", done: 0, total: 22 } };
  assert.equal(ringFraction([scan, more]), 0.1);
  assert.equal(ringFraction([more]), 0);
  assert.equal(ringFraction([scan, { ...more, progress: bytes }]), undefined);
  assert.equal(ringFraction([scan, { ...more, progress: undefined }]), undefined);
  assert.equal(ringFraction([]), undefined);
  for (const progress of [null, { ...bytes, done: -1 }, { ...bytes, done: 1e30 }, { ...bytes, total: 0 },
      { ...bytes, done: NaN }, { ...bytes, done: 4.5 }, { ...bytes, total: 2 }, { ...bytes, unit: "foo" }]) {
    const data = readBackgroundSnapshot({ observed_at, tasks: [{ ...scan, progress }] });
    assert.equal(data.tasks[0]!.progress, undefined);
    assert.equal(ringFraction(data.tasks), undefined);
  }
  for (const state of ["queued", "running", "completed", "failed"] as const) {
    assert.equal(active({ ...scan, state }), state === "queued" || state === "running");
  }
});

test("a single document can expose current chunk progress without completing the entire index", () => {
  const task: Task = { ...scan, kind: "embedding", progress: { unit: "files", done: 0, total: 1 },
    current_progress: { unit: "chunks", done: 3, total: 6 } };
  assert.equal(ringFraction([task]), 0.5);
  assert.equal(ringFraction([{ ...task, progress: scan.progress }]), 3 / 8);
  assert.ok(ringFraction([{ ...task, current_progress: { unit: "chunks", done: 6, total: 6 } }])! < 1);
  assert.equal(progressLabel(task.current_progress!, true), "3 / 6 chunks");
  assert.equal(progressLabel(task.progress!, false), "0 / 1 个文件");
  assert.equal(progressLabel(bytes, true), "4 / 64 KiB");
});

test("partial embeddings, incomplete file counts and hard failures remain distinct", () => {
  const failed: Task = { ...scan, state: "failed" };
  const partial: Task = { ...failed, kind: "embedding", issue: "incomplete_vectors" };
  const processed: Task = { ...scan, state: "completed", progress: { done: 8, total: 8, unit: "files" } };
  assert.equal(stateLabel(failed, true), "Failed");
  assert.equal(stateLabel(partial, true), "Partial");
  assert.equal(stateLabel(partial, false), "部分完成");
  assert.equal(stateLabel({ ...scan, issue: "failed_files" }, false), "进行中");
  assert.equal(stateLabel({ ...failed, issue: "failed_files" }, true), "Incomplete");
  assert.equal(stateLabel({ ...processed, issue: "failed_files" }, false), "未全部完成");
  assert.equal(stateLabel({ ...scan, state: "completed" }, true), "Incomplete");
  assert.equal(stateLabel(processed, true), "Completed");
});

test("the companion accepts only in-flight desktop update phases and byte counts", () => {
  const task = desktopUpdateTask({ phase: "downloading", notes: "private", next: "private", received: 4096, total: 65536 });
  assert.deepEqual(task, { id: "desktop-update", kind: "downloading", state: "running", progress: bytes });
  for (const phase of ["idle", "disabled", "available", "ready", "saved", "download_failed", "unknown", "__proto__"]) {
    assert.equal(desktopUpdateTask({ phase }), undefined);
  }
  assert.equal(desktopUpdateTask({ phase: "checking", received: 1, total: 2 })!.progress, undefined);
  assert.equal(desktopUpdateTask({ phase: "downloading", received: 1, total: null })!.progress, undefined);
});

test("only confirmed transitions for every observed task may close the green ring", () => {
  const started_at = "2026-10-01T09:31:26.000Z";
  const job = { ...scan, started_at };
  const reading: Task = { id: "learning", kind: "agent_learning", state: "running", started_at };
  const snap = (...tasks: Task[]) => ({ observed_at, tasks, unavailable: [] });
  const done: Task = { ...job, finished_at: observed_at, state: "completed", progress: { done: 8, total: 8, unit: "files" } };
  const read: Task = { ...reading, finished_at: observed_at, state: "completed" };
  assert.equal(justFinished(snap(job, reading), snap(read, done)), true);
  assert.equal(justFinished(undefined, snap(read, done)), false);
  assert.equal(justFinished(snap(read, done), snap(read, done)), false);
  assert.equal(justFinished(snap(job), { ...snap(done), unavailable: ["agent_learning"] }), false);
  assert.equal(justFinished(snap(job, reading), snap(done)), false);
  assert.equal(justFinished(snap(job), snap(done, reading)), false);
  for (const invalid of [
    { state: "failed" as const }, { issue: "incomplete_vectors" as const }, { progress: scan.progress },
    { started_at: observed_at }, { kind: "import" as const }, { finished_at: undefined },
    { finished_at: "2026-10-01T09:59:30.000Z" }, { finished_at: "2026-10-01T09:31:10.000Z" },
  ]) assert.equal(justFinished(snap(job), snap({ ...done, ...invalid })), false);
});

test("polling falls back when idle or disconnected", () => {
  assert.equal(pollDelay(false, false, 0), 15_000);
  assert.ok(pollDelay(true, false, 0) >= 2_000);
  assert.ok(pollDelay(false, true, 0) < pollDelay(false, false, 0));
  assert.ok(pollDelay(true, true, 2) > pollDelay(true, true, 1));
  assert.equal(pollDelay(true, true, 1024), 60_000);
});
