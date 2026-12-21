import assert from "node:assert/strict";
import test from "node:test";
import type { ChangeRecord, Evidence, RequestContext } from "@savalet/contracts";
import { createMockSavaletdClient } from "@savalet/contracts";
import { PluginHost } from "@savalet/plugin-host";
import { ToolRuntime } from "@savalet/tool-runtime";
import {
  articleTitleFromPath,
  blogPublicManifest,
  createBlogPublicPlugin,
  isBlogArticlePath,
  normalizeBlogRelPath,
  toPublicBlogUrl,
} from "./index.ts";

function guestCtx(): RequestContext {
  return {
    request_id: "req_blog_1",
    session_id: "ses_blog_1",
    message: "Tarjan 讲了什么",
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "guest", user_id: "anon", visible_scopes: ["blog-public"] },
    location: { kind: "web", page_url: "https://infinitescope.site/blog/tarjan" },
  };
}

const ARTICLE_EVIDENCE: Evidence = {
  evidence_id: "ev_article",
  doc_id: "doc_article",
  source_type: "article",
  source_id: "tarjan",
  title: "Tarjan 求强连通分量",
  locator: {
    workspace_id: "ws_blog_public",
    path: "content/blog/tarjan.md",
    start_line: 10,
    end_line: 42,
    url: "https://infinitescope.site/blog/tarjan",
  },
  text: "Tarjan 算法使用 dfn 与 low 数组。",
  content_version: "blake3:article",
  visibility: "blog-public",
  score: 0.9,
};

const README_EVIDENCE: Evidence = {
  evidence_id: "ev_readme",
  doc_id: "doc_readme",
  source_type: "article",
  source_id: "readme",
  title: "博客仓库说明",
  locator: {
    workspace_id: "ws_blog_public",
    path: "content/blog/README.md",
    start_line: 1,
    end_line: 5,
  },
  text: "这是博客仓库的 README，不是文章。",
  content_version: "blake3:readme",
  visibility: "blog-public",
};

const PRIVATE_EVIDENCE: Evidence = {
  evidence_id: "ev_private",
  doc_id: "doc_private",
  source_type: "note",
  source_id: "diary",
  title: "私人日记",
  locator: {
    workspace_id: "ws_notes",
    path: "notes/diary.md",
    start_line: 1,
    end_line: 3,
  },
  text: "只有主人可见。",
  content_version: "blake3:private",
  visibility: "owner-private",
};

const CHANGES: ChangeRecord[] = [
  {
    change_id: "chg_readme",
    workspace_id: "ws_blog_public",
    file_id: "fl_readme",
    rel_path: "content/blog/README.md",
    change_type: "modified",
    old_hash: "old",
    new_hash: "new",
    source_time: "2026-11-17T00:00:00Z",
    detected_at: "2026-11-17T01:00:00Z",
    visibility: "blog-public",
  },
  {
    change_id: "chg_tarjan",
    workspace_id: "ws_blog_public",
    file_id: "fl_tarjan",
    rel_path: "content/blog/tarjan.md",
    change_type: "modified",
    old_hash: "old",
    new_hash: "new",
    source_time: "2026-10-01T00:00:00Z",
    detected_at: "2026-11-16T00:00:00Z",
    visibility: "blog-public",
  },
  {
    change_id: "chg_backtracking",
    workspace_id: "ws_blog_public",
    file_id: "fl_backtracking",
    rel_path: "content/blog/backtracking.md",
    change_type: "added",
    old_hash: null,
    new_hash: "new",
    source_time: "2026-09-01T00:00:00Z",
    detected_at: "2026-11-15T00:00:00Z",
    visibility: "blog-public",
  },
  {
    change_id: "chg_deleted",
    workspace_id: "ws_blog_public",
    file_id: "fl_deleted",
    rel_path: "content/blog/deleted.md",
    change_type: "deleted",
    old_hash: "old",
    new_hash: null,
    source_time: "2026-11-18T00:00:00Z",
    detected_at: "2026-11-18T01:00:00Z",
    visibility: "blog-public",
  },
  {
    change_id: "chg_private",
    workspace_id: "ws_notes",
    file_id: "fl_private",
    rel_path: "notes/diary.md",
    change_type: "modified",
    old_hash: "old",
    new_hash: "new",
    source_time: "2026-11-18T02:00:00Z",
    detected_at: "2026-11-18T03:00:00Z",
    visibility: "owner-private",
  },
];

