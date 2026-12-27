import assert from "node:assert/strict";
import fs, { linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import test from "node:test";
import type {
  RequestContext,
  SavaletdClient,
  SecurityCheckPathParams,
} from "@savalet/contracts";
import { createMockSavaletdClient } from "@savalet/contracts";
import { PluginHost } from "@savalet/plugin-host";
import { ToolRuntime } from "@savalet/tool-runtime";
import {
  LOCAL_NOTES_TOOL_NAME,
  correctedOfficeSource,
  createLocalNotesPlugin,
  executeApprovedNoteWrite,
  localNotesManifest,
  parseLocalNoteWriteMode,
  type LocalNoteAuditEntry,
  type LocalNotesWriteParams,
} from "./index.ts";

function ownerCtx(scopes: string[] = ["ws:notes"]): RequestContext {
  return {
    request_id: "req_notes_1",
    session_id: "ses_notes_1",
    message: "把总结记到笔记里",
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "owner", user_id: "owner", visible_scopes: scopes },
    location: { kind: "local", workspace_id: "ws_notes" },
  };
}

function guestCtx(): RequestContext {
  return {
    request_id: "req_notes_guest",
    session_id: "ses_notes_guest",
    message: "帮我写笔记",
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "guest", user_id: "anon", visible_scopes: ["blog-public"] },
    location: { kind: "web", page_url: "https://infinitescope.site/blog" },
  };
}

function makeIpc() {
  const calls: SecurityCheckPathParams[] = [];
  const base = createMockSavaletdClient();
  const ipc: SavaletdClient = {
    ...base,
    async checkPath(params) {
      calls.push(params);
      return base.checkPath(params);
    },
  };
  return { ipc, calls };
}

function makeTempRoot(): string {
  return mkdtempSync(join(tmpdir(), "savalet-notes-"));
}

function baseParams(overrides: Partial<LocalNotesWriteParams> = {}): LocalNotesWriteParams {
  return {
    workspace_id: "ws_notes",
    scope: "ws:notes",
    rel_path: "notes/tarjan-review.md",
    content: "# Tarjan 复盘\n\n- dfn/low\n",
    mode: "create",
    confirmed_by: "owner",
    confirmed_at: "2026-11-18T10:01:00Z",
    ...overrides,
  };
}

test("local note mode accepts only create, append, and an omitted value", () => {
  assert.equal(parseLocalNoteWriteMode(undefined), "create");
  assert.equal(parseLocalNoteWriteMode("create"), "create");
  assert.equal(parseLocalNoteWriteMode("append"), "append");
  for (const mode of [null, "", "Append", "correct_generated", 1, [], {}]) {
    assert.equal(parseLocalNoteWriteMode(mode), null);
  }
});

