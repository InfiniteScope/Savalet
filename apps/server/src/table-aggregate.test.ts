import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { summarizeTable } from "./table-aggregate.ts";

const base = {
  rel_path: "sales.csv",
  group_by: "group",
  sum: "cost",
  filter: "state",
  equals: "ok",
  join_path: "refunds.tsv",
  key: "id",
  join_key: "ref",
  join_sum: "cents",
  join_filter: "status",
  join_equals: "approved",
};
const orders = Buffer.from(
  '\ufeffid,group,cost,state\r\n1,"A,B",0.1,ok\r\n2,"A,B",0.2,ok\r\n3,C,9,no\r\n4,D,12,ok\r\n',
);
const credits = Buffer.from(
  "ref\tcents\tstatus\n1\t0.1\tapproved\n1\t0.1\tapproved\n2\t2\trejected\n3\t8\tapproved\n",
);

test("one-to-many joins include all approved amounts, skip excluded parents and preserve decimal totals", async () => {
  const result = await summarizeTable(base, orders, credits);
  assert.equal(result.complete, true);
  assert.equal(result.join_path, "refunds.tsv");
  assert.equal(result.join_equals, "approved");
  assert.deepEqual(result.groups, [
    { group: "A,B", count: 2, sum: 0.3, joined_sum: 0.2, difference: 0.1 },
    { group: "D", count: 1, sum: 12, joined_sum: 0, difference: 12 },
  ]);
  const inspect = await summarizeTable({ ...base, inspect: true }, orders, credits);
  assert.deepEqual(inspect.join_columns, ["ref", "cents", "status"]);
  assert.equal(inspect.rows, 4);
  const values = Array.from({ length: 1000 }, (_, i) => ({ account: i % 2 ? "North" : "South", value: i + 1 }));
  const json = await summarizeTable(
    { rel_path: "example.json", group_by: "account", sum: "value" },
    Buffer.from(JSON.stringify(values)),
  );
  assert.deepEqual(json.groups, [
    { group: "North", count: 500, sum: 250500 },
    { group: "South", count: 500, sum: 250000 },
  ]);
});

test("invalid inputs fail closed without computing partial or ambiguous totals", async () => {
  await assert.rejects(
    summarizeTable({ rel_path: "a.json", sum: "x" }, Buffer.from('[{"x":0.100000000000000001}]')),
  );
  await assert.rejects(summarizeTable({ ...base, join_key: "missing" }, orders, credits));
  await assert.rejects(summarizeTable(base, Buffer.from(orders.toString().replace("2,", "1,")), credits));
  await assert.rejects(summarizeTable(base, Buffer.from(orders.toString().replace("0.1", "invalid")), credits));
  await assert.rejects(summarizeTable({ ...base, equals: undefined }, orders, credits));
  await assert.rejects(summarizeTable({ rel_path: "a.csv", sum: "x" }, Buffer.from("x,x\n1,2\n")));
  await assert.rejects(summarizeTable({ rel_path: "a.csv", sum: "x" }, Buffer.from("x\n9999999999999999\n")));
});

test("XLSX uses exact unmerged cell coordinates and rejects formulas and multiple sheets", async () => {
  const zip = new JSZip();
  zip.file("xl/workbook.xml", '<workbook><sheets><sheet name="Data"/></sheets></workbook>');
  zip.file("xl/sharedStrings.xml", "<sst><si><t>name</t></si><si><t>cost</t></si></sst>");
  const sheet =
    '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row><c r="B2"><v>12.5</v></c></row></sheetData></worksheet>';
  const run = async (xml: string) => {
    zip.file("xl/worksheets/sheet1.xml", xml);
    return summarizeTable({ rel_path: "data.xlsx", sum: "cost" }, await zip.generateAsync({ type: "nodebuffer" }));
  };
  assert.deepEqual((await run(sheet)).groups, [{ count: 1, sum: 12.5 }]);
  await assert.rejects(run(sheet.replace("<v>12.5", "<f>10+1</f><v>12.5")));
  await assert.rejects(run("<!DOCTYPE x>" + sheet));
  zip.file("xl/worksheets/sheet2.xml", sheet);
  await assert.rejects(run(sheet));
});
