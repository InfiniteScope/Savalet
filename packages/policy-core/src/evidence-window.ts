import type { Evidence } from "@savalet/contracts";

const STOP_WORDS = new Set(
  "the a an of in on for to with and or is are do does did how what why when where which can could would should about me please find tell explain show".split(" "),
);

export function topicTokens(text: string): Set<string> {
  const terms = text.normalize("NFKC").toLowerCase()
    .replace(/(关于|请问|帮我|什么是|是什么|有哪些|怎么|如何|为什么|一下|的|了)/g, " ")
    .replace(/\p{Script=Han}+/gu, " $& ")
    .match(/[\p{L}\p{N}]+/gu) ?? [];
  const tokens = new Set<string>();
  for (const term of terms) {
    if (/^\p{Script=Han}/u.test(term)) {
      let previous = "";
      for (const char of term) {
        if (previous) tokens.add(previous + char);
        previous = char;
      }
    } else if (term.length > 1 && !STOP_WORDS.has(term) && !/^\d+$/.test(term)) {
      tokens.add(term);
    }
  }
  return tokens;
}

export const MAX_PROMPT_EVIDENCE_CHARS = 3200;
const BEFORE = "[相邻前文]\n";
const AFTER = "\n[相邻后文]\n";

function slice(text: string, start: number, end: number): string {
  // JS offsets are UTF-16 code units. Never return half a surrogate pair.
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
  if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return text.slice(start, end);
}

/** Select a contiguous excerpt from already redacted text. The caller can
 * distinguish a missing prefix from a tail cut when computing a read cursor. */
export function focusExcerpt(text: string, query: string, limit: number) {
  if (limit <= 2) return { text: slice(text, 0, Math.max(0, limit)), start: 0 };
  if (text.length <= limit) return { text, start: 0 };
  const q = query.trim().slice(0, 500).normalize("NFKC").toLowerCase();
  const identifiers = q.match(/[a-z0-9]+(?:[_.-][a-z0-9]+)+|[\p{Script=Han}]{3,}|\b\d{2,}\b/gu) ?? [];
  const terms = [...new Set([...identifiers, ...topicTokens(q)])].slice(0, 64);
  // Preserve UTF-16 offsets for the single character whose default lowercase
  // expands into two code points. All scoring still uses the selected text.
  const lower = text.replaceAll("İ", "i").toLowerCase();
  const starts = new Set([0, text.length - limit + 1]);
  // Score full identifiers against the original boundaries. A window ending
  // halfway through "AB-120" must not turn that token into a match for AB-12.
  const exact = new Map<string, number>();
  for (const key of new Set(identifiers.filter(t => /^[a-z0-9]/.test(t)).slice(0, 12))) {
    for (let i = lower.indexOf(key); i !== -1; i = lower.indexOf(key, i + 1)) {
      const j = i + key.length;
      if (/[\w-]/.test((lower[i - 1] ?? "") + (lower[j] ?? "")) ||
        (lower[j] === "." && /\d/.test(lower[j + 1] ?? ""))) continue;
      exact.set(key, i);
      break;
    }
  }
  // 只对超长正文做局部选择。相邻窗口互相覆盖，罕见标识符即使在末尾也能参与。
  const step = Math.max(Math.floor(limit / 4), Math.ceil(text.length / 48));
  for (let offset = step; offset < text.length - limit; offset += step) starts.add(offset);
  for (const key of [q, ...terms.slice(0, 12)]) {
    if (key.length < 2) continue;
    const match = exact.get(key) ?? lower.indexOf(key);
    if (match >= 0) starts.add(Math.max(0, Math.min(text.length - limit + 1, match - Math.floor(limit / 2))));
  }

  let best = -1;
  let result = { text: "", start: 0 };
  for (const start of starts) {
    const width = limit - Number(start > 0);
    const end = start + width < text.length ? start + width - 1 : text.length;
    const body = slice(text, start, end);
    const part = body.toLowerCase();
    let score = terms.reduce((sum, token) => sum + Number(part.includes(token)), 0)
      + (q.length >= 2 && part.includes(q) ? terms.length + 1 : 0);
    for (const [id, pos] of exact) if (pos >= start && pos + id.length <= end) score += 2;
    if (score > best) {
      best = score;
      result = { text: (start ? "…" : "") + body + (end < text.length ? "…" : ""), start };
    }
  }
  return result;
}

