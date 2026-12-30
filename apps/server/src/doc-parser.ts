import { Worker } from "node:worker_threads";
import type { PdfPage, PdfSelector } from "./pdf-reader.ts";
import JSZip from "jszip";
import mammoth from "mammoth";
import { extractLocalText } from "./local-extract.mjs";
import {
  readMinerUApiKey,
  type DocumentParserConfig,
} from "./config.ts";

/**
 * Savalet 富文档多格式解析器（D020 方案二）。
 *
 * 支持：
 * - `.pdf`：默认零外部依赖 `pdfjs-dist` 隔离 worker（双栏学术论文阅读顺序重构 + CJK cmaps + 页标），
 *   同时支持主人显式配置 `mineru-local` / `mineru-cloud` 高精度外挂并在失败时自动回退 builtin；
 * - PNG、JPEG 与扫描 PDF 页可用本机 OCR，旧版 DOC、PPT 在独立进程内提取可定位的正文；
 * - `.docx`：`mammoth` 文本提取（前置 Zip Bomb 校验）；
 * - `.pptx`：`jszip` 按数字序提取幻灯片与演讲者备注（`## Slide N`）；
 * - `.xlsx`：`jszip` 共享字符串表 + 工作表按数字序提取（`## Sheet: <name>`）；
 * - `.epub`：`jszip` 读取 OPF spine 顺序 XHTML 转 Markdown；
 * - `.ipynb`：提取 Markdown 与代码单元（跳过内嵌大图输出）；
 * - `.html` / `.htm`：结构化清洗转 Markdown；
 * - 纯文本回退：UTF-8 优先，乱码过多时自动切换 `gb18030`。
 */

export interface DocumentParseResult {
  text: string;
  parser_used: string;
  warnings: string[];
  skipped_reason?: string;
}

export interface ParseDocumentOptions {
  fileName: string;
  mime?: string;
  allowLocalOcr?: boolean;
  config: DocumentParserConfig;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  /** 仅用于测试覆盖 Zip 解压体积上限。 */
  maxZipUncompressedBytes?: number;
}

const DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const PDF_MIN_NON_WS_CHARS = 20;
const PDF_WORKER_URL = new URL("./pdf-worker.mjs", import.meta.url);

/**
 * 解析器配置指纹：当用户切换解析模式（builtin ↔ mineru-local ↔ mineru-cloud）时，
 * SQLite `parsed_documents` 缓存会自动失效并按新引擎重解析。
 */
export function parserFingerprint(config: DocumentParserConfig): string {
  const provider = config.provider || "builtin";
  return `${provider}:v1`;
}

function fileExtension(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  const idx = base.lastIndexOf(".");
  return idx >= 0 ? base.slice(idx + 1).toLowerCase() : "";
}

function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&");
}

/** UTF-8 优先解码，若出现大量替换字符（U+FFFD）自动回退 GB18030。 */
export function decodeTextBuffer(bytes: Buffer): { text: string; encoding: "utf-8" | "gb18030" } {
  const utf8 = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  let replacementCount = 0;
  for (let i = 0; i < utf8.length; i += 1) {
    if (utf8.charCodeAt(i) === 0xfffd) {
      replacementCount += 1;
      if (replacementCount > 8) break;
    }
  }
  if (replacementCount > 8) {
    try {
      const gb = new TextDecoder("gb18030", { fatal: false }).decode(bytes);
      return { text: gb.replace(/^\uFEFF/, ""), encoding: "gb18030" };
    } catch {
      // 运行时不支持 gb18030 时保留 UTF-8 结果
    }
  }
  return { text: utf8.replace(/^\uFEFF/, ""), encoding: "utf-8" };
}

