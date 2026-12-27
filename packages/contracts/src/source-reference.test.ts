import assert from "node:assert/strict";
import test from "node:test";
import { createHttpSavaletdClient } from "./http-client.ts";
import { sourceReference } from "./source-reference.ts";
import { searchForCoverage } from "./evidence-coverage.ts";

test("only a single unambiguous document source is binding", () => {
  for (const [input, expected] of [
    ["“Visitor Notes.md”", "Visitor Notes.md"],
    ["请帮我读一下 report.pdf", "report.pdf"],
    ["演出清单.txt", "演出清单.txt"],
    ["根据《生物 课程.pdf》回答时间是什么", "生物 课程.pdf"],
    ["请只阅读《研讨会/日程 表.xlsx》", "研讨会/日程 表.xlsx"],
    ["《预算.md》中规定了哪些费用？", "预算.md"],
    ['According to "Demo Notes.DOCX", who took attendance?', "Demo Notes.DOCX"],
    ["Based on papers\\main.md, is the fee optional?", "papers/main.md"],
    ["\x60演示文稿.pptx\x60", "演示文稿.pptx"],
    ["参考文件.md", "参考文件.md"],
  ] as const) assert.equal(sourceReference(input)?.path, expected, input);
  for (const input of [
    "Mention of agenda.md", "Which notes mention one.pdf?", "查找提及 README.md 的其他文章",
    "谁改了 report.pdf", "I need details for report.pdf", "notes.txt 提到了第 4 章没有？",
    "根据《甲.md》和上一份资料回答", "不要用《甲.md》", "《甲.md》除外", "read https://example.com/guide.pdf",
    "不要根据《预算.md》回答", "根据《预算.md》和《合同.pdf》核对", "根据《预算.md》或者合同",
    "A.md vs B.md", "compare “agenda.md”", "What is report.md?", "the note about report.md",
    "www.example.com", "domain.org", "https://example.com/report.md", "docs/api.md.bak", "index.search",
    "D:\\Users\\self\\report.md", "/usr/files/example.md", "file:///src/A.md", "~/A.md", "../A.md", "dir/../A.md",
    "根据《../预算.md》回答", "发行说明.md 只是一个文件名", "《手册》", "ISSUE-107",
  ]) assert.equal(sourceReference(input), undefined, input);
});

test("delimiters separate source from topic for clipped queries and for trailing location clauses", () => {
  for (const [query, path, topic] of [
    ['"trips/field notebook.md" flight time', "trips/field notebook.md", "flight time"],
    ["只看“资料\\开支 表.xlsx”中的伙食费", "资料/开支 表.xlsx", "伙食费"],
    ["《航线.csv》 中国南方", "航线.csv", "中国南方"],
    ["「收据.pdf」：内部核对", "收据.pdf", "内部核对"],
    ['camp times in "Trip Plans.md"?', "Trip Plans.md", "camp times"],
    ["salida en «agenda.txt»", "agenda.txt", "salida"],
    ["『台帳.tsv』の番号", "台帳.tsv", "の番号"],
    ["在《名单.txt》中找孩子的号码", "名单.txt", "中找孩子的号码"],
  ] as const) assert.deepEqual(sourceReference(query), {path, topic}, query);
  for (const query of [
    'References to "tickets.txt"', 'Find mentions of "visits.md"', 'Exclude from "trips.md"',
    '"summary.md" was cited anywhere?', '"guide.md" or data from my inbox',
    '“book.pdf”被引用的次数', '《书.pdf》、另外一本书', '忽略“例子.md”', '不要在“例子.md”查',
    '"trips.md" and "other.pdf"', '打开 "C:\\private\\trips.md" 时间', '从"../trips.md"查日期',
  ]) assert.equal(sourceReference(query), undefined, query);
});

test("an older daemon ignoring a requested source cannot replace it with another document", async () => {
  const observed: unknown[] = [];
  const ipc = createHttpSavaletdClient("http://127.0.0.1", {
    fetch_impl: async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      observed.push(request.params.source_path);
      const doc = { doc_id: "one", evidence_id: "a", visibility: "blog-public", source_type: "note",
        text: "The first file mentions schedule.md", title: "schedule.md" };
      return Response.json({ protocol_version: "v1", request_id: request.request_id, ok: true,
        result: { hits: [{ ...doc, locator: { path: "intro.md" } }, { ...doc, doc_id: "two", evidence_id: "b",
          text: "Starts in January", locator: { path: "visits/schedule.md" } }] } });
    },
  });
  const params = { visible_scopes: ["blog-public"], mode: "hybrid" as const, top_k: 5, query: "schedule.md" };
  const result = await searchForCoverage(ipc, params);
  assert.deepEqual(result.hits.map(hit => hit.doc_id), ["two"]);
  assert.deepEqual((await ipc.searchIndex({ ...params, source_path: "other/schedule.md" })).hits, []);
  assert.deepEqual((await ipc.searchIndex({ ...params, source_path: "../schedule.md" })).hits, []);
  const vectors = await searchForCoverage(ipc, { ...params, mode: "vector" });
  assert.deepEqual(vectors.hits.map(hit => hit.doc_id), ["two"]);
  assert.deepEqual(observed, ["schedule.md", "other/schedule.md", undefined]);
});
