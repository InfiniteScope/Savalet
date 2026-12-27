import assert from "node:assert/strict";
import test from "node:test";
import { ToolIndex, ToolDiscovery, ToolVectorCache, type ToolLabel } from "./index.ts";

const endpoint = { url: "http://127.0.0.1:1919/api/embed", model: "tiny", dimensions: 3 };
const labels: ToolLabel[] = [
  ...Array.from({ length: 52 }, (_, i) => ({ name: "misc." + i, description: "Other inventory" })),
  { name: "room.usage", description: "Room availability and reservation" },
  { name: "media.cc", description: "Audio transcription" },
];
const message = "帮我找个能开会的地方，然后把录音转成文字";
function mock(log: string[][] = [], before?: (n: number) => void): typeof fetch {
  return async (_url, opts) => {
    assert.equal(opts?.redirect, "error");
    assert.equal(opts.headers && new Headers(opts.headers).has("Authorization"), false);
    const words: string[] = JSON.parse(String(opts?.body)).input;
    log.push(words);
    before?.(log.length);
    return Response.json({ embeddings: words.map(w => /Room|开会/u.test(w) ? [1, 0, 0] :
      /Audio|录音/u.test(w) ? [0, 1, 0] : [0, 0, 1]) });
  };
}

test("one turn can surface multiple capabilities without a shared word; explicit IDs still win", async () => {
  const calls: string[][] = [];
  const discovery = new ToolDiscovery({ owner: "a", endpoint, fetchImpl: mock(calls) });
  const index = new ToolIndex(labels);
  assert.equal(index.rank(message)[0]!.score, 0);
  const scores = await discovery.score(message, labels);
  assert.deepEqual([...scores!.keys()], ["room.usage", "media.cc"]);
  assert.equal(index.rank("misc.3", "request", scores)[0]!.name, "misc.3");
  assert.equal(index.rank("nothing", "clue", scores)[0]!.score, 0);
  assert.equal((await discovery.score("今天好", labels))?.size, 0);
  assert.equal(calls.length, 5);
  assert.ok(calls.every(row => row.length <= 24));
});

test("only label vectors are reused, keyed by owner, endpoint, model and content", async () => {
  const cache = new ToolVectorCache();
  const calls: string[][] = [];
  const turn = (owner: string, name = "tiny") =>
    new ToolDiscovery({ owner, endpoint: { ...endpoint, model: name }, cache, fetchImpl: mock(calls) });
  const items = labels.slice(-2);
  const a = turn("A");
  await a.score(message, items);
  assert.equal(cache.size, 4);
  await a.score(message, items);
  assert.equal(calls.length, 2);
  await turn("A").score(message, items);
  assert.equal(calls.length, 3);
  await turn("B").score(message, items);
  await turn("A", "other").score(message, items);
  assert.equal(calls.length, 7);
  await turn("A").score(message, [items[0]!, { ...items[1]!, description: "Subtitles" }]);
  assert.equal(calls.length, 9);
  assert.deepEqual(calls[8], ["Subtitles (media.cc)"]);
  const revised = () => new ToolDiscovery({ owner: "A", cache, fetchImpl: mock(calls),
    endpoint: { ...endpoint, model: "tiny", weights_revision: "1".repeat(32) } });
  await revised().score(message, items);
  assert.equal(calls.length, 11);
  await revised().score(message, items);
  assert.equal(calls.length, 12);
  assert.doesNotMatch(JSON.stringify(cache), /Subtitles|开会|media\.cc/);
});

test("one strong subgoal is not drowned by high absolute scores in a different query space", async () => {
  const d = new ToolDiscovery({ owner: "a", endpoint, fetchImpl: async (_url, cfg) => {
    const input: string[] = JSON.parse(String(cfg!.body)).input;
    const vectors = input.map(text => {
      if (text.includes("然后")) return [1, 0, 0];
      if (text.includes("开会")) return [0, 1, 0];
      if (text.includes("Room")) return [0, 0.18, 0.984];
      if (text.includes("Audio")) return [0.92, 0, 0.392];
      if (/misc\.(?:[0-7])\)/.test(text)) return [0.58, 0, 0.815];
      return [0, 0, 1];
    });
    return Response.json({ embeddings: vectors });
  } });
  const matches = new ToolIndex(labels).rank(message, "request", await d.score(message, labels));
  assert.ok(matches.slice(0, 6).some(r => r.name === "room.usage"));
  assert.equal(matches[0]!.name, "media.cc");
});

