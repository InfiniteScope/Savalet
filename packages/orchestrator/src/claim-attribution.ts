import type { Evidence } from "@savalet/contracts";

// Only use sentences from passages the model actually cited, after the
// caller checked *all* records under each ID. Keep punctuation, minus signs,
// qualifiers and case. A matched substring can occur inside a negation.
function canonical(text: string) {
  return text.normalize("NFC").trim().replace(/^(?:[-*+]\s+|\d+[.)、]\s+)/u, "")
    .replace(/\*\*/g, "").replace(/\s+/gu, " ").replace(/[。.!！;；]+$/u, "").trim();
}

function sentences(text: string) {
  return text.split(/[。！;；\n]|[.!](?=\s|$)|(?<=[?？])/u).map(canonical).filter(Boolean);
}

// The same subject and predicate with a different literal is worth a
// second look. A date, ordinal, or shared unit alone is not a match.
function frame(sentence: string) {
  if (/[?？]|\d,\d/u.test(sentence)) return "";
  const template = sentence.replace(/[+-]?\d+(?:\.\d+)?/gu, "#");
  return template !== sentence && (template.match(/\p{L}/gu)?.length ?? 0) >= 4 ? template : "";
}

// Equivalent decimal precision is not a contradiction. Do not parse
// identifiers, currencies, or potentially large values into JS numbers.
function decimalForm(sentence: string) {
  return sentence.replace(/(\d+)\.(\d+)/g, (_,whole:string,fraction:string) => {
    const significant = fraction.replace(/0+$/,"");
    return significant ? whole + "." + significant : whole;
  });
}

function words(text: string) {
  return text.toLowerCase().matchAll(/(?=(\p{Script=Han}{2}))|(?:(?!\p{Script=Han})[\p{L}\p{N}_-]){2,}/gu);
}

function passage(hit: Evidence) {
  const text = hit.text.normalize("NFC").replace(/[ \t]+/gu," ");
  const exact = new Set(sentences(text));
  return {
    text, exact, skeletons: new Set([...exact].map(frame).filter(Boolean)),
    decimals: new Set([...exact].map(decimalForm)),
    terms: new Set(Array.from(words(text), m => m[1] ?? m[0])),
  };
}

const cluster = /\[ev_[\w-]+\](?:[ \t]*(?:[,，、][ \t]*)?\[ev_[\w-]+\])*/gu;
const marked = /\[ev_[\w-]+\]/u;

/**
 * A conservative, local attribution pass. Exact matches may repair swapped
 * markers, not claims. Do not guess an attribution from similarity scores.
 * Keep complementary sources and ambiguous paraphrases for human review.
 */
export function alignCitations(text:string, cited: ReadonlyMap<string,Evidence>) {
  if (!marked.test(text) || !cited.size) return;
  const sources = new Map([...cited].map(([id, hit]) => [id, passage(hit)]));
  const exact = new Map<string,string | null>();
  for (const [id, source] of sources) {
    for (const sentence of source.exact) exact.set(sentence, exact.has(sentence) ? null : id);
  }
  const removed = new Set<string>();
  let corrected = false, pending = false, fence = "";
  const lines = text.split("\n").map(line => {
    const marker = line.trimStart().match(/^(?:\x60{3}|~~~)/u)?.[0];
    if (marker && (!fence || marker === fence)) { fence = fence ? "" : marker; return line; }
    if (fence || !marked.test(line) || /^\s*>/.test(line)) return line;
    let cursor = 0;
    return line.replace(cluster, (raw, index:number) => {
      const before = line.slice(cursor,index);
      cursor = index + raw.length;
      if (before.includes("\x60") || line[cursor] === "(" || /\[unverified-evidence\]/.test(before)) return raw;
      const ids = raw.match(/ev_[\w-]+/gu) as string[];
      if (!ids.every(id=>sources.has(id))) return raw;
      const clauses = sentences(before);
      const claim = clauses.at(-1);
      if (!claim || /[?？]/.test(claim)) return raw;
      let keep = [...new Set(ids)];
      // A paragraph-level reference may support an earlier sentence.
      const full = clauses.length === 1 && claim.length >= 6 && (claim.match(/\p{L}/gu)?.length ?? 0) >= 4;
      const match = full ? exact.get(claim) : undefined;
      const supported = keep.some(id => sources.get(id)!.exact.has(claim));
      const shape = frame(claim);
      const single = keep.length === 1 ? sources.get(keep[0]!) : undefined;
      const contradiction = single && shape && single.skeletons.has(shape) && !single.decimals.has(decimalForm(claim));
      const quote = claim.match(/(?:原文(?:为|是|写着|写道)?|原句(?:为|是)?|\b(?:verbatim|reads?|states?|says?))\s*[:：]?\s*["“「]([^"”」\n]{6,})["”」]/iu)?.[1];
      const missingQuote = quote && !/(?:…|\.\.\.)/.test(quote) && !keep.some(id=>sources.get(id)!.text.includes(quote));
      const overlaps = (id:string) => {
        const source = sources.get(id)!;
        for (const m of words(claim)) if (source.terms.has(m[1] ?? m[0])) return true;
        return false;
      };
      if (!supported && match && single && !contradiction && !missingQuote) {
        keep = [match];
      } else if (contradiction || missingQuote) {
        // No reliable replacement. Do not turn a conflicting citation into
        // apparent support, or throw away independent parts of the answer.
        pending = true;
        keep = [];
      } else if (full && supported && keep.length > 1) {
        keep = keep.filter(id=>sources.get(id)!.exact.has(claim) || overlaps(id));
      }
      if (ids.length === keep.length && ids.every((id,i)=>id === keep[i])) return raw;
      for (const id of ids) if (!keep.includes(id)) removed.add(id);
      if (!keep.length) return "[unverified-evidence]";
      corrected = true;
      return keep.map(id=>"[" + id + "]").join("");
    });
  });
  return {text:lines.join("\n"),removed,corrected,pending};
}
