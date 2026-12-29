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
  private labels = false;
  private readonly checked = new Set<number>();
  private readonly received = new Set<number>();

  constructor(message: string) {
    if (message.length > 16_384 || message.includes("```")) return;
    const ids = new Set(tokens(message));
    // Independently quoted names are useful for records without an ID.
    // Do not guess which free-text nouns are intended as subjects.
    if (!ids.size && redactText(message) === message) {
      const names = [...new Set(Array.from(message.matchAll(/“([^”\n]{2,64})”|「([^」\n]{2,64})」|《([^》\n]{2,64})》|"([^"\n]{2,64})"/gu),
        m => (m[1] ?? m[2] ?? m[3] ?? m[4]!).trim().toLowerCase()))];
      if (names.length < 2 || names.length > 32 || names.some(name =>
        !/^[\p{L}\p{M}\p{N} ·-]{2,64}$/u.test(name) || names.some(n => name !== n && n.includes(name)))) return;
      this.labels = true;
      for (const name of names) this.inputs.set(name, this.inputs.size + 1);
      return;
    }
    if (ids.size < 2 || ids.size > 64 || [...ids].join("\n") !== [...new Set(tokens(redactText(message)))].join("\n")) return;
    // Near-identical identifiers with different casing cannot safely share
    // an answer check or a positional annotation.
    if (new Set([...ids].map(id => id.toLowerCase())).size !== ids.size) return;
    for (const id of ids) this.inputs.set(id, this.inputs.size + 1);
  }

  private mentions(text: string) {
    if (!this.labels) return tokens(text);
    const words = text.toLowerCase();
    return [...this.inputs.keys()].filter(name => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(name)
      ? words.includes(name) : new RegExp("(?<![\\p{L}\\d])" + name + "(?![\\p{L}\\d])","u").test(words));
  }

  private references(args: Record<string, unknown>) {
    const refs = new Set<number>();
    if (!this.inputs.size) return refs;
    for (const [name, value] of Object.entries(args)) {
      if (/^(?:service|tool|cursor|offset|token|secret|password|key|url|path|authorization|request_id|trace_id)$/i.test(name)) continue;
      const terms = Array.isArray(value) && /^(?:ids|queries|references|keys)$/i.test(name) ? value.slice(0,64) : [value];
      for (const term of terms) {
        if (typeof term !== "string" || term.length > 512) continue;
        for (const id of this.mentions(term)) {
          const index = this.inputs.get(id);
          if (index) refs.add(index);
        }
      }
    }
    return refs;
  }

  position(args: Record<string, unknown>) {
    const refs = this.references(args);
    if (refs.size !== 1) return;
    this.used = true;
    return refs.values().next().value;
  }

  /** A batch request covers several inputs, but does not prove that it
   * returned one answer per input. Do not count an ID merely mentioned by
   * an unrelated tool as a requested read. */
  record(args: Record<string, unknown>, passages: string[]) {
    const refs = this.references(args);
    if (!refs.size) return;
    const named = new Set(passages.flatMap(p => this.mentions(p).map(id => this.inputs.get(id)).filter(Boolean)));
    for (const pos of refs) {
      this.checked.add(pos);
      if (passages.length && (named.has(pos) || (!named.size && refs.size === 1))) this.received.add(pos);
    }
  }

  get size() { return this.inputs.size; }
  get started() { return this.checked.size > 0; }
  get pending() { return [...this.inputs.values()].filter(p => !this.checked.has(p)); }

  // A local search can return several requested subjects in one result,
  // without a one-to-one tool argument. Check for dropped labels only when
  // the answer actually enumerates by those labels, not by position.
  omitted(answer: string, passages: Iterable<string>) {
    if (this.inputs.size < 2) return [];
    const names = (s:string) => this.mentions(s).map(name=>name.toLowerCase());
    const named = new Set(names(answer.replace(/\[ev_[\w-]+\]/g,"")));
    const missing = [...this.inputs].filter(([name])=>!named.has(name.toLowerCase()));
    if (!missing.length || missing.length === this.inputs.size) return [];
    const found = new Set<string>(), wanted = new Set(missing.map(([name])=>name.toLowerCase()));
    for (const passage of passages) {
      for (const name of names(passage)) if (wanted.has(name)) found.add(name);
      if (found.size === wanted.size) break;
    }
    return missing.filter(([name])=>found.has(name.toLowerCase())).map(([,pos])=>pos);
  }

  coverage() {
    if (!this.size) return "";
    const unchecked = this.pending;
    const unverified = [...this.checked].filter(p => !this.received.has(p));
    return [
      "按原问题中" + (this.labels ? "引号内名称" : "编号") + "首次出现顺序核对 " + this.size + " 项。",
      unchecked.length && "尚无读取记录的序号 " + unchecked.join("、") + "。",
      unverified.length && "已查但缺少独立回执的序号 " + unverified.join("、") + "。",
      "按原始对象逐项对应结果。目录和空回执不能证明结论，缺项请说明，不重做已核实的项。",
    ].filter(Boolean).join("");
  }

  hint() {
    if (!this.used) return "";
    const label = this.labels ? "引号内名称" : "字母与数字混合编号";
    return "query_ref 按用户原话中" + label + "首次出现顺序从 1 编号，只标记查的是哪一项。逐项对应回执，若返回内容与查询对象不符，请说明。";
  }

  // Only explicitly requested, typed fields in a complete, short result.
  // A conflicting receipt invalidates that pair, even across services.
  note(pos: number, passage: string, fields: ReadonlyMap<string, string>) {
    if (!fields.size || this.mentions(passage).some(id => this.inputs.has(id) && this.inputs.get(id) !== pos)) return;
    for (const [label, value] of fields) {
      const k = digest(label), v = digest(value);
      let group = this.facts.get(k);
      if (!group) this.facts.set(k, group = new Map());
      group.set(pos, group.has(pos) && group.get(pos) !== v ? undefined : v);
    }
  }

  noteCode(pos: number, passage: string, value: string) {
    this.note(pos, passage, new Map([["#identifier", value.toLowerCase()]]));
  }

  // A single clause containing one named subject and another subject's
  // value is suspect. Do not try to read unlabeled prose, ranges or formulas.
  check(answer: string): "swapped" | "missing" | undefined {
    if (!this.facts.size) return;
    const groups = [...this.facts.values()].filter(g => g.size >= 2 && ![...g.values()].includes(undefined));
    if (!groups.length) return;
    const valuesOf = (s: string) => new Set([...typedValues(s), ...tokens(s).map(id => id.toLowerCase())].map(digest));
    const included = valuesOf(answer);
    for (const clause of answer.split(/[\r\n；;。，]+|,(?!\d)/u)) {
      const positions = new Set(this.mentions(clause).map(id => this.inputs.get(id)).filter(Boolean));
      if (positions.size !== 1) continue;
      const pos = [...positions][0]!;
      const values = valuesOf(clause);
      if (!values.size) continue;
      for (const group of groups) {
        const expected = group.get(pos);
        if (expected && !values.has(expected) && [...group.values()].some(v => v && values.has(v))) return "swapped";
      }
    }
    if (groups.some(g => [...g.values()].some(v => v && !included.has(v)))) return "missing";
  }
}
