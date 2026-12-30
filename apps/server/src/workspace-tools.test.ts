import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMockSavaletdClient, IpcClientError, type FileRecord, type RequestContext } from "@savalet/contracts";
import { createCoreToolAdapters, ToolRuntime } from "@savalet/tool-runtime";
import { normalizeAppConfig } from "./config.ts";
import { createWorkspaceTools } from "./workspace-tools.ts";

const workspace_id = "events";
const visibility = "ws:events";
const ctx: RequestContext = {
  request_id: "req_read", session_id: "ses_read", received_at: "2026-12-15T00:00:00Z",
  message: "查一下布展安排", viewer: { role: "owner", user_id: "owner", visible_scopes: [visibility] },
  location: { kind: "local", workspace_id }, interaction_mode: "work",
};

function fixture(path: string) {
  const config = normalizeAppConfig({ workspaces: [
    { id: workspace_id, name: "展览", visibility, path, default_depth: "deep-index", allow_owner_write: false },
  ] });
  const file: FileRecord = {
    doc_id: "d_notes", file_id: "f_notes", workspace_id, visibility, mime: "application/pdf",
    rel_path: "setup.pdf", content_hash: "blake3:a", processing_depth: "deep-index",
    size_bytes: 700000, index_state: "indexed", source_updated_at: null, indexed_at: null, error_message: null,
  };
  const ipc = createMockSavaletdClient({ files: [file] });
  ipc.checkPath = async ({ rel_path }) => ({ allowed: true, reason_code: "ALLOWED", resolved_rel_path: rel_path });
  const lines = ["布展安排", "请自行携带接线板", "闭馆时间为16时"];
  ipc.sliceDocument = async params => {
    assert.equal(params.workspace_id, workspace_id);
    const first = params.start_line ?? 1;
    const end = Math.min(lines.length, params.end_line ?? lines.length);
    return {
      evidence: {
        evidence_id: "ev_page", doc_id: file.doc_id, visibility, source_type: "note", source_id: file.file_id,
        text: lines.slice(first - 1, end).join("\n"), title: "布展安排", content_version: "blake3:a",
        locator: { workspace_id, path: "setup.pdf", start_line: first, end_line: end },
      },
      total_lines: lines.length, truncated: false, ...(end < lines.length ? { next_cursor: "line:" + (end + 1) } : {}),
    };
  };
  const runtime = new ToolRuntime();
  for (const tool of [...createCoreToolAdapters(ipc), ...createWorkspaceTools(config, ipc)]) runtime.register(tool);
  const invoke = (tool_name: string, args: Record<string, unknown>) => runtime.invoke(ctx, {
    call_id: "call_read", tool_name, arguments: args,
  });
  const read = (args: Record<string, unknown> = {}) =>
    invoke("workspace.read_file", { workspace_id, rel_path: file.rel_path, ...args });
  return { file, config, ipc, invoke, read };
}

