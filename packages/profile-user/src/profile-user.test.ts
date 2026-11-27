import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestContext } from "@savalet/contracts";
import { MockLlmGateway } from "@savalet/llm-gateway";
import {
  createUserProfileService,
  UserProfileError,
  type UserProfileService,
} from "./index.ts";

function ownerCtx(workspaceId = "ws_savalet"): RequestContext {
  return {
    request_id: "req_profile",
    session_id: "ses_profile",
    message: "记住：以后在这个项目里示例代码优先用 Rust。",
    received_at: "2026-11-18T10:30:00Z",
    viewer: {
      role: "owner",
      user_id: "local_owner",
      visible_scopes: ["blog-public", "ws:savalet", "ws:notes"],
    },
    location: { kind: "local", workspace_id: workspaceId },
  };
}

function guestCtx(): RequestContext {
  return {
    request_id: "req_guest",
    session_id: "ses_guest",
    message: "我的偏好是什么？",
    received_at: "2026-11-18T10:30:00Z",
    viewer: { role: "guest", user_id: "anon", visible_scopes: ["blog-public"] },
    location: { kind: "web", page_url: "https://infinitescope.site/" },
  };
}

function isProfileError(code: string) {
  return (error: unknown) => error instanceof UserProfileError && error.code === code;
}