function makeIpc() {
  return createMockSavaletdClient({
    files: [],
    changes: CHANGES,
    evidences: [ARTICLE_EVIDENCE, README_EVIDENCE, PRIVATE_EVIDENCE],
  });
}

async function makeRuntime(publicSite?: string) {
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime, ipc: makeIpc() });
  host.register(createBlogPublicPlugin({ public_site_base_url: publicSite }));
  assert.equal(await host.enable("blog-public"), true);
  return { runtime, host };
}

test("blog-public manifest declares only the three read-only tools", () => {
  assert.equal(blogPublicManifest.id, "blog-public");
  assert.deepEqual(blogPublicManifest.provides.tools, [
    "blog.search",
    "blog.read",
    "blog.recent",
  ]);
  assert.deepEqual(blogPublicManifest.requires.services, ["ipc_client", "policy_core"]);
  assert.deepEqual(blogPublicManifest.hooks, [
    { event: "context.assemble", matcher: "scope:blog-public", priority: 100 },
  ]);
});

test("article path detection excludes README, absolute paths and non-article files", () => {
  assert.equal(isBlogArticlePath("content/blog/tarjan.md"), true);
  assert.equal(isBlogArticlePath("content\\blog\\tarjan.mdx"), true);
  assert.equal(isBlogArticlePath("content/blog/README.md"), false);
  assert.equal(isBlogArticlePath("README.md"), false);
  assert.equal(isBlogArticlePath("content/blog/.draft.md"), false);
  assert.equal(isBlogArticlePath("content/blog/notes.txt"), false);
  assert.equal(isBlogArticlePath("D:/blog/content/blog/tarjan.md"), false);
  assert.equal(isBlogArticlePath("../content/blog/tarjan.md"), false);
  assert.equal(isBlogArticlePath("content/blog/2026/hello world.md"), true);
  assert.equal(normalizeBlogRelPath("content/blog/a.md"), "content/blog/a.md");
  assert.equal(normalizeBlogRelPath("/etc/passwd"), null);
  assert.equal(normalizeBlogRelPath("C:\\notes\\a.md"), null);
});

test("public URL mapping never exposes local absolute paths", () => {
  assert.equal(
    toPublicBlogUrl("content/blog/tarjan.md"),
    "/blog/tarjan",
  );
  assert.equal(
    toPublicBlogUrl("content\\blog\\2026\\hello world.md", "https://example.test/"),
    "https://example.test/blog/2026/hello%20world",
  );
  assert.equal(toPublicBlogUrl("content/blog/README.md"), null);
  assert.equal(toPublicBlogUrl("D:/blog/content/blog/a.md"), null);
  assert.equal(articleTitleFromPath("content/blog/tarjan-review.md"), "tarjan review");
});

test("blog.search respects an explicit custom origin and deployment path", async () => {
  const { runtime } = await makeRuntime("https://example.test/notes/");
  const result = await runtime.invoke(guestCtx(), {
    call_id: "call_custom_search",
    tool_name: "blog.search",
    arguments: { query: "Tarjan" },
  });
  assert.equal((result.content.hits as Evidence[])[0]?.locator.url, "https://example.test/notes/blog/tarjan");
  assert.throws(() => createBlogPublicPlugin({ public_site_base_url: "file:///tmp" }));
  assert.throws(() => createBlogPublicPlugin({ public_site_base_url: "https://user:pass@example.org" }));
});

