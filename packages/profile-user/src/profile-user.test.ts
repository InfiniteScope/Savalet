import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestContext, UserProfileEntry } from "@savalet/contracts";
import { matchScenario } from "./scenarios.ts";
import { MockLlmGateway } from "@savalet/llm-gateway";
import {
  analyzeConversationHistoryProgrammatically,
  classifyScenarioDomain,
  behaviorSuggestions,
  extractCanonicalDialogueDrafts,
  formatTaskBrief,
  selectTaskPreferences,
  createUserProfileService,
  formatPromptProfileSnapshot,
  isCurrentInterest,
  parseInterestStatement,
  USER_PROFILE_CATEGORIES,
  UserProfileError,
  type UserProfileService,
} from "./index.ts";

test("a fresh profile has no author scenarios, only owner-created and used scopes are listed", async () => {
  await withService(async (profile, storage_path) => {
    const ctx = ownerCtx("");
    assert.deepEqual(await profile.listScenarios!(ctx), []);
    assert.deepEqual(await profile.extractImplicitDrafts(ctx, "以后代码都放在 /home/example/private/notes.md 里。"), []);
    const create = { action: "create", label: "户外写生", keywords: ["水彩画", "油画棒", "水彩画"] } as const;
    await assert.rejects(profile.listScenarios!(guestCtx()), UserProfileError);
    await assert.rejects(profile.manageScenario!(guestCtx(), { action: "create", label: "不允许" }), UserProfileError);
    const [scene] = await profile.manageScenario!(ctx, { ...create, keywords: [...create.keywords] });
    assert.deepEqual(scene!.keywords, ["水彩画", "油画棒"]);
    const scope = scene!.scope;
    await assert.rejects(profile.manageScenario!(ctx, { action: "create", label: " 户外写生 " }), /已经存在/);
    for (const label of ["global", "全局通用", "标题\n另一条", "abc*"]) {
      await assert.rejects(profile.manageScenario!(ctx, { action: "update", scope, label }), UserProfileError);
    }
    const other = { ...ctx, viewer: { ...ctx.viewer, user_id: "another" } };
    assert.deepEqual(await profile.listScenarios!(other), []);
    await assert.rejects(profile.manageScenario!(other, { action: "delete", scope }), UserProfileError);
    const reopened = createUserProfileService({ storage_path });
    assert.deepEqual(await reopened.listScenarios!(ctx), [scene]);
    const [draft] = await reopened.extractImplicitDrafts(ctx, "以后水彩画的材料清单用表格。");
    assert.equal(draft!.scope, scope);
    assert.equal(draft!.status, "draft");
    assert.match(draft!.value, /水彩画的材料清单用表格/);
    assert.doesNotMatch(draft!.value, /对比方案/);
    await assert.rejects(profile.manageScenario!(ctx, { action: "delete", scope }), /偏好/);
    await profile.reviewDraft(ctx, draft!.entry_id, "active");
    const restricted = await profile.exportProfile(ctx, { scope_filter: ["global", "ws:notes"] });
    assert.equal(restricted.entries.length, 0);
    const all = await profile.exportProfile(ctx, { scope_filter: ["global"], all_domains: true });
    assert.match(all.markdown_snippet, /户外写生/);
    assert.ok(!JSON.stringify(all).includes("油画棒"));
    await assert.rejects(profile.manageScenario!(ctx, { action: "delete", scope }), /偏好/);
    await profile.updateEntry!(ctx, draft!.entry_id, { scope: "ws:notes" });
    assert.deepEqual(await profile.manageScenario!(ctx, { action: "delete", scope }), []);
    await assert.rejects(reopened.updateEntry!(ctx, draft!.entry_id, { scope }), UserProfileError);
    assert.equal((await reopened.listEntries(ctx))[0]?.scope, "ws:notes");
  });
});

test("literal matching respects word boundaries, negation and equally strong competing signals", () => {
  const art = { scope: "domain:brush", label: "绘画", keywords: ["Art", "色彩"], custom: true };
  const garden = { scope: "domain:flowers", label: "花艺", keywords: ["色彩", "色彩搭配"], custom: true };
  for (const scenes of [[art, garden], [garden, art]]) {
    assert.equal(matchScenario("The cart is ready", scenes), undefined);
    assert.equal(matchScenario("without art", scenes), undefined);
    assert.equal(matchScenario("谈谈色彩", scenes), undefined);
    assert.equal(matchScenario("ＡＲＴ lessons", scenes), art);
    assert.equal(matchScenario("想了解色彩搭配", scenes), garden);
    assert.equal(matchScenario("不谈绘画，只讲花艺", scenes), garden);
  }
});

test("customizing a legacy scope retires its old inference and teaching shortcuts", async () => {
  await withService(async service => {
    const ctx = ownerCtx("");
    const scope = "domain:casual_chat";
    const entry = await service.upsertEntry(ctx, {
      user_id: ctx.viewer.user_id, scope, key: "teaching", category: "communication",
      origin: "explicit", value: "用类比解释陌生概念。", source_session_id: ctx.session_id, excerpt: "教学",
    });
    const lookup = (text: string, fallback: string | null = null) => service.exportProfile(ctx, {
      scope_filter: ["global", scope], scenario_query: { text, fallback },
    });
    assert.equal((await lookup("解释一下光合作用")).entries.length, 1);
    await service.manageScenario!(ctx, { action: "update", scope, label: "自然课", keywords: ["植物学"] });
    assert.deepEqual((await lookup("解释一下光合作用")).entries, []);
    assert.deepEqual((await lookup("早安", scope)).entries, []);
    assert.deepEqual(await service.extractImplicitDrafts(ctx, "以后闲聊时像朋友一样就好。"), []);
    assert.equal((await lookup("植物学的例子")).entries[0]?.entry_id, entry.entry_id);
    assert.equal((await service.exportProfile(ctx, { scope_filter: [scope] })).entries[0]?.entry_id, entry.entry_id);
  });
});

test("a topic observation needs independent user conversations, not a list of likely disciplines", () => {
  const chat = (session_id: string, text: string) => ({ session_id, title: "", turns: [
    { role: "user" as const, text },
    { role: "assistant" as const, text: "介绍一下量子力学" },
  ] });
  const one = chat("a", "介绍一下陶瓷修复");
  const unrelated = chat("b", "代码仓库里的用户画像模块怎么写？");
  const focus = (sessions: ReturnType<typeof chat>[]) =>
    analyzeConversationHistoryProgrammatically(sessions).find(d => d.key === "dialogue_focus");
  assert.equal(focus([one, one, unrelated]), undefined);
  const result = focus([one, chat("c", "讲讲陶瓷修复"), unrelated]);
  assert.equal(result?.value, "最近聊过「陶瓷修复」。");
  assert.equal(result?.observation_count, 2);
  assert.equal(result?.scope, "global");
  for (const text of ["这件衣服看起来太廉价了", "这个菜很清爽", "如何设计家庭旅行线路？", "测试下新相机的性能", "仓库里还有库存吗？"]) {
    assert.equal(classifyScenarioDomain(text), "global", text);
    assert.deepEqual(extractCanonicalDialogueDrafts(text), [], text);
  }
  for (const task of ["烘焙", "插花", "换盆", "骑行"]) {
    const [item] = extractCanonicalDialogueDrafts("我" + task + "时习惯先检查需要的工具。");
    assert.equal(item?.value, task + "时，先检查需要的工具。");
  }
  const [ideas] = extractCanonicalDialogueDrafts("以后帮我策划活动先讲思路。");
  assert.match(ideas!.value, /思路/);
  assert.doesNotMatch(ideas!.value, /公式|代码|推导/);
  const [code] = extractCanonicalDialogueDrafts("以后代码示例优先用 Kotlin。");
  assert.match(code!.value, /Kotlin/);
  assert.doesNotMatch(code!.value, /Rust|Python|单元测试|函数式/);
});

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

