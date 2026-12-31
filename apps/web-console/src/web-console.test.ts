import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  APP_WEB_CONSOLE_NAME,
  WEB_CONSOLE_ASSETS,
  getWebConsoleAsset,
  listWebConsoleAssets,
} from "./index.ts";
import { FALLBACK_ASSETS, loadWebConsoleAssets } from "./assets.ts";
import { retainAdvancedOverrides, vectorPolicy, vectorRootCount } from "./client/lib/partition-retrieval.ts";
import {
  cancelApproval,
  confirmNote,
  dispatchSseBlock,
  exportContextPackToDirectory,
  fetchAdminPlugins,
  fetchContextPackPreview,
  fetchMissionControl,
  offlineTranslate,
  translationPack,
  patchAdminPlugin,
  profileScenarios,
  previewLocalAgentInstallApi,
  applyLocalAgentInstallApi,
  testEmbeddingModel,
} from "./client/lib/api.ts";
import { canPasteTerminalText } from "./client/lib/terminalMenu.ts";
import { buildAgentStarter, STARTER_AGENTS, trendTickIndices } from "./client/lib/mission-control.ts";
import { computeFocusedSet, computeRadialAtlasLayout } from "./client/lib/atlas-layout.ts";
import { createAtlasPhysicsState, stepAtlasPhysics } from "./client/lib/atlas-physics.ts";
import { computeCitationGuides } from "./client/lib/citation-guides.ts";
import { settingsDestinations } from "./client/lib/settings-search.ts";
import { highlight } from "./client/lib/syntax.ts";
import { normalizeMarkdownSource, parseInline, parseMarkdown } from "./client/lib/markdown.ts";
import { groupSessions, SESSION_GROUP_MODE_ORDER } from "./client/lib/session-grouping.ts";
import {
  buildChatTurns,
  clampSidebarWidth,
  computeActiveTurnIndex,
  extractCleanSnippet,
} from "./client/lib/chat-turns.ts";
import {
  buildPromptHistory,
  canStepPromptHistory,
  eventToKeyCombo,
  findShortcutConflict,
  formatKeyComboCompact,
  formatKeyComboParts,
  matchesKeyCombo,
  normalizeKeyCombo,
  resolveShortcutMap,
  stepPromptHistory,
  validateCustomCombo,
} from "./client/lib/shortcuts.ts";
import {
  buildContextThresholdPresets,
  formatContextTokensShort,
  inferModelMaxContextTokens,
  resolveActiveModelContextLimit,
} from "./client/lib/context-limits.ts";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = join(SRC_DIR, "..");
const CLIENT_DIR = join(SRC_DIR, "client");
const DIST_DIR = join(APP_DIR, "dist");
const HAS_BUILD = existsSync(join(DIST_DIR, "index.html"));

function walk(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(fullPath));
    else if (entry.isFile()) files.push(fullPath);
  }
  return files;
}

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function clientSource(name: string): string {
  return read(join(CLIENT_DIR, name));
}

test("partition settings preview restored directory policies without dropping API-only overrides", () => {
  const roots = [{ embed_enabled: false, embed_default: true }, { embed_enabled: false, embed_default: false }];
  assert.equal(vectorRootCount(roots, vectorPolicy()), 1);
  assert.equal(vectorRootCount(roots, vectorPolicy(false)), 0);
  assert.equal(vectorRootCount(roots, vectorPolicy(true)), 2);
  assert.equal(vectorRootCount([{}, { embed_enabled: false }], "default"), 1);
  const hidden = { vector_min_score: 0, max_chunks_per_doc: 2, rerank_enabled: false, chunk_separator: "\n" };
  assert.deepEqual(retainAdvancedOverrides({ ...hidden, embed_enabled: false, top_k: 2 }), hidden);
  assert.deepEqual(retainAdvancedOverrides(), {});
});

test("model form errors show the admin API detail and preserve the error code", async t => {
  const detail = "服务地址或协议已更改，请填写新服务的 API Key";
  const code = "API_KEY_REQUIRED_ON_ORIGIN_CHANGE";
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: code, detail }, { status: 400 }));
  await assert.rejects(testEmbeddingModel({
    protocol: "openai", base_url: "https://example.test", model_id: "fixture",
  }), { status: 400, code, detail });
});

test("offline selection requests are explicit and cannot fall through to article or model routes", async t => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return init?.body && JSON.parse(String(init.body)).action === "translate"
      ? Response.json({ error: "PACK_REQUIRED" }, { status: 409 }) : Response.json({ state: "absent" });
  });
  await translationPack();
  await assert.rejects(offlineTranslate(["Example"], new AbortController().signal), { code: "PACK_REQUIRED" });
  await translationPack("install");
  await translationPack("cancel");
  await translationPack("remove");
  assert.ok(requests.every(r => r.url === "/api/admin/translation" && r.init?.credentials === "same-origin"));
  assert.deepEqual(requests.map(r => r.init?.body ? JSON.parse(String(r.init.body)) : "status"),
    ["status", { action: "translate", texts: ["Example"] }, { action: "install" }, { action: "cancel" }, { action: "remove" }]);
});

test("desktop context paste accepts a plain line but never submits a terminal command", () => {
  assert.equal(canPasteTerminalText("cd 我的项目"), true);
  for (const value of ["", "x\n", "x\r", "x\ty", "\x1b[200~", "\x9bA", "a\u2028b"]) {
    assert.equal(canPasteTerminalText(value), false);
  }
});

test("official plugin and mission requests use the authenticated same-origin API", async (t) => {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return Response.json({});
  });
  const controller = new AbortController();
  await fetchAdminPlugins(controller.signal);
  await patchAdminPlugin("local-notes", { enabled: false });
  await fetchMissionControl(controller.signal);
  assert.deepEqual(requests.map(({ url, init }) => [url, init?.method ?? "GET", init?.credentials]), [
    ["/api/admin/plugins", "GET", "same-origin"],
    ["/api/admin/plugins/local-notes", "PATCH", "same-origin"],
    ["/api/admin/mission-control", "GET", "same-origin"],
  ]);
  assert.equal(requests[0]?.init?.signal, controller.signal);
  assert.equal(requests[1]?.init?.body, '{"enabled":false}');
  assert.equal(requests[2]?.init?.signal, controller.signal);
});

test("local agent setup ties changes to a reviewed preview and keeps profile-only mode separate", async t => {
  const requested: Array<{ url: string; init?: RequestInit }> = [];
  const preview_hash = "1".repeat(64);
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    requested.push({ url, init });
    return Response.json(requested.length === 1 ? {} : { preview_hash });
  });
  const request = {
    agents: ["dsh-headless" as const], install_mcp: true, install_skill: false, preferences: "read" as const,
  };
  await assert.rejects(previewLocalAgentInstallApi(request), { code: "AGENT_PREVIEW_UNAVAILABLE" });
  const preview = await previewLocalAgentInstallApi(request);
  await applyLocalAgentInstallApi({ ...request, preview_hash: preview.preview_hash });
  assert.equal(requested[1]?.url, "/api/admin/agents/preview");
  assert.equal(requested[2]?.url, "/api/admin/agents/apply");
  assert.deepEqual(JSON.parse(String(requested[2]?.init?.body)), { ...request, preview_hash });
  assert.ok(requested.every(item => item.init?.credentials === "same-origin" && item.init.method === "POST"));
});

test("a context pack cannot silently widen the selected profile, drafts or knowledge scope", async (t) => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const preview_hash = "a".repeat(64);
  const selection = { domain: "writing", include_drafts: false, profile_only: true };
  const profile = { domain_filter: "writing", profile_only: true, include_drafts: false, preview_hash };
  let result: Record<string, unknown> = profile;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return Response.json(result);
  });
  const controller = new AbortController();
  const preview = await fetchContextPackPreview(selection, controller.signal);
  assert.equal(requests[0]?.url, "/api/admin/context-pack/preview?domain=writing&profile_only=1");
  assert.equal(requests[0]?.init?.signal, controller.signal);
  const input = { ...selection, target_dir: "out", preview_hash: preview.preview_hash };
  await exportContextPackToDirectory(input);
  assert.equal(requests[1]?.url, "/api/admin/context-pack/export");
  assert.equal(requests[1]?.init?.method, "POST");
  assert.equal(requests[1]?.init?.credentials, "same-origin");
  assert.deepEqual(JSON.parse(String(requests[1]?.init?.body)), input);
  for (const invalid of [
    { profile_only: false }, { domain_filter: null }, { partition_id: "other" },
    { include_drafts: true }, { preview_hash: undefined },
  ]) {
    result = { ...profile, ...invalid };
    await assert.rejects(fetchContextPackPreview(selection), { code: "CONTEXT_PACK_MISMATCH" });
  }
  result = { ...profile, profile_only: false, include_drafts: true, domain_filter: null, partition_id: "id&1" };
  await fetchContextPackPreview({ partition_id: "id&1", include_drafts: true });
  assert.equal(requests.at(-1)?.url, "/api/admin/context-pack/preview?include_drafts=1&partition_id=id%261");
  const panel = clientSource("components/HarnessSettingsPanels.tsx");
  assert.match(panel, /scenes\.items\.map/);
  assert.doesNotMatch(panel, /CONTEXT_PACK_DOMAIN_OPTIONS|math_modeling|--domain ai_agent/);
  assert.match(panel, /snapshot\?\.request === request/);
  assert.doesNotMatch(panel, /return recommended.length.+antigravity/);
});

test("chat warnings deduplicate equal notices but preserve specific file problems and diagnostic codes", async () => {
  const { chatWarnings } = await import("./client/lib/chatWarnings.ts");
  const rows = chatWarnings(["EXTERNAL_EVIDENCE_UNTRUSTED", "WEB_SEARCH_RESULTS_UNTRUSTED",
    "BUDGET_EXHAUSTED", "TIMEOUT", "TOOL_FAILED:local_notes.write", "APPROVAL_REQUIRED"]);
  assert.deepEqual(rows.map(row => row.label), [
    "含外部资料，请核对来源", "操作超时", "文件写入失败，请查看工具调用详情", "还没有执行回执",
  ]);
  assert.equal(rows[0].info, true);
  assert.equal(rows[3].code, "APPROVAL_REQUIRED");
  assert.match(chatWarnings(["GENERAL_KNOWLEDGE_FALLBACK"])[0].label, /未命中本地资料.*通用知识/);
});

test("cancellation submits only the proposal id and failed writes expose the server receipt", async (t) => {
  const receipt = { message_id: "a", status: "cancelled", text: "已取消", summary: "已取消",
    call_id: "tool-1", tool_name: "local_notes.write" };
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    if (path === "/api/admin/approvals/cancel") {
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), { approval_id: "apr_id" });
      return Response.json({ approval_receipt: receipt });
    }
    assert.equal(JSON.parse(String(init.body)).approval_id, "apr_id");
    return Response.json({ error: "APPROVAL_CANCELLED", approval_receipt: receipt }, { status: 409 });
  });
  assert.deepEqual(await cancelApproval("apr_id"), receipt);
  await assert.rejects(confirmNote({ approval_id: "apr_id" }), { code: "APPROVAL_CANCELLED", receipt });
});

test("patch preview preserves numbered blank lines and file endings, falls back to raw for unknown hunks", async () => {
  const { parsePatchPreview } = await import("./client/lib/patch-preview.ts");
  const start = "--- a/文档.md\n+++ b/文档.md\n";
  const diff = start + "@@ -4,2 +4,1 @@\n-\r\n-old\r\n+new\n\\ No newline at end of file\n";
  assert.deepEqual(parsePatchPreview(diff), { removed: 2, added: 1, rows: [
    { added: false, line: 4, text: "\r" }, { added: false, line: 5, text: "old\r" },
    { added: true, line: 4, text: "new", noNewline: true },
  ] });
  assert.equal(parsePatchPreview(start + "@@ -1,1 +0,0 @@\n-discard\n")?.added, 0);
  assert.equal(parsePatchPreview(diff.replace("-4,2", "-4,4")), undefined);
  assert.equal(parsePatchPreview(diff + "@@ -7,1 +9,0 @@\n-extra\n"), undefined);
  assert.equal(parsePatchPreview("unexpected"), undefined);
});

test("patch approval displays the Diff and backup notice and submits the exact text", async (t) => {
  const dialog = clientSource("components/Dialogs.tsx");
  assert.match(dialog, /research\.patch_note/);
  assert.ok(dialog.includes("核对修订"));
  assert.match(dialog, /showModal\(\)/);
  assert.match(dialog, /cancel\.current\?\.focus/);
  assert.doesNotMatch(dialog, /\/api\/admin\/(notes|verifier)\/confirm/);
  assert.ok(dialog.includes("args.diff_preview"));
  assert.ok(dialog.includes("approval-diff"));
  assert.ok(dialog.includes(".savalet-bak"));
  assert.match(dialog, /isPatch && !diff/);
  assert.match(clientSource("App.tsx"), /原文件备份：\$\{result\.backup_path\}/);

  const args = {
    mode: "patch", workspace_id: "ws_notes", scope: "ws:notes", rel_path: "research.md",
    target_text: "old line\r\n", replacement_text: "", reason: "Remove the obsolete line",
    diff_preview: "--- a/research.md\n+++ b/research.md\n@@ -1,1 +0,0 @@\n-old line\r\n",
  };
  let request: RequestInit | undefined;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/api/admin/notes/confirm");
    request = init;
    return Response.json({ status: "success", rel_path: args.rel_path, backup_path: "research.md.savalet-bak.1" });
  });
  const result = await confirmNote(args);
  assert.equal(request?.credentials, "same-origin");
  assert.deepEqual(JSON.parse(String(request?.body)), args);
  assert.equal(result.backup_path, "research.md.savalet-bak.1");

  await confirmNote({ workspace_id: args.workspace_id, rel_path: args.rel_path, mode: "append", content: "extra" });
  assert.deepEqual(JSON.parse(String(request?.body)), {
    workspace_id: args.workspace_id, rel_path: args.rel_path, content: "extra", mode: "append",
  });
});