test("blog.search returns only public articles with mapped URLs", async () => {
  const { runtime } = await makeRuntime();
  const result = await runtime.invoke(guestCtx(), {
    call_id: "call_search",
    tool_name: "blog.search",
    arguments: { query: "Tarjan" },
  });
  assert.equal(result.status, "success");
  const hits = result.content.hits as Evidence[];
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.doc_id, "doc_article");
  assert.equal(hits[0]?.locator.url, "/blog/tarjan");
  assert.equal(hits[0]?.locator.path, "content/blog/tarjan.md");
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes("D:\\\\"));
  assert.ok(!serialized.includes("/home/"));
  assert.ok(!serialized.includes("ws_notes"));
});

test("blog.search rejects runtime-controlled scope arguments", async () => {
  const { runtime } = await makeRuntime();
  const result = await runtime.invoke(guestCtx(), {
    call_id: "call_search_scope",
    tool_name: "blog.search",
    arguments: { query: "Tarjan", visible_scopes: ["ws:notes"] },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.content.reason_code, "INVALID_ARGUMENTS");
});

test("blog.recent filters README and deleted entries, sorted by source_time", async () => {
  const { runtime } = await makeRuntime();
  const result = await runtime.invoke(guestCtx(), {
    call_id: "call_recent",
    tool_name: "blog.recent",
    arguments: { limit: 10 },
  });
  assert.equal(result.status, "success");
  const changes = result.content.changes as Array<Record<string, unknown>>;
  assert.deepEqual(
    changes.map((change) => change.rel_path),
    ["content/blog/tarjan.md", "content/blog/backtracking.md"],
  );
  assert.deepEqual(
    changes.map((change) => change.url),
    [
      "/blog/tarjan",
      "/blog/backtracking",
    ],
  );
  assert.equal(result.content.pending_count, 0);
});

test("blog.read denies README and private documents, allows real articles", async () => {
  const { runtime } = await makeRuntime();

  const readme = await runtime.invoke(guestCtx(), {
    call_id: "call_read_readme",
    tool_name: "blog.read",
    arguments: { doc_id: "doc_readme" },
  });
  assert.equal(readme.status, "denied");
  assert.equal(readme.content.reason_code, "SCOPE_FORBIDDEN");

  const privateDoc = await runtime.invoke(guestCtx(), {
    call_id: "call_read_private",
    tool_name: "blog.read",
    arguments: { doc_id: "doc_private" },
  });
  assert.equal(privateDoc.status, "denied");
  assert.equal(privateDoc.content.reason_code, "SCOPE_FORBIDDEN");

  const article = await runtime.invoke(guestCtx(), {
    call_id: "call_read_article",
    tool_name: "blog.read",
    arguments: { doc_id: "doc_article", start_line: 10, end_line: 42 },
  });
  assert.equal(article.status, "success");
  assert.equal(article.content.url, "/blog/tarjan");
  assert.deepEqual(article.evidence_ids, ["ev_article"]);
});

test("disabling blog-public removes all registered tools", async () => {
  const { runtime, host } = await makeRuntime();
  assert.equal(runtime.has("blog.search"), true);
  assert.equal(await host.disable("blog-public"), true);
  for (const name of ["blog.search", "blog.read", "blog.recent"]) {
    assert.equal(runtime.has(name), false);
  }
  const denied = await runtime.invoke(guestCtx(), {
    call_id: "call_after_disable",
    tool_name: "blog.search",
    arguments: { query: "Tarjan" },
  });
  assert.equal(denied.status, "denied");
});

test("blog-public context hook contributes a public-scope-only note", async () => {
  const { host } = await makeRuntime();
  const result = await host.dispatchHook("context.assemble", guestCtx());
  assert.equal(result.handlers, 1);
  assert.match(result.notes[0] ?? "", /content\/blog\//);
});

test("blog-public plugin refuses to activate without an IPC client", async () => {
  const runtime = new ToolRuntime();
  const host = new PluginHost({ tool_runtime: runtime });
  host.register(createBlogPublicPlugin());
  assert.equal(await host.enable("blog-public"), false);
  assert.match(host.list()[0]?.error ?? "", /ipc_client/);
});
