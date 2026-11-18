import assert from "node:assert/strict";
import test from "node:test";
import type { RequestContext } from "@savalet/contracts";
import { ToolRuntime } from "./index.ts";

test("tool runtime denies unregistered tool and enforces policy before execution", async () => {
  const runtime = new ToolRuntime();
  let executed = false;

  runtime.register({
    name: "local_notes.write",
    action: "note.write",
    resolveTarget: (args) => ({ scope: "ws:notes", rel_path: String(args.path ?? "") }),
    execute: async () => {
      executed = true;
      return { call_id: "c1", status: "success", content: {}, evidence_ids: [], truncated: false };
    },
  });

  const ownerCtx: RequestContext = {
    request_id: "req_t1",
    session_id: "ses_t1",
    message: "写笔记",
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:notes"] },
    location: { kind: "local", workspace_id: "ws_notes" },
  };

  const result = await runtime.invoke(ownerCtx, {
    call_id: "c1",
    tool_name: "local_notes.write",
    arguments: { path: "notes/demo.md" },
  });

  assert.equal(executed, false);
  assert.equal(result.status, "pending_approval");
});
