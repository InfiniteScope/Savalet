import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { buildDocumentOutline, createMockSavaletdClient } from "@savalet/contracts";
import type {
  AnnotationProposalInput, Evidence, RequestContext, SavaletdClient,
} from "@savalet/contracts";
import { PluginHost } from "@savalet/plugin-host";
import { ToolRuntime } from "@savalet/tool-runtime";
import {
  createResearchAgentPlugin, executeApprovedNotePatch, RESEARCH_PATCH_TOOL,
  type ResearchAgentServices,
} from "./index.ts";

const owner: RequestContext = {
  request_id: "request", session_id: "session", message: "", received_at: "2026-12-08T00:00:00Z",
  viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:notes", "blog-public"] },
  location: { kind: "standalone" },
};
const guest: RequestContext = {
  ...owner, viewer: { role: "guest", user_id: "guest", visible_scopes: ["ws:notes", "blog-public"] },
};
const noteArgs = {
  workspace_id: "ws_notes", scope: "ws:notes", rel_path: "note.md",
  target_text: "旧文字", replacement_text: "新文字", reason: "更新结论",
};
const original = "# My note\r\n旧文字\r\n尾行";
const ask = (tools: ToolRuntime, tool_name: string, args: Record<string, unknown>, ctx = owner) =>
  tools.invoke(ctx, { call_id: "call", tool_name, arguments: args });

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "savalet-research-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(
  ipc: SavaletdClient, services: ResearchAgentServices = {}, deployment_mode: "server" | "local" = "local",
) {
  const tools = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: tools, ipc, services: { ...services } });
  host.register(createResearchAgentPlugin({ deployment_mode }));
  assert.equal(await host.enable("research-agent"), true);
  return { host, tools };
}

test("outline and section evidence enforce effective guest scopes and document identity", async () => {
  const outline = buildDocumentOutline({
    doc_id: "doc", file_id: "file", workspace_id: "blog", rel_path: "article.md",
    title: "Research", mime: "text/markdown", visibility: "blog-public", content_hash: "v1",
    text: "# Opening\nContext\n## Field Results\nThe observed data.\n",
  });
  const node = outline.nodes.find((entry) => entry.title.includes("Field Results"))!;
  const evidence: Evidence = {
    evidence_id: "ev_results", doc_id: "doc", source_type: "article", source_id: "file", title: "Research",
    visibility: "blog-public", text: "The observed data.", content_version: "v1",
    locator: { workspace_id: "blog", path: "article.md", start_line: node.start_line, end_line: node.end_line },
  };
  let sliceCount = 0;
  let leakedSlice = false;
  const ipc: SavaletdClient = {
    ...createMockSavaletdClient(),
    async getOutline(params) {
      assert.deepEqual(params.visible_scopes, ["blog-public"]);
      return { outline: params.doc_id === "private"
        ? { ...outline, doc_id: "private", visibility: "ws:notes" }
        : outline };
    },
    async sliceDocument(params) {
      sliceCount++;
      assert.deepEqual(params, {
        visible_scopes: ["blog-public"], doc_id: "doc", start_line: node.start_line, end_line: node.end_line,
      });
      return { evidence: leakedSlice ? { ...evidence, visibility: "ws:notes" } : evidence, truncated: false };
    },
  };
  const { tools, host } = await fixture(ipc);
  assert.equal((await host.dispatchHook("context.assemble", guest)).handlers, 0);
  const notes = await host.dispatchHook("context.assemble", guest, { route: "AGENT_LOOP" });
  assert.equal(notes.handlers, 1);
  assert.equal(notes.notes.length, 1);
  assert.equal((await ask(tools, "research.outline_read", { doc_id: "doc" }, guest)).status, "success");
  assert.equal(sliceCount, 0);
  for (const query of [{ node_id: node.node_id }, { section_query: "FIELD results" }]) {
    const read = await ask(tools, "research.outline_read", { doc_id: "doc", ...query }, guest);
    assert.equal(read.status, "success");
    assert.deepEqual(read.evidence_ids, [evidence.evidence_id]);
    assert.deepEqual(read.content.evidence, evidence);
    assert.equal((read.content.matched_node as { node_id: string }).node_id, node.node_id);
  }
  const hidden = await ask(tools, "research.outline_read", { doc_id: "private", node_id: node.node_id }, guest);
  assert.equal(hidden.status, "denied");
  assert.equal(sliceCount, 2);
  leakedSlice = true;
  assert.equal((await ask(tools, "research.outline_read", { doc_id: "doc", node_id: node.node_id }, guest)).status, "denied");
});

