import assert from "node:assert/strict";
import test from "node:test";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { handleRequest } from "./index.ts";

test("DIRECT_QUERY bypasses LLM and filters changes by visible_scopes", async () => {
  const ipc = createMockSavaletdClient({
    changes: [
      {
        change_id: "chg_pub",
        workspace_id: "ws_blog",
        file_id: "fl_1",
        rel_path: "blog/tarjan.md",
        change_type: "added",
        old_hash: null,
        new_hash: "blake3:111",
        source_time: "2026-11-10T00:00:00Z",
        detected_at: "2026-11-18T00:00:00Z",
        visibility: "blog-public",
      },
      {
        change_id: "chg_priv",
        workspace_id: "ws_notes",
        file_id: "fl_2",
        rel_path: "private/diary.md",
        change_type: "added",
        old_hash: null,
        new_hash: "blake3:222",
        source_time: "2026-11-18T00:00:00Z",
        detected_at: "2026-11-18T00:00:00Z",
        visibility: "owner-private",
      },
    ],
  });

  const ctx: RequestContext = {
    request_id: "req_o1",
    session_id: "ses_o1",
    message: "最近更新了哪些文章？",
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "guest", user_id: "anon", visible_scopes: ["blog-public"] },
    location: { kind: "web", page_url: "https://infinitescope.site/" },
  };

  const answer = await handleRequest(ctx, { ipc });
  assert.equal(answer.route, "DIRECT_QUERY");
  assert.equal(answer.usage.model_calls, 0);
  assert.match(answer.text, /tarjan\.md/);
  assert.doesNotMatch(answer.text, /diary\.md/);
});
