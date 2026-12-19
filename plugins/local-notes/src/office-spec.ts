export type ObjectSpec = Record<string, unknown>;
export function object(value: unknown): ObjectSpec {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as ObjectSpec;
  throw new Error("需要 JSON 对象");
}
export function text(value: unknown, max: number): string {
  if (
    typeof value === "string" &&
    value.trim() &&
    value.length <= max &&
    value.isWellFormed() &&
    !/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/.test(value)
  )
    return value;
  throw new Error("文本为空、含非法字符或超出长度");
}
export function list(value: unknown, max: number): unknown[] {
  if (Array.isArray(value) && value.length && value.length <= max) return value;
  throw new Error("请检查数组长度");
}

export function workbookData(spec: ObjectSpec) {
  const headers = list(spec.headers, 24).map((h) => text(h, 64));
  const rows = list(spec.rows, 2000).map((row) => list(row, 24));
  if (rows.some((row) => row.length !== headers.length)) throw new Error("每行须与表头等宽");
  for (const row of rows)
    for (const value of row) {
      if (value == null || value === "") continue;
      if (typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER)
        continue;
      text(value, 2048);
    }
  if (spec.totals !== undefined && typeof spec.totals !== "boolean") throw new Error("totals 须为布尔值");
  const formulas =
    spec.formulas === undefined || (Array.isArray(spec.formulas) && !spec.formulas.length)
      ? []
      : list(spec.formulas, 8).map((value) => {
          const f = object(value);
          const a = headers.indexOf(text(f.left, 64)),
            b = headers.indexOf(text(f.right, 64));
          if (
            a < 0 ||
            b < 0 ||
            (f.op !== "ratio" && f.op !== "difference" && f.op !== "sum") ||
            rows.some((row) => typeof row[a] !== "number" || typeof row[b] !== "number")
          )
            throw new Error("请使用数值列名和支持的公式");
          return { label: text(f.label, 64), op: f.op, a, b };
        });
  const labels = [...headers, ...formulas.map((f) => f.label)];
  if (new Set(labels).size !== labels.length || labels.length > 26) throw new Error("列名须唯一且不超过 26 列");
  return { headers, rows, formulas, labels };
}

// Validate before showing an approval. Rendering still checks the submitted
// structure, including for direct callers that do not use the proposal flow.
export function validateOffice(extension: string, content: unknown): string | undefined {
  if (typeof content !== "string" || content.length > 65536) return "请传入不超过 65536 字的 JSON 字符串";
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return "content 必须为有效 JSON 字符串";
  }
  try {
    const spec = object(value);
    if (extension === ".xlsx") {
      workbookData(spec);
    } else if (extension === ".docx") {
      text(spec.title, 160);
      for (const section of list(spec.sections, 40).map(object)) {
        text(section.heading, 140);
        text(section.body, 8000);
      }
    } else {
      text(spec.title, 100);
      for (const slide of list(spec.slides, 24).map(object)) {
        text(slide.title, 66);
        for (const bullet of list(slide.bullets, 6)) text(bullet, 105);
      }
    }
  } catch (error) {
    return error instanceof Error ? error.message : "请检查文档结构";
  }
}