test("no text to remote or credentialed services, no history, code, URL, path or key in local probes", async () => {
  const log: string[][] = [];
  const fetchImpl = mock(log);
  for (const ep of [{ ...endpoint, api_key: "x" }, { ...endpoint, url: "http://remote/api/embed" },
    { ...endpoint, url: endpoint.url + "?a=1" }, { ...endpoint, url: "http://localhost/fetch" }]) {
    assert.equal(await new ToolDiscovery({ owner: "a", endpoint: ep, fetchImpl }).score(message, labels), undefined);
  }
  assert.equal(log.length, 0);
  const service = new ToolDiscovery({ owner: "a", endpoint, fetchImpl });
  const secret = "sk-" + "h".repeat(49);
  assert.ok(!service.includesPhrase("https://example.test/invisible", "invisible"));
  assert.ok(!service.includesPhrase("code ```do-not-use```", "do-not-use"));
  assert.ok(!service.includesPhrase("token " + secret, "hhhhhh"));
  assert.ok(service.includesPhrase(message, "开会"));
  await service.score(message + " abc@invalid.example /private/location.txt " + secret +
    " ```do-not-use-this``` https://fake.test/other", [
    { name: "open", description: "Audio https://private.local/test/secret" },
  ]);
  assert.doesNotMatch(JSON.stringify(log), /abc@|invalid\.example|location\.txt|hhhhhhhh|do-not-use|fake\.test|private\.local/);
  assert.match(JSON.stringify(log), /开会/);
});

test("no partial ranking on revocation, abort, inconsistent dimensions or malformed batches", async () => {
  for (const fault of ["grant", "abort", "endpoint", "bad", "width", "timeout"]) {
    const log: string[][] = [];
    const abort = new AbortController();
    let active = true;
    let current = true;
    const fetcher = mock(log, n => {
      if (n !== 2) return;
      if (fault === "grant") active = false;
      if (fault === "abort") abort.abort();
      if (fault === "endpoint") current = false;
    });
    const cache = new ToolVectorCache();
    const discovery = new ToolDiscovery({ owner: "A", endpoint: { ...endpoint, timeout_ms: 50 }, cache,
      signal: abort.signal, isCurrent: () => current, fetchImpl: async (url, init) => {
        const response = await fetcher(url, init);
        if (log.length === 2) {
          if (fault === "bad") return Response.json({ embeddings: [] });
          if (fault === "width") return Response.json({ embeddings: log[1]!.map(() => [0, 1]) });
          if (fault === "timeout") {
            await new Promise(resolve => setTimeout(resolve, 60));
            init?.signal?.throwIfAborted();
          }
        }
        return response;
      } });
    assert.equal(await discovery.score(message, labels, () => active), undefined, fault);
    assert.equal(log.length, 2);
    assert.equal(cache.size, 0);
  }
});

test("large cold catalogs warm once across windows, never return the early fragment, and stop on close", async () => {
  const cache = new ToolVectorCache();
  const gate = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const history: (number | string)[] = [];
  const log: string[][] = [];
  const active = mock(log);
  const make = () => new ToolDiscovery({ owner: "a", endpoint, cache,
    startIndex: () => ({
      progress(done) { history.push(done); },
      finish(outcome) { history.push(outcome); ready.resolve(); },
    }),
    fetchImpl: async (url, init) => {
      const result = await active(url, init);
      if (log.at(-1)?.some(s => s.includes("misc.25"))) await gate.promise;
      return result;
    } });
  const a = make(), b = make();
  const scores = await Promise.all([a.score(message, labels), b.score(message, labels)]);
  assert.deepEqual(scores, [undefined, undefined]);
  assert.equal(cache.pending, 1);
  assert.deepEqual(history, [0, 24]);
  gate.resolve();
  await ready.promise;
  const warm = await make().score(message, labels);
  assert.equal(warm?.size, 2);
  assert.deepEqual(history, [0, 24, 48, 56, "completed"]);
  assert.equal(log.flat().filter(s => s.includes("misc.25")).length, 1);
  await cache.close();
  assert.equal(cache.size, 0);
  assert.equal(cache.pending, 0);
  assert.equal(await a.score(message, labels), undefined);
});

test("server shutdown cancels a slow catalog without reporting completion", async () => {
  const cache = new ToolVectorCache();
  const begun = Promise.withResolvers<void>();
  const history: string[] = [];
  const discovery = new ToolDiscovery({ owner: "a", cache, endpoint,
    startIndex: () => ({ progress() {}, finish(status) { history.push(status); } }),
    fetchImpl: async (url, init) => {
      if (JSON.parse(String(init?.body)).input.length <= 3) return mock()(url, init);
      begun.resolve();
      return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("stopped"))));
    } });
  const scored = discovery.score(message, labels);
  await begun.promise;
  await cache.close();
  assert.equal(await scored, undefined);
  assert.deepEqual(history, ["discard"]);
  assert.equal(cache.pending, 0);
});
