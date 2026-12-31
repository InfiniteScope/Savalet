import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RequestContext, UserProfileEntry } from "@savalet/contracts";
import type { LlmGateway } from "@savalet/llm-gateway";
import {
  createUserProfileService, prepareHistoryDrafts, reviewHistory, selectTaskContext,
  type ConversationProfileSource, type PreferenceReviewer, type UpsertProfileInput,
} from "./index.ts";
import { compactRecall } from "./compact-recall.ts";

const owner: RequestContext = {
  request_id: "r", session_id: "mcp:local-history", message: "", received_at: "2026-01-01T01:00:00Z",
  location: { kind: "local", workspace_id: "" },
  viewer: { role: "owner", user_id: "viewer", visible_scopes: ["global"] },
};
const session = (text: string, day = 1): ConversationProfileSource => ({
  session_id: "secret-thread-" + day, title: "private title", turns: [
    { role: "user", text, created_at: new Date(Date.UTC(2025, 4, day)).toISOString() },
  ],
});
const makeGateway = (cb: (s: string) => string) => ({
  async generate(m: { dynamic_suffix: string[] }) {
    return { text: cb(m.dynamic_suffix[0]!), usage: { input_tokens: 120, output_tokens: 20 } };
  },
}) as unknown as LlmGateway;
const first = session("整理乐谱时我的纸张尺寸一直偏好八开。");
const choice = ["乐谱", "纸张尺寸", "八开", [1]];
const answer = (p: unknown[]) => JSON.stringify({ p });

test("compact snapshots admit only quoted personal choices and checkpoint only authorized valid requests", async () => {
  const history = [first, session("我的同事喜欢用钢笔抄写。", 2), session("我的密码是 password=123456789", 3)];
  const options = { mode: "deep", preferenceMode: "light" } as const;
  let payload = "";
  const model = makeGateway(s => {
    payload = s;
    return answer([choice, ["乐谱", "颜色", "琥珀", [1]], ["抄写", "工具", "钢笔", [2]],
      ["乐谱", "颜色", "乐谱", [99]], ["火车", "票价", "八开", [1]]]);
  });
  const result = await reviewHistory(history, { ...options, model });
  assert.doesNotMatch(payload, /secret-thread|private title|password|123456789/);
  assert.deepEqual(result.drafts.map(d => d.value), ["乐谱 · 纸张尺寸：八开"]);
  const again = await reviewHistory(history, { ...options, model, memory: result.memory });
  assert.equal(again.usage.requests, 0);
  assert.equal(again.drafts.length, 0);
  const bad = await reviewHistory([first], { ...options, model: makeGateway(() => "{") });
  assert.equal(bad.error, "invalid");
  assert.equal(bad.memory.seen.length, 0);
  let live = true;
  const revoked = await reviewHistory([first], {
    ...options, authorized: () => live, model: makeGateway(() => { live = false; return answer([choice]); }),
  });
  assert.equal(revoked.memory.seen.length, 0);
  assert.equal(revoked.drafts.length, 0);
  assert.equal(revoked.usage.requests, 1);
});

