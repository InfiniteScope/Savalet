import { ventOnly, withoutEmphasis } from "./preference-emphasis.ts";

// Only a bounded comparison view. Never write this text back to a message,
// profile, citation or log. An exclamation inside a title is still data.
const quoted = /[“”「」『』‘"«»《》]|(?:^|\s)['’][^'’]+['’](?:[ ,.!?]|$)/u;
const aside = /^(?:真他妈的?烦|唉|哎呀|天啊|天哪|见鬼|this is (?:so |really )?(?:frustrating|annoying)|ugh|oh no|for (?:god|fuck)['’]s sake|(?:\p{Extended_Pictographic}\uFE0F?){1,4})$/iu;
const exclamation = (s: string) => aside.test(s) || ventOnly(s);

export function matchingQuery(query: string) {
  if (query.length > 1200 || quoted.test(query)) return query;
  let text = withoutEmphasis(query);
  const before = /^([^,，。.!！?？;；\n]{1,36})[,，。.!！?？;；]+\s*/u.exec(text);
  if (before && exclamation(before[1]!.trim())) text = text.slice(before[0].length);
  const after = /[。.!！?？]+\s*([^,，。.!！?？;；\n]{1,36})[。.!！]*$/u.exec(text);
  if (after && exclamation(after[1]!.trim())) text = text.slice(0, after.index + 1);
  if (query.startsWith(text) && /^(?:我(?:们)?(?:昨天|上周|上次|刚才|刚刚)|i (?:just|already) )/iu.test(text)) return query;
  // Do not interpret "他妈的行李" as the speaker's luggage. Remove only
  // unambiguous emphatic modifiers, without changing the requested object.
  return text.replace(/(?:他妈的?|tmd?)(?=别|不|未|没|无需|无法)/giu, "")
    .replace(/(?:这?该死的|特么的?)(?=\p{Script=Han})/gu, "")
    .replace(/\b(the|a|an|my) goddamn (?=[a-z])/giu, "$1 ");
}

// A standalone complaint supplies no method. A separate sentence with
// a requested choice or an exception must still be checked on its own.
export function ventingPreference(text: string) {
  const value = matchingQuery(text).trim();
  return ventOnly(value) ||
    /^(?:我(?:真的?|很|特别|最)?烦[^,，。.!！?？;；\n]{2,40}了|为什么(?:又)?(?:我还?要|要我)[^,，。.!！?？;；\n]{2,48})[。.!！?？]*$/u.test(value);
}

// A complaint about doing something does not commission that task. A
// separate request in the next clause must keep its own subject and verb.
export function requestedText(query: string) {
  if (quoted.test(query)) {
    return query.replace(/((?:翻译|转述|改写|引用|他说|她说|\b(?:translate|quote|rewrite|(?:he|she|they) said))\s*[:：]?\s*)[“「"‘'][^”」"’'\n]{1,480}[”」"’']/giu, "$1 ");
  }
  return query.replace(/[^，,。.!！?？;；\n]+/gu, clause => {
    const text = clause.trim();
    if (!text) return clause;
    // A deferred noun phrase is not another commission. Keep the raw
    // clause in taskQuery's context so exceptions still apply.
    if (/(?:晚些(?:时候)?|稍后|回头|改天)再(?:做|处理|写|说|看)[吧了]?$/u.test(text)) return " ";
    if (/^(?:请你?|你|先)?别(?!人|的|处|名|说|提)/u.test(text)) return clause.replace("别", "不要");
    if (/请|麻烦|帮我|给我|替我|能否|能不能|\b(?:please|can you|could you|help me|i need)\b/iu.test(text)) return clause;
    if (ventOnly(text) || /^(?:我|老子)?(?:真|真的|实在|他妈的?|太|最){0,3}(?:不想|讨厌|受够了|厌烦|烦死).+|(?:真|太|好|就)(?:他妈的?)?(?:烦|累|头疼|难受|崩溃)(?:死我?|透|极)?了?$|(?:累|烦|气)死我?了$|^(?:i (?:really )?(?:hate|can['’]t stand|do not want to|don['’]t want to)|i(?:['’]m| am) (?:so )?(?:sick|tired) of)\b/iu.test(text)) return " ";
    return clause;
  });
}