test("a pending HTML original preserves structure without executing markup or trusting a cached grant", async t => {
  const path = mkdtempSync(join(tmpdir(), "savalet-original-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const { file, ipc, read } = fixture(path);
  const bytes = Buffer.from('<h2>Highlights</h2><figure><img alt="Week 2"><figcaption>Rates</figcaption></figure>' +
    '<script>invisible()</script><table><tr><th>Day</th><td>12</td></tr></table>');
  Object.assign(file, { rel_path: "updates.html", mime: "text/html", index_state: "pending", size_bytes: bytes.length });
  writeFileSync(join(path, file.rel_path), bytes);
  const reads: string[] = [];
  let allow = true;
  ipc.readOriginal = async params => {
    assert.equal(params.path, file.rel_path);
    reads.push(params.verify_hash ?? "open");
    if (!allow || (params.verify_hash && params.verify_hash !== file.content_hash)) throw Error("changed");
    return { file, bytes_base64: params.verify_hash ? null : bytes.toString("base64") };
  };
  const page = await read();
  assert.equal(page.status, "success");
  const body = JSON.stringify(page.content);
  assert.match(body, /## Highlights/);
  assert.match(body, /Week 2/);
  assert.match(body, /Caption.*Rates/);
  assert.match(body, /Day \| 12/);
  assert.doesNotMatch(body, /invisible/);
  assert.deepEqual(reads, ["open", file.content_hash]);
  allow = false;
  const revoked = await read();
  assert.notEqual(revoked.status, "success");
  assert.doesNotMatch(JSON.stringify(revoked), /Highlights/);
});

test("only a daemon missing the original method may substitute its scoped index", async t => {
  const path = mkdtempSync(join(tmpdir(), "savalet-legacy-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const { file, ipc, read } = fixture(path);
  writeFileSync(join(path, file.rel_path), "test");
  for (const code of ["METHOD_NOT_FOUND", "DOCUMENT_UNAVAILABLE", "IPC_HTTP_ERROR", "SCOPE_FORBIDDEN"]) {
    ipc.readOriginal = async () => { throw new IpcClientError(code, "test"); };
    const result = await read();
    assert.equal(result.status === "success", code === "METHOD_NOT_FOUND");
  }
});

test("direct workspace tools check frozen status before and after a read, even for unindexed files", async t => {
  const path = mkdtempSync(join(tmpdir(), "savalet-folder-activity-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const { ipc, invoke } = fixture(path);
  writeFileSync(join(path, "local.csv"), "count\n2\n");
  const read = () => invoke("workspace.read_file", { workspace_id, rel_path: "local.csv" });
  await ipc.setWorkspaceActivity!({ workspace_id, auto_update: false });
  assert.equal((await read()).status, "success");
  const check = ipc.checkPath;
  ipc.checkPath = async params => {
    await ipc.setWorkspaceActivity!({ workspace_id, frozen: true });
    return check(params);
  };
  assert.equal((await read()).content.reason_code, "WORKSPACE_FROZEN");
  ipc.checkPath = check;
  for (const operation of ["list_files", "search_files", "read_file", "aggregate"]) {
    const result = await invoke("workspace." + operation, { workspace_id, rel_path:"local.csv", query:"count" });
    assert.equal(result.status, "denied");
    assert.equal(result.content.reason_code, "WORKSPACE_FROZEN");
  }
  await ipc.setWorkspaceActivity!({ workspace_id, frozen: false });
  assert.equal((await read()).status, "success");
  ipc.workspaceActivity = async () => { throw new Error("offline"); };
  assert.equal((await read()).content.reason_code, "WORKSPACE_ACTIVITY_UNAVAILABLE");
});

test("workspace path and document id resolve the same scoped, paginated source", async t => {
  const path = mkdtempSync(join(tmpdir(), "savalet-read-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const { file, ipc, invoke, read } = fixture(path);
  writeFileSync(join(path, file.rel_path), Buffer.alloc(file.size_bytes));
  const page = await read({ end_line: 2 });
  assert.equal(page.status, "success");
  assert.equal(page.content.source, "index");
  assert.equal(page.next_cursor, "line:3");
  assert.deepEqual(page.evidence_ids, ["ev_page"]);
  const tail = await read({ tail_lines: 1 });
  const direct = await invoke("knowledge.slice", { doc_id: file.doc_id, start_line: 3 });
  assert.equal(tail.content.content, "闭馆时间为16时");
  assert.equal(tail.content.content, direct.content.text);
  const names = await invoke("workspace.search_files", { workspace_id, path_pattern: "*.pdf" });
  assert.deepEqual(names.content.files, ["setup.pdf"]);
  const scan = await invoke("workspace.search_files", { workspace_id, query: "布展" });
  assert.equal(scan.content.scanned_files, 0);
  assert.equal(scan.content.skipped_files, 1);
  assert.match(String(scan.content.hint), /knowledge.search/);
  const listed = await invoke("catalog.query", { index_state: "indexed" });
  assert.equal((listed.content.files as { text_available: boolean }[])[0]?.text_available, true);

  const slice = ipc.sliceDocument;
  for (const overrides of [{ workspace_id: "elsewhere" }, { path: "setup.pdf.bak" }]) {
    ipc.sliceDocument = async params => {
      const result = await slice(params);
      Object.assign(result.evidence.locator, overrides);
      return result;
    };
    const rejected = await read();
    assert.equal(rejected.status, "denied");
    assert.equal(rejected.content.content, undefined);
    assert.deepEqual(rejected.evidence_ids, []);
  }
  ipc.sliceDocument = async params => {
    const result = await slice(params);
    result.evidence.content_version = "blake3:next";
    return result;
  };
  const stale = await read();
  assert.equal(stale.status, "failed");
  assert.equal(stale.content.reason_code, "INDEX_STALE");
  assert.equal(stale.content.content, undefined);
  ipc.checkPath = async () => ({ allowed: false, reason_code: "PATH_FORBIDDEN" });
  assert.equal((await read()).status, "denied");
});

test("missing and skipped metadata cannot be used as an indexed body", async () => {
  const { ipc, read, file, invoke } = fixture(tmpdir());
  let calls = 0;
  ipc.sliceDocument = async () => { calls++; throw new Error("must not be read"); };
  ipc.listCatalog = async () => ({ total: 1, files: [{ ...file, rel_path: "setup.pdf.bak" }] });
  assert.equal((await read()).content.reason_code, "DOCUMENT_UNAVAILABLE");
  ipc.listCatalog = async () => ({ total: 1, files: [{ ...file, index_state: "skipped" }] });
  const gap = await read();
  assert.equal(gap.status, "failed");
  assert.equal(gap.content.reason_code, "UNSUPPORTED_CONTENT");
  assert.equal((await invoke("catalog.query", { workspace_id: "other" })).status, "denied");
  assert.equal((await invoke("knowledge.search", { workspace_id: "other", query: "a" })).status, "denied");
  assert.equal(calls, 0);
});

test("an explicit catalog-only read extracts locally without writing a new index entry", async t => {
  const path = mkdtempSync(join(tmpdir(), "savalet-notebook-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const { config, ipc, read, file } = fixture(path);
  config.workspaces[0]!.default_depth = "catalog-only";
  const rel_path = "meeting.ipynb";
  writeFileSync(join(path, rel_path), JSON.stringify({
    cells: [{ cell_type: "markdown", source: ["stage handoff"] }], nbformat: 4, nbformat_minor: 0, metadata: {},
  }));
  ipc.listCatalog = async () => ({ total: 1, files: [{
    ...file, rel_path, mime: "application/x-ipynb+json", index_state: "skipped", processing_depth: "catalog-only",
  }] });
  const local = await read({ rel_path });
  assert.equal(local.status, "success");
  assert.match(String(local.content.content), /stage handoff/);
  assert.deepEqual(local.evidence_ids, []);
  assert.equal(local.content.source, "local_parser");
  assert.equal((await read({ rel_path, tail_lines: 1 })).content.source, "local_parser");
  assert.equal((await read({ rel_path, start_line: 1000 })).content.reason_code, "INVALID_RANGE");
  config.document_parser.provider = "disabled";
  assert.equal((await read({ rel_path })).status, "failed");
});