test("concurrent manual additions deduplicate under the shared lock without changing explicit upserts", async () => {
  await withService(async (first, storage_path) => {
    const second = createUserProfileService({ storage_path });
    const ctx = ownerCtx();
    await Promise.all([first.listEntries(ctx), second.listEntries(ctx)]);
    const input = {
      user_id: "local_owner", scope: "global", category: "workflow",
      value: "Keep  the original examples.", origin: "explicit", source_session_id: "manual_webui", excerpt: "Keep the original examples.",
    } as const;
    const results = await Promise.allSettled([
      first.upsertEntry(ctx, { ...input, key: "explicit_aaaaaaaaaaaaaaaa" }),
      second.upsertEntry(ctx, { ...input, key: "explicit_bbbbbbbbbbbbbbbb", value: "keep the original examples" }),
    ]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const conflict = results.find(result => result.status === "rejected");
    assert.ok(conflict && isProfileError("INVALID_STATE")(conflict.reason));
    const rows = await second.listEntries(ctx);
    assert.equal(rows.length, 1);
    const existing = rows[0]!;
    const edit = await first.upsertEntry(ctx, { ...input, key: existing.key, value: "Updated rule" });
    assert.equal(edit.entry_id, existing.entry_id);
    const named = await second.upsertEntry(ctx, { ...input, key: "custom_rule", value: edit.value });
    assert.notEqual(named.entry_id, existing.entry_id);
    const scoped = await second.upsertEntry(ctx, {
      ...input, key: "explicit_cccccccccccccccc", scope: "domain:writing", value: edit.value,
    });
    assert.equal(scoped.status, "active");
  });
});

test("manual additions cannot bypass review or revive ignored suggestions with fresh keys", async () => {
  await withService(async service => {
    const ctx = ownerCtx();
    const suggestion = await service.upsertEntry(ctx, {
      user_id: "local_owner", scope: "global", category: "terminology", key: "term_sv",
      value: "SV means Savalet", meta: { alias_from: "SV", alias_to: "Savalet" },
      origin: "inferred", source_session_id: "agent:codex", excerpt: "SV means Savalet",
    });
    const submit = () => service.upsertEntry(ctx, {
      user_id: "local_owner", scope: "global", category: "terminology", key: "explicit_0000000000000001",
      value: "sv means another term", excerpt: "sv means another term", meta: { alias_from: "sv", alias_to: "another term" },
      origin: "explicit", source_session_id: "manual_webui",
    });
    await assert.rejects(submit, isProfileError("INVALID_STATE"));
    await service.reviewDraft(ctx, suggestion.entry_id, "rejected");
    await assert.rejects(submit, isProfileError("INVALID_STATE"));
    const rows = await service.listEntries(ctx);
    assert.deepEqual(rows.map(row => [row.entry_id, row.status]), [[suggestion.entry_id, "rejected"]]);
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
    assert.match(notesExport.markdown_snippet, /【工作区 notes】使用二级标题分节/);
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
        "如果有多种方案，以后回答技术问题，先给结论再展开推导。代码示例优先用 Rust。",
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
      await service.extractImplicitDrafts(ownerCtx(), "如果篇幅有限，以后回答先给结论再展开。");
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

test("personal statements stay local, age out of automatic use, and only repeated evidence reinforces them", async () => {
  const llm = new MockLlmGateway({ replies: [] });
  await withService(async service => {
    const ctx = ownerCtx("");
    const text = "我最近在关注 Agent 工程。";
    const [draft] = await service.extractImplicitDrafts(ctx, text);
    assert.ok(draft);
    assert.equal(draft.scope, "global");
    assert.equal(draft.status, "draft");
    assert.equal(draft.label, "近期关注");
    assert.equal(draft.key, parseInterestStatement("我最近对Agent工程很感兴趣")?.key);
    const [retry] = await service.extractImplicitDrafts(ctx, text);
    assert.ok(retry);
    assert.equal(retry.observation_count, 1);
    const [repeat] = await service.extractImplicitDrafts({ ...ctx, session_id: "next" }, text);
    assert.ok(repeat);
    assert.equal(repeat.observation_count, 2);
    assert.equal(repeat.entry_id, draft.entry_id);
    const accepted = await service.reviewDraft(ctx, draft.entry_id, "active");
    const after = Date.parse(accepted.last_seen_at!) + 30 * 86_400_000;
    assert.equal(isCurrentInterest(accepted, after - 1), true);
    assert.equal(isCurrentInterest(accepted, after), false);
    assert.equal(isCurrentInterest({ ...accepted, pinned: true }, after), true);
    assert.equal((await service.listEntries(ctx, { status: "active" })).length, 1);
    const [long] = await service.extractImplicitDrafts(ownerCtx(), "我长期关注强化学习");
    assert.ok(long);
    assert.equal(long.scope, "ws:savalet");
    assert.equal(long.label, "长期兴趣");
    assert.equal(isCurrentInterest(long, after), true);
    await service.reviewDraft(ownerCtx(), long.entry_id, "rejected");
    assert.deepEqual(await service.extractImplicitDrafts(ownerCtx(), "我对强化学习感兴趣"), []);
    for (const input of ["这次请用英文回答。", "我关注哪些方向？", "我对推理不感兴趣",
      "我最近不再关注强化学习", "他对大模型感兴趣", "“我对强化学习感兴趣”", "请帮我查一下强化学习"]) {
      assert.deepEqual(await service.extractImplicitDrafts(ctx, input), [], input);
    }
    assert.equal(llm.callCount, 0);
  }, { llm });
});

test("casual tone reversals require review and reuse the original key across batch and individual approvals", async () => {
  await withService(async service => {
    const ctx = ownerCtx("");
    const [casual] = await service.extractImplicitDrafts(ctx, "以后闲聊时像朋友一样就好。");
    assert.ok(casual);
    assert.equal(casual.scope, "domain:casual_chat");
    await service.reviewDraft(ctx, casual.entry_id, "active");
    const [formal] = await service.extractImplicitDrafts(ctx, "以后聊天时正式一点。");
    assert.ok(formal);
    assert.equal(formal.supersedes_entry_id, casual.entry_id);
    assert.deepEqual((await service.listEntries(ctx, { status: "active" })).map(e => e.value), [casual.value]);
    const [approved] = await service.reviewDraftsBatch!(ctx, [formal.entry_id], "active");
    assert.ok(approved);
    assert.equal(approved.key, "chat_tone");
    const [again] = await service.extractImplicitDrafts(ctx, "闲聊时轻松一点。");
    assert.ok(again);
    assert.equal(again.supersedes_entry_id, formal.entry_id);
    assert.equal((await service.reviewDraft(ctx, again.entry_id, "active")).key, "chat_tone");
    assert.deepEqual((await service.listEntries(ctx, { status: "active" })).map(e => e.value), [again.value]);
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

test("hybrid synthesis checks quotes against user turns, keeps files local and supports deletion", async () => {
  const llm = new MockLlmGateway({
    replies: [
      {
        text: JSON.stringify({
          entries: [
            {
              category: "interest",
              key: "graph_community_search",
              value: "正在做图数据挖掘与社区搜索。",
              confidence: 0.85,
              excerpt: "我一直在做图数据挖掘与社区搜索",
            },
            {
              category: "communication", key: "invented", value: "偏好表格。", confidence: 0.8,
              excerpt: "喜欢用表格",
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
      assert.equal(llm.callCount, 0);
      assert.ok(!created.some(e => e.key === "graph_community_search"));
      const suggestions = await service.synthesizeFromKnowledge!(ctx, [{
        workspace_id: "ws_savalet", workspace_name: "导师论文", visibility: "ws:savalet",
        file_count: 1, sample_files: [], excerpts: [{ rel_path: "private.md", text: "私有原文" }],
      }], { mode: "hybrid", conversations: [{
        title: "讨论", session_id: "research", turns: [
          { role: "user", text: "我一直在做图数据挖掘与社区搜索" },
          { role: "assistant", text: "喜欢用表格" },
        ],
      }] });
      assert.doesNotMatch(llm.calls[0]!.envelope.dynamic_suffix.join(" "), /喜欢用表格|私有原文|导师论文/);
      assert.ok(!suggestions.some(e => e.key === "invented"));
      const item = suggestions.find(e => e.key === "graph_community_search")!;
      assert.equal(item.status, "draft");
      assert.equal(item.evidence.source_session_id, "conversation_synthesis");
      const confirmed = await service.reviewDraft(ctx, item.entry_id, "active");
      assert.equal(confirmed.status, "active");

      const exported = await service.exportProfile(ctx, {
        scope_filter: ["global", item.scope],
      });
      assert.match(exported.markdown_snippet, /图数据挖掘/);
      assert.doesNotMatch(exported.markdown_snippet, /graph_community_search/);

      const deleted = await service.deleteEntry!(ctx, confirmed.entry_id);
      assert.equal(deleted, true);
      const after = await service.listEntries(ctx);
      assert.ok(!after.some(e => e.entry_id === item.entry_id));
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
      assert.ok(keys.has("primary_domains"), "应识别多份资料中的主题");
      assert.ok(keys.has("recent_focus"), "应识别近 30 天活跃重心");
      assert.ok(keys.has("tech_stack"), "应识别 Python/TypeScript/LaTeX 技术栈");
      assert.ok(keys.has("knowledge_workflow"), "应统计资料格式");
      assert.ok(!keys.has("dialogue_focus"), "每个话题只出现一次，不能归纳为反复讨论的主题");
      assert.ok(
        keys.has("response_structure") && keys.has("response_conciseness"),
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

      // 导出所有场景的 Agent-ready 自然语言 Markdown 简报
      const exported = await service.exportProfile(ctx, {
        all_domains: true,
        scope_filter: ["global", "ws:savalet"],
      });
      assert.match(exported.markdown_snippet, /^## 协作偏好/);
      assert.match(exported.markdown_snippet, /先给结论/);
      assert.doesNotMatch(exported.markdown_snippet, /画像速览|资料涉及|资料中出现|长期深耕|约.*%/);
      assert.ok(exported.entries.some(e => e.key === "primary_domains"));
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
      /^## 协作偏好 · 数学建模与科研/,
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
      /^## 协作偏好 · 开源与工程/,
    );
    assert.match(ossExport.markdown_snippet, /TypeScript/);
    assert.doesNotMatch(ossExport.markdown_snippet, /像朋友一样交流/);
  });
});

// ==================== Wave 2A: 渐进学习、永久忽略与 Hermes 画像引擎测试 ====================

test("v1 store migrates seamlessly to v2 and auto-seeds tombstones for rejected entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-user-profile-v1-"));
  const storagePath = join(dir, "user-profile.json");
  try {
    const legacyV1 = {
      schema_version: "savalet.user_profile_store.v1",
      user_id: "local_owner",
      entries: [
        {
          entry_id: "up_legacy_active",
          user_id: "local_owner",
          scope: "global",
          category: "communication",
          key: "response_structure",
          value: "先给核心结论再展开步骤。",
          status: "active",
          origin: "explicit",
          confidence: 1,
          evidence: { source_session_id: "ses_old", excerpt: "先给结论" },
          created_at: "2026-10-01T00:00:00Z",
          updated_at: "2026-10-01T00:00:00Z",
          visibility: "owner-private",
        },
        {
          entry_id: "up_legacy_rejected",
          user_id: "local_owner",
          scope: "global",
          category: "interest",
          key: "primary_domains",
          value: "核心关注：前端交互与视觉设计。",
          status: "rejected",
          origin: "inferred",
          confidence: 0.75,
          evidence: { source_session_id: "knowledge_synthesis", excerpt: "旧扫描" },
          created_at: "2026-10-01T00:00:00Z",
          updated_at: "2026-10-01T00:00:00Z",
          visibility: "owner-private",
        },
      ],
    };
    await writeFile(storagePath, JSON.stringify(legacyV1, null, 2), "utf8");

    const service = createUserProfileService({ storage_path: storagePath });
    const all = await service.listEntries(ownerCtx());
    assert.equal(all.length, 2);
    assert.equal(all[0]?.observation_count, 1);
    assert.ok(all[0]?.fingerprint?.startsWith("fp_"));

    const tombs = await service.listTombstones!(ownerCtx());
    assert.equal(tombs.length, 1);
    assert.equal(tombs[0]?.key, "primary_domains");

    // 再次扫描知识库绝不能把已 rejected 的 primary_domains 复活为 draft
    const resynth = await service.synthesizeFromKnowledge!(
      ownerCtx(),
      [
        {
          workspace_id: "ws_savalet",
          workspace_name: "前端设计笔记",
          visibility: "ws:savalet",
          file_count: 5,
          sample_files: [{ rel_path: "ui/layout.css", mime: "text/css" }],
          excerpts: [{ rel_path: "ui/layout.css", text: "React Tailwind layout design system" }],
        },
      ],
      { mode: "programmatic" },
    );
    assert.ok(!resynth.some((e) => e.key === "primary_domains"), "v1 迁移的 rejected 条目绝不可复活");
    const afterRejected = await service.listEntries(ownerCtx(), { status: "rejected" });
    assert.ok(afterRejected.some((e) => e.entry_id === "up_legacy_rejected"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejected draft NEVER resurrects across synthesis, live extraction, or sibling keys", async () => {
  const llm = new MockLlmGateway({
    replies: [
      {
        text: JSON.stringify({
          entries: [
            {
              category: "communication",
              key: "concise_style_alt",
              value: "回答优先采用「先给核心结论，再展开依据或步骤」的结构，避免冗长铺垫。",
              confidence: 0.8,
              excerpt: "先给结论",
            },
          ],
        }),
      },
    ],
  });

  await withService(
    async (service) => {
      const ctx = ownerCtx();
      // 1) 通过实时提取产生一条草稿并驳回
      const initial = await service.extractImplicitDrafts(ctx, "以后回答先给结论。");
      assert.equal(initial.length, 1);
      const rejected = await service.reviewDraft(ctx, initial[0]!.entry_id, "rejected");
      assert.equal(rejected.status, "rejected");
      assert.ok(typeof rejected.rejected_at === "string" && rejected.rejected_at.length > 0);

      // 2) 再次触发实时提取 -> 必须返回空数组，绝不复活
      const retryLive = await service.extractImplicitDrafts(ctx, "以后回答先给结论。");
      assert.deepEqual(retryLive, []);

      // 3) 跨不同 key 的语义近义提案（例如 batch synthesis 或 LLM 换了个 key）也必须被墓碑拦截
      const siblingAttempt = await service.upsertEntry(ctx, {
        user_id: "local_owner",
        scope: "global",
        category: "communication",
        key: "communication_style",
        value: rejected.value,
        origin: "inferred",
        source_session_id: "conversation_synthesis",
        excerpt: "先给结论",
        confidence: 0.85,
      });
      assert.equal(siblingAttempt.status, "rejected");

      // 4) 触发知识库+对话程序化归纳 -> 依然绝不复活
      const resynth = await service.synthesizeFromKnowledge!(
        ctx,
        [],
        {
          mode: "programmatic",
          conversations: [
            {
              session_id: "ses_r1",
              title: "测试",
              turns: [{ role: "user", text: "以后回答先给结论。" }],
            },
          ],
        },
      );
      assert.ok(!resynth.some((e) => e.key === rejected.key || e.value === rejected.value));

      // 5) hybrid LLM 归纳提示词中必须包含已忽略条目避重约束
      await service.synthesizeFromKnowledge!(
        ctx,
        [
          {
            workspace_id: "ws_savalet",
            workspace_name: "研究资料",
            visibility: "ws:savalet",
            file_count: 3,
            sample_files: [{ rel_path: "a.md", mime: "text/markdown" }],
            excerpts: [],
          },
        ],
        { mode: "hybrid", conversations: [{
          session_id: "ses_revisit", title: "偏好", turns: [{ role: "user", text: "以后回答先给结论。" }],
        }] },
      );
      const synthCall = llm.calls[llm.calls.length - 1];
      assert.ok(synthCall, "hybrid 模式应调用一次 LLM");
      assert.match(synthCall.envelope.stable_prefix.join("\n"), /永久忽略/);
    },
    { llm },
  );
});

test("deleteEntry records tombstone for inferred drafts, allows purge, and restoreEntry clears tombstone", async () => {
  await withService(async (service) => {
    const ctx = ownerCtx();
    const draft = await service.upsertEntry(ctx, {
      user_id: "local_owner",
      scope: "global",
      category: "communication",
      key: "response_conciseness",
      value: "偏好简洁直白、高信息密度的表达，减少客套话和重复铺垫。",
      origin: "inferred",
      source_session_id: "ses_1",
      excerpt: "别啰嗦",
      confidence: 0.78,
    });

    // 删除隐式草稿默认写入永久忽略墓碑
    assert.equal(await service.deleteEntry!(ctx, draft.entry_id), true);
    const reattempted = await service.upsertEntry(ctx, {
      user_id: "local_owner",
      scope: "global",
      category: "communication",
      key: "response_conciseness",
      value: "偏好简洁直白、高信息密度的表达，减少客套话和重复铺垫。",
      origin: "inferred",
      source_session_id: "ses_2",
      excerpt: "简洁一点",
      confidence: 0.8,
    });
    assert.equal(reattempted.status, "rejected");
    assert.equal((await service.listEntries(ctx)).length, 0);

    // 手动显式添加可以清除墓碑并立即生效
    const manual = await service.upsertEntry(ctx, {
      user_id: "local_owner",
      scope: "global",
      category: "communication",
      key: "response_conciseness",
      value: "极简直给，先给结论。",
      origin: "explicit",
      source_session_id: "manual_webui",
      excerpt: "手动添加",
    });
    assert.equal(manual.status, "active");
    assert.equal((await service.listTombstones!(ctx)).length, 0);

    // 驳回另一条草稿后通过 restoreEntry 恢复并清除墓碑
    const draft2 = await service.upsertEntry(ctx, {
      user_id: "local_owner",
      scope: "global",
      category: "workflow",
      key: "collaboration_pattern",
      value: "偏好分步骤拆解任务。",
      origin: "inferred",
      source_session_id: "ses_3",
      excerpt: "分步骤来",
    });
    await service.reviewDraft(ctx, draft2.entry_id, "rejected");
    assert.equal((await service.listTombstones!(ctx)).length, 1);

    const restored = await service.restoreEntry!(ctx, draft2.entry_id, "active");
    assert.equal(restored.status, "active");
    assert.equal(restored.rejected_at, undefined);
    assert.equal((await service.listTombstones!(ctx)).length, 0);

    // 删除 rejected 记录时传 purge_tombstone: true 清除墓碑
    const draft3 = await service.upsertEntry(ctx, {
      user_id: "local_owner",
      scope: "global",
      category: "interest",
      key: "custom_topic",
      value: "关注分布式共识算法。",
      origin: "inferred",
      source_session_id: "ses_4",
      excerpt: "分布式共识",
    });
    await service.reviewDraft(ctx, draft3.entry_id, "rejected");
    assert.equal((await service.listTombstones!(ctx)).length, 1);
    await service.deleteEntry!(ctx, draft3.entry_id, { purge_tombstone: true });
    assert.equal((await service.listTombstones!(ctx)).length, 0);
  });
});

test("manual explicit and pinned preferences take strict precedence over inferred workspace entries in export", async () => {
  await withService(async (service) => {
    const ctx = ownerCtx();
    await service.upsertEntry(ctx, {
      user_id: "local_owner",
      scope: "global",
      category: "coding_style",
      key: "code_example_style",
      label: "全局代码风格",
      value: "手动指定：所有示例默认 TypeScript 严格模式。",
      origin: "explicit",
      pinned: true,
      source_session_id: "manual_webui",
      excerpt: "手动设定",
    });
    const wsDraft = await service.upsertEntry(ctx, {
      user_id: "local_owner",
      scope: "ws:savalet",
      category: "coding_style",
      key: "code_example_style",
      value: "系统归纳：该目录包含较多 Shell 脚本。",
      origin: "inferred",
      source_session_id: "ses_ws",
      excerpt: "shell 脚本",
    });
    await service.reviewDraft(ctx, wsDraft.entry_id, "active");

    const exported = await service.exportProfile(ctx, {
      scope_filter: ["global", "ws:savalet"],
    });
    const chosen = exported.entries.find((e) => e.key === "code_example_style");
    assert.equal(chosen?.origin, "explicit");
    assert.equal(chosen?.pinned, true);
    assert.match(chosen?.value ?? "", /TypeScript 严格模式/);
  });
});

test("optional key auto-generation and updateEntry edit in place & promote to explicit", async () => {
  await withService(async (service) => {
    const ctx = ownerCtx();
    assert.ok(USER_PROFILE_CATEGORIES.includes("terminology"));
    assert.ok(USER_PROFILE_CATEGORIES.includes("domain_context"));

    const term = await service.upsertEntry(ctx, {
      user_id: "local_owner",
      scope: "global",
      category: "terminology",
      label: "DSH → DeepSeekHarness",
      value: "DSH 指代 DeepSeekHarness",
      origin: "explicit",
      meta: { alias_from: "DSH", alias_to: "DeepSeekHarness" },
      source_session_id: "manual_webui",
      excerpt: "DSH = DeepSeekHarness",
    });
    assert.equal(term.key, "term_dsh");
    assert.equal(term.status, "active");

    const draft = await service.upsertEntry(ctx, {
      user_id: "local_owner",
      scope: "global",
      category: "communication",
      value: "偏好先给结论再展开。",
      origin: "inferred",
      source_session_id: "ses_edit",
      excerpt: "先给结论",
      confidence: 0.72,
    });
    assert.ok(draft.key.startsWith("communication_"));

    const edited = await service.updateEntry!(ctx, draft.entry_id, {
      category: "domain_context",
      scope: "domain:ai_agent",
      label: "AI 工程默认深度",
      value: "讨论 Agent 架构时直接分析状态机与上下文边界。",
      pinned: true,
      promote_to_explicit: true,
    });
    assert.equal(edited.entry_id, draft.entry_id);
    assert.equal(edited.category, "domain_context");
    assert.equal(edited.scope, "domain:ai_agent");
    assert.equal(edited.label, "AI 工程默认深度");
    assert.equal(edited.origin, "explicit");
    assert.equal(edited.status, "active");
    assert.equal(edited.confidence, 1);
    assert.equal(edited.pinned, true);
    assert.equal((await service.listEntries(ctx)).length, 2);
  });
});

test("terminology aliases and domain_context priors are extracted live and in batch synthesis", async () => {
  await withService(async (service) => {
    const ctx = ownerCtx();
    const live = await service.extractImplicitDrafts(
      ctx,
      "我喜欢把 DeepSeekHarness 叫做 DSH。我说的名词多数指向计算机或电子信息领域。",
    );
    const term = live.find((e) => e.category === "terminology");
    const dom = live.find((e) => e.category === "domain_context");
    assert.ok(term, "应自动提取 DSH 简称映射");
    assert.equal(term.scope, "global");
    assert.equal(term.meta?.alias_from, "DSH");
    assert.equal(term.meta?.alias_to, "DeepSeekHarness");
    assert.equal(term.label, "DSH → DeepSeekHarness");

    assert.ok(dom, "应自动提取默认专业语境");
    assert.equal(dom.scope, "global");
    assert.match(dom.value, /计算机或电子信息/);

    // 批量历史对话同样可捕获别名与语境，并与实时提取共享规范键名
    const synth = await service.synthesizeFromKnowledge!(
      ctx,
      [],
      {
        mode: "programmatic",
        conversations: [
          {
            session_id: "ses_alias_1",
            title: "术语约定",
            turns: [{ role: "user", text: "以后 SV 指 Savalet，方便沟通。" }],
          },
        ],
      },
    );
    const svTerm = synth.find((e) => e.category === "terminology" && e.meta?.alias_from === "SV");
    assert.ok(svTerm, "批量归纳也应提取 SV → Savalet");
    assert.equal(svTerm.meta?.alias_to, "Savalet");
  });
});

test("confidence compounds across multiple sessions and observations", async () => {
  await withService(async (service) => {
    const baseCtx = ownerCtx();
    const d1 = await service.upsertEntry(
      { ...baseCtx, session_id: "ses_a" },
      {
        user_id: "local_owner",
        scope: "global",
        category: "communication",
        key: "response_conciseness",
        value: "表达简洁直白，减少铺垫。",
        origin: "inferred",
        source_session_id: "ses_a",
        excerpt: "简洁一点",
        confidence: 0.65,
      },
    );
    const d2 = await service.upsertEntry(
      { ...baseCtx, session_id: "ses_b" },
      {
        user_id: "local_owner",
        scope: "global",
        category: "communication",
        key: "response_conciseness",
        value: "表达简洁直白，减少铺垫。",
        origin: "inferred",
        source_session_id: "ses_b",
        excerpt: "别太啰嗦",
        confidence: 0.65,
      },
    );
    const d3 = await service.upsertEntry(
      { ...baseCtx, session_id: "ses_c" },
      {
        user_id: "local_owner",
        scope: "global",
        category: "communication",
        key: "response_conciseness",
        value: "表达简洁直白，减少铺垫。",
        origin: "inferred",
        source_session_id: "ses_c",
        excerpt: "精简点",
        confidence: 0.65,
      },
    );
    assert.equal(d3.observation_count, 3);
    assert.equal(d3.session_ids?.length, 3);
    assert.ok(d2.confidence > d1.confidence);
    assert.ok(d3.confidence > d2.confidence);
    assert.ok(d3.confidence <= 0.96);
  });
});

test("contradictory inferred preference creates supersedes_entry_id draft and approval atomically replaces old active entry", async () => {
  await withService(async (service) => {
    const ctx = ownerCtx();
    const active = await service.upsertEntry(ctx, {
      user_id: "local_owner",
      scope: "global",
      category: "communication",
      key: "explanation_style",
      value: "解释算法时先讲核心直觉，不要上来就列公式。",
      origin: "explicit",
      meta: { dimension: "intuition_before_formula" },
      source_session_id: "manual_webui",
      excerpt: "先讲思路别列公式",
    });
    assert.equal(active.status, "active");

    // 对立维度隐式信号不得覆盖现有 active，而是产出带 supersedes_entry_id 的演进草稿
    const evolveDraft = await service.upsertEntry(ctx, {
      user_id: "local_owner",
      scope: "global",
      category: "communication",
      key: "explanation_style",
      value: "讨论算法时偏好严格数学推导、完整公式与定理证明。",
      origin: "inferred",
      meta: { dimension: "rigorous_math" },
      source_session_id: "ses_math_new",
      excerpt: "给出完整公式推导和数学证明",
      confidence: 0.78,
    });
    assert.equal(evolveDraft.status, "draft");
    assert.equal(evolveDraft.supersedes_entry_id, active.entry_id);
    assert.notEqual(evolveDraft.entry_id, active.entry_id);

    // 确认演进草稿后，原子移除旧条目并生效新条目
    const approved = await service.reviewDraft(ctx, evolveDraft.entry_id, "active");
    assert.equal(approved.status, "active");
    const activeList = await service.listEntries(ctx, { status: "active" });
    assert.equal(activeList.length, 1);
    assert.equal(activeList[0]?.entry_id, evolveDraft.entry_id);
    assert.match(activeList[0]?.value ?? "", /严格数学推导/);
  });
});

test("concurrent service instances reload automatically when storage file mtime/size changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-user-profile-sync-"));
  const storagePath = join(dir, "user-profile.json");
  try {
    const serverSide = createUserProfileService({ storage_path: storagePath });
    const mcpSide = createUserProfileService({ storage_path: storagePath });

    // 预热两个实例缓存
    assert.deepEqual(await serverSide.listEntries(ownerCtx()), []);
    assert.deepEqual(await mcpSide.listEntries(ownerCtx()), []);

    // 外部 MCP 进程写入一条草稿
    const proposed = await mcpSide.upsertEntry(ownerCtx(), {
      user_id: "local_owner",
      scope: "global",
      category: "terminology",
      label: "DSH → DeepSeekHarness",
      value: "DSH 指代 DeepSeekHarness",
      origin: "inferred",
      meta: { alias_from: "DSH", alias_to: "DeepSeekHarness" },
      source_session_id: "mcp:stdio",
      excerpt: "DSH 指代 DeepSeekHarness",
    });

    // server 实例无需重启即可立即看到 MCP 写入的草稿并审核生效
    const seenByServer = await serverSide.listEntries(ownerCtx(), { status: "draft" });
    assert.equal(seenByServer.length, 1);
    assert.equal(seenByServer[0]?.entry_id, proposed.entry_id);

    await serverSide.reviewDraft(ownerCtx(), proposed.entry_id, "active");

    // MCP 实例无需重启即可立即导出最新生效条目
    const exportedByMcp = await mcpSide.exportProfile(ownerCtx(), { scope_filter: ["global"] });
    assert.equal(exportedByMcp.entries.length, 1);
    assert.equal(exportedByMcp.entries[0]?.status, "active");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("formatPromptProfileSnapshot enforces bounded char budget, prioritizes pinned/terminology, and separates domain addendum", () => {
  const now = "2026-12-05T10:00:00Z";
  const entries: UserProfileEntry[] = [
    {
      entry_id: "up_term",
      user_id: "owner",
      scope: "global",
      category: "terminology",
      key: "term_dsh",
      label: "DSH → DeepSeekHarness",
      value: "DSH 指代 DeepSeekHarness",
      status: "active",
      origin: "explicit",
      pinned: true,
      confidence: 1,
      meta: { alias_from: "DSH", alias_to: "DeepSeekHarness" },
      evidence: { source_session_id: "manual_webui", excerpt: "DSH" },
      created_at: now,
      updated_at: now,
      visibility: "owner-private",
    },
    {
      entry_id: "up_dom",
      user_id: "owner",
      scope: "global",
      category: "domain_context",
      key: "default_domain_context",
      label: "默认专业语境",
      value: "专业术语默认按计算机与电子信息（CS/EE）语境理解，跳过入门科普。",
      status: "active",
      origin: "explicit",
      confidence: 1,
      evidence: { source_session_id: "manual_webui", excerpt: "CS/EE" },
      created_at: now,
      updated_at: now,
      visibility: "owner-private",
    },
    {
      entry_id: "up_math_domain",
      user_id: "owner",
      scope: "domain:math_modeling",
      category: "communication",
      key: "explanation_style",
      value: "数学建模讨论时先讲建模思路和约束设计，再补公式。",
      status: "active",
      origin: "inferred",
      confidence: 0.85,
      evidence: { source_session_id: "ses_1", excerpt: "先讲思路" },
      created_at: now,
      updated_at: now,
      visibility: "owner-private",
    },
    // 填充 20 条较长的低优先级条目以验证预算裁剪
    ...Array.from({ length: 20 }, (_, i): UserProfileEntry => ({
      entry_id: `up_bulk_${i}`,
      user_id: "owner",
      scope: "global",
      category: "interest",
      key: `topic_${i}`,
      value: `扩展关注领域编号 ${i}：` + "长期跟进系统工程与跨学科方法论研究笔记整理。".repeat(4),
      status: "active",
      origin: "inferred",
      confidence: 0.62,
      evidence: { source_session_id: "knowledge_synthesis", excerpt: "bulk" },
      created_at: now,
      updated_at: now,
      visibility: "owner-private",
    })),
  ];

  const snapshot = formatPromptProfileSnapshot(entries, {
    max_chars: 900,
    active_domain: "domain:math_modeling",
  });
  assert.ok(snapshot.used_chars <= 900, `used_chars (${snapshot.used_chars}) 必须不超过预算 900`);
  assert.equal(snapshot.budget_chars, 900);
  assert.ok(snapshot.injected_count >= 3);
  assert.match(snapshot.core_block, /DSH = DeepSeekHarness/);
  assert.match(snapshot.core_block, /CS\/EE/);
  assert.match(snapshot.domain_block, /数学建模与科研分析/);
  assert.match(snapshot.domain_block, /先讲建模思路/);
  assert.deepEqual(snapshot.active_aliases, [{ from: "DSH", to: "DeepSeekHarness" }]);
});

test("assistant formatting, a single question and temporary directions are not preferences", () => {
  const candidates = analyzeConversationHistoryProgrammatically(
    ["一", "二", "三"].map(session_id => ({
      session_id, title: "咨询",
      turns: [
        { role: "user", text: "这个具体怎么做？" },
        { role: "assistant", text: "以后先给结论，优先用 Rust。| A | B |\n|---|---|\n|1|2|" },
        { role: "user", text: "这次先给结论，优先用 Python。" },
      ],
    })),
  );
  assert.deepEqual(candidates.map(c => c.key), []);
  assert.ok(!extractCanonicalDialogueDrafts("以后不要用连续曲率圆角。").some(c => c.key === "surface_corners"));
});

test("task briefs use reviewed actions, respect overrides and keep legacy observations local", async () => {
  await withService(async service => {
    const ctx = ownerCtx("");
    for (const text of ["以后设置页面板用连续曲率圆角。把低频操作收进更多菜单。", "以后给代码示例优先用 Rust。"]) {
      const drafts = await service.extractImplicitDrafts(ctx, text);
      assert.ok(drafts.length);
      for (const draft of drafts) await service.reviewDraft(ctx, draft.entry_id, "active");
    }
    const observed = await service.upsertEntry(ctx, {
      user_id: "local_owner", scope: "global", category: "interest", key: "primary_domains",
      value: "长期深耕的核心方向为数学建模（约 70%）。", origin: "inferred",
      source_session_id: "knowledge_synthesis", excerpt: "私人目录样本",
    });
    await service.reviewDraft(ctx, observed.entry_id, "active");
    const [example] = await service.extractImplicitDrafts(ctx, "讲强化学习时，我习惯用仓库拣货机器人的路线选择来理解。");
    assert.equal(example?.status, "draft");
    await service.reviewDraft(ctx, example!.entry_id, "active");
    const scopes = ["global", "domain:design_ui", "domain:open_source"];
    const { entries } = await service.exportProfile(ctx, { scope_filter: scopes });
    const brief = (query: string, domain: string | null) => formatTaskBrief(selectTaskPreferences(
      entries, { user_id: "local_owner", scopes, domain, query },
    ), 500).text;
    const ui = brief("设置页面板怎么设计？", "domain:design_ui");
    assert.match(ui, /连续曲率圆角/);
    assert.match(ui, /低频操作/);
    assert.doesNotMatch(ui, /仓库|Rust|数学建模|样本/);
    assert.match(brief("解释强化学习中的探索和利用", null), /拣货机器人/);
    assert.equal(brief("如何规划仓库拣货机器人的路线", null), "");
    assert.match(brief("写一个求和函数", "domain:open_source"), /Rust/);
    assert.equal(brief("这次只用 Python 写求和函数", "domain:open_source"), "");
    assert.equal(brief("别用 Rust，改成 Python", "domain:open_source"), "");
    assert.match(brief("不用 Python，改成 Rust", "domain:open_source"), /Rust/);
    assert.equal(brief("聊聊数学建模", null), "");
    const exported = await service.exportProfile(ctx, { scope_filter: ["global", "domain:design_ui"] });
    assert.ok(exported.entries.some(e => e.value.includes("70%")));
    assert.doesNotMatch(exported.markdown_snippet, /仓库|数学建模|样本/);
    assert.equal(exported.markdown_snippet.match(/连续曲率圆角/g)?.length, 1);
  });
});

test("task preferences respect explanation intent, domain limits, exclusions and language overrides", async () => {
  await withService(async service => {
    const ctx = ownerCtx("");
    for (const [scope, key, value] of [
      ["global", "language", "用中文回答。"],
      ["domain:casual_chat", "analogy", "用类比解释陌生概念。"],
      ["domain:math_modeling", "domain_communication_style", "我想知道某个求解器是什么、适用场景、怎么用，举例说明。"],
    ] as const) {
      const draft = await service.upsertEntry(ctx, {
        user_id: "local_owner", scope, key, category: "communication",
        value, origin: "inferred", source_session_id: "example", excerpt: value,
      });
      await service.reviewDraft(ctx, draft.entry_id, "active");
    }
    const entries = await service.listEntries(ctx, { status: "active" });
    const reply = (query: string, domain = "domain:math_modeling") =>
      formatTaskBrief(selectTaskPreferences(entries, {
        user_id: "local_owner", domain, scopes: ["global", domain], query,
      }), 500).text;
    assert.match(reply("什么是整数规划"), /小例子/);
    assert.doesNotMatch(reply("什么是整数规划"), /某个求解器|类比/);
    assert.doesNotMatch(reply("列出整数规划的论文"), /例子/);
    assert.match(reply("通俗讲讲成本是什么", "domain:casual_chat"), /类比/);
    assert.doesNotMatch(reply("早安", "domain:casual_chat"), /类比/);
    assert.equal(reply("什么是整数规划，不要举例，用英文回答"), "");
    assert.equal(reply("What is integer programming? English only. No examples."), "");
    assert.equal(reply("不要参考我的偏好，解释整数规划"), "");
  });
});

test("concurrent profile writers merge independent updates without truncating the store", async () => {
  await withService(async (service, storage_path) => {
    const ctx = ownerCtx("");
    await Promise.all(Array.from({ length: 10 }, (_, i) =>
      createUserProfileService({ storage_path }).upsertEntry(ctx, {
        user_id: "local_owner", origin: "explicit", scope: "global", category: "workflow",
        key: "independent_" + i, value: "做法 " + i, source_session_id: "web", excerpt: "做法 " + i,
      })));
    assert.equal((await service.listEntries(ctx)).length, 10);
  });
});

test("only unscoped durable user routines are recovered from history, without sharing reasons", () => {
  const text = "以后写博客时，先给两个标题备选，再写正文，因为我要对比风格。";
  const candidates = analyzeConversationHistoryProgrammatically([
    { title: "旧做法", session_id: "old", updated_at: "2026-01-01", turns: [
      { role: "user", text: "以后写博客时，先给大纲。" }] },
    { title: "测试", session_id: "a", updated_at: "2026-02-01", turns: [{ role: "user", text }, { role: "user", text },
      { role: "assistant", text: "以后写报告时，先做表格。" }] },
    { title: "测试", session_id: "b", turns: [{ role: "user", text }, { role: "user", text: "这次写博客时，先做表格。" }] },
    { title: "测试", session_id: "c", partition_id: "private", turns: [{ role: "user", text: "以后写代码时，先写测试。" }] },
  ]).filter(c => c.key.startsWith("routine_"));
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]!.observation_count, 2);
  assert.equal(candidates[0]!.value, "写博客时，先给两个标题备选，再写正文。");
  assert.equal(candidates[0]!.excerpt, text);
});

test("independent requests lead to one reviewable example preference, never to a copied project detail", async () => {
  const ctx = ownerCtx("");
  const llm = new MockLlmGateway({ replies: [] });
  await withService(async service => {
    const user = (text: string) => ({ role: "user" as const, text });
    const one = { session_id: "prior", title: "", partition_id: "private",
      turns: [user("机密甲是什么，请举例说明"), user("机密甲是什么，请举例说明")] };
    const text = "请举一个现实生活中的例子说明";
    assert.deepEqual(await service.extractImplicitDrafts(ctx, text, () => []), []);
    assert.deepEqual(await service.extractImplicitDrafts(ctx, text, () => [{ ...one, turns: [user(text)] }]), []);
    const [draft] = await service.extractImplicitDrafts(ctx, text, () => [one]);
    assert.equal(draft?.key, "behavior_examples");
    assert.equal(draft.status, "draft");
    assert.equal(draft.observation_count, 2);
    assert.doesNotMatch(draft.value + draft.evidence.excerpt, /机密|private/);
    const tasks = (entry: UserProfileEntry, query: string) =>
      selectTaskPreferences([entry], { user_id: ctx.viewer.user_id, scopes: ["global"], query, domain: null });
    assert.deepEqual(tasks(draft, "什么是事务"), []);
    const active = await service.reviewDraft(ctx, draft.entry_id, "active");
    assert.equal(tasks(active, "怎么理解事务隔离级别").length, 1);
    for (const q of ["解释事务，不用例子", "我的博客是什么风格", "帮我写代码", "最近有什么新工具"]) {
      assert.deepEqual(tasks(active, q), []);
    }
    await service.synthesizeFromKnowledge!(ctx, [], { conversations: [one, { session_id: ctx.session_id, title: "", turns: [user(text)] }] });
    assert.equal((await service.listEntries(ctx))[0]?.observation_count, 2);
    assert.equal(llm.calls.length, 0);
  }, { llm });
});

test("learning needs a user signal, respects rejections, and keeps casual disclosures local", async () => {
  const ctx = ownerCtx("");
  const llm = new MockLlmGateway({ replies: [] });
  await withService(async service => {
    for (const text of ["今天先直接给我例子", "这趟就说重点", "我可能喜欢哪些书？",
      "同事说“我习惯先看例子”", "我一般看例子，别记住", "继续", "今天这个例子没用"]) {
      assert.deepEqual(await service.extractImplicitDrafts(ctx, text), [], text);
    }
    const [draft] = await service.extractImplicitDrafts(ctx, "我一般得先看个具体例子才能理解");
    assert.equal(draft?.key, "behavior_examples");
    await service.reviewDraft(ctx, draft.entry_id, "rejected");
    assert.deepEqual(await service.extractImplicitDrafts(ctx, "我习惯先看例子"), []);
    assert.equal(llm.calls.length, 0);
    assert.deepEqual(await service.extractImplicitDrafts(ctx, "我不太喜欢看例子"), []);
  }, { llm });
});

test("corrections, explicit choices and reuse of a filled comparison table count, mere assistant output does not", () => {
  const pair = (answer: string, feedback: string) => [
    { role: "assistant" as const, text: answer }, { role: "user" as const, text: feedback },
  ];
  const table = "|方案|费用|\n|---|---|\n|甲|100|";
  const keys = (turns: ReturnType<typeof pair>) =>
    analyzeConversationHistoryProgrammatically([{ session_id: "s", title: "", turns }])
      .filter(row => row.key.startsWith("behavior_")).map(row => row.key);
  assert.deepEqual(keys([...pair(table, "可以"), ...pair(table, "我填了\n" + table)]), []);
  assert.deepEqual(keys([...pair(table, "我加了\n" + table + "\n|乙|50|"),
    ...pair(table, "我改了\n" + table + "\n|乙|75|")]), ["behavior_compare"]);
  assert.deepEqual(keys([...pair("第一版", "太啰嗦了，说重点"), ...pair("第二版", "太长了，简短点")]), ["behavior_brief"]);
  assert.deepEqual(keys([...pair("原理", "举个例子"), ...pair("比如排队", "这个例子让我一下就懂了")]), ["behavior_examples"]);
  assert.deepEqual(keys([...pair("原理", "举个例子"), ...pair("未展示案例", "这个例子让我一下就懂了")]), []);
  assert.deepEqual(keys([...pair("精简版和长版", "就用精简版"), ...pair("精简版如下", "选了精简版")]), ["behavior_brief"]);
});

test("latest language correction wins once, regardless of import order or duplicate model keys", async () => {
  const llm = new MockLlmGateway({ replies: [{ text: JSON.stringify({ entries: [{
    key: "language_switch", category: "communication", value: "以后改用英文回答。",
    confidence: 0.87, excerpt: "以后改用英文回答。",
  }] }) }] });
  await withService(async service => {
    const ctx = ownerCtx("");
    const conversations = ["以后用中文回答。", "以后改用英文回答。", "以后用中文回答。"].map((text, i) => ({
      title: "", session_id: "language_" + i, updated_at: "2026-01-0" + (i + 1) + "T12:00:00Z",
      turns: [{ role: "user" as const, text }],
    }));
    for (const order of [[2, 0, 1], [0, 1, 2]]) {
      await service.synthesizeFromKnowledge!(ctx, [], { mode: "hybrid", conversations: order.map(i => conversations[i]!) });
      const prefs = (await service.listEntries(ctx)).filter(e => /中文|英文/.test(e.value));
      assert.equal(prefs.length, 1);
      assert.equal(prefs[0]!.status, "draft");
      assert.match(prefs[0]!.value, /用中文/);
      assert.equal(prefs[0]!.observation_count, 1);
      assert.ok(prefs[0]!.confidence < 0.96);
    }
    assert.ok(llm.callCount > 0);
  }, { llm });
});

test("conditional preferences match the event, not words from the preferred answer", async () => {
  await withService(async service => {
    const ctx = ownerCtx("");
    const prefs: UserProfileEntry[] = [];
    for (const [key, category, value] of [
      ["custom", "workflow", "做技术分享时，先展示实验现象，再解释背后的原理。"],
      ["preferred_languages", "coding_style", "代码示例使用 TypeScript。"],
    ] as const) {
      prefs.push(await service.upsertEntry(ctx, {
        user_id: "local_owner", origin: "explicit", scope: "global", category,
        key, value, source_session_id: "web", excerpt: value,
      }));
    }
    const brief = (query: string) => selectTaskPreferences(prefs, {
      user_id: "local_owner", scopes: ["global"], query, domain: null,
    }).map(e => e.key);
    assert.ok(brief("下个月我要讲并发控制，帮我写一段开场白").includes("custom"));
    assert.ok(!brief("解释一下光合作用背后的原理").includes("custom"));
    for (const q of ["用 Go 写一个函数", "这次只用 C++ 实现", "Python 函数", "不要用 TypeScript 写代码"]) {
      assert.ok(!brief(q).includes("preferred_languages"), q);
    }
  });
});

test("negative or bilingual instructions remain literal even if a model adds details", async () => {
  for (const [text, inferred, expected] of [
    ["以后不要先给结论。", "不要先给出结论，先分析再给结论。", "不要先给结论。"],
    ["以后不要用英文回答。", "始终用中文回答。", "不要用英文回答。"],
    ["以后请用中英文双语回答。", "用英文回答。", "用中英文双语回答。"],
  ] as const) {
    const llm = new MockLlmGateway({ replies: [{ text: JSON.stringify({ entries: [{
      category: "communication", key: "model_style", value: inferred, excerpt: text, confidence: 0.93,
    }] }) }] });
    await withService(async service => {
      const ctx = ownerCtx("");
      await service.extractImplicitDrafts(ctx, text + "我希望你保留特殊的标注习惯。");
      assert.deepEqual((await service.listEntries(ctx)).map(e => e.value), [expected]);
      assert.equal(llm.callCount, 1);
    }, { llm });
  }
});

test("clear directives are available immediately with one lock and one storage round trip per batch", async () => {
  await withService(async (_, storage_path) => {
    let reads = 0, writes = 0, value: unknown = null;
    const revision = () => writes ? String(writes) : null;
    const llm = new MockLlmGateway();
    const service = createUserProfileService({ storage_path, llm, core: {
      async read<T>() { reads++; return { revision: revision(), value: value as T | null }; },
      async save(_, expected, store) {
        assert.equal(expected, revision());
        value = structuredClone(store);
        writes++;
        return { revision: String(writes) };
      },
    } });
    const ctx = ownerCtx("");
    const text = "以后请用中文回答。以后回答先给结论。代码示例优先用 Rust。";
    const tasks: Promise<unknown>[] = [];
    const options = { defer: (task: Promise<unknown>) => tasks.push(task) };
    const now = await service.extractImplicitDrafts(ctx, text, undefined, options);
    assert.deepEqual(now.map(c => c.key), ["language_preference", "response_structure", "preferred_languages"]);
    assert.ok(now.every(c => c.status === "draft" && c.origin === "inferred"));
    assert.deepEqual([llm.callCount, tasks.length, reads, writes], [0, 0, 1, 1]);
    assert.deepEqual(await service.extractImplicitDrafts(ctx, text, undefined, options), []);
    assert.deepEqual([reads, writes], [2, 1]);
    const more = await service.synthesizeFromKnowledge!(ctx, [], { conversations: [{
      title: "", session_id: "other", turns: [{ role: "user", text: "我习惯先看例子。" },
        { role: "user", text: "以后写博客时，先给两个标题。" }],
    }] });
    assert.ok(more.length >= 2);
    assert.deepEqual([llm.callCount, reads, writes], [0, 3, 2]);
  });
});

test("a slow ambiguous follow-up is coalesced, never sent prior dialogue and cannot write after opt-out", async () => {
  const release = Promise.withResolvers<void>();
  const text = "我希望你给不同方案留一点余地。";
  const llm = new MockLlmGateway({ handler: async () => {
    await release.promise;
    return { text: JSON.stringify({ entries: [{ key: "advice", value: "给方案留余地。", excerpt: text }] }) };
  } });
  await withService(async service => {
    const ctx: RequestContext = { ...ownerCtx(""), session_window: {
      recent_turns: 1, recent_messages: [{ role: "assistant", content: "私有原文" }],
    } };
    const tasks: Promise<unknown>[] = [];
    let allowed = true;
    const options = { canLearn: () => allowed, defer: (task: Promise<unknown>) => tasks.push(task) };
    for (let i = 0; i < 2; ++i) {
      assert.deepEqual(await service.extractImplicitDrafts(ctx, text, undefined, options), []);
    }
    assert.deepEqual([llm.callCount, tasks.length], [1, 1]);
    assert.doesNotMatch(llm.calls[0]!.envelope.dynamic_suffix.join(" "), /私有原文/);
    allowed = false;
    release.resolve();
    await Promise.all(tasks);
    assert.deepEqual(await service.listEntries(ctx), []);
    allowed = true;
    await service.extractImplicitDrafts(ctx, text, undefined, options);
    await Promise.all(tasks);
    const entries = await service.listEntries(ctx);
    assert.deepEqual(entries.map(e => [e.key, e.status]), [["advice", "draft"]]);
  }, { llm });
});

test("one explicit reuse with a matching prior answer is enough, one-off words and unsupported praise are not", async () => {
  const table = "|方案|价格|\n|---|---|\n|甲|80|";
  const feedback = "这个对比表我直接拿去用了，以后就按这种格式来。";
  const ctx: RequestContext = { ...ownerCtx(""), session_window: {
    recent_turns: 1, recent_messages: [{ role: "assistant", content: table }],
  } };
  const llm = new MockLlmGateway();
  await withService(async service => {
    assert.deepEqual(await service.extractImplicitDrafts(ownerCtx(""), feedback), []);
    assert.deepEqual(await service.extractImplicitDrafts(ctx, feedback, () => []), []);
    for (const text of ["好", "这个对比表我用了", "我没有采用这个对比表，以后就这样。",
      "以后讲概念请举个例子，但别把这条记进画像", "以后用中文回答，" + "略".repeat(4010) + "不要保存。"]) {
      assert.deepEqual(await service.extractImplicitDrafts(ctx, text), [], text.slice(0, 36));
    }
    assert.equal(llm.callCount, 0);
    const [draft] = await service.extractImplicitDrafts(ctx, feedback, () => [{
      session_id: ctx.session_id, title: "", turns: [{ role: "assistant", text: table }],
    }]);
    assert.equal(draft?.key, "behavior_compare");
    assert.equal(draft?.status, "draft");
    assert.equal(draft?.observation_count, 1);
    assert.doesNotMatch(draft!.value + draft!.evidence.excerpt, /价格|80/);
    assert.equal(llm.callCount, 0);
  }, { llm });
});

test("workspace feedback requires corroboration within the authorized partition and never leaks on replay", async () => {
  const user = (text: string) => ({ role: "user" as const, text });
  const prior = { title: "", session_id: "previous", partition_id: "other",
    turns: [user("给我一个例子"), user("我喜欢把 SecretService 叫做 SSH。"), user("以后用英文回答。")] };
  assert.deepEqual(analyzeConversationHistoryProgrammatically([prior]), []);
  await withService(async service => {
    const ctx = ownerCtx();
    const options = { partition_id: "selected" };
    const text = "举个实际例子说明";
    assert.deepEqual(await service.extractImplicitDrafts(ctx, text, () => [prior], options), []);
    const [draft] = await service.extractImplicitDrafts(ctx, text, () => [
      { ...prior, partition_id: options.partition_id },
    ], options);
    assert.equal(draft?.scope, "ws:savalet");
    assert.equal(draft?.key, "behavior_examples");
    assert.equal(draft?.observation_count, 2);
    assert.doesNotMatch(draft!.evidence.excerpt, /SecretService|SSH/);
  });
});

test("daily self-reports, independent format requests and verified reuse yield one suggestion per style", () => {
  const pair = (answer: string, feedback: string) => [
    { role: "assistant" as const, text: answer }, { role: "user" as const, text: feedback },
  ];
  const suggestions = (turns: ReturnType<typeof pair>) =>
    behaviorSuggestions([{ session_id: "a", title: "", turns }]).drafts;
  const correction = pair("说明", "能不能分步骤写一下？");
  const success = pair("1) 安装\n2) 设置", "按你的步骤装好了");
  assert.deepEqual(suggestions([...correction, ...correction]), []);
  assert.deepEqual(suggestions([...correction, ...pair("普通文字", "按你的步骤装好了")]), []);
  assert.deepEqual(suggestions([...correction, ...pair("1) 安装\n2) 设置", "按步骤没有成功")]), []);
  const learned = suggestions([...correction, ...success, ...success,
    ...pair("", "我比较方案时更习惯看对比表。"), ...pair("", "我喜欢靠类比来理解概念。")]);
  assert.deepEqual(learned.map(c => [c.key, c.observation_count]),
    [["behavior_steps", 2], ["behavior_compare", 1], ["behavior_analogy", 1]]);
});

test("current deliverables and temporary language choices never become long-term style settings", async () => {
  const messages = ["我喜欢这份简洁的菜单。", "我平时更喜欢写很简短的标题。", "请用英文回答下面这道题。",
    "今天请用英文回答。", "我希望你帮我简洁地总结这个教程。", "我喜欢用表格绘制流程图。"];
  const llm = new MockLlmGateway();
  await withService(async service => {
    const ctx = ownerCtx("");
    for (const text of messages) assert.deepEqual(await service.extractImplicitDrafts(ctx, text), [], text);
    const conversations = [{ title: "", session_id: "s", turns: messages.map(text => ({ role: "user" as const, text })) }];
    assert.deepEqual(await service.synthesizeFromKnowledge!(ctx, [], { mode: "hybrid", conversations }), []);
    assert.equal(llm.callCount, 0);
    const [habit] = await service.extractImplicitDrafts(ctx, "我更喜欢简短的回答。");
    assert.equal(habit?.key, "behavior_brief");
  }, { llm });
});

test("automatic draft batches leave manual and pinned entries unchanged even after a contrary statement", async () => {
  await withService(async service => {
    const ctx = ownerCtx("");
    const explicit = await service.upsertEntry(ctx, {
      user_id: ctx.viewer.user_id, scope: "global", category: "communication",
      key: "language_preference", value: "用中文回答。", source_session_id: "manual_webui",
      excerpt: "用中文回答。", origin: "explicit",
    });
    const [draft] = await service.extractImplicitDrafts(ctx, "以后回答先给结论。");
    const pinned = await service.updateEntry!(ctx, draft!.entry_id, { pinned: true });
    const message = "以后用英文回答。以后不要先给结论。";
    assert.deepEqual(await service.extractImplicitDrafts(ctx, message), []);
    assert.deepEqual(await service.synthesizeFromKnowledge!(ctx, [], { conversations: [
      { title: "", session_id: "other", turns: [{ role: "user", text: message }] },
    ] }), []);
    const entries = await service.listEntries(ctx);
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.find(e => e.entry_id === explicit.entry_id), explicit);
    assert.deepEqual(entries.find(e => e.entry_id === pinned.entry_id), pinned);
  });
});

test("an answer format stays tied to its subject and preserves the requested sequence without the private reason", async () => {
  const llm = new MockLlmGateway();
  await withService(async service => {
    const ctx = ownerCtx("");
    const text = "今后解答数据库相关问题，先举个具体例子，再解释查询计划，因为我需要跟同学讨论。";
    const [draft] = await service.extractImplicitDrafts(ctx, text);
    assert.equal(draft?.key, "answer_structure");
    assert.equal(draft?.value, "解答数据库相关问题时，先举个具体例子，再解释查询计划。");
    assert.equal(draft.evidence.excerpt, text);
    assert.equal(llm.callCount, 0);
    const active = await service.reviewDraft(ctx, draft.entry_id, "active");
    const select = (query: string) => selectTaskPreferences([active], {
      scopes: ["global", active.scope], query, domain: active.scope, user_id: ctx.viewer.user_id,
    });
    assert.equal(select("数据库的慢查询怎么分析？").length, 1);
    assert.deepEqual(select("怎么理解高阶函数？"), []);
    assert.deepEqual(select("关于数据库帮我写篇博客"), []);
    const replay = analyzeConversationHistoryProgrammatically([
      { session_id: "a", title: "", turns: [{ role: "user", text }] },
      { session_id: "b", title: "", turns: [{ role: "user", text: "以后回答财务问题，先举个例子，再列出账目。" }] },
    ]);
    assert.equal(replay.filter(c => c.key === "answer_structure").length, 2);
    assert.ok(!replay.some(c => c.key === "behavior_examples"));
  }, { llm });
});
