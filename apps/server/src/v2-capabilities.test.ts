import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Answer, ExecutionBudget, SavaletdClient } from "@savalet/contracts";
import type { LlmGateway } from "@savalet/llm-gateway";
import { normalizeAppConfig } from "./config.ts";
import { createSavaletServer } from "./server.ts";
import { createAgentTelemetryStore } from "./telemetry.ts";

function createFakeIpc(): SavaletdClient {
  return {
    async health() {
      return { ok: true, version: "0.1.0", workspaces_ready: 1, index_queue_depth: 0 };
    },
    async listCatalog() {
      return { items: [], total: 0, truncated: false, next_cursor: null };
    },
    async searchIndex() {
      return {
        evidences: [
          {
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
          },
        ],
        total_hits: 1,
        truncated: false,
      };
    },
    async readSlice() {
      return {
        doc_id: "doc_1",
        path: "tarjan.md",
        start_line: 1,
        end_line: 10,
        total_lines: 10,
        text: "Tarjan 示例内容",
        truncated: false,
        content_version: "v1",
      };
    },
    async listChanges() {
      return { changes: [], truncated: false };
    },
    async triggerScan() {
      return { scanned_files: 1, indexed_files: 1, skipped_files: 0, failed_files: 0 };
    },
    async checkPath() {
      return { allowed: true, normalized_path: "tarjan.md", reason_code: "ALLOWED" };
    },
  };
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
            arguments: { query: "Tarjan", scope: "blog-public" },
          },
        }),
      });
      assert.equal(mcpRes.status, 200);

      // 2. Context Brief call from Codex CLI
      const briefRes = await fetch(`${server.url}/api/context/brief`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-owner-secret",
          "x-savalet-client": "Codex-CLI/0.8",
        },
        body: JSON.stringify({ query: "Tarjan", scope: "blog-public" }),
      });
      assert.equal(briefRes.status, 200);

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
        denied_count: number;
        total_tokens_saved: number;
        by_client: Array<{ client_name: string; calls: number }>;
        recent: Array<{ client_name: string; tool_name: string; status: string }>;
      };
      assert.equal(summary.total_calls, 3);
      assert.equal(summary.denied_count, 1);
      assert.ok(summary.total_tokens_saved >= 800);
      assert.ok(summary.by_client.some((c) => c.client_name === "OpenCode" && c.calls === 1));
      assert.ok(summary.by_client.some((c) => c.client_name === "Codex CLI" && c.calls === 1));
      assert.equal(summary.recent.length, 3);
    } finally {
      await server.close();
    }

    // 6. Verify reload from JSONL persistence
    const reloaded = createAgentTelemetryStore({ file_path: telPath });
    assert.equal(reloaded.query("30d").total_calls, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G2, G3, G4: attachment upload/injection, allowlisted model override, and read_only tightening", async () => {
  const seenTiers: Array<ExecutionBudget["model_tier"]> = [];
  const seenSummaries: string[] = [];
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
    assert.match(seenSummaries.at(-1) ?? "", /不可信参考资料/);
    assert.match(seenSummaries.at(-1) ?? "", /paper-notes\.md/);
    assert.match(seenSummaries.at(-1) ?? "", /动态图持久社区核心笔记/);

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
