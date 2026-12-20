import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { normalizeAppConfig } from "./config.ts";
import {
  htmlToMarkdown,
  parseDocumentBuffer,
  parserFingerprint,
} from "./doc-parser.ts";
import { createEmbeddingBridgeServer } from "./embed-bridge.ts";

const DEFAULT_PARSER_CONFIG = normalizeAppConfig({}).document_parser;

/** 构造一个最小可被 pdfjs-dist 解析的合法单页 PDF（含可见文字层）。 */
function buildMinimalPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, "utf8"));
    out += obj;
  }
  const xrefOffset = Buffer.byteLength(out, "utf8");
  out += `xref\n0 ${objects.length + 1}\n`;
  out += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, "utf8");
}

test("pptx parser preserves numeric slide order and extracts speaker notes", async () => {
  const zip = new JSZip();
  zip.file(
    "ppt/slides/slide10.xml",
    "<p:sld><a:p><a:r><a:t>Conclusion &amp; Future Work</a:t></a:r></a:p></p:sld>",
  );
  zip.file(
    "ppt/slides/slide2.xml",
    "<p:sld><a:p><a:r><a:t>Architecture Overview</a:t></a:r></a:p></p:sld>",
  );
  zip.file(
    "ppt/notesSlides/notesSlide2.xml",
    "<p:notes><a:p><a:r><a:t>Emphasize loopback isolation</a:t></a:r></a:p></p:notes>",
  );
  const bytes = await zip.generateAsync({ type: "nodebuffer" });

  const result = await parseDocumentBuffer(bytes, {
    fileName: "deck.pptx",
    config: DEFAULT_PARSER_CONFIG,
  });
  assert.equal(result.parser_used, "jszip-pptx");
  const idx2 = result.text.indexOf("## Slide 2");
  const idx10 = result.text.indexOf("## Slide 10");
  assert.ok(idx2 >= 0 && idx10 > idx2, "Slide 2 应排在 Slide 10 之前");
  assert.ok(result.text.includes("Conclusion & Future Work"));
  assert.ok(result.text.includes("Emphasize loopback isolation"));
});