/** 轻量结构化 HTML 转 Markdown（去脚本/样式/导航/页脚，保留标题、列表与段落结构）。 */
export function htmlToMarkdown(html: string): string {
  let out = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|canvas|iframe|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, "\n");

  for (let level = 1; level <= 6; level += 1) {
    const prefix = "#".repeat(level);
    const re = new RegExp(`<h${level}\\b[^>]*>([\\s\\S]*?)<\\/h${level}>`, "gi");
    out = out.replace(re, (_, inner: string) => `\n\n${prefix} ${inner.replace(/<[^>]+>/g, " ").trim()}\n\n`);
  }

  out = out
    .replace(/<img\b[^>]*\balt\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi,
      (_, a, b) => "\n[Image] " + (a ?? b).trim() + "\n")
    .replace(/<(figcaption|caption)\b[^>]*>/gi, "\n[Caption] ")
    .replace(/<\/(figcaption|caption|thead|figure)>/gi, "\n")
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner: string) => `\n- ${inner.replace(/<[^>]+>/g, " ").trim()}`)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|blockquote|pre|tr|table|ul|ol|dl|dt|dd)>/gi, "\n\n")
    .replace(/<\/(td|th)>/gi, " | ")
    .replace(/<[^>]+>/g, "");

  return normalizeWhitespace(decodeXmlEntities(out));
}

export async function loadSafeZip(
  bytes: Buffer,
  maxUncompressedBytes: number = DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES,
): Promise<JSZip> {
  const zip = await JSZip.loadAsync(bytes);
  let declaredTotal = 0;
  for (const entry of Object.values(zip.files)) {
    const internal = (entry as unknown as { _data?: { uncompressedSize?: number } })._data;
    const size = typeof internal?.uncompressedSize === "number" ? internal.uncompressedSize : 0;
    if (size > 0) {
      declaredTotal += size;
      if (declaredTotal > maxUncompressedBytes) {
        throw new Error(
          `ZIP 压缩包解压体积超过安全上限（>${Math.round(maxUncompressedBytes / (1024 * 1024))} MiB），已拒绝解析`,
        );
      }
    }
  }
  return zip;
}

export async function readZipEntryText(
  entry: JSZip.JSZipObject,
  budget: { remaining: number },
  maxUncompressedBytes: number,
): Promise<string> {
  const raw = await entry.async("nodebuffer");
  budget.remaining -= raw.byteLength;
  if (budget.remaining < 0) {
    throw new Error(
      `ZIP 解压内容累计超过安全上限（>${Math.round(maxUncompressedBytes / (1024 * 1024))} MiB），已拒绝解析`,
    );
  }
  return raw.toString("utf8");
}

function numericOrder(regex: RegExp, a: string, b: string): number {
  const na = Number.parseInt(regex.exec(a)?.[1] ?? "0", 10);
  const nb = Number.parseInt(regex.exec(b)?.[1] ?? "0", 10);
  return na - nb || a.localeCompare(b);
}

async function parseDocx(
  bytes: Buffer,
  maxZipUncompressedBytes: number,
): Promise<DocumentParseResult> {
  await loadSafeZip(bytes, maxZipUncompressedBytes);
  const result = await mammoth.extractRawText({ buffer: bytes });
  const text = normalizeWhitespace(result.value ?? "");
  const warnings = (result.messages ?? [])
    .filter((m) => m.type === "warning")
    .map((m) => m.message)
    .slice(0, 5);
  if (!text) {
    return {
      text: "",
      parser_used: "mammoth-docx",
      warnings,
      skipped_reason: "DOCX 文档中未提取到可读文字",
    };
  }
  return { text, parser_used: "mammoth-docx", warnings };
}

function extractDrawingMlParagraphs(xml: string): string {
  const paragraphs: string[] = [];
  const pRegex = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = pRegex.exec(xml)) !== null) {
    const pBody = pMatch[1] ?? "";
    const texts: string[] = [];
    const tRegex = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRegex.exec(pBody)) !== null) {
      const part = decodeXmlEntities(tMatch[1] ?? "");
      if (part.length > 0) texts.push(part);
    }
    const line = texts.join("").trim();
    if (line.length > 0) paragraphs.push(line);
  }
  return paragraphs.join("\n");
}

