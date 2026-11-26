import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMockSavaletdClient, type FileRecord } from "@savalet/contracts";
import type { LlmGateway } from "@savalet/llm-gateway";
import { createSavaletServer, normalizeAppConfig } from "./index.ts";

const OWNER_TOKEN = "atlas-test-owner-token-987654";

function makeFile(overrides: Partial<FileRecord> & { doc_id: string; rel_path: string }): FileRecord {
  const id = overrides.doc_id;
  return {
    file_id: overrides.file_id ?? `f_${id}`,
    doc_id: id,
    workspace_id: overrides.workspace_id ?? "ws_notes",
    rel_path: overrides.rel_path,
    mime: "text/markdown",
    size_bytes: 420,
    content_hash: `h_${id}`,
    processing_depth: "deep-index",
    visibility: overrides.visibility ?? "owner-private",
    index_state: "indexed",
    source_updated_at: "2026-11-22T09:00:00.000Z",
    indexed_at: "2026-11-22T09:05:00.000Z",
    error_message: null,
  };
}

test("server exposes owner Atlas CRUD, public /atlas read-only URL, and hard scope isolation", async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), "savalet-srv-atlas-"));
  const notesRoot = join(tempRoot, "notes");
  const dataDir = join(tempRoot, "data");
  const knowledgeOrgPath = join(dataDir, "knowledge-org.json");
  const atlasDir = join(dataDir, "knowledge-atlas");
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

  const ipc = createMockSavaletdClient({
    files: [
      makeFile({
        doc_id: "d_pub_1",
        workspace_id: "ws_blog_public",
        visibility: "blog-public",
        rel_path: "posts/rust-daemon.md",
      }),
      makeFile({
        doc_id: "d_priv_1",
        workspace_id: "ws_notes",
        visibility: "owner-private",
        rel_path: "secret/salary-plan.md",
      }),
    ],
    evidences: [
      {
        evidence_id: "ev_pub_1",
        doc_id: "d_pub_1",
        source_type: "article",
        source_id: "ws_blog_public",
        title: "Rust 守护进程实战",
        locator: {
          workspace_id: "ws_blog_public",
          path: "posts/rust-daemon.md",
          start_line: 1,
          end_line: 10,
        },
        text: "---\ntitle: Rust 守护进程实战\ntags: [rust, daemon]\n---\n# Rust 守护进程实战\n公开文章正文内容。",
        content_version: "h_d_pub_1",
        visibility: "blog-public",
      },
      {
        evidence_id: "ev_priv_1",
        doc_id: "d_priv_1",
        source_type: "note",
        source_id: "ws_notes",
        title: "私有财务计划",
        locator: {
          workspace_id: "ws_notes",
          path: "secret/salary-plan.md",
          start_line: 1,
          end_line: 10,
        },
        text: "# 私有财务计划\n绝对不能泄露给访客的私有信息。",
        content_version: "h_d_priv_1",
        visibility: "owner-private",
      },
    ],
  });

  let llmCalls = 0;
  const mockLlm: LlmGateway = {
    async generate() {
      llmCalls += 1;
      return {
        text: JSON.stringify({
          domains: [
            {
              label: "系统工程",
              summary: "后端与工具链",
              topics: [
                {
                  label: "守护进程",
                  summary: "Rust 进程架构",
                  doc_ids: ["d_pub_1"],
                  tags: ["rust"],
                },
              ],
            },
          ],
        }),
        usage: { model_calls: 1, model_tier: "fast", input_tokens: 40, output_tokens: 30, cached_tokens: 0, latency_ms: 5 },
      };
    },
  };

  const config = normalizeAppConfig(
    {
      deployment: { mode: "server" },
      server: {
        host: "127.0.0.1",
        port: 0,
        guest_rate_limit: { requests_per_minute: 30, daily_token_budget: 0 },
      },
      storage: { data_dir: dataDir },
      ipc: { endpoint: "http://127.0.0.1:8788" },
      workspaces: [
        {
          id: "ws_blog_public",
          name: "公开博客",
          path: "./blog",
          visibility: "blog-public",
          allow_owner_write: false,
        },
        {
          id: "ws_notes",
          name: "私有笔记",
          path: notesRoot,
          visibility: "owner-private",
          allow_owner_write: true,
        },
      ],
      local_admin: { enabled: true },
    },
    { SAVALET_OWNER_TOKEN: OWNER_TOKEN },
  );

  const server = await createSavaletServer({
    config,
    ipc,
    llm: mockLlm,
    config_path: null,
    knowledge_org_path: knowledgeOrgPath,
    atlas_dir: atlasDir,
    env: { SAVALET_OWNER_TOKEN: OWNER_TOKEN },
  });
  await server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  const base = server.url!;

  // 1. 公开分享 URL `/atlas` 返回 HTML 页面且维持严格 CSP
  const pageRes = await fetch(`${base}/atlas`);
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.headers.get("content-type") ?? "", /text\/html/);
  assert.match(pageRes.headers.get("content-security-policy") ?? "", /style-src 'self'/);

  // 2. 访客读取 `/api/atlas`：仅包含公开博客文章，0 私有泄露，0 在线 LLM 调用
  const pubRes = await fetch(`${base}/api/atlas`);
  assert.equal(pubRes.status, 200);
  const pubJson = (await pubRes.json()) as { atlas: { audience: string; readonly: boolean; stats: { visible_docs: number }; nodes: Array<{ doc_id?: string }> } };
  assert.equal(pubJson.atlas.audience, "public");
  assert.equal(pubJson.atlas.readonly, true);
  assert.equal(pubJson.atlas.stats.visible_docs, 1);
  assert.equal(llmCalls, 0, "访客访问 /api/atlas 不得触发在线 LLM");
  assert.ok(!JSON.stringify(pubJson).includes("d_priv_1"));
  assert.ok(!JSON.stringify(pubJson).includes("私有财务计划"));

  // 3. 访客对 `/api/atlas` 发起写操作必须被拒绝（405）
  const pubPost = await fetch(`${base}/api/atlas`, { method: "POST" });
  assert.equal(pubPost.status, 405);

  // 4. 访客通过 `/api/atlas/document` 读取公开文章成功，读取私有文章严格拒绝（404）
  const pubDocOk = await fetch(`${base}/api/atlas/document?doc_id=d_pub_1`);
  assert.equal(pubDocOk.status, 200);
  const pubDocBody = (await pubDocOk.json()) as { evidence: { text: string; visibility: string } };
  assert.equal(pubDocBody.evidence.visibility, "blog-public");
  assert.match(pubDocBody.evidence.text, /公开文章正文内容/);

  const pubDocDenied = await fetch(`${base}/api/atlas/document?doc_id=d_priv_1`);
  assert.equal(pubDocDenied.status, 404);

  // 5. 未鉴权访问主人图谱接口必须返回 401/403
  const unauthAdmin = await fetch(`${base}/api/admin/atlas`);
  assert.ok(unauthAdmin.status === 401 || unauthAdmin.status === 403);

  // 6. 主人鉴权读取、手动刷新、重命名与钉选均正常工作
  const authHeaders = {
    Authorization: `Bearer ${OWNER_TOKEN}`,
    "Content-Type": "application/json",
  };
  const ownerRes = await fetch(`${base}/api/admin/atlas?mode=semantic&auto_sync=0`, {
    headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
  });
  assert.equal(ownerRes.status, 200);
  const ownerJson = (await ownerRes.json()) as {
    atlas: { stats: { visible_docs: number }; nodes: Array<{ id: string; kind: string; label: string; pinned: boolean }> };
  };
  assert.equal(ownerJson.atlas.stats.visible_docs, 2);

  const firstTopic = ownerJson.atlas.nodes.find((n) => n.kind === "topic");
  assert.ok(firstTopic);
  const patchRes = await fetch(
    `${base}/api/admin/atlas/nodes/${encodeURIComponent(firstTopic.id)}`,
    {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ custom_label: "精选工程脉络", pinned: true }),
    },
  );
  assert.equal(patchRes.status, 200);
  const patchedJson = (await patchRes.json()) as {
    atlas: { nodes: Array<{ id: string; label: string; pinned: boolean }> };
  };
  const patchedTopic = patchedJson.atlas.nodes.find((n) => n.id === firstTopic.id);
  assert.equal(patchedTopic?.label, "精选工程脉络");
  assert.equal(patchedTopic?.pinned, true);

  // 7. 主人刷新图谱后，公开 `/api/atlas` 也自动拥有了编译好的公开语义图谱
  const refreshRes = await fetch(`${base}/api/admin/atlas/refresh`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ strategy: "full", sync_public: true }),
  });
  assert.equal(refreshRes.status, 200);
  assert.ok(llmCalls >= 1);

  const pubAfter = await fetch(`${base}/api/atlas`);
  assert.equal(pubAfter.status, 200);
  const pubAfterJson = (await pubAfter.json()) as {
    atlas: { sync: { compiler: string }; stats: { visible_docs: number } };
  };
  assert.equal(pubAfterJson.atlas.sync.compiler, "llm_semantic");
  assert.equal(pubAfterJson.atlas.stats.visible_docs, 1);
  assert.ok(!JSON.stringify(pubAfterJson).includes("d_priv_1"));
});
