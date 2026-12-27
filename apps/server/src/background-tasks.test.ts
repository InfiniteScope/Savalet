import assert from "node:assert/strict";
import test from "node:test";
import type { IndexActivity } from "@savalet/contracts";
import { BackgroundTasks } from "./background-tasks.ts";

test("overlapping windows share IPC, retain real batch units and never turn unavailable into idle", async () => {
  let time = 10_000;
  let calls = 0;
  const gate = Promise.withResolvers<IndexActivity>();
  const feed = new BackgroundTasks({ async indexActivity() {
    if (++calls === 1) return gate.promise;
    if (calls === 2) throw new Error("private local address");
    return { jobs: [] };
  } }, () => time);
  const read = feed.start("agent_learning");
  read.progress(0, 4, "clients");
  const both = Promise.all([feed.snapshot(), feed.snapshot()]);
  read.progress(2, 4, "clients");
  read.progress(5, 4, "clients");
  gate.resolve({ jobs: [
    { id: 1, started_at: new Date(time).toISOString(), files_done: 2, files_total: 12,
      embedding: true, chunks_done: 7, chunks_total: 121 },
    { id: 2, started_at: new Date(time).toISOString(), files_done: 0, files_total: 0,
      embedding: false, chunks_done: 0, chunks_total: 0 },
    { id: 3, started_at: new Date(time).toISOString(), files_done: 1, files_total: 1,
      embedding: true, chunks_done: 0, chunks_total: 0, issue: "incomplete_vectors",
      finished_at: new Date(time).toISOString() },
  ] });
  const [a, b] = await both;
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  assert.equal(a.tasks.length, 4);
  assert.deepEqual(a.tasks[0]?.progress, { done: 2, total: 4, unit: "clients" });
  assert.deepEqual(a.tasks[1]?.progress, { done: 2, total: 12, unit: "files" });
  assert.deepEqual(a.tasks[1]?.current_progress, { done: 7, total: 121, unit: "chunks" });
  assert.equal(a.tasks[2]?.progress, undefined);
  assert.equal(a.tasks[3]?.state, "failed");
  assert.equal(a.tasks[3]?.issue, "incomplete_vectors");
  time += 1000;
  const partial = await feed.snapshot();
  assert.equal(partial.tasks.length, 1);
  assert.deepEqual(partial.unavailable, ["indexing", "embedding"]);
  assert.doesNotMatch(JSON.stringify(partial), /private|address/);
  await feed.snapshot();
  assert.equal(calls, 2);
  time += 1000;
  read.progress(4, 4, "clients");
  read.finish();
  read.finish("failed");
  assert.equal(a.tasks[0]?.state, "running");
  const recovered = await feed.snapshot();
  assert.equal(recovered.tasks[0]?.state, "completed");
  assert.equal(recovered.unavailable, undefined);
  time += 15_000;
  assert.deepEqual((await feed.snapshot()).tasks, []);
});

test("closed, cancelled, failed and short tasks do not leak into the next process or grow without bound", async () => {
  let now = 0;
  const feed = new BackgroundTasks({}, () => now);
  const run = feed.start("work");
  const cancelled = feed.start("agent_review");
  feed.start("profile").finish();
  now += 2000;
  cancelled.finish("discard");
  assert.deepEqual((await feed.snapshot()).tasks.map(t => t.kind), ["work"]);
  assert.equal(await feed.run("verification", async () => 42, () => false), 42);
  await assert.rejects(feed.run("discovery", async () => { throw new Error("secret transcript"); }), /secret/);
  for (let i = 0; i < 22; ++i) feed.start("translation").finish("failed");
  const snapshot = await feed.snapshot();
  assert.deepEqual(snapshot.unavailable, ["indexing", "embedding"]);
  assert.equal(snapshot.tasks.length, 17);
  assert.equal(snapshot.tasks.filter(row => row.state === "failed").length, 16);
  assert.equal((await new BackgroundTasks({}).snapshot()).tasks.length, 0);
  run.finish("discard");
  now += 60_001;
  assert.deepEqual((await feed.snapshot()).tasks, []);
});
