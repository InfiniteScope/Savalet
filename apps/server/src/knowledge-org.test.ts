import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockSavaletdClient } from "@savalet/contracts";
import { normalizeAppConfig, type WorkspaceConfig } from "./config.ts";
import { createKnowledgeOrgStore } from "./knowledge-org.ts";
import { createSavaletServer } from "./server.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("knowledge-org preserves group_id and metadata across restarts, empty syncs, and workspace_id migrations", () => {
  const dir = makeTempDir("savalet-korg-persist-");
  try {
    const filePath = join(dir, "knowledge-org.json");
    const workspaces: WorkspaceConfig[] = [
      {
        id: "ws_papers_1",
        name: "导师论文",
        path: "D:\\School\\Papers",
        visibility: "ws:papers",
        default_depth: "deep-index",
        allow_owner_write: false,
      },
      {
        id: "ws_projects_1",
        name: "MyProjects",
        path: "D:\\Code\\MyProjects",
        visibility: "ws:projects",
        default_depth: "code-aware",
        allow_owner_write: true,
      },
    ];

    const store1 = createKnowledgeOrgStore({ file_path: filePath });
    store1.syncWithWorkspaces(workspaces, { persist: true });
    const gSchool = store1.createGroup({ name: "学校" });
    const gProjects = store1.createGroup({ name: "项目" });

    const ptPapers = store1.findPartitionByWorkspace("ws_papers_1");
    const ptProjects = store1.findPartitionByWorkspace("ws_projects_1");
    assert.ok(ptPapers && ptProjects);

    store1.updatePartition(ptPapers.id, {
      group_id: gSchool.id,
      description: "导师组核心论文集",
      rag_overrides: { top_k: 12, adjacent_chunks: 2 },
    });
    store1.updatePartition(ptProjects.id, { group_id: gProjects.id });

    // 1) 模拟服务重启：重新加载并同步相同工作区，分组与自定义元数据必须完好无损
    const store2 = createKnowledgeOrgStore({ file_path: filePath });
    store2.syncWithWorkspaces(workspaces);
    const reloadedPapers = store2.findPartitionByWorkspace("ws_papers_1");
    const reloadedProjects = store2.findPartitionByWorkspace("ws_projects_1");
    assert.equal(reloadedPapers?.group_id, gSchool.id);
    assert.equal(reloadedPapers?.description, "导师组核心论文集");
    assert.equal(reloadedPapers?.rag_overrides?.top_k, 12);
    assert.equal(reloadedProjects?.group_id, gProjects.id);

    // 2) 空工作区同步护栏：绝不能把已有分区清空回「未分组」
    store2.syncWithWorkspaces([]);
    const afterEmpty = createKnowledgeOrgStore({ file_path: filePath });
    assert.equal(afterEmpty.findPartitionByWorkspace("ws_papers_1")?.group_id, gSchool.id);
    assert.equal(afterEmpty.findPartitionByWorkspace("ws_projects_1")?.group_id, gProjects.id);

    // 3) 即使工作区 ID 因配置迁移变化，只要 scope 或规范化路径一致仍须继承原分组与元数据
    const migratedWorkspaces: WorkspaceConfig[] = [
      {
        ...workspaces[0]!,
        id: "ws_papers_v2",
      },
      {
        ...workspaces[1]!,
        id: "ws_projects_v2",
        visibility: "ws:projects_renamed",
        path: "d:/code/myprojects/",
      },
    ];
    const beforePreview = readFileSync(filePath, "utf8");
    const preview = createKnowledgeOrgStore({ file_path: filePath });
    preview.syncWithWorkspaces(migratedWorkspaces, { persist: false });
    assert.equal(preview.findPartitionByWorkspace("ws_papers_v2")?.rag_overrides?.top_k, 12);
    assert.equal(readFileSync(filePath, "utf8"), beforePreview);
    afterEmpty.syncWithWorkspaces(migratedWorkspaces);
    const migratedPapers = afterEmpty.findPartitionByWorkspace("ws_papers_v2");
    const migratedProjects = afterEmpty.findPartitionByWorkspace("ws_projects_v2");
    assert.equal(migratedPapers?.group_id, gSchool.id);
    assert.equal(migratedPapers?.description, "导师组核心论文集");
    assert.equal(migratedPapers?.rag_overrides?.top_k, 12);
    assert.equal(migratedProjects?.group_id, gProjects.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createSavaletServer under NODE_TEST_CONTEXT never touches real repo .savalet/data/knowledge-org.json", async () => {
  // 在仓库外模拟一个非 tmpdir 下的工作目录不太方便，这里直接验证默认 cwd=process.cwd() 时：
  // 即使不传 knowledge_org_path，也不会触碰或改写当前工作区的真实 .savalet/data/knowledge-org.json。
  const realOrgPath = join(process.cwd(), ".savalet", "data", "knowledge-org.json");
  const sentinelDir = join(process.cwd(), ".savalet", "data");
  let existedBefore = false;
  let beforeContent = "";
  try {
    beforeContent = readFileSync(realOrgPath, "utf8");
    existedBefore = true;
  } catch {
    existedBefore = false;
  }

  const ephemeralWs = makeTempDir("savalet-ephemeral-ws-");
  try {
    const server = await createSavaletServer({
      config: normalizeAppConfig({
        deployment: { mode: "local" },
        server: { host: "127.0.0.1", port: 0 },
        workspaces: [
          {
            id: "ws_ephemeral_test_only",
            name: "临时测试工作区",
            path: ephemeralWs,
            visibility: "ws:ephemeral_test",
            default_depth: "deep-index",
            allow_owner_write: false,
          },
        ],
      }),
      ipc: createMockSavaletdClient(),
    });
    await server.listen(0, "127.0.0.1");
    await server.close();
  } finally {
    rmSync(ephemeralWs, { recursive: true, force: true });
  }

  if (existedBefore) {
    const afterContent = readFileSync(realOrgPath, "utf8");
    assert.equal(
      afterContent,
      beforeContent,
      "自动化测试运行 createSavaletServer 绝不允许覆盖或修改真实 .savalet/data/knowledge-org.json",
    );
  } else {
    let createdUnexpectedly = false;
    try {
      readFileSync(realOrgPath, "utf8");
      createdUnexpectedly = true;
    } catch {
      createdUnexpectedly = false;
    }
    assert.equal(
      createdUnexpectedly,
      false,
      `自动化测试不应在 ${sentinelDir} 下创建真实 knowledge-org.json`,
    );
  }
});

