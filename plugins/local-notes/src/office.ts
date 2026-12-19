import JSZip from "jszip";
import { workbook } from "./workbook.ts";

import { object, text, list, type ObjectSpec } from "./office-spec.ts";

async function word(spec: ObjectSpec): Promise<Buffer> {
  const { Document, HeadingLevel, Packer, Paragraph, TextRun } = await import("docx");
  const title = text(spec.title, 160);
  const children = [
    new Paragraph({
      heading: HeadingLevel.TITLE,
      spacing: { after: 320 },
      children: [new TextRun({ text: title, bold: true, size: 42, color: "183733" })],
    }),
  ];
  for (const section of list(spec.sections, 40).map(object)) {
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        keepNext: true,
        spacing: { before: 280, after: 140 },
        children: [new TextRun({ text: text(section.heading, 140), color: "14695E", size: 28, bold: true })],
      }),
    );
    for (const line of text(section.body, 8000)
      .split(/\r?\n/)
      .filter((s) => s.trim())) {
      children.push(
        new Paragraph({
          spacing: { after: 120, line: 350 },
          children: [new TextRun({ text: line, size: 22, color: "253130" })],
        }),
      );
    }
  }
  return Packer.toBuffer(new Document({ creator: "Savalet", title, sections: [{ children }] }));
}

async function presentation(spec: ObjectSpec): Promise<Buffer> {
  // The ESM entry exports the class directly, but the package declarations use CJS interop.
  const { default: PowerPoint } = (await import("pptxgenjs")) as unknown as typeof import("pptxgenjs");
  const ppt = new PowerPoint();
  ppt.layout = "LAYOUT_WIDE";
  ppt.author = "Savalet";
  ppt.title = text(spec.title, 100);
  const pages = list(spec.slides, 24).map(object);
  for (const [index, page] of pages.entries()) {
    const slide = ppt.addSlide();
    slide.background = { color: "F7F8F7" };
    const base = { fontFace: "Microsoft YaHei", margin: 0, fit: "shrink" as const, lang: "zh-CN" };
    slide.addText(ppt.title, {
      ...base,
      x: 0.8,
      y: 0.52,
      w: 10.9,
      h: 0.33,
      fontSize: 14,
      color: "126B60",
      bold: true,
    });
    slide.addText(text(page.title, 66), {
      ...base,
      x: 0.8,
      y: 1.02,
      w: 11.7,
      h: 0.9,
      fontSize: 32,
      color: "172D2B",
      bold: true,
    });
    const bullets = list(page.bullets, 6);
    const step = Math.min(1.45, 4.56 / bullets.length);
    for (const [j, v] of bullets.entries()) {
      const y = 2.16 + j * step;
      slide.addText(String(j + 1).padStart(2, "0"), {
        ...base,
        x: 0.85,
        y,
        w: 0.7,
        h: step - 0.1,
        fontSize: 16,
        color: "126B60",
        bold: true,
      });
      slide.addText(text(v, 105), {
        ...base,
        x: 1.65,
        y,
        w: 10.9,
        h: step - 0.1,
        fontSize: bullets.length > 4 ? 17 : 20,
        color: "243633",
      });
    }
    slide.addText(index + 1 + " / " + pages.length, {
      ...base,
      x: 11,
      y: 6.93,
      w: 1.5,
      h: 0.23,
      fontSize: 12,
      align: "right",
      color: "617573",
    });
  }
  return Buffer.from((await ppt.write({ outputType: "nodebuffer", compression: true })) as Uint8Array);
}

/** Only data enters the renderer. No template paths, arbitrary formulas, remote images or macros. */
export async function renderOffice(extension: string, content: string): Promise<Buffer> {
  const spec = object(JSON.parse(content));
  const data =
    extension === ".xlsx"
      ? await workbook(spec)
      : extension === ".docx"
        ? await word(spec)
        : extension === ".pptx"
          ? await presentation(spec)
          : undefined;
  if (!data || data.byteLength > 4 * 1024 * 1024) throw new Error("无效的文档或超出输出上限");
  const archive = await JSZip.loadAsync(data, { checkCRC32: true });
  const required =
    extension === ".xlsx"
      ? "xl/worksheets/sheet1.xml"
      : extension === ".docx"
        ? "word/document.xml"
        : "ppt/slides/slide1.xml";
  if (!archive.file("[Content_Types].xml") || !archive.file(required)) throw new Error("文档不完整");
  return data;
}