export function createEvidenceWindows(redactText: (text: string, options?: { preserve_line_breaks: boolean }) => string) {
  function redactedParts(evidence: Evidence): [string, string, string] {
    const before = typeof evidence.context_before === "string" ? evidence.context_before.trim() : "";
    const core = typeof evidence.text === "string" ? evidence.text : "";
    const after = typeof evidence.context_after === "string" ? evidence.context_after.trim() : "";
    if (!before && !after) return ["", redactText(core, { preserve_line_breaks: true }), ""];
    // 先整体脱敏，再按原行数拆回三段。密钥可能跨过相邻块与命中段的边界。
    const raw = [before, core, after].join("\n");
    const clean = redactText(raw, { preserve_line_breaks: true });
    if (clean === raw) return [before, core, after];
    const lines = clean.split("\n");
    const left = before.split("\n").length;
    const right = left + core.split("\n").length;
    return [
      lines.slice(0, left).join("\n").trim(),
      lines.slice(left, right).join("\n"),
      lines.slice(right).join("\n").trim(),
    ];
  }

  /** A neighbor that has its own citation should only be shown under that ID.
   * Redact the joined window before removing anything at a chunk boundary. */
  function distinctEvidenceWindows(hits: Evidence[]): Evidence[] {
    if (hits.length < 2) return hits;
    return hits.map(hit => {
      if ((!hit.context_before && !hit.context_after) || !hit.content_version) return hit;
      const [before, core, after] = redactedParts(hit);
      const siblings = hits.filter(other => other !== hit && other.doc_id === hit.doc_id &&
        other.content_version === hit.content_version && other.visibility === hit.visibility &&
        other.locator.workspace_id === hit.locator.workspace_id && other.locator.path === hit.locator.path);
      const omitBefore = before && hit.context_start_line && siblings.some(other =>
        other.locator.start_line === hit.context_start_line && other.text.trim() === before);
      const omitAfter = after && hit.context_end_line && siblings.some(other =>
        other.locator.end_line === hit.context_end_line && other.text.trim() === after);
      if (!omitBefore && !omitAfter) return hit;
      return {
        ...hit, text: core,
        context_before: omitBefore ? undefined : before, context_after: omitAfter ? undefined : after,
        context_start_line: omitBefore ? (hit.locator.start_line ?? undefined) : hit.context_start_line,
        context_end_line: omitAfter ? (hit.locator.end_line ?? undefined) : hit.context_end_line,
      };
    });
  }

  /** 命中段先占预算，剩余空间再给最靠近它的前后文。 */
  function evidenceWindow(evidence: Evidence, query: string, limit = MAX_PROMPT_EVIDENCE_CHARS) {
    const [before, core, after] = redactedParts(evidence);
    const { text: anchor, start } = focusExcerpt(core, query, limit);
    const budget = limit - anchor.length;
    const left = before ? BEFORE.length + before.length + 1 : 0;
    const right = after ? AFTER.length + after.length : 0;
    const leftBudget = Math.min(left, Math.max(Math.floor(budget / 2), budget - right));
    const rightBudget = Math.min(right, budget - leftBudget);
    const prefix = leftBudget === left ? before : leftBudget > BEFORE.length + 2
      ? "…" + slice(before, before.length - (leftBudget - BEFORE.length - 2), before.length)
      : "";
    const suffix = rightBudget === right ? after : rightBudget > AFTER.length + 1
      ? slice(after, 0, rightBudget - AFTER.length - 1) + "…"
      : "";
    return {
      text: (prefix ? BEFORE + prefix + "\n" : "") + anchor + (suffix ? AFTER + suffix : ""),
      hasBefore: Boolean(prefix),
      hasAfter: Boolean(suffix),
      truncated: anchor !== core || prefix !== before || suffix !== after,
      coreTruncated: anchor !== core,
      // Never skip a hidden prefix. Otherwise re-read the incomplete line.
      resumeLineOffset: start === 0 && anchor !== core ? anchor.split("\n").length - 1 : 0,
    };
  }
  return { distinctEvidenceWindows, evidenceWindow, redactedParts };
}