test("note writes report redacted errors for component checks, final lstat, and mkdir", async (t) => {
  const root = realpathSync.native(makeTempRoot());
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { ipc } = makeIpc();
  const target = join(root, "note.md");
  const parent = join(root, "notes");
  const originalLstat = fs.lstatSync;
  const originalMkdir = fs.mkdirSync;
  for (const [stage, syscall, code, path] of [
    ["path_components", "lstat", "EACCES", parent],
    ["target_lstat", "lstat", "EACCES", target],
    ["parent_mkdir", "mkdir", "EBUSY", parent],
  ] as const) {
    const ioError = Object.assign(new Error(`${syscall} blocked: '${path}'`), { code, syscall, errno: -1, path });
    const lstat = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof originalLstat>) => {
      if (syscall === "lstat" && args[0] === path) throw ioError;
      return originalLstat(...args);
    });
    const mkdir = t.mock.method(fs, "mkdirSync", (...args: Parameters<typeof originalMkdir>) => {
      if (syscall === "mkdir" && args[0] === path) throw ioError;
      return originalMkdir(...args);
    });
    syncBuiltinESMExports();
    try {
      const rel_path = path === target ? "note.md" : "notes/note.md";
      const result = await executeApprovedNoteWrite(ownerCtx(), ipc, baseParams({ rel_path }), { workspace_root: root });
      assert.equal(result.status, "failed");
      assert.equal(result.reason_code, "WRITE_FAILED");
      assert.deepEqual(result.error_detail, { stage, syscall, code, errno: -1, message: `Filesystem operation failed (${code})` });
      assert.ok(!JSON.stringify(result).includes(root));
      assert.equal(result.audit.reason_code, result.reason_code);
    } finally {
      lstat.mock.restore();
      mkdir.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test("create retries transient mkdir/open only after fresh path checks and audits once", async (t) => {
  const root = realpathSync.native(makeTempRoot());
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { ipc, calls } = makeIpc();
  const audit: LocalNoteAuditEntry[] = [];
  const mkdir = fs.mkdirSync;
  const open = fs.openSync;
  const busy = (syscall: string) => Object.assign(new Error("blocked"), {
    code: process.platform === "win32" ? "EPERM" : "EBUSY", syscall,
  });
  let creates = 0;
  let opens = 0;
  const m = t.mock.method(fs, "mkdirSync", (...args: Parameters<typeof mkdir>) => {
    if (++creates === 1) throw busy("mkdir");
    return mkdir(...args);
  });
  const o = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (args[1] === "wx" && ++opens === 1) throw busy("open");
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    const input = baseParams({ rel_path: "demo/index.html", content: "验证" });
    const deps = { workspace_root: root, audit: (entry: LocalNoteAuditEntry) => audit.push(entry) };
    const result = await executeApprovedNoteWrite(ownerCtx(), ipc, input, deps);
    assert.equal(result.status, "success");
    assert.equal(readFileSync(join(root, input.rel_path), "utf8"), input.content);
    assert.equal(calls.length, 3);
    assert.equal(audit.length, 1);
    opens = 0;
    const blocked = await executeApprovedNoteWrite(ownerCtx(), ipc, { ...input, rel_path: "other.html" },
      { ...deps, still_enabled: () => opens === 0 });
    assert.equal(blocked.reason_code, "ACTION_FORBIDDEN");
    assert.equal(fs.existsSync(join(root, "other.html")), false);
  } finally {
    m.mock.restore();
    o.mock.restore();
    syncBuiltinESMExports();
  }
});

test("checkpoint failures are separate from opening or appending a file and are never retried", async t => {
  const root = realpathSync.native(makeTempRoot());
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const {ipc} = makeIpc();
  const target = join(root,"note.md");
  for (const mode of ["create","append"] as const) {
    if (mode === "append") writeFileSync(target,"existing");
    let count = 0;
    const result = await executeApprovedNoteWrite(ownerCtx(),ipc,baseParams({rel_path:"note.md",mode}),{
      workspace_root:root,
      before_write() { count++; throw Object.assign(new Error(target),{code:"EBUSY"}); },
    });
    assert.equal(count,1);
    assert.equal(result.status,"failed");
    assert.equal(result.error_detail?.stage,"checkpoint");
    assert.ok(!JSON.stringify(result.error_detail).includes(root));
    if (mode === "append") assert.equal(readFileSync(target,"utf8"),"existing");
    else assert.equal(fs.existsSync(target),false);
  }
});

test("append rejects large and multiply linked files and reports an uncertain write", async (t) => {
  const root = realpathSync.native(makeTempRoot());
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "note.md");
  const { ipc } = makeIpc();
  const append = () => executeApprovedNoteWrite(ownerCtx(), ipc, baseParams({
    rel_path: "note.md", content: "add", mode: "append",
  }), { workspace_root: toNamespacedPath(root) });
  writeFileSync(target, "existing");
  truncateSync(target, 8 * 1024 * 1024 + 1);
  assert.equal((await append()).reason_code, "PATH_FORBIDDEN");
  assert.equal(fs.statSync(target).size, 8 * 1024 * 1024 + 1);

  writeFileSync(target, "existing");
  linkSync(target, join(root, "alias.md"));
  assert.equal((await append()).reason_code, "PATH_FORBIDDEN");
  assert.equal(readFileSync(target, "utf8"), "existing");
  fs.unlinkSync(join(root, "alias.md"));

  const write = t.mock.method(fs, "writeFileSync", () => {
    throw Object.assign(new Error(target), { code: "ENOSPC", syscall: "write" });
  });
  syncBuiltinESMExports();
  try {
    const result = await append();
    assert.equal(result.status, "failed");
    assert.equal(result.error_detail?.stage, "write_or_close");
    assert.equal(result.error_detail?.code, "ENOSPC");
    assert.ok(!JSON.stringify(result.error_detail).includes(root));
  } finally {
    write.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await append()).status, "success");
  assert.equal(readFileSync(target, "utf8"), "existingadd");
});

