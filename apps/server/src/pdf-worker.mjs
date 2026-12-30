import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import { extractLocalText } from "./local-extract.mjs";

/**
 * 隔离线程 PDF 解析器（借鉴 dsh-knowledge worker 隔离实践）。
 *
 * 在独立 worker_threads 中加载 pdfjs-dist legacy 构建与 CJK cmaps，
 * 即使遇到损坏字体或异常流也不会影响主控制面进程；同时针对双栏学术论文
 * 做基于坐标的分栏阅读顺序重构，并为每页写入 `## Page N` 定位标记。
 */

process.on("unhandledRejection", (reason) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  try {
    parentPort?.postMessage({ ok: false, error: `PDF worker unhandled rejection: ${message}` });
  } catch {
    // ignore
  }
  process.exit(1);
});

process.on("uncaughtException", (err) => {
  const message = err instanceof Error ? err.message : String(err);
  try {
    parentPort?.postMessage({ ok: false, error: `PDF worker uncaught exception: ${message}` });
  } catch {
    // ignore
  }
  process.exit(1);
});

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

function isCjkChar(ch) {
  return Boolean(ch) && CJK_RE.test(ch);
}

function median(values, fallback) {
  if (values.length === 0) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? fallback;
}

/**
 * 将同一列/区域内的文本 span 按 Y 坐标归行、按 X 坐标拼接，
 * 处理中英文间距与学术论文行尾断词连字符。
 */
function reconstructRegionLines(spans, collect) {
  if (spans.length === 0) return "";
  const heights = spans.map((s) => s.h).filter((h) => h > 1 && h < 80);
  const medianH = median(heights, 10);
  const yTol = Math.max(2.5, medianH * 0.38);

  const sorted = [...spans].sort((a, b) => {
    if (Math.abs(b.y - a.y) > yTol) return b.y - a.y;
    return a.x - b.x;
  });

  const rows = [];
  for (const span of sorted) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.y - span.y) <= yTol) {
      last.items.push(span);
      last.y = (last.y * (last.items.length - 1) + span.y) / last.items.length;
      last.maxH = Math.max(last.maxH, span.h);
    } else {
      rows.push({ y: span.y, maxH: span.h, items: [span] });
    }
  }

  const lineObjs = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    let text = "";
    let prevRight = null;
    let prevCharWidth = medianH * 0.5;
    for (const item of row.items) {
      const part = item.str;
      if (!part) continue;
      if (text.length > 0 && prevRight !== null) {
        const gap = item.x - prevRight;
        const lastCh = text[text.length - 1];
        const firstCh = part[0];
        const bothCjk = isCjkChar(lastCh) && isCjkChar(firstCh);
        const alreadySpaced = /\s/.test(lastCh) || /\s/.test(firstCh);
        if (!alreadySpaced && gap > Math.max(1.2, prevCharWidth * (bothCjk ? 0.9 : 0.25))) {
          text += " ";
        }
      }
      text += part;
      prevRight = item.x + Math.max(0, item.w);
      if (part.length > 0 && item.w > 0) {
        prevCharWidth = Math.max(2, Math.min(20, item.w / part.length));
      }
    }
    const cleaned = text.replace(/[ \t]{2,}/g, " ").trim();
    if (cleaned.length > 0) {
      lineObjs.push({ y: row.y, h: row.maxH, text: cleaned, items: row.items });
    }
  }

  if (lineObjs.length === 0) return "";

  const gaps = [];
  for (let i = 1; i < lineObjs.length; i += 1) {
    const diff = lineObjs[i - 1].y - lineObjs[i].y;
    if (diff > 1 && diff < medianH * 4) gaps.push(diff);
  }
  const normalLineStep = median(gaps, medianH * 1.25);
  const paraBreakGap = Math.max(normalLineStep * 1.48, medianH * 1.7);

  const outLines = [];
  let paragraph = [], start = 0;
  for (let i = 0; i < lineObjs.length; i += 1) {
    const cur = lineObjs[i];
    if (i > 0) {
      const diff = lineObjs[i - 1].y - cur.y;
      if (diff > paraBreakGap || (collect && captionNumber(cur.text))) {
        collect?.(outLines.slice(start).join("\n"), paragraph);
        paragraph = [];
        outLines.push("");
        start = outLines.length;
      }
    }
    if (collect) for (const item of cur.items) paragraph.push(item);
    // 英文行尾断词连字符（如 `algo-` + `rithm`）：温和拼接以改善全文检索命中率
    const prev = outLines[outLines.length - 1];
    if (
      prev &&
      prev.length >= 4 &&
      /[A-Za-z]{2}-$/.test(prev) &&
      /^[a-z]{2,}/.test(cur.text) &&
      i > 0 &&
      lineObjs[i - 1].y - cur.y <= paraBreakGap
    ) {
      outLines[outLines.length - 1] = prev.slice(0, -1) + cur.text;
    } else {
      outLines.push(cur.text);
    }
  }

  collect?.(outLines.slice(start).join("\n"), paragraph);
  return outLines.join("\n");
}

