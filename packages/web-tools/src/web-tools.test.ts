import assert from "node:assert/strict";
import test from "node:test";
import type { RequestContext } from "@savalet/contracts";
import {
  createWebToolsService,
  htmlToMarkdown,
  isBlockedAddress,
  WebToolsError,
  type WebToolsOptions,
} from "./index.ts";

const CONFIG = {
  enabled: true,
  timeout_ms: 1000,
  max_response_bytes: 20_000,
  block_private_networks: true,
};

function guestCtx(): RequestContext {
  return {
    request_id: "req_web",
    session_id: "ses_web",
    message: "推荐几个站外的算法学习网站。",
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "guest", user_id: "anon", visible_scopes: ["blog-public"] },
    location: { kind: "web", page_url: "https://infinitescope.site/" },
  };
}

function publicDns(records: Record<string, string[]> = {}): WebToolsOptions["dns_lookup"] {
  const table: Record<string, string[]> = {
    "example.com": ["93.184.216.34"],
    "example.org": ["93.184.216.34"],
    "html.duckduckgo.com": ["52.142.124.215"],
    ...records,
  };
  return async (hostname: string) => {
    const addresses = table[hostname];
    if (!addresses) throw new Error(`unknown host ${hostname}`);
    return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isWebError(code: string) {
  return (error: unknown) => error instanceof WebToolsError && error.code === code;
}

test("SSRF guard rejects loopback, link-local, private, reserved and non-http URLs before fetch", async () => {
  let calls = 0;
  const service = createWebToolsService(CONFIG, {
    fetch_impl: (async () => {
      calls += 1;
      return htmlResponse("<html><body>should not fetch</body></html>");
    }) as typeof fetch,
    dns_lookup: publicDns(),
  });

  const blocked = [
    "http://127.0.0.1/admin",
    "http://169.254.169.254/latest/meta-data",
    "http://192.168.1.1/",
    "http://10.0.0.8/",
    "http://172.16.0.1/",
    "http://0.0.0.0/",
    "http://[::1]/",
    "http://[::]/",
    "http://[::127.0.0.1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[fec0::1]/",
    "http://[fe80::1]/",
    "http://[fc00::1]/",
    "http://[64:ff9b::127.0.0.1]/",
    "http://[100::1]/",
    "file:///etc/passwd",
    "ftp://example.com/file",
  ];

  for (const url of blocked) {
    await assert.rejects(service.fetchUrl(url), (error: unknown) => {
      assert.ok(error instanceof WebToolsError);
      assert.ok(
        error.code === "PRIVATE_NETWORK_BLOCKED" ||
          error.code === "PROTOCOL_FORBIDDEN" ||
          error.code === "INVALID_URL",
        `unexpected code ${error.code} for ${url}`,
      );
      return true;
    });
  }
  assert.equal(calls, 0, "所有 SSRF 攻击都必须在真正 fetch 之前被拒绝");
  assert.equal(isBlockedAddress("127.0.0.1"), true);
  assert.equal(isBlockedAddress("93.184.216.34"), false);
  assert.equal(isBlockedAddress("::ffff:127.0.0.1"), true);
  assert.equal(isBlockedAddress("::127.0.0.1"), true);
  assert.equal(isBlockedAddress("fec0::1"), true);
  assert.equal(isBlockedAddress("2606:2800:220:1:248:1893:25c8:1946"), false);
});

test("DNS resolution to private address is rejected", async () => {
  let calls = 0;
  const service = createWebToolsService(CONFIG, {
    fetch_impl: (async () => {
      calls += 1;
      return htmlResponse("should not fetch");
    }) as typeof fetch,
    dns_lookup: publicDns({ "internal.example": ["10.0.0.5"] }),
  });

  await assert.rejects(
    service.fetchUrl("http://internal.example/admin"),
    isWebError("PRIVATE_NETWORK_BLOCKED"),
  );
  assert.equal(calls, 0);
});

test("every redirect hop is revalidated and 302 to loopback is blocked", async () => {
  let calls = 0;
  const service = createWebToolsService(CONFIG, {
    fetch_impl: (async () => {
      calls += 1;
      return new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/admin" },
      });
    }) as typeof fetch,
    dns_lookup: publicDns(),
  });

  await assert.rejects(
    service.fetchUrl("https://example.com/start"),
    isWebError("PRIVATE_NETWORK_BLOCKED"),
  );
  assert.equal(calls, 1, "重定向目标必须在第二次 fetch 前被拒绝");
});

test("redirect loop is capped at three hops", async () => {
  let calls = 0;
  const service = createWebToolsService(CONFIG, {
    fetch_impl: (async (input: RequestInfo | URL) => {
      calls += 1;
      const current = new URL(String(input));
      return new Response(null, {
        status: 302,
        headers: { location: new URL("/next", current).toString() },
      });
    }) as typeof fetch,
    dns_lookup: publicDns(),
  });

  await assert.rejects(
    service.fetchUrl("https://example.com/start"),
    isWebError("TOO_MANY_REDIRECTS"),
  );
  assert.equal(calls, 4, "初始请求 + 最多 3 次重定向后必须停止");
});

