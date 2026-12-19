// Treat historical approval content as untrusted. A malformed spec falls back to literal text.
export type OfficePreview =
  | { kind: "sheet"; columns: string[]; rows: string[][]; formulas: string[]; totals: boolean }
  | { kind: "slides" | "document"; title: string; sections: { heading: string; lines: string[] }[] };

export function officePreview(path: string, content: string): OfficePreview | undefined {
  const extension = /\.(docx|xlsx|pptx)$/i.exec(path)?.[1]?.toLowerCase();
  if (!extension || content.length > 65536) return;
  const text = (value: unknown) => {
    if (typeof value !== "string") throw new Error();
    return value;
  };
  try {
    const spec = JSON.parse(content);
    if (extension === "xlsx") {
      const columns = spec.headers.map(text);
      const rows = spec.rows.map((row: unknown[]) => {
        if (row.length !== columns.length) throw new Error();
        return row.map(v => v == null ? "" : typeof v === "number" ? String(v) : text(v));
      });
      const formulas = (spec.formulas ?? []).map((formula: Record<string, unknown>) => {
        const op = formula.op === "ratio" ? "÷" : formula.op === "sum" ? "+" : formula.op === "difference" ? "−" : "";
        if (!op) throw new Error();
        return text(formula.label) + " = " + text(formula.left) + " " + op + " " + text(formula.right);
      });
      return { kind: "sheet", columns, rows, formulas, totals: spec.totals === true };
    }
    const slides = extension === "pptx";
    const sections = (slides ? spec.slides : spec.sections).map((item: Record<string, unknown>) => {
      if (slides && Array.isArray(item.bullets)) return { heading: text(item.title), lines: item.bullets.map(text) };
      return { heading: text(item.heading), lines: [text(item.body)] };
    });
    return { kind: slides ? "slides" : "document", title: text(spec.title), sections };
  } catch {
    return undefined;
  }
}
