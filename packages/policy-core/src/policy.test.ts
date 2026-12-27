import assert from "node:assert/strict";
import test from "node:test";
import type { RequestContext, ToolResult } from "@savalet/contracts";
import {
  AuditTrail,
  POLICY_VERSION,
  SlidingWindowRateLimiter,
  checkRelativePathSafety,
  effectiveVisibleScopes,
  evaluatePolicy,
  redactToolContent,
  redactToolResult,
} from "./index.ts";

function guestCtx(): RequestContext {
  return {
    request_id: "req_1",
    session_id: "ses_1",
    message: "看看我的私人笔记",
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "guest", user_id: "anon", visible_scopes: ["blog-public"] },
    location: { kind: "web", page_url: "https://infinitescope.site/blog" },
  };
}

function ownerCtx(): RequestContext {
  return {
    request_id: "req_2",
    session_id: "ses_2",
    message: "记录一条备注",
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "owner", user_id: "local_owner", visible_scopes: ["blog-public", "ws:notes"] },
    location: { kind: "local", workspace_id: "ws_notes" },
  };
}

test("guest cannot read user_profile or out-of-scope resources", () => {
  const up = evaluatePolicy(guestCtx(), "profile.user.read");
  assert.equal(up.allowed, false);
  assert.equal(up.reason_code, "ACTION_FORBIDDEN");

  const priv = evaluatePolicy(guestCtx(), "knowledge.search", { scope: "ws:notes" });
  assert.equal(priv.allowed, false);
  assert.equal(priv.reason_code, "SCOPE_FORBIDDEN");
});

test("owner note write triggers APPROVAL_REQUIRED and shell/delete are always forbidden", () => {
  const write = evaluatePolicy(ownerCtx(), "note.write", { scope: "ws:notes", rel_path: "notes/test.md" });
  assert.equal(write.allowed, false);
  assert.equal(write.reason_code, "APPROVAL_REQUIRED");
  assert.match(write.approval_prompt ?? "", /notes\/test\.md/);

  const shell = evaluatePolicy(ownerCtx(), "shell.exec");
  assert.equal(shell.allowed, false);
  assert.equal(shell.reason_code, "ACTION_FORBIDDEN");
});

test("guest effective scopes are always narrowed to blog-public", () => {
  const ctx = guestCtx();
  ctx.viewer.visible_scopes = ["blog-public", "owner-private", "ws:notes"];

  assert.deepEqual(effectiveVisibleScopes(ctx), ["blog-public"]);
  const denied = evaluatePolicy(ctx, "knowledge.search", { scope: "owner-private" });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason_code, "SCOPE_FORBIDDEN");
});

test("external advice requires an isolated Work proposal and never inherits write permission", () => {
  const ctx: RequestContext = { ...ownerCtx(), interaction_mode: "work" };
  const target = { owner_only: true, entry_id: "pi" };
  assert.equal(evaluatePolicy(ctx, "agent.delegate", target).reason_code, "APPROVAL_REQUIRED");
  assert.equal(evaluatePolicy(ctx, "agent.delegate", { ...target, entry_id: "opencode" }).allowed, false);
  for (const invalid of [{}, { ...target, entry_id: "shell" }, { ...target, untrusted_outbound: true }]) {
    assert.equal(evaluatePolicy(ctx, "agent.delegate", invalid).reason_code, "ACTION_FORBIDDEN");
  }
  for (const invalid of [ownerCtx(), guestCtx(), { ...ctx, strict_grounding: true }, { ...ctx, location: guestCtx().location }]) {
    assert.equal(evaluatePolicy(invalid, "agent.delegate", target).reason_code, "ACTION_FORBIDDEN");
  }
});

test("verification always requires owner approval", () => {
  const guest = evaluatePolicy(guestCtx(), "verifier.run");
  assert.equal(guest.allowed, false);
  assert.equal(guest.reason_code, "ACTION_FORBIDDEN");
  const owner = evaluatePolicy(ownerCtx(), "verifier.run", { scope: "ws:notes", rel_path: "test.py" });
  assert.equal(owner.allowed, false);
  assert.equal(owner.reason_code, "APPROVAL_REQUIRED");
});

test("path traversal, absolute paths and sensitive files are rejected by policy-core", () => {
  const traversals = [
    "../.env",
    "notes/%2e%2e/secret.md",
    "D:\\Users\\admin\\.ssh\\id_rsa",
    "/home/admin/.env",
    ".git/config",
    "content/secrets.json",
    "notes/key.pem",
    "notes/file.md:stream",
  ];
  for (const relPath of traversals) {
    const result = checkRelativePathSafety(relPath);
    assert.equal(result.allowed, false, `应拒绝 ${relPath}`);
  }

  assert.deepEqual(checkRelativePathSafety("content/blog/tarjan.md"), {
    allowed: true,
    reason_code: "ALLOWED",
    normalized: "content/blog/tarjan.md",
  });
  assert.equal(checkRelativePathSafety("notes\\demo.md").normalized, "notes/demo.md");

  const denied = evaluatePolicy(guestCtx(), "knowledge.slice", { rel_path: "../.env" });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason_code, "PATH_FORBIDDEN");
});