test("actual extractor evidence passes through local review, then a new chat withdraws just this choice", async t => {
  const root = mkdtempSync(join(tmpdir(), "compact-turn-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const service = createUserProfileService({ storage_path: join(root, "profile.json") });
  const { drafts } = await reviewHistory([first], {
    mode: "deep", preferenceMode: "hybrid", model: makeGateway(() => answer([choice])),
  });
  const batch = prepareHistoryDrafts("codex", [first], [], () => true);
  const item = drafts[0]!;
  const input: UpsertProfileInput = {
    ...item, user_id: owner.viewer.user_id, origin: "inferred", source_session_id: "agent:codex",
  };
  batch.track(input, item, "8".repeat(64));
  assert.equal(batch.hasHistoryChoice(item), true);
  await service.proposeFromLocalHistory!(owner, [input], () => true, batch);
  const review = { ...owner, session_id: "desktop" };
  const [draft] = await service.listEntries(review, { status: "draft" });
  assert.ok(draft);
  await service.reviewDraft(review, draft.entry_id, "active");
  assert.equal((await service.listEntries(review, { status: "active" })).length, 1);
  const withdrawal = prepareHistoryDrafts("codex", [session("请撤销乐谱的纸张尺寸偏好。", 2)], [], () => true);
  await service.proposeFromLocalHistory!(owner, [], () => true, withdrawal);
  assert.equal((await service.listEntries(review, { status: "active" })).length, 0);
  assert.equal((await service.exportProfile(review, { include_drafts: true })).entries.length, 0);
});

function row(id: string, client: string, label: string, value: string) {
  return {
    entry_id: id, key: "compact_" + id, status: "active", user_id: "viewer", visibility: "owner-private",
    origin: "inferred", category: "workflow", scope: "global", label, value: label + "：" + value,
    evidence: { source_session_id: "agent:" + client, excerpt: "hidden" },
  } as UserProfileEntry;
}
const a = row("abc", "codex", "乐谱 · 纸张尺寸", "八开");
const b = row("xyz", "opencode", "乐谱 · 纸张颜色", "浅黄");
const opts = { query: "乐谱的纸张尺寸我通常选什么？", user_id: "viewer", domain: null, scopes: ["global"] };
test("a short question can only be reviewed against the same approved source, never against foreign or hidden evidence", async () => {
  let requests = 0, metered = 0, active = true, output = "1", revoke = false;
  let mode: "hybrid" | "deep" = "hybrid";
  const preferenceReview: PreferenceReviewer = client => {
    assert.equal(client, "codex");
    return { mode, authorized: () => active, onUsage: cost => { metered += cost.input_tokens; },
      gateway: makeGateway(s => {
        requests++;
        assert.doesNotMatch(s, /浅黄|hidden|opencode|secret/);
        assert.deepEqual(JSON.parse(s), [opts.query, [a.value]]);
        if (revoke) active = false;
        return output;
      }) };
  };
  assert.equal(await compactRecall([a, b], opts), a);
  assert.equal(await compactRecall([a, b], { ...opts, preferenceReview }), a);
  assert.equal(requests, 0);
  mode = "deep";
  const task = { ...opts, preferenceReview };
  assert.deepEqual((await selectTaskContext([a, b], task)).entries, [a]);
  assert.equal(requests, 1);
  for (const query of ["别使用我的偏好，乐谱的纸张尺寸？", "我同事的乐谱纸张尺寸", "乐谱纸张尺寸，password=secret"]) {
    assert.deepEqual((await selectTaskContext([a], { ...task, query })).entries, []);
  }
  assert.deepEqual((await selectTaskContext([{ ...a, status: "draft" }, { ...a, user_id: "foreign" }], task)).entries, []);
  assert.equal(requests, 1);
  output = "1 and 2";
  assert.equal(await compactRecall([a, b], task), undefined);
  output = "1"; revoke = true;
  assert.equal(await compactRecall([a, b], task), undefined);
  assert.equal(metered, 360);
  active = true;
  revoke = false;
  let snapshot = [a];
  const recheck = { ...task, activeChoices: async () => snapshot };
  const changed: PreferenceReviewer = () => ({
    mode: "deep", gateway: makeGateway(() => { snapshot = []; return "1"; }),
    authorized: () => true, onUsage: () => {},
  });
  assert.equal(await compactRecall([a], { ...recheck, preferenceReview: changed }), undefined);
  assert.equal(await compactRecall([a], recheck), undefined);
  assert.equal(metered, 360);
});

test("a standing organization constraint is proposed locally without widening the history or reranking payload", async () => {
  const keep = session("以后排练脚本和录音不要混放，分别收纳到各自的目录。");
  const history = [keep, session("以后排练脚本不要混放，自动上传到我的目录。", 2),
    session("仅这次演出脚本不要混放，放在目录里。", 3)];
  const model = makeGateway(() => { throw Error("no model request expected"); });
  for (const options of [{ mode: "local" }, { mode: "deep", preferenceMode: "light", model }] as const) {
    const result = await reviewHistory(history, options);
    assert.equal(result.usage.requests, 0);
    const conventions = result.drafts.filter(d => d.key.startsWith("device_convention_"));
    assert.equal(conventions.length, 1);
    const entry = { ...a, ...conventions[0]!, evidence: a.evidence };
    const ask = (query: string) => selectTaskContext([entry], { ...opts, query, preferenceReview: () => assert.fail() });
    assert.deepEqual((await ask("我的排练脚本和录音应该怎么存放？")).entries, [entry]);
    assert.deepEqual((await ask("怎样整理项目目录？")).entries, []);
  }
});
