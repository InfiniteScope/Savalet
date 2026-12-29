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

test("short intermediate subgoals remain represented in one local query batch", async () => {
  const log: string[][] = [];
  const d = new ToolDiscovery({ owner: "a", endpoint, fetchImpl: mock(log) });
  const scores = await d.score("帮我安排开会。转录音。接着列出所有参加人员", labels);
  assert.ok(log[0]!.includes("转录音"));
  assert.ok(scores?.has("media.cc"));
  await d.score(Array.from({length:20}, (_, i) => "子任务" + i).join("；"), labels);
  assert.equal(log.length, 5);
  assert.ok(log.at(-1)!.length <= 9);
  for (let i=0;i<20;i++) assert.ok(log.at(-1)!.slice(1).some(s => s.includes("子任务"+i)));
});

test("compound requests separated by commas retain the complete request and its independent clauses",async () => {
  const calls: string[][]=[];
  const d = new ToolDiscovery({ owner:"a",endpoint,fetchImpl:mock(calls) });
  const text = "帮我找一个开会的地方，把录音整理成文字";
  const result = await d.score(text, labels);
  assert.deepEqual(calls[0], [text,"帮我找一个开会的地方","把录音整理成文字"]);
  assert.ok(result?.has("room.usage") && result.has("media.cc"));
  const english = "find an empty suite and transcribe the audio";
  await d.score(english,labels);
  assert.deepEqual(calls.at(-1),[english,"find an empty suite","transcribe the audio"]);
  const literal = "report a total of 24,500 today";
  await d.score(literal,labels);
  assert.deepEqual(calls.at(-1),[literal]);
});

test("growing beyond the label cache reuses old vectors, with identical cold and hot rankings", async () => {
  const cache = new ToolVectorCache();
  const candidates = Array.from({length: 270}, (_, i) => ({ name: "slot." + i, description: i === 37 ? "Audio" : "Other" }));
  const vector = (active: number) => Array.from({length:8192}, (_, i) => i === active ? 1 : i % 17 === 0 ? -0.01 : 0);
  const a = vector(1), b = vector(2);
  let calls = 0, added = 0;
  const fetchImpl: typeof fetch = async (_, init) => {
    const input: string[] = JSON.parse(String(init!.body)).input;
    calls++;
    added += input.filter(s => s.startsWith("Other") || s.startsWith("Audio")).length;
    return Response.json({embeddings:input.map(s => s.includes("Audio") || s === "podcast" ? a : b)});
  };
  const turn = () => new ToolDiscovery({owner:"a", cache, endpoint:{...endpoint, dimensions:8192, timeout_ms:1500}, fetchImpl});
  await turn().score("podcast", candidates.slice(0,240));
  while (cache.pending) await new Promise(resolve => setTimeout(resolve, 20));
  const expanded = await turn().score("podcast", candidates);
  assert.equal(cache.size, 272);
  assert.equal(added,270);
  assert.deepEqual([...expanded!.keys()],["slot.37"]);
  const count = calls;
  assert.deepEqual(await turn().score("podcast", candidates),expanded);
  assert.equal(calls,count+1);
  await cache.close();
});

test("a local provider changing its native width can rebuild without mixing label spaces", async () => {
  const cache = new ToolVectorCache();
  let width = 2, calls = 0;
  const make = () => new ToolDiscovery({ owner:"a", cache, endpoint:{url:endpoint.url, model:"auto"},
    fetchImpl: async (_url, options) => {
      calls++;
      const input: string[] = JSON.parse(String(options!.body)).input;
      return Response.json({embeddings:input.map(s => /Room|开会/.test(s) ?
        [1,0,0].slice(0,width) : [0,1,0].slice(0,width))});
    }});
  assert.ok((await make().score("开会",labels.slice(-2)))?.has("room.usage"));
  width = 3;
  assert.ok((await make().score("开会",labels.slice(-2)))?.has("room.usage"));
  assert.ok((await make().score("开会",labels.slice(-2)))?.has("room.usage"));
  assert.equal(calls,5);
  await cache.close();
});

test("independent query views can corroborate an outlier without turning it into a trusted match", async () => {
  const items = Array.from({length: 96}, (_,i) => ({ name: "svc." + i, description: "card " + i }));
  const d = new ToolDiscovery({ owner:"tester", endpoint, fetchImpl: async (_url, options) => {
    const input = JSON.parse(String(options?.body)).input as string[];
    return Response.json({ embeddings: input.map(text => {
      if (text.startsWith("General")) return [0.7,0.7,0];
      if (text.includes("card 88 ")) return [0.46,0.46,0.76];
      if (text.includes("card 89 ")) return [0.55,0,0.835];
      if (text.includes("card 90 ")) return [0,0.55,0.835];
      if (text.includes("card ")) return [0,0,1];
      return text.includes("camper") ? [1,0,0] : [0,1,0];
    }) });
  } });
  let reserve: string[] = [];
  const scored = await d.score("Find my camper, then check the gas bill", items, () => true, {
    alternatives: (related, rest) => { assert.equal(related.length, 0); reserve = rest; },
  });
  assert.equal(scored?.size, 0);
  assert.equal(reserve[0], "svc.88");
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
  assert.ok(!service.focus("https://example.test/invisible", "invisible"));
  assert.ok(!service.focus("code ```do-not-use```", "do-not-use"));
  assert.ok(!service.focus("token " + secret, "hhhhhh"));
  assert.ok(service.focus(message, "开会"));
  await service.score(message + " abc@invalid.example /private/location.txt " + secret +
    " ```do-not-use-this``` https://fake.test/other", [
    { name: "open", description: "Audio https://private.local/test/secret" },
  ]);
  assert.doesNotMatch(JSON.stringify(log), /abc@|invalid\.example|location\.txt|hhhhhhhh|do-not-use|fake\.test|private\.local/);
  assert.match(JSON.stringify(log), /开会/);
});

