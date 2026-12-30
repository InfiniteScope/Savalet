import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Answer, ExecutionBudget, SavaletdClient } from "@savalet/contracts";
import { createMockSavaletdClient } from "@savalet/contracts";
import { listenHttp } from "@savalet/contracts/listen";
import type { LlmGateway } from "@savalet/llm-gateway";
import { normalizeAppConfig } from "./config.ts";
import { createEmbeddingBridgeServer } from "./embed-bridge.ts";
import { createSavaletServer } from "./server.ts";
import { createAgentTelemetryStore } from "./telemetry.ts";

function createFakeIpc(): SavaletdClient {
  return createMockSavaletdClient({
    evidences: [{
      evidence_id: "ev_test_01",
      doc_id: "doc_1",
      source_type: "article",
      source_id: "ws_blog_public",
      title: "Tarjan 算法笔记",
      locator: { workspace_id: "ws_blog_public", path: "tarjan.md", start_line: 1, end_line: 12 },
      text: "Tarjan 强连通分量算法通过 dfn 与 low 数组在线性时间内完成划分。",
      visibility: "blog-public",
      content_version: "v1",
      score: 0.92,
    }],
  });
}

function makeConfig() {
  return normalizeAppConfig(
    {
      deployment: { mode: "server" },
      server: { host: "127.0.0.1", port: 0 },
      workspaces: [
        {
          id: "ws_blog_public",
          name: "公开博客",
          path: "./eval/datasets/infblog-snapshot",
          visibility: "blog-public",
          default_depth: "deep-index",
          allow_owner_write: false,
        },
        {
          id: "ws_local_notes",
          name: "受控笔记",
          path: "./.savalet/workspaces/local-notes",
          visibility: "ws:notes",
          default_depth: "deep-index",
          allow_owner_write: true,
        },
      ],
      llm: {
        base_url: "https://api.deepseek.com",
        api_key_env: "SAVALET_LLM_API_KEY",
        fast_model: "deepseek-flash",
        main_model: "deepseek-v4-pro",
      },
      mcp: {
        allowed_scopes: ["blog-public", "ws:notes"],
      },
      plugins: {
        "blog-public": { enabled: true },
        "local-notes": { enabled: true },
      },
    },
    { SAVALET_OWNER_TOKEN: "test-owner-secret" },
  );
}