test("usage ticks keep both endpoints without crowding the final two dates", () => {
  assert.deepEqual([...trendTickIndices(0)], []);
  assert.deepEqual([...trendTickIndices(7)], [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...trendTickIndices(30)], [0, 7, 15, 22, 29]);
});

test("CLI starter preview narrows brief by partition and carries the selected Agent into annotated drafts", () => {
  const cli = {
    brief_cmd: "bin/savalet.cmd brief",
    outline_cmd: "bin/savalet.cmd outline",
    annotate_cmd: "bin/savalet.cmd annotate",
  };
  const scoped = buildAgentStarter("Claude Code", {
    id: "pt_fixture", name: "Research", scope: "ws:papers", doc_count: 3,
  }, cli);
  assert.ok(scoped.includes('bin/savalet.cmd brief "<任务关键词>" --partition "pt_fixture"'));
  assert.ok(scoped.includes("bin/savalet.cmd outline <doc_id>"));
  assert.ok(scoped.includes("bin/savalet.cmd slice <doc_id>"));
  assert.ok(scoped.includes('bin/savalet.cmd annotate <doc_id> --title "<标题>" --body "<内容>" --agent "Claude Code"'));
  for (const agent of STARTER_AGENTS) {
    const unscoped = buildAgentStarter(agent, undefined, cli);
    assert.ok(unscoped.includes(`--agent "${agent}"`));
    assert.ok(!unscoped.includes("--partition"));
    const english = buildAgentStarter(agent, {
      id: "pt_fixture", name: "Research", scope: "ws:papers", doc_count: 3,
    }, cli, true);
    assert.ok(english.includes('brief "<task keywords>" --partition "pt_fixture"'));
    assert.ok(english.includes(`--agent "${agent}"`));
    assert.doesNotMatch(english, /\p{Script=Han}/u);
  }
});

test("history help explains legacy retention and consent bounds question review to three approved preferences", () => {
  const source = clientSource("components/AgentLearning.tsx");
  assert.match(source, /128 条行为摘要，最长 30 天。摘要不含对话原文，关闭该来源即清除/);
  assert.match(source, /128 behavior summaries per client[^.]*30 days/);
  assert.match(source, /至多 3 条已确认偏好/);
  assert.match(source, /up to 3 approved preferences/);
  assert.match(source, /explanation=.*?[\s\S]*?本机保留去重标识/);
  assert.match(source, /retentionNotice\(en\)\}<\/SettingHelp>/);
});

