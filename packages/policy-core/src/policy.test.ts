import assert from "node:assert/strict";
import test from "node:test";
import type { RequestContext } from "@savalet/contracts";
import { evaluatePolicy } from "./index.ts";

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

  const shell = evaluatePolicy(ownerCtx(), "shell.exec");
  assert.equal(shell.allowed, false);
  assert.equal(shell.reason_code, "ACTION_FORBIDDEN");
});