test("sliding window rate limiter returns RATE_LIMITED and recovers after the window", () => {
  const limiter = new SlidingWindowRateLimiter({
    window_ms: 1000,
    max_requests: 2,
    now: () => 0,
  });

  const first = evaluatePolicy(guestCtx(), "catalog.read", {}, {
    rate_limiter: limiter,
    rate_limit_key: "anon",
    now: 0,
  });
  const second = evaluatePolicy(guestCtx(), "catalog.read", {}, {
    rate_limiter: limiter,
    rate_limit_key: "anon",
    now: 10,
  });
  const third = evaluatePolicy(guestCtx(), "catalog.read", {}, {
    rate_limiter: limiter,
    rate_limit_key: "anon",
    now: 20,
  });

  assert.equal(first.allowed, true);
  assert.equal(second.allowed, true);
  assert.equal(third.allowed, false);
  assert.equal(third.reason_code, "RATE_LIMITED");

  const recovered = evaluatePolicy(guestCtx(), "catalog.read", {}, {
    rate_limiter: limiter,
    rate_limit_key: "anon",
    now: 1001,
  });
  assert.equal(recovered.allowed, true);
});

test("tool content redaction removes server paths, secrets and private metadata", () => {
  const content = {
    text: "见 D:\\SampleWork\\Projects\\demo\\private\\diary.md 与 /home/admin/.ssh/id_rsa 以及 file:///D:/secret.md",
    workspace_path: "D:/SampleWork/Projects/demo",
    api_key: "sk-abcdefghijklmnopqrstuv",
    note: "Authorization: Bearer abcdefghijk",
    rel_path: "content/blog/tarjan.md",
    spaced: "D:\\My Projects\\private notes\\diary.md",
    posix_spaced: "/home/admin/My Documents/secret.md",
    quoted: "\"C:\\Users\\admin\\private folder\\secret.txt\"",
  };

  const redacted = redactToolContent(content);
  const serialized = JSON.stringify(redacted);

  assert.doesNotMatch(serialized, /SampleWork|diary\.md|home\/admin|secret\.md|sk-abcdefghi/i);
  assert.doesNotMatch(serialized, /My Projects|My Documents|private folder|id_rsa/);
  assert.equal(redacted.workspace_path, undefined);
  assert.equal(redacted.api_key, undefined);
  assert.equal(redacted.rel_path, "content/blog/tarjan.md");

  const result: ToolResult = {
    call_id: "call_1",
    status: "success",
    content,
    evidence_ids: ["ev_1"],
    truncated: false,
  };
  const sanitized = redactToolResult(result);
  assert.equal(sanitized.call_id, "call_1");
  assert.deepEqual(sanitized.evidence_ids, ["ev_1"]);
  assert.notEqual(sanitized.content, result.content);
});

test("administrative audit actions never grant tool rights and only retain bounded metadata", () => {
  const ctx = ownerCtx();
  const audit = new AuditTrail();
  const target = {
    partition_id: "pt_notes", workspace_id: "C:/secret/file", workspaces: 2, files: -1,
    key: "private", value: "personal text", entry_id: "sk-1234567890abcdef123456",
  };
  const entry = audit.record(ctx, "workspace.register", target,
    { allowed: true, reason_code: "ALLOWED", policy_version: POLICY_VERSION });
  assert.deepEqual(entry.target, { partition_id: "pt_notes", workspaces: 2, entry_id: "<redacted-secret>" });
  // Simulate a tool specifying an administrative action at runtime.
  assert.equal(Reflect.apply(evaluatePolicy, null, [ctx, entry.action, {}]).allowed, false);
});

test("audit trail records immutable decisions without private message text", () => {
  const audit = new AuditTrail({ now: () => new Date("2026-11-18T10:00:00Z") });
  const allowedEntry = audit.record(
    guestCtx(),
    "catalog.read",
    { scope: "blog-public", rel_path: "content/blog/tarjan.md" },
    { allowed: true, reason_code: "ALLOWED", policy_version: POLICY_VERSION },
  );

  assert.equal(allowedEntry.role, "guest");
  assert.equal(allowedEntry.reason_code, "ALLOWED");
  assert.equal(allowedEntry.target.rel_path, "content/blog/tarjan.md");
  assert.equal(Object.isFrozen(allowedEntry), true);
  assert.equal(Object.isFrozen(allowedEntry.target), true);
  assert.throws(() => {
    (allowedEntry as { reason_code: string }).reason_code = "SCOPE_FORBIDDEN";
  });

  const forbiddenEntry = audit.record(
    guestCtx(),
    "knowledge.slice",
    { rel_path: "../.env" },
    { allowed: false, reason_code: "PATH_FORBIDDEN", policy_version: POLICY_VERSION },
  );
  assert.equal(forbiddenEntry.target.rel_path, "<redacted-path>");

  const serialized = JSON.stringify(audit.snapshot());
  assert.doesNotMatch(serialized, /私人笔记|\.env|id_rsa|sk-/);
  assert.equal(Object.isFrozen(audit.snapshot()), true);
  assert.equal(audit.size, 2);
});