test("annotation proposals derive their source and section from the scoped outline", async () => {
  const outline = buildDocumentOutline({
    doc_id: "doc", file_id: "file", workspace_id: "ws_notes", rel_path: "note.md",
    title: "Note", mime: "text/markdown", visibility: "ws:notes", content_hash: "digest",
    text: "# Findings\nUseful detail\n",
  });
  const ipc = { ...createMockSavaletdClient(), async getOutline() { return { outline }; } };
  const proposals: AnnotationProposalInput[] = [];
  const { tools } = await fixture(ipc, {
    annotations_store(input) {
      proposals.push(input);
      return { annotation_id: "ann_1", status: "draft" } as ReturnType<NonNullable<ResearchAgentServices["annotations_store"]>>;
    },
  });
  const node = outline.nodes[0]!;
  const args = { doc_id: outline.doc_id, node_id: node.node_id, title: "Finding", body: "Add detail" };
  assert.equal((await ask(tools, "research.propose_annotation", args, guest)).status, "denied");
  assert.equal((await ask(tools, "research.propose_annotation", { ...args, status: "active" })).status, "failed");
  assert.equal((await ask(tools, "research.propose_annotation", { ...args, doc_id: "unseen" })).status, "denied");
  assert.deepEqual(proposals, []);
  const proposal = await ask(tools, "research.propose_annotation", args);
  assert.deepEqual(proposal.content, { annotation_id: "ann_1", status: "draft" });
  assert.deepEqual(proposals, [{
    doc_id: "doc", workspace_id: "ws_notes", scope: "ws:notes", rel_path: "note.md",
    source_content_hash: "digest", visibility: "owner-private", source_agent: "research-agent",
    title: "Finding", body: "Add detail",
    anchor_start_line: node.start_line, anchor_end_line: node.end_line, anchor_heading: node.title,
  }]);
});

test("patch requests preview the unique change without touching disk", async (t) => {
  const root = tempDir(t);
  writeFileSync(join(root, noteArgs.rel_path), original);
  const resolve_workspace = () => ({ root, scope: "ws:notes", visibility: "owner-private" });
  const ipc = createMockSavaletdClient();
  const { tools } = await fixture(ipc, { resolve_workspace });
  const pending = await ask(tools, RESEARCH_PATCH_TOOL, noteArgs);
  assert.equal(pending.status, "pending_approval");
  assert.deepEqual(pending.content, {
    ...noteArgs, mode: "patch", reason_code: "APPROVAL_REQUIRED",
    expected_sha256: createHash("sha256").update(original).digest("hex"),
    diff_preview: "--- a/note.md\n+++ b/note.md\n@@ -2,1 +2,1 @@\n-旧文字\r\n+新文字\r\n",
    approval_prompt: "请核对笔记修订差异。确认后会先保留原文件备份。",
  });
  assert.equal((await ask(tools, RESEARCH_PATCH_TOOL, noteArgs, guest)).status, "denied");
  const server = await fixture(ipc, { resolve_workspace }, "server");
  assert.equal((await ask(server.tools, RESEARCH_PATCH_TOOL, noteArgs)).status, "denied");
  assert.equal((await ask(tools, RESEARCH_PATCH_TOOL, { ...noteArgs, target_text: "absent" })).content.reason_code,
    "TARGET_NOT_FOUND");
  assert.equal(readFileSync(join(root, noteArgs.rel_path), "utf8"), original);
  assert.deepEqual(readdirSync(root), ["note.md"]);
});

