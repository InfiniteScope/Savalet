import assert from "node:assert/strict";
import { test } from "node:test";
import { createMockSavaletdClient, IpcClientError, type Evidence, type FileRecord } from "@savalet/contracts";
import { normalizeAppConfig, type WorkspaceConfig } from "../config.ts";
import { paper } from "../pdf-fixture.test-helper.ts";
import { createMobileKnowledge } from "./knowledge.ts";

function fixture(count = 1) {
  const ws = (id: string, name = "Research", visibility = "owner-private"): WorkspaceConfig => ({
    id, name, path: "/home/owner/private/" + id, visibility, default_depth: "deep-index", allow_owner_write: true,
  });
  const folders = [ws("one"), ws("two", "C:\\Users\\owner\\sensitive"), ws("public", "Public", "blog-public")];
  const file = (n: number, workspace_id = "one"): FileRecord => ({
    file_id: "f_" + n, doc_id: "d_" + n, workspace_id, rel_path: "notes/example-" + n + ".md",
    visibility: "owner-private", content_hash: "blake3:sample", mime: "text/markdown",
    size_bytes: 256, index_state: "indexed", indexed_at: null, source_updated_at: null, error_message: null,
    processing_depth: "deep-index",
  });
  const files = [...Array.from({ length: count }, (_, i) => file(i)), file(500, "two")];
  const evidences: Evidence[] = files.map(row => ({
    evidence_id: row.file_id, doc_id: row.doc_id, title: "/home/owner/private/path",
    locator: { workspace_id: row.workspace_id, path: row.rel_path, start_line: 1, end_line: 1 },
    source_id: "private/source", source_type: "note", text: "Example " + row.doc_id,
    content_version: row.content_hash, visibility: row.visibility,
  }));
  const ipc = createMockSavaletdClient({ files, evidences });
  let revision = 0;
  const config = normalizeAppConfig({}).document_parser;
  const store = createMobileKnowledge(ipc, () => folders, () => revision, () => config);
  const [a, b] = store.workspaces();
  const id = a!.id;
  const query = (body: object, signal?: AbortSignal) => store.query([id], body, signal);
  return { store, files, folders, ipc, evidences, query, id, config, other: b!.id, bump() { revision++; } };
}

test("phone grants bind a single registration even with shared visibility, never private metadata", async () => {
  const { store, folders, id, other, query } = fixture();
  assert.equal(store.workspaces().length, 2);
  assert.deepEqual(await query({ op: "list" }), { workspaces: [{ id, name: "Research", writable: true }] });
  assert.equal(store.resolveWorkspace!(id), folders[0]);
  folders[0]!.allow_owner_write = false;
  assert.deepEqual(await query({ op: "list" }), { workspaces: [{ id, name: "Research" }] });
  assert.doesNotMatch(JSON.stringify(store.workspaces()), /owner|private|Users|one|two|public/);
  const coverage = await query({ op: "search", q: "Example" });
  assert.ok("items" in coverage);
  assert.equal(coverage.items.length, 1);
  assert.equal(coverage.items[0]!.excerpt, "Example d_0");
  assert.doesNotMatch(JSON.stringify(coverage), /owner|private|d_500/);
  await assert.rejects(store.query([], { op: "list" }), { status: 403, message: "knowledge_disabled" });
  await assert.rejects(query({ op: "files", workspaceId: other }), { status: 403 });
  await assert.rejects(query({ op: "read", workspaceId: id, docId: "d_500" }), { status: 404 });
  folders[0]!.path = "/different";
  assert.equal(store.resolveWorkspace!(id), undefined);
  await assert.rejects(query({ op: "list" }), { message: "knowledge_changed" });
  assert.notEqual(store.workspaces()[0]!.id, id);
});

function pdfFixture() {
  const result = fixture();
  const { files, ipc, id, config } = result;
  const bytes = paper();
  const file = files[0]!;
  Object.assign(file, { rel_path: "Research/Chart.pdf", index_state: "skipped", mime: "application/pdf", size_bytes: bytes.length });
  // The hosted parser is never contacted by an original page request.
  config.provider = "mineru-cloud";
  const request = { op: "pdf", workspaceId: id, docId: file.doc_id, version: file.content_hash };
  const reads: (string | undefined)[] = [];
  ipc.readOriginal = async ({ doc_id, workspace_id, visible_scopes, path, verify_hash }) => {
    assert.equal(path, undefined);
    assert.equal(doc_id, file.doc_id);
    assert.equal(workspace_id, "one");
    assert.deepEqual(visible_scopes, ["owner-private"]);
    reads.push(verify_hash);
    return { file: { ...file }, bytes_base64: verify_hash ? null : bytes.toString("base64") };
  };
  return { ...result, file, request, reads };
}