test("HTML is cleaned into lightweight markdown and marked as untrusted web evidence", async () => {
  const html = `<!doctype html>
<html>
  <head>
    <title>示例 &amp; 标题</title>
    <style>.secret { color: red; }</style>
    <script>alert("evil")</script>
  </head>
  <body>
    <h1>算法学习</h1>
    <p>正文包含 <a href="/next">站内链接</a>。</p>
    <ul><li>Tarjan</li><li>回溯</li></ul>
    <pre><code>const x = 1;</code></pre>
  </body>
</html>`;
  const service = createWebToolsService(CONFIG, {
    fetch_impl: (async () => htmlResponse(html)) as typeof fetch,
    dns_lookup: publicDns(),
  });

  const result = await service.fetchUrl("https://example.com/start");
  assert.equal(result.url, "https://example.com/start");
  assert.equal(result.title, "示例 & 标题");
  assert.match(result.markdown, /# 算法学习/);
  assert.match(result.markdown, /- Tarjan/);
  assert.match(result.markdown, /\[站内链接\]\(https:\/\/example\.com\/next\)/);
  assert.match(result.markdown, /const x = 1;/);
  assert.doesNotMatch(result.markdown, /alert|\.secret|color: red/);
  assert.equal(result.evidence.source_type, "web");
  assert.equal(result.evidence.visibility, "external-untrusted");
  assert.equal(result.evidence.locator.url, "https://example.com/start");
  assert.equal(result.truncated, false);
});

test("response body is streamed and capped at max_response_bytes", async () => {
  const service = createWebToolsService(
    { ...CONFIG, max_response_bytes: 100 },
    {
      fetch_impl: (async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("a".repeat(120)));
            controller.enqueue(new TextEncoder().encode("b".repeat(80)));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }) as typeof fetch,
      dns_lookup: publicDns(),
    },
  );

  const result = await service.fetchUrl("https://example.com/large");
  assert.equal(result.truncated, true);
  assert.equal(result.markdown.length, 100);
  assert.match(result.markdown, /^a+$/);
});

test("timeout, unsupported content type, credentials and disabled config fail closed", async () => {
  const timeoutService = createWebToolsService(
    { ...CONFIG, timeout_ms: 20 },
    {
      fetch_impl: ((_input: RequestInfo | URL, _init?: RequestInit) =>
        new Promise<Response>(() => {
          // 永不返回，验证 withDeadline 的总超时；不会留下定时器阻止进程退出。
        })) as typeof fetch,
      dns_lookup: publicDns(),
    },
  );
  await assert.rejects(
    timeoutService.fetchUrl("https://example.com/slow"),
    isWebError("TIMEOUT"),
  );

  const pdfService = createWebToolsService(CONFIG, {
    fetch_impl: (async () =>
      new Response("%PDF-1.7", {
        status: 200,
        headers: { "content-type": "application/pdf" },
      })) as typeof fetch,
    dns_lookup: publicDns(),
  });
  await assert.rejects(
    pdfService.fetchUrl("https://example.com/file.pdf"),
    isWebError("UNSUPPORTED_CONTENT_TYPE"),
  );

  const credentialsService = createWebToolsService(CONFIG, {
    fetch_impl: (async () => htmlResponse("no")) as typeof fetch,
    dns_lookup: publicDns(),
  });
  await assert.rejects(
    credentialsService.fetchUrl("https://user:pass@example.com/"),
    isWebError("CREDENTIALS_FORBIDDEN"),
  );

  const disabledService = createWebToolsService({ ...CONFIG, enabled: false }, {
    fetch_impl: (async () => htmlResponse("no")) as typeof fetch,
    dns_lookup: publicDns(),
  });
  await assert.rejects(
    disabledService.fetchUrl("https://example.com/"),
    isWebError("DISABLED"),
  );

  let falseConfigCalls = 0;
  const falseConfigService = createWebToolsService(
    { ...CONFIG, block_private_networks: false },
    {
      fetch_impl: (async () => {
        falseConfigCalls += 1;
        return htmlResponse("no");
      }) as typeof fetch,
      dns_lookup: publicDns(),
    },
  );
  await assert.rejects(
    falseConfigService.fetchUrl("http://127.0.0.1/"),
    isWebError("PRIVATE_NETWORK_BLOCKED"),
    "防 SSRF 不能被配置关闭",
  );
  assert.equal(falseConfigCalls, 0);
});

