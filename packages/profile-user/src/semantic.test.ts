import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { UserProfileEntry, RequestContext } from "@savalet/contracts";
import { selectTaskContext, selectTaskPreferences } from "./task-profile.ts";
import { behaviorSuggestions } from "./behavior.ts";
import { createUserProfileService } from "./service.ts";

const task = { user_id: "u", query: "如何理解多语言文本表示？", scopes: ["global"], domain: null };
const endpoint = { url: "http://127.0.0.1:11434/v1/embeddings", model: "test", dimensions: 2 };
const at = "2025-04-02T14:00:00Z";
const example: UserProfileEntry = {
  user_id: "u", entry_id: "e", scope: "global", key: "example_for_language", category: "workflow",
  status: "active", origin: "explicit", value: "讲跨语种向量时，我习惯用翻译举例。",
  evidence: { source_session_id: "s", excerpt: "never send raw history" }, confidence: 1,
  visibility: "owner-private", created_at: at, updated_at: at,
};

test("task embeddings compare the trigger, cache approved inputs, and never transmit hidden evidence", async () => {
  const seen: string[][] = [];
  const fake: typeof fetch = async (_, init) => {
    assert.equal(init!.redirect, "error");
    const inputs: string[] = JSON.parse(String(init!.body)).input;
    seen.push(inputs);
    return Response.json({ data: inputs.map((t, index) => ({
      index, embedding: t.includes("跨语种") || t.includes("多语言") ? [1, 0] : [0, 1],
    })).reverse() });
  };
  const items = [example, ...([{ status: "draft" }, { user_id: "v" }, { status: "rejected" },
    { scope: "ws:other" }, { scope: "domain:other" }] as Partial<UserProfileEntry>[])
    .map(item => ({ ...example, value: "private", ...item }))];
  assert.deepEqual(selectTaskPreferences(items, task), []);
  assert.deepEqual((await selectTaskContext(items, task, endpoint, fake)).entries, [example]);
  assert.deepEqual((await selectTaskContext(items, task, endpoint, fake)).entries, [example]);
  assert.equal(seen.length, 2);
  assert.doesNotMatch(seen.flat().join(" "), /private|never send|翻译/);
  assert.equal(seen[1]!.length, 1);
  await selectTaskContext(items, { ...task, query: "别用我的偏好" }, endpoint, fake);
  await selectTaskContext(items, { ...task, query: "解释跨语种向量，不要举例" }, endpoint, fake);
  await selectTaskContext(items, { ...task, query: "把跨语种向量的资料翻译成英文" }, endpoint, fake);
  await selectTaskContext(items, task, null, fake);
  await selectTaskContext(items, task, { ...endpoint, url: "https://example.com/v1/embeddings" }, fake);
  await selectTaskContext(items, task, { ...endpoint, url: "http://127.0.0.1@evil.test/embeddings" }, fake);
  assert.equal(seen.length, 2);
});

test("less certain paraphrases need separation from other possible topics", async () => {
  const other = { ...example, entry_id: "f", key: "other", value: "讲机器翻译时，我习惯用词典举例。" };
  for (const ambiguous of [true, false]) {
    const ep = { ...endpoint, model: "nearby-" + ambiguous };
    const result = await selectTaskContext([example, other], task, ep, async (_, init) => {
      const input: string[] = JSON.parse(String(init!.body)).input;
      return Response.json({ embeddings: input.map(t => t.includes("多语言") ? [1, 0] :
        t.includes("跨语种") ? [0.55, 0.835] : ambiguous && t.includes("机器翻译") ? [0.53, 0.848] : [0, 1]) });
    });
    assert.deepEqual(result.entries, ambiguous ? [] : [example]);
  }
});

test("short unconditional communication preferences need no vector request", async () => {
  const fixed: UserProfileEntry[] = ["用中文，直接说重点。", "解释概念时，用一个具体例子。"]
    .map((value, i) => ({ ...example, category: "communication", key: "style_" + i, value }));
  let attempts = 0;
  const selected = await selectTaskContext(fixed, task, endpoint, async () => {
    attempts++;
    throw new Error("not required");
  });
  assert.deepEqual(selected.entries, selectTaskPreferences(fixed, task));
  assert.equal(attempts, 0);
});

test("ambiguous scores, nonfinite rows and unavailable endpoints keep deterministic selection", async () => {
  for (const provider of [
    async () => Response.json({ embeddings: [[1,0],[1,0],[1,0],[1,0]] }),
    async () => Response.json({ embeddings: [[0,0]] }),
    async () => Response.json({ embeddings: [[null,1]] }),
    async () => Response.json({ data: [{ index: 0, embedding: [1,0] }, { index: 1, embedding: [0,1] },
      { index: 2, embedding: [0,1] }, { embedding: [1,0] }] }),
    async () => { throw new Error("offline"); },
  ]) {
    const ep = { ...endpoint, model: "ambiguous" };
    assert.deepEqual((await selectTaskContext([example], task, ep, provider)).entries, []);
    const direct = { ...task, query: "给我讲讲跨语种向量" };
    assert.deepEqual((await selectTaskContext([example], direct, ep, provider)).entries, [example]);
  }
});

