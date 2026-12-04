import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAnnotationStore,
  formatAnnotationsMarkdown,
  readAutoApproveAnnotationsSetting,
} from "./index.ts";

test("AnnotationStore enforces draft-by-default for agents, immediate active for owner, and optional trusted auto-approve", () => {
  const store = createAnnotationStore({ db_path: ":memory:" });

  // 1) 外部 Agent 默认进 draft 且强制 owner-private
  const draft = store.propose({
    doc_id: "doc_paper_1",
    workspace_id: "ws_papers",
    rel_path: "Harness-Paper/p1.pdf",
    scope: "ws:papers",
    source_content_hash: "blake3:h1",
    kind: "pitfall",
    title: "公式 (4) 的归一化常数有笔误",
    body: "实测代码实现中分母多了 sqrt(d)，需结合 Appendix B 一起看。sk-secret1234567890abcdef",
    anchor_start_line: 120,
    anchor_end_line: 145,
    source_agent: "antigravity",
    visibility: "blog-public", // 外部 Agent 企图自提为公开必须被忽略
  });
  assert.equal(draft.status, "draft");
  assert.equal(draft.origin, "agent_draft");
  assert.equal(draft.visibility, "owner-private");
  assert.ok(!draft.body.includes("sk-secret1234567890abcdef"), "密钥必须被自动脱敏");

  // 同文档同名草稿去重合并
  const deduped = store.propose({
    doc_id: "doc_paper_1",
    workspace_id: "ws_papers",
    rel_path: "Harness-Paper/p1.pdf",
    scope: "ws:papers",
    source_content_hash: "blake3:h1",
    kind: "pitfall",
    title: "公式 (4) 的归一化常数有笔误",
    body: "补充说明：官方 GitHub issue #12 已确认该笔误。",
    source_agent: "claude-code",
  });
  assert.equal(deduped.annotation_id, draft.annotation_id);
  assert.match(deduped.body, /issue #12/);

  // 2) 主人开启信任开关时本机 Agent 免审直接 active（仍标 agent_auto 且 owner-private）
  const autoApproved = store.propose(
    {
      doc_id: "doc_paper_1",
      workspace_id: "ws_papers",
      rel_path: "Harness-Paper/p1.pdf",
      scope: "ws:papers",
      source_content_hash: "blake3:h1",
      kind: "insight",
      title: "核心思想是分层按需拉取上下文",
      body: "先查树再切片可降低 70% token 消耗。",
      source_agent: "opencode",
    },
    { auto_approve: true },
  );
  assert.equal(autoApproved.status, "active");
  assert.equal(autoApproved.origin, "agent_auto");
  assert.equal(autoApproved.visibility, "owner-private");

  // 3) 主人手动新建直接 active；仅 blog-public 作用域允许主人设为公开
  const ownerPub = store.propose(
    {
      doc_id: "doc_blog_1",
      workspace_id: "ws_blog",
      rel_path: "posts/tarjan.md",
      scope: "blog-public",
      source_content_hash: "blake3:b1",
      kind: "correction",
      title: "2026 勘误：栈弹栈边界条件",
      body: "低链值更新应区分树边与回边。",
      source_agent: "webui",
      visibility: "blog-public",
    },
    { origin: "owner" },
  );
  assert.equal(ownerPub.status, "active");
  assert.equal(ownerPub.origin, "owner");
  assert.equal(ownerPub.visibility, "blog-public");

  // 4) 公开访客严格隔离：只可见 blog-public 且显式公开的 active 批注
  const guestVisible = store.list({
    viewer_role: "guest",
    visible_scopes: ["blog-public", "ws:papers"],
  });
  assert.deepEqual(
    guestVisible.map((a) => a.annotation_id),
    [ownerPub.annotation_id],
  );

  // 5) 批准 draft 并检测哈希漂移
  const approved = store.approve(draft.annotation_id);
  assert.equal(approved?.status, "active");

  const hashMap = new Map<string, string>([
    ["doc_paper_1", "blake3:h2_changed"], // 文件已更新 -> stale
    // doc_blog_1 不在 map 中 -> orphaned
  ]);
  const enriched = store.enrichWithDrift(store.list({ status: "active" }), hashMap);
  const paperAnn = enriched.find((a) => a.annotation_id === draft.annotation_id);
  const blogAnn = enriched.find((a) => a.annotation_id === ownerPub.annotation_id);
  assert.equal(paperAnn?.drift_status, "stale");
  assert.equal(blogAnn?.drift_status, "orphaned");

  const md = formatAnnotationsMarkdown(enriched);
  assert.match(md, /原文已更新·可能过时/);

  // 6) 核实仍有效（同步最新哈希）后漂移清除
  store.reverify(draft.annotation_id, "blake3:h2_changed");
  const afterVerify = store.enrichWithDrift([store.getById(draft.annotation_id)!], hashMap);
  assert.equal(afterVerify[0]?.drift_status, "fresh");

  const st = store.stats(hashMap);
  assert.equal(st.active, 3);
  assert.equal(st.stale, 1); // autoApproved 仍指向旧哈希
  assert.equal(st.orphaned, 1);

  store.close();
});

test("readAutoApproveAnnotationsSetting defaults to false and reads persisted harness flag", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-ann-flag-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(readAutoApproveAnnotationsSetting(dir), false);
  writeFileSync(
    join(dir, "harness-settings.json"),
    JSON.stringify({ safety: { auto_approve_local_agent_annotations: true } }),
    "utf8",
  );
  assert.equal(readAutoApproveAnnotationsSetting(dir), true);
});