test("HTML without a content-type header is still cleaned", async () => {
  const service = createWebToolsService(CONFIG, {
    fetch_impl: (async () =>
      new Response("<html><head><title>无类型</title></head><body><h1>标题</h1></body></html>", {
        status: 200,
      })) as typeof fetch,
    dns_lookup: publicDns(),
  });
  const result = await service.fetchUrl("https://example.com/no-type");
  assert.equal(result.title, "无类型");
  assert.match(result.markdown, /# 标题/);
  assert.doesNotMatch(result.markdown, /<html|<h1>/i);
});

test("searchRelated returns untrusted evidence, skips private result URLs and sanitizes topics", async () => {
  const searchPage = `
    <html><body>
      <div class="result">
        <a rel="nofollow" class="result__a" href="https://example.org/learn">算法学习站</a>
        <a class="result__snippet">公开算法教程与题解。</a>
      </div>
      <div class="result">
        <a rel="nofollow" class="result__a" href="https://example.net/private">内网伪装结果</a>
        <a class="result__snippet">不应被采纳。</a>
      </div>
    </body></html>`;
  let requestedUrl = "";
  const service = createWebToolsService(CONFIG, {
    fetch_impl: (async (input: RequestInfo | URL) => {
      requestedUrl = String(input);
      return htmlResponse(searchPage);
    }) as typeof fetch,
    dns_lookup: publicDns({ "example.net": ["10.1.2.3"] }),
  });

  const result = await service.searchRelated(guestCtx(), [
    "/home/admin/notes/.env API_KEY=SECRET Tarjan",
    "算法",
  ]);
  assert.equal(result.evidences.length, 1);
  assert.equal(result.evidences[0]?.source_type, "web");
  assert.equal(result.evidences[0]?.visibility, "external-untrusted");
  assert.equal(result.evidences[0]?.locator.url, "https://example.org/learn");
  assert.ok(result.warnings.includes("EXTERNAL_EVIDENCE_UNTRUSTED"));
  assert.ok(
    result.warnings.some((warning) => warning.startsWith("WEB_SEARCH_RESULT_BLOCKED")),
  );
  assert.doesNotMatch(requestedUrl, /home|admin|\.env|SECRET/i);
  assert.match(requestedUrl, /Tarjan/);
});

test("searchRelated safely degrades when search page has no results", async () => {
  const service = createWebToolsService(CONFIG, {
    fetch_impl: (async () => htmlResponse("<html><body>没有结果</body></html>")) as typeof fetch,
    dns_lookup: publicDns(),
  });
  const result = await service.searchRelated(guestCtx(), ["Tarjan"]);
  assert.deepEqual(result.evidences, []);
  assert.ok(result.warnings.includes("WEB_SEARCH_EMPTY_RESULTS"));
});

test("htmlToMarkdown handles relative links, entities and fenced code", () => {
  const markdown = htmlToMarkdown(
    '<h2>标题</h2><p>A &amp; B <a href="javascript:alert(1)">坏链接</a></p><pre><code>x &lt; y</code></pre>',
    "https://example.com/base",
  );
  assert.match(markdown, /## 标题/);
  assert.match(markdown, /A & B 坏链接/);
  assert.doesNotMatch(markdown, /javascript:/);
  assert.match(markdown, /x < y/);
});

test("model fallback filters a fixed public catalog locally, excludes MoE active sizes and untrusted ids", async () => {
  const urls: string[] = [];
  const service = createWebToolsService(CONFIG, {
    dns_lookup: publicDns({ "huggingface.co": ["93.184.216.34"] }),
    fetch_impl: async input => {
      urls.push(String(input));
      if (urls.length === 1) return htmlResponse("<html></html>");
      return Response.json(["lab/good-2B", "lab/good-2B-GGUF", "lab/large-24B-A2B", "lab/other-20B", "lab/../../bad-2B"]
        .map(id => ({ id, createdAt: "2026-05-01" })));
    },
  });
  const result = await service.searchRelated({ ...guestCtx(), viewer: { ...guestCtx().viewer, role: "owner" } },
    ["small language models", "2B", "local inference", "recent releases"]);
  assert.equal(urls.length, 2);
  assert.doesNotMatch(urls[1]!, /2B|small language/);
  assert.deepEqual(result.evidences.map(e => e.title), ["lab/good-2B"]);
  assert.equal(result.evidences[0]?.visibility, "external-untrusted");
  assert.ok(result.warnings.includes("WEB_SEARCH_CATALOG_FALLBACK"));
});

test("feed fallback remains owner-only and revalidates every result URL", async () => {
  let calls = 0;
  const service = createWebToolsService(CONFIG, {
    dns_lookup: publicDns(), fetch_impl: async () => htmlResponse("<html></html>"),
    feed_search: async () => {
      calls++;
      return ["http://127.0.0.1/admin", "https://example.org/post"].map(url => ({ title: "post", snippet: "news", url }));
    },
  });
  await service.searchRelated(guestCtx(), ["recent news"]);
  assert.equal(calls, 0);
  const result = await service.searchRelated({ ...guestCtx(), viewer: { ...guestCtx().viewer, role: "owner" } }, ["recent news"]);
  assert.equal(calls, 1);
  assert.deepEqual(result.evidences.map(e => e.locator.url), ["https://example.org/post"]);
  assert.ok(result.warnings.includes("WEB_SEARCH_FEED_FALLBACK"));
});