test("local-notes manifest only declares the approval-gated note tool", () => {
  assert.equal(localNotesManifest.id, "local-notes");
  assert.deepEqual(localNotesManifest.provides.tools, [LOCAL_NOTES_TOOL_NAME]);
  assert.deepEqual(localNotesManifest.hooks, []);
  assert.deepEqual(localNotesManifest.requires.services, ["ipc_client", "policy_core"]);
});

test("local_notes.write always returns pending_approval and never writes", async () => {
  const root = makeTempRoot();
  try {
    const { ipc, calls } = makeIpc();
    const runtime = new ToolRuntime();
    const host = new PluginHost({ tool_runtime: runtime, ipc });
    host.register(createLocalNotesPlugin());
    assert.equal(await host.enable("local-notes"), true);
    assert.equal(runtime.has(LOCAL_NOTES_TOOL_NAME), true);

    const result = await runtime.invoke(ownerCtx(), {
      call_id: "call_note",
      tool_name: LOCAL_NOTES_TOOL_NAME,
      arguments: {
        workspace_id: "ws_notes",
        scope: "ws:notes",
        rel_path: "notes/pending.md",
        content: "未确认内容",
      },
    });
    assert.equal(result.status, "pending_approval");
    assert.equal(result.content.reason_code, "APPROVAL_REQUIRED");
    assert.match(String(result.content.approval_prompt), /notes\/pending\.md/);
    assert.equal(calls.length, 0);
    assert.throws(() => readFileSync(join(root, "notes/pending.md")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("guest cannot use local_notes.write", async () => {
  const { ipc } = makeIpc();
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime, ipc });
  host.register(createLocalNotesPlugin());
  await host.enable("local-notes");

  const result = await runtime.invoke(guestCtx(), {
    call_id: "call_note_guest",
    tool_name: LOCAL_NOTES_TOOL_NAME,
    arguments: {
      workspace_id: "ws_notes",
      scope: "ws:notes",
      rel_path: "notes/pending.md",
      content: "guest",
    },
  });
  assert.equal(result.status, "denied");
  assert.equal(result.content.reason_code, "ACTION_FORBIDDEN");
});

test("local_notes.write infers workspace scope and still checks the exact target in policy", async () => {
  const { ipc, calls } = makeIpc();
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime, ipc });
  const plugin = createLocalNotesPlugin({
    resolve_workspace_scope: (workspaceId) => workspaceId === "ws_notes" ? "ws:notes" : undefined,
  });
  host.register(plugin);
  await host.enable("local-notes");

  const descriptor = runtime.listTools().find(({ name }) => name === LOCAL_NOTES_TOOL_NAME);
  assert.deepEqual(descriptor?.parameters.required, ["workspace_id", "rel_path", "content"]);
  const args = { workspace_id: "ws_notes", rel_path: "notes/demo.md", content: "draft" };
  const invoke = (ctx: RequestContext, overrides: Record<string, unknown> = {}) => runtime.invoke(ctx, {
    call_id: "call_note_scope",
    tool_name: LOCAL_NOTES_TOOL_NAME,
    arguments: { ...args, ...overrides },
  });
  const owner = ownerCtx(["ws:notes", "ws:other", "blog-public"]);
  for (const scopeArgs of [{}, { scope: "" }, { scope: "ws:notes" }]) {
    const result = await invoke(owner, scopeArgs);
    assert.equal(result.status, "pending_approval");
    assert.equal(result.content.reason_code, "APPROVAL_REQUIRED");
  }

  for (const overrides of [
    { scope: "ws:outside" },
    { scope: "ws:other" },
    { workspace_id: "ws_unknown" },
    { workspace_id: "ws_read_only", scope: "ws:notes" },
    { workspace_id: "ws_public", scope: "blog-public" },
  ]) {
    const result = await invoke(owner, overrides);
    assert.equal(result.status, "denied");
    assert.equal(result.content.reason_code, "SCOPE_FORBIDDEN");
  }
  const narrowed = await invoke(ownerCtx(["ws:other"]));
  assert.equal(narrowed.status, "denied");
  assert.equal(narrowed.content.reason_code, "SCOPE_FORBIDDEN");
  const guest = await invoke(guestCtx());
  assert.equal(guest.status, "denied");
  assert.equal(guest.content.reason_code, "ACTION_FORBIDDEN");
  const invalid = await invoke(owner, { scope: 42 });
  assert.equal(invalid.status, "failed");
  assert.equal(invalid.content.reason_code, "INVALID_ARGUMENTS");
  assert.equal(calls.length, 0);
});

test("local_notes.write keeps scope required without a workspace resolver", async () => {
  const { ipc } = makeIpc();
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime, ipc });
  host.register(createLocalNotesPlugin());
  await host.enable("local-notes");

  const descriptor = runtime.listTools().find(({ name }) => name === LOCAL_NOTES_TOOL_NAME);
  assert.deepEqual(descriptor?.parameters.required, ["workspace_id", "scope", "rel_path", "content"]);
  for (const scope of [undefined, ""]) {
    const result = await runtime.invoke(ownerCtx(), {
      call_id: "call_note_legacy",
      tool_name: LOCAL_NOTES_TOOL_NAME,
      arguments: { workspace_id: "ws_notes", scope, rel_path: "notes/demo.md", content: "draft" },
    });
    assert.equal(result.status, "denied");
    assert.equal(result.content.reason_code, "SCOPE_FORBIDDEN");
  }
});

