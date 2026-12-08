/**
 * Web 控制台静态资源装载。
 *
 * 优先在启动时扫描 `apps/web-console/dist/` 构建产物，构造一份不可变的内存白名单交给
 * `@savalet/app-server` 精确托管；若尚未执行构建（例如刚克隆仓库直接跑单测），
 * 则回退到内置轻页面，保证服务端与测试环境都不会崩溃。
 *
 * 安全约束：
 * - 只读取白名单扩展名，递归路径逐段校验，任何 `..`、反斜杠、控制字符或异常字符直接跳过；
 * - 不读取白名单之外的路径，也不在请求阶段访问文件系统，因此不存在目录穿越；
 * - 当前 `WebConsoleAsset.body` 是 UTF-8 文本，二进制资源（png/ico/woff2）暂不发布，
 *   避免被服务端按 UTF-8 重新编码后损坏。
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface WebConsoleAsset {
  path: string;
  content_type: string;
  body: string;
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DIST_DIR = join(MODULE_DIR, "..", "dist");

const CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
});

/** 当前静态资源结构只承载 UTF-8 文本，二进制类型只登记、不读取。 */
const TEXT_EXTENSIONS = new Set([".html", ".js", ".mjs", ".css", ".svg"]);
const MAX_FILES = 200;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta name="color-scheme" content="light dark">
  <title>Savalet 知侍 · 数字书斋</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="stylesheet" href="/console.css">
</head>
<body>
  <main class="fallback">
    <p class="eyebrow">Savalet 知侍 · 静态资源回退页</p>
    <h1>Savalet 知侍</h1>
    <p>当前尚未找到前端构建产物，因此展示内置轻页面。请先运行：</p>
    <pre><code>pnpm --filter @savalet/app-web-console build</code></pre>
    <p class="muted">构建完成后重启服务，即可进入完整的现代数字书斋工作台。</p>
    <p id="fallback-status" class="muted" role="status">正在检查服务状态…</p>
  </main>
  <script type="module" src="/app.js"></script>