test("G1: external MCP and Context Brief calls record persistent telemetry and isolate guests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-tel-"));
  const telPath = join(dir, "agent-telemetry.jsonl");
  try {
    const server = await createSavaletServer({
      config: makeConfig(),
      ipc: createFakeIpc(),
      env: { SAVALET_OWNER_TOKEN: "test-owner-secret" },
      telemetry_path: telPath,
    });
    await server.listen(0, "127.0.0.1");
    try {
      // 1. Authorized MCP tools/call from OpenCode
      const mcpRes = await fetch(`${server.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-owner-secret",
          "x-savalet-client": "OpenCode/1.2",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "savalet_brief",
            arguments: { query: "Tarjan", workspace_id: "ws_blog_public", include_profile: false },
          },
        }),
      });
      assert.equal(mcpRes.status, 200);
      const rpc = await mcpRes.json();
      assert.equal(rpc.result?.structuredContent?.evidences?.[0]?.doc_id, "doc_1");

      // 2. Context Brief call from Codex CLI
      const briefRes = await fetch(`${server.url}/api/context/brief`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-owner-secret",
          "x-savalet-client": "Codex-CLI/0.8",
        },
        body: JSON.stringify({ query: "Tarjan", workspace_id: "ws_blog_public", include_profile: false }),
      });
      assert.equal(briefRes.status, 200);
      assert.equal((await briefRes.json()).evidences[0]?.doc_id, "doc_1");

      // 3. Unauthorized call should be logged as denied
      const badRes = await fetch(`${server.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer wrong-token",
          "x-savalet-client": "UnknownBot/1.0",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      assert.equal(badRes.status, 401);

      // 4. Guest cannot read admin telemetry
      const guestTel = await fetch(`${server.url}/api/admin/telemetry/agents?range=7d`);
      assert.equal(guestTel.status, 403);

      // 5. Owner reads aggregated telemetry
      const ownerTel = await fetch(`${server.url}/api/admin/telemetry/agents?range=7d`, {
        headers: { authorization: "Bearer test-owner-secret" },
      });
      assert.equal(ownerTel.status, 200);
      const summary = (await ownerTel.json()) as {
        total_calls: number;
        allowed_count: number;
        denied_count: number;
        total_tokens_saved: number;
        p50_duration_ms: number;
        p95_duration_ms: number;
        daily_trend: Array<{ date: string; label: string; calls: number; denied: number }>;
        by_client: Array<{ client_name: string; calls: number }>;
        recent: Array<{ client_name: string; tool_name: string; status: string }>;
      };
      assert.equal(summary.total_calls, 3);
      assert.equal(summary.allowed_count, 2);
      assert.equal(summary.denied_count, 1);
      assert.ok(summary.total_tokens_saved >= 800);
      assert.ok(summary.p50_duration_ms >= 0 && summary.p95_duration_ms >= summary.p50_duration_ms);
      assert.equal(summary.daily_trend.length, 7);
      assert.equal(summary.daily_trend.at(-1)?.calls, 3);
      assert.equal(summary.daily_trend.at(-1)?.denied, 1);
      assert.ok(summary.by_client.some((c) => c.client_name === "OpenCode" && c.calls === 1));
      assert.ok(summary.by_client.some((c) => c.client_name === "Codex CLI" && c.calls === 1));
      assert.equal(summary.recent.length, 3);
    } finally {
      await server.close();
    }

    // 6. Verify reload from JSONL persistence
    const reloaded = createAgentTelemetryStore({ file_path: telPath });
    const summary30 = reloaded.query("30d");
    assert.equal(summary30.total_calls, 3);
    assert.equal(summary30.daily_trend.length, 30);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G2, G3, G4: attachment upload/injection, allowlisted model override, and read_only tightening", async () => {
  const seenTiers: Array<ExecutionBudget["model_tier"]> = [];
  const seenSummaries: string[] = [];
  const seenAttachments: string[] = [];
  const seenWriteToolsCount: number[] = [];

  const mockLlm: LlmGateway = {
    async generate(_envelope, budget) {
      seenTiers.push(budget.model_tier);
      return {
        text: "测试回复",
        usage: {
          model_calls: 1,
          model_tier: budget.model_tier,
          input_tokens: 100,
          output_tokens: 20,
          cached_tokens: 0,
          latency_ms: 5,
        },
      };
    },
  };

  const server = await createSavaletServer({
    config: makeConfig(),
    ipc: createFakeIpc(),
    env: { SAVALET_OWNER_TOKEN: "test-owner-secret" },
    llm: mockLlm,
    handler: async (ctx, deps): Promise<Answer> => {
      seenSummaries.push(ctx.session_window?.summary ?? "");
      seenAttachments.push(ctx.session_window?.attachments_context ?? "");
      const writeTools = deps.tools
        .listTools()
        .filter((t) => t.action.includes("write") || t.name.includes("write"));
      seenWriteToolsCount.push(writeTools.length);

      // Simulate an invocation of fast-tier LLM and verify model_override wraps it
      if (deps.llm) {
        await deps.llm.generate(
          { stable_prefix: ["sys"], dynamic_suffix: ["user"] },
          {
            model_tier: "fast",
            max_steps: 1,
            max_input_tokens: 4000,
            max_output_tokens: 512,
            timeout_ms: 5000,
          },
        );
      }

      // If read_only, attempting note write must fail closed
      if (writeTools.length === 0) {
        const res = await deps.tools.invoke(ctx, {
          call_id: "c_ro",
          tool_name: "notes.write_controlled",
          arguments: { path: "x.md", content: "hi" },
        });
        assert.equal(res.status, "denied");
      }

      return {
        text: "ok",
        route: "LOCAL_RAG",
        evidence_ids: [],
        content_version: "v1",
        warnings: [],
        usage: {
          model_calls: 1,
          model_tier: seenTiers.at(-1) ?? "fast",
          input_tokens: 50,
          output_tokens: 10,
          cached_tokens: 0,
          latency_ms: 5,
        },
      };
    },
  });

  await server.listen(0, "127.0.0.1");
  try {
    // Guest cannot upload attachment
    const guestUpload = await fetch(`${server.url}/api/admin/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        file_name: "notes.md",
        content_base64: Buffer.from("hello").toString("base64"),
      }),
    });
    assert.equal(guestUpload.status, 403);

    // Sensitive .env attachment is rejected
    const envUpload = await fetch(`${server.url}/api/admin/attachments`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-owner-secret",
      },
      body: JSON.stringify({
        file_name: ".env.local",
        content_base64: Buffer.from("SECRET=123").toString("base64"),
      }),
    });
    assert.equal(envUpload.status, 403);

    // Owner uploads valid Markdown attachment
    const uploadRes = await fetch(`${server.url}/api/admin/attachments`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-owner-secret",
      },
      body: JSON.stringify({
        file_name: "paper-notes.md",
        mime: "text/markdown",
        content_base64: Buffer.from("# PersistentCS\n动态图持久社区核心笔记。").toString("base64"),
      }),
    });
    assert.equal(uploadRes.status, 201);
    const { attachment } = (await uploadRes.json()) as {
      attachment: { attachment_id: string; file_name: string };
    };
    assert.equal(attachment.file_name, "paper-notes.md");

    // Invalid model_override fails cleanly with 400
    const badModel = await fetch(`${server.url}/api/chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-owner-secret",
      },
      body: JSON.stringify({ message: "hi", model_override: "unlisted-evil-model" }),
    });
    assert.equal(badModel.status, 400);

    // Owner chat with model_override="deepseek-v4-pro" + permission_mode="read_only" + attachment_ids
    const chatRes = await fetch(`${server.url}/api/chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-owner-secret",
      },
      body: JSON.stringify({
        message: "帮我总结一下刚传的笔记",
        model_override: "deepseek-v4-pro",
        permission_mode: "read_only",
        attachment_ids: [attachment.attachment_id],
      }),
    });
    assert.equal(chatRes.status, 200);
    assert.equal(seenTiers.at(-1), "main");
    assert.equal(seenWriteToolsCount.at(-1), 0);
    // 附件内容必须严格放入 attachments_context（dynamic_suffix / user 角色），不得混入 system summary！
    assert.doesNotMatch(seenSummaries.at(-1) ?? "", /不可信参考资料|动态图持久社区核心笔记/);
    assert.match(seenAttachments.at(-1) ?? "", /不可信参考资料/);
    assert.match(seenAttachments.at(-1) ?? "", /paper-notes\.md/);
    assert.match(seenAttachments.at(-1) ?? "", /动态图持久社区核心笔记/);

    // Guest cannot escalate model_override or permission_mode
    const guestChat = await fetch(`${server.url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message: "hi",
        model_override: "main",
        permission_mode: "controlled_write",
        attachment_ids: [attachment.attachment_id],
      }),
    });
    assert.equal(guestChat.status, 200);
    assert.equal(seenTiers.at(-1), "fast");
    assert.equal(seenWriteToolsCount.at(-1), 0);
    assert.ok(!(seenSummaries.at(-1) ?? "").includes("动态图持久社区核心笔记"));

    // Owner can delete temporary attachment
    const delRes = await fetch(`${server.url}/api/admin/attachments/${attachment.attachment_id}`, {
      method: "DELETE",
      headers: { authorization: "Bearer test-owner-secret" },
    });
    assert.equal(delRes.status, 200);
  } finally {
    await server.close();
  }
});

