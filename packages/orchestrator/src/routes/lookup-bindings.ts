import { createHash } from "node:crypto";
import { redactText } from "@savalet/policy-core";
import { typedValues } from "./lookup-receipt.ts";

// Contiguous user identifiers, not filenames, links, timestamps or decimals.
// Never serialize a query, an ID, an argument or a quotation in the binding.
const mixed = /(?<![a-z0-9_.@/\\-])(?=[a-z0-9_-]{3,32}(?![a-z0-9_-]))(?=[a-z0-9_-]*[a-z])(?=[a-z0-9_-]*\d)[a-z0-9]+(?:[-_][a-z0-9]+)*(?![a-z0-9_@/\\-]|\.[a-z0-9])/giu;
const tokens = (s: string) => s.match(mixed) ?? [];
const digest = (s: string) => createHash("sha256").update(s).digest("hex");

/** Per turn. A request position annotates what was looked up, not what
 * the source confirmed. Ambiguous or transformed queries have no position. */
export class LookupBindings {
  private readonly inputs = new Map<string, number>();
  private readonly facts = new Map<string, Map<number, string | undefined>>();
  private used = false;

  constructor(message: string) {
    if (message.length > 16_384 || message.includes("```")) return;
    const ids = new Set(tokens(message));
    if (ids.size < 2 || ids.size > 64 || [...ids].join("\n") !== [...new Set(tokens(redactText(message)))].join("\n")) return;
    // Near-identical identifiers with different casing cannot safely share
    // an answer check or a positional annotation.
    if (new Set([...ids].map(id => id.toLowerCase())).size !== ids.size) return;
    for (const id of ids) this.inputs.set(id, this.inputs.size + 1);
  }

  position(args: Record<string, unknown>) {
    if (!this.inputs.size) return;
    let pos: number | undefined;
    for (const [name, value] of Object.entries(args)) {
      if (typeof value !== "string" || value.length > 512 ||
          /^(?:service|tool|cursor|offset|token|secret|password|key|url|path|authorization|request_id|trace_id)$/i.test(name)) continue;
      for (const id of tokens(value)) {
        const index = this.inputs.get(id);
        if (!index) continue;
        if (pos && pos !== index) return;
        pos = index;
      }
    }
    if (pos) this.used = true;
    return pos;
  }

  hint() {
    return this.used ? "query_ref 按用户原话中字母与数字混合编号的首次出现顺序从 1 编号，只标记查的是哪一项。逐项对应回执，若返回内容与查询对象不符，请说明。" : "";
  }

  // Only explicitly requested, typed fields in a complete, short result.
  // A conflicting receipt invalidates that pair, even across services.
  note(pos: number, passage: string, fields: ReadonlyMap<string, string>) {
    if (!fields.size || tokens(passage).some(id => this.inputs.has(id) && this.inputs.get(id) !== pos)) return;
    for (const [label, value] of fields) {
      const k = digest(label), v = digest(value);
      let group = this.facts.get(k);
      if (!group) this.facts.set(k, group = new Map());
      group.set(pos, group.has(pos) && group.get(pos) !== v ? undefined : v);
    }
  }

  // A single clause containing one named subject and another subject's
  // value is suspect. Do not try to read unlabeled prose, ranges or formulas.
  check(answer: string): "swapped" | "missing" | undefined {
    if (!this.facts.size) return;
    const groups = [...this.facts.values()].filter(g => g.size >= 2 && ![...g.values()].includes(undefined));
    if (!groups.length) return;
    const included = new Set([...typedValues(answer)].map(digest));
    for (const clause of answer.split(/[\r\n；;。]+/u)) {
      const positions = new Set(tokens(clause).map(id => this.inputs.get(id)).filter(Boolean));
      if (positions.size !== 1) continue;
      const pos = [...positions][0]!;
      const values = new Set([...typedValues(clause)].map(digest));
      if (!values.size) continue;
      for (const group of groups) {
        const expected = group.get(pos);
        if (expected && !values.has(expected) && [...group.values()].some(v => v && values.has(v))) return "swapped";
      }
    }
    if (groups.some(g => [...g.values()].some(v => v && !included.has(v)))) return "missing";
  }
}
