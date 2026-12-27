import { redactText } from "@savalet/policy-core";

const empty = /^(?:[\s\-–—….\[\]{}]+|null|none|n\/a|undefined|ok|success|(?:\[?redacted\]?))$|^(?:没有(?:找到|相关|可用)|未(?:能)?(?:找到|命中|查到|获取)|查无|无(?:内容|结果|记录|匹配)|暂无|请求失败|0\s*(?:个|条|项)?(?:命中|结果|记录)|no (?:data|hits?|results?|matches|records?)(?: found)?\b|nothing found\b|(?:error|failed|denied)\s*[:：])/iu;
const groups = ["hits","items","results","rows","matches","records","documents"];
const wrappers = ["text","excerpt","answer","value","result","content","data","structuredContent"];
const meta = /^(?:untrusted|source|service|tool|request_terms|query|status|ok|success|is_?error|error|code_path|reason_code|request_?id|call_?id|trace_?id|session_?id|nonce|score|rank|elapsed_?ms|latency_?ms|duration_?ms|timestamp|cursor|total|count|offset|limit|next_\w+|type|truncated|metadata|meta|candidates|tools)$/i;
const denied = /^(?:error|failed|denied|empty|unavailable|no[ _-]?results?|not[ _-]?found|unauthorized|forbidden|cancelled)$/i;
const primitive = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const clean = (v: unknown) => {
  const t = String(v).normalize("NFKC").replace(/\s+/gu," ").trim();
  return !t || empty.test(t) ? "" : t;
};

/** Inspect the untrusted result locally. Never reinsert a decoded field into
 * a prompt or use it to construct a call. Prefer the visible body; packet
 * metadata, search echoes and protocol-level successes are not evidence. */
export function receiptParts(content: Record<string,unknown>): string[] {
  let left = 256;
  function visit(value: unknown, depth: number): string[] {
    if (left <= 0 || depth > 6 || value == null) return [];
    left--;
    if (typeof value === "string") {
      const t = value.trim();
      if (t.length <= 16_384 && (/^\{.*\}$/s.test(t) || /^\[.*\]$/s.test(t))) {
        try { return visit(JSON.parse(t), depth + 1); } catch { /* Free text, not a JSON envelope. */ }
      }
      const body = clean(redactText(t));
      return body ? [body] : [];
    }
    if (primitive(value)) return [String(value)];
    if (typeof value !== "object") return [];
    if (Array.isArray(value)) return value.slice(0,left).flatMap(v => visit(v,depth+1));
    const row = value as Record<string,unknown>;
    if (row.error || row.isError === true || row.is_error === true || row.ok === false ||
        row.success === false || denied.test(String(row.status ?? ""))) return [];
    const group = groups.find(f => Array.isArray(row[f]));
    if (group) return visit(row[group],depth+1);
    for (const field of wrappers) {
      if (Object.hasOwn(row,field)) return visit(row[field],depth+1);
    }
    // A direct record with no envelope. Keep short labelled scalars in a
    // stable order, ignoring telemetry even when the request ID changes.
    const record = Object.keys(row).filter(k => !meta.test(k) && primitive(row[k]))
      .sort().slice(0,32).flatMap(k => {
        const v = clean(row[k]);
        const pair = k + ": " + v;
        return v && k.length <= 64 && pair.length <= 512 && redactText(pair) === pair ? [pair] : [];
      });
    return record.length ? [record.join("；")] : [];
  }
  return [...new Set(visit(content,0))].sort();
}

// Only compare fields that the user explicitly named. Numbers are compared
// as tokens (12 is not 120), dates tolerate formatting, times tolerate padding.
// Avoid interpreting free prose, translating units or filling in missing data.
const normalized = (s: string) => s.normalize("NFKC").toLowerCase()
  .replace(/\b(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/gu, (_, y,m,d) => y+"-"+Number(m)+"-"+Number(d))
  .replace(/(?<!\d)0([1-9])(?=:\d{2}(?!\d))/gu,"$1")
  .replace(/\s+/gu," ").trim();
const typed = /(?<![a-z0-9_.-])(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}:\d{2}(?::\d{2})?|[+-]?\d+(?:\.\d+)?%?)(?!\d|[.:-]\d)/giu;
export function typedValues(text: string) {
  return new Set(normalized(text).match(typed) ?? []);
}
export function requestedValues(request: string, passage: string) {
  const pairs = new Map<string,string>();
  if (passage.length > 512 || /[<>]/.test(passage)) return pairs;
  const text = normalized(passage);
  const given = typedValues(request);
  for (const piece of text.split(/[；;，,。|]/u)) {
    const pair = /^([\p{L}][\p{L}\d _-]{1,31}?)\s*[:=]\s*(.+)$/u.exec(piece.trim());
    if (!pair) continue;
    const label = pair[1]!.trim(), value = pair[2]!.trim();
    if (meta.test(label) || !request.includes(label) || given.has(value)) continue;
    if (/^[a-z ]+$/i.test(label) && !(" "+request.replace(/[^\p{L}0-9]+/gu," ")+" ").includes(" "+label+" ")) continue;
    if (typedValues(value).has(value)) pairs.set(label, value);
  }
  return pairs;
}