async function withService<T>(
  run: (service: UserProfileService, storagePath: string) => Promise<T>,
  options: { llm?: MockLlmGateway } = {},
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "savalet-user-profile-"));
  const storagePath = join(dir, "user-profile.json");
  try {
    const service = createUserProfileService({ storage_path: storagePath, llm: options.llm });
    return await run(service, storagePath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("guest is denied for every user profile operation without leaking entries", async () => {
  await withService(async (service) => {
    await assert.rejects(
      () =>
        service.upsertEntry(guestCtx(), {
          user_id: "local_owner",
          scope: "ws:savalet",
          category: "coding_style",
          key: "preferred_language",
          value: "Rust",
          origin: "explicit",
          source_session_id: "ses_guest",
          excerpt: "我的偏好是 Rust",
        }),
      isProfileError("ACTION_FORBIDDEN"),
    );
    await assert.rejects(() => service.listEntries(guestCtx()), isProfileError("ACTION_FORBIDDEN"));
    await assert.rejects(
      () => service.exportProfile(guestCtx(), { scope_filter: ["global"] }),
      isProfileError("ACTION_FORBIDDEN"),
    );
    await assert.rejects(
      () => service.reviewDraft(guestCtx(), "up_x", "active"),
      isProfileError("ACTION_FORBIDDEN"),
    );
    await assert.rejects(
      () => service.extractImplicitDrafts(guestCtx(), "以后回答尽量简洁。"),
      isProfileError("ACTION_FORBIDDEN"),
    );
  });
});

test("explicit entries are active, inferred entries stay draft with source session", async () => {
  await withService(async (service, storagePath) => {
    const explicit = await service.upsertEntry(ownerCtx(), {
      user_id: "local_owner",
      scope: "ws:savalet",
      category: "coding_style",
      key: "preferred_language",
      value: "Rust，示例保持简洁",
      origin: "explicit",
      source_session_id: "ses_profile",
      excerpt: "以后在这个项目里示例代码优先用 Rust。",
    });
    assert.equal(explicit.status, "active");
    assert.equal(explicit.origin, "explicit");
    assert.equal(explicit.confidence, 1);
    assert.equal(explicit.visibility, "owner-private");

    const inferred = await service.upsertEntry(ownerCtx(), {
      user_id: "local_owner",
      scope: "ws:savalet",
      category: "communication",
      key: "answer_structure",
      value: "先给结论再展开推导",
      origin: "inferred",
      source_session_id: "ses_profile",
      excerpt: "以后回答技术问题，先给结论再展开推导。",
      confidence: 0.72,
    });
    assert.equal(inferred.status, "draft");
    assert.equal(inferred.origin, "inferred");
    assert.equal(inferred.evidence.source_session_id, "ses_profile");
    assert.match(inferred.evidence.excerpt, /先给结论/);

    const listed = await service.listEntries(ownerCtx());
    assert.equal(listed.length, 2);
    assert.ok(listed.some((entry) => entry.status === "draft"));

    const raw = JSON.parse(await readFile(storagePath, "utf8")) as { entries: unknown[] };
    assert.equal(raw.entries.length, 2, "画像必须原子持久化到独立存储文件");

    // 隐式提炼不能把 explicit active 降级。
    const protectedEntry = await service.upsertEntry(ownerCtx(), {
      user_id: "local_owner",
      scope: "ws:savalet",
      category: "coding_style",
      key: "preferred_language",
      value: "TypeScript",
      origin: "inferred",
      source_session_id: "ses_profile",
      excerpt: "也许可以用 TypeScript。",
    });
    assert.equal(protectedEntry.status, "active");
    assert.equal(protectedEntry.value, "Rust，示例保持简洁");
  });
});

test("workspace scope overrides global on export and drafts are opt-in", async () => {
  await withService(async (service) => {
    await service.upsertEntry(ownerCtx(), {
      user_id: "local_owner",
      scope: "global",
      category: "coding_style",
      key: "code_example_style",
      value: "使用 TypeScript",
      origin: "explicit",
      source_session_id: "ses_profile",
      excerpt: "示例代码默认用 TypeScript。",
    });
    await service.upsertEntry(ownerCtx(), {
      user_id: "local_owner",
      scope: "ws:savalet",
      category: "coding_style",
      key: "code_example_style",
      value: "使用 Rust，示例保持简洁",
      origin: "explicit",
      source_session_id: "ses_profile",
      excerpt: "Savalet 项目里的示例代码用 Rust。",
    });
    await service.upsertEntry(ownerCtx(), {
      user_id: "local_owner",
      scope: "ws:notes",
      category: "workflow",
      key: "note_heading_style",
      value: "使用二级标题分节",
      origin: "explicit",
      source_session_id: "ses_profile",
      excerpt: "笔记用二级标题分节。",
    });
    await service.upsertEntry(ownerCtx(), {
      user_id: "local_owner",
      scope: "ws:savalet",
      category: "communication",
      key: "answer_structure",
      value: "先给结论再展开推导",
      origin: "inferred",
      source_session_id: "ses_profile",
      excerpt: "以后回答技术问题，先给结论再展开推导。",
    });

    const notesExport = await service.exportProfile(ownerCtx("ws_notes"), {
      scope_filter: ["global", "ws:notes"],
    });
    assert.deepEqual(notesExport.scope_filter, ["global", "ws:notes"]);
    assert.equal(notesExport.include_drafts, false);
    const notesKeys = notesExport.entries.map((entry) => entry.key);
    assert.ok(notesKeys.includes("code_example_style"));
    assert.ok(notesKeys.includes("note_heading_style"));
    assert.ok(!notesKeys.includes("preferred_language"));
    assert.ok(!notesKeys.includes("answer_structure"));
    const codeStyle = notesExport.entries.find((entry) => entry.key === "code_example_style");
    assert.equal(codeStyle?.value, "使用 TypeScript");
    assert.match(notesExport.markdown_snippet, /## User Preferences \(Scope: global \+ ws:notes\)/);
    assert.doesNotMatch(notesExport.markdown_snippet, /Rust/);

    const savaletExport = await service.exportProfile(ownerCtx("ws_savalet"), {
      scope_filter: ["global", "ws:savalet"],
    });
    const override = savaletExport.entries.find((entry) => entry.key === "code_example_style");
    assert.equal(override?.value, "使用 Rust，示例保持简洁");
    assert.ok(!savaletExport.entries.some((entry) => entry.value === "使用 TypeScript"));

    const withDrafts = await service.exportProfile(ownerCtx("ws_savalet"), {
      scope_filter: ["global", "ws:savalet"],
      include_drafts: true,
    });
    assert.equal(withDrafts.include_drafts, true);
    const draft = withDrafts.entries.find((entry) => entry.key === "answer_structure");
    assert.equal(draft?.status, "draft");
  });
});

test("draft review persists and a new service instance reloads the same store", async () => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-user-profile-"));
  const storagePath = join(dir, "nested", "user-profile.json");
  try {
    const service = createUserProfileService({ storage_path: storagePath });
    const draft = await service.upsertEntry(ownerCtx(), {
      user_id: "local_owner",
      scope: "ws:savalet",
      category: "communication",
      key: "answer_structure",
      value: "先给结论再展开推导",
      origin: "inferred",
      source_session_id: "ses_profile",
      excerpt: "以后回答技术问题，先给结论再展开推导。",
    });

    const reloaded = createUserProfileService({ storage_path: storagePath });
    const listed = await reloaded.listEntries(ownerCtx(), { status: "draft" });
    assert.equal(listed.length, 1);

    const active = await reloaded.reviewDraft(ownerCtx(), draft.entry_id, "active");
    assert.equal(active.status, "active");
    assert.equal(active.updated_at >= draft.updated_at, true);

    const after = createUserProfileService({ storage_path: storagePath });
    const exported = await after.exportProfile(ownerCtx("ws_savalet"), {
      scope_filter: ["global", "ws:savalet"],
    });
    assert.ok(exported.entries.some((entry) => entry.entry_id === draft.entry_id));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("implicit extraction forces draft and keeps source session; heuristic fallback works offline", async () => {
  const llm = new MockLlmGateway({
    replies: [
      {
        text: JSON.stringify({
          entries: [
            {
              category: "communication",
              key: "Answer Structure",
              value: "先给结论再展开推导",
              confidence: 0.74,
              excerpt: "以后回答技术问题，先给结论再展开推导",
            },
            {
              category: "coding_style",
              key: "preferred_language",
              value: "Rust",
              confidence: 0.7,
              excerpt: "代码示例优先用 Rust",
            },
          ],
        }),
      },
    ],
  });
  await withService(
    async (service) => {
      const drafts = await service.extractImplicitDrafts(
        ownerCtx(),
        "以后回答技术问题，先给结论再展开推导。代码示例优先用 Rust。",
      );
      assert.equal(drafts.length, 2);
      assert.ok(drafts.every((entry) => entry.status === "draft"));
      assert.ok(drafts.every((entry) => entry.origin === "inferred"));
      assert.ok(drafts.every((entry) => entry.evidence.source_session_id === "ses_profile"));
      assert.ok(drafts.every((entry) => entry.evidence.excerpt.length > 0));
      assert.equal(drafts[0]?.key, "answer_structure");
      assert.equal(drafts[0]?.scope, "ws:savalet");
    },
    { llm },
  );

  await withService(async (service) => {
    const drafts = await service.extractImplicitDrafts(
      ownerCtx(),
      "以后回答技术问题，先给结论再展开推导。",
    );
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]?.status, "draft");
    assert.equal(drafts[0]?.origin, "inferred");
  });
});

test("implicit extraction uses a reasoning-model friendly output budget", async () => {
  const llm = new MockLlmGateway({
    replies: [
      {
        text: JSON.stringify({
          entries: [
            {
              category: "communication",
              key: "answer_structure",
              value: "先给结论再展开",
              confidence: 0.7,
              excerpt: "以后回答先给结论",
            },
          ],
        }),
      },
    ],
  });
  await withService(
    async (service) => {
      await service.extractImplicitDrafts(ownerCtx(), "以后回答先给结论再展开。");
      assert.equal(llm.callCount, 1);
      assert.equal(llm.calls[0]?.budget.max_output_tokens, 2500);
      assert.equal(llm.calls[0]?.budget.timeout_ms, 45000);
    },
    { llm },
  );
});

test("implicit extraction never returns an already active explicit entry", async () => {
  const llm = new MockLlmGateway({
    replies: [
      {
        text: JSON.stringify({
          entries: [
            {
              category: "coding_style",
              key: "preferred_language",
              value: "TypeScript",
              confidence: 0.8,
              excerpt: "也许可以用 TypeScript",
            },
          ],
        }),
      },
    ],
  });
  await withService(
    async (service) => {
      await service.upsertEntry(ownerCtx(), {
        user_id: "local_owner",
        scope: "ws:savalet",
        category: "coding_style",
        key: "preferred_language",
        value: "Rust",
        origin: "explicit",
        source_session_id: "ses_profile",
        excerpt: "示例代码优先用 Rust。",
      });

      const drafts = await service.extractImplicitDrafts(
        ownerCtx(),
        "也许可以用 TypeScript。",
      );
      assert.deepEqual(drafts, []);
      const exported = await service.exportProfile(ownerCtx("ws_savalet"), {
        scope_filter: ["global", "ws:savalet"],
      });
      const entry = exported.entries.find((item) => item.key === "preferred_language");
      assert.equal(entry?.value, "Rust");
      assert.equal(entry?.status, "active");
    },
    { llm },
  );
});

test("guest cannot read persisted owner entries after restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-user-profile-"));
  const storagePath = join(dir, "user-profile.json");
  try {
    const ownerService = createUserProfileService({ storage_path: storagePath });
    await ownerService.upsertEntry(ownerCtx(), {
      user_id: "local_owner",
      scope: "ws:notes",
      category: "workflow",
      key: "note_heading_style",
      value: "使用二级标题分节",
      origin: "explicit",
      source_session_id: "ses_profile",
      excerpt: "笔记用二级标题分节。",
    });

    const guestService = createUserProfileService({ storage_path: storagePath });
    await assert.rejects(() => guestService.listEntries(guestCtx()), isProfileError("ACTION_FORBIDDEN"));
    await assert.rejects(
      () => guestService.exportProfile(guestCtx(), { scope_filter: ["global", "ws:notes"] }),
      isProfileError("ACTION_FORBIDDEN"),
    );
    await assert.rejects(
      () => guestService.extractImplicitDrafts(guestCtx(), "以后回答尽量简洁。"),
      isProfileError("ACTION_FORBIDDEN"),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner cannot write another user's profile or export an invisible scope", async () => {
  await withService(async (service) => {
    await assert.rejects(
      () =>
        service.upsertEntry(ownerCtx(), {
          user_id: "someone_else",
          scope: "ws:savalet",
          category: "coding_style",
          key: "preferred_language",
          value: "Rust",
          origin: "explicit",
          source_session_id: "ses_profile",
          excerpt: "Rust",
        }),
      isProfileError("AUTH_REQUIRED"),
    );

    const restrictedCtx: RequestContext = {
      ...ownerCtx(),
      viewer: { role: "owner", user_id: "local_owner", visible_scopes: ["blog-public", "ws:notes"] },
    };
    await assert.rejects(
      () => service.exportProfile(restrictedCtx, { scope_filter: ["global", "ws:savalet"] }),
      isProfileError("SCOPE_FORBIDDEN"),
    );
  });
});

test("extractImplicitDrafts preserves ws: prefixed workspace_id as ws scope", async () => {
  await withService(async (service) => {
    const ctx = ownerCtx("ws:savalet");
    const drafts = await service.extractImplicitDrafts(
      ctx,
      "以后回答技术问题，先给结论再展开推导。",
    );
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]?.scope, "ws:savalet");
    assert.equal(drafts[0]?.status, "draft");
  });
});