test("zero-token local deployment enables loopback admin APIs after local-bootstrap while denying unauthenticated calls", async () => {
  const config = normalizeAppConfig(
    {
      deployment: { mode: "local" },
      server: { host: "127.0.0.1", port: 0 },
      workspaces: [],
      plugins: { "blog-public": { enabled: true }, "local-notes": { enabled: false } },
    },
    {},
  );
  assert.equal(config.local_admin.enabled, true);

  const server = await createSavaletServer({
    config,
    ipc: createFakeIpc(),
    env: {},
  });
  await server.listen(0, "127.0.0.1");
  try {
    // Unauthenticated loopback call is still denied
    const unauth = await fetch(`${server.url}/api/admin/telemetry/agents?range=7d`);
    assert.equal(unauth.status, 403);

    // Local bootstrap issues HttpOnly cookie, unlocking admin endpoints without manual token
    const boot = await fetch(`${server.url}/api/auth/local-bootstrap`);
    assert.equal(boot.status, 200);
    const setCookie = boot.headers.get("set-cookie") ?? "";
    const cookie = setCookie.split(";")[0] ?? "";
    assert.ok(cookie.startsWith("savalet_owner_session="));

    const telemetry = await fetch(`${server.url}/api/admin/telemetry/agents?range=7d`, {
      headers: { Cookie: cookie },
    });
    assert.equal(telemetry.status, 200);
    const logs = await fetch(`${server.url}/api/admin/logs?limit=10`, {
      headers: { Cookie: cookie },
    });
    assert.equal(logs.status, 200);
  } finally {
    await server.close();
  }
});

