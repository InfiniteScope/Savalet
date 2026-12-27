/** Small, deterministic typo recovery. Callers provide a caller-visible
 * vocabulary, never a database-wide word list. Do not correct identifiers. */
export function oneEdit(a: string, b: string) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) {
    return a.slice(i + Number(a.length > b.length)) === b.slice(i + Number(b.length > a.length));
  }
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

export function uniqueSpelling(term: string, candidates: Iterable<string>) {
  if (!/^[a-z]{6,32}$/.test(term)) return;
  let correction: string | undefined;
  for (const word of candidates) {
    if (term === word) return;
    if (word === correction || !word.startsWith(term.slice(0, 3)) ||
        !/^[a-z]{5,33}$/.test(word) || !oneEdit(term, word)) continue;
    if (correction) return;
    correction = word;
  }
  return correction;
}

/** Keep the offline and online FTS short-English fallback in sync. */
export function numberVariant(term: string) {
  if (term.length < 4 || /(?:ss|us|is)$/.test(term) || term === "species" || term === "series") return;
  if (/(?:x|sh|ch)$/.test(term)) return term + "es";
  if (term.length >= 6 && /(?:x|sh|ch)es$/.test(term)) return term.slice(0, -2);
  if (term.length >= 5 && term.endsWith("ies")) return term.slice(0, -3) + "y";
  if (term.endsWith("s")) return term.length >= 5 ? term.slice(0, -1) : undefined;
  if (/[^aeiou]y$/.test(term)) return term.slice(0, -1) + "ies";
  return term + "s";
}