test("confirmed patches recheck policy, preserve exact original bytes and serialize competing changes", async (t) => {
  const root = tempDir(t);
  const note = join(root, noteArgs.rel_path);
  writeFileSync(note, original);
  const ipc = createMockSavaletdClient();
  const check = t.mock.method(ipc, "checkPath");
  const deps = {
    deployment_mode: "local" as const,
    resolve_workspace: () => ({ root, scope: "ws:notes", visibility: "owner-private" }),
  };
  const patch = (args = noteArgs, confirmed_by = "owner", ctx = owner) =>
    executeApprovedNotePatch(ctx, ipc, { ...args, confirmed_by }, deps);

  assert.equal((await patch(noteArgs, "someone-else")).reason_code, "CONFIRMATION_REQUIRED");
  assert.equal((await patch(noteArgs, "guest", guest)).reason_code, "ACTION_FORBIDDEN");
  for (const rel_path of ["../note.md", "C:\\note.md", ".env", ".env/note.md", "script.exe", "note.txt:foo.md"]) {
    assert.equal((await patch({ ...noteArgs, rel_path })).reason_code, "PATH_FORBIDDEN");
  }
  assert.equal((await patch({ ...noteArgs, scope: "blog-public" })).reason_code, "SCOPE_FORBIDDEN");
  assert.equal((await patch({ ...noteArgs, replacement_text: "x".repeat(9000) })).reason_code, "CONTENT_TOO_LARGE");
  assert.equal(check.mock.callCount(), 0);

  writeFileSync(note, "aaa");
  assert.equal((await patch({ ...noteArgs, target_text: "aa" })).reason_code, "TARGET_AMBIGUOUS");
  assert.deepEqual(readdirSync(root), ["note.md"]);
  writeFileSync(note, original);

  const [first, second] = await Promise.all([patch(), patch()]);
  assert.equal(first.status, "success");
  assert.equal(first.audit.confirmed_by, "owner");
  assert.equal(first.audit.path_check, "allowed");
  assert.equal(first.audit.mode, "patch");
  assert.match(first.backup_path!, /^note\.md\.savalet-bak\.\d+\./);
  assert.deepEqual(readFileSync(join(root, first.backup_path!)), Buffer.from(original));
  assert.equal(readFileSync(note, "utf8"), original.replace(noteArgs.target_text, noteArgs.replacement_text));
  assert.equal(second.reason_code, "TARGET_NOT_FOUND");
  assert.deepEqual(readdirSync(root).sort(), ["note.md", first.backup_path!].sort());
  assert.deepEqual(check.mock.calls.at(-1)?.arguments[0], {
    visible_scopes: owner.viewer.visible_scopes, workspace_id: "ws_notes", rel_path: "note.md", op: "write_note",
  });
});

test("an aborted checkpoint is not attributed to closing the target or a missing source", async t => {
  const root = tempDir(t);
  const note = join(root, noteArgs.rel_path);
  writeFileSync(note, original);
  const result = await executeApprovedNotePatch(owner,createMockSavaletdClient(),
    {...noteArgs,confirmed_by:"owner"},{
      deployment_mode:"local",
      resolve_workspace:()=>({root,scope:"ws:notes",visibility:"owner-private"}),
      before_write() { throw Object.assign(new Error(note),{code:"ENOENT"}); },
    });
  assert.equal(result.status,"failed");
  assert.equal(result.reason_code,"WRITE_FAILED");
  assert.equal(result.error_detail?.stage,"checkpoint");
  assert.ok(!JSON.stringify(result.error_detail).includes(root));
  assert.equal(readFileSync(note,"utf8"),original);
  assert.ok(!readdirSync(root).some(path=>path.includes("savalet-tmp")));
});