test("large-file inspection warns before vectorization and enforces server-side confirmation gate", async () => {
  const workRoot = mkdtempSync(join(tmpdir(), "savalet-large-guard-"));
  const dirLexical = join(workRoot, "archive-xlsx");
  const dirSkip = join(workRoot, "mixed-notes");
  const dirFull = join(workRoot, "confirmed-csv");
  const { mkdirSync, readFileSync, rmdirSync } = await import("node:fs");
  mkdirSync(dirLexical, { recursive: true });
  mkdirSync(dirSkip, { recursive: true });
  mkdirSync(dirFull, { recursive: true });

  // 2.6 MiB xlsx + tiny markdown
  writeFileSync(join(dirLexical, "统计年鉴.xlsx"), Buffer.alloc(2_700_000, 0x41));
  writeFileSync(join(dirLexical, "notes.md"), "# 摘要\n这是一份说明文档。\n");
  // Normal small directory
  writeFileSync(join(dirSkip, "readme.md"), "# 常规笔记\n内容简短。\n");
  // 800 KiB dense CSV (>= 512 KiB tabular threshold)
  writeFileSync(join(dirFull, "dataset.csv"), "a,b,c\n".repeat(140_000));

  const registeredDepths: Array<{ path: string; depth?: string }> = [];
  const rollbacks: string[] = [];
  const fakeIpc: SavaletdClient = {
    ...createFakeIpc(),
    async unregisterWorkspace({ workspace_id }) {
      rollbacks.push(workspace_id);
      return { workspace_id, removed_files: 0 };
    },
    async registerWorkspace(params) {
      registeredDepths.push({ path: params.root_path, depth: params.default_depth });
      return {
        workspace: {
          id: params.id,
          name: params.name,
          root_path: params.root_path,
          scope: params.scope,
          visibility: params.visibility,
          allow_owner_write: Boolean(params.allow_owner_write),
          default_depth: params.default_depth ?? "deep-index",
          file_count: 1,
          indexed_count: 1,
        },
        scan: { scanned_files: 1, indexed_files: 1, skipped_files: 0, failed_files: 0 },
      };
    },
  };

  const dataDir = join(workRoot, "data");
  const config = normalizeAppConfig(
    {
      deployment: { mode: "local" },
      server: { host: "127.0.0.1", port: 0 },
      storage: { data_dir: dataDir, sqlite_path: join(dataDir, "savalet.sqlite") },
      workspaces: [],
      plugins: { "blog-public": { enabled: true }, "local-notes": { enabled: false } },
    },
    {},
  );

  const server = await createSavaletServer({
    config,
    ipc: fakeIpc,
    env: {},
    config_path: join(workRoot, "savalet.local.yaml"),
    knowledge_org_path: join(workRoot, "knowledge-org.json"),
  });
  await server.listen(0, "127.0.0.1");
  try {
    const boot = await fetch(`${server.url}/api/auth/local-bootstrap`);
    const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    // 1. Inspect directory with oversized xlsx
    const inspectRes = await fetch(`${server.url}/api/admin/workspaces/inspect`, {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: cookie },
      body: JSON.stringify({ path: dirLexical }),
    });
    assert.equal(inspectRes.status, 200);
    const inspected = (await inspectRes.json()) as {
      requires_large_file_confirm: boolean;
      large_files_count: number;
      large_files: Array<{ rel_path: string; size_bytes: number }>;
      estimated_embed_tokens: number;
    };
    assert.equal(inspected.requires_large_file_confirm, true);
    assert.equal(inspected.large_files_count, 1);
    assert.equal(inspected.large_files[0]?.rel_path, "统计年鉴.xlsx");
    assert.ok(inspected.estimated_embed_tokens > 0);
    assert.equal("supports_on_demand" in inspected && inspected.supports_on_demand, true);

    // An unwritable configuration must leave no published scope and must permit retry.
    const configPath = join(workRoot, "savalet.local.yaml");
    mkdirSync(configPath);
    const invalidSave = await fetch(server.url + "/api/admin/partitions", {
      method: "POST", headers: { "content-type": "application/json", Cookie: cookie },
      body: JSON.stringify({ path: dirLexical, name: "retry", embedding_policy: "on_demand" }),
    });
    assert.equal(invalidSave.status, 500);
    assert.equal((await invalidSave.json()).error, "CONFIG_PERSIST_FAILED");
    assert.equal(rollbacks.length, 1);
    assert.ok(!config.workspaces.some(ws => ws.path === dirLexical));
    assert.ok(!config.mcp.allowed_scopes.includes("ws:retry"));
    rmdirSync(configPath);

    // 2. embed_all without explicit confirm_large_file_embedding must be rejected (400)
    const blockedRes = await fetch(`${server.url}/api/admin/partitions`, {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        path: dirLexical,
        name: "年鉴未确认",
        embedding_policy: "embed_all",
        confirm_large_file_embedding: false,
      }),
    });
    assert.equal(blockedRes.status, 400);
    const blockedBody = (await blockedRes.json()) as { error: string };
    assert.equal(blockedBody.error, "LARGE_FILE_CONFIRMATION_REQUIRED");

    // 3. lexical_only succeeds with default_depth="metadata" ($0 Embedding)
    const lexRes = await fetch(`${server.url}/api/admin/partitions`, {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        path: dirLexical,
        name: "年鉴仅词法",
        embedding_policy: "lexical_only",
      }),
    });
    assert.equal(lexRes.status, 200);
    assert.equal(registeredDepths.at(-1)?.depth, "metadata");

    // 4. Default skip_large succeeds with default_depth="deep-index"
    const skipRes = await fetch(`${server.url}/api/admin/partitions`, {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: cookie },
      body: JSON.stringify({ path: dirSkip, name: "常规目录" }),
    });
    assert.equal(skipRes.status, 200);
    assert.equal(registeredDepths.at(-1)?.depth, "deep-index");

    // 5. embed_all WITH confirm_large_file_embedding=true succeeds with default_depth="code-aware"
    const fullRes = await fetch(`${server.url}/api/admin/partitions`, {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        path: dirFull,
        name: "确认全量表",
        embedding_policy: "embed_all",
        confirm_large_file_embedding: true,
      }),
    });
    assert.equal(fullRes.status, 200);
    assert.equal(registeredDepths.at(-1)?.depth, "code-aware");

    // The same policy must work on all three local entry points. Registering
    // a file list must never turn on edits or trigger corpus compilation.
    const add = async (route: string, label: string) => {
      const path = join(workRoot, label);
      mkdirSync(path);
      writeFileSync(join(path, "notes.md"), "# Test");
      const response = await fetch(server.url + route, {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: cookie },
        body: JSON.stringify({ path, name: label, embedding_policy: "on_demand" }),
      });
      assert.equal(response.status, 200);
      assert.equal(registeredDepths.at(-1)?.depth, "catalog-only");
      const result = await response.json();
      assert.equal(result.profile_compiling, false);
      const registered = config.workspaces.find(ws => ws.name === label);
      assert.equal(registered?.default_depth, "catalog-only");
      assert.equal(registered?.allow_owner_write, false);
      return result;
    };
    const created = await add("/api/admin/partitions", "reference");
    await add("/api/admin/partitions/" + created.partition.id + "/roots", "supplement");
    await add("/api/admin/workspaces", "direct");
    const knowledge = await (await fetch(server.url + "/api/admin/knowledge", { headers: { Cookie: cookie } })).json();
    const partition = knowledge.partitions.find((item: { id: string }) => item.id === created.partition.id);
    assert.deepEqual(partition.roots.map((root: { default_depth: string }) => root.default_depth),
      ["catalog-only", "catalog-only"]);
    assert.equal(config.workspaces.find(ws => ws.path === dirSkip)?.default_depth, "deep-index");
    assert.equal(readFileSync(configPath, "utf8").match(/default_depth: "catalog-only"/g)?.length, 3);
  } finally {
    await server.close();
    rmSync(workRoot, { recursive: true, force: true });
  }
});