/**
 * 按行检测中心栏距（gutter），将单页切分为“通栏带 / 双栏带”交替结构：
 * - 任一行若存在跨中线文本，或左右相邻文字在中线处的间距小于真实栏距（如 IEEE/ACM 通栏摘要、标题、跨栏表格），
 *   则整行归为通栏（full-width），绝不把连续句子劈成两半；
 * - 连续 >= 4 行同时在左右两侧出现且中线存在清晰空白栏距时，判定为双栏带，按“先左栏、后右栏”顺序重组。
 */
function reconstructPageText(spans, pageWidth, collect) {
  if (spans.length === 0) return "";
  if (pageWidth <= 320) return reconstructRegionLines(spans, collect);

  const heights = spans.map((s) => s.h).filter((h) => h > 1 && h < 80);
  const medianH = median(heights, 10);
  const yTol = Math.max(2.5, medianH * 0.38);

  const sorted = [...spans].sort((a, b) => {
    if (Math.abs(b.y - a.y) > yTol) return b.y - a.y;
    return a.x - b.x;
  });

  const rawRows = [];
  for (const span of sorted) {
    const last = rawRows[rawRows.length - 1];
    if (last && Math.abs(last.y - span.y) <= yTol) {
      last.items.push(span);
      last.y = (last.y * (last.items.length - 1) + span.y) / last.items.length;
    } else {
      rawRows.push({ y: span.y, items: [span] });
    }
  }

  const midX = pageWidth * 0.5;
  const minGutterWidth = Math.max(10, pageWidth * 0.018);

  const classified = rawRows.map((row) => {
    row.items.sort((a, b) => a.x - b.x);
    let crossesMid = false;
    const left = [];
    const right = [];

    for (const s of row.items) {
      const rightEdge = s.x + Math.max(0, s.w);
      if (s.x < midX - 2 && rightEdge > midX + 2) {
        crossesMid = true;
        break;
      }
      if (s.x + Math.max(0, s.w) * 0.5 < midX) left.push(s);
      else right.push(s);
    }

    if (!crossesMid && left.length > 0 && right.length > 0) {
      const leftMaxRight = Math.max(...left.map((s) => s.x + Math.max(0, s.w)));
      const rightMinLeft = Math.min(...right.map((s) => s.x));
      if (rightMinLeft - leftMaxRight < minGutterWidth) {
        crossesMid = true;
      }
    }

    const isTwoColCandidate = !crossesMid && (left.length > 0 || right.length > 0);
    return {
      y: row.y,
      items: row.items,
      left,
      right,
      isTwoColCandidate,
      hasBothSides: isTwoColCandidate && left.length > 0 && right.length > 0,
    };
  });

  const bands = [];
  for (const row of classified) {
    const lastBand = bands[bands.length - 1];
    if (lastBand && lastBand.twoCol === row.isTwoColCandidate) {
      lastBand.rows.push(row);
    } else {
      bands.push({ twoCol: row.isTwoColCandidate, rows: [row] });
    }
  }

  const sections = [];
  for (const band of bands) {
    const bothCount = band.rows.filter((r) => r.hasBothSides).length;
    if (band.twoCol && bothCount >= 4) {
      const leftSpans = band.rows.flatMap((r) => r.left);
      const rightSpans = band.rows.flatMap((r) => r.right);
      const leftText = reconstructRegionLines(leftSpans, collect);
      const rightText = reconstructRegionLines(rightSpans, collect);
      if (leftText.trim()) sections.push(leftText);
      if (rightText.trim()) sections.push(rightText);
    } else {
      const allSpans = band.rows.flatMap((r) => r.items);
      const fullText = reconstructRegionLines(allSpans, collect);
      if (fullText.trim()) sections.push(fullText);
    }
  }

  return sections.join("\n\n");
}

// Preserve the literal text and physical page. A reference without a caption
// never identifies a figure's location on its own.
const FIGURE = /(?:\bfig(?:ure)?\.?|图)\s*([a-z]?\d+(?:[.-]\d+)*[a-z]?)(?![a-z\d])/giu;
function captionNumber(text) {
  const match = text.matchAll(FIGURE).next().value;
  if (!match || match.index !== 0) return;
  const tail = text.slice(match[0].length).trimStart();
  if (/^(?:shows?|illustrates?|demonstrates?|presents?|depicts?|compares?|reveals?|is|was|provides?|indicates?|displays?|summarizes?)\b|^(?:所示|显示|表明|中|为|给出|展示)/iu.test(tail)) return;
  return match[1].toLowerCase();
}

