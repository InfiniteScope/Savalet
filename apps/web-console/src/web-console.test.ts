import assert from "node:assert/strict";
import test from "node:test";
import {
  APP_WEB_CONSOLE_NAME,
  WEB_CONSOLE_ASSETS,
  getWebConsoleAsset,
  listWebConsoleAssets,
} from "./index.ts";

test("web console exposes a small static asset whitelist", () => {
  assert.equal(APP_WEB_CONSOLE_NAME, "@savalet/app-web-console");
  const paths = listWebConsoleAssets().map((asset) => asset.path);
  assert.deepEqual(paths.sort(), [
    "/",
    "/app.js",
    "/console.css",
    "/favicon.svg",
    "/index.html",
  ]);
  assert.equal(WEB_CONSOLE_ASSETS.size, 5);
  assert.match(getWebConsoleAsset("/")?.content_type ?? "", /text\/html/);
  assert.match(getWebConsoleAsset("/app.js")?.content_type ?? "", /javascript/);
  assert.match(getWebConsoleAsset("/console.css")?.content_type ?? "", /text\/css/);
});

test("web console page contains guest and authenticated owner views", () => {
  const html = getWebConsoleAsset("/")?.body ?? "";
  assert.match(html, /公开访客体验/);
  assert.match(html, /本地主人工作台/);
  assert.match(html, /SAVALET_OWNER_TOKEN/);
  assert.match(html, /前端切换不会提升权限|界面切换只改变展示/);
  assert.match(html, /局部用户画像/);
  assert.match(html, /待确认的受控写入/);
  assert.match(html, /引用证据/);
});

test("web console script talks to server endpoints without HTML injection sinks", () => {
  const script = getWebConsoleAsset("/app.js")?.body ?? "";
  assert.match(script, /\/api\/chat\/stream/);
  assert.match(script, /\/api\/admin\/profile/);
  assert.match(script, /\/api\/admin\/notes\/confirm/);
  assert.match(script, /\/api\/admin\/scan/);
  assert.match(script, /AbortController/);
  assert.match(script, /Authorization/);
  assert.match(script, /textContent/);
  assert.ok(!script.includes("innerHTML"));
  assert.ok(!script.includes("document.write"));
  assert.ok(!script.includes("eval("));
  assert.ok(!script.includes("localStorage"));

  const html = getWebConsoleAsset("/")?.body ?? "";
  assert.doesNotMatch(html, /id="include-drafts"[^>]*checked/);
});

test("static asset lookup rejects traversal and unknown files", () => {
  assert.equal(getWebConsoleAsset("../config/savalet.example.yaml"), null);
  assert.equal(getWebConsoleAsset("/../index.html"), null);
  assert.equal(getWebConsoleAsset("/%2e%2e/index.html"), null);
  assert.equal(getWebConsoleAsset("..%5cindex.html"), null);
  assert.equal(getWebConsoleAsset("/missing.js"), null);
  assert.equal(getWebConsoleAsset(""), null);
  assert.equal(getWebConsoleAsset("/index.html\u0000.js"), null);
  assert.equal(getWebConsoleAsset("app.js")?.path, "/app.js");
});