test("extractImplicitDrafts ignores pure questions and respects empty LLM extraction", async () => {
  const emptyLlm = new MockLlmGateway({
    replies: [{ text: JSON.stringify({ entries: [] }) }],
  });
  await withService(
    async (service) => {
      const drafts = await service.extractImplicitDrafts(
        ownerCtx(),
        "以后请优先告诉我：我的笔记里有哪些反复出现的工程偏好？",
      );
      // LLM 正常返回空列表时绝不再回退启发式强塞问题。
      assert.equal(drafts.length, 0);
    },
    { llm: emptyLlm },
  );

  await withService(async (service) => {
    const q1 = await service.extractImplicitDrafts(
      ownerCtx(),
      "我的笔记里有哪些反复出现的工程偏好",
    );
    const q2 = await service.extractImplicitDrafts(
      ownerCtx(),
      "数学建模中有哪些常用的数据清洗方法，请举例说明",
    );
    assert.equal(q1.length, 0);
    assert.equal(q2.length, 0);
  });
});

test("synthesizeFromKnowledge distills drafts from private indexed workspaces and supports deleteEntry", async () => {
  const llm = new MockLlmGateway({
    replies: [
      {
        text: JSON.stringify({
          entries: [
            {
              category: "interest",
              key: "graph_community_search",
              value: "长期关注图数据挖掘与社区搜索算法（VLDB/KDD/ICDE 顶会论文）及数学建模数据分析。",
              confidence: 0.85,
              excerpt: "导师论文与数学建模工作区",
            },
          ],
        }),
      },
    ],
  });

  await withService(
    async (service) => {
      const ctx = ownerCtx();
      const created = await service.synthesizeFromKnowledge!(ctx, [
        {
          workspace_id: "ws_savalet",
          workspace_name: "导师论文",
          visibility: "ws:savalet",
          file_count: 10,
          sample_files: [{ rel_path: "2016---VLDB---ACS.pdf", mime: "application/pdf" }],
          excerpts: [{ rel_path: "2016---VLDB---ACS.pdf", text: "Attributed Community Search with CL-Tree." }],
        },
        {
          workspace_id: "ws_blog",
          workspace_name: "公开博客",
          visibility: "blog-public",
          file_count: 5,
          sample_files: [{ rel_path: "post.md", mime: "text/markdown" }],
          excerpts: [],
        },
      ]);
      assert.equal(created.length, 1);
      assert.equal(created[0]?.status, "draft");
      assert.equal(created[0]?.key, "graph_community_search");
      assert.equal(created[0]?.evidence.source_session_id, "knowledge_synthesis");

      const confirmed = await service.reviewDraft(ctx, created[0]!.entry_id, "active");
      assert.equal(confirmed.status, "active");

      const exported = await service.exportProfile(ctx, {
        scope_filter: ["global", "ws:savalet"],
      });
      assert.match(exported.markdown_snippet, /### 研究与关注领域/);
      assert.match(exported.markdown_snippet, /graph_community_search/);

      const deleted = await service.deleteEntry!(ctx, confirmed.entry_id);
      assert.equal(deleted, true);
      const after = await service.listEntries(ctx);
      assert.equal(after.length, 0);
    },
    { llm },
  );
});

test("programmatic synthesis analyzes knowledge base + conversation history with zero LLM calls and outputs Agent-ready Markdown", async () => {
  const llm = new MockLlmGateway({
    replies: [{ text: JSON.stringify({ entries: [] }) }],
  });

  await withService(
    async (service) => {
      const ctx = ownerCtx();
      const recentIso = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
      const created = await service.synthesizeFromKnowledge!(
        ctx,
        [
          {
            workspace_id: "ws_savalet",
            workspace_name: "数学建模与代码库",
            visibility: "ws:savalet",
            file_count: 12,
            sample_files: [
              { rel_path: "2026五一杯/data_clean.py", mime: "text/x-python", source_updated_at: recentIso },
              { rel_path: "2026五一杯/ahp_model.py", mime: "text/x-python", source_updated_at: recentIso },
              { rel_path: "2026五一杯/paper.tex", mime: "application/x-tex", source_updated_at: recentIso },
              { rel_path: "常用代码库/tarjan.ts", mime: "text/typescript" },
              { rel_path: "常用代码库/tarjan.test.ts", mime: "text/typescript" },
              { rel_path: "常用代码库/package.json", mime: "application/json" },
              { rel_path: "统计建模参考/2024国赛优秀论文.pdf", mime: "application/pdf" },
              { rel_path: "统计建模参考/回归分析笔记.md", mime: "text/markdown" },
            ],
            excerpts: [
              {
                rel_path: "2026五一杯/data_clean.py",
                text: "import numpy as np\nimport pandas as pd\nfrom scipy import stats\n# 五一杯数据清洗与异常值检测",
              },
              {
                rel_path: "统计建模参考/回归分析笔记.md",
                text: "---\ntitle: 回归分析\n---\n$$y = \\beta_0 + \\beta_1 x$$\n```python\nimport pandas as pd\n```",
              },
            ],
          },
          {
            workspace_id: "ws_blog",
            workspace_name: "公开博客",
            visibility: "blog-public",
            file_count: 20,
            sample_files: [{ rel_path: "rust_intro.md", mime: "text/markdown" }],
            excerpts: [{ rel_path: "rust_intro.md", text: "Rust ownership guide" }],
          },
        ],
        {
          mode: "programmatic",
          conversations: [
            {
              session_id: "ses_1",
              title: "数学建模数据清洗方法梳理",
              turns: [
                { role: "user", text: "数学建模中有哪些常用的数据清洗方法，请用表格对比说明？" },
                {
                  role: "assistant",
                  text: "| 方法 | 适用场景 |\n| --- | --- |\n| 3-Sigma / IQR | 异常值检测 |\n```python\ndf.dropna()\n```",
                  evidence_refs: ["[ev_1] 2026五一杯/data_clean.py L1-30 (doc_1)"],
                },
                {
                  role: "user",
                  text: "太长了，以后先给结论，表达简洁一点，尽量用程序化代码实现，减少 LLM 调用。",
                },
              ],
            },
            {
              session_id: "ses_2",
              title: "图谱界面交互优化",
              turns: [
                { role: "user", text: "现在节点动效看着太花哨廉价，我要克制清爽的界面，并且一切基于高性能。" },
                {
                  role: "assistant",
                  text: "已改为 Canvas 2D 平涂风格，消除重渲染卡顿。",
                },
              ],
            },
          ],
        },
      );

      // 纯程序化模式必须 0 模型调用
      assert.equal(llm.callCount, 0);
      assert.ok(created.length >= 6, `应产出目录+对话多维度草稿，实际 ${created.length} 条`);
      assert.ok(created.every((e) => e.status === "draft"));

      const keys = new Set(created.map((e) => e.key));
      assert.ok(keys.has("primary_domains"), "应归纳核心研究与关注领域");
      assert.ok(keys.has("recent_focus"), "应识别近 30 天活跃重心");
      assert.ok(keys.has("tech_stack"), "应识别 Python/TypeScript/LaTeX 技术栈");
      assert.ok(keys.has("knowledge_workflow"), "应归纳知识沉淀与文档习惯");
      assert.ok(keys.has("dialogue_focus"), "应结合历史问答与回复引用归纳高频主题");
      assert.ok(
        keys.has("communication_style") || keys.has("domain_communication_style"),
        "应从对话反馈归纳表达风格",
      );
      assert.ok(
        keys.has("engineering_constraints") ||
          keys.has("visual_design_taste") ||
          keys.has("hard_constraints"),
        "应从对话纠偏归纳工程/性能/审美约束并智能分域",
      );
      assert.ok(
        created.some((e) => e.scope === "domain:open_source"),
        "工程/代码栈与低 LLM 约束应自动划分到开源工程领域",
      );
      assert.ok(
        created.some((e) => e.scope === "domain:design_ui"),
        "界面审美偏好应自动划分到界面设计领域",
      );

      // 公开博客内容（Rust）不得混入私有知识库归纳结果
      assert.ok(!created.some((e) => /Rust/i.test(e.value)), "公开博客不应参与私有画像归纳");

      // 批量确认草稿生效
      const confirmed = await service.reviewDraftsBatch!(
        ctx,
        created.map((e) => e.entry_id),
        "active",
      );
      assert.equal(confirmed.length, created.length);
      assert.ok(confirmed.every((e) => e.status === "active"));

      // 导出 Agent-ready 自然语言 Markdown 简报
      const exported = await service.exportProfile(ctx, {
        scope_filter: ["global", "ws:savalet"],
      });
      assert.match(exported.markdown_snippet, /## User Preferences \(Scope: global \+ ws:savalet\)/);
      assert.match(exported.markdown_snippet, /### 个人画像速览/);
      assert.match(exported.markdown_snippet, /### 研究与关注领域/);
      assert.match(exported.markdown_snippet, /\*\*核心研究与关注方向\*\*/);
      assert.match(exported.markdown_snippet, /\*\*主力编程语言与工具栈\*\*/);
      assert.match(exported.markdown_snippet, /### 边界与约束/);
      assert.match(exported.markdown_snippet, /### 协作指引/);
      assert.doesNotMatch(exported.markdown_snippet, /\[coding_style\]/);
    },
    { llm },
  );
});

test("extractImplicitDrafts skips LLM calls on factual queries and emits canonical keys offline", async () => {
  const llm = new MockLlmGateway({
    replies: [{ text: JSON.stringify({ entries: [] }) }],
  });
  await withService(
    async (service) => {
      const skipped = await service.extractImplicitDrafts(
        ownerCtx(),
        "Tarjan 算法如何求强连通分量？",
      );
      assert.deepEqual(skipped, []);
      assert.equal(llm.callCount, 0, "纯事实问答不得浪费 LLM 调用");
    },
    { llm },
  );

  await withService(async (service) => {
    const drafts = await service.extractImplicitDrafts(
      ownerCtx(),
      "以后回答先给结论，不要长篇大论，尽量用程序化代码减少 LLM 调用。",
    );
    assert.ok(drafts.length >= 2);
    assert.ok(drafts.every((d) => !/_[0-9a-f]{8}$/.test(d.key)), "离线提炼应产出规范键名而非随机哈希");
    assert.ok(drafts.some((d) => d.key === "response_structure"));
    assert.ok(drafts.some((d) => d.key === "engineering_constraints"));
  });
});

test("follow-up style adjustments after CP-SAT classify into math_modeling domain and export cleanly by scenario", async () => {
  await withService(async (service) => {
    // 即使主人当前正在看公开博客（ws_blog_public），追问调整回答风格也绝不能因 SCOPE_FORBIDDEN 静默丢失！
    const followUpCtx: RequestContext = {
      ...ownerCtx("ws_blog_public"),
      session_window: {
        recent_turns: 1,
        recent_messages: [
          { role: "user", content: "帮我上网查一下cpsat是什么优化方法" },
          {
            role: "assistant",
            content: "CP-SAT 是 Google OR-Tools 中的约束规划求解器，基于 SAT 与延迟子句生成。",
          },
        ],
      },
    };
    const mathDrafts = await service.extractImplicitDrafts(
      followUpCtx,
      "讲得太学术了，通俗一点，别上来就列公式，先讲思路。",
    );
    assert.ok(mathDrafts.length >= 1, "追问调整回答方式必须被即时捕获为草稿");
    assert.equal(mathDrafts[0]?.scope, "domain:math_modeling");
    assert.equal(mathDrafts[0]?.status, "draft");

    // 另写入一条开源项目偏好与一条闲聊偏好，验证场景间完全隔离不混为一谈
    await service.upsertEntry(ownerCtx(), {
      user_id: "local_owner",
      scope: "domain:open_source",
      category: "coding_style",
      key: "tech_stack",
      value: "开源项目优先使用 TypeScript 与 Rust，并保持清晰模块化。",
      origin: "explicit",
      source_session_id: "manual_webui",
      excerpt: "开源项目偏好",
    });
    await service.upsertEntry(ownerCtx(), {
      user_id: "local_owner",
      scope: "domain:casual_chat",
      category: "communication",
      key: "chat_tone",
      value: "日常闲聊时语气轻松自然，像朋友一样交流。",
      origin: "explicit",
      source_session_id: "manual_webui",
      excerpt: "闲聊偏好",
    });
    await service.reviewDraft(ownerCtx(), mathDrafts[0]!.entry_id, "active");

    // 按「数学建模与科研分析」场景导出：开场白自然，且绝不混入开源项目或闲聊偏好
    const mathExport = await service.exportProfile(ownerCtx(), {
      scope_filter: ["global", "domain:math_modeling"],
    });
    assert.match(
      mathExport.markdown_snippet,
      /^先介绍下我的 AI 助手整理出来的我在「数学建模与科研分析」方面的偏好/,
    );
    assert.match(mathExport.markdown_snippet, /通俗|思路/);
    assert.doesNotMatch(mathExport.markdown_snippet, /像朋友一样交流/);
    assert.doesNotMatch(mathExport.markdown_snippet, /Rust/);

    // 按「开源项目与代码工程」场景导出：只含开源 + 全局，不混入闲聊或数学建模
    const ossExport = await service.exportProfile(ownerCtx(), {
      scope_filter: ["global", "domain:open_source"],
    });
    assert.match(
      ossExport.markdown_snippet,
      /^先介绍下我的 AI 助手整理出来的我在「开源项目与代码工程」方面的偏好/,
    );
    assert.match(ossExport.markdown_snippet, /TypeScript/);
    assert.doesNotMatch(ossExport.markdown_snippet, /像朋友一样交流/);
  });
});