test("unindexed PDFs support physical pages, vector figures and references with a bounded response", async () => {
  const { id, query, request, reads, file } = pdfFixture();
  const list = await query({ op: "files", workspaceId: id });
  assert.ok("items" in list && list.items[0]?.pdf === "ready" && !list.items[0].readable);
  assert.equal(list.items[0].version, request.version);
  const result = await query({ ...request, figure: "4" });
  assert.ok("pdf" in result);
  assert.equal(result.pdf.page, 2);
  assert.equal(result.pdf.pageCount, 4);
  assert.deepEqual(result.pdf.captions, [{ figure: "4", text: "Figure 4: Green panel" }]);
  assert.deepEqual(result.pdf.mentions.map(p => p.page), [1, 3]);
  assert.deepEqual(reads, [undefined, file.content_hash]);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024 * 1024);
  assert.equal(result.pdf.image.mime, "image/png");
  assert.equal(Buffer.from(result.pdf.image.data, "base64").readUInt32BE(20), 1800);
  const scan = await query({ ...request, page: 4 });
  assert.ok("pdf" in scan && scan.pdf.image.data && scan.pdf.captions.length === 0);
  await assert.rejects(query({ ...request, page: 5 }), { message: "pdf_location" });
});

test("PDF capability and selectors fail closed before rendering", async () => {
  const { request, query, other, config, reads, file, id } = pdfFixture();
  for (const extra of [{}, { page: 0 }, { page: 1.2 }, { page: 1, figure: "4" }, { figure: "../4" },
    { page: 1, path: "other.pdf" }, { page: 1, version: undefined }]) {
    await assert.rejects(query({ ...request, ...extra }), { status: 400 });
  }
  await assert.rejects(query({ ...request, page: 1, workspaceId: other }), { status: 403 });
  config.provider = "disabled";
  await assert.rejects(query({ ...request, page: 1 }), { message: "pdf_disabled" });
  const list = await query({ op: "files", workspaceId: id });
  assert.ok("items" in list && list.items[0]?.pdf === "disabled");
  assert.equal(reads.length, 0);
  config.provider = "mineru-cloud";
  file.size_bytes = 17 * 1024 * 1024;
  const large = await query({ op: "files", workspaceId: id });
  assert.ok("items" in large && large.items[0]?.pdf === "too_large");
  await assert.rejects(query({ ...request, page: 1 }), { status: 413 });
  file.rel_path = ".hidden.pdf";
  await assert.rejects(query({ ...request, page: 1 }), { status: 404 });
});

test("freshness, concurrent reads and revocation also apply to PDF requests", async () => {
  const { query, ipc, request, file } = pdfFixture();
  const body = { ...request, page: 1 };
  await assert.rejects(query({ ...body, version: "old" }), { status: 409 });
  const original = ipc.readOriginal!;
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const owner = new AbortController();
  ipc.readOriginal = async params => {
    started.resolve();
    await held.promise;
    return original(params);
  };
  const waiting = query(body, owner.signal);
  await started.promise;
  await assert.rejects(query(body), { status: 429 });
  owner.abort();
  held.resolve();
  await assert.rejects(waiting, { message: "knowledge_changed" });
  ipc.readOriginal = async params => {
    if (params.verify_hash) file.content_hash = "new";
    return original(params);
  };
  await assert.rejects(query(body), { message: "document_changed" });
});