function conversation(session_id: string, updated_at: string, answer: string, feedback: string) {
  return { session_id, updated_at, title: "", turns: [
    { role: "assistant" as const, text: answer }, { role: "user" as const, text: feedback },
  ] };
}
test("consolidation follows observation time, separates one-off instructions and requires grounded adoption", () => {
  const s1 = conversation("a", "2026-01-01", "就像水流", "这个比方我一下就懂了");
  const s2 = conversation("b", "2026-01-02", "可以比作车道", "这个类比很好理解");
  const later = conversation("c", "2026-01-04", "", "以后讲概念别再打比方了");
  const proposal = (xs: typeof s1[]) => behaviorSuggestions(xs).drafts;
  assert.equal(proposal([s1, s1]).length, 0);
  assert.equal(proposal([s1, { ...s2, turns: s2.turns.slice(1) }]).length, 0);
  assert.equal(proposal([s1, s2])[0]?.key, "behavior_analogy");
  assert.deepEqual(proposal([later, s2, s1])[0]?.session_ids, ["c"]);
  assert.match(proposal([later, s2, s1])[0]!.value, /不主动/);
  assert.doesNotMatch(proposal([s1, s2, { ...later, partition_id: "project" }])[0]!.value, /不主动/);
  assert.doesNotMatch(proposal([s1, s2, conversation("d", "2026-01-04", "", "这次不要类比")])[0]!.value, /不主动/);
  assert.equal(proposal([conversation("a", at, "第一步确认\n第二步运行", "照着你的步骤跑通了"),
    conversation("b", at, "1.下载\n2.打开", "我按步骤成功了")])[0]?.key, "behavior_steps");
});

test("reversing a reviewed behavior creates a replacement draft and never rewrites the active habit", async t => {
  const ctx: RequestContext = { request_id: "r", session_id: "s", message: "test", received_at: at,
    viewer: { user_id: "u", role: "owner", visible_scopes: ["global", "user_profile"] },
  } as RequestContext;
  const temp = await mkdtemp(join(tmpdir(), "savalet-style-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const service = createUserProfileService({ storage_path: join(temp, "profile.json") });
  const synth = async (text: string) => service.synthesizeFromKnowledge!(ctx, [], {
    conversations: [conversation("x", at, "", text)],
  });
  await synth("我一般得先看个具体例子才能理解");
  const before = await service.listEntries(ctx);
  assert.deepEqual(await synth("我一般得先看个具体例子才能理解"), []);
  assert.deepEqual(await service.listEntries(ctx), before);
  const old = (await service.listEntries(ctx)).find(e => e.key === "behavior_examples")!;
  assert.ok(old);
  await service.reviewDraft(ctx, old.entry_id, "active");
  await synth("以后讲概念不要再举例了");
  await synth("以后讲概念不要再举例了");
  const list = await service.listEntries(ctx);
  assert.equal(list.find(e => e.entry_id === old.entry_id)?.status, "active");
  const replacements = list.filter(e => e.supersedes_entry_id === old.entry_id);
  assert.equal(replacements.length, 1);
  assert.equal(replacements[0]?.status, "draft");
});

test("reprocessing the same library does not refresh a pending suggestion even after a restart", async t => {
  const temp = await mkdtemp(join(tmpdir(), "savalet-resync-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const open = () => createUserProfileService({ storage_path: join(temp, "profile.json") });
  const ctx = { request_id: "r", session_id: "s", message: "test", received_at: at,
    viewer: { user_id: "u", role: "owner", visible_scopes: ["global", "user_profile", "ws:project"] },
  } as RequestContext;
  const sources = [{ workspace_id: "project", workspace_name: "前端设计笔记", visibility: "ws:project",
    file_count: 12, sample_files: [
      { rel_path: "ui/layout.css", mime: "text/css" },
      { rel_path: "ui/notes.md", mime: "text/markdown" },
    ],
    excerpts: [{ rel_path: "ui/layout.css", text: "React Tailwind layout design system" }],
  }];
  const first = open();
  assert.ok((await first.synthesizeFromKnowledge!(ctx, sources)).length);
  const previous = await first.listEntries(ctx);
  const second = open();
  assert.deepEqual(await second.synthesizeFromKnowledge!(ctx, sources), []);
  assert.deepEqual(await second.listEntries(ctx), previous);
});