async function parsePptx(
  bytes: Buffer,
  maxZipUncompressedBytes: number,
): Promise<DocumentParseResult> {
  const zip = await loadSafeZip(bytes, maxZipUncompressedBytes);
  const budget = { remaining: maxZipUncompressedBytes };
  const slideRegex = /^ppt\/slides\/slide(\d+)\.xml$/i;
  const slideNames = Object.keys(zip.files)
    .filter((name) => slideRegex.test(name))
    .sort((a, b) => numericOrder(slideRegex, a, b));

  const sections: string[] = [];
  for (const name of slideNames) {
    const num = Number.parseInt(slideRegex.exec(name)?.[1] ?? "0", 10);
    const entry = zip.file(name);
    if (!entry) continue;
    const xml = await readZipEntryText(entry, budget, maxZipUncompressedBytes);
    const body = extractDrawingMlParagraphs(xml);

    let notesText = "";
    const notesEntry = zip.file(`ppt/notesSlides/notesSlide${num}.xml`);
    if (notesEntry) {
      const notesXml = await readZipEntryText(notesEntry, budget, maxZipUncompressedBytes);
      notesText = extractDrawingMlParagraphs(notesXml);
    }

    if (body.length > 0 || notesText.length > 0) {
      const parts = [`## Slide ${num}`];
      if (body.length > 0) parts.push(body);
      if (notesText.length > 0) parts.push(`> Notes: ${notesText.replace(/\n+/g, " ")}`);
      sections.push(parts.join("\n"));
    }
  }

  const text = normalizeWhitespace(sections.join("\n\n"));
  if (!text) {
    return {
      text: "",
      parser_used: "jszip-pptx",
      warnings: [],
      skipped_reason: "PPTX 演示文稿中未提取到可读文字",
    };
  }
  return { text, parser_used: "jszip-pptx", warnings: [] };
}

function parseSharedStrings(xml: string): string[] {
  const result: string[] = [];
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRegex.exec(xml)) !== null) {
    const body = siMatch[1] ?? "";
    const parts: string[] = [];
    const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRegex.exec(body)) !== null) {
      parts.push(decodeXmlEntities(tMatch[1] ?? ""));
    }
    result.push(parts.join(""));
  }
  return result;
}

function parseWorkbookSheetNames(xml: string): string[] {
  const names: string[] = [];
  const re = /<sheet\b[^>]*\bname="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    names.push(decodeXmlEntities(match[1] ?? ""));
  }
  return names;
}

const MAX_XLSX_SHEETS = 24;
const MAX_XLSX_ROWS_PER_SHEET = 200;
const MAX_XLSX_TOTAL_CHARS = 120_000;
const MAX_PARSED_DOCUMENT_CHARS = 400_000;

function clampParsedResult(result: DocumentParseResult): DocumentParseResult {
  if (result.skipped_reason || result.text.length <= MAX_PARSED_DOCUMENT_CHARS) {
    return result;
  }
  const origChars = result.text.length;
  const note = `[文档正文共 ${origChars.toLocaleString("en-US")} 字符，为防止超大文档阻塞向量索引，已保留前 ${MAX_PARSED_DOCUMENT_CHARS.toLocaleString("en-US")} 字符]`;
  return {
    ...result,
    text: `${result.text.slice(0, MAX_PARSED_DOCUMENT_CHARS)}\n\n${note}`,
    warnings: [...result.warnings, note].slice(0, 8),
  };
}

