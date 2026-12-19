import JSZip from "jszip";
import { text, workbookData, type ObjectSpec } from "./office-spec.ts";

const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const types = "application/vnd.openxmlformats-officedocument.spreadsheetml.";
const tag = (s: string) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + s;
const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const col = (index: number) => String.fromCharCode(65 + index);
const styles = tag(`<styleSheet xmlns="${main}">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF18665E"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFill="1" applyFont="1"/><xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);

function literal(ref: string, value: unknown, header = false) {
  if (typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
    return `<c r="${ref}"><v>${value}</v></c>`;
  }
  if (value == null || value === "") return `<c r="${ref}"/>`;
  // Literal cells, including strings beginning with '=' or '+', never become formulas.
  return `<c r="${ref}" t="inlineStr" s="${header ? 1 : 0}"><is><t xml:space="preserve">${escape(text(value, 2048))}</t></is></c>`;
}

export async function workbook(spec: ObjectSpec): Promise<Buffer> {
  const { headers, rows, formulas, labels } = workbookData(spec);
  const xml = [
    `<row r="1" ht="26" customHeight="1">${labels.map((h, i) => literal(col(i) + "1", h, true)).join("")}</row>`,
  ];
  function calculated(line: number, row: unknown[]) {
    return formulas
      .map(({ a, b, op }, i) => {
        const left = col(a) + line,
          right = col(b) + line;
        const x = row[a] as number,
          y = row[b] as number;
        const ratio = op === "ratio";
        const formula = ratio ? `IF(${right}=0,0,${left}/${right})` : left + (op === "sum" ? "+" : "-") + right;
        const v = ratio ? (y === 0 ? 0 : x / y) : op === "sum" ? x + y : x - y;
        if (!Number.isFinite(v)) throw new Error("数字超出范围");
        return `<c r="${col(headers.length + i)}${line}" s="${ratio ? 2 : 0}"><f>${formula}</f><v>${v}</v></c>`;
      })
      .join("");
  }
  rows.forEach((row, i) => {
    const line = i + 2;
    xml.push(
      `<row r="${line}">${row.map((v, j) => literal(col(j) + line, v)).join("")}${calculated(line, row)}</row>`,
    );
  });
  if (spec.totals === true) {
    const line = rows.length + 2;
    const totals = headers.map((_, i) =>
      rows.every((row) => typeof row[i] === "number") ? rows.reduce((acc, row) => acc + Number(row[i]), 0) : null,
    );
    const label = totals.indexOf(null);
    const cells = totals.map((v, i) => {
      const ref = col(i) + line;
      return v === null
        ? literal(ref, i === label ? "合计" : "")
        : `<c r="${ref}"><f>SUM(${col(i)}2:${col(i)}${line - 1})</f><v>${v}</v></c>`;
    });
    xml.push(`<row r="${line}">${cells.join("")}${calculated(line, totals)}</row>`);
  } else if (spec.totals !== undefined && spec.totals !== false) throw new Error("totals 须为布尔值");

  const zip = new JSZip();
  const relationships = (entries: string[][]) =>
    tag(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${rel}/${type}" Target="${target}"/>`).join("")}</Relationships>`,
    );
  zip.file(
    "[Content_Types].xml",
    tag(
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${types}sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${types}worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${types}styles+xml"/></Types>`,
    ),
  );
  zip.file("_rels/.rels", relationships([["officeDocument", "xl/workbook.xml"]]));
  zip.file(
    "xl/workbook.xml",
    tag(
      `<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="0" fullCalcOnLoad="1"/></workbook>`,
    ),
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    relationships([
      ["worksheet", "worksheets/sheet1.xml"],
      ["styles", "styles.xml"],
    ]),
  );
  zip.file("xl/styles.xml", styles);
  zip.file(
    "xl/worksheets/sheet1.xml",
    tag(
      `<worksheet xmlns="${main}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="${labels.length}" width="20" customWidth="1"/></cols><sheetData>${xml.join("")}</sheetData><autoFilter ref="A1:${col(labels.length - 1)}${rows.length + 1}"/></worksheet>`,
    ),
  );
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
