import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { createWorkJournal } from "./work-journal.ts";

const request = { partition: "pt", engineering: true, required: false, addTests: true, attachments: [] };
function fixture(t: TestContext) {
  const data = mkdtempSync(join(realpathSync.native(tmpdir()), "work-journal-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const root = join(data, "workspace");
  mkdirSync(root);
  const ctx: RequestContext = {
    request_id: "request", session_id: "owner:task", message: "补齐项目单元测试", received_at: new Date().toISOString(),
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:project"] },
    location: { kind: "local", workspace_id: "ws_project" },
  };
  const host = {
    data, ipc: createMockSavaletdClient(), enabled: () => true,
    workspace: (id: string) => id === "ws_project" ? { root, scope: "ws:project" } : undefined,
    audit() {},
  };
  return { ctx, root, host, work: createWorkJournal(host) };
}

test("restart reconciles a lost write receipt on either side of the filesystem change", async t => {
  for (const committed of [true, false]) {
    const { ctx, root, host, work } = fixture(t);
    const path = join(root, "a.ts");
    writeFileSync(path, "v1");
    const task = await work.begin(ctx, request, true);
    const barrier = work.barrier(task, ctx, "ws_project", "local-notes");
    barrier("a.ts", Buffer.from("v1"), Buffer.from("v2"));
    writeFileSync(path, "v2");
    work.settle(task,ctx,true);
    barrier("a.ts", Buffer.from("v2"), Buffer.from("v3"));
    if (committed) writeFileSync(path, "v3");
    // Simulate a killed process by discarding its entire in-memory state.
    const restarted = createWorkJournal(host);
    assert.equal(restarted.list(ctx)[0]?.stage, "paused");
    assert.equal(restarted.list({ ...ctx, session_id: "owner:other" }).length, 0);
    await assert.rejects(restarted.begin(ctx, { ...request, allowed: new Set(["ws_other"]) }, true, task.id));
    await assert.rejects(restarted.begin(ctx, { ...request, attachments: ["other"] }, true, task.id));
    const resumed = await restarted.begin(ctx, request, false, task.id);
    assert.equal(readFileSync(path,"utf8"), committed ? "v3" : "v2");
    assert.equal(restarted.busy(ctx), true);
    await assert.rejects(restarted.rollback(ctx,task.id));
    assert.equal((await restarted.finish(resumed,ctx,false)).verification,"bytes");
    assert.equal((await restarted.rollback(ctx,task.id)).stage,"rolled_back");
    assert.equal(readFileSync(path,"utf8"), "v1");
    const restored = await restarted.begin(ctx, request, true, task.id);
    assert.equal(readFileSync(path,"utf8"), committed ? "v3" : "v2");
    await restarted.finish(restored,ctx,true,"ABORTED");
    assert.equal(readFileSync(path,"utf8"), "v1");
    restarted.forget(ctx);
    assert.equal(restarted.list(ctx).length,0);
    assert.ok(existsSync(path));
  }
});

test("rollback rechecks current plugin and IPC access, fails closed on a foreign file version", async t => {
  const { ctx, root, host, work } = fixture(t);
  const task = await work.begin(ctx, request, true);
  const path = join(root, "created.ts");
  const barrier = work.barrier(task, ctx, "ws_project", "local-notes");
  assert.throws(() => barrier("../outside.ts", null, Buffer.from("outside")));
  barrier("created.ts", null, Buffer.from("generated"));
  writeFileSync(path,"generated");
  work.settle(task,ctx,true);
  await work.finish(task,ctx,true);
  host.enabled = () => false;
  await assert.rejects(work.rollback(ctx,task.id));
  host.enabled = () => true;
  const check = host.ipc.checkPath;
  host.ipc.checkPath = async () => ({ allowed:false, reason_code:"PATH_FORBIDDEN" });
  await assert.rejects(work.rollback(ctx,task.id));
  host.ipc.checkPath = check;
  assert.equal(readFileSync(path,"utf8"),"generated");
  await work.rollback(ctx,task.id);
  assert.ok(!existsSync(path));
  writeFileSync(path,"owner edit");
  await assert.rejects(work.begin(ctx,request,true,task.id));
  assert.equal(readFileSync(path,"utf8"),"owner edit");
});