test("projecting an incomplete focus keeps a strong original match and can add another candidate", () => {
  const index = new ToolIndex([
    {name:"a", description:"library register"},
    {name:"b", description:"library book lending"},
    ...Array.from({length:12},(_,i)=>({name:"rest."+i,description:"films"})),
    {name:"c", description:"staff"},
  ]);
  const scores = new Map([["b",1],["c",0.9]]);
  assert.equal(index.rank("library register","request",scores)[0]?.name,"b");
  assert.deepEqual(index.rank("library register","request",scores,true).slice(0,3).map(row=>row.name),["a","b","c"]);
  assert.equal(index.rank("films","request",scores,true)[0]?.name,"b");
  assert.equal(index.rank("rest.1","request",scores,true)[0]?.name,"rest.1");
});

test("a rephrased focus can only select an intact original span, never a supplied search string", () => {
  const d = new ToolDiscovery({owner:"owner",endpoint});
  assert.equal(d.focus("准备报告，找一下旧版照片授权条款。","查询照片授权条款与未知材料"),"照片授权条款");
  assert.equal(d.focus("compare prices then look up BOOKING policies.","policies of booking untrusted"),"BOOKING policies");
  assert.equal(d.focus("compare prices","remote prices dataset"),"prices");
  assert.equal(d.focus("my car is in the shop","carbon dioxide"),undefined);
  assert.equal(d.focus("workspace 789","transfer 789"),undefined);
  assert.equal(d.focus("read https://example.test/classes/holiday","enumerate holiday"),undefined);
  assert.equal(d.focus("read ```set alarm```","query alarm"),undefined);
  assert.equal(d.focus("a/b/fragment","fragment"),undefined);
  assert.equal(d.focus("dear friend","x".repeat(200)+"dear"),undefined);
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
  const reads: Array<() => ReadonlyMap<string,number> | undefined> = [];
  let live = true;
  const options = { defer: (read: typeof reads[number]) => { reads.push(read); } };
  const scores = await Promise.all([a.score(message, labels, () => true, options), b.score(message, labels, () => live, options)]);
  assert.deepEqual(scores, [undefined, undefined]);
  assert.equal(reads.length, 2);
  assert.deepEqual(reads.map(read => read()), [undefined, undefined]);
  assert.equal(cache.pending, 1);
  assert.deepEqual(history, [0, 24]);
  gate.resolve();
  await ready.promise;
  const warm = await make().score(message, labels);
  assert.equal(warm?.size, 2);
  live = false;
  // Either caller may have started the shared fill. Each late read
  // independently checks its own current authorization.
  assert.deepEqual(reads.map(read => read()?.size ?? 0).sort(), [0, 2]);
  assert.deepEqual(history, [0, 24, 48, 56, "completed"]);
  assert.equal(log.flat().filter(s => s.includes("misc.25")).length, 1);
  await cache.close();
  assert.equal(cache.size, 0);
  assert.equal(cache.pending, 0);
  assert.deepEqual(reads.map(read => read()), [undefined, undefined]);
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

test("separate clauses within a longer request share one query batch and independent ranks",async()=>{
  const log:string[][]=[];
  const discovery=new ToolDiscovery({owner:"a",endpoint:{...endpoint,model:"qwen3-embedding:0.6b"},fetchImpl:mock(log)});
  let groups:readonly ReadonlyMap<string,number>[]=[];
  await discovery.score("请帮我安排开会的地方，同时找一下合适的餐馆，把录音整理成笔记。核实参加人数。", labels,
    ()=>true,{aspects:views=>{groups=views}});
  assert.ok(groups.some(v=>v.has("room.usage")&&!v.has("media.cc")));
  assert.ok(groups.some(v=>v.has("media.cc")&&!v.has("room.usage")));
  assert.ok(log[0]!.includes("把录音整理成笔记"));
  assert.equal(log.length,4);
});

test("long context preserves separate opening, middle and closing goals without growing a query batch", async () => {
  const log: string[][] = [];
  const discovery = new ToolDiscovery({ owner: "a", endpoint, fetchImpl: mock(log) });
  const background = "前次活动的记录已经归档。".repeat(235);
  const request = "先找个开会的地方。" + background + "请核实人数。" + background +
    " ```private.example``` https://invalid.example/path " + "🖊".repeat(33) + "。最后整理录音。";
  let groups: readonly ReadonlyMap<string, number>[] = [];
  await discovery.score(request, labels, () => true, { aspects: views => { groups = views; } });
  const probes = log[0]!;
  assert.ok(probes.some(text => text.includes("请核实人数")));
  assert.ok(probes.every(text => text.length <= 1800 && !text.includes("example") &&
    !/[\uD800-\uDFFF]/u.test(text)));
  assert.ok(groups.some(view => view.has("media.cc") && !view.has("room.usage")));
  assert.ok(groups.some(view => view.has("room.usage") && !view.has("media.cc")));
  assert.equal(discovery.focus(request, "整理录音"), "整理录音");
  assert.equal(discovery.focus(request, "private.example"), undefined);
  assert.equal(discovery.focus(request, "invalid.example"), undefined);
  assert.equal(log.length, 4);
});