test("xlsx parser joins rich sharedStrings and reads real sheet names", async () => {
  const zip = new JSZip();
  zip.file(
    "xl/workbook.xml",
    `<workbook><sheets><sheet name="Benchmark Results" sheetId="1"/></sheets></workbook>`,
  );
  zip.file(
    "xl/sharedStrings.xml",
    `<sst><si><r><t>Graph </t></r><r><t>Edit Distance</t></r></si><si><t>Latency (ms)</t></si></sst>`,
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<worksheet><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
      <row r="2"><c r="A2" t="inlineStr"><is><t>TKDE-2022</t></is></c><c r="B2"><v>42.5</v></c></row>
    </sheetData></worksheet>`,
  );
  const bytes = await zip.generateAsync({ type: "nodebuffer" });

  const result = await parseDocumentBuffer(bytes, {
    fileName: "results.xlsx",
    config: DEFAULT_PARSER_CONFIG,
  });
  assert.equal(result.parser_used, "jszip-xlsx");
  assert.ok(result.text.includes("## Sheet: Benchmark Results"));
  assert.ok(result.text.includes("Graph Edit Distance | Latency (ms)"));
  assert.ok(result.text.includes("TKDE-2022 | 42.5"));
});

test("epub parser follows OPF spine order and strips script tags", async () => {
  const zip = new JSZip();
  zip.file(
    "META-INF/container.xml",
    `<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`,
  );
  zip.file(
    "OEBPS/content.opf",
    `<package>
      <manifest>
        <item id="ch2" href="ch2.xhtml"/>
        <item id="ch1" href="ch1.xhtml"/>
      </manifest>
      <spine><itemref idref="ch1"/><itemref idref="ch2"/></spine>
    </package>`,
  );
  zip.file(
    "OEBPS/ch1.xhtml",
    "<html><body><h1>First Chapter</h1><script>alert(1)</script><p>Intro text.</p></body></html>",
  );
  zip.file(
    "OEBPS/ch2.xhtml",
    "<html><body><h1>Second Chapter</h1><p>Deep dive.</p></body></html>",
  );
  const bytes = await zip.generateAsync({ type: "nodebuffer" });

  const result = await parseDocumentBuffer(bytes, {
    fileName: "book.epub",
    config: DEFAULT_PARSER_CONFIG,
  });
  assert.equal(result.parser_used, "jszip-epub");
  const idx1 = result.text.indexOf("First Chapter");
  const idx2 = result.text.indexOf("Second Chapter");
  assert.ok(idx1 >= 0 && idx2 > idx1);
  assert.ok(!result.text.includes("alert(1)"));
});

test("ipynb parser extracts markdown and code cells while skipping base64 images", async () => {
  const notebook = {
    metadata: { language_info: { name: "python" } },
    cells: [
      { cell_type: "markdown", source: ["# Experiment Notes\n", "Testing k-plex solver."] },
      {
        cell_type: "code",
        source: ["print('ok')\n"],
        outputs: [
          { output_type: "stream", text: ["ok\n"] },
          { output_type: "display_data", data: { "image/png": "iVBORw0KGgoAAAANS..." } },
        ],
      },
    ],
  };
  const bytes = Buffer.from(JSON.stringify(notebook), "utf8");
  const result = await parseDocumentBuffer(bytes, {
    fileName: "exp.ipynb",
    config: DEFAULT_PARSER_CONFIG,
  });
  assert.equal(result.parser_used, "ipynb-json");
  assert.ok(result.text.includes("# Experiment Notes"));
  assert.ok(result.text.includes("```python\nprint('ok')\n```"));
  assert.ok(!result.text.includes("iVBORw0KGgo"));
});

test("htmlToMarkdown removes nav/style/script and keeps semantic headings", () => {
  const md = htmlToMarkdown(
    `<nav>Home | About</nav><style>.a{color:red}</style><h2>Algorithm</h2><ul><li>Step 1</li><li>Step 2</li></ul>`,
  );
  assert.ok(md.includes("## Algorithm"));
  assert.ok(md.includes("- Step 1"));
  assert.ok(!md.includes("Home | About"));
  assert.ok(!md.includes("color:red"));
});

test("zip-bomb guard rejects oversized uncompressed office archive", async () => {
  const zip = new JSZip();
  zip.file("ppt/slides/slide1.xml", `<p:sld><a:p><a:r><a:t>${"A".repeat(4096)}</a:t></a:r></a:p></p:sld>`);
  const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });

  await assert.rejects(
    () =>
      parseDocumentBuffer(bytes, {
        fileName: "bomb.pptx",
        config: DEFAULT_PARSER_CONFIG,
        maxZipUncompressedBytes: 512,
      }),
    /安全上限/,
  );
});

test("pdf worker parses synthetic PDF and falls back gracefully when mineru-local fails", async () => {
  const pdfBytes = buildMinimalPdf("VLDB 2022 Maximum k-Plex Search Benchmark");
  const config = {
    ...DEFAULT_PARSER_CONFIG,
    provider: "mineru-local" as const,
    mineru_local_url: "http://127.0.0.1:19999",
  };
  const failingFetch: typeof fetch = async () => {
    throw new Error("ECONNREFUSED");
  };

  const result = await parseDocumentBuffer(pdfBytes, {
    fileName: "paper.pdf",
    mime: "application/pdf",
    config,
    fetchImpl: failingFetch,
  });
  assert.equal(result.parser_used, "pdfjs-worker");
  assert.ok(result.text.includes("## Page 1"));
  assert.ok(result.text.includes("VLDB 2022 Maximum k-Plex Search Benchmark"));
  assert.ok(result.warnings.some((w) => w.includes("自动回退内置 PDF 解析")));
  assert.equal(parserFingerprint(config), "mineru-local:v1");
});

test("loopback bridge serves POST /parse and reports document_parser in /health", async () => {
  const appConfig = normalizeAppConfig({});
  const bridge = createEmbeddingBridgeServer({ config: appConfig });
  await bridge.listen(0, "127.0.0.1");
  try {
    assert.ok(bridge.parse_endpoint);
    const healthUrl = new URL("/health", bridge.parse_endpoint);
    const healthResp = await fetch(healthUrl);
    assert.equal(healthResp.status, 200);
    const health = (await healthResp.json()) as Record<string, unknown>;
    assert.equal((health.document_parser as Record<string, unknown>)?.provider, "builtin");

    const pdfBytes = buildMinimalPdf("Savalet Loopback PDF Parse Bridge Test");
    const parseResp = await fetch(bridge.parse_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file_name: "bridge-test.pdf",
        mime: "application/pdf",
        content_base64: pdfBytes.toString("base64"),
      }),
    });
    assert.equal(parseResp.status, 200);
    const parsed = (await parseResp.json()) as Record<string, unknown>;
    assert.equal(parsed.ok, true);
    assert.equal(parsed.parser_used, "pdfjs-worker");
    assert.ok(String(parsed.text).includes("Savalet Loopback PDF Parse Bridge Test"));
  } finally {
    await bridge.close();
  }
});

test("xlsx parser samples massive spreadsheets to avoid indexing stalls while keeping headers", async () => {
  const zip = new JSZip();
  zip.file("xl/workbook.xml", `<workbook><sheets><sheet name="GDP_Stats" sheetId="1"/></sheets></workbook>`);
  const rows: string[] = [];
  for (let i = 1; i <= 500; i += 1) {
    rows.push(`<row r="${i}"><c r="A${i}"><v>${i}</v></c><c r="B${i}"><v>${i * 100}</v></c></row>`);
  }
  zip.file("xl/worksheets/sheet1.xml", `<worksheet><sheetData>${rows.join("")}</sheetData></worksheet>`);
  const bytes = await zip.generateAsync({ type: "nodebuffer" });

  const result = await parseDocumentBuffer(bytes, {
    fileName: "yearbook.xlsx",
    config: DEFAULT_PARSER_CONFIG,
  });
  assert.equal(result.parser_used, "jszip-xlsx");
  assert.ok(result.text.includes("## Sheet: GDP_Stats"));
  assert.ok(result.text.includes("1 | 100"));
  assert.ok(result.text.includes("200 | 20000"));
  assert.ok(!result.text.includes("500 | 50000"));
  assert.ok(result.warnings.some((w) => w.includes("共约 500 行")));
});

test("preserves short native PDF text, protects public scope and rejects disguised containers", async () => {
  const opts = { fileName: "dispatch.pdf", config: DEFAULT_PARSER_CONFIG };
  const tiny = buildMinimalPdf("Gate 12");
  const result = await parseDocumentBuffer(tiny, opts);
  assert.match(result.text, /Gate 12/);
  assert.equal(result.parser_used, "pdfjs-worker");
  const publicDoc = await parseDocumentBuffer(tiny, { ...opts, allowLocalOcr: false });
  assert.equal(publicDoc.text, "");
  assert.ok(publicDoc.skipped_reason);
  const publicImage = await parseDocumentBuffer(Buffer.from("89504e470d0a1a0a", "hex"), {
    ...opts, fileName: "notice.png", allowLocalOcr: false,
  });
  assert.equal(publicImage.parser_used, "metadata-guard");
  for (const ext of ["png", "jpeg", "doc", "ppt"]) {
    const bad = await parseDocumentBuffer(Buffer.from("ordinary bytes"), { ...opts, fileName: "draft." + ext });
    assert.equal(bad.text, "");
    assert.match(bad.skipped_reason ?? "", /文件头/);
  }
});