test("GET /api/admin/knowledge reports accurate per-workspace counts even when another workspace has >5000 files", async () => {
  const dir = makeTempDir("savalet-korg-counts-");
  try {
    const baseMock = createMockSavaletdClient({
      files: [
        {
          file_id: "fl_hp_1",
          doc_id: "d_hp_1",
          workspace_id: "ws_harness_paper",
          rel_path: "paper1.pdf",
          mime: "application/pdf",
          size_bytes: 1024,
          content_hash: "blake3:hp1",
          processing_depth: "deep-index",
          visibility: "ws:harness-paper",
          index_state: "indexed",
          source_updated_at: "2026-12-03T10:00:00Z",
          indexed_at: "2026-12-03T10:01:00Z",
          error_message: null,
        },
        {
          file_id: "fl_hp_2",
          doc_id: "d_hp_2",
          workspace_id: "ws_harness_paper",
          rel_path: "paper2.pdf",
          mime: "application/pdf",
          size_bytes: 2048,
          content_hash: "blake3:hp2",
          processing_depth: "deep-index",
          visibility: "ws:harness-paper",
          index_state: "indexed",
          source_updated_at: "2026-12-03T10:00:00Z",
          indexed_at: "2026-12-03T10:01:00Z",
          error_message: null,
        },
      ],
    });
    let counts = 0;
    let lists = 0;
    let legacy = false;
    const ipc = {
      ...baseMock,
      async catalogSummary(params: Parameters<NonNullable<typeof baseMock.catalogSummary>>[0]) {
        counts++;
        if (legacy) throw new Error("unknown method catalog.summary");
        const res = await baseMock.catalogSummary!(params);
        res.workspaces.push(
          { workspace_id: "ws_giant_code", visibility: "ws:myprojects", file_count: 48301, indexed_count: 22789 },
          { workspace_id: "ws_harness_paper", visibility: "ws:unrelated", file_count: 701, indexed_count: 701 },
        );
        return res;
      },
      async listCatalog(params: Parameters<typeof baseMock.listCatalog>[0]) {
        lists++;
        if (params.workspace_id === "ws_giant_code") {
          const total = params.filters?.index_state === "indexed" ? 22789 : 48301;
          return { files: [], total };
        }
        return baseMock.listCatalog(params);
      },
    };

    const server = await createSavaletServer({
      config: normalizeAppConfig({
        deployment: { mode: "server" },
        server: { host: "127.0.0.1", port: 0 },
        storage: { data_dir: dir, sqlite_path: join(dir, "savalet.sqlite") },
        workspaces: [
          {
            id: "ws_giant_code",
            name: "MyProjects",
            path: dir,
            visibility: "ws:myprojects",
            default_depth: "code-aware",
            allow_owner_write: false,
            embed_enabled: false,
          },
          {
            id: "ws_harness_paper",
            name: "Harness-Paper",
            path: dir,
            visibility: "ws:harness-paper",
            default_depth: "deep-index",
            allow_owner_write: true,
          },
        ],
        local_admin: {
          enabled: true,
          owner_token_env: "SAVALET_OWNER_TOKEN",
          require_loopback: true,
        },
      }),
      ipc,
      env: { SAVALET_OWNER_TOKEN: "test-secret" },
      cwd: dir,
      knowledge_org_path: join(dir, "knowledge-org.json"),
    });
    const addr = await server.listen(0, "127.0.0.1");
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/admin/knowledge`, {
        headers: { Authorization: "Bearer test-secret" },
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as {
        partitions: Array<{ name: string; file_count: number; indexed_count: number }>;
      };
      const giant = data.partitions.find((p) => p.name === "MyProjects");
      const harness = data.partitions.find((p) => p.name === "Harness-Paper");
      assert.equal(giant?.file_count, 48301);
      assert.equal(giant?.indexed_count, 22789);
      assert.equal(harness?.file_count, 2);
      assert.equal(harness?.indexed_count, 2);
      assert.equal(counts, 1);
      assert.equal(lists, 0);
      legacy = true;
      const fallback = await fetch(`http://127.0.0.1:${addr.port}/api/admin/knowledge`, {
        headers: { Authorization: "Bearer test-secret" },
      });
      assert.deepEqual((await fallback.json()).partitions, data.partitions);
      assert.equal(lists, 4);
    } finally {
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