test("disabling local-notes removes local_notes.write from ToolRuntime", async () => {
  const { ipc } = makeIpc();
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime, ipc });
  host.register(createLocalNotesPlugin());
  await host.enable("local-notes");
  assert.equal(runtime.has(LOCAL_NOTES_TOOL_NAME), true);

  assert.equal(await host.disable("local-notes"), true);
  assert.equal(runtime.has(LOCAL_NOTES_TOOL_NAME), false);
  const result = await runtime.invoke(ownerCtx(), {
    call_id: "call_note_disabled",
    tool_name: LOCAL_NOTES_TOOL_NAME,
    arguments: {
      workspace_id: "ws_notes",
      scope: "ws:notes",
      rel_path: "notes/a.md",
      content: "x",
    },
  });
  assert.equal(result.status, "denied");
});

test("executeApprovedNoteWrite requires the authenticated owner confirmation", async () => {
  const root = makeTempRoot();
  try {
    const { ipc, calls } = makeIpc();
    const audits: LocalNoteAuditEntry[] = [];
    const deps = {
      workspace_root: root,
      audit: (entry: Readonly<LocalNoteAuditEntry>) => audits.push({ ...entry }),
    };

    const missing = await executeApprovedNoteWrite(
      ownerCtx(),
      ipc,
      baseParams({ confirmed_by: "" }),
      deps,
    );
    assert.equal(missing.status, "denied");
    assert.equal(missing.reason_code, "CONFIRMATION_REQUIRED");

    const forged = await executeApprovedNoteWrite(
      ownerCtx(),
      ipc,
      baseParams({ confirmed_by: "somebody-else" }),
      deps,
    );
    assert.equal(forged.status, "denied");
    assert.equal(forged.reason_code, "CONFIRMATION_REQUIRED");

    const guest = await executeApprovedNoteWrite(guestCtx(), ipc, baseParams(), deps);
    assert.equal(guest.status, "denied");
    assert.equal(guest.reason_code, "ACTION_FORBIDDEN");
    assert.equal(calls.length, 0);
    assert.equal(audits.length, 3);
    assert.ok(audits.every((entry) => entry.allowed === false));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeApprovedNoteWrite forbids blog-public and out-of-scope targets", async () => {
  const root = makeTempRoot();
  try {
    const { ipc, calls } = makeIpc();
    const deps = { workspace_root: root };

    const blogScope = await executeApprovedNoteWrite(
      ownerCtx(["blog-public", "ws:notes"]),
      ipc,
      baseParams({ scope: "blog-public" }),
      deps,
    );
    assert.equal(blogScope.status, "denied");
    assert.equal(blogScope.reason_code, "SCOPE_FORBIDDEN");

    const blogWorkspace = await executeApprovedNoteWrite(
      ownerCtx(),
      ipc,
      baseParams({ workspace_id: "ws_blog_public" }),
      deps,
    );
    assert.equal(blogWorkspace.status, "denied");
    assert.equal(blogWorkspace.reason_code, "SCOPE_FORBIDDEN");

    const otherScope = await executeApprovedNoteWrite(
      ownerCtx(),
      ipc,
      baseParams({ scope: "ws:other" }),
      deps,
    );
    assert.equal(otherScope.status, "denied");
    assert.equal(otherScope.reason_code, "SCOPE_FORBIDDEN");

    const globalScope = await executeApprovedNoteWrite(
      ownerCtx(),
      ipc,
      baseParams({ scope: "global" }),
      deps,
    );
    assert.equal(globalScope.status, "denied");
    assert.equal(globalScope.reason_code, "SCOPE_FORBIDDEN");

    assert.equal(calls.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeApprovedNoteWrite rejects traversal, absolute paths, .env and non-text suffixes", async () => {
  const root = makeTempRoot();
  try {
    const { ipc, calls } = makeIpc();
    const deps = { workspace_root: root };
    const cases = [
      "../escape.md",
      "notes/../../escape.md",
      "D:/notes/escape.md",
      "/etc/passwd",
      "notes/.env",
      "notes/.env.local.ts",
      "notes/.envrc.sh",
      "notes/CREDENTIALS.JSON",
      "notes/secrets.yaml",
      "notes/machine.pem",
      "notes/machine.key",
      "notes/binary.exe",
      "notes/binary.dll",
      "notes/image.png",
      "notes/archive.zip",
      "notes/nul\0.ts",
    ];
    for (const relPath of cases) {
      const result = await executeApprovedNoteWrite(
        ownerCtx(),
        ipc,
        baseParams({ rel_path: relPath }),
        deps,
      );
      assert.equal(result.status, "denied", relPath);
      assert.equal(result.reason_code, "PATH_FORBIDDEN", relPath);
    }
    assert.equal(calls.length, 0);
    const binary = await executeApprovedNoteWrite(
      ownerCtx(), ipc, baseParams({ rel_path: "main.py", content: "print(1)\0" }), deps,
    );
    assert.equal(binary.status, "denied");
    assert.equal(calls.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeApprovedNoteWrite creates safe source and data files", async (t) => {
  const root = makeTempRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { ipc, calls } = makeIpc();
  for (const [rel_path, content] of [
    ["main.py", "print('ok')\n"],
    ["hello.TS", "export const ready = true;\n"],
    ["settings.json", '{"ready":true}\n'],
    ["setup.sh", "echo ready\n"],
  ]) {
    const result = await executeApprovedNoteWrite(
      ownerCtx(), ipc, baseParams({ rel_path, content }), { workspace_root: root },
    );
    assert.equal(result.status, "success", rel_path);
    assert.equal(calls.at(-1)?.rel_path, rel_path);
    assert.equal(readFileSync(join(root, rel_path), "utf8"), content);
  }
  const append = (rel_path: string, content: string) => executeApprovedNoteWrite(
    ownerCtx(), ipc, baseParams({ rel_path, mode: "append", content }), { workspace_root: root },
  );
  assert.equal((await append("main.py", "print('again')\n")).status, "success");
  assert.equal(readFileSync(join(root, "main.py"), "utf8"), "print('ok')\nprint('again')\n");
  const binary = Buffer.from([0x61, 0, 0x62]);
  writeFileSync(join(root, "binary.py"), binary);
  assert.equal((await append("binary.py", "print('no')\n")).reason_code, "PATH_FORBIDDEN");
  assert.deepEqual(readFileSync(join(root, "binary.py")), binary);
});

test("executeApprovedNoteWrite calls checkPath(write_note) before writing", async () => {
  const root = makeTempRoot();
  try {
    const { ipc, calls } = makeIpc();
    const audits: LocalNoteAuditEntry[] = [];
    const result = await executeApprovedNoteWrite(ownerCtx(), ipc, baseParams(), {
      workspace_root: root,
      audit: (entry) => audits.push({ ...entry }),
    });

    assert.equal(result.status, "success");
    assert.equal(result.reason_code, "ALLOWED");
    assert.equal(result.bytes_written, Buffer.byteLength(baseParams().content, "utf8"));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.op, "write_note");
    assert.equal(calls[0]?.workspace_id, "ws_notes");
    assert.deepEqual(calls[0]?.visible_scopes, ["ws:notes"]);
    assert.equal(
      readFileSync(join(root, "notes/tarjan-review.md"), "utf8"),
      baseParams().content,
    );
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.allowed, true);
    assert.equal(audits[0]?.path_check, "allowed");
    assert.equal(audits[0]?.reason_code, "ALLOWED");
    assert.equal(audits[0]?.confirmed_by, "owner");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeApprovedNoteWrite refuses when checkPath denies", async () => {
  const root = makeTempRoot();
  try {
    const base = createMockSavaletdClient();
    const ipc: SavaletdClient = {
      ...base,
      async checkPath() {
        return { allowed: false, reason_code: "PATH_FORBIDDEN" };
      },
    };
    const result = await executeApprovedNoteWrite(ownerCtx(), ipc, baseParams(), {
      workspace_root: root,
    });
    assert.equal(result.status, "denied");
    assert.equal(result.reason_code, "PATH_FORBIDDEN");
    assert.equal(result.audit.path_check, "denied");
    assert.throws(() => readFileSync(join(root, "notes/tarjan-review.md")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeApprovedNoteWrite refuses a resolved path that escapes the workspace", async () => {
  const root = makeTempRoot();
  try {
    const base = createMockSavaletdClient();
    const ipc: SavaletdClient = {
      ...base,
      async checkPath() {
        return { allowed: true, resolved_rel_path: "../outside.md", reason_code: "ALLOWED" };
      },
    };
    const result = await executeApprovedNoteWrite(ownerCtx(), ipc, baseParams(), {
      workspace_root: root,
    });
    assert.equal(result.status, "denied");
    assert.equal(result.reason_code, "PATH_FORBIDDEN");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("create mode refuses to overwrite; append mode appends to existing notes", async () => {
  const root = makeTempRoot();
  try {
    const { ipc } = makeIpc();
    const deps = { workspace_root: root };
    const first = await executeApprovedNoteWrite(ownerCtx(), ipc, baseParams(), deps);
    assert.equal(first.status, "success");

    const again = await executeApprovedNoteWrite(ownerCtx(), ipc, baseParams(), deps);
    assert.equal(again.status, "failed");
    assert.equal(again.reason_code, "TARGET_EXISTS");

    const appended = await executeApprovedNoteWrite(
      ownerCtx(),
      ipc,
      baseParams({ mode: "append", content: "追加一行\n" }),
      deps,
    );
    assert.equal(appended.status, "success");
    assert.equal(
      readFileSync(join(root, "notes/tarjan-review.md"), "utf8"),
      `${baseParams().content}追加一行\n`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("executeApprovedNoteWrite refuses symlinked targets and parent directories", async () => {
  const root = makeTempRoot();
  const outside = makeTempRoot();
  try {
    writeFileSync(join(outside, "outside.md"), "outside", "utf8");
    if (process.platform === "win32") {
      symlinkSync(outside, join(root, "link.md"), "junction");
      symlinkSync(outside, join(root, "linkdir"), "junction");
    } else {
      symlinkSync(join(outside, "outside.md"), join(root, "link.md"), "file");
      symlinkSync(outside, join(root, "linkdir"), "dir");
    }

    const { ipc } = makeIpc();
    const deps = { workspace_root: root };
    const linkedFile = await executeApprovedNoteWrite(
      ownerCtx(),
      ipc,
      baseParams({ rel_path: "link.md" }),
      deps,
    );
    assert.equal(linkedFile.status, "denied");
    assert.equal(linkedFile.reason_code, "PATH_FORBIDDEN");

    const linkedDir = await executeApprovedNoteWrite(
      ownerCtx(),
      ipc,
      baseParams({ rel_path: "linkdir/escape.md" }),
      deps,
    );
    assert.equal(linkedDir.status, "denied");
    assert.equal(linkedDir.reason_code, "PATH_FORBIDDEN");
    assert.equal(readFileSync(join(outside, "outside.md"), "utf8"), "outside");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("executeApprovedNoteWrite rejects oversized content and missing workspace root", async () => {
  const root = makeTempRoot();
  try {
    const { ipc } = makeIpc();
    const tooLarge = await executeApprovedNoteWrite(
      ownerCtx(),
      ipc,
      baseParams({ content: "x".repeat(64) }),
      { workspace_root: root, max_content_bytes: 10 },
    );
    assert.equal(tooLarge.status, "denied");
    assert.equal(tooLarge.reason_code, "INVALID_ARGUMENTS");

    const missingRoot = await executeApprovedNoteWrite(ownerCtx(), ipc, baseParams(), {
      workspace_root: join(root, "does-not-exist"),
    });
    assert.equal(missingRoot.status, "failed");
    assert.equal(missingRoot.reason_code, "WORKSPACE_UNAVAILABLE");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("audit sink failure never changes the write result", async () => {
  const root = makeTempRoot();
  try {
    const { ipc } = makeIpc();
    const result = await executeApprovedNoteWrite(ownerCtx(), ipc, baseParams(), {
      workspace_root: root,
      audit: () => {
        throw new Error("audit sink down");
      },
    });
    assert.equal(result.status, "success");
    assert.equal(readFileSync(join(root, "notes/tarjan-review.md"), "utf8"), baseParams().content);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an Office source correction can only replace one observed template value",()=>{
  const deck={title:"Title",slides:[{title:"Overview",bullets:["Remove", "Keep", "aaa"]}]};
  const correction=(from:unknown,to:unknown,page:string,source:unknown=deck,ext=".pptx")=>
    correctedOfficeSource(ext,JSON.stringify(source),page,JSON.stringify({from,to}));
  assert.deepEqual(JSON.parse(correction("Remove","","Remove")!).slides[0].bullets,["Keep","aaa"]);
  assert.equal(correction("aa","B","aaa"),undefined);
  assert.equal(correction("e","B","Keep"),undefined);
  assert.equal(correction("Keep","B","Remove"),undefined);
  assert.equal(correction("Keep","Keep","Keep"),undefined);
  assert.equal(correction("Title","","Title"),undefined);
  assert.equal(correction("Keep","z".repeat(106),"Keep"),undefined);
  assert.equal(correction("Keep","","Keep",{...deck,slides:[{title:"First",bullets:["Keep"]}]}),undefined);
  assert.equal(correctedOfficeSource(".pptx",JSON.stringify(deck),"Keep",'{"from":"Keep","to":"xyz","path":"../a"}'),undefined);
  const memo={title:"A",sections:[{heading:"B",body:"See room C."}]};
  const to='D"}, {"heading": "literal';
  assert.deepEqual(JSON.parse(correction("C",to,"See room C.",memo,".docx")!),
    {title:"A",sections:[{heading:"B",body:"See room "+to+"."}]});
  const sheet={headers:["a","b"],rows:[[9,3]],formulas:[{label:"delta",op:"difference",left:"a",right:"b"}]};
  const cell=(from:unknown,to:unknown,page:string)=>correction(from,to,page,sheet,".xlsx");
  assert.deepEqual(JSON.parse(cell(9,10,"9\t3")!),{...sheet,rows:[[10,3]]});
  assert.equal(cell(9,"10","9"),undefined);
  assert.equal(cell(9,10,"49"),undefined);
  assert.equal(cell("a","x","a"),undefined);
  assert.equal(cell("delta","x","delta"),undefined);
  assert.equal(correction(9,10,"9",{...sheet,rows:[[9,9]]},".xlsx"),undefined);
});

test("Office files are rendered only on approved create, including formula-safe literals and readback", async t=>{
  const root=realpathSync.native(makeTempRoot());
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {ipc,calls}=makeIpc();
  const write=(rel_path:string,spec:unknown,mode:"create"|"append"="create",ctx=ownerCtx())=>
    executeApprovedNoteWrite(ctx,ipc,baseParams({rel_path,content:JSON.stringify(spec),mode}),{workspace_root:root});
  const {default:Zip}=await import("jszip");
  const sheet={headers:["team","plan","actual"],rows:[["=HYPERLINK(1)",30,24],["<test>",40,47]],
    formulas:[{label:"差额",op:"difference",left:"actual",right:"plan"},{label:"完成率",op:"ratio",left:"actual",right:"plan"}],totals:true};
  for (const [file,spec,part] of [
    ["book.xlsx",sheet,"xl/worksheets/sheet1.xml"],
    ["brief.docx",{title:"进展",sections:[{heading:"事项",body:"按期完成"}]},"word/document.xml"],
    ["deck.pptx",{title:"项目",slides:[{title:"进展",bullets:["按期完成"]}]},"ppt/slides/slide1.xml"],
  ] as const) {
    const created=await write(file,spec);
    assert.equal(created.status,"success",file);
    const bytes=readFileSync(join(root,file));
    assert.equal(created.bytes_written,bytes.length);
    assert.equal(created.audit.bytes,bytes.length);
    assert.equal(calls.at(-1)?.op,"write_note");
    const zip=await Zip.loadAsync(bytes,{checkCRC32:true});
    const xml=await zip.file(part)!.async("string");
    if (file.endsWith("xlsx")) {
      assert.match(xml,/>=HYPERLINK\(1\)<\/t>/);
      assert.doesNotMatch(xml,/<f>[^<]*HYPERLINK/);
      assert.match(xml,/<f>C2-B2<\/f><v>-6<\/v>/);
      assert.match(xml,/<f>IF\(B4=0,0,C4\/B4\)<\/f>/);
      assert.match(xml,/&lt;test&gt;/);
    } else assert.ok(xml.includes("按期完成"));
    assert.equal((await write(file,spec,"append")).status,"denied");
    assert.equal((await write(file,spec)).reason_code,"TARGET_EXISTS");
    assert.deepEqual(readFileSync(join(root,file)),bytes);
  }
  for (const path of ["macro.xlsm","test.docm","evil.pptm","../escape.xlsx","a.pptx.exe"]) {
    assert.equal((await write(path,sheet)).status,"denied");
  }
  assert.equal((await write("bad.xlsx",{...sheet,formulas:[{op:"custom",left:"plan",right:"actual",label:"x"}]})).status,"failed");
  assert.equal((await write("bad.docx","raw")).status,"failed");
  assert.equal((await write("guest.xlsx",sheet,"create",guestCtx())).status,"denied");
  assert.equal(fs.existsSync(join(root,"bad.xlsx")),false);
});

test("malformed Office proposals receive a repair hint without requesting approval or accessing files", async () => {
  const { ipc, calls } = makeIpc();
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime, ipc });
  host.register(createLocalNotesPlugin());
  await host.enable("local-notes");
  const propose = (content: string) => runtime.invoke(ownerCtx(), {
    call_id: "draft", tool_name: LOCAL_NOTES_TOOL_NAME,
    arguments: { workspace_id: "ws_notes", scope: "ws:notes", rel_path: "sales.xlsx", mode: "create", content },
  });
  const invalid = await propose(JSON.stringify({ headers: ["team", "net"], rows: [["a"]] }));
  assert.equal(invalid.status, "failed");
  assert.match(String(invalid.content.hint), /等宽/);
  const valid = await propose(JSON.stringify({ headers: ["team", "net"], rows: [["a", 125]] }));
  assert.equal(valid.status, "pending_approval");
  assert.equal(calls.length, 0);
});
