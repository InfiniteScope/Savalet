import assert from "node:assert/strict";
import test from "node:test";
import type { RequestContext } from "@savalet/contracts";
import { decideRouteByRules } from "./index.ts";

function makeCtx(message: string): RequestContext {
  return {
    request_id: "req_r1",
    session_id: "ses_r1",
    message,
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "guest", user_id: "anon", visible_scopes: ["blog-public"] },
    location: { kind: "web", page_url: "https://infinitescope.site/" },
  };
}

test("routes recent/count queries to zero-LLM DIRECT_QUERY", () => {
  const decision = decideRouteByRules(makeCtx("最近更新了哪些文章？"));
  assert.equal(decision.route, "DIRECT_QUERY");
  assert.equal(decision.budget.model_tier, "none");
  assert.equal(decision.budget.max_steps, 0);
});

test("routes similar-blog queries to WEB_SEARCH", () => {
  const decision = decideRouteByRules(makeCtx("有没有类似 InfBlog 的博客？"));
  assert.equal(decision.route, "WEB_SEARCH");
  assert.equal(decision.needs_web, true);
});