async function parseXlsx(
  bytes: Buffer,
  maxZipUncompressedBytes: number,
): Promise<DocumentParseResult> {
  const zip = await loadSafeZip(bytes, maxZipUncompressedBytes);
  const budget = { remaining: maxZipUncompressedBytes };

  let sharedStrings: string[] = [];
  const ssEntry = zip.file("xl/sharedStrings.xml");
  if (ssEntry) {
    const ssXml = await readZipEntryText(ssEntry, budget, maxZipUncompressedBytes);
    sharedStrings = parseSharedStrings(ssXml);
  }

  let sheetTitles: string[] = [];
  const wbEntry = zip.file("xl/workbook.xml");
  if (wbEntry) {
    const wbXml = await readZipEntryText(wbEntry, budget, maxZipUncompressedBytes);
    sheetTitles = parseWorkbookSheetNames(wbXml);
  }

  const sheetRegex = /^xl\/worksheets\/sheet(\d+)\.xml$/i;
  const allSheetFiles = Object.keys(zip.files)
    .filter((name) => sheetRegex.test(name))
    .sort((a, b) => numericOrder(sheetRegex, a, b));
  const sheetFiles = allSheetFiles.slice(0, MAX_XLSX_SHEETS);

  const sections: string[] = [];
  const warnings: string[] = [];
  let totalChars = 0;

  if (allSheetFiles.length > MAX_XLSX_SHEETS) {
    warnings.push(
      `工作簿共 ${allSheetFiles.length} 个工作表，仅索引前 ${MAX_XLSX_SHEETS} 个以避免索引阻塞`,
    );
  }

  for (let idx = 0; idx < sheetFiles.length; idx += 1) {
    if (totalChars >= MAX_XLSX_TOTAL_CHARS) {
      warnings.push("大型表格已达到字符抽样上限，其余工作表仅保留目录提示");
      break;
    }
    const fileName = sheetFiles[idx]!;
    const entry = zip.file(fileName);
    if (!entry) continue;
    const xml = await readZipEntryText(entry, budget, maxZipUncompressedBytes);
    const title = sheetTitles[idx] || `Sheet${idx + 1}`;
    const rowsOut: string[] = [];
    let totalRowsSeen = 0;
    let truncatedRows = false;

    const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rowMatch: RegExpExecArray | null;
    while ((rowMatch = rowRegex.exec(xml)) !== null) {
      totalRowsSeen += 1;
      if (rowsOut.length >= MAX_XLSX_ROWS_PER_SHEET) {
        truncatedRows = true;
        continue;
      }
      const rowXml = rowMatch[1] ?? "";
      const cells: string[] = [];
      const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRegex.exec(rowXml)) !== null) {
        const attrs = cellMatch[1] ?? "";
        const body = cellMatch[2] ?? "";
        const typeMatch = /\bt="([^"]+)"/.exec(attrs);
        const cellType = typeMatch?.[1] ?? "";
        let val = "";
        if (cellType === "s") {
          const vMatch = /<v>(\d+)<\/v>/.exec(body);
          if (vMatch) {
            const ssIdx = Number.parseInt(vMatch[1]!, 10);
            val = sharedStrings[ssIdx] ?? "";
          }
        } else if (cellType === "inlineStr") {
          const tParts: string[] = [];
          const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
          let tm: RegExpExecArray | null;
          while ((tm = tRegex.exec(body)) !== null) {
            tParts.push(decodeXmlEntities(tm[1] ?? ""));
          }
          val = tParts.join("");
        } else {
          const vMatch = /<v>([\s\S]*?)<\/v>/.exec(body);
          if (vMatch) val = decodeXmlEntities(vMatch[1] ?? "");
        }
        val = val.replace(/\s+/g, " ").trim();
        if (val.length > 0) cells.push(val);
      }
      if (cells.length > 0) {
        rowsOut.push(cells.join(" | "));
      }
    }

    if (rowsOut.length > 0) {
      if (truncatedRows) {
        const note = `[工作表「${title}」共约 ${totalRowsSeen} 行，为避免海量数值表格阻塞向量索引，已保留表头与前 ${rowsOut.length} 行抽样]`;
        rowsOut.push(note);
        warnings.push(note);
      }
      const section = `## Sheet: ${title}\n${rowsOut.join("\n")}`;
      const remaining = MAX_XLSX_TOTAL_CHARS - totalChars;
      const clipped =
        section.length > remaining
          ? `${section.slice(0, Math.max(200, remaining))}\n[工作表内容已按索引上限截断]`
          : section;
      sections.push(clipped);
      totalChars += clipped.length;
    }
  }

  const text = normalizeWhitespace(sections.join("\n\n"));
  if (!text) {
    return {
      text: "",
      parser_used: "jszip-xlsx",
      warnings,
      skipped_reason: "XLSX 表格中未提取到可读单元格内容",
    };
  }
  return { text, parser_used: "jszip-xlsx", warnings: warnings.slice(0, 8) };
}