test("embed-bridge trips quota circuit breaker on HTTP 402 and resets automatically on key change", async () => {
  let upstreamCalls = 0;
  let activeKey = "sk-empty";

  const upstream = createServer((req, res) => {
    upstreamCalls += 1;
    const auth = req.headers.authorization ?? "";
    if (auth.includes("sk-empty")) {
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Insufficient Balance" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }],
      }),
    );
  });

  const { port: upstreamPort } = await listenHttp(upstream, 0, "127.0.0.1");

  const bridge = createEmbeddingBridgeServer({
    config: normalizeAppConfig({}, {}),
    timeout_ms: 5_000,
    resolve_embedding: () => ({
      protocol: "openai",
      base_url: `http://127.0.0.1:${upstreamPort}/v1`,
      model_id: "test-embed-v1",
      api_key: activeKey,
      dimensions: 4,
    }),
  });
  await bridge.listen(0, "127.0.0.1");
  const endpoint = bridge.endpoint!;

  try {
    // Call 1: hits upstream -> gets 402 -> trips circuit breaker
    const res1 = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: ["hello world"] }),
    });
    assert.equal(res1.status, 402);
    const body1 = (await res1.json()) as { error: string };
    assert.equal(body1.error, "EMBED_QUOTA_EXHAUSTED");
    assert.equal(upstreamCalls, 1);

    // Call 2: short-circuits locally without hitting upstream
    const res2 = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: ["second chunk should not hit API"] }),
    });
    assert.equal(res2.status, 402);
    assert.equal(upstreamCalls, 1, "熔断期间不应重复请求上游欠费 API");

    // Call 3: user swaps API key -> circuit breaker resets automatically and succeeds
    activeKey = "sk-topped-up";
    const res3 = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: ["recharged"] }),
    });
    assert.equal(res3.status, 200);
    const body3 = (await res3.json()) as { data?: Array<{ embedding?: number[] }>; embeddings?: number[][] };
    const vec = body3.embeddings?.[0] ?? body3.data?.[0]?.embedding;
    assert.deepEqual(vec, [0.1, 0.2, 0.3, 0.4]);
    assert.equal(upstreamCalls, 2);
  } finally {
    await bridge.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("owner chat accepts long text and transient image bytes without leaking into prompts or later turns", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "vision-test-"));
  const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const seen: unknown[] = [];
  const server = await createSavaletServer({
    cwd, config:makeConfig(), ipc:createFakeIpc(), env:{ SAVALET_OWNER_TOKEN:"test-owner-secret" },
    llm:{async generate(envelope,budget,options) {
      assert.ok(!JSON.stringify(envelope).includes(image));
      if (options?.images) {
        assert.ok(envelope.dynamic_suffix.join(" ").includes("末尾校验词"));
        assert.equal(options.images[0]?.data,image);
      }
      seen.push(options?.images);
      return {text:"已收到",usage:{model_calls:1,model_tier:budget.model_tier,input_tokens:100,output_tokens:5,cached_tokens:0,latency_ms:3}};
    }},
  });
  t.after(async()=>{await server.close();rmSync(cwd,{recursive:true,force:true});});
  await server.listen(0,"127.0.0.1");
  const post = (path:string, payload:unknown) => fetch(server.url + path,{
    method:"POST", headers:{"content-type":"application/json", authorization:"Bearer test-owner-secret"},
    body:JSON.stringify(payload),
  });
  const upload = (data:string)=>post("/api/admin/attachments",{file_name:"demo.png",mime:"image/png",content_base64:data});
  assert.equal((await upload("bm90YW5pbWFnZQ==")).status,422);
  const res = await upload(image);
  assert.equal(res.status,201);
  const {attachment} = await res.json();
  assert.equal(attachment.parser_used,"image");
  assert.ok(!JSON.stringify(attachment).includes(image));
  const chat = await post("/api/chat", {message:"请描述附件。" + "长文本".repeat(2100) + "末尾校验词",attachment_ids:[attachment.attachment_id]});
  assert.equal(chat.status,200);
  const {session_id} = await chat.json();
  assert.equal(seen.filter(Boolean).length,1);
  assert.equal((await post("/api/chat",{session_id,message:"接着说"})).status,200);
  assert.equal(seen.filter(Boolean).length,1);
  assert.equal((await post("/api/chat",{message:"文".repeat(64001)})).status,400);
  assert.equal((await post("/api/chat/stream",{message:"请读附件",attachment_ids:["missing"]})).status,400);
});
