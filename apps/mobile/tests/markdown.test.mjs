import test from "node:test";
import assert from "node:assert/strict";
import { parseMarkdown } from "../public/markdown-parser.js";
import { parseMarkdown as desktop } from "../../web-console/src/client/lib/markdown.ts";

test("mobile and desktop parse the same Markdown, including incomplete streaming input", () => {
  const samples = [
    "# 说明 🐾\n\n**粗体** 与 *斜体*、~~删除~~ 和 `code`\n> 原文\n\n---\n",
    "- item\n  - nested\n1. next\n\n[link](https://example.org) <script>noop()</script>",
    "| 甲 | B |\n|:---|---:|\n|内容|42|\n\n```ts\nconsole.log('<br>')\n```",
  ];
  for (const sample of samples) {
    for (let n = 0; n <= sample.length; n++) {
      const partial = sample.slice(0, n);
      assert.deepEqual(parseMarkdown(partial), desktop(partial));
    }
  }
});
