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
import { parseInline, parseMarkdown } from "./client/lib/markdown.ts";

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
    assert.doesNotMatch(source, /\.innerHTML\s*=/, `${file} 使用 innerHTML`);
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
    assert.ok(!read(file).includes("fetch("), `${file} 不应直接调用 fetch`);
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
    "/api/admin/scan",
    "/api/admin/profile",
    "/api/admin/profile/export",
    "/api/admin/notes/confirm",
  ]) {
    assert.ok(api.includes(endpoint), `api.ts 缺少端点 ${endpoint}`);
  }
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
  assert.match(app, /公开访客/);
  assert.match(app, /主人工作台/);
  assert.match(app, /isComposing/);
  assert.match(app, /Shift\+Enter/);
  assert.match(app, /AbortController/);
  assert.match(app, /onCitation/);
  assert.match(app, /受控写入/);
  assert.match(app, /includeDrafts/);
  assert.match(app, /新会话/);

  const ownerPanels = clientSource("components/OwnerPanels.tsx");
  assert.match(ownerPanels, /局部用户画像/);
  assert.match(ownerPanels, /确认/);
  assert.match(ownerPanels, /驳回/);
  assert.match(ownerPanels, /含草稿/);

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

test("built assets satisfy strict CSP and contain no injection sinks", { skip: !HAS_BUILD }, () => {
  const html = read(join(DIST_DIR, "index.html"));
  assert.match(html, /<script type="module"[^>]+src="\/app\.js"/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /<style[\s>]/i);
  assert.doesNotMatch(html, /\sstyle=/i);
  assert.doesNotMatch(html, /\son\w+\s*=/i);
  assert.doesNotMatch(html, /https?:\/\//i);

  const appJs = read(join(DIST_DIR, "app.js"));
  for (const sink of ["dangerouslySetInnerHTML", "innerHTML", "document.write", "eval(", "new Function"]) {
    assert.ok(!appJs.includes(sink), `构建入口 app.js 含禁用片段：${sink}`);
  }
  assert.ok(appJs.includes("/api/auth/session"));
  assert.ok(appJs.includes("/api/auth/local-bootstrap"));
  assert.ok(appJs.includes("/api/chat/stream"));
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

  // React 生产运行时（chunks/vendor-*.js）内部会引用自身属性名，属于第三方实现；
  // 业务入口 app.js 已在上方确认不含任何注入/求值调用。
  const vendorDir = join(DIST_DIR, "chunks");
  if (existsSync(vendorDir)) {
    const vendor = walk(vendorDir).find((file) => file.endsWith(".js"));
    if (vendor) assert.ok(read(vendor).length > 0);
  }
});
