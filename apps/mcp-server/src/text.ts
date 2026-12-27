/** Budgets and cursors use UTF-16 offsets. Do not split a code point at the boundary. */
export function textPrefix(value: string, budget: number): string {
  if (budget >= value.length) return value;
  if (budget <= 0) return "";
  const last = value.charCodeAt(budget - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? budget - 1 : budget);
}

/** Some clients reject isolated surrogate escapes, including inside a JSON text result. */
export function protocolJson(payload: unknown): string {
  return JSON.stringify(payload, (_key, value) =>
    typeof value === "string" ? value.toWellFormed() : value);
}
