import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMockSavaletdClient } from "@savalet/contracts";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { createAttachmentStore, formatAttachmentsForPrompt, projectPdfAttachments } from "./attachments.ts";
import { normalizeAppConfig } from "./config.ts";
import { inspectPdfPage, readNativePdf } from "./pdf-reader.ts";
import { createSavaletServer } from "./server.ts";

const config = { ...normalizeAppConfig({}).document_parser, provider: "mineru-cloud" as const };
const target = { protocol: "openai" as const, baseUrl: "https://example.invalid/v1", model: "verified", capabilities: { vision: true } };

// Includes a vector figure, a different number with the same prefix, and a
// page without a text layer. Every character here is synthetic.
function paper() {
  const streams = [
    "BT /F1 14 Tf 40 660 Td (Figure 40: Unrelated plot) Tj 0 -80 Td (As seen in Fig. 4, the peaks coincide.) Tj ET",
    "0.2 0.6 0.5 rg 40 480 360 160 re f BT /F1 14 Tf 40 450 Td (Figure 4: Green panel) Tj ET",
    "BT /F1 14 Tf 40 600 Td (Figure 4 shows the response after cooling.) Tj ET",
    "0 0.4 0.5 rg 40 480 360 160 re f",
  ];
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 4 /Kids [4 0 R 6 0 R 8 0 R 10 0 R] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  for (const stream of streams) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 700] /Contents ${objects.length + 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let file = "%PDF-1.4\n", xref = "0000000000 65535 f \n";
  objects.forEach((body, i) => {
    xref += String(file.length).padStart(10, "0") + " 00000 n \n";
    file += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  return Buffer.from(file + `xref\n0 ${objects.length + 1}\n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF\n`);
}

test("native lines, physical pages, full page graphics and figure references stay aligned", async () => {
  const bytes = paper();
  const native = await readNativePdf(bytes, config);
  assert.equal(native.page_count, 4);
  const preview = await readNativePdf(bytes, config, 12);
  assert.equal(preview.page_count, 4);
  assert.doesNotMatch(preview.text, /Green panel/);
  assert.match(native.text, /## Page 2\nFigure 4: Green panel/);
  const line = native.text.split("\n").findIndex(t => t.includes("Green panel")) + 1;
  assert.equal((await inspectPdfPage(bytes, config, { line }, { render: false })).page, 2);
  const result = await inspectPdfPage(bytes, config, { figure: "4" });
  assert.equal(result.page, 2);
  assert.deepEqual(result.mentions.map(p => p.page), [1, 3]);
  assert.equal(result.caption?.text, "Figure 4: Green panel");
  assert.equal(result.caption?.box.x, 0.08);
  assert.ok(result.caption.box.y > 0.3 && result.caption.box.y < 0.4);
  const image = Buffer.from(result.image!.data, "base64");
  assert.equal(image.readUInt32BE(16), 1500);
  assert.equal(image.readUInt32BE(20), 2100);
  const scanned = await inspectPdfPage(bytes, config, { page: 4 });
  assert.deepEqual(scanned.paragraphs, []);
  assert.ok(scanned.image?.data && scanned.ocr === undefined);
  for (const query of [{ page: 0 }, { page: 3, figure: "4" }, { figure: "8" }, { page: 5 }, { line: 999 }]) {
    await assert.rejects(inspectPdfPage(bytes, config, query), RangeError);
  }
  await assert.rejects(readNativePdf(bytes, { ...config, provider: "disabled" }));
});

test("PDF selection survives text clipping, never grants vision from prose, expires and rejects stale recipients", async () => {
  let now = 1000;
  const store = createAttachmentStore({ parser_config: config, max_text_chars: 12, now: () => now, ttl_ms: 400 });
  const result = await store.upload({ file_name: "paper.pdf", bytes: paper() });
  assert.ok(result.ok);
  const id = result.attachment.attachment_id;
  assert.equal(result.attachment.pdf_pages, 4);
  assert.doesNotMatch(JSON.stringify(store.list()), /Green panel|pdf_bytes/);
  const files = store.getMany([id]);
  const text = await projectPdfAttachments(files, config, "请判断图4。", undefined, target);
  assert.ok(!text[0]?.image && !text[0]?.pdf_bytes);
  assert.match(formatAttachmentsForPrompt(text), /Green panel/);
  assert.match(formatAttachmentsForPrompt(text), /peaks coincide/);
  const multiple = formatAttachmentsForPrompt([...Array(4).fill({ ...text[0], text: "x".repeat(10000) }), ...text]);
  assert.match(multiple.slice(0, 12000), /Green panel/);
  const selection = [{ attachment_id: id, page: 2, figure: "4",
    vision: { protocol: target.protocol, base_url: target.baseUrl, model: target.model } }];
  const vision = await projectPdfAttachments(files, config, "Read", selection, target);
  assert.ok(vision[0]?.image?.data);
  assert.match(formatAttachmentsForPrompt(vision), /Green panel/);
  assert.doesNotMatch(formatAttachmentsForPrompt(vision), /iVBOR/);
  assert.equal(store.getMany([id])[0]?.image, undefined);
  for (const other of [null, { ...target, model: "changed" }, { ...target, baseUrl: "https://other.invalid" },
    { ...target, capabilities: { vision: false } }]) {
    await assert.rejects(projectPdfAttachments(files, config, "Read", selection, other), /PDF_TARGET_CHANGED/);
  }
  await assert.rejects(projectPdfAttachments(files, config, "Read", [...selection, ...selection], target), RangeError);
  await assert.rejects(projectPdfAttachments(files, config, "Read", [{ ...selection[0], page: 1 }], target), RangeError);
  now = 1400;
  assert.equal(store.getMany([id]).length, 0);
});

test("idle expiry releases cached attachments without a subsequent store call", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1000;
  const store = createAttachmentStore({ parser_config: config, now: () => now, ttl_ms: 400 });
  const image = { file_name: "sample.png", bytes: Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex") };
  const first = await store.upload(image);
  assert.ok(first.ok);
  now += 100;
  t.mock.timers.tick(100);
  const second = await store.upload(image);
  assert.ok(second.ok);
  now += 300;
  t.mock.timers.tick(300);
  // Rewind the store's clock: a lazy sweep on list() would retain both items.
  now = 1101;
  assert.deepEqual(store.list().map(item => item.attachment_id), [second.attachment.attachment_id]);
  now = 1500;
  t.mock.timers.tick(100);
  now = 1101;
  assert.deepEqual(store.list(), []);
});

test("workspace attachment summaries never disclose the original or its path after access changes", async () => {
  const store = createAttachmentStore({ parser_config: config });
  const source = { workspace_id: "ws_private", doc_id: "doc_hidden", content_hash: "version123" };
  const input = { file_name: "confidential.pdf", mime: "application/pdf", workspace_source: source };
  const result = await store.upload({ ...input, bytes: paper() });
  assert.ok(result.ok);
  assert.equal(result.attachment.preview, "");
  assert.equal(result.attachment.file_name, input.file_name);
  assert.doesNotMatch(JSON.stringify(result.attachment), /workspace_source|Green panel|version123|pdf_bytes/);
  const [stored] = store.getMany([result.attachment.attachment_id]);
  assert.deepEqual(stored?.workspace_source, source);
  assert.equal(stored?.preview, "");
  assert.match(stored!.text, /Green panel/);
  const rows = store.list();
  assert.equal(rows[0]?.size_bytes, paper().length);
  assert.doesNotMatch(JSON.stringify(rows), /confidential|ws_private|doc_hidden|version123|Green panel|peaks|pdf_bytes/);
  const disguised = await store.upload({ ...input, bytes: Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex") });
  assert.equal(disguised.ok, false);
});

test("PDF page HTTP requests require ownership and a live attachment, with one-turn citation metadata", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pdf-"));
  const env = { SAVALET_OWNER_TOKEN: "synthetic-owner", SAVALET_HOME: cwd };
  const server = await createSavaletServer({
    cwd, config: normalizeAppConfig({ deployment: { mode: "server" }, local_admin: { enabled: true, allow_loopback_without_token: false },
      workspaces: [], storage: { data_dir: cwd, sqlite_path: join(cwd, "db.sqlite") } }, env), env,
    config_path: null, agent_home_dir: cwd, ipc: createMockSavaletdClient({}),
    handler: async ctx => {
      assert.match(ctx.session_window?.attachments_context ?? "", /Green panel/);
      return { text: "OK", route: "LOCAL_RAG", evidence_ids: [], warnings: [], content_version: "v1",
        usage: { model_calls: 0, model_tier: "fast", input_tokens: 0, output_tokens: 0, cached_tokens: 0, latency_ms: 0 } };
    },
  });
  t.after(async () => server.close());
  await server.listen(0, "127.0.0.1");
  const headers = { authorization: "Bearer synthetic-owner", "content-type": "application/json" };
  const post = (path: string, body: unknown) => fetch(server.url + path, { headers, method: "POST", body: JSON.stringify(body) });
  const path = "/api/admin/attachments";
  const upload = await post(path, { file_name: "paper.pdf", content_base64: paper().toString("base64") });
  assert.equal(upload.status, 201);
  const id = (await upload.json()).attachment.attachment_id;
  const endpoint = server.url + path + "/" + id + "/pdf";
  assert.equal((await fetch(endpoint + "?page=2")).status, 403);
  const page = await fetch(endpoint + "?figure=4", { headers });
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal((await page.json()).page, 2);
  assert.equal((await fetch(endpoint + "?page=4&figure=4", { headers })).status, 422);
  const chat = await post("/api/chat", { message: "Explain Fig. 4", attachment_ids: [id] });
  assert.equal(chat.status, 200);
  assert.equal((await chat.json()).pdf_sources[0].page, 2);
  await fetch(server.url + path + "/" + id, { method: "DELETE", headers });
  assert.equal((await fetch(endpoint + "?page=2", { headers })).status, 404);
});

test("workspace PDF authorization is checked again on attach, on scope change and after revocation", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pdf-workspace-"));
  const env = { SAVALET_OWNER_TOKEN: "synthetic-pdf", SAVALET_HOME: cwd, PDF_FIXTURE_KEY: "synthetic" };
  const workspaces = ["first", "other"].map(id => ({
    id, name: id, path: join(cwd, id), visibility: "ws:shared", default_depth: "catalog-only", allow_owner_write: false,
  }));
  const bytes = paper();
  const ipc = createMockSavaletdClient({});
  let revoked = false;
  let requests = 0;
  let onVerify: (() => Promise<void>) | undefined;
  const llm = new MockLlmGateway();
  let beforeSend: () => Promise<void> = async () => { revoked = true; };
  let sendFirst = false;
  ipc.readOriginal = async params => {
    if (revoked || params.workspace_id !== "first" || params.doc_id !== "d1" ||
        !params.visible_scopes.includes("ws:shared")) throw new Error("unavailable");
    if (params.verify_hash && onVerify) await onVerify();
    return {
      file: { workspace_id: "first", visibility: "ws:shared", doc_id: "d1", file_id: "f1",
        rel_path: "paper.pdf", content_hash: "blake3:v1", mime: "application/pdf", size_bytes: bytes.length,
        processing_depth: "catalog-only", index_state: "skipped", source_updated_at: null, indexed_at: null, error_message: null },
      bytes_base64: params.verify_hash ? null : bytes.toString("base64"),
    };
  };
  const server = await createSavaletServer({
    cwd, config: normalizeAppConfig({ deployment: { mode: "local" }, local_admin: { enabled: true, allow_loopback_without_token: false },
      llm: { api_key_env: "PDF_FIXTURE_KEY", base_url: "http://127.0.0.1:1/v1", fast_model: "vision", main_model: "vision" },
      workspaces, storage: { data_dir: cwd, sqlite_path: join(cwd, "db.sqlite") } }, env), env,
    config_path: null, agent_home_dir: cwd, ipc, llm, handler: async (ctx, deps) => {
      requests++;
      const send = () => deps.llm!.generate({
        stable_prefix: [], dynamic_suffix: [ctx.session_window!.attachments_context!],
      }, { model_tier: "fast", max_steps: 4, max_input_tokens: 8000, max_output_tokens: 1000, timeout_ms: 1000 },
      { images: deps.images });
      if (sendFirst) await send();
      await beforeSend();
      // A retry or an orchestrator fallback must never turn a denial into success.
      await send().catch(() => undefined);
      await send().catch(() => undefined);
      return { text: "fallback", route: "LOCAL_RAG", evidence_ids: [], warnings: [], content_version: "v1",
        usage: { model_calls: 0, model_tier: "fast", input_tokens: 0, output_tokens: 0, cached_tokens: 0, latency_ms: 0 } };
    },
  });
  t.after(async () => server.close());
  await server.listen(0, "127.0.0.1");
  const headers = { authorization: "Bearer synthetic-pdf", "content-type": "application/json", origin: server.url };
  const post = (path: string, body: unknown) => fetch(server.url + path, { headers, method: "POST", body: JSON.stringify(body) });
  const endpoint = "/api/admin/workspace-pdf";
  const url = server.url + endpoint + "?workspace_id=first&doc_id=d1&figure=4";
  assert.equal((await fetch(url)).status, 403);
  const view = await fetch(url, { headers });
  assert.equal(view.status, 200);
  const { content_hash, page } = await view.json();
  assert.equal(page, 2);
  const target = { workspace_id: "first", doc_id: "d1", content_hash };
  assert.equal((await post(endpoint, { ...target, content_hash: "stale" })).status, 409);
  const upload = await post(endpoint, target);
  assert.equal(upload.status, 201);
  const id = (await upload.json()).attachment.attachment_id;
  const message = { message: "Explain Fig. 4", attachment_ids: [id] };
  assert.equal((await post("/api/chat", { ...message, workspace_id: "other" })).status, 409);
  revoked = true;
  assert.equal((await post("/api/chat", message)).status, 409);
  assert.equal((await fetch(url, { headers })).status, 404);
  assert.equal(requests, 0);
  const visual = { ...message, workspace_id: "first", pdf_selections: [{ attachment_id: id, page: 2,
    vision: { model: "vision", protocol: "openai", base_url: "http://127.0.0.1:1/v1" } }] };
  const expectDenied = async (body: unknown, status: number, error: string) => {
    revoked = false;
    const response = await post("/api/chat", body);
    assert.deepEqual([response.status, (await response.json()).error], [status, error]);
  };
  await expectDenied(message, 409, "ORIGINAL_CHANGED");
  await expectDenied(visual, 409, "ORIGINAL_CHANGED");
  assert.equal(llm.callCount, 0);
  sendFirst = true;
  await expectDenied(visual, 409, "ORIGINAL_CHANGED");
  assert.equal(llm.callCount, 1);
  assert.ok(llm.calls[0]?.options.images?.[0]?.data);
  sendFirst = false;
  revoked = false;
  const login = async () => {
    const response = await post("/api/auth/login", { token: env.SAVALET_OWNER_TOKEN });
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    const session = { origin: server.url, "content-type": "application/json", cookie };
    const logout = async () => {
      const result = await fetch(server.url + "/api/auth/logout", { headers: session, method: "POST" });
      assert.equal(result.status, 200);
    };
    return { session, logout };
  };
  const chatLogin = await login();
  beforeSend = chatLogin.logout;
  const afterLogout = await fetch(server.url + "/api/chat", {
    headers: chatLogin.session, method: "POST", body: JSON.stringify(visual),
  });
  assert.equal(afterLogout.status, 403);
  assert.equal((await afterLogout.json()).error, "PDF_SESSION_REQUIRED");
  const viewLogin = await login();
  let verifications = 0;
  onVerify = async () => { if (++verifications === 2) await viewLogin.logout(); };
  const preview = await fetch(server.url + "/api/admin/attachments/" + id + "/pdf?page=2", { headers: viewLogin.session });
  onVerify = undefined;
  assert.equal(verifications, 2);
  assert.equal(preview.status, 403);
  assert.doesNotMatch(await preview.text(), /Green panel|iVBOR/);
  beforeSend = async () => {
    const changed = await fetch(server.url + "/api/admin/models/llm/llm_env_vision", {
      method: "PATCH", headers, body: JSON.stringify({ capabilities: { vision: false } }),
    });
    assert.equal(changed.status, 200);
  };
  await expectDenied(visual, 409, "PDF_TARGET_CHANGED");
  beforeSend = async () => {
    const removed = await fetch(server.url + "/api/admin/attachments/" + id, { method: "DELETE", headers });
    assert.ok(removed.ok);
  };
  await expectDenied(message, 400, "ATTACHMENT_UNAVAILABLE");
  assert.equal(llm.callCount, 1);
  assert.equal(requests, 6);
});