function paragraphBox(spans, viewport) {
  // Normalize to the rendered crop box, including page rotation.
  let x = 1, y = 1, right = 0, bottom = 0;
  const [a,b,c,d,e,f] = viewport.transform;
  for (const span of spans) {
    const low = span.y - span.h * 0.22, high = span.y + span.h * 0.9;
    const x1 = a * span.x + c * low + e, x2 = a * (span.x + span.w) + c * high + e;
    const y1 = b * span.x + d * low + f, y2 = b * (span.x + span.w) + d * high + f;
    x = Math.min(x, x1 / viewport.width, x2 / viewport.width);
    y = Math.min(y, y1 / viewport.height, y2 / viewport.height);
    right = Math.max(right, x1 / viewport.width, x2 / viewport.width);
    bottom = Math.max(bottom, y1 / viewport.height, y2 / viewport.height);
  }
  const bounded = n => Math.max(0, Math.min(1, n));
  return { x: bounded(x), y: bounded(y), width: bounded(bounded(right) - bounded(x)),
    height: bounded(bounded(bottom) - bounded(y)) };
}

async function renderWholePage(pdf, page, mobile = false) {
  const base = page.getViewport({ scale: 1 });
  const maxSide = mobile ? 1800 : 2200;
  const viewport = page.getViewport({ scale: Math.min(3, maxSide / Math.max(base.width, base.height)) });
  const pixels = n => Math.min(maxSide, Math.ceil(n));
  const surface = pdf.canvasFactory.create(pixels(viewport.width), pixels(viewport.height));
  try {
    await page.render({ canvas: surface.canvas, canvasContext: surface.context, viewport }).promise;
    const png = surface.canvas.toBuffer("image/png");
    // Keep vector text lossless where possible. The mobile peer frame is 1 MiB
    // including base64 expansion, captions and the transport envelope.
    const limit = mobile ? 620 * 1024 : 5 * 1024 * 1024;
    const jpeg = png.length > limit;
    let buffer = jpeg ? surface.canvas.toBuffer("image/jpeg", mobile ? 82 : 90) : png;
    if (mobile && buffer.length > limit) {
      const scale = Math.min(0.9, Math.sqrt(limit / buffer.length));
      const w = Math.ceil(viewport.width * scale), h = Math.ceil(viewport.height * scale);
      const smaller = pdf.canvasFactory.create(w, h);
      try {
        smaller.context.drawImage(surface.canvas, 0, 0, w, h);
        buffer = smaller.canvas.toBuffer("image/jpeg", 68);
        if (buffer.length > limit) buffer = smaller.canvas.toBuffer("image/jpeg", 42);
      } finally {
        pdf.canvasFactory.destroy(smaller);
      }
    }
    if (buffer.length > limit) throw new Error("PDF page too large");
    return { mime: jpeg ? "image/jpeg" : "image/png", data: buffer.toString("base64") };
  } finally {
    pdf.canvasFactory.destroy(surface);
  }
}

