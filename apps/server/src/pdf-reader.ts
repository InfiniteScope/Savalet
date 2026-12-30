import type { DocumentParserConfig } from "./config.ts";
import { parsePdfWithWorker } from "./doc-parser.ts";
import { extractLocalText } from "./local-extract.mjs";

export interface PdfSelector { page?: number; line?: number; figure?: string }
interface PdfParagraph {
  page: number;
  text: string;
  figure?: string;
  box: { x: number; y: number; width: number; height: number };
}
export interface PdfPage {
  page: number;
  page_count: number;
  width: number;
  height: number;
  paragraphs: PdfParagraph[];
  figure?: string;
  caption?: PdfParagraph;
  mentions: PdfParagraph[];
  image?: { mime: "image/png" | "image/jpeg"; data: string };
  ocr?: string;
}

function checkPdf(bytes: Buffer, config: DocumentParserConfig) {
  if (config.provider === "disabled" || bytes.length > Math.max(4, config.max_file_mb) * 1024 * 1024 ||
      !bytes.subarray(0, 1024).includes(Buffer.from("%PDF-"))) {
    throw new Error("PDF_UNAVAILABLE");
  }
}

// An explicit read is always local, even when indexing uses a hosted parser.
export async function readNativePdf(bytes: Buffer, config: DocumentParserConfig, previewChars?: number) {
  checkPdf(bytes, config);
  const parsed = await parsePdfWithWorker(bytes, config.timeout_ms, false, undefined, previewChars);
  return { text: parsed.text, page_count: parsed.pageCount };
}

export async function inspectPdfPage(
  bytes: Buffer, config: DocumentParserConfig, query: PdfSelector,
  options: { render?: boolean; ocr?: boolean; mobile?: boolean; signal?: AbortSignal } = {},
): Promise<PdfPage> {
  checkPdf(bytes, config);
  const { page, line, figure } = query;
  if ([page, line, figure].filter(value => value !== undefined).length !== 1 ||
      [page, line].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 1)) ||
      (figure !== undefined && (typeof figure !== "string" || figure.length > 32 ||
        !/^[a-z]?\d+(?:[.-]\d+)*[a-z]?$/i.test(figure)))) throw new RangeError("PDF_LOCATION_INVALID");
  const selector = figure ? { figure: figure.toLowerCase() } : page ? { page } : { line: line! };
  const { view } = await parsePdfWithWorker(bytes, config.timeout_ms, false, {
    ...selector, render: !!options.ocr || options.render !== false, mobile: !!options.mobile,
  }, undefined, options.signal);
  if (!view) throw new RangeError("PDF_LOCATION_NOT_FOUND");
  if (options.ocr && view.image) {
    const text = await extractLocalText(Buffer.from(view.image.data, "base64"), "ocr", config.timeout_ms);
    view.ocr = text?.slice(0, 24000) ?? "";
    if (options.render === false) delete view.image;
  }
  return view;
}

export function requestedPdfLocation(question: string): PdfSelector | undefined {
  const figure = /(?:\bfig(?:ure)?\.?|图)\s*([a-z]?\d+(?:[.-]\d+)*[a-z]?)(?![a-z\d])/iu.exec(question)?.[1];
  if (figure) return { figure };
  const page = /(?:\b(?:page|p\.)\s*(\d+)\b|第\s*(\d+)\s*页)/iu.exec(question);
  if (page) return { page: Number(page[1] ?? page[2]) };
}

export function pdfPageText(view: PdfPage) {
  const blocks = [`## Page ${view.page} / ${view.page_count}`,
    view.image ? "本轮另附此页整页图。" : "仅提供文字，未提供图像。不可凭图注推断图中数据。"];
  if (view.caption) {
    blocks.push(`图注候选（第 ${view.page} 页）：${view.caption.text.slice(0, 1800)}`);
    for (const item of view.mentions) {
      blocks.push(`正文提及（第 ${item.page} 页）：${item.text.slice(0, 1000)}`);
    }
  }
  if (view.ocr) blocks.push("本机 OCR（需核对原页）\n" + view.ocr);
  blocks.push(...view.paragraphs.filter(p => p !== view.caption && !view.mentions.includes(p)).map(p => p.text));
  return blocks.join("\n\n").slice(0, 24000);
}