function resolveRelativeZipPath(baseFile: string, href: string): string {
  const cleanHref = decodeURIComponent(href.split("#")[0] ?? href);
  const slash = baseFile.lastIndexOf("/");
  const baseDir = slash >= 0 ? baseFile.slice(0, slash + 1) : "";
  const combined = `${baseDir}${cleanHref}`.split("/");
  const stack: string[] = [];
  for (const part of combined) {
    if (!part || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  return stack.join("/");
}

async function parseEpub(
  bytes: Buffer,
  maxZipUncompressedBytes: number,
): Promise<DocumentParseResult> {
  const zip = await loadSafeZip(bytes, maxZipUncompressedBytes);
  const budget = { remaining: maxZipUncompressedBytes };

  const orderedChapters: string[] = [];
  const containerEntry = zip.file("META-INF/container.xml");
  if (containerEntry) {
    const containerXml = await readZipEntryText(containerEntry, budget, maxZipUncompressedBytes);
    const rootfileMatch = /full-path="([^"]+)"/i.exec(containerXml);
    const opfPath = rootfileMatch?.[1];
    const opfEntry = opfPath ? zip.file(opfPath) : null;
    if (opfPath && opfEntry) {
      const opfXml = await readZipEntryText(opfEntry, budget, maxZipUncompressedBytes);
      const manifest = new Map<string, string>();
      const itemRe = /<item\b([^>]+)\/?>/gi;
      let im: RegExpExecArray | null;
      while ((im = itemRe.exec(opfXml)) !== null) {
        const attrs = im[1] ?? "";
        const id = /\bid="([^"]+)"/i.exec(attrs)?.[1];
        const href = /\bhref="([^"]+)"/i.exec(attrs)?.[1];
        if (id && href) manifest.set(id, resolveRelativeZipPath(opfPath, href));
      }
      const itemrefRe = /<itemref\b[^>]*\bidref="([^"]+)"/gi;
      let rm: RegExpExecArray | null;
      while ((rm = itemrefRe.exec(opfXml)) !== null) {
        const target = manifest.get(rm[1] ?? "");
        if (target && zip.file(target)) orderedChapters.push(target);
      }
    }
  }

  if (orderedChapters.length === 0) {
    for (const name of Object.keys(zip.files).sort()) {
      if (/\.(xhtml|html|htm)$/i.test(name)) orderedChapters.push(name);
    }
  }

  const sections: string[] = [];
  let chapterIdx = 0;
  for (const path of orderedChapters) {
    const entry = zip.file(path);
    if (!entry) continue;
    const html = await readZipEntryText(entry, budget, maxZipUncompressedBytes);
    const md = htmlToMarkdown(html);
    if (md.length > 0) {
      chapterIdx += 1;
      sections.push(`## Chapter ${chapterIdx}\n${md}`);
    }
  }

  const text = normalizeWhitespace(sections.join("\n\n"));
  if (!text) {
    return {
      text: "",
      parser_used: "jszip-epub",
      warnings: [],
      skipped_reason: "EPUB 电子书中未提取到可读章节文字",
    };
  }
  return { text, parser_used: "jszip-epub", warnings: [] };
}

function parseIpynb(bytes: Buffer): DocumentParseResult {
  const { text: rawText } = decodeTextBuffer(bytes);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    throw new Error("IPYNB 文件不是合法 JSON");
  }
  const metadata =
    typeof parsed.metadata === "object" && parsed.metadata !== null
      ? (parsed.metadata as Record<string, unknown>)
      : {};
  const langInfo =
    typeof metadata.language_info === "object" && metadata.language_info !== null
      ? (metadata.language_info as Record<string, unknown>)
      : {};
  const language =
    typeof langInfo.name === "string" && /^[a-z0-9_+-]+$/i.test(langInfo.name)
      ? langInfo.name.toLowerCase()
      : "python";

  const cells = Array.isArray(parsed.cells) ? parsed.cells : [];
  const blocks: string[] = [];
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i] as Record<string, unknown> | null;
    if (!cell || typeof cell !== "object") continue;
    const cellType = typeof cell.cell_type === "string" ? cell.cell_type : "";
    const sourceRaw = cell.source;
    const source = Array.isArray(sourceRaw)
      ? sourceRaw.map(String).join("")
      : typeof sourceRaw === "string"
        ? sourceRaw
        : "";
    const trimmed = source.trim();
    if (!trimmed) continue;
    if (cellType === "markdown" || cellType === "raw") {
      blocks.push(trimmed);
    } else if (cellType === "code") {
      let block = `\`\`\`${language}\n${trimmed}\n\`\`\``;
      const outputs = Array.isArray(cell.outputs) ? cell.outputs : [];
      const textOutputs: string[] = [];
      for (const out of outputs) {
        const rec = out as Record<string, unknown> | null;
        if (!rec) continue;
        if (rec.output_type === "stream" && rec.text) {
          const s = Array.isArray(rec.text) ? rec.text.map(String).join("") : String(rec.text);
          if (s.trim()) textOutputs.push(s.trim());
        } else if (rec.data && typeof rec.data === "object") {
          const data = rec.data as Record<string, unknown>;
          if (data["text/plain"]) {
            const s = Array.isArray(data["text/plain"])
              ? data["text/plain"].map(String).join("")
              : String(data["text/plain"]);
            if (s.trim()) textOutputs.push(s.trim());
          }
        }
      }
      if (textOutputs.length > 0) {
        const joined = textOutputs.join("\n").slice(0, 1000);
        block += `\n\nOutput:\n\`\`\`text\n${joined}\n\`\`\``;
      }
      blocks.push(block);
    }
  }

  const text = normalizeWhitespace(blocks.join("\n\n"));
  if (!text) {
    return {
      text: "",
      parser_used: "ipynb-json",
      warnings: [],
      skipped_reason: "Jupyter Notebook 中没有非空 Markdown 或代码单元",
    };
  }
  return { text, parser_used: "ipynb-json", warnings: [] };
}

