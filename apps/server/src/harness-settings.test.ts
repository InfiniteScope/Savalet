import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockSavaletdClient } from "@savalet/contracts";
import { normalizeAppConfig } from "./config.ts";
import {
  createHarnessSettingsStore,
  parseHarnessSettingsPatch,
} from "./harness-settings.ts";
import { createSavaletLogger } from "./logger.ts";
import { createSavaletServer } from "./server.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("Harness settings store clamps values, strips control chars, persists, and resets", () => {
  const dir = makeTempDir("savalet-harness-store-");
  try {
    const filePath = join(dir, "harness-settings.json");
    const store = createHarnessSettingsStore({ file_path: filePath });
    const initial = store.getSnapshot();
    assert.equal(initial.instructions.tone, "partner");
    assert.equal(initial.orchestration.max_agent_steps, 4);
    assert.equal(initial.orchestration.temperature, 0.2);
    assert.equal(initial.safety.allow_web_search, true);

    const updated = store.update({
      instructions: {
        tone: "concise",
        output_language: "en",
        citation_density: "strict",
        custom_prompt: `  Always show file paths.\u0007\n${"x".repeat(4500)}`,
      },
      orchestration: {
        max_agent_steps: 99,
        max_output_tokens: 500,
        temperature: 9.5,
        reasoning_effort: "high",
        step_timeout_sec: 5,
        compaction_tail_turns: 20,
        enable_model_router_fallback: false,
      },
      safety: {
        default_permission_mode: "read_only",
        default_strict_grounding: true,
        allow_web_search: false,
        auto_extract_profile_drafts: false,
      },
    });

    assert.equal(updated.instructions.tone, "concise");
    assert.equal(updated.instructions.output_language, "en");
    assert.equal(updated.instructions.citation_density, "strict");
    assert.equal(updated.instructions.custom_prompt.length, 4000);
    assert.ok(!updated.instructions.custom_prompt.includes("\u0007"));
    assert.equal(updated.orchestration.max_agent_steps, 12);
    assert.equal(updated.orchestration.max_output_tokens, 1024);
    assert.equal(updated.orchestration.temperature, 1.2);
    assert.equal(updated.orchestration.reasoning_effort, "high");
    assert.equal(updated.orchestration.step_timeout_sec, 15);
    assert.equal(updated.orchestration.compaction_tail_turns, 8);
    assert.equal(updated.orchestration.enable_model_router_fallback, false);
    assert.equal(updated.safety.default_permission_mode, "read_only");
    assert.equal(updated.safety.default_strict_grounding, true);
    assert.equal(updated.safety.allow_web_search, false);
    assert.equal(updated.safety.auto_extract_profile_drafts, false);

    // 重新加载应完整复原持久化配置
    const reloaded = createHarnessSettingsStore({ file_path: filePath }).getSnapshot();
    assert.deepEqual(reloaded.instructions, updated.instructions);
    assert.deepEqual(reloaded.orchestration, updated.orchestration);
    assert.deepEqual(reloaded.safety, updated.safety);

    const scoped = store.reset("orchestration");
    assert.deepEqual(scoped.orchestration, initial.orchestration);
    assert.deepEqual(scoped.instructions, updated.instructions);
    assert.deepEqual(scoped.safety, updated.safety);
    assert.deepEqual(createHarnessSettingsStore({ file_path: filePath }).getSnapshot(), scoped);

    const reset = store.reset();
    assert.equal(reset.instructions.tone, "partner");
    assert.equal(reset.instructions.custom_prompt, "");
    assert.equal(reset.orchestration.max_agent_steps, 4);
    assert.equal(reset.safety.allow_web_search, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Harness onboarding state handles legacy files, existing usage hints, patch validation, and preserves other sections", () => {
  const dir = makeTempDir("savalet-harness-onboarding-");
  try {
    // 1) 新安装（无文件、无历史信号）默认未看过引导，且可单独更新 onboarding 不覆写其它配置
    const freshPath = join(dir, "fresh.json");
    const fresh = createHarnessSettingsStore({ file_path: freshPath });
    assert.equal(fresh.getSnapshot().onboarding.getting_started_seen, false);
    fresh.update({
      instructions: { tone: "deep", custom_prompt: "保持简洁" },
      orchestration: { max_agent_steps: 6 },
      safety: { allow_web_search: false },
    });
    assert.equal(fresh.getSnapshot().onboarding.getting_started_seen, false);
    const afterSeen = fresh.update({ onboarding: { getting_started_seen: true } });
    assert.equal(afterSeen.onboarding.getting_started_seen, true);
    assert.equal(afterSeen.instructions.tone, "deep");
    assert.equal(afterSeen.instructions.custom_prompt, "保持简洁");
    assert.equal(afterSeen.orchestration.max_agent_steps, 6);
    assert.equal(afterSeen.safety.allow_web_search, false);

    // 重新加载与重置 Harness 参数均不应把已看过的首次引导重置回 false
    assert.equal(
      createHarnessSettingsStore({ file_path: freshPath }).getSnapshot().onboarding.getting_started_seen,
      true,
    );
    assert.equal(fresh.reset("orchestration").onboarding.getting_started_seen, true);
    assert.equal(fresh.reset("all").onboarding.getting_started_seen, true);
    assert.equal(
      createHarnessSettingsStore({ file_path: freshPath }).getSnapshot().onboarding.getting_started_seen,
      true,
    );

    // 2) 旧版非空持久化文件（不含 onboarding 字段）默认自动略过，避免打扰已配置的老用户
    const legacyPath = join(dir, "legacy.json");
    writeFileSync(
      legacyPath,
      JSON.stringify({
        schema_version: "savalet.harness_settings.v1",
        updated_at: "2026-01-01T00:00:00.000Z",
        instructions: { tone: "concise", output_language: "zh", citation_density: "standard", custom_prompt: "" },
        orchestration: { max_agent_steps: 4 },
        safety: { allow_web_search: true },
      }),
      "utf8",
    );
    const legacyStore = createHarnessSettingsStore({ file_path: legacyPath });
    assert.equal(legacyStore.getSnapshot().onboarding.getting_started_seen, true);
    assert.equal(legacyStore.getSnapshot().instructions.tone, "concise");

    // 3) 空对象文件不视为已配置老用户；已有使用痕迹选项在无显式记录时自动略过，显式 false 优先生效
    const emptyPath = join(dir, "empty.json");
    writeFileSync(emptyPath, "{}", "utf8");
    assert.equal(
      createHarnessSettingsStore({ file_path: emptyPath }).getSnapshot().onboarding.getting_started_seen,
      false,
    );
    assert.equal(
      createHarnessSettingsStore({
        file_path: join(dir, "missing-with-history.json"),
        assume_getting_started_seen: true,
      }).getSnapshot().onboarding.getting_started_seen,
      true,
    );
    const explicitFalsePath = join(dir, "explicit-false.json");
    writeFileSync(
      explicitFalsePath,
      JSON.stringify({
        schema_version: "savalet.harness_settings.v1",
        onboarding: { getting_started_seen: false },
      }),
      "utf8",
    );
    assert.equal(
      createHarnessSettingsStore({
        file_path: explicitFalsePath,
        assume_getting_started_seen: true,
      }).getSnapshot().onboarding.getting_started_seen,
      false,
    );

    // 4) Patch 校验逻辑覆盖非法类型与未知字段
    assert.deepEqual(parseHarnessSettingsPatch({ onboarding: { getting_started_seen: true } }), {
      ok: true,
      patch: { onboarding: { getting_started_seen: true } },
    });
    assert.equal(parseHarnessSettingsPatch(null).ok, false);
    assert.equal(parseHarnessSettingsPatch({ onboarding: true }).ok, false);
    assert.equal(parseHarnessSettingsPatch({ onboarding: null }).ok, false);
    assert.equal(parseHarnessSettingsPatch({ onboarding: { getting_started_seen: "yes" } }).ok, false);
    assert.equal(parseHarnessSettingsPatch({ onboarding: { extra_flag: true } }).ok, false);
    assert.equal(parseHarnessSettingsPatch({ instructions: "bad" }).ok, false);
    assert.equal(parseHarnessSettingsPatch({ orchestration: [] }).ok, false);
    assert.equal(parseHarnessSettingsPatch({ safety: 123 }).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Harness onboarding PUT persists across port changes, enforces owner auth, and skips existing-session users", async () => {
  const dir = makeTempDir("savalet-harness-onboarding-api-");
  const wsDir = makeTempDir("savalet-harness-onboarding-ws-");
  try {
    const sqlitePath = join(dir, "savalet.sqlite");
    writeFileSync(sqlitePath, "sqlite-dummy", "utf8");
    const harnessPath = join(dir, "harness-settings.json");
    const sessionsDir = join(dir, "sessions");
    const config = normalizeAppConfig({
      deployment: { mode: "server" },
      server: { host: "127.0.0.1", port: 0 },
      storage: { data_dir: dir, sqlite_path: sqlitePath },
      workspaces: [
        {
          id: "ws_notes",
          name: "个人笔记",
          path: wsDir,
          visibility: "ws:notes",
          default_depth: "deep-index",
          allow_owner_write: false,
        },
      ],
      local_admin: {
        enabled: true,
        owner_token_env: "SAVALET_OWNER_TOKEN",
        require_loopback: true,
      },
    });
    const ownerHeaders = {
      Authorization: "Bearer test-owner-secret",
      "Content-Type": "application/json",
    };

    // 第一次启动：全新目录 -> getting_started_seen 为 false
    const server1 = await createSavaletServer({
      config,
      ipc: createMockSavaletdClient(),
      env: { SAVALET_OWNER_TOKEN: "test-owner-secret" },
      cwd: dir,
      harness_settings_path: harnessPath,
      sessions_dir: sessionsDir,
    });
    const addr1 = await server1.listen(0, "127.0.0.1");
    const base1 = `http://127.0.0.1:${addr1.port}`;
    try {
      // 访客 PUT 必须拒绝
      const guestPut = await fetch(`${base1}/api/admin/harness-settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ onboarding: { getting_started_seen: true } }),
      });
      assert.ok(guestPut.status === 401 || guestPut.status === 403);

      // 不额外开放 PATCH HTTP 方法，沿用已支持部分保存的 PUT
      const methodNotAllowed = await fetch(`${base1}/api/admin/harness-settings`, {
        method: "PATCH",
        headers: ownerHeaders,
        body: JSON.stringify({ onboarding: { getting_started_seen: true } }),
      });
      assert.equal(methodNotAllowed.status, 405);

      const initRes = await fetch(`${base1}/api/admin/harness-settings`, { headers: ownerHeaders });
      assert.equal(initRes.status, 200);
      const initSnap = (await initRes.json()) as {
        onboarding: { getting_started_seen: boolean };
      };
      assert.equal(initSnap.onboarding.getting_started_seen, false);

      // 先保存个性化指令，再仅 PUT onboarding，确认其他设置不被覆盖
      const putCustom = await fetch(`${base1}/api/admin/harness-settings`, {
        method: "PUT",
        headers: ownerHeaders,
        body: JSON.stringify({ instructions: { tone: "academic", custom_prompt: "先给要点" } }),
      });
      assert.equal(putCustom.status, 200);

      // 非法 onboarding payload 返回 400 且不污染现有配置
      const badPut = await fetch(`${base1}/api/admin/harness-settings`, {
        method: "PUT",
        headers: ownerHeaders,
        body: JSON.stringify({ onboarding: { getting_started_seen: "true" } }),
      });
      assert.equal(badPut.status, 400);
      const badExtra = await fetch(`${base1}/api/admin/harness-settings`, {
        method: "PUT",
        headers: ownerHeaders,
        body: JSON.stringify({ onboarding: { getting_started_seen: true, rogue: 1 } }),
      });
      assert.equal(badExtra.status, 400);

      // 合法部分 PUT 仅更新 onboarding
      const okPut = await fetch(`${base1}/api/admin/harness-settings`, {
        method: "PUT",
        headers: ownerHeaders,
        body: JSON.stringify({ onboarding: { getting_started_seen: true } }),
      });
      assert.equal(okPut.status, 200);
      const updatedBody = (await okPut.json()) as {
        settings: {
          instructions: { tone: string; custom_prompt: string };
          onboarding: { getting_started_seen: boolean };
        };
      };
      assert.equal(updatedBody.settings.onboarding.getting_started_seen, true);
      assert.equal(updatedBody.settings.instructions.tone, "academic");
      assert.equal(updatedBody.settings.instructions.custom_prompt, "先给要点");
    } finally {
      await server1.close();
    }

    // 第二次启动（不同端口）：持久化状态独立于端口，保持 getting_started_seen === true
    const server2 = await createSavaletServer({
      config,
      ipc: createMockSavaletdClient(),
      env: { SAVALET_OWNER_TOKEN: "test-owner-secret" },
      cwd: dir,
      harness_settings_path: harnessPath,
      sessions_dir: sessionsDir,
    });
    const addr2 = await server2.listen(0, "127.0.0.1");
    const base2 = `http://127.0.0.1:${addr2.port}`;
    try {
      const snap2 = (await (
        await fetch(`${base2}/api/admin/harness-settings`, { headers: ownerHeaders })
      ).json()) as {
        instructions: { tone: string };
        onboarding: { getting_started_seen: boolean };
      };
      assert.equal(snap2.onboarding.getting_started_seen, true);
      assert.equal(snap2.instructions.tone, "academic");

      // 创建一个持久化会话，随后删掉 harness-settings.json 模拟「老用户已有会话但未写过 harness-settings」
      const created = await fetch(`${base2}/api/admin/sessions`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ title: "已有历史会话" }),
      });
      assert.equal(created.status, 201);
    } finally {
      await server2.close();
    }

    rmSync(harnessPath, { force: true });
    const server3 = await createSavaletServer({
      config,
      ipc: createMockSavaletdClient(),
      env: { SAVALET_OWNER_TOKEN: "test-owner-secret" },
      cwd: dir,
      harness_settings_path: harnessPath,
      sessions_dir: sessionsDir,
    });
    const addr3 = await server3.listen(0, "127.0.0.1");
    const base3 = `http://127.0.0.1:${addr3.port}`;
    try {
      const snap3 = (await (
        await fetch(`${base3}/api/admin/harness-settings`, { headers: ownerHeaders })
      ).json()) as { onboarding: { getting_started_seen: boolean } };
      assert.equal(
        snap3.onboarding.getting_started_seen,
        true,
        "已有历史会话的老用户即使没有 harness-settings.json 也应自动略过首次引导",
      );
    } finally {
      await server3.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test("Harness settings, storage analytics, safe maintenance, and session archiving work end-to-end with guest isolation", async () => {
  const dir = makeTempDir("savalet-harness-api-");
  const wsDir = makeTempDir("savalet-user-ws-");
  try {
    // 准备真实的用户工作区原文件（用于证明安全清理绝不触碰用户目录）
    const userNotePath = join(wsDir, "important-note.md");
    writeFileSync(userNotePath, "# 重要个人笔记\n绝不可被清理。\n", "utf8");

    // 准备模拟 SQLite、日志与画像文件
    const sqlitePath = join(dir, "savalet.sqlite");
    writeFileSync(sqlitePath, "sqlite-dummy-bytes-1234567890", "utf8");
    const logDir = join(dir, "logs");
    mkdirSync(logDir, { recursive: true });
    const oldLogFile = join(logDir, "savalet-2025-01-01.jsonl");
    writeFileSync(oldLogFile, '{"event":"old"}\n', "utf8");
    writeFileSync(join(dir, "user-profile.json"), '{"entries":[]}\n', "utf8");

    const config = normalizeAppConfig({
      deployment: { mode: "server" },
      server: { host: "127.0.0.1", port: 0 },
      storage: { data_dir: dir, sqlite_path: sqlitePath },
      workspaces: [
        {
          id: "ws_notes",
          name: "个人笔记",
          path: wsDir,
          visibility: "ws:notes",
          default_depth: "deep-index",
          allow_owner_write: false,
        },
      ],
      local_admin: {
        enabled: true,
        owner_token_env: "SAVALET_OWNER_TOKEN",
        require_loopback: true,
      },
    });

    const logger = createSavaletLogger({ persist: true, log_dir: logDir });
    const server = await createSavaletServer({
      config,
      ipc: createMockSavaletdClient(),
      env: { SAVALET_OWNER_TOKEN: "test-owner-secret" },
      cwd: dir,
      savalet_logger: logger,
      harness_settings_path: join(dir, "harness-settings.json"),
      sessions_dir: join(dir, "sessions"),
    });
    const addr = await server.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const ownerHeaders = {
      Authorization: "Bearer test-owner-secret",
      "Content-Type": "application/json",
    };

    try {
      // 1) 未鉴权访客必须全部返回 401/403
      for (const path of [
        "/api/admin/harness-settings",
        "/api/admin/storage",
      ]) {
        const guestRes = await fetch(`${baseUrl}${path}`);
        assert.ok(guestRes.status === 401 || guestRes.status === 403, `访客访问 ${path} 必须被拒`);
      }
      const guestMaint = await fetch(`${baseUrl}/api/admin/storage/maintenance`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "clear_attachments" }),
      });
      assert.ok(guestMaint.status === 401 || guestMaint.status === 403);

      // 2) 主人 GET / PUT / DELETE harness-settings
      const getInit = await fetch(`${baseUrl}/api/admin/harness-settings`, {
        headers: ownerHeaders,
      });
      assert.equal(getInit.status, 200);
      const initJson = (await getInit.json()) as {
        instructions: { tone: string };
        orchestration: { max_agent_steps: number };
      };
      assert.equal(initJson.instructions.tone, "partner");
      assert.equal(initJson.orchestration.max_agent_steps, 4);

      const putRes = await fetch(`${baseUrl}/api/admin/harness-settings`, {
        method: "PUT",
        headers: ownerHeaders,
        body: JSON.stringify({
          instructions: { tone: "deep", custom_prompt: "先给结论再用表格对比" },
          orchestration: { max_agent_steps: 7, temperature: 0.45, compaction_tail_turns: 6 },
          safety: { allow_web_search: false, default_permission_mode: "read_only" },
        }),
      });
      assert.equal(putRes.status, 200);
      const putJson = (await putRes.json()) as {
        settings: {
          instructions: { tone: string; custom_prompt: string };
          orchestration: { max_agent_steps: number; temperature: number; compaction_tail_turns: number };
          safety: { allow_web_search: boolean; default_permission_mode: string };
        };
      };
      assert.equal(putJson.settings.instructions.tone, "deep");
      assert.equal(putJson.settings.instructions.custom_prompt, "先给结论再用表格对比");
      assert.equal(putJson.settings.orchestration.max_agent_steps, 7);
      assert.equal(putJson.settings.orchestration.temperature, 0.45);
      assert.equal(putJson.settings.orchestration.compaction_tail_turns, 6);
      assert.equal(putJson.settings.safety.allow_web_search, false);
      assert.equal(putJson.settings.safety.default_permission_mode, "read_only");

      // 3) 会话归档与恢复全链路
      const createSes = await fetch(`${baseUrl}/api/admin/sessions`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ title: "待归档测试会话" }),
      });
      assert.equal(createSes.status, 201);
      const createdJson = (await createSes.json()) as {
        session: { session_id: string; updated_at: string };
      };
      const sesId = createdJson.session.session_id;
      const originalUpdatedAt = createdJson.session.updated_at;

      const archiveRes = await fetch(`${baseUrl}/api/admin/sessions/${encodeURIComponent(sesId)}`, {
        method: "PATCH",
        headers: ownerHeaders,
        body: JSON.stringify({ archived: true }),
      });
      assert.equal(archiveRes.status, 200);
      const archivedBody = (await archiveRes.json()) as {
        session: { archived?: boolean; updated_at: string };
      };
      assert.equal(archivedBody.session.archived, true);
      assert.equal(archivedBody.session.updated_at, originalUpdatedAt, "仅归档不应篡改 updated_at");

      // 默认列表不包含已归档，?archived=1 只返回已归档
      const activeList = (await (
        await fetch(`${baseUrl}/api/admin/sessions`, { headers: ownerHeaders })
      ).json()) as { sessions: Array<{ session_id: string }> };
      assert.ok(!activeList.sessions.some((s) => s.session_id === sesId));

      const archivedList = (await (
        await fetch(`${baseUrl}/api/admin/sessions?archived=1`, { headers: ownerHeaders })
      ).json()) as { sessions: Array<{ session_id: string; archived?: boolean }> };
      assert.equal(archivedList.sessions.length, 1);
      assert.equal(archivedList.sessions[0]?.session_id, sesId);

      // 4) 存储分析与安全清理维护
      const storageRes = await fetch(`${baseUrl}/api/admin/storage`, { headers: ownerHeaders });
      assert.equal(storageRes.status, 200);
      const storage = (await storageRes.json()) as {
        total_bytes: number;
        categories: Array<{ id: string; bytes: number }>;
        sessions: { total: number; active: number; archived: number };
      };
      assert.ok(storage.total_bytes > 0);
      assert.equal(storage.sessions.archived, 1);
      assert.equal(storage.sessions.active, 0);
      assert.ok(storage.categories.some((c) => c.id === "index_db" && c.bytes > 0));
      assert.ok(storage.categories.some((c) => c.id === "logs" && c.bytes > 0));

      // 清理历史过期日志：删除 2025-01-01 旧日志，保留今日活跃日志，且绝不触碰用户工作区
      const pruneRes = await fetch(`${baseUrl}/api/admin/storage/maintenance`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ action: "prune_old_logs" }),
      });
      assert.equal(pruneRes.status, 200);
      const pruneJson = (await pruneRes.json()) as { removed: number; freed_bytes: number };
      assert.equal(pruneJson.removed, 1);
      assert.ok(pruneJson.freed_bytes > 0);
      assert.equal(existsSync(oldLogFile), false);
      assert.equal(existsSync(userNotePath), true, "安全维护绝不允许触碰用户工作区原文件");

      // 恢复已归档会话回到默认活跃列表
      const restoreRes = await fetch(`${baseUrl}/api/admin/sessions/${encodeURIComponent(sesId)}`, {
        method: "PATCH",
        headers: ownerHeaders,
        body: JSON.stringify({ archived: false }),
      });
      assert.equal(restoreRes.status, 200);
      const activeAfterRestore = (await (
        await fetch(`${baseUrl}/api/admin/sessions`, { headers: ownerHeaders })
      ).json()) as { sessions: Array<{ session_id: string }> };
      assert.ok(activeAfterRestore.sessions.some((s) => s.session_id === sesId));

      const invalidReset = await fetch(`${baseUrl}/api/admin/harness-settings/reset`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ section: "unknown" }),
      });
      assert.equal(invalidReset.status, 400);
      const scopedReset = await fetch(`${baseUrl}/api/admin/harness-settings/reset`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ section: "orchestration" }),
      });
      assert.equal(scopedReset.status, 200);
      const scopedSettings = (await scopedReset.json()).settings;
      assert.deepEqual(scopedSettings.orchestration, initJson.orchestration);
      assert.deepEqual(scopedSettings.instructions, putJson.settings.instructions);
      assert.deepEqual(scopedSettings.safety, putJson.settings.safety);

      const defaultReset = await fetch(`${baseUrl}/api/admin/harness-settings/reset`, {
        method: "POST",
        headers: ownerHeaders,
      });
      assert.equal(defaultReset.status, 200);
      assert.deepEqual((await defaultReset.json()).settings.instructions, initJson.instructions);

      // 5) DELETE 恢复默认 Harness 设置
      const delRes = await fetch(`${baseUrl}/api/admin/harness-settings`, {
        method: "DELETE",
        headers: ownerHeaders,
      });
      assert.equal(delRes.status, 200);
      const delJson = (await delRes.json()) as {
        reset: boolean;
        settings: { instructions: { tone: string }; safety: { allow_web_search: boolean } };
      };
      assert.equal(delJson.reset, true);
      assert.equal(delJson.settings.instructions.tone, "partner");
      assert.equal(delJson.settings.safety.allow_web_search, true);
    } finally {
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test("Harness shortcuts overrides validate, persist, delete single keys, and reset independently", () => {
  const dir = makeTempDir("savalet-harness-shortcuts-");
  try {
    const filePath = join(dir, "harness-settings.json");
    const store = createHarnessSettingsStore({ file_path: filePath });
    assert.deepEqual(store.getSnapshot().shortcuts, {});

    const updated = store.update({
      shortcuts: {
        new_chat: "Mod+Shift+N",
        toggle_left_sidebar: "Alt+B",
      },
    });
    assert.deepEqual(updated.shortcuts, {
      new_chat: "Mod+Shift+N",
      toggle_left_sidebar: "Alt+B",
    });

    // 重新加载磁盘文件应保持自定义快捷键
    const reloaded = createHarnessSettingsStore({ file_path: filePath }).getSnapshot();
    assert.deepEqual(reloaded.shortcuts, {
      new_chat: "Mod+Shift+N",
      toggle_left_sidebar: "Alt+B",
    });

    // 传入 null 或空串可单条恢复默认，不影响其它绑定
    const clearedOne = store.update({
      shortcuts: { new_chat: null },
    });
    assert.deepEqual(clearedOne.shortcuts, { toggle_left_sidebar: "Alt+B" });

    // 仅重置 shortcuts 不影响 instructions
    store.update({ instructions: { tone: "concise" } });
    const resetShortcuts = store.reset("shortcuts");
    assert.deepEqual(resetShortcuts.shortcuts, {});
    assert.equal(resetShortcuts.instructions.tone, "concise");

    // 非法 patch 校验
    assert.equal(parseHarnessSettingsPatch({ shortcuts: "Mod+N" }).ok, false);
    assert.equal(parseHarnessSettingsPatch({ shortcuts: { BadKey: "Mod+N" } }).ok, false);
    assert.equal(parseHarnessSettingsPatch({ shortcuts: { new_chat: 123 } }).ok, false);
    assert.equal(parseHarnessSettingsPatch({ shortcuts: { new_chat: "Mod+\u0007" } }).ok, false);
    assert.deepEqual(
      parseHarnessSettingsPatch({ shortcuts: { new_chat: "Mod+N", search_sessions: null } }),
      { ok: true, patch: { shortcuts: { new_chat: "Mod+N", search_sessions: null } } },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