async function main() {
  const deadline = Date.now() + Math.max(5000, workerData.timeoutMs || 120000) * 0.8;
  const require = createRequire(import.meta.url);
  const pdfjsPkgDir = dirname(require.resolve("pdfjs-dist/package.json"));
  const cMapUrl = `${pathToFileURL(join(pdfjsPkgDir, "cmaps")).href}/`;
  const standardFontDataUrl = `${pathToFileURL(join(pdfjsPkgDir, "standard_fonts")).href}/`;

  const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");

  const rawBytes = workerData?.bytes;
  if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength === 0) {
    parentPort?.postMessage({ ok: false, error: "PDF 字节流为空" });
    return;
  }

  // 显式拷贝为独立 Uint8Array，避免 pdfjs 转移底层缓冲后引起异常
  const data = new Uint8Array(rawBytes.byteLength);
  data.set(rawBytes);

  const loadingTask = pdfjsLib.getDocument({
    data,
    cMapUrl,
    cMapPacked: true,
    standardFontDataUrl,
    useSystemFonts: false,
    isEvalSupported: false,
    disableFontFace: true,
    maxImageSize: 48_000_000,
    verbosity: pdfjsLib.VerbosityLevel?.ERRORS ?? 0,
  });

  const pdf = await loadingTask.promise;
  const pages = [];
  let nonWsChars = 0, previewChars = 0;
  let ocr = 0, unread = 0;
  const inspect = workerData.inspect;
  const mentions = [];
  let view, line = 1;

  try {
    for (let pageNo = inspect?.page ?? 1; pageNo <= pdf.numPages; pageNo += 1) {
      const page = await pdf.getPage(pageNo);
      try {
        const viewport = page.getViewport({ scale: 1.0 });
        const content = await page.getTextContent();
        const spans = [];
        for (const item of content.items) {
          if (!item || typeof item !== "object" || !("str" in item)) continue;
          const str = String(item.str ?? "");
          if (str.length === 0) continue;
          const tr = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 10, 0, 0];
          const x = Number(tr[4] ?? 0);
          const y = Number(tr[5] ?? 0);
          const h = Math.abs(Number(tr[3] ?? item.height ?? 10)) || 10;
          const w = typeof item.width === "number" && Number.isFinite(item.width) ? item.width : 0;
          spans.push({ str, x, y, w, h });
        }
        const paragraphs = [];
        let caption;
        const pageText = reconstructPageText(spans, viewport.width || 612, inspect ? (text, items) => {
          const figure = captionNumber(text);
          const paragraph = { text: text.slice(0, 8000), page: pageNo, box: paragraphBox(items, viewport),
            ...(figure ? { figure } : {}) };
          if (paragraphs.length < 1000) paragraphs.push(paragraph);
          if (inspect.figure) {
            if (figure === inspect.figure) caption ??= paragraph;
            else if (mentions.length < 16 && [...text.matchAll(FIGURE)].some(m => m[1].toLowerCase() === inspect.figure)) {
              mentions.push(paragraph);
            }
          }
        } : undefined);
        if (inspect) {
          // Lines refer to the indexed native representation, including the
          // blank line between pages. Resolve before any attachment clipping.
          if (inspect.line && pageText.trim()) {
            line += reconstructPageText(spans, viewport.width || 612).trim().split("\n").length + 2;
          }
          if (!view && (inspect.page || caption || inspect.line < line)) {
            view = { page: pageNo, page_count: pdf.numPages, width: viewport.width, height: viewport.height,
              paragraphs, mentions, ...(caption ? { caption, figure: inspect.figure } : {}) };
            if (inspect.render) view.image = await renderWholePage(pdf, page, inspect.mobile);
            if (!inspect.figure) break;
          }
          continue;
        }
        let trimmed = pageText.trim();
        let label = "";
        // A scanned page may have a real page number, header or footer.
        // Keep short born-digital pages intact. Don't OCR normal text pages.
        if (workerData.allowLocalOcr && trimmed.replace(/\s/g, "").length < 20) {
          const { fnArray } = await page.getOperatorList().catch(() => ({ fnArray: [] }));
          const ops = pdfjsLib.OPS;
          if (fnArray.some(op => op === ops.paintImageXObject || op === ops.paintInlineImageXObject)) {
            let recognized;
            if (Date.now() < deadline) {
              try {
                const scale = Math.min(3, 2400 / Math.max(viewport.width, viewport.height));
                const view = page.getViewport({ scale });
                const surface = pdf.canvasFactory.create(Math.ceil(view.width), Math.ceil(view.height));
                try {
                  await page.render({ canvas: surface.canvas, canvasContext: surface.context, viewport: view }).promise;
                  recognized = await extractLocalText(surface.canvas.toBuffer("image/png"), "ocr", deadline - Date.now());
                } finally {
                  pdf.canvasFactory.destroy(surface);
                }
              } catch { /* Keep the text layer and make missing coverage visible. */ }
            }
            if (recognized) {
              // Keep a distinct native caption even if OCR misses or distorts it.
              const hasNative = recognized.replace(/\s/g, "").includes(trimmed.replace(/\s/g, ""));
              trimmed = hasNative ? recognized : trimmed + "\n" + recognized;
              label = " · OCR（请核对原页）";
              ocr++;
            } else {
              label = " · 图片未识别";
              unread++;
            }
          }
        }
        if (trimmed.length > 0) {
          nonWsChars += trimmed.replace(/\s+/g, "").length;
        }
        if (trimmed || label) {
          const block = `## Page ${pageNo}${label}\n${trimmed}`;
          pages.push(block);
          previewChars += block.length;
          // Keep the full final page for redaction. Later pages are accessed
          // by physical page number or searched on an explicit figure request.
          if (previewChars > workerData.nativePreviewChars) break;
        }
      } finally {
        page.cleanup();
      }
    }
  } finally {
    if (typeof pdf.cleanup === "function") {
      await pdf.cleanup().catch(() => {});
    }
    if (typeof loadingTask.destroy === "function") {
      await loadingTask.destroy().catch(() => {});
    }
  }

  parentPort?.postMessage({
    ok: true,
    text: pages.join("\n\n"),
    pageCount: pdf.numPages,
    nonWsChars,
    ocr, unread,
    view,
  });
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  parentPort?.postMessage({ ok: false, error: message });
});