export function parsePdfWithWorker(
  bytes: Buffer,
  timeoutMs: number,
  allowLocalOcr: boolean,
  inspect?: PdfSelector & { render: boolean; mobile?: boolean },
  nativePreviewChars?: number,
  signal?: AbortSignal,
): Promise<{ text: string; pageCount: number; nonWsChars: number; ocr: number; unread: number; view?: PdfPage }> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(PDF_WORKER_URL, {
      workerData: { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        timeoutMs, allowLocalOcr, inspect, nativePreviewChars },
    });

    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      fn();
    };
    const abort = () => finish(() => {
      void worker.terminate();
      reject(signal?.reason);
    });

    const timer = setTimeout(() => {
      finish(() => {
        void worker.terminate();
        reject(new Error(`PDF 解析超时（>${Math.round(timeoutMs / 1000)}s）`));
      });
    }, Math.max(5_000, timeoutMs));
    signal?.addEventListener("abort", abort, { once: true });

    worker.once("message", (msg: unknown) => {
      finish(() => {
        void worker.terminate();
        const rec = msg as Record<string, unknown> | null;
        if (rec && rec.ok === true && typeof rec.text === "string") {
          resolve({
            text: rec.text,
            pageCount: typeof rec.pageCount === "number" ? rec.pageCount : 0,
            nonWsChars: typeof rec.nonWsChars === "number" ? rec.nonWsChars : 0,
            ocr: Number(rec.ocr ?? 0), unread: Number(rec.unread ?? 0),
            ...(inspect && rec.view ? { view: rec.view as PdfPage } : {}),
          });
        } else {
          reject(new Error(typeof rec?.error === "string" ? rec.error : "PDF worker 解析失败"));
        }
      });
    });

    worker.once("error", (err) => {
      finish(() => {
        void worker.terminate();
        reject(err);
      });
    });

    worker.once("exit", (code) => {
      finish(() => {
        if (code !== 0) reject(new Error(`PDF worker 异常退出（code=${code}）`));
        else reject(new Error("PDF worker 未返回解析结果即退出"));
      });
    });
  });
}

async function tryMinerULocal(
  bytes: Buffer,
  fileName: string,
  config: DocumentParserConfig,
  fetchImpl: typeof fetch,
): Promise<string> {
  const baseUrl = config.mineru_local_url.trim().replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error("未配置 document_parser.mineru_local_url");
  }
  const url = baseUrl.endsWith("/file_parse") ? baseUrl : `${baseUrl}/file_parse`;
  const form = new FormData();
  form.append("files", new Blob([new Uint8Array(bytes)], { type: "application/pdf" }), fileName);
  form.append("return_md", "true");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(5_000, config.timeout_ms));
  try {
    const resp = await fetchImpl(url, {
      method: "POST",
      body: form,
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`MinerU 本地服务返回 HTTP ${resp.status}`);
    }
    const contentType = resp.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const json = (await resp.json()) as Record<string, unknown>;
      const direct =
        typeof json.md_content === "string"
          ? json.md_content
          : typeof json.markdown === "string"
            ? json.markdown
            : typeof json.text === "string"
              ? json.text
              : "";
      if (direct.trim().length > 0) return direct;
      if (json.results && typeof json.results === "object") {
        const first = Object.values(json.results as Record<string, unknown>)[0] as
          | Record<string, unknown>
          | undefined;
        if (first && typeof first.md_content === "string" && first.md_content.trim().length > 0) {
          return first.md_content;
        }
      }
      throw new Error("MinerU 本地响应中未找到 md_content 字段");
    }
    const plain = await resp.text();
    if (!plain.trim()) throw new Error("MinerU 本地返回空文本");
    return plain;
  } finally {
    clearTimeout(timer);
  }
}

