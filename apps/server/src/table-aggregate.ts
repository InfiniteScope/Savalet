import { parse } from "csv-parse/sync";
import { redactText } from "@savalet/policy-core";

type Args = Record<string, unknown>;
interface Table {
  header: string[];
  rows: string[][];
}

export class TableError extends Error {}
function invalid(message: string): never {
  throw new TableError(message);
}

function cellText(value: unknown): string {
  if (value == null) return "";
  if (
    typeof value !== "string" &&
    typeof value !== "boolean" &&
    !(typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER)
  ) {
    invalid("仅支持标量单元格，请检查数据类型和精度。");
  }
  return String(value).trim();
}

async function table(path: string, bytes: Buffer): Promise<Table> {
  let cells: unknown[][];
  if (/\.xlsx$/i.test(path)) {
    const { workbookRows } = await import("./workbook-rows.ts");
    cells = await workbookRows(bytes, invalid);
  } else {
    const text = new TextDecoder("utf8", { fatal: true }).decode(bytes);
    if (/\.json$/i.test(path)) {
      // Node 24 provides the original numeric token. Preserve it so a long
      // decimal cannot silently round into a valid six-place input.
      const records: unknown = JSON.parse(text, (_key, value, context?: { source?: string }) =>
        typeof value === "number" ? (context?.source ?? value) : value,
      );
      if (!Array.isArray(records) || !records.length || !records[0] || typeof records[0] !== "object")
        invalid("需要 JSON 对象数组。");
      const keys = Object.keys(records[0]);
      if (!keys.length || keys.length > 128 || records.length * keys.length > 150_000)
        invalid("表格过大或没有字段。");
      cells = [
        keys,
        ...records.map((record) => {
          if (
            !record ||
            typeof record !== "object" ||
            Array.isArray(record) ||
            Object.keys(record).length !== keys.length ||
            keys.some((k) => !Object.hasOwn(record, k))
          )
            invalid("JSON 行的列名不一致。");
          return keys.map((k) => record[k]);
        }),
      ];
    } else {
      cells = parse(text, {
        bom: true,
        delimiter: /\.tsv$/i.test(path) ? "\t" : ",",
        skip_empty_lines: true,
        max_record_size: 64 * 1024,
      });
    }
  }
  const header = cells.shift()?.map(cellText) ?? [];
  if (
    !header.length ||
    header.length > 128 ||
    header.some((h) => !h || h.length > 80 || redactText(h) !== h) ||
    new Set(header).size !== header.length
  )
    invalid("首行必须是唯一、非空的列名。");
  if (cells.length * header.length > 150_000 || cells.length > 30_000) invalid("单表最多 3 万行、15 万个单元格。");
  const rows = cells.map((row) => {
    if (row.length !== header.length) invalid("行宽与表头不符。");
    return row.map(cellText);
  });
  return { header, rows };
}

// Fixed-point arithmetic for amounts. Never evaluate expressions, SQL, or spreadsheet formulas.
const UNIT = 1_000_000n;
function amount(s: string): bigint {
  const match = /^([+-]?)(\d{1,16})(?:\.(\d{1,6}))?$/.exec(s);
  if (!match) invalid("求和列包含空白、非数字或超过六位小数的值。");
  return (match[1] === "-" ? -1n : 1n) * (BigInt(match[2]!) * UNIT + BigInt((match[3] ?? "").padEnd(6, "0")));
}
function numeric(n: bigint): number {
  const number = Number(n) / Number(UNIT);
  if (Math.abs(number) > Number.MAX_SAFE_INTEGER || amount(number.toFixed(6)) !== n)
    invalid("汇总金额超出可安全表示的精度。");
  return number;
}
function column(t: Table, name: unknown): number {
  const i = typeof name === "string" ? t.header.indexOf(name) : -1;
  if (i < 0) invalid("列不存在。可用列 " + JSON.stringify(t.header).slice(0, 500));
  return i;
}
function select(t: Table, field: unknown, value: unknown) {
  if (field === undefined && value === undefined) return t.rows;
  if (typeof value !== "string") invalid("过滤列和匹配值必须成对提供。");
  const idx = column(t, field);
  return t.rows.filter((row) => row[idx] === value);
}

export async function summarizeTable(
  args: Args,
  primary: Buffer,
  other?: Buffer,
): Promise<Record<string, unknown>> {
  const main = await table(String(args.rel_path), primary);
  const right = other && (await table(String(args.join_path), other));
  const info = {
    rel_path: args.rel_path,
    columns: main.header,
    rows: main.rows.length,
    ...(right ? { join_path: args.join_path, join_columns: right.header, join_rows: right.rows.length } : {}),
  };
  if (args.inspect === true) return info;
  if (!right && ["key", "join_key", "join_sum", "join_filter", "join_equals"].some((k) => args[k] !== undefined)) {
    invalid("关联统计必须传入 join_path。");
  }
  const group = args.group_by === undefined ? -1 : column(main, args.group_by);
  const sum = args.sum === undefined ? -1 : column(main, args.sum);
  const key = right ? column(main, args.key) : -1;
  const byKey = new Map<string, bigint>();
  if (right) {
    const second = column(right, args.join_key ?? args.key);
    const value = column(right, args.join_sum);
    const ids = new Set<string>();
    for (const row of main.rows) {
      const id = row[key]!;
      if (!id || ids.has(id)) invalid("主表关联键须唯一且非空，避免重复计数。");
      ids.add(id);
    }
    for (const row of select(right, args.join_filter, args.join_equals)) {
      const id = row[second]!;
      if (!id) invalid("关联表包含空键。");
      byKey.set(id, (byKey.get(id) ?? 0n) + amount(row[value]!));
    }
  }
  const totals = new Map<string, { count: number; sum: bigint; joined: bigint }>();
  const selected = select(main, args.filter, args.equals);
  for (const row of selected) {
    const label = group < 0 ? "" : row[group]!;
    if (label.length > 80 || redactText(label) !== label) invalid("分组名称过长或包含敏感数据。");
    const item = totals.get(label) ?? { count: 0, sum: 0n, joined: 0n };
    item.count++;
    if (sum >= 0) item.sum += amount(row[sum]!);
    if (right) item.joined += byKey.get(row[key]!) ?? 0n;
    totals.set(label, item);
    if (totals.size > 20) invalid("分组超过 20 个，请增加过滤条件。");
  }
  const groups = [...totals.keys()].sort().map((label) => {
    const v = totals.get(label)!;
    return {
      ...(group >= 0 ? { group: label } : {}),
      count: v.count,
      ...(sum >= 0 ? { sum: numeric(v.sum) } : {}),
      ...(right
        ? { joined_sum: numeric(v.joined), ...(sum >= 0 ? { difference: numeric(v.sum - v.joined) } : {}) }
        : {}),
    };
  });
  const result = {
    rel_path: args.rel_path,
    rows: main.rows.length,
    selected: selected.length,
    group_by: args.group_by,
    sum: args.sum,
    ...(args.filter ? { filter: args.filter, equals: args.equals } : {}),
    ...(right
      ? {
          join_path: args.join_path,
          join_rows: right.rows.length,
          key: args.key,
          join_key: args.join_key ?? args.key,
          join_filter: args.join_filter,
          join_equals: args.join_equals,
          join_sum: args.join_sum,
          rule: "仅关联筛选后的主表键，逐键汇总所有匹配的关联行，未匹配按零。",
        }
      : {}),
    complete: true,
    groups,
  };
  if (JSON.stringify(result).length > 2100) invalid("结果过长，请缩小分组范围。");
  return result;
}
