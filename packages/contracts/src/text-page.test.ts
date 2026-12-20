import assert from "node:assert/strict";
import test from "node:test";
import { textPage } from "./text-page.ts";

test("every continuation partitions the original lines at different text and JSON budgets", () => {
  const rows = [
    "", "a", "𠮷", "行\t末", "", "锚点 " + "𠮷\\\"".repeat(1200),
    "\t".repeat(4201), "after", "", " ", "尾", "",
  ];
  for (const budget of [2, 3, 19, 128, 1200, 4000, 9000]) {
    let line = 1;
    let column = 1;
    const parts: string[] = [];
    for (;;) {
      const page = textPage(rows.slice(line - 1), line, column, budget);
      assert.ok(page);
      assert.ok(page.text.length <= budget);
      assert.ok(page.text.isWellFormed());
      parts.push(page.text);
      if (!page.next) {
        assert.equal(page.end, rows.length);
        break;
      }
      const match = /^line:(\d+)(?::column:(\d+))?$/.exec(page.next);
      assert.ok(match);
      const nextLine = Number(match[1]);
      const nextColumn = Number(match[2] ?? 1);
      assert.ok(nextLine > line || (nextLine === line && nextColumn > column));
      assert.equal(nextLine, page.end + (nextColumn === 1 ? 1 : 0));
      if (nextColumn === 1) parts.push("\n");
      line = nextLine;
      column = nextColumn;
    }
    assert.equal(parts.join(""), rows.join("\n"));
  }
});