</body>
</html>
`;

const FALLBACK_CSS = `:root {
  color-scheme: light dark;
  --paper: #faf8f4;
  --ink: #1f2523;
  --muted: #6b6a63;
  --line: #e8e3d9;
  --jade: #17594a;
  --card: #ffffff;
  font-family: "PingFang SC", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif;
}
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--paper); color: var(--ink); padding: 24px; }
.fallback { width: min(560px, 100%); background: var(--card); border: 1px solid var(--line); border-radius: 18px; padding: 32px; line-height: 1.75; box-shadow: 0 18px 48px rgba(23, 89, 74, .08); }
.eyebrow { margin: 0 0 6px; color: var(--jade); font-size: 12px; letter-spacing: .18em; text-transform: uppercase; }
h1 { margin: 0 0 12px; font-family: Georgia, "Songti SC", serif; font-size: 28px; }
pre { background: #111517; color: #ece8df; border-radius: 12px; padding: 14px 16px; overflow: auto; }
.muted { color: var(--muted); font-size: 13px; }
@media (prefers-color-scheme: dark) {
  :root { --paper: #111517; --ink: #ece8df; --muted: #9aa6a1; --line: #273035; --card: #181e21; --jade: #4eb8a0; }
}
`;

const FALLBACK_JS = `const status = document.getElementById("fallback-status");

async function probe() {
  if (!status) return;
  try {
    const health = await fetch("/health", {
      credentials: "same-origin",
      headers: { Accept: "application/json" }
    });
    if (!health.ok) {
      status.textContent = "服务返回 HTTP " + health.status + "：请检查后端配置。";
      return;
    }
    const data = await health.json();
    const dataPlane = data.ipc && data.ipc.ok ? "数据面正常" : "数据面离线";
    const llm = data.llm && data.llm.configured ? "LLM 已配置" : "LLM 未配置密钥";
    status.textContent = "服务在线 · " + dataPlane + " · " + llm;
  } catch (error) {
    status.textContent = "无法连接 Savalet 服务。";
  }
}

probe();
`;

const FALLBACK_FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="Savalet"><path d="M32 0.8 C49.9 0.8 56.6 0.8 60.0 4.2 C63.2 7.4 63.2 14.1 63.2 32 C63.2 49.9 63.2 56.6 60.0 60.0 C56.6 63.2 49.9 63.2 32 63.2 C14.1 63.2 7.4 63.2 4.2 60.0 C0.8 56.6 0.8 49.9 0.8 32 C0.8 14.1 0.8 7.4 4.2 4.2 C7.4 0.8 14.1 0.8 32 0.8 Z" fill="#FFFFFF" stroke="#0F141A" stroke-opacity="0.10" stroke-width="1.2"/><g transform="translate(32 32) scale(0.104) translate(-512 -512)"><path d="M 672 332 L 700 360 C 706 366 706 375 700 381 L 624 457 C 619 462 613 464 606 464 L 494 464 L 494 524 L 438.12 468.12 A 42.25 42.25 0 0 1 468 396 L 594 396 Z" fill="#1B6D65" fill-opacity="0.15"/><path d="M 352 692 L 324 664 C 318 658 318 649 324 643 L 400 567 C 405 562 411 560 418 560 L 530 560 L 530 500 L 585.88 555.88 A 42.25 42.25 0 0 1 556 628 L 430 628 Z" fill="#1B6D65" fill-opacity="0.15"/><path fill="#FFFFFF" d="M 443.94 312 L 665.93 312 A 5 5 0 0 1 669.46 320.54 L 594 396 L 468 396 A 42.25 42.25 0 0 0 438.12 468.12 L 530 560 L 433.94 560 A 24 24 0 0 1 416.97 552.97 L 319.14 455.14 A 20 20 0 0 1 319.14 426.86 L 426.97 319.03 A 24 24 0 0 1 443.94 312 Z"/><path fill="#0F524C" fill-rule="evenodd" d="M 443.94 312 L 665.93 312 A 5 5 0 0 1 669.46 320.54 L 594 396 L 468 396 A 42.25 42.25 0 0 0 438.12 468.12 L 530 560 L 433.94 560 A 24 24 0 0 1 416.97 552.97 L 319.14 455.14 A 20 20 0 0 1 319.14 426.86 L 426.97 319.03 A 24 24 0 0 1 443.94 312 Z M 443.94 326 A 10 10 0 0 0 436.87 328.93 L 329.04 436.76 A 6 6 0 0 0 329.04 445.24 L 426.87 543.07 A 10 10 0 0 0 433.94 546 L 496.20 546 L 428.23 478.02 A 56.25 56.25 0 0 1 468 382 L 588.20 382 L 644.20 326 Z"/><path fill="#FFFFFF" d="M 580.06 712 L 358.07 712 A 5 5 0 0 1 354.54 703.46 L 430 628 L 556 628 A 42.25 42.25 0 0 0 585.88 555.88 L 494 464 L 590.06 464 A 24 24 0 0 1 607.03 471.03 L 704.86 568.86 A 20 20 0 0 1 704.86 597.14 L 597.03 704.97 A 24 24 0 0 1 580.06 712 Z"/><path fill="#0F524C" fill-rule="evenodd" d="M 580.06 712 L 358.07 712 A 5 5 0 0 1 354.54 703.46 L 430 628 L 556 628 A 42.25 42.25 0 0 0 585.88 555.88 L 494 464 L 590.06 464 A 24 24 0 0 1 607.03 471.03 L 704.86 568.86 A 20 20 0 0 1 704.86 597.14 L 597.03 704.97 A 24 24 0 0 1 580.06 712 Z M 580.06 698 A 10 10 0 0 0 587.13 695.07 L 694.96 587.24 A 6 6 0 0 0 694.96 578.76 L 597.13 480.93 A 10 10 0 0 0 590.06 478 L 527.80 478 L 595.77 545.98 A 56.25 56.25 0 0 1 556 642 L 435.80 642 L 379.80 698 Z"/><polygon points="494,464 530,500 530,560 494,524" fill="#FF5A1F"/><polygon points="494,464 530,500 530,518" fill="#D9410C"/></g></svg>
`;

function frozenAsset(path: string, content_type: string, body: string): WebConsoleAsset {
  return Object.freeze({ path, content_type, body });
}

/** 未构建 dist 时的内置回退资源，保持与完整界面相同的入口路径。 */
export const FALLBACK_ASSETS: ReadonlyMap<string, WebConsoleAsset> = new Map(
  [
    frozenAsset("/", "text/html; charset=utf-8", INDEX_HTML),
    frozenAsset("/index.html", "text/html; charset=utf-8", INDEX_HTML),
    frozenAsset("/app.js", "text/javascript; charset=utf-8", FALLBACK_JS),
    frozenAsset("/console.css", "text/css; charset=utf-8", FALLBACK_CSS),
    frozenAsset("/favicon.svg", "image/svg+xml; charset=utf-8", FALLBACK_FAVICON),
  ].map((asset) => [asset.path, asset]),
);

function isValidSegment(segment: string): boolean {
  return SAFE_SEGMENT.test(segment) && !segment.includes("..");
}

function collectFiles(root: string, current: string, output: string[]): void {
  const entries = readdirSync(current, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  for (const entry of entries) {
    if (output.length >= MAX_FILES) return;
    if (entry.isSymbolicLink()) continue;
    if (!isValidSegment(entry.name)) continue;
    const fullPath = join(current, entry.name);
    if (entry.isDirectory()) {
      collectFiles(root, fullPath, output);
      continue;
    }
    if (!entry.isFile()) continue;
    const extension = extname(entry.name).toLowerCase();
    if (!TEXT_EXTENSIONS.has(extension)) continue;
    output.push(relative(root, fullPath));
  }
}

/**
 * 扫描指定目录，返回精确静态白名单。
 *
 * 目录不存在、没有可用文件或读取失败时自动回退到内置轻页面。
 */
export function loadWebConsoleAssets(distDir: string = DEFAULT_DIST_DIR): ReadonlyMap<string, WebConsoleAsset> {
  if (typeof distDir !== "string" || distDir.length === 0 || !existsSync(distDir)) {
    return FALLBACK_ASSETS;
  }

  let relativeFiles: string[] = [];
  try {
    collectFiles(distDir, distDir, relativeFiles);
  } catch {
    return FALLBACK_ASSETS;
  }
  if (relativeFiles.length === 0) return FALLBACK_ASSETS;

  const assets = new Map<string, WebConsoleAsset>();
  let totalBytes = 0;
  for (const relativeFile of relativeFiles) {
    const segments = relativeFile.split(sep);
    if (segments.length === 0 || segments.some((segment) => !isValidSegment(segment))) continue;
    const extension = extname(relativeFile).toLowerCase();
    const contentType = CONTENT_TYPES[extension];
    if (!contentType) continue;
    let body: string;
    try {
      const buffer = readFileSync(join(distDir, relativeFile));
      if (buffer.byteLength > MAX_FILE_BYTES) continue;
      totalBytes += buffer.byteLength;
      if (totalBytes > MAX_TOTAL_BYTES) break;
      body = buffer.toString("utf8");
    } catch {
      continue;
    }
    const path = `/${segments.join("/")}`;
    assets.set(path, frozenAsset(path, contentType, body));
  }

  if (assets.size === 0) return FALLBACK_ASSETS;

  // `/` 与 `/index.html` 指向同一份首页，方便直接访问根路径。
  const index = assets.get("/index.html");
  if (index && !assets.has("/")) {
    assets.set("/", frozenAsset("/", index.content_type, index.body));
  }
  return assets;
}

export const WEB_CONSOLE_ASSETS: ReadonlyMap<string, WebConsoleAsset> = loadWebConsoleAssets();

/**
 * 按精确白名单返回静态资源，拒绝 URL 解码后的 `..`、反斜杠与控制字符。
 * 请求阶段不读取文件系统，因此不存在目录穿越风险。
 */
export function getWebConsoleAsset(requestPath: string): WebConsoleAsset | null {
  if (typeof requestPath !== "string") return null;
  let decoded = requestPath;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (
    decoded.length === 0 ||
    decoded.length > 200 ||
    /[\u0000-\u001f\u007f]/.test(decoded) ||
    decoded.includes("..") ||
    decoded.includes("\\")
  ) {
    return null;
  }
  const normalized = decoded.startsWith("/") ? decoded : `/${decoded}`;
  return WEB_CONSOLE_ASSETS.get(normalized) ?? null;
}

export function listWebConsoleAssets(): WebConsoleAsset[] {
  return [...WEB_CONSOLE_ASSETS.values()].map((asset) => ({ ...asset }));
}