test("confirmation rejects a note changed since preview even if the patch anchor is unchanged", async (t) => {
  const root = tempDir(t);
  const note = join(root, noteArgs.rel_path);
  writeFileSync(note, original);
  const ipc = createMockSavaletdClient();
  const deps = {
    deployment_mode: "local" as const,
    resolve_workspace: () => ({ root, scope: "ws:notes", visibility: "owner-private" }),
  };
  const { tools } = await fixture(ipc, deps);
  const { content } = await ask(tools, RESEARCH_PATCH_TOOL, noteArgs);
  assert.equal(typeof content.expected_sha256, "string");
  const args = { ...noteArgs, confirmed_by: "owner", expected_sha256: String(content.expected_sha256) };
  writeFileSync(note, original + "\nextra line");
  const changed = await executeApprovedNotePatch(owner, ipc, args, deps);
  assert.equal(changed.reason_code, "TARGET_CHANGED");
  assert.equal(changed.bytes_written, 0);
  assert.deepEqual(readdirSync(root), ["note.md"]);
  assert.equal(readFileSync(note, "utf8"), original + "\nextra line");

  writeFileSync(note, Buffer.from([0xff, 0]));
  assert.equal((await executeApprovedNotePatch(owner, ipc, args, deps)).reason_code, "TARGET_CHANGED");
  writeFileSync(note, original);
  assert.equal((await executeApprovedNotePatch(owner, ipc, args, deps)).status, "success");
});

test("patch confirmation reports redacted final lstat and atomic rename errors", async (t) => {
  const root = realpathSync.native(tempDir(t));
  const note = join(root, noteArgs.rel_path);
  writeFileSync(note, original);
  const ipc = createMockSavaletdClient();
  const deps = {
    deployment_mode: "local" as const,
    resolve_workspace: () => ({ root, scope: "ws:notes", visibility: "owner-private" }),
  };
  const originalLstat = fs.lstatSync;
  let noteStats = 0;
  const lstat = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof originalLstat>) => {
    if (args[0] === note && ++noteStats === 2) {
      throw Object.assign(new Error(note), { syscall: "lstat", code: "EACCES", path: note });
    }
    return originalLstat(...args);
  });
  syncBuiltinESMExports();
  const confirm = () => executeApprovedNotePatch(owner, ipc, { ...noteArgs, confirmed_by: "owner" }, deps);
  try {
    const deniedByOS = await confirm();
    assert.equal(deniedByOS.status, "failed");
    assert.deepEqual(deniedByOS.error_detail, {
      stage: "target_lstat", syscall: "lstat", code: "EACCES", message: "Filesystem operation failed (EACCES)",
    });
  } finally {
    lstat.mock.restore();
    syncBuiltinESMExports();
  }

  const rename = t.mock.method(fs, "renameSync", (source, dest) => {
    throw Object.assign(new Error(`${source} -> ${dest}`), { syscall: "rename", code: "EBUSY", path: source, dest });
  });
  syncBuiltinESMExports();
  try {
    const failed = await confirm();
    assert.equal(failed.reason_code, "WRITE_FAILED");
    assert.deepEqual(failed.error_detail, {
      stage: "rename", syscall: "rename", code: "EBUSY", message: "Filesystem operation failed (EBUSY)",
    });
    assert.ok(failed.backup_path);
    assert.deepEqual(readdirSync(root).sort(), ["note.md", failed.backup_path].sort());
    assert.equal(readFileSync(note, "utf8"), original);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
});