async function tryMinerUCloud(
  bytes: Buffer,
  fileName: string,
  config: DocumentParserConfig,
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch,
): Promise<string> {
  const apiKey = readMinerUApiKey(config, env);
  if (!apiKey) {
    throw new Error(`未检测到环境变量 ${config.mineru_api_key_env}`);
  }
  const host = (config.mineru_api_host || "https://mineru.net").trim().replace(/\/+$/, "");
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(bytes)], { type: "application/pdf" }), fileName);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(5_000, config.timeout_ms));
  try {
    const resp = await fetchImpl(`${host}/api/v4/extract/task`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      body: form,
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`MinerU Cloud 返回 HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as Record<string, unknown>;
    const data =
      typeof json.data === "object" && json.data !== null
        ? (json.data as Record<string, unknown>)
        : json;
    const text =
      typeof data.md_content === "string"
        ? data.md_content
        : typeof data.markdown === "string"
          ? data.markdown
          : typeof data.text === "string"
            ? data.text
            : "";
    if (!text.trim()) {
      throw new Error("MinerU Cloud 响应中未包含同步 Markdown 内容");
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function parsePdf(
  bytes: Buffer,
  fileName: string,
  config: DocumentParserConfig,
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch,
  allowLocalOcr: boolean,
): Promise<DocumentParseResult> {
  const warnings: string[] = [];

  if (config.provider === "mineru-local") {
    try {
      const md = normalizeWhitespace(await tryMinerULocal(bytes, fileName, config, fetchImpl));
      if (md.length >= PDF_MIN_NON_WS_CHARS) {
        return { text: md, parser_used: "mineru-local", warnings };
      }
      warnings.push("MinerU 本地返回内容过短，已回退内置 PDF 解析");
    } catch (err) {
      warnings.push(
        `MinerU 本地解析失败，已自动回退内置 PDF 解析：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (config.provider === "mineru-cloud") {
    try {
      const md = normalizeWhitespace(await tryMinerUCloud(bytes, fileName, config, env, fetchImpl));
      if (md.length >= PDF_MIN_NON_WS_CHARS) {
        return { text: md, parser_used: "mineru-cloud", warnings };
      }
      warnings.push("MinerU Cloud 返回内容过短，已回退内置 PDF 解析");
    } catch (err) {
      warnings.push(
        `MinerU Cloud 解析失败，已自动回退内置 PDF 解析：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const workerResult = await parsePdfWithWorker(bytes, config.timeout_ms, allowLocalOcr);
  if (workerResult.unread) warnings.push(`${workerResult.unread} 页的图片未识别，仅保留可用文字层`);
  const text = normalizeWhitespace(workerResult.text);
  if (!workerResult.nonWsChars || !text || (!allowLocalOcr && workerResult.nonWsChars < PDF_MIN_NON_WS_CHARS)) {
    return {
      text: "",
      parser_used: "pdfjs-worker",
      warnings,
      skipped_reason: allowLocalOcr
        ? "PDF 无可读文字，扫描页未能通过本机 OCR 识别。请检查系统识别语言或配置 MinerU。"
        : "PDF 缺少可用文字层，此范围未启用本机 OCR。",
    };
  }
  return {
    text,
    parser_used: workerResult.ocr ? "pdfjs-worker+ocr" : "pdfjs-worker",
    warnings,
  };
}

/** 统一富文档解析入口。 */
export async function parseDocumentBuffer(
  bytes: Buffer,
  options: ParseDocumentOptions,
): Promise<DocumentParseResult> {
  const { fileName, config } = options;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxZipBytes = options.maxZipUncompressedBytes ?? DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES;
  const maxBytes = Math.max(4, config.max_file_mb) * 1024 * 1024;
  if (bytes.byteLength > maxBytes) {
    return {
      text: "",
      parser_used: "size-guard",
      warnings: [],
      skipped_reason: `文件体积超过富文档解析上限（>${config.max_file_mb} MiB）`,
    };
  }

  const baseName = fileName.split(/[\\/]/).pop() ?? fileName;
  if (baseName.startsWith("._") || baseName.startsWith("~$")) {
    return {
      text: "",
      parser_used: "metadata-guard",
      warnings: [],
      skipped_reason: "系统临时或元数据文件（._ / ~$），已跳过",
    };
  }

  const ext = fileExtension(fileName);
  const mime = (options.mime ?? "").toLowerCase();

  const image = /^(?:png|jpe?g)$/.test(ext) || /^image\/(?:png|jpeg)$/.test(mime);
  const legacy = ext === "doc" || ext === "ppt";
  if (image || legacy) {
    if (image && options.allowLocalOcr === false) {
      return { text: "", parser_used: "metadata-guard", warnings: [], skipped_reason: "此范围未启用本机 OCR" };
    }
    const kind = image ? "ocr" : ext === "doc" ? "doc" : "ppt";
    const magic = bytes.subarray(0, 8).toString("hex");
    const valid = image ? magic === "89504e470d0a1a0a" || magic.startsWith("ffd8ff") : magic === "d0cf11e0a1b11ae1";
    const raw = valid ? await extractLocalText(bytes, kind, config.timeout_ms) : null;
    const text = normalizeWhitespace(raw ?? "");
    const parser_used = "local-" + kind;
    if (!text.replace(/^## Slide \d+$/gm, "").trim()) {
      return { text: "", parser_used, warnings: [], skipped_reason: !valid ? "文件头与格式不符"
        : image ? (raw === null ? "本机 OCR 不可用或无法解码，请检查系统识别语言" : "本机 OCR 未识别到文字")
        : "旧版 Office 未提取到正文，可能已加密、损坏或版本不受支持" };
    }
    return clampParsedResult({ text: image
      ? "## " + baseName.replace(/[\r\n]/g, " ") + " · OCR（请核对原图）\n" + text : text, parser_used, warnings: [] });
  }
  if (ext === "pdf" || mime === "application/pdf") {
    const head = bytes.subarray(0, Math.min(bytes.byteLength, 1024));
    if (!head.includes(Buffer.from("%PDF-"))) {
      return {
        text: "",
        parser_used: "pdf-magic-guard",
        warnings: [],
        skipped_reason: "文件头不是有效的 PDF 结构，已跳过",
      };
    }
    return clampParsedResult(await parsePdf(bytes, fileName, config, env, fetchImpl, options.allowLocalOcr !== false));
  }
  if (
    ext === "docx" ||
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return clampParsedResult(await parseDocx(bytes, maxZipBytes));
  }
  if (
    ext === "pptx" ||
    mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  ) {
    return clampParsedResult(await parsePptx(bytes, maxZipBytes));
  }
  if (
    ext === "xlsx" ||
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  ) {
    return clampParsedResult(await parseXlsx(bytes, maxZipBytes));
  }
  if (ext === "epub" || mime === "application/epub+zip") {
    return clampParsedResult(await parseEpub(bytes, maxZipBytes));
  }
  if (ext === "ipynb" || mime === "application/x-ipynb+json") {
    return clampParsedResult(parseIpynb(bytes));
  }
  if (ext === "html" || ext === "htm" || mime === "text/html") {
    const decoded = decodeTextBuffer(bytes);
    const md = htmlToMarkdown(decoded.text);
    if (!md) {
      return {
        text: "",
        parser_used: "html-markdown",
        warnings: [],
        skipped_reason: "HTML 页面未提取到正文内容",
      };
    }
    return clampParsedResult({ text: md, parser_used: "html-markdown", warnings: [] });
  }

  const decoded = decodeTextBuffer(bytes);
  const text = normalizeWhitespace(decoded.text);
  if (!text) {
    return {
      text: "",
      parser_used: `text-${decoded.encoding}`,
      warnings: [],
      skipped_reason: "文件内容为空",
    };
  }
  return clampParsedResult({ text, parser_used: `text-${decoded.encoding}`, warnings: [] });
}
