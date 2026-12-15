import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { handleRequest, loadOwnerProfileContext } from "@savalet/orchestrator";
import { buildContextBrief } from "../../apps/mcp-server/src/index.ts";
import { createUserProfileService } from "./lib/deps.ts";
import { evaluateTransfer } from "./lib/transfer.ts";

test("all four habits transfer on indirect requests without responding to denied tasks", async () => {
  const rows = await evaluateTransfer();
  assert.equal(rows.length, 48);
  assert.deepEqual(rows.filter(r => !r.exact), []);
});

test("reviewed decisions stay in the selected workspace, reasons are owner-only, verified episodes transfer", async t => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-lessons-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage_path = join(dir, "profile.json");
  const writer = createUserProfileService({ storage_path });
  const userProfile = createUserProfileService({ storage_path });
  const ipc = createMockSavaletdClient();
  const visible_scopes = ["ws:notes", "ws:other"];
  let turn = 0;
  const next = (message: string, workspace_id = ""): RequestContext => ({
    viewer: { role: "owner", user_id: "sample", visible_scopes },
    location: { kind: "local", workspace_id }, message, request_id: String(++turn),
    session_id: "test_" + turn, received_at: new Date().toISOString(),
  });
  const brief = async (query: string, workspace_id?: string) =>
    (await buildContextBrief({ ipc, user_id: "sample", allowed_scopes: visible_scopes, profile_user: userProfile },
      { query, workspace_id, include_profile: true })).user_profile_markdown ?? "";
  const chat = async (query: string, workspace_id?: string) => {
    const prompt = await loadOwnerProfileContext(next(query, workspace_id), { ipc, userProfile }, []);
    return [...prompt.core_prefix, ...prompt.domain_suffix].join("\n");
  };
  const decision = "这个项目的推荐系统决定采用本地排序，因为测试设备经常离线。";
  const apply = "帮我规划推荐系统的下一步";
  const recall = "上次推荐系统为什么选本地排序？";
  assert.deepEqual(await writer.extractImplicitDrafts(next(decision), decision), []);
  const [d] = await writer.extractImplicitDrafts(next(decision, "ws_notes"), decision);
  assert.equal(d?.scope, "ws:notes");
  assert.equal(d?.status, "draft");
  assert.doesNotMatch(d.value, /设备/);
  assert.equal(await brief(apply, "ws_notes"), "");
  assert.doesNotMatch((await handleRequest(next(recall, "ws_notes"), { ipc, userProfile })).text, /设备/);
  await writer.reviewDraft(next("", "ws_notes"), d.entry_id, "active");
  for (const read of [brief, chat]) {
    const task = await read(apply, "ws_notes");
    assert.match(task, /本地排序/);
    assert.doesNotMatch(task, /设备/);
    assert.equal(await read(apply, "ws_other"), "");
    assert.equal(await read(apply), "");
    assert.equal(await read("给我写一个排序函数", "ws_notes"), "");
  }
  const answer = await handleRequest(next(recall, "ws_notes"), { ipc, userProfile });
  const multi = { ipc, userProfile, selectedProfileScope: "ws:notes" };
  const unbound = next(recall);
  assert.match((await handleRequest(unbound, multi)).text, /设备经常离线/);
  assert.equal(unbound.location.workspace_id, "");
  const hidden = next(recall);
  hidden.viewer.visible_scopes = ["ws:other"];
  assert.doesNotMatch((await handleRequest(hidden, multi)).text, /设备经常离线/);
  const note = "这个项目的导出功能采用纯文本，因为需要兼容旧系统。";
  await handleRequest(next(note), multi);
  assert.ok((await writer.listEntries(next(""), { status: "draft" }))
    .some(x => x.scope === "ws:notes" && x.label === "导出功能"));
  assert.equal(answer.route, "DIRECT_QUERY");
  assert.equal(answer.usage.input_tokens + answer.usage.output_tokens, 0);
  assert.match(answer.text, /设备经常离线/);
  assert.doesNotMatch((await handleRequest(next(recall, "ws_other"), { ipc, userProfile })).text, /设备/);
  const guest = next(recall, "ws_notes");
  guest.viewer = { role: "guest", visible_scopes: ["blog-public"], user_id: "guest" };
  assert.doesNotMatch((await handleRequest(guest, { ipc, userProfile })).text, /设备|本地排序/);
  await assert.rejects(writer.updateEntry(next(""), d.entry_id, { scope: "global" }));
  const change = "这个项目的推荐系统改用增量排序，因为要缩短等待时间。";
  const [proposal] = await writer.extractImplicitDrafts(next(change, "ws_notes"), change);
  assert.equal(proposal?.supersedes_entry_id, d.entry_id);
  assert.match(await brief(apply, "ws_notes"), /本地排序/);
  await writer.reviewDraft(next(""), proposal.entry_id, "active");
  assert.match(await brief(apply, "ws_notes"), /增量排序/);
  assert.doesNotMatch(await chat(apply, "ws_notes"), /本地排序/);
  const episode = "上次桌面启动失败，最后通过改用可用的回环端口解决了。";
  const [e] = await writer.extractImplicitDrafts(next(episode), episode);
  assert.equal(e?.status, "draft");
  await writer.reviewDraft(next(""), e.entry_id, "active");
  assert.match(await brief("桌面启动失败又出现了"), /回环端口/);
  assert.match((await handleRequest(next("之前桌面启动失败是怎么解决的？"), { ipc, userProfile })).text, /回环端口/);
  assert.equal(await brief("介绍回环端口的用途"), "");
  await writer.updateEntry(next(""), e.entry_id, { pinned: true });
  const altered = "此前桌面启动失败，最后通过重新安装解决了。";
  assert.deepEqual(await writer.extractImplicitDrafts(next(altered), altered), []);
  assert.match(await brief("桌面启动失败又出现了"), /回环端口/);
});