test("files and search page by grant, omit hidden paths and never send the query for embedding", async () => {
  const { files, ipc, query, id } = fixture(23);
  files[2]!.rel_path = ".env";
  files[3]!.rel_path = "../../private";
  files[4]!.rel_path = "C:\\Users\\name";
  files[5]!.index_state = "skipped";
  const list = await query({ op: "files", workspaceId: id });
  assert.ok("items" in list && list.next);
  assert.equal(list.items.length, 17);
  assert.equal(list.items.find(r => r.docId === "d_5")!.readable, false);
  const rest = await query({ op: "files", workspaceId: id, cursor: list.next });
  assert.ok("items" in rest && !rest.next);
  assert.equal(rest.items.length, 3);
  const search = ipc.searchIndex;
  ipc.searchIndex = async (params, signal) => {
    assert.equal(params.mode, "lexical");
    assert.equal(params.workspace_id, "one");
    return search(params, signal);
  };
  const page = await query({ op: "search", q: "Example" });
  assert.ok("items" in page && page.next);
  assert.equal(page.items.length, 6);
  await assert.rejects(query({ op: "search", q: "Other", cursor: page.next }), { status: 400 });
  const more = await query({ op: "search", q: "Example", cursor: page.next });
  assert.ok("items" in more);
  assert.equal(more.items.length, 10);
});

test("phone search focuses on late matches in fresh long passages and includes context for short headings", async () => {
  const { query, ipc, evidences } = fixture();
  const first = evidences[0]!;
  const lines = [...Array.from({ length: 24 }, (_, i) => "Repeated table row " + i + " 🌱"), "雨量计校准周期为六个月。"];
  const read = async (end: number, text: string, q: string) => {
    const hit = { ...first, locator: { ...first.locator, end_line: end }, text };
    ipc.searchIndex = async () => ({ hits: [hit] });
    ipc.sliceDocument = async ({ start_line, end_line }) => {
      assert.equal(start_line, 1);
      assert.ok(end_line! <= 120);
      return { evidence: { ...hit, text: lines.slice(0, end_line).join("\n") }, truncated: false };
    };
    const result = await query({ op: "search", q });
    assert.ok("items" in result);
    const piece = result.items[0]!.excerpt!;
    assert.ok(piece.length <= 420 && piece.isWellFormed());
    assert.doesNotMatch(piece, /stale/);
    return piece;
  };
  assert.match(await read(25, "stale ".repeat(120), "雨量计校准周期"), /六个月/);
  lines.splice(0, lines.length, "Harbour timetable", "The last ferry leaves at sunset.");
  assert.match(await read(1, "stale title", "Harbour timetable"), /sunset/);
  const passage = "🌱".repeat(194) + "Packing list for a weekend hike: compass, whistle and drinking water." + "🌱".repeat(280);
  lines.splice(0, lines.length, passage);
  assert.match(await read(1, passage, "weekend hike packing list"), /compass, whistle and drinking water/);
});

test("a document search pins the verified source and returns only fresh slices from this version", async () => {
  const { query, ipc, id, evidences, files } = fixture(2);
  const first = evidences[0]!;
  const req = { op: "search", q: "Example", workspaceId: id, docId: first.doc_id, version: first.content_version };
  const line = (n: number) => ({ ...first, text: "stale search text",
    locator: { ...first.locator, start_line: n, end_line: n } });
  let searches = 0;
  ipc.searchIndex = async params => {
    searches++;
    assert.equal(params.source_path, first.locator.path);
    assert.equal(params.mode, "lexical");
    assert.equal(params.top_k, 3);
    assert.equal(params.max_chunks_per_doc, 3);
    assert.equal(params.workspace_id, "one");
    return { hits: [evidences[1]!, { ...line(11), content_version: "old" }, line(12), line(12), line(20), line(90)] };
  };
  ipc.sliceDocument = async ({ start_line }) => ({
    evidence: { ...line(start_line), text: "Line " + start_line + " " + "x".repeat(500) }, truncated: false,
  });
  for (const malformed of [{ ...req, version: undefined }, { ...req, workspaceId: undefined },
    { ...req, docId: undefined }, { ...req, source_path: "a.md" }]) {
    await assert.rejects(query(malformed), { status: 400 });
  }
  await assert.rejects(query({ ...req, version: "old" }), { status: 409 });
  assert.equal(searches, 0);
  const result = await query(req);
  assert.ok("items" in result && !result.next);
  assert.deepEqual(result.items.map(item => item.excerpt!.slice(0, 7)), ["Line 12", "Line 20", "Line 90"]);
  assert.ok(result.items.every(item => item.docId === first.doc_id && item.excerpt?.length === 420));
  const search = ipc.searchIndex;
  ipc.searchIndex = async params => {
    const hits = await search(params);
    files[0]!.content_hash = first.content_version = "new";
    return hits;
  };
  await assert.rejects(query(req), { status: 409 });
});