test("official plugin settings and mission control are wired into the existing owner console", () => {
  const settings = clientSource("components/SettingsModal.tsx");
  const plugins = clientSource("components/PluginsSettingsPanel.tsx");
  const telemetry = clientSource("components/TelemetryView.tsx");
  const mission = clientSource("components/MissionControlPanel.tsx");
  assert.ok(settings.indexOf('id: "orchestration"') < settings.indexOf('id: "plugins"'));
  assert.ok(settings.indexOf('id: "plugins"') < settings.indexOf('id: "interop"'));
  assert.match(settings, /resolvedTab === "plugins" && canManage/);
  assert.match(plugins, /role="switch"[\s\S]*?disabled=\{!plugin.toggleable/);
  assert.match(plugins, /patchAdminPlugin\(plugin.id/);
  assert.match(telemetry, /协作概览/);
  assert.match(telemetry, /用量与日志/);
  assert.match(mission, /navigator.clipboard.writeText\(prompt\)/);
  assert.match(mission, /onReview\(id\)/);
});

test("web console exposes an exact static whitelist", () => {
  assert.equal(APP_WEB_CONSOLE_NAME, "@savalet/app-web-console");
  const assets = listWebConsoleAssets();
  const paths = assets.map((asset) => asset.path);
  assert.equal(new Set(paths).size, paths.length, "路径必须唯一");
  assert.equal(WEB_CONSOLE_ASSETS.size, assets.length);

  for (const required of ["/", "/index.html", "/app.js", "/favicon.svg"]) {
    assert.ok(paths.includes(required), `缺少白名单资源 ${required}`);
  }
  assert.match(getWebConsoleAsset("/")?.content_type ?? "", /text\/html/);
  assert.match(getWebConsoleAsset("/index.html")?.content_type ?? "", /text\/html/);
  assert.match(getWebConsoleAsset("/app.js")?.content_type ?? "", /javascript/);
  assert.match(getWebConsoleAsset("/favicon.svg")?.content_type ?? "", /svg/);

  if (HAS_BUILD) {
    assert.ok(
      paths.some((path) => /^\/assets\/.+\.css$/.test(path)),
      "构建产物应包含 CSS 资源",
    );
    assert.match(read(join(DIST_DIR, "index.html")), /Savalet 知侍/);
  } else {
    assert.deepEqual([...paths].sort(), ["/", "/app.js", "/console.css", "/favicon.svg", "/index.html"]);
  }
});

test("dist loader falls back to the built-in light page when not built", () => {
  const missing = loadWebConsoleAssets(join(APP_DIR, "dist-does-not-exist"));
  assert.equal(missing, FALLBACK_ASSETS);
  assert.equal(FALLBACK_ASSETS.size, 5);
  const html = FALLBACK_ASSETS.get("/index.html")?.body ?? "";
  assert.match(html, /Savalet 知侍/);
  assert.match(html, /pnpm --filter @savalet\/app-web-console build/);
  assert.match(FALLBACK_ASSETS.get("/app.js")?.body ?? "", /\/health/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
  assert.doesNotMatch(html, /https?:\/\/(?:cdn|unpkg|jsdelivr|fonts\.googleapis)/i);
});

test("static asset lookup rejects traversal and unknown files", () => {
  assert.equal(getWebConsoleAsset("../config/savalet.example.yaml"), null);
  assert.equal(getWebConsoleAsset("/../index.html"), null);
  assert.equal(getWebConsoleAsset("/%2e%2e/index.html"), null);
  assert.equal(getWebConsoleAsset("..%5cindex.html"), null);
  assert.equal(getWebConsoleAsset("/missing.js"), null);
  assert.equal(getWebConsoleAsset(""), null);
  assert.equal(getWebConsoleAsset("/index.html\u0000.js"), null);
  assert.equal(getWebConsoleAsset("/".repeat(220)), null);
  assert.equal(getWebConsoleAsset("app.js")?.path, "/app.js");
  assert.equal(getWebConsoleAsset("/%E0%A4%A"), null);
});

test("client source contains no HTML injection sinks, eval or inline styles", () => {
  const files = walk(CLIENT_DIR);
  assert.ok(files.length >= 8);
  for (const file of files) {
    const source = read(file);
    assert.doesNotMatch(source, /dangerouslySetInnerHTML\s*[:=]/, `${file} 使用 dangerouslySetInnerHTML`);
    assert.doesNotMatch(source, /\binnerHTML\b/, `${file} 使用 innerHTML`);
    assert.doesNotMatch(source, /document\.write\s*\(/, `${file} 使用 document.write`);
    assert.doesNotMatch(source, /\beval\s*\(/, `${file} 使用 eval`);
    assert.doesNotMatch(source, /new\s+Function\s*\(/, `${file} 使用 new Function`);
    assert.doesNotMatch(source, /\bstyle\s*=\s*\{/, `${file} 使用内联样式（会违反 CSP）`);
    assert.doesNotMatch(source, /https?:\/\/(?:cdn|unpkg|jsdelivr|cdnjs|fonts\.googleapis)/i, `${file} 引用外链 CDN`);
  }

  const html = read(join(APP_DIR, "index.html"));
  assert.doesNotMatch(html, /https?:\/\/(?:cdn|unpkg|jsdelivr|fonts\.googleapis)/i);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /\sstyle=/i);
});

test("all network calls are centralized with same-origin credentials", () => {
  for (const file of walk(CLIENT_DIR)) {
    if (file.endsWith("api.ts")) continue;
    assert.doesNotMatch(read(file), /\bfetch\s*\(/, `${file} 不应直接调用 fetch`);
  }

  const api = clientSource("lib/api.ts");
  assert.match(api, /credentials:\s*"same-origin"/);
  for (const endpoint of [
    "/api/auth/session",
    "/api/auth/local-bootstrap",
    "/api/auth/login",
    "/api/auth/logout",
    "/health",
    "/api/chat/stream",
    "/api/admin/workspaces",
    "/api/admin/workspaces/inspect",
    "/api/admin/workspaces/pick-folder",
    "/api/admin/knowledge",
    "/api/admin/groups",
    "/api/admin/partitions",
    "/api/admin/logs",
    "/api/admin/scan",
    "/api/admin/catalog",
    "/api/admin/document",
    "/api/admin/profile",
    "/api/admin/profile/export",
    "/api/admin/notes/confirm",
  ]) {
    assert.ok(api.includes(endpoint), `api.ts 缺少端点 ${endpoint}`);
  }
  for (const event of [
    "thinking_delta",
    "thinking_done",
    "tool_start",
    "tool_end",
    "route",
  ]) {
    assert.ok(api.includes(event), `api.ts 缺少 SSE 事件 ${event}`);
  }
  assert.match(api, /params\.set\("q"/, "知识库路径过滤应使用 q 参数");
  assert.match(api, /method:\s*"DELETE"/, "移除工作区应使用 DELETE");
  assert.match(api, /scan\?\.scanned_files/, "应兼容工作区注册响应中的 scan 结果");
});

test("token storage is session-only while localStorage is limited to theme preference", () => {
  const storage = clientSource("lib/storage.ts");
  assert.match(storage, /sessionStorage/);
  assert.ok(!storage.includes("localStorage"), "Token 不得写入 localStorage");
  assert.match(storage, /savalet\.owner_token/);

  const api = clientSource("lib/api.ts");
  assert.ok(!api.includes("localStorage"), "请求层不得持久化任何凭据");

  const theme = clientSource("lib/theme.ts");
  assert.match(theme, /localStorage/);
  assert.match(theme, /savalet\.theme/);
  assert.ok(!theme.includes("owner_token"), "主题模块不得接触 Token");
});

test("workbench keeps guest/owner views, auth flows and evidence interactions", () => {
  const app = clientSource("App.tsx");
  assert.match(app, /publicAccess = !health\?\.desktop_host/);
  assert.match(app, /预览公开问答/);
  assert.doesNotMatch(app, /公开访客|本机回环/);
  assert.match(app, /needsLogin = !ownerView && !publicAccess/);
  assert.match(app, /登录后即可打开个人空间/);
  assert.match(app, /isComposing/);
  assert.match(app, /Shift\+Enter/);
  assert.match(app, /AbortController/);
  assert.match(app, /onCitation/);
  assert.match(app, /受控写入/);
  assert.match(app, /includeDrafts/);
  assert.match(app, /新会话/);

  assert.match(app, /import\("\.\/components\/ProfileView\.tsx"\)/);
  assert.match(app, /<ProfileView\b/);

  const profileView = clientSource("components/ProfileView.tsx");
  assert.match(profileView, /用户画像/);
  assert.match(profileView, /添加偏好/);
  assert.match(profileView, /更新画像/);
  assert.match(profileView, /采纳/);
  assert.match(profileView, /永久忽略/);
  assert.match(profileView, /包含待审建议/);
  assert.match(profileView, /预览 Markdown/);
  assert.match(profileView, /下载 Markdown/);
  assert.match(profileView, /下载 JSON/);

  const dialogs = clientSource("components/Dialogs.tsx");
  assert.match(dialogs, /SAVALET_OWNER_TOKEN/);
  assert.match(dialogs, /HttpOnly/);
  assert.match(dialogs, /确认写入/);

  const markdown = clientSource("components/Markdown.tsx");
  assert.match(markdown, /navigator\.clipboard\.writeText/);
  assert.match(markdown, /citation-chip/);
  assert.match(markdown, /复制/);

  const evidence = clientSource("components/EvidencePanel.tsx");
  assert.match(evidence, /evidence\.title/);
  assert.match(evidence, /evidence\.excerpt/);
  assert.match(evidence, /visibility/);
  assert.match(evidence, /旧后端仅返回 ID/);

  const trace = clientSource("components/TraceTimeline.tsx");
  assert.match(trace, /thinking-block/);
  assert.match(trace, /trace-timeline/);
  assert.match(trace, /tool-step/);
  assert.match(trace, /思考中/);
  assert.match(trace, /展开/);

  const catalog = clientSource("components/CatalogPanel.tsx");
  assert.match(catalog, /fetchCatalog/);
  assert.match(catalog, /offset: page \* PAGE_SIZE/);
  assert.match(catalog, /<PageNav/);
  assert.match(clientSource("components/AnnotationsView.tsx"), /<PageNav/);
  assert.match(catalog, /fetchDocumentSlice/);
  assert.match(catalog, /加载更多行/);
  assert.match(catalog, /已索引/);

  assert.match(app, /onPickFolder=\{handlePickFolder\}/);
  assert.match(app, /await inspectWorkspace\(req\.root_path\)/);
  assert.match(app, /inspection=\{pendingImport\.inspection\}/);
  assert.match(dialogs, /确认让 Savalet 开始阅读此目录/);
  assert.match(dialogs, /作为新的顶级分区根目录/);
  assert.match(dialogs, /添加到已有分区/);
  assert.match(dialogs, /向量化与 API 额度保护策略/);
  assert.match(dialogs, /跳过大文档向量化/);
  assert.match(dialogs, /整个目录仅词法检索/);
  assert.match(dialogs, /import-cost-warn/);
  assert.match(dialogs, /import-confirm-ack/);
  assert.match(profileView, /添加手动偏好/);
  assert.match(app, /TraceTimeline/);
  assert.match(app, /KnowledgeOrgPanel/);
  assert.match(app, /知识库/);

  const korg = clientSource("components/KnowledgeOrgPanel.tsx") + clientSource("components/LibraryDetails.tsx");
  assert.match(korg, /CatalogPanel/);
  assert.match(korg, /向此分区添加目录/);
  assert.match(korg, /新建分组/);
  assert.match(korg, /korg\.ungrouped/);
  assert.match(korg, /libraryList\(groups, partitions, query\)/);
  assert.match(korg, /ConfirmAction/);

  const logsPanel = clientSource("components/LogsPanel.tsx");
  assert.match(logsPanel, /fetchAdminLogs/);
  assert.match(logsPanel, /运行与诊断日志/);
});

test("safe markdown parser renders citations without trusting raw HTML", () => {
  const blocks = parseMarkdown(
    [
      "# 标题",
      "",
      "- 第一项",
      "- 第二项 [ev_abc123]",
      "",
      "1. 有序一",
      "2. 有序二",
      "",
      "> 引用一句话",
      "",
      "```ts",
      "const value = 1;",
      "```",
      "",
      "普通段落 **加粗** 与 `代码`。",
    ].join("\n"),
  );

  assert.equal(blocks[0]?.kind, "heading");
  const list = blocks.find((block) => block.kind === "list" && block.ordered === false);
  assert.ok(list);
  assert.equal(list.kind === "list" ? list.items.length : 0, 2);
  assert.ok(blocks.some((block) => block.kind === "list" && block.ordered));
  assert.ok(blocks.some((block) => block.kind === "quote"));
  const code = blocks.find((block) => block.kind === "code");
  assert.ok(code && code.kind === "code" && code.lang === "ts");
  assert.match(code.kind === "code" ? code.code : "", /const value = 1;/);

  const citationTokens = parseInline("见 [ev_abc123] 与普通文字");
  assert.ok(citationTokens.some((token) => token.kind === "citation" && token.evidenceId === "ev_abc123"));

  const rawHtml = parseInline("<script>alert(1)</script>");
  assert.ok(rawHtml.every((token) => token.kind !== "link"));
  assert.equal(
    rawHtml.map((token) => (token.kind === "text" ? token.text : token.kind)).join(""),
    "<script>alert(1)</script>",
  );

  const unsafeLink = parseInline("[点我](javascript:alert(1))");
  assert.ok(unsafeLink.every((token) => token.kind !== "link"), "危险协议必须退化为纯文本");

  const safeLink = parseInline("[博客](https://infinitescope.site/blog)");
  assert.ok(safeLink.some((token) => token.kind === "link" && token.href.startsWith("https://")));
});

test("GFM tables, Chinese punctuation bold and strikethrough render as safe tokens", () => {
  const blocks = parseMarkdown(
    [
      "| 名称 | 说明 | 数量 |",
      "| :--- | :---: | ---: |",
      "| **知侍** | `RAG` 检索 | 3 |",
      "| 证据 | [ev_abc123] | 1 |",
    ].join("\n"),
  );
  const table = blocks.find((block) => block.kind === "table");
  assert.ok(table && table.kind === "table", "应解析出 GFM 表格");
  if (table.kind !== "table") return;
  assert.equal(table.header.length, 3);
  assert.deepEqual(table.align, ["left", "center", "right"]);
  assert.equal(table.rows.length, 2);
  const firstRow = table.rows[0];
  assert.ok(firstRow?.[0]?.some((token) => token.kind === "strong"));
  assert.ok(firstRow?.[1]?.some((token) => token.kind === "code"));
  assert.ok(table.rows[1]?.[1]?.some((token) => token.kind === "citation"));

  const list = parseMarkdown("1. **标题**：正文（含中文括号）\n2. ~~旧结论~~ 与新结论");
  const first = list[0];
  assert.ok(first && first.kind === "list" && first.ordered);
  if (first.kind !== "list") return;
  const firstTokens = first.items[0]?.tokens ?? [];
  assert.equal(firstTokens[0]?.kind, "strong");
  assert.ok(
    firstTokens.every((token) => token.kind !== "text" || !token.text.includes("**")),
    "加粗闭合后不得残留裸 **",
  );
  const strikeTokens = first.items[1]?.tokens ?? [];
  assert.ok(strikeTokens.some((token) => token.kind === "strike"));

  const multiple = parseInline("请记住：**重要**，第二点 **也要加粗**，以及 *斜体*。");
  const strongCount = multiple.filter((token) => token.kind === "strong").length;
  assert.equal(strongCount, 2);
  assert.ok(multiple.some((token) => token.kind === "em"));
  assert.ok(
    multiple.every((token) => token.kind !== "text" || !token.text.includes("**")),
    "多段中文加粗不应残留标记",
  );
});

test("defensive markdown normalizer extracts answer from cached JSON wrappers", () => {
  assert.equal(
    normalizeMarkdownSource('{"answer":"第一段\\n\\n第二段"}'),
    "第一段\n\n第二段",
  );
  assert.equal(
    normalizeMarkdownSource('{"answer":"未完成\\n\\n第二段'),
    "未完成\n\n第二段",
  );
  assert.equal(normalizeMarkdownSource("普通正文 **加粗**"), "普通正文 **加粗**");

  const truncatedBlocks = parseMarkdown(
    normalizeMarkdownSource('{"answer":"## 标题\\n\\n- 第一项\\n- 第二项"}'),
  );
  assert.ok(truncatedBlocks.some((block) => block.kind === "heading"));
  assert.ok(truncatedBlocks.some((block) => block.kind === "list"));
  const rendered = JSON.stringify(truncatedBlocks);
  assert.ok(!rendered.includes('{"answer"'), "不得把原始 JSON 包裹渲染给用户");
  assert.ok(!rendered.includes("\\n"), "不得把字面量 \\n 暴露给用户");
});

test("SSE thinking and tool events are mapped into trace steps", () => {
  const routes: Array<{ route: string; reason: string; model_tier: string }> = [];
  const thinking: string[] = [];
  const thinkingDone: Array<{ text: string; duration_ms: number }> = [];
  const starts: Array<Record<string, unknown>> = [];
  const ends: Array<Record<string, unknown>> = [];
  const deltas: string[] = [];

  dispatchSseBlock(
    'event: route\ndata: {"route":"LOCAL_RAG","reason":"命中私有笔记","model_tier":"main"}',
    { onRoute: (payload) => routes.push(payload) },
  );
  dispatchSseBlock(
    'event: thinking_delta\ndata: {"text":"先检查目录…"}',
    { onThinkingDelta: (text) => thinking.push(text) },
  );
  dispatchSseBlock(
    'event: thinking_done\ndata: {"text":"先检查目录…再检索","duration_ms":2100}',
    { onThinkingDone: (payload) => thinkingDone.push(payload) },
  );
  dispatchSseBlock(
    'event: tool_start\ndata: {"call_id":"c1","tool_name":"index.search","label":"检索笔记","summary":"Tarjan"}',
    { onToolStart: (step) => starts.push(step as unknown as Record<string, unknown>) },
  );
  dispatchSseBlock(
    'event: tool_end\ndata: {"call_id":"c1","tool_name":"index.search","label":"检索笔记","status":"success","duration_ms":42,"result_summary":"命中 3 条","preview":"路径：notes/tarjan.md"}',
    { onToolEnd: (step) => ends.push(step as unknown as Record<string, unknown>) },
  );
  dispatchSseBlock('event: delta\ndata: {"text":"正文"}', {
    onDelta: (text) => deltas.push(text),
  });
  dispatchSseBlock('event: text_delta\ndata: {"text":"续写"}', {
    onDelta: (text) => deltas.push(text),
  });
  dispatchSseBlock("event: thinking_delta\ndata: {oops}", {
    onThinkingDelta: () => {
      throw new Error("损坏事件不应触发处理");
    },
  });

  const done: Array<{ answer?: { reasoning?: string; trace?: Array<{ call_id: string }> } }> = [];
  dispatchSseBlock(
    'event: done\ndata: {"answer":{"text":"完成","reasoning":"最终思考","trace":[{"call_id":"c1","tool_name":"index.search","label":"检索笔记","summary":"Tarjan","status":"success"}]}}',
    { onDone: (payload) => done.push(payload) },
  );

  assert.deepEqual(routes, [
    { route: "LOCAL_RAG", reason: "命中私有笔记", model_tier: "main" },
  ]);
  assert.deepEqual(thinking, ["先检查目录…"]);
  assert.deepEqual(thinkingDone, [{ text: "先检查目录…再检索", duration_ms: 2100 }]);
  assert.equal(starts[0]?.status, "running");
  assert.equal(starts[0]?.call_id, "c1");
  assert.equal(ends[0]?.status, "success");
  assert.equal(ends[0]?.duration_ms, 42);
  assert.equal(ends[0]?.preview, "路径：notes/tarjan.md");
  assert.deepEqual(deltas, ["正文", "续写"]);
  assert.equal(done[0]?.answer?.reasoning, "最终思考");
  assert.equal(done[0]?.answer?.trace?.[0]?.call_id, "c1");
});

test("owner reply feedback, calibration and recall notebook use the central API", () => {
  const app = clientSource("App.tsx");
  const card = clientSource("components/ChatFeedback.tsx");
  const notebook = clientSource("components/RecallMissNotebook.tsx");
  const recall = clientSource("components/RecallTestPanel.tsx");
  const api = clientSource("lib/api.ts");
  const styles = clientSource("styles.css");

  assert.match(app, /!message\.streaming[\s\S]*?ownerView && message\.calibration\?\.level === "weak"/);
  assert.match(app, /ownerView && !message\.error && message\.text\.trim\(\)[\s\S]*?<ChatFeedback/);
  assert.match(app, /calibration: msg\.calibration/);
  assert.match(app, /calibration: answer\.calibration/);
  assert.match(app, /done\.session_context\?\.assistant_message_id/);
  assert.match(app, /item\.routed_to === "annotation".*item\.routed_to === "profile".*refreshSidebar/);
  for (const reason of ["wrong_understanding", "outdated_source", "missed_retrieval", "style_or_term"]) {
    assert.ok(card.includes(reason));
  }
  assert.match(card, /message\.evidences/);
  assert.match(card, /aria-pressed=\{reason === value\}/);
  assert.match(card, /maxLength=\{1000\}/);
  assert.match(card, /submitChatFeedback\(/);
  assert.match(recall, /<RecallMissNotebook[\s\S]*?setQuery\(missedQuery\)/);
  assert.match(notebook, /fetchChatFeedback\("missed_retrieval"\)/);
  assert.match(notebook, /deleteChatFeedback\(id\)/);
  assert.match(api, /"\/api\/admin\/chat\/feedback"/);
  assert.match(styles, /\.v2-cal-pill/);
  assert.match(styles, /\.v2-fb-card/);

  const payload = {
    answer: { calibration: { level: "weak", matched_docs: 1, reason: "partial_overlap" } },
    session_context: { assistant_message_id: "msg_a_1" },
  };
  let completed: unknown;
  dispatchSseBlock("event: done\ndata: " + JSON.stringify(payload), {
    onDone: (response) => { completed = response; },
  });
  assert.deepEqual(completed, payload);
});

test("built assets satisfy strict CSP and contain no injection sinks", { skip: !HAS_BUILD }, () => {
  const html = read(join(DIST_DIR, "index.html"));
  assert.match(html, /<script type="module"[^>]+src="\/app\.js"/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /<style[\s>]/i);
  assert.doesNotMatch(html, /\sstyle=/i);
  assert.doesNotMatch(html, /\son\w+\s*=/i);
  assert.doesNotMatch(html, /https?:\/\//i);

  // The tiny bootstrap, workbench, companion and shared API now load independently.
  const application = walk(DIST_DIR).filter(path =>
    path.endsWith(".js") && !/[\\/](?:vendor|syntax)-[^/\\]+\.js$/.test(path));
  const appJs = application.map(read).join("\n");
  for (const sink of ["dangerouslySetInnerHTML", "innerHTML", "document.write", "eval(", "new Function"]) {
    assert.ok(!appJs.includes(sink), `业务脚本含禁用片段：${sink}`);
  }
  assert.ok(appJs.includes("/api/auth/session"));
  assert.ok(appJs.includes("/api/auth/local-bootstrap"));
  assert.ok(appJs.includes("/api/chat/stream"));
  assert.ok(appJs.includes("/api/admin/catalog"));
  assert.ok(appJs.includes("/api/admin/document"));
  assert.ok(appJs.includes("/api/admin/workspaces/pick-folder"));
  assert.ok(appJs.includes("thinking_delta"));
  assert.ok(appJs.includes("tool_start"));
  assert.ok(appJs.includes("localStorage"), "仅允许主题偏好使用 localStorage");

  for (const file of walk(DIST_DIR)) {
    if (extname(file) === ".js") {
      const script = read(file);
      assert.ok(!script.includes("eval("), `${file} 不应包含 eval(`);
      assert.ok(!script.includes("new Function"), `${file} 不应包含 new Function`);
      assert.doesNotMatch(script, /https?:\/\/(?:cdn|unpkg|jsdelivr|cdnjs|fonts\.googleapis)/i);
    }
    if (extname(file) === ".css") {
      assert.doesNotMatch(read(file), /url\(\s*["']?https?:/i, "CSS 不得引用外链资源");
    }
  }

  // React 和语法高亮运行时内部使用 HTML 属性名。所有产物仍检查动态脚本与外部引用。
  const vendorDir = join(DIST_DIR, "chunks");
  if (existsSync(vendorDir)) {
    const vendor = walk(vendorDir).find((file) => file.endsWith(".js"));
    if (vendor) assert.ok(read(vendor).length > 0);
  }
});

test("secondary views load separately and are included in the server asset allowlist", { skip: !HAS_BUILD }, () => {
  const html = read(join(DIST_DIR, "index.html"));
  const entry = read(join(DIST_DIR, "app.js"));
  const workbench = entry.match(/chunks\/App-[\w-]+\.js/)?.[0];
  const floating = entry.match(/chunks\/Companion-[\w-]+\.js/)?.[0];
  assert.ok(workbench && floating && entry.includes("__SAVALET_COMPANION__"));
  const appJs = getWebConsoleAsset("/" + workbench)?.body;
  const companion = getWebConsoleAsset("/" + floating)?.body;
  assert.ok(appJs && companion);
  assert.ok(!html.includes(floating) && !html.includes(workbench));
  assert.doesNotMatch(companion, /chunks\/(?:App|TerminalView|SettingsModal)-/);
  for (const name of ["SettingsModal", "ProfileView", "TelemetryView", "DiscoveryView", "AtlasView", "AnnotationsView"]) {
    const chunk = appJs.match(new RegExp("chunks/" + name + "-[A-Za-z0-9_-]+\\.js"))?.[0];
    assert.ok(chunk, name + " should have a separate module");
    assert.ok(!html.includes(chunk), name + " should not be preloaded");
    const asset = getWebConsoleAsset("/" + chunk);
    assert.ok(asset?.body);
    assert.doesNotMatch(asset.body, /dangerouslySetInnerHTML|innerHTML|document\.write/);
  }
});

test("WebUI v2.3 wires G1-G5 capabilities and enforces click-only evidence navigation", () => {
  const app = clientSource("App.tsx");
  assert.match(app, /TelemetryView/);
  assert.match(app, /SettingsModal/);
  assert.match(app, /ComposerBar/);
  assert.match(app, /model_override/);
  assert.match(app, /permission_mode/);
  assert.match(app, /attachment_ids/);
  assert.ok(
    !app.includes("onCitationHover"),
    "v2.3 证据跳转必须改为点击触发，禁止悬停触发右侧滚动",
  );

  const api = clientSource("lib/api.ts");
  assert.ok(api.includes("/api/admin/telemetry/agents"));
  assert.ok(api.includes("/api/admin/attachments"));

  const composer = clientSource("components/ComposerBar.tsx");
  assert.match(composer, /v2-ctx-gauge-svg/);
  assert.match(composer, /立即手动压缩/);
  assert.match(clientSource("components/ComposerMenus.tsx"), /严格只读/);

  const settings = clientSource("components/SettingsModal.tsx");
  const i18n = clientSource("lib/i18n.ts");
  assert.match(`${settings}\n${i18n}`, /跟随系统/);
  assert.match(settings, /LogsPanel/);
  assert.match(settings, /ModelConfigPanel/);
  assert.match(settings, /模型配置/);

  const picker = clientSource("components/ModelPickerPopover.tsx");
  assert.match(picker, /添加模型/);
  assert.match(picker, /开启智能路由/);
  assert.match(picker, /搜索模型/);
  assert.match(picker, /收藏/);

  const configPanel = clientSource("components/ModelConfigPanel.tsx");
  assert.match(configPanel, /OpenAI 兼容/);
  assert.match(configPanel, /Anthropic/);
  assert.match(configPanel, /Gemini/);
  assert.match(configPanel, /1\. 测试连接/);
  assert.match(configPanel, /2\. 保存并启用模型/);
  assert.match(configPanel, /1\. 测试向量连接/);
  assert.match(configPanel, /2\. 保存并应用/);
  assert.match(configPanel, /应用仅关键词检索/);
  assert.match(configPanel, /应用本地哈希/);
  assert.match(configPanel, /changes_index/);
  assert.doesNotMatch(configPanel, /立即热生效/);

  // Knowledge Atlas 入口必须置于「调用监测」与「用户画像」之间，并接入双视角 API
  assert.match(app, /AtlasView/);
  const idxTelemetry = app.indexOf('t(language, "nav.telemetry")');
  const idxAtlas = app.indexOf('t(language, "nav.atlas")');
  const idxProfile = app.indexOf('t(language, "nav.profile")');
  assert.ok(
    idxTelemetry > 0 && idxAtlas > idxTelemetry && idxProfile > idxAtlas,
    "左侧栏「图谱」按钮必须位于「调用监测」与「用户画像」之间",
  );
  assert.ok(api.includes("/api/admin/atlas"));
  assert.ok(api.includes("/api/admin/atlas/refresh"));
  assert.ok(api.includes("/api/admin/atlas/nodes/"));
  assert.ok(api.includes("/api/atlas"));
  assert.ok(api.includes("/api/atlas/document"));

  const atlasView = clientSource("components/AtlasView.tsx");
  assert.match(atlasView, /语义主题/);
  assert.match(atlasView, /分区结构/);
  assert.match(atlasView, /分区 \+ 语义/);
  assert.match(atlasView, /当前节点/);
  assert.match(atlasView, /图谱选项/);
  assert.match(atlasView, /图层与聚焦/);
  assert.match(atlasView, /动效与引力/);
  assert.match(atlasView, /维护与分享/);
  assert.match(atlasView, /重新归纳/);
  assert.match(atlasView, /增量更新/);

  const telemetryView = clientSource("components/TelemetryView.tsx");
  assert.match(telemetryView, /HelpCircleIcon/);
  assert.match(telemetryView, /节省 Token 统计口径/);
  assert.match(telemetryView, /tel-donut-svg/);
  assert.match(telemetryView, /tel-trend-svg/);
  assert.match(telemetryView, /工具分布/);
  assert.match(telemetryView, /全部调用日志/);
  assert.match(telemetryView, /DEFAULT_VISIBLE_LOGS/);
});

test("radial atlas layout computes concentric orbits, drill-down and N-hop focus", () => {
  const layout = computeRadialAtlasLayout({
    schema_version: "savalet.knowledge_atlas.v1",
    audience: "owner",
    readonly: false,
    mode: "semantic",
    partition_id: null,
    partition_name: "全部知识库",
    center_id: "center:root",
    generated_at: "2026-11-26T00:00:00.000Z",
    sync: {
      compiling: false,
      compiler: "deterministic_semantic",
      degraded: false,
      pending_docs: 0,
      last_compiled_at: "2026-11-26T00:00:00.000Z",
      source_snapshot: "sha256:test",
    },
    stats: {
      total_docs: 2,
      visible_docs: 2,
      domains: 1,
      topics: 1,
      tags: 1,
      pinned: 1,
      recently_active_docs: 1,
    },
    partitions: [],
    nodes: [
      { id: "center:root", kind: "center", ring: 0, label: "全部知识库", parent_id: null, doc_count: 2, weight: 2, pinned: false },
      { id: "domain:ai", kind: "domain", ring: 1, label: "AI", parent_id: "center:root", doc_count: 2, weight: 2, pinned: true },
      { id: "topic:rag", kind: "topic", ring: 2, label: "RAG", parent_id: "domain:ai", doc_count: 2, weight: 2, pinned: false },
      { id: "doc:d1", kind: "document", ring: 3, label: "RAG 实践", parent_id: "topic:rag", doc_count: 1, weight: 1, pinned: false, doc_id: "d1" },
      { id: "doc:d2", kind: "document", ring: 3, label: "向量索引", parent_id: "topic:rag", doc_count: 1, weight: 1, pinned: false, doc_id: "d2" },
      { id: "tag:rag", kind: "tag", ring: 4, label: "#rag", parent_id: null, doc_count: 2, weight: 2, pinned: false },
    ],
    edges: [
      { id: "e1", source: "center:root", target: "domain:ai", kind: "hierarchy", weight: 2 },
      { id: "e2", source: "domain:ai", target: "topic:rag", kind: "hierarchy", weight: 2 },
      { id: "e3", source: "topic:rag", target: "doc:d1", kind: "hierarchy", weight: 1 },
      { id: "e4", source: "topic:rag", target: "doc:d2", kind: "hierarchy", weight: 1 },
      { id: "e5", source: "doc:d1", target: "tag:rag", kind: "tag", weight: 1 },
    ],
  });

  const center = layout.nodeById.get("center:root");
  const domain = layout.nodeById.get("domain:ai");
  const topic = layout.nodeById.get("topic:rag");
  const doc1 = layout.nodeById.get("doc:d1");
  const tag = layout.nodeById.get("tag:rag");
  assert.ok(center && domain && topic && doc1 && tag);
  assert.equal(center.x, 0);
  assert.equal(center.y, 0);
  assert.ok(domain.orbit >= domain.bandMin && domain.orbit <= domain.bandMax);
  assert.ok(topic.orbit >= topic.bandMin && topic.orbit <= topic.bandMax);
  assert.ok(doc1.orbit >= doc1.bandMin && doc1.orbit <= doc1.bandMax);
  assert.ok(domain.orbit < topic.orbit && topic.orbit < doc1.orbit && doc1.orbit < tag.orbit);
  assert.ok(domain.radius <= 12.5 && topic.radius <= 7.6 && doc1.radius <= 4.4);

  // 验证平滑协同微动效与引力响应 240 帧数值稳定性：节点平稳缓慢运行且始终约束在轨道带内
  const physics = createAtlasPhysicsState(layout);
  const startDomainX = physics.bodies[physics.indexById.get("domain:ai")!]!.x;
  const startDomainY = physics.bodies[physics.indexById.get("domain:ai")!]!.y;
  for (let frame = 0; frame < 240; frame += 1) {
    stepAtlasPhysics(physics, 0.033, { motionEnabled: true, gravityEnabled: true });
  }
  const movedDomain = physics.bodies[physics.indexById.get("domain:ai")!]!;
  assert.ok(Number.isFinite(movedDomain.x) && Number.isFinite(movedDomain.y));
  assert.ok(
    Math.hypot(movedDomain.x - startDomainX, movedDomain.y - startDomainY) > 0.5,
    "开启平稳微动效后节点应产生缓慢连续位移",
  );
  for (const body of physics.bodies) {
    if (body.visualRing === 0) continue;
    const r = Math.hypot(body.x, body.y);
    assert.ok(
      r >= body.bandMin - 0.5 && r <= body.bandMax + 0.5,
      `节点 ${body.id} 应约束在所属轨道带 [${body.bandMin}, ${body.bandMax}] 内，实际 ${r}`,
    );
  }

  // 密集知识库全景外层密度控制（避免外圈密密麻麻）
  const denseNodes = [
    { id: "center:root", kind: "center" as const, ring: 0 as const, label: "All", parent_id: null, doc_count: 90, weight: 90, pinned: false },
    { id: "domain:a", kind: "domain" as const, ring: 1 as const, label: "A", parent_id: "center:root", doc_count: 90, weight: 90, pinned: false },
    { id: "topic:t1", kind: "topic" as const, ring: 2 as const, label: "T1", parent_id: "domain:a", doc_count: 90, weight: 90, pinned: false },
    ...Array.from({ length: 90 }, (_, i) => ({
      id: `doc:d_${i}`,
      kind: "document" as const,
      ring: 3 as const,
      label: `Doc ${i}`,
      parent_id: "topic:t1",
      doc_count: 1,
      weight: 1,
      pinned: i === 0,
      doc_id: `d_${i}`,
    })),
  ];
  const denseLayout = computeRadialAtlasLayout({
    schema_version: "savalet.knowledge_atlas.v1",
    audience: "owner",
    readonly: false,
    mode: "semantic",
    partition_id: null,
    partition_name: "All",
    center_id: "center:root",
    generated_at: "2026-11-26T00:00:00.000Z",
    sync: { compiling: false, compiler: "deterministic_semantic", degraded: false, pending_docs: 0, last_compiled_at: null, source_snapshot: "s" },
    stats: { total_docs: 90, visible_docs: 90, domains: 1, topics: 1, tags: 0, pinned: 1, recently_active_docs: 0 },
    partitions: [],
    nodes: denseNodes,
    edges: [],
  });
  const shownDocs = denseLayout.nodes.filter((n) => n.node.kind === "document");
  assert.ok(shownDocs.length <= 56, "全景外层应自动控制密度上限避免密密麻麻");
  assert.ok(shownDocs.some((n) => n.node.id === "doc:d_0"), "钉选文档在密度收敛时必须保留");
  assert.ok(denseLayout.hiddenDocsTotal >= 34);

  const focused = computeFocusedSet(
    {
      schema_version: "savalet.knowledge_atlas.v1",
      audience: "owner",
      readonly: false,
      mode: "semantic",
      partition_id: null,
      partition_name: "全部知识库",
      center_id: "center:root",
      generated_at: "2026-11-26T00:00:00.000Z",
      sync: { compiling: false, compiler: "deterministic_semantic", degraded: false, pending_docs: 0, last_compiled_at: null, source_snapshot: "s" },
      stats: { total_docs: 1, visible_docs: 1, domains: 1, topics: 1, tags: 1, pinned: 0, recently_active_docs: 0 },
      partitions: [],
      nodes: [
        { id: "center:root", kind: "center", ring: 0, label: "R", parent_id: null, doc_count: 1, weight: 1, pinned: false },
        { id: "domain:ai", kind: "domain", ring: 1, label: "AI", parent_id: "center:root", doc_count: 1, weight: 1, pinned: false },
        { id: "topic:rag", kind: "topic", ring: 2, label: "RAG", parent_id: "domain:ai", doc_count: 1, weight: 1, pinned: false },
        { id: "doc:d1", kind: "document", ring: 3, label: "D1", parent_id: "topic:rag", doc_count: 1, weight: 1, pinned: false },
      ],
      edges: [
        { id: "e1", source: "center:root", target: "domain:ai", kind: "hierarchy", weight: 1 },
        { id: "e2", source: "domain:ai", target: "topic:rag", kind: "hierarchy", weight: 1 },
        { id: "e3", source: "topic:rag", target: "doc:d1", kind: "hierarchy", weight: 1 },
      ],
    },
    "doc:d1",
    1,
  );
  assert.ok(focused.has("doc:d1") && focused.has("topic:rag") && focused.has("domain:ai") && focused.has("center:root"));
});

test("composer bar exposes owner-only knowledge-only strict grounding switch", () => {
  const composer = clientSource("components/ComposerBar.tsx");
  assert.match(composer, /仅限知识库内回答/);
  assert.match(composer, /role="switch"/);
  assert.match(composer, /aria-checked=\{strictGrounding\}/);

  const app = clientSource("App.tsx");
  assert.match(app, /strict_grounding:\s*strictGrounding/);
  assert.match(app, /chatWarnings\(message\.warnings, message\.trace, language === "en"\)/);

  const profileView = clientSource("components/ProfileView.tsx");
  assert.match(profileView, /本地归纳/);
  assert.match(profileView, /useScenarios\(entries\)/);
  assert.doesNotMatch(profileView, /SCENARIO_DOMAINS|数学建模与科研|开源与工程|domain:open_source|电子电路|preset\.scope/);
  const manager = clientSource("components/ProfileScenarios.tsx");
  assert.match(manager, /profileScenarios\(change\)/);
  assert.match(manager, /action: "delete"/);
  assert.match(manager, /action: "update"/);
});

test("profile scenario proposals stay out of scope pickers until the owner accepts them", async t => {
  const scope = "domain:s_" + "1".repeat(32);
  const suggested = { scope, label: "图书借阅", keywords: ["图书馆"], custom: false,
    suggestion: { conversations: 2, documents: 3, drafts: 1 } };
  const requests: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/api/admin/profile/scenarios");
    assert.equal(init.credentials, "same-origin");
    if (!init.body) return Response.json({ scenarios: [suggested] });
    assert.equal(init.method, "POST");
    requests.push(JSON.parse(String(init.body)));
    return Response.json({ scenarios: [] });
  });
  assert.deepEqual(await profileScenarios(), [suggested]);
  await profileScenarios({ action: "accept", scope });
  await profileScenarios({ action: "accept", scope, label: "借阅记录", keywords: ["续借"] });
  await profileScenarios({ action: "dismiss", scope });
  assert.deepEqual(requests, [
    { action: "accept", scope },
    { action: "accept", scope, label: "借阅记录", keywords: ["续借"] },
    { action: "dismiss", scope },
  ]);
  const scenes = clientSource("components/ProfileScenarios.tsx");
  assert.match(scenes, /data\.filter\(item => !item\.suggestion\)/);
  assert.match(scenes, /action: "accept", scope: editing\.scope/);
  assert.match(scenes, /decide\("dismiss"\)/);
  assert.match(clientSource("components/HarnessSettingsPanels.tsx"), /scenes\.items/);
  const view = clientSource("components/ProfileView.tsx");
  assert.match(view, /ScenarioSuggestions suggestions=\{scenes\.suggestions\}/);
  assert.match(view, /if \(!accepted\) return;\s*onRefresh\(\)/);
  assert.match(view, /activeTab !== "draft" \|\| selectedScope === "all" \|\| entry\.scope === selectedScope/);
});

test("redesigned User Profile workbench exposes 7 categories, terminology builder, inline edit/restore APIs, and calm non-nagging UX", () => {
  const profileView = clientSource("components/ProfileView.tsx");
  for (const label of [
    "术语与简称",
    "专业语境",
    "回答风格",
    "工程习惯",
    "关注领域",
    "工作流",
    "硬性边界",
    "简称 / 别称",
    "新建场景",
    "管理场景",
    "手动设定立即生效且优先于系统归纳",
    "转为手动保护",
    "自动归纳",
    "待审建议",
    "永久忽略",
    "演化更新",
    "已忽略记录",
    "恢复",
  ]) {
    assert.ok(profileView.includes(label), `ProfileView.tsx 缺少关键交互或分类：${label}`);
  }
  assert.ok(
    !profileView.includes("这是 Savalet 智能获取的您关于"),
    "新版画像不得保留重复的冗长草稿横幅",
  );

  const api = clientSource("lib/api.ts");
  assert.match(api, /export async function fetchProfileSnapshot/);
  assert.match(api, /export async function updateProfileEntry/);
  assert.match(api, /method:\s*"PATCH"/);
  assert.match(api, /export async function restoreProfileEntry/);
  assert.ok(api.includes("/api/admin/profile/restore"), "api.ts 缺少恢复端点");
  assert.ok(api.includes("purge_tombstone=1"), "deleteProfileEntry 应支持 purge_tombstone 参数");

  const app = clientSource("App.tsx");
  assert.match(app, /<ProfileView/);
  assert.match(app, /handleUpdateProfileEntry/);
  assert.match(app, /handleRestoreProfileEntry/);
  assert.match(app, /aria-label="偏好建议"/);
  assert.match(
    app,
    /<span className="v2-nav-pill">\s*\{t\(language,\s*"nav\.pendingCount",\s*\{\s*n:\s*draftProfileCount\s*\}\)\}\s*<\/span>/,
    "侧栏待审画像角标应保持温和非打扰样式",
  );

  const styles = clientSource("styles.css");
  assert.ok(!styles.includes("var(--bg-canvas)"), "styles.css 不得引用未定义的 --bg-canvas 变量");
  assert.match(styles, /\.prof-term-grid/);
  assert.match(styles, /\.prof-preview-code/);
  assert.match(styles, /\.prof-ignored-drawer/);
  assert.match(styles, /\.prof-hint-chip/);
});

test("hand-drawn citation guide overlay wires topbar button left of theme toggle and builds natural curves", () => {
  const app = clientSource("App.tsx");
  const idxGuide = app.indexOf("GuideArrowIcon");
  const idxGuideBtn = app.indexOf("v2-guide-toggle");
  const idxThemeBtn = app.lastIndexOf("toggleQuickTheme");
  assert.ok(idxGuide > 0, "App.tsx 应引入 GuideArrowIcon");
  assert.ok(
    idxGuideBtn > 0 && idxThemeBtn > idxGuideBtn,
    "辅助线按钮必须位于右上角深色模式切换按钮左侧",
  );
  assert.match(app, /CitationGuideOverlay/);
  assert.ok(!app.includes("onCitationHover"), "新增辅助线不得破坏点击式证据定位契约");

  const markdown = clientSource("components/Markdown.tsx");
  assert.match(markdown, /data-evidence-id=\{token\.evidenceId\}/);

  const evidencePanel = clientSource("components/EvidencePanel.tsx");
  assert.match(evidencePanel, /data-evidence-id=\{evidence\.evidence_id\}/);
  assert.match(evidencePanel, /取消选中/);

  const chatBounds = { left: 260, right: 900, top: 60, bottom: 680, width: 640, height: 620 };
  const rightBounds = { left: 920, right: 1270, top: 96, bottom: 780, width: 350, height: 684 };

  const curves = computeCitationGuides({
    chatBounds,
    rightBounds,
    focusedEvidenceId: "ev_a",
    citations: [
      {
        evidenceId: "ev_a",
        rect: { left: 520, right: 590, top: 210, bottom: 233, width: 70, height: 23 },
        crowdedRight: true,
      },
      {
        evidenceId: "ev_a",
        rect: { left: 600, right: 670, top: 340, bottom: 363, width: 70, height: 23 },
      },
      {
        evidenceId: "ev_b",
        rect: { left: 540, right: 610, top: 420, bottom: 443, width: 70, height: 23 },
      },
      // 被底部输入框遮挡或滚出可视区的标签应被过滤
      {
        evidenceId: "ev_b",
        rect: { left: 540, right: 610, top: 710, bottom: 733, width: 70, height: 23 },
      },
    ],
    cards: [
      {
        evidenceId: "ev_a",
        rect: { left: 934, right: 1254, top: 180, bottom: 320, width: 320, height: 140 },
      },
      {
        evidenceId: "ev_b",
        rect: { left: 934, right: 1254, top: 340, bottom: 480, width: 320, height: 140 },
      },
    ],
  });

  assert.equal(curves.length, 3, "可视区内 3 枚有效标签应生成 3 条辅助线，越界标签应被过滤");
  const focusedCurves = curves.filter((c) => c.evidenceId === "ev_a");
  assert.equal(focusedCurves.length, 2);
  assert.ok(focusedCurves.every((c) => c.focused && !c.dimmed));
  assert.notEqual(
    focusedCurves[0]!.endY,
    focusedCurves[1]!.endY,
    "指向同一证据卡的多条辅助线终点应自动错开",
  );
  const dimmedCurve = curves.find((c) => c.evidenceId === "ev_b");
  assert.ok(dimmedCurve && dimmedCurve.dimmed && !dimmedCurve.focused);
  for (const curve of curves) {
    assert.match(curve.shaftPath, /^M -?\d+(\.\d+)? -?\d+(\.\d+)? C /);
    assert.match(curve.arrowPath, /^M .* Q .* M .* Q /);
    assert.ok(!curve.shaftPath.includes("NaN") && !curve.arrowPath.includes("NaN"));
  }

  // 未选中任何证据且对应右侧卡片暂未滚入可视区时，仍应展示指向右侧上下缘的方向辅助线
  const unselectedOffscreenCurves = computeCitationGuides({
    chatBounds,
    rightBounds,
    focusedEvidenceId: null,
    citations: [
      {
        evidenceId: "ev_far_below",
        rect: { left: 540, right: 610, top: 300, bottom: 323, width: 70, height: 23 },
      },
      {
        evidenceId: "ev_far_above",
        rect: { left: 540, right: 610, top: 420, bottom: 443, width: 70, height: 23 },
      },
    ],
    cards: [
      {
        evidenceId: "ev_far_below",
        rect: { left: 934, right: 1254, top: 1200, bottom: 1360, width: 320, height: 160 },
      },
      {
        evidenceId: "ev_far_above",
        rect: { left: 934, right: 1254, top: -320, bottom: -160, width: 320, height: 160 },
      },
    ],
  });
  assert.equal(
    unselectedOffscreenCurves.length,
    2,
    "未选中证据且目标卡片在右侧可视区外时不得返回 0 条线",
  );
  assert.ok(unselectedOffscreenCurves.every((c) => c.offscreenTarget && !c.focused && !c.dimmed));
});

test("settings protect drafts on dismissal and require confirmation for model removal", () => {
  const modal = clientSource("components/SettingsModal.tsx");
  assert.match(modal, /leavePanel\(closeSettings\)/);
  assert.match(modal, /event\.target === event\.currentTarget\) onClose\(\)/);
  assert.match(modal, /<ConfirmAction/);
  const models = clientSource("components/ModelConfigPanel.tsx");
  assert.match(models, /<ConfirmAction/);
  assert.doesNotMatch(models, /onClick=\{\(\) => void handle(?:DeleteLlm|ClearRerank)\(/);
  for (const panel of ["HarnessSettingsPanels", "ModelConfigPanel", "RagSettingsPanel"]) {
    assert.match(clientSource(`components/${panel}.tsx`), /data-settings-draft=/);
  }
});

test("RAG settings, Rerank subtab, Recall Test workbench, and partition overrides are wired cleanly", () => {
  const api = clientSource("lib/api.ts");
  for (const endpoint of [
    "/api/admin/rag-settings",
    "/api/admin/models/rerank/test",
    "/api/admin/models/rerank",
    "/api/admin/rag/recall-test",
  ]) {
    assert.ok(api.includes(endpoint), `api.ts 缺少 RAG/Rerank/召回测试端点 ${endpoint}`);
  }

  const settings = clientSource("components/SettingsModal.tsx");
  const i18n = clientSource("lib/i18n.ts");
  assert.match(settings, /settings\.models\.heading/);
  assert.match(i18n, /模型与 RAG/);
  assert.match(settings, /ModelConfigPanel/);

  const modelConfig = clientSource("components/ModelConfigPanel.tsx");
  const subtabsSection = modelConfig.slice(modelConfig.indexOf("v2-mc-subtabs"));
  const idxLlm = subtabsSection.indexOf("大语言模型 (LLM)");
  const idxEmbed = subtabsSection.indexOf("向量模型");
  const idxRerank = subtabsSection.indexOf("重排模型");
  const idxRag = subtabsSection.indexOf("RAG 参数");
  const idxRecall = subtabsSection.indexOf("召回测试");
  assert.ok(
    idxLlm > 0 && idxEmbed > idxLlm && idxRerank > idxEmbed && idxRag > idxRerank && idxRecall > idxRag,
    "模型配置顶部子签必须按「大语言模型 → 向量模型 → 重排模型 → RAG 参数 → 召回测试」顺序排列",
  );
  assert.match(modelConfig, /RagSettingsPanel/);
  assert.match(modelConfig, /RecallTestPanel/);
  assert.match(modelConfig, /1\. 测试重排接口/);
  assert.match(modelConfig, /2\. 保存并启用重排/);

  const ragPanel = clientSource("components/RagSettingsPanel.tsx");
  assert.match(ragPanel, /召回与上下文拼接/);
  assert.match(ragPanel, /智能分块策略/);
  assert.match(ragPanel, /富文档解析器/);
  assert.match(ragPanel, /全量重建索引/);
  assert.match(ragPanel, /中文 Token/);

  const recallPanel = clientSource("components/RecallTestPanel.tsx");
  assert.match(recallPanel, /runRecallTest/);
  assert.doesNotMatch(recallPanel, /localStorage|sessionStorage/);
  assert.match(recallPanel, /lastRun\.scope === scopeKey/);
  assert.match(recallPanel, /lastRun\.query === query\.trim\(\)/);
  assert.match(recallPanel, /if \(missingPartition \|\| applying\) return/);
  assert.match(recallPanel, /应用为全局默认/);
  assert.match(recallPanel, /修改全局 RAG 参数/);
  assert.match(recallPanel, /相邻前文/);
  assert.match(recallPanel, /相邻后文/);
  assert.match(recallPanel, /本次临时试调/);

  const korg = clientSource("components/KnowledgeOrgPanel.tsx") + clientSource("components/LibraryDetails.tsx");
  assert.match(korg, /PartitionRagOverrideBox/);
  assert.match(korg, /全量重建索引/);
  assert.match(korg, /召回测试/);
  assert.match(korg, /参与默认全局检索/);
  assert.match(korg, /向量索引策略/);
});

test("sidebar session list supports 3 grouping modes (updated, created, last-turn scope) with distinct icons", () => {
  const app = clientSource("App.tsx");
  const history = clientSource("components/SessionHistory.tsx");
  assert.match(history, /v2-session-sort-btn/);
  assert.match(history, /RecentClockIcon/);
  assert.match(history, /CreatedCalendarIcon/);
  assert.match(history, /ScopeFolderIcon/);
  assert.match(history, /SESSION_GROUP_MODE_ORDER.map/);
  assert.match(history, /chooseMode\(value\)/);
  assert.match(history, /ConfirmAction/);

  const icons = clientSource("components/icons.tsx");
  assert.match(icons, /export function RecentClockIcon/);
  assert.match(icons, /export function CreatedCalendarIcon/);
  assert.match(icons, /export function ScopeFolderIcon/);

  assert.deepEqual(SESSION_GROUP_MODE_ORDER, ["updated", "created", "scope"]);

  const nowMs = Date.parse("2026-12-03T16:00:00+08:00");
  const partitions = [
    {
      id: "pt_blog",
      name: "InfBlog 公开博客",
      scope: "blog-public",
      group_id: null,
      roots: [],
      file_count: 8,
      indexed_count: 8,
      pending_count: 0,
      failed_count: 0,
      is_public: true,
    },
    {
      id: "pt_notes",
      name: "个人笔记",
      scope: "ws:notes",
      group_id: null,
      roots: [],
      file_count: 12,
      indexed_count: 12,
      pending_count: 0,
      failed_count: 0,
      is_public: false,
    },
  ];
  const sessions = [
    {
      session_id: "s_old_revived",
      title: "旧话题今日续聊",
      created_at: "2026-11-20T10:00:00+08:00",
      updated_at: "2026-12-03T15:30:00+08:00",
      partition_id: "pt_notes",
      message_count: 6,
      turn_count: 3,
      active_tokens: 1200,
      threshold_tokens: 64000,
      compaction_count: 0,
      preview: "最新在个人笔记中追问",
    },
    {
      session_id: "s_new_yesterday",
      title: "昨日新建对话",
      created_at: "2026-12-02T14:00:00+08:00",
      updated_at: "2026-12-02T14:10:00+08:00",
      partition_id: "pt_blog",
      message_count: 2,
      turn_count: 1,
      active_tokens: 400,
      threshold_tokens: 64000,
      compaction_count: 0,
      preview: "博客风格分析",
    },
    {
      session_id: "s_all_scope",
      title: "跨库全局检索",
      created_at: "2026-12-03T09:00:00+08:00",
      updated_at: "2026-12-03T09:15:00+08:00",
      partition_id: null,
      message_count: 2,
      turn_count: 1,
      active_tokens: 500,
      threshold_tokens: 64000,
      compaction_count: 0,
      preview: "全部知识库",
    },
  ];

  const tied = ["two", "one"].map(id => ({ ...sessions[0]!, session_id: id }));
  for (const mode of SESSION_GROUP_MODE_ORDER) {
    const ids = (rows: typeof tied) => groupSessions(rows, { mode, partitions, nowMs })[0]?.items.map(i => i.session_id);
    assert.deepEqual(ids(tied), ids([...tied].reverse()), mode);
  }

  // 1) 按最近对话时间：旧话题今日续聊排最前
  const byUpdated = groupSessions(sessions, { mode: "updated", partitions, nowMs });
  assert.deepEqual(
    byUpdated.map((g) => g.label),
    ["今天", "昨天"],
  );
  assert.deepEqual(
    byUpdated[0]?.items.map((i) => i.session_id),
    ["s_old_revived", "s_all_scope"],
  );

  // 2) 按对话创建时间：今日新建排「今天」，旧话题落入「近 30 天」
  const byCreated = groupSessions(sessions, { mode: "created", partitions, nowMs });
  assert.deepEqual(
    byCreated.map((g) => g.label),
    ["今天", "昨天", "近 30 天"],
  );
  assert.deepEqual(
    byCreated[0]?.items.map((i) => i.session_id),
    ["s_all_scope"],
  );
  assert.deepEqual(
    byCreated[2]?.items.map((i) => i.session_id),
    ["s_old_revived"],
  );

  // 3) 按上一次对话知识库范围：按各分区最近活跃排序，null 归入「全部知识库」
  const byScope = groupSessions(sessions, { mode: "scope", partitions, nowMs });
  assert.deepEqual(
    byScope.map((g) => g.label),
    ["个人笔记", "全部知识库", "InfBlog 公开博客"],
  );

  const withPreview = [{ ...sessions[0]!, title: "Quarterly update", preview: "检索成本", partition_id: "pt_notes" }];
  const query = (query: string) => groupSessions(withPreview, { mode: "scope", partitions, nowMs, query });
  assert.equal(query("   个人  UPDATE  成本 ").length, 1);
  assert.equal(query("update 成本 不存在").length, 0);

  // 4) 新建对话按用户记忆的默认工作区初始化（未设置时回退到全部知识库），档案文件夹图标无圆形，并启用仿 Apple 连续曲率圆角
  const resetStart = app.indexOf("const resetConversation");
  const resetEnd = app.indexOf("// 全局高频快捷键", resetStart);
  const resetBlock = app.slice(resetStart, resetEnd > resetStart ? resetEnd : resetStart + 900);
  assert.match(resetBlock, /defaultPartitionId/, "新建对话应继承用户记忆的默认工作区");
  assert.match(resetBlock, /:\s*""/, "未设置默认工作区时必须默认回退为全部知识库");
  const composer = clientSource("components/ComposerBar.tsx");
  assert.match(composer, /<WorkspaceMenu/);
  assert.match(clientSource("components/ComposerMenus.tsx"), /本对话工作区/);
  assert.match(clientSource("lib/i18n.ts"), /"nav.allKb": "全部知识库"/);
  assert.match(app, /default_partition_id/);

  const scopeStart = icons.indexOf("export function ScopeFolderIcon");
  const scopeEnd = icons.indexOf("\n}", scopeStart);
  const scopeFolderSrc = icons.slice(scopeStart, scopeEnd > scopeStart ? scopeEnd + 2 : undefined);
  assert.ok(!scopeFolderSrc.includes("<circle"), "知识库范围图标不应包含中心圆形");
  assert.match(scopeFolderSrc, /M7\.6 20v-3\.1/, "知识库范围图标应采用底部抽屉提手与横杠造型");

  const styles = clientSource("styles.css");
  assert.match(styles, /@supports\s*\(corner-shape:\s*squircle\)/);
  assert.match(styles, /corner-shape:\s*superellipse\(1\.68\)/);
  const favicon = read(join(APP_DIR, "public", "favicon.svg"));
  assert.ok(!favicon.includes("<rect"), "favicon.svg 应使用连续曲率超椭圆路径而非生硬圆角矩形");
});

test("fixed-size categorized settings workbench wires icons, search, Harness personalization, and storage analytics", async () => {
  const { normalizeUiPreferences, DEFAULT_UI_PREFERENCES } = await import(
    "./client/lib/ui-prefs.ts"
  );
  assert.deepEqual(normalizeUiPreferences(null), DEFAULT_UI_PREFERENCES);
  assert.deepEqual(
    normalizeUiPreferences({
      send_key: "ctrl_enter",
      auto_expand_trace: true,
      default_citation_guides: true,
      notify_on_complete: true,
      code_font_scale: "relaxed",
      motion_pref: "reduced",
    }),
    {
      send_key: "ctrl_enter",
      auto_expand_trace: true,
      default_citation_guides: true,
      notify_on_complete: true,
      code_font_scale: "relaxed",
      motion_pref: "reduced",
    },
  );

  const settings = clientSource("components/SettingsModal.tsx");
  const i18n = clientSource("lib/i18n.ts");
  assert.ok(
    !settings.includes("v2-modal-card wide"),
    "设置窗口必须保持固定宽高，禁止按栏目切换 .wide 缩放尺寸",
  );
  const settingsText = `${settings}\n${i18n}`;
  for (const label of [
    "个人偏好",
    "模型与工具",
    "连接与权限",
    "数据与帮助",
    "搜索设置",
    "常规",
    "外观",
    "快捷键",
    "模型与 RAG",
    "指令与性格",
    "编排与预算",
    "跨端接入",
    "安全与权限",
    "存储与数据",
    "诊断日志",
    "关于",
  ]) {
    assert.ok(settingsText.includes(label), `SettingsModal/i18n 缺少设置分类或栏目：${label}`);
  }
  for (const iconName of [
    "SlidersIcon",
    "PaletteIcon",
    "KeyboardIcon",
    "CpuIcon",
    "SparklesDocIcon",
    "WorkflowIcon",
    "PlugIcon",
    "ShieldIcon",
    "DatabaseIcon",
    "TerminalDocIcon",
    "InfoCircleIcon",
  ]) {
    assert.ok(settings.includes(iconName), `SettingsModal.tsx 缺少专属图标 ${iconName}`);
  }

  const panels = clientSource("components/HarnessSettingsPanels.tsx");
  assert.match(panels, /InstructionsSettingsPanel/);
  assert.match(panels, /OrchestrationSettingsPanel/);
  assert.match(panels, /InteropSettingsPanel/);
  assert.match(panels, /StorageSettingsPanel/);
  assert.match(panels, /ShortcutsSettingsPanel/);
  assert.match(panels, /v2-st-bar/);
  assert.match(panels, /v2-st-seg/);
  assert.match(panels, /SAVALET_OWNER_TOKEN/);
  assert.match(panels, /已归档的对话/);

  const api = clientSource("lib/api.ts");
  for (const endpoint of [
    "/api/admin/harness-settings",
    "/api/admin/storage",
    "/api/admin/storage/maintenance",
    "/api/admin/context-pack/preview",
    "/api/admin/context-pack/export",
  ]) {
    assert.ok(api.includes(endpoint), `api.ts 缺少后端端点 ${endpoint}`);
  }

  assert.match(panels, /CLI \+ Skill 无服务模式/);
  assert.match(panels, /MCP stdio（离线直读兜底）/);
  assert.match(panels, /静态上下文镜像/);

  const styles = clientSource("styles.css");
  assert.ok(!styles.includes(".v2-modal-card.wide"), "styles.css 不应保留导致窗口变大变小的 .wide 覆盖");
  assert.match(styles, /\.v2-modal-card\s*\{[\s\S]*width:\s*min\(1060px/);
  assert.match(styles, /\[data-code-font="compact"\]/);
  assert.match(styles, /\[data-motion="reduced"\]/);
});

test("draggable sidebars stay ephemeral and accurate turn minimap builds previews with precise scroll-spy", () => {
  // 1) 轮次聚合与纯净摘要提取
  const turns = buildChatTurns([
    {
      id: "u1",
      role: "user",
      text: "现在 Savalet 接入外部 Agent 的方法主要是 MCP，还有更好的方式吗？",
      createdAt: "2026-12-04T07:33:00.000Z",
      evidenceIds: [],
      evidences: [],
      warnings: [],
    },
    {
      id: "a1",
      role: "assistant",
      text: "### 核心结论\n这是个非常切中要害的问题 [ev_abc1]。\n```ts\nconst x = 1;\n```\n拆开来看其实是**两层摩擦**。",
      createdAt: "2026-12-04T07:33:12.000Z",
      evidenceIds: ["ev_abc1"],
      evidences: [],
      warnings: [],
    },
    {
      id: "u2",
      role: "user",
      text: "第二轮追问",
      createdAt: "2026-12-04T08:00:00.000Z",
      evidenceIds: [],
      evidences: [],
      warnings: [],
    },
    {
      id: "a2",
      role: "assistant",
      text: "",
      streaming: true,
      evidenceIds: [],
      evidences: [],
      warnings: [],
    },
  ]);

  assert.equal(turns.length, 2, "两轮一问一答只应生成 2 颗圆点");
  assert.equal(turns[0]?.turnNumber, 1);
  assert.equal(turns[0]?.totalTurns, 2);
  assert.equal(turns[0]?.anchorMessageId, "u1");
  assert.equal(turns[0]?.endMessageId, "a1");
  assert.match(turns[0]!.userPreview, /接入外部 Agent/);
  assert.doesNotMatch(turns[0]!.assistantPreview, /###|\*\*|\[ev_abc1\]|```/);
  assert.match(turns[0]!.assistantPreview, /两层摩擦/);
  assert.match(turns[0]!.timestampLabel, /2026年12月4日 \d{2}:\d{2}/);
  assert.equal(turns[1]?.assistantPreview, "正在检索证据并组织回复…");
  assert.equal(
    extractCleanSnippet("`source_content_hash` [bar](https://example.com) _note_", 60),
    "source_content_hash bar note",
  );

  // 2) 精准滚动定位计算：覆盖顶部、长轮次中段、短轮次点击落点与贴底短末轮
  // 真实容器含底部输入框 170px 留白，总内容高度 2200px，视口 600px（maxScrollTop = 1600）
  const spans = [
    { top: 20, bottom: 260 },
    { top: 284, bottom: 1480 }, // 超长轮次
    { top: 1504, bottom: 1564 }, // 仅 60px 高的极短轮次
    { top: 1588, bottom: 2010 }, // 末轮
  ];
  assert.equal(computeActiveTurnIndex(spans, 0, 600, 2200), 0);
  // 点击第 2 轮（落点 turnTop - 24 = 260）与读到中段 900 都保持第 2 轮高亮
  assert.equal(computeActiveTurnIndex(spans, 260, 600, 2200), 1);
  assert.equal(computeActiveTurnIndex(spans, 900, 600, 2200), 1);
  // 点击第 3 轮极短轮次（落点 1504 - 24 = 1480 -> anchorY = 1528，稳稳命中 [1492, 1576]）
  assert.equal(computeActiveTurnIndex(spans, 1480, 600, 2200), 2);
  // 滚到最底部（scrollTop = 1590 -> 1590 + 600 = 2190 >= 2180），哪怕末轮很短也准确点亮末轮
  assert.equal(computeActiveTurnIndex(spans, 1590, 600, 2200), 3);

  // 3) 侧边栏拖拽宽度钳制：保证最小/最大范围与中间主舞台至少 420px
  assert.equal(
    clampSidebarWidth({ side: "left", requestedWidth: 100, containerWidth: 1440, otherOpen: true, otherWidth: 364 }),
    216,
  );
  assert.equal(
    clampSidebarWidth({ side: "left", requestedWidth: 900, containerWidth: 1440, otherOpen: true, otherWidth: 364 }),
    460,
  );
  // 窄视口 1080px 下右侧占 364px、chrome 40px、中间至少 420px -> 左侧最多 256px
  assert.equal(
    clampSidebarWidth({ side: "left", requestedWidth: 400, containerWidth: 1080, otherOpen: true, otherWidth: 364 }),
    256,
  );

  // 4) App / TurnMinimapRail / styles 接线与重启复位约束
  const app = clientSource("App.tsx");
  assert.match(app, /<SidebarSash side="left"/);
  assert.match(app, /<SidebarSash side="right"/);
  const sash = clientSource("components/SidebarSash.tsx");
  assert.match(sash, /setPointerCapture/);
  assert.match(sash, /clampSidebarWidth/);
  assert.doesNotMatch(sash, /(?:localStorage|sessionStorage)\.setItem/);
  assert.match(app, /<TurnMinimapRail/);
  assert.doesNotMatch(
    app,
    /(?:localStorage|sessionStorage)\.setItem\([^)]*(?:sidebar|leftSidebarWidth|rightSidebarWidth|left-w|right-w)/i,
  );

  const styles = clientSource("styles.css");
  assert.match(styles, /\.v2-resize-sash::before/);
  assert.match(styles, /\.v2-turn-preview-card/);
  assert.match(styles, /\.v2-turn-dot,\s*\n\s*\.v2-resize-sash-grip/);
});

test("brand logos ship CSP-safe light/dark adaptive favicons and SavaletMark workbench integration", () => {
  const lightFavicon = read(join(APP_DIR, "public", "favicon.svg"));
  const darkFavicon = read(join(APP_DIR, "public", "favicon-dark.svg"));
  for (const [name, svg] of [
    ["favicon.svg", lightFavicon],
    ["favicon-dark.svg", darkFavicon],
  ] as const) {
    assert.ok(!svg.includes("<rect"), `${name} 不应使用 <rect>，应保持连续曲率超椭圆路径`);
    assert.ok(!svg.includes("<style"), `${name} 不应内嵌 <style>，以严格兼容 style-src 'self' CSP`);
    assert.match(svg, /#FF5A1F/i, `${name} 应保留熔岩橘书脊连桥`);
  }
  assert.match(lightFavicon, /fill-rule="evenodd"/, "浅色主标应使用复合路径镂空线构");
  assert.match(darkFavicon, /#141619/i, "深色主标应使用纯净曜石炭灰底色");

  const fallbackSvg = FALLBACK_ASSETS.get("/favicon.svg")?.body ?? "";
  assert.ok(!fallbackSvg.includes("<rect"), "回退 favicon 也应使用连续曲率超椭圆路径");

  const html = read(join(APP_DIR, "index.html"));
  assert.match(html, /href="\/favicon-dark\.svg"/);
  assert.match(html, /id="savalet-favicon"/);

  const icons = clientSource("components/icons.tsx");
  assert.match(icons, /export function SavaletMark/);
  assert.match(icons, /savalet-mark-bridge/);

  const app = clientSource("App.tsx");
  assert.match(app, /<SavaletMark\b/);
  const settingsModal = clientSource("components/SettingsModal.tsx");
  assert.match(settingsModal, /<SavaletMark\s+framed/);

  const theme = clientSource("lib/theme.ts");
  assert.match(theme, /syncFaviconTheme/);
});

test("composer dock equalizes height, supports arbitrary local quick-attach, and anchors resize seams flush", () => {
  const api = clientSource("lib/api.ts");
  assert.match(api, /export async function quickAttachWorkspace/);
  assert.match(api, /\/api\/admin\/workspaces\/quick-attach/);

  const composer = clientSource("components/ComposerBar.tsx");
  assert.match(composer, /rows=\{1\}/);
  const menus = clientSource("components/ComposerMenus.tsx");
  assert.match(menus, /选择本机文件夹…/);
  assert.match(menus, /输入路径/);
  assert.match(composer, /onAttachWorkspacePath/);

  const app = clientSource("App.tsx");
  assert.match(app, /handleQuickAttachLocalPath/);
  assert.match(app, /handlePickLocalWorkspaceForChat/);

  const styles = clientSource("styles.css");
  assert.match(styles, /@container \(min-width: 880px\)[\s\S]*?align-items:\s*stretch/);
  assert.match(styles, /\.v2-resize-sash::before[\s\S]*?pointer-events:\s*none/);
  assert.match(styles, /\.v2-resize-sash-left::after\s*\{\s*right:\s*-1px/);
  assert.match(styles, /\.v2-resize-sash-right::after\s*\{\s*left:\s*-1px/);
});

test("composer bar wires owner-only Chat/Work mode switcher and escalation metadata", () => {
  const composer = clientSource("components/ComposerBar.tsx");
  assert.match(composer, /role="radiogroup"/);
  assert.match(composer, /interactionMode === "work"/);
  assert.match(composer, />\s*Chat\s*</);
  assert.match(composer, />\s*Work\s*</);

  const app = clientSource("App.tsx");
  assert.match(app, /interaction_mode:\s*interactionMode/);
  assert.match(app, /work_task_id: task.id/);
  assert.match(app, /attachment_ids: task.attachment_ids/);
  const tasks = clientSource("components/WorkTaskBar.tsx");
  assert.match(tasks, /confirm === task.id/);
  assert.match(tasks, /task.requires_auto && permission !== "auto_write"/);
  assert.match(tasks, /task.partition_id !== partition/);
  assert.match(app, /mode\.switch_to_work/);
  assert.match(app, /Chat → Work/);
});

test("PTY input respects the 8 KiB byte limit without splitting Unicode", async () => {
  const { terminalInputChunks } = await import("./client/lib/terminalInput.ts");
  const input = "x".repeat(8191) + "中🚀".repeat(5000) + "\x1b[A\r";
  const chunks = Array.from(terminalInputChunks(input));
  assert.equal(chunks.join(""), input);
  assert.ok(chunks.every(s => s.isWellFormed() && Buffer.byteLength(s) <= 8192));
});

test("write warnings explain OS failures even for saved conversations and suppress raw preview text", async () => {
  const { writeFailureLabel } = await import("./client/lib/writeFailure.ts");
  const warning = "TOOL_FAILED:local_notes.write";
  const step = { tool_name: "local_notes.write", status: "failed" as const, call_id: "1", label: "", summary: "" };
  const preview = JSON.stringify({ reason_code: "WRITE_FAILED", error_detail: {
    stage: "parent_mkdir", code: "EPERM", message: "private-root",
  } });
  const label = writeFailureLabel(warning, [{ ...step, preview }]);
  assert.match(label, /创建目录.*EPERM.*系统拒绝/);
  assert.doesNotMatch(label, /private-root/);
  const low = writeFailureLabel(warning, [{ ...step, preview: preview.replace("private-root", "WINDOWS_LOW_INTEGRITY") }]);
  assert.match(low, /Windows 低完整性/);
  assert.match(writeFailureLabel(warning, [{ ...step, preview: "{" }]), /写入失败/);
  assert.equal(writeFailureLabel("OTHER"), "OTHER");
});

test("desktop-only TerminalDock and verifier approval dialog stay strict-CSP compliant", () => {
  const api = clientSource("lib/api.ts");
  assert.match(api, /\/api\/admin\/verifier\/confirm/);
  assert.match(api, /\/api\/admin\/desktop\/pty\/sessions/);

  const dock = clientSource("components/TerminalDock.tsx");
  assert.match(dock, /多 CLI Agent 终端坞/);
  assert.match(dock, /Claude/);
  assert.match(dock, /Codex/);
  assert.doesNotMatch(dock, /dangerouslySetInnerHTML|innerHTML|style=\{\{/);

  const dialogs = clientSource("components/Dialogs.tsx");
  assert.match(dialogs, /verifier\.run_script/);
  assert.match(dialogs, /确认运行验证/);

  const app = clientSource("App.tsx");
  assert.match(app, /health\?\.desktop_host === true/);
  assert.match(app, /<TerminalDock\b/);
});

test("frameless desktop window controls, real zh/en i18n, and placeholder settings fixes are wired", async () => {
  const { I18N_MESSAGES, t } = await import("./client/lib/i18n.ts");
  const zhKeys = Object.keys(I18N_MESSAGES.zh).sort();
  const enKeys = Object.keys(I18N_MESSAGES.en).sort();
  assert.deepEqual(enKeys, zhKeys, "中英文词典键名必须完全对齐");
  assert.equal(t("zh", "nav.newChat"), "新建对话");
  assert.equal(t("en", "nav.newChat"), "New Conversation");
  assert.equal(t("en", "nav.pendingCount", { n: 3 }), "3 pending");

  const app = clientSource("App.tsx");
  assert.match(app, /v2-win-controls/);
  assert.match(app, /minimizeDesktopWindow/);
  assert.match(app, /toggleMaximizeDesktopWindow/);
  assert.match(app, /closeDesktopWindow/);
  assert.match(app, /completionAlert\(nativeAlerts, en\)/);
  assert.match(clientSource("lib/completion-alert.ts"), /requestDesktopAttention\(target\)/);

  const atlas = clientSource("components/AtlasView.tsx");
  assert.match(atlas, /document\.documentElement\.dataset\.motion/);

  const panels = clientSource("components/HarnessSettingsPanels.tsx");
  assert.match(panels, /resetHarnessSettings\("orchestration"\)/);
});

test("Agent language fences preserve source, syntax tokens are text and spans only", () => {
  const blocks = parseMarkdown("~~~c# filename=Main.cs\nclass Example {}\n~~~\n\n~~~ts:app.ts\nconst n = 2;");
  assert.deepEqual(blocks, [
    { kind: "code", lang: "c#", code: "class Example {}" },
    { kind: "code", lang: "ts", code: "const n = 2;" },
  ]);
  assert.equal((parseMarkdown("~~~index.html\n<h1>Hi</h1>\n~~~")[0] as { lang: string }).lang, "html");
  const samples = [
    ["tsx", "const answer: number = 42;"], ["py", "def f(): return True"], ["rs", "fn main() {}"],
    ["ps1", "Get-Content -Path file.txt"], ["html", "<script>alert(1)</script>"], ["json", '{"value":1}'],
    ["diff", "+ changed"], ["c++", "int main() {}"],
  ];
  type Node = NonNullable<ReturnType<typeof highlight>>[number];
  function flatten(node: Node): string {
    if (node.type === "text") return node.value;
    assert.equal(node.type, "element");
    assert.equal(node.tagName, "span");
    return node.children.map(flatten).join("");
  }
  for (const [lang, source] of samples) {
    const nodes = highlight(lang, source);
    assert.ok(nodes?.some(node => node.type === "element"), lang);
    assert.equal(nodes?.map(flatten).join(""), source);
  }
  assert.equal(highlight("unknown", "foo"), undefined);
  assert.equal(highlight("js", "x".repeat(60001)), undefined);
});

test("workbench keeps continuous corners, neutral controls and accessible trend navigation", () => {
  const css = clientSource("styles.css");
  assert.match(css, /::-webkit-scrollbar-thumb/);
  assert.match(css, /scrollbar-width: thin/);
  assert.match(css, /font-variant-numeric: tabular-nums/);
  assert.doesNotMatch(css, /text-transform:\s*uppercase|box-shadow:\s*0 0 0 [1-9]px var\(--accent/);
  const view = clientSource("components/TelemetryView.tsx");
  assert.match(view, /tel-denied-stripes/);
  assert.match(view, /tel-crosshair/);
  assert.match(view, /role="slider"[\s\S]*?aria-valuetext=[\s\S]*?ArrowLeft[\s\S]*?ArrowRight/);
  const groups = clientSource("components/KnowledgeOrgPanel.tsx") + clientSource("components/LibraryDetails.tsx");
  assert.match(groups, /className="korg-use"[\s\S]*?aria-pressed=\{isCurrentChat\}/);
  assert.match(groups, /id="detail-group-select"/);
  assert.match(groups, /aria-expanded=\{groupMenu\?\.group\.id === group.id\}/);
});

test("settings search locates individual controls, routes models and respects guest visibility", () => {
  assert.deepEqual(settingsDestinations("  ", "zh", true), []);
  assert.equal(settingsDestinations("只读", "zh", true)[0]?.id, "defaultWrite");
  assert.equal(settingsDestinations("代码 字号", "zh", true)[0]?.id, "codeFont");
  assert.equal(settingsDestinations("字体大小", "zh", false)[0]?.id, "font");
  assert.equal(settingsDestinations("Mozilla", "en", true, false, true)[0]?.id, "translation");
  assert.equal(settingsDestinations("术语表", "zh", true, true)[0]?.tab, "appearance");
  assert.deepEqual(settingsDestinations("glossary", "en", false, true), []);
  assert.deepEqual(settingsDestinations("语言包", "zh", true, false, false), []);
  assert.equal(settingsDestinations("重排", "zh", true)[0]?.id, "rerank");
  assert.equal(settingsDestinations("RECALL test", "en", true)[0]?.id, "recall");
  assert.equal(settingsDestinations("导出 画像", "zh", true)[0]?.id, "pack");
  assert.equal(settingsDestinations("MCP HTTP", "en", true)[0]?.id, "manual");
  assert.equal(settingsDestinations("自动下载", "zh", true, true)[0]?.tab, "about");
  assert.equal(settingsDestinations("updates", "en", true, true)[0]?.id, "updates");
  assert.deepEqual(settingsDestinations("版本更新", "zh", true, false), []);
  assert.deepEqual(settingsDestinations("版本更新", "zh", false, true), []);
  assert.deepEqual(settingsDestinations("context pack", "en", false), []);
  assert.equal(settingsDestinations("Dark", "en", false)[0]?.id, "theme");
  for (const term of ["偏好归纳", "摘要", "LLM 翻译", "Background models", "Preference review", "summaries"]) {
    assert.ok(settingsDestinations(term, "en", true).some(hit => hit.tab === "models" && hit.id === "llm"), term);
    assert.deepEqual(settingsDestinations(term, "en", false), []);
  }
  for (const term of ["画像", "联网", "只读", "rerank", "embedding", "notify", "LLM"]) {
    assert.deepEqual(settingsDestinations(term, "zh", false), []);
  }
  const modal = clientSource("components/SettingsModal.tsx") + clientSource("components/CompletionAlertSetting.tsx");
  for (const term of ["代码", "语言", "写入", "动效", "发送", "轨迹", "通知", "辅助线", "批注", "联网", "画像", "知识库"]) {
    const hit = settingsDestinations(term, "zh", true, false, true)[0];
    assert.ok(hit && modal.includes(`data-setting="${hit.id}"`), term);
  }
});

test("customizable shortcuts normalize, validate, detect conflicts, and format cross-platform", () => {
  assert.equal(normalizeKeyCombo("ctrl + shift + g"), "Mod+Shift+G");
  assert.equal(normalizeKeyCombo("Cmd+,"), "Mod+,");
  assert.equal(normalizeKeyCombo("alt + b"), "Alt+B");
  assert.equal(normalizeKeyCombo("f2"), "F2");

  assert.deepEqual(validateCustomCombo("Mod+Shift+B"), { ok: true, combo: "Mod+Shift+B" });
  assert.deepEqual(validateCustomCombo("F4"), { ok: true, combo: "F4" });
  assert.deepEqual(validateCustomCombo("A"), { ok: false, reason: "modifier_required" });
  assert.deepEqual(validateCustomCombo("Mod+C"), { ok: false, reason: "reserved" });

  assert.equal(
    eventToKeyCombo({ key: "G", code: "KeyG", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true }),
    "Mod+Shift+G",
  );
  assert.equal(
    eventToKeyCombo({ key: "Control", code: "ControlLeft", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }),
    null,
  );
  assert.equal(
    eventToKeyCombo({ key: "n", code: "KeyN", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, isComposing: true }),
    null,
  );

  const resolved = resolveShortcutMap({
    new_chat: "Alt+N",
    toggle_left_sidebar: "Mod+B",
    invalid_action: "Mod+X",
    open_settings: "Mod+C", // reserved -> ignored
  });
  assert.equal(resolved.new_chat, "Alt+N");
  assert.equal(resolved.open_settings, "Mod+,");
  assert.equal(findShortcutConflict("focus_composer", "Alt+N", resolved), "new_chat");
  assert.equal(findShortcutConflict("new_chat", "Alt+N", resolved), null);
  assert.equal(
    matchesKeyCombo(
      { key: "n", code: "KeyN", ctrlKey: false, metaKey: false, altKey: true, shiftKey: false },
      resolved.new_chat,
    ),
    true,
  );

  assert.deepEqual(formatKeyComboParts("Mod+Shift+G", false), ["Ctrl", "Shift", "G"]);
  assert.deepEqual(formatKeyComboParts("Mod+Shift+G", true), ["⌘", "⇧", "G"]);
  assert.equal(formatKeyComboCompact("Mod+N", false), "Ctrl+N");
  assert.equal(formatKeyComboCompact("Mod+Enter", true), "⌘Enter");
  assert.equal(formatKeyComboCompact("Mod+,", true), "⌘,");
  assert.equal(formatKeyComboCompact("Shift+Enter", true), "⇧Enter");
  assert.equal(formatKeyComboCompact("Mod+N", true), "⌘N");
});

test("composer Up/Down prompt history preserves draft and respects multiline cursor boundaries", () => {
  const history = buildPromptHistory(
    [
      { role: "user", text: "[已附加文件：paper.pdf]\n第一轮提问" },
      { role: "assistant", text: "回答一" },
      { role: "user", text: "第二轮提问" },
    ],
    ["前置提问", "第一轮提问"],
  );
  assert.deepEqual(history, ["前置提问", "第一轮提问", "第二轮提问"]);

  // 多行输入中：不在首行时不允许 ↑ 抢占光标移动；不在末行或未进入历史态时不允许 ↓
  assert.equal(canStepPromptHistory("prev", "第一行\n第二行", 5, 5, -1), false);
  assert.equal(canStepPromptHistory("prev", "第一行\n第二行", 2, 2, -1), true);
  assert.equal(canStepPromptHistory("prev", "选中文本", 0, 2, -1), false);
  assert.equal(canStepPromptHistory("next", "草稿", 2, 2, -1), false);
  assert.equal(canStepPromptHistory("next", "第一行\n第二行", 1, 1, 1), false);
  assert.equal(canStepPromptHistory("next", "第一行\n第二行", 6, 6, 1), true);

  // 完整回溯：↑ 保存当前草稿并倒序步进，↓ 顺序前进并恢复原草稿
  const s1 = stepPromptHistory({ history, index: -1, draft: "", value: "写到一半的草稿" }, "prev");
  assert.deepEqual(s1, { index: 2, draft: "写到一半的草稿", value: "第二轮提问", changed: true });

  const s2 = stepPromptHistory({ history, index: s1.index, draft: s1.draft, value: s1.value }, "prev");
  assert.equal(s2.index, 1);
  assert.equal(s2.value, "第一轮提问");

  const s3 = stepPromptHistory({ history, index: s2.index, draft: s2.draft, value: s2.value }, "next");
  assert.equal(s3.index, 2);
  assert.equal(s3.value, "第二轮提问");

  const s4 = stepPromptHistory({ history, index: s3.index, draft: s3.draft, value: s3.value }, "next");
  assert.deepEqual(s4, { index: -1, draft: "", value: "写到一半的草稿", changed: true });
});

test("context length helpers scale from 0 to active model max and wire slider/input controls", () => {
  assert.equal(inferModelMaxContextTokens("gemini-2.5-pro", "gemini"), 1_000_000);
  assert.equal(inferModelMaxContextTokens("deepseek-v4-pro", "openai"), 1_000_000);
  assert.equal(inferModelMaxContextTokens("claude-3-7-sonnet", "anthropic"), 200_000);
  assert.equal(inferModelMaxContextTokens("kimi-k2-256k", "openai"), 256_000);
  assert.equal(inferModelMaxContextTokens("deepseek-chat", "openai"), 128_000);

  const limit = resolveActiveModelContextLimit({
    modelRegistry: null,
    health: { llm: { configured: true, fast_model: "deepseek-flash", main_model: "deepseek-v4-pro" } },
    currentThreshold: 64_000,
  });
  assert.equal(limit.maxTokens, 1_000_000);
  assert.deepEqual(buildContextThresholdPresets(1_000_000), [0, 64_000, 128_000, 256_000, 512_000, 1_000_000]);
  assert.deepEqual(buildContextThresholdPresets(128_000), [0, 32_000, 64_000, 96_000, 128_000]);
  assert.equal(formatContextTokensShort(0, "zh"), "关闭");
  assert.equal(formatContextTokensShort(0, "en"), "Off");
  assert.equal(formatContextTokensShort(64_000), "64k");
  assert.equal(formatContextTokensShort(1_000_000), "1M");

  const panels = clientSource("components/HarnessSettingsPanels.tsx");
  assert.match(panels, /className="v2-ctx-range"/);
  assert.match(panels, /className="v2-ctx-num-input"/);
  assert.match(panels, /v2-kbd-record-btn/);
  const appSrc = clientSource("App.tsx");
  assert.match(appSrc, /canStepPromptHistory/);
  assert.match(appSrc, /resolveShortcutMap/);
});

test("right sidebar inline import card wraps checkboxes cleanly and folds verbose details", () => {
  const dialogs = clientSource("components/Dialogs.tsx");
  assert.match(dialogs, /import-summary-card/);
  assert.match(dialogs, /import-details/);
  assert.match(dialogs, /import-mode-grid-2/);
  assert.match(dialogs, /import-write-check/);
  const css = clientSource("styles.css");
  assert.match(css, /\.import-form \.checkbox-row[\s\S]*?white-space:\s*normal/);
  assert.match(css, /@container right-rail/);
});

test("approval previews show editable Office content and keep untrusted strings literal", async () => {
  const { officePreview } = await import("./client/lib/office-preview.ts");
  assert.deepEqual(officePreview("book.xlsx", JSON.stringify({
    headers: ["plan", "paid"], rows: [[5, 4]], totals: true,
    formulas: [{ op: "ratio", left: "paid", right: "plan", label: "达成率" }],
  })), { kind: "sheet", columns: ["plan", "paid"], rows: [["5", "4"]], totals: true, formulas: ["达成率 = paid ÷ plan"] });
  const slides = officePreview("deck.PPTX", JSON.stringify({ title: "Status", slides: [{ title: "One", bullets: ["<b>title</b>"] }] }));
  assert.deepEqual(slides, { kind: "slides", title: "Status", sections: [{ heading: "One", lines: ["<b>title</b>"] }] });
  assert.equal(officePreview("bad.docx", "{"), undefined);
  assert.equal(officePreview("bad.xlsx", '{"headers":[],"rows":["x"]}'), undefined);
  assert.equal(officePreview("note.md", "{}"), undefined);
  const { writeFailureLabel } = await import("./client/lib/writeFailure.ts");
  assert.match(writeFailureLabel("TOOL_FAILED:local_notes.patch"), /写入失败/);
});
