import { uniqueSpelling } from "@savalet/contracts";

/** Local ranking only. This neither grants access nor returns plugin text to a model. */
export interface ToolLabel { name: string; description: string }
export interface ToolMatch { name: string; score: number; exact: boolean }

function normalize(value: string) {
  return value.normalize("NFKC").toLowerCase();
}

// Segment technical IDs and natural language differently. Overlapping Han/Kana
// pairs work even when a compound in the request is segmented differently.
function words(text: string) {
  const result = new Set<string>();
  const segmented = normalize(text.replace(/([a-z])([A-Z])/g, "$1 $2"))
    .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)/gu, " $1 ");
  for (const [part] of segmented.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(part)) {
      const chars = [...part];
      for (let i = 1; i < chars.length; i++) result.add(chars[i-1]! + chars[i]!);
    } else if (part.length > 1 && part.length <= 96) {
      result.add(part);
      if (/^[a-z]{4,}s$/.test(part) && !part.endsWith("ss")) result.add(part.slice(0, -1));
    }
  }
  return result;
}

function indexedQuery(text: string) {
  const query = normalize(text);
  const names = new Set(query.match(/[a-z0-9]+(?:[-_.]+[a-z0-9]+)*/g));
  return { terms: words(text), names, query };
}

/** Per-turn inverted index. A repeated keyword in a description has one vote.
 * Names are local identifiers; callers must filter grants before indexing. */
export class ToolIndex {
  private readonly labels: { name: string; id: string }[];
  private readonly postings = new Map<string, { i: number; weight: number }[]>();
  private readonly prefixes = new Map<string, string[]>();

  constructor(entries: readonly ToolLabel[]) {
    this.labels = entries.map(({ name, description }, i) => {
      const terms = words(description.slice(0, 768));
      const keys = words(name);
      for (const key of keys) terms.add(key);
      for (const term of terms) {
        let list = this.postings.get(term);
        if (!list) {
          this.postings.set(term, list = []);
          if (/^[a-z]{5,33}$/.test(term)) {
            const prefix = term.slice(0, 3);
            let bucket = this.prefixes.get(prefix);
            if (!bucket) this.prefixes.set(prefix, bucket = []);
            bucket.push(term);
          }
        }
        list.push({ i, weight: keys.has(term) ? 2 : 1 });
      }
      return { name, id: normalize(name) };
    });
  }

  rank(text: string, mode: "request" | "clue" = "request", affinity?: ReadonlyMap<string, number>,
      preserveLead = false): ToolMatch[] {
    const { terms, names, query } = indexedQuery(text);
    const n = this.labels.length;
    const scores = new Float64Array(n);
    // Fuzzy terms only affect the shortlist. Never turn an observation or a
    // guessed ID into an explicit selection, or displace a literal spelling.
    const credited = new Set(terms);
    for (const term of terms) {
      const alternative = mode === "request" && names.has(term) && !this.postings.has(term)
        ? uniqueSpelling(term, this.prefixes.get(term.slice(0, 3)) ?? []) : undefined;
      if (alternative && credited.has(alternative)) continue;
      if (alternative) credited.add(alternative);
      const list = this.postings.get(alternative ?? term);
      if (!list) continue;
      const rarity = Math.log1p((n - list.length + 0.5) / (list.length + 0.5));
      // Observations may suggest subjects, never a tool identifier. Use
      // distinctive description words only, without the name boost.
      if (mode === "clue" && list.length > Math.max(1, n / 6)) continue;
      for (const { i, weight } of list) {
        if (mode === "clue" && weight !== 1) continue;
        scores[i] = scores[i]! + rarity * weight * (alternative ? 0.6 : 1);
      }
    }
    // A span projected from a reformulated query can omit a qualifier.
    // Keep a distinctive lexical lead (stronger than a single description
    // token), using the projected meaning to fill the rest of the page.
    const scale = Math.log1p(n);
    const peak = preserveLead && affinity?.size ? scores.reduce((max, value) => Math.max(max, value), 0) : 0;
    const leader = peak >= scale && scores.indexOf(peak) === scores.lastIndexOf(peak) ? scores.indexOf(peak) : -1;
    return this.labels.map(({ name, id }, i) => {
      const exact = mode === "request" && (/^[a-z0-9._-]+$/.test(id) ? names.has(id) : !!id && query.includes(id));
      // A strong meaning match can outweigh a rare description word, but
      // not a rare identifier (which receives a double weight above).
      // Explicit tool IDs remain the first sort key regardless of the model.
      const semantic = i === leader ? 1 : (mode === "request" && affinity?.get(name) || 0);
      return { name, exact, score: scores[i]! + semantic * 1.5 * scale };
    }).sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score);
  }
}

export function rankTools(query: string, entries: readonly ToolLabel[]): ToolMatch[] {
  return new ToolIndex(entries).rank(query);
}