test("slices rejoin without losing line breaks or splitting Unicode and detect changed versions", async () => {
  const { query, ipc, id, files, evidences } = fixture();
  const lines = ["a".repeat(8191) + "🌐", ...Array.from({ length: 150 }, (_, i) => String(i + 2))];
  ipc.sliceDocument = async ({ start_line, end_line }) => {
    const e = evidences[0]!;
    return { evidence: { ...e, text: lines.slice(start_line - 1, end_line).join("\n"),
      locator: { ...e.locator, start_line, end_line: Math.min(end_line, lines.length) } },
      total_lines: lines.length, truncated: false };
  };
  const req = { op: "read", workspaceId: id, docId: "d_0" };
  let result = await query(req);
  assert.ok("item" in result && result.next);
  const { item, next } = result;
  let text = result.text;
  assert.ok(text.isWellFormed() && text.length < 8192);
  for (let i = 0; i < 3 && "next" in result && result.next; i++) {
    result = await query({ ...req, cursor: result.next, version: item.version });
    assert.ok("item" in result);
    text += result.text;
  }
  assert.equal(text, lines.join("\n"));
  assert.deepEqual(await query({ ...req, download: true }), { item, text });
  assert.deepEqual(await query({ ...req, ifVersion: item.version }), { item, text: "", unchanged: true });
  files[0]!.content_hash = evidences[0]!.content_version = "blake3:new";
  await assert.rejects(query({ ...req, cursor: next }), { status: 409, message: "document_changed" });
  await assert.rejects(query({ ...req, version: item.version }), { status: 409 });
});

test("removed, frozen, unavailable, or revoked in-flight content never leaves the server", async () => {
  const { query, id, files, ipc, bump } = fixture();
  const req = { op: "read", workspaceId: id, docId: "d_0" };
  await ipc.setWorkspaceActivity!({ workspace_id: "one", auto_update: false });
  assert.ok("item" in await query(req));
  await ipc.setWorkspaceActivity!({ workspace_id: "one", frozen: true });
  await assert.rejects(query(req), { status: 403 });
  await ipc.setWorkspaceActivity!({ workspace_id: "one", frozen: false });
  const read = ipc.sliceDocument;
  ipc.sliceDocument = async params => { const result = await read(params); bump(); return result; };
  await assert.rejects(query(req), { status: 503 });
  ipc.sliceDocument = read;
  await assert.rejects(query(req, AbortSignal.abort()), { status: 403 });
  files.splice(0, 1);
  await assert.rejects(query(req), { status: 404 });
  assert.deepEqual(await query({ op: "search", q: "Example" }), { items: [] });
  ipc.workspaceActivity = undefined;
  await assert.rejects(query(req), { status: 503 });
});

test("transient failures fail closed without telling a phone its offline documents were revoked", async () => {
  const { query, id, ipc } = fixture();
  const search = { op: "search", workspaceId: id, q: "Example" };
  const transient = { status: 503, message: "unavailable" };
  await assert.rejects(query(search, AbortSignal.abort(new DOMException("deadline", "TimeoutError"))), transient);
  const slice = ipc.sliceDocument;
  ipc.sliceDocument = async () => { throw new IpcClientError("IPC_NETWORK_ERROR", "private"); };
  await assert.rejects(query(search), transient);
  ipc.sliceDocument = slice;
  ipc.searchIndex = async () => { throw new IpcClientError("IPC_TIMEOUT", "private"); };
  await assert.rejects(query(search), transient);
  ipc.workspaceActivity = async () => ({ workspaces: [] });
  await assert.rejects(query({ op: "list" }), transient);
});

test("invalid requests and mismatched slice receipts are rejected", async () => {
  const { query, id, evidences } = fixture();
  const req = { op: "read", workspaceId: id, docId: "d_0" };
  for (const bad of [{ ...req, visible_scopes: ["private"] }, { ...req, cursor: "0:1000" },
    { ...req, docId: "/tmp/file" }, { ...req, path: "../other" }, { ...req, download: 1 }, { op: "list", q: "x" },
    { op: "search", q: "a".repeat(257) }, { op: "search", q: "key\0" }, { op: "files" }]) {
    await assert.rejects(query(bad), { status: 400 });
  }
  evidences[0]!.source_type = "profile";
  await assert.rejects(query(req), { status: 404 });
  evidences[0]!.source_type = "code";
  evidences[0]!.locator.path = "other.md";
  await assert.rejects(query(req), { status: 404 });
});
