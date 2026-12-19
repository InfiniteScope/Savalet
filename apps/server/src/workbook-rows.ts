import { DOMParser } from "@xmldom/xmldom";
import { loadSafeZip, readZipEntryText } from "./doc-parser.ts";

// A sampled document excerpt is never a table. Reject features whose values
// cannot be determined from the complete local sheet without recalculation.
export async function workbookRows(bytes: Buffer, invalid: (message: string) => never): Promise<string[][]> {
  const limit = 4 * 1024 * 1024;
  const archive = await loadSafeZip(bytes, limit);
  const budget = { remaining: limit };
  const fail = (): never => {
    return invalid("不支持此工作簿结构，请导出为单张值表。");
  };
  async function xml(name: string) {
    const file = archive.file(name);
    if (!file) return fail();
    const text = await readZipEntryText(file, budget, limit);
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) return fail();
    return new DOMParser({ errorHandler: { warning: fail, error: fail, fatalError: fail } }).parseFromString(
      text,
      "application/xml",
    );
  }
  const book = await xml("xl/workbook.xml");
  const sheets = Object.keys(archive.files).filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k));
  if (sheets.length !== 1 || book.getElementsByTagName("sheet").length !== 1) {
    return invalid("汇总仅支持单工作表，请先拆分或导出 CSV。");
  }
  const shared: string[] = [];
  if (archive.file("xl/sharedStrings.xml")) {
    const strings = await xml("xl/sharedStrings.xml");
    for (const item of Array.from(strings.getElementsByTagName("si"))) shared.push(item.textContent ?? "");
  }
  const sheet = await xml(sheets[0]!);
  if (sheet.getElementsByTagName("f").length || sheet.getElementsByTagName("mergeCell").length) {
    return invalid("请先把公式转成值、拆开合并单元格，避免使用过期缓存。");
  }
  const rows: string[][] = [];
  for (const node of Array.from(sheet.getElementsByTagName("row"))) {
    const row: string[] = [];
    for (const c of Array.from(node.getElementsByTagName("c"))) {
      const ref = /^([A-Z]{1,2})[0-9]+$/.exec(c.getAttribute("r") ?? "");
      if (!ref) return fail();
      const i = [...ref[1]!].reduce((n, v) => 26 * n + v.charCodeAt(0) - 64, 0) - 1;
      if (i < row.length || i >= 128) return fail();
      const type = c.getAttribute("t") || "n";
      const value = c.getElementsByTagName("v").item(0)?.textContent ?? "";
      while (row.length < i) row.push("");
      if (type === "inlineStr") row.push(c.getElementsByTagName("is").item(0)?.textContent ?? "");
      else if (type === "s" && /^\d+$/.test(value)) row.push(shared[Number(value)] ?? fail());
      else if (type === "n" || type === "str" || type === "b") row.push(value);
      else return fail();
    }
    if (row.some((v) => v !== "")) rows.push(row);
  }
  if (!rows.length) return fail();
  return rows;
}
