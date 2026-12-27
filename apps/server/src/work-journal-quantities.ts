import { redactText } from "@savalet/policy-core";

// A numerical token alone isn't safe to replay. Accept small measurements
// with an explicit unit/quantity field. Never include historical strings,
// identifiers, keys, filenames, deleted rows, comments or executable text.
const measure = /^(?:qty|quantity|units?|count|stock|inventory|amount|price|cost|total|subtotal|balance|weight|volume|数量|件数|库存量?|金额|总额|总数|单价|价格|成本|重量|体积)$/i;
const number = /^-?(?:0|[1-9]\d{0,5})(?:\.\d{1,4})?$/;
export const quantityFile = (path:string) => /\.(?:csv|tsv|json)$/i.test(path);
export const comparisonBytes = 16 * 1024;

export function visibleText(bytes:Buffer) {
  if (bytes.length > comparisonBytes || bytes.includes(0)) return;
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes) || redactText(text,{preserve_line_breaks:true}) !== text) return;
  return text.replace(/\r\n?/g,"\n").replace(/\n$/,"");
}

type Cell = { line:number; column:number; value:string };
function quantities(path:string, text:string) {
  if (!quantityFile(path) || !text || text.length > comparisonBytes || /[\x00-\x08\x0B-\x1F]/.test(text)) return;
  const lines=text.split("\n");
  if (lines.length > 200) return;
  const cells:Cell[]=[];
  const masked:string[]=[];
  if (/\.json$/i.test(path)) {
    // Validate first. With no escapes allowed, quotes unambiguously delimit
    // keys. Replace only a named numeric property, never digits in a string.
    if (text.includes("\\")) return;
    try { JSON.parse(text); } catch { return; }
    // JSON.parse silently overwrites duplicate names. Do not disclose a
    // shadowed value as the original measurement.
    const keys:Set<string>[]=[];
    for (const token of text.matchAll(/"([^"]*)"\s*(:)?|[{}]/g)) {
      if (token[0]==="{") keys.push(new Set());
      if (token[0]==="}") keys.pop();
      if (token[2]) {
        const current=keys.at(-1);
        if (!current || current.has(token[1]!)) return;
        current.add(token[1]!);
      }
    }
    for (const [row,line] of lines.entries()) {
      masked.push(line.replace(/"([^"]*)"\s*:\s*(-?[\d.eE+-]+)(?=\s*[,}\n]|$)/g,
        (whole:string,key:string,value:string,at:number) => {
          if (!measure.test(key) || !number.test(value)) return whole;
          const width=whole.length-value.length;
          cells.push({line:row+1,column:at+width+1,value});
          return whole.slice(0,width)+"#";
        }));
    }
  } else {
    // Only rectangular, unquoted delimited text with unique column names.
    if (text.includes('"')) return;
    const sep=/\.tsv$/i.test(path) ? "\t" : ",";
    const fields=lines[0]!.split(sep).map(key=>key.trim().toLowerCase());
    if (fields.some(key=>!key) || new Set(fields).size!==fields.length) return;
    for (const [row,line] of lines.entries()) {
      const values=line.split(sep);
      if (values.length!==fields.length) return;
      masked.push(values.map((value,i)=>{
        if (!row || !measure.test(fields[i]!) || !number.test(value)) return value;
        cells.push({line:row+1,column:i+1,value});
        return "#";
      }).join(sep));
    }
  }
  return {cells,masked};
}

export function quantityChanges(path:string, before:string, after:string) {
  const a=quantities(path,before), b=quantities(path,after);
  if (!a || !b || !a.cells.length || a.cells.length!==b.cells.length ||
      JSON.stringify(a.masked)!==JSON.stringify(b.masked)) return;
  const changes=[];
  for (const [i,cell] of b.cells.entries()) {
    const old=a.cells[i]!;
    if (cell.value===old.value) continue;
    if (changes.length>=24 || cell.line!==old.line || (!/\.json$/i.test(path) && cell.column!==old.column)) return;
    changes.push({line:cell.line,column:cell.column,before:old.value,after:cell.value});
  }
  return changes.length ? changes : undefined;
}