test("patches reject redirected paths, symlink components and oversized notes", async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t);
  writeFileSync(join(outside, "note.md"), original);
  symlinkSync(outside, join(root, "link"), "junction");
  const ipc = createMockSavaletdClient();
  const deps = {
    deployment_mode: "local" as const,
    resolve_workspace: () => ({ root, scope: "ws:notes", visibility: "owner-private" }),
  };
  const { tools } = await fixture(ipc, deps);
  const linked = { ...noteArgs, rel_path: "link/note.md" };
  assert.equal((await ask(tools, RESEARCH_PATCH_TOOL, linked)).content.reason_code, "PATH_FORBIDDEN");
  async function confirm(args = noteArgs, client = ipc) {
    return executeApprovedNotePatch(owner, client, { ...args, confirmed_by: "owner" }, deps);
  }
  assert.equal((await confirm(linked)).reason_code, "PATH_FORBIDDEN");
  const redirect = {
    ...ipc, async checkPath() {
      return { allowed: true, reason_code: "ALLOWED" as const, resolved_rel_path: "../note.md" };
    },
  };
  assert.equal((await confirm(noteArgs, redirect)).reason_code, "PATH_FORBIDDEN");
  assert.equal(readFileSync(join(outside, "note.md"), "utf8"), original);
  writeFileSync(join(root, "note.md"), original + "x".repeat(256 * 1024));
  assert.equal((await confirm()).reason_code, "CONTENT_TOO_LARGE");
});

test("source patches preserve backups and reject binaries and secret files", async (t) => {
  const root = tempDir(t);
  const ipc = createMockSavaletdClient();
  const deps = {
    deployment_mode: "local" as const,
    resolve_workspace: () => ({ root, scope: "ws:notes", visibility: "owner-private" }),
  };
  const { tools } = await fixture(ipc, deps);
  for (const [rel_path, source] of [["main.py", 'print("old")\n'], ["hello.TS", 'const label = "old";\n']]) {
    const args = { ...noteArgs, rel_path, target_text: "old", replacement_text: "new" };
    writeFileSync(join(root, rel_path), source);
    assert.equal((await ask(tools, RESEARCH_PATCH_TOOL, args)).status, "pending_approval");
    assert.equal(readFileSync(join(root, rel_path), "utf8"), source);
    const patched = await executeApprovedNotePatch(owner, ipc, { ...args, confirmed_by: "owner" }, deps);
    assert.equal(patched.status, "success");
    assert.ok(patched.backup_path?.startsWith(rel_path + ".savalet-bak."));
    assert.equal(readFileSync(join(root, patched.backup_path!), "utf8"), source);
    assert.equal(readFileSync(join(root, rel_path), "utf8"), source.replace("old", "new"));
  }
  for (const rel_path of ["run.exe", "credentials.json", "secrets.yaml", ".env", ".envrc.ts", "private.key"]) {
    const args = { ...noteArgs, rel_path };
    writeFileSync(join(root, rel_path), original);
    assert.equal((await ask(tools, RESEARCH_PATCH_TOOL, args)).content.reason_code, "PATH_FORBIDDEN", rel_path);
    const denied = await executeApprovedNotePatch(owner, ipc, { ...args, confirmed_by: "owner" }, deps);
    assert.equal(denied.reason_code, "PATH_FORBIDDEN", rel_path);
    assert.equal(readFileSync(join(root, rel_path), "utf8"), original);
  }
});

test("LF model patches round-trip CRLF source without broadening the unique match", async t => {
  const root = tempDir(t);
  const ipc = createMockSavaletdClient();
  const deps = { deployment_mode: "local" as const,
    resolve_workspace: () => ({ root, scope: "ws:notes", visibility:"owner-private" }) };
  const args = { ...noteArgs, rel_path: "demo.py", target_text: "def f():\n    return 1",
    replacement_text: "def f():\n    return 2", confirmed_by: "owner" };
  const source = "# header\r\ndef f():\r\n    return 1\r\n";
  const dest = join(root, args.rel_path);
  writeFileSync(dest,source + source);
  assert.equal((await executeApprovedNotePatch(owner,ipc,args,deps)).reason_code,"TARGET_AMBIGUOUS");
  assert.equal(readFileSync(dest,"utf8"),source+source);
  writeFileSync(dest,source);
  const result = await executeApprovedNotePatch(owner,ipc,args,deps);
  assert.equal(result.status,"success");
  assert.equal(readFileSync(dest,"utf8"),source.replace("return 1","return 2"));
  assert.equal(readFileSync(join(root,result.backup_path!),"utf8"),source);
});
