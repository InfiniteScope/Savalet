// A parsing view only. The original speaker, consent, safety and proof
// checks still apply. Do not edit quoted text or guess what an insult meant.
const interjection = /^(?:我?[靠操艹草]|卧槽|(?:他|你)?妈的|真(?:是)?服了|真烦|烦死(?:我)?了|气死(?:我)?了|受够了|damn(?: it)?|fuck(?:ing hell)?|shit|what the hell(?: is going on)?)$/iu;

export function withoutEmphasis(text: string): string {
  if (!text || /[“”「」『』‘"«»]|(?:^|\s)['’][^'’]+['’](?:[ ,.!?]|$)/u.test(text)) return text;
  // Only discard an entire, isolated exclamation. "靠右", "我妈的习惯"
  // and an ordinary noun called 草 are not sentence particles.
  let value = text.trim();
  const head = /^([^，,。！!？?；;.\n]{1,32})[，,。！!？?；;.]+\s*/u.exec(value);
  if (head && interjection.test(head[1]!.trim())) value = value.slice(head[0].length);
  const tail = /[，,。！!；;.] *([^，,。！!？?；;.\n]{1,32})[。！!.]*$/u.exec(value);
  if (tail && interjection.test(tail[1]!.trim())) value = value.slice(0, tail.index);
  // Preserve both sides of a negation or frequency marker. An adverb
  // can interrupt "don't use" or "我习惯" without changing the choice.
  const parsed = value
    .replace(/(?<=我|别|不|要|再|都|时|以后|今后|总是|一直|通常) *(?:他妈的?|tmd?|fucking) *(?=\p{Script=Han})/giu, "")
    .replace(/(\b(?:I|do|not|don['’]t|never|always|usually|please|stop|just|can['’]t|won['’]t|would|should|to) )fucking +(?!(?:around|with|up)\b)(?=[a-z])/giu, "$1")
    .replace(/\b(the|a|an|my|these|those|one|two|three|four|five|\d+) (?:damn|fucking) (?=[a-z])/giu, "$1 ");
  return parsed === text.trim() ? text : parsed;
}

// Recurring feelings describe a state, not a choice. Keep statements
// which go on to name an action or contrast two specific approaches.
const mood = /(?:^(?:我|每次).{0,32}?(?:时|的时候|都|老是|经常|总是|每次)|^)[，, ]*我?(?:每次|通常|一般|都|总是|经常|会|很|特别|非常|超级|真的?|太|觉得|感到|忍不住|想|有点|就|so|damn|fucking| ){0,6}(?:烦(?:躁|死(?:我)?了|得要死)?|生气|郁闷|崩溃|骂人|发火|想吐|火大|恶心|受不了|好累|抓狂|头大|tired|angry|frustrated)(?:了|啊)?$/iu;
const feeling = /^(?:(?:when(?:ever)?|for|while|before|after) [^,.;!?]{2,60},? )?I(?:['’]m| (?:am|feel|get|hate how|always|usually|often|sometimes|just|tend to|hate feeling)){1,4} (?:(?:so|really|damn|fucking|very|always|pretty) ){0,3}(?:pissed off|angry|upset|tired|annoyed|frustrated|stressed|exhausted|like shit)(?: I (?:am|get|feel)| of this)?$/iu;
export function ventOnly(text: string) {
  const s = text.trim().replace(/[。！!.]+$/u, "");
  return !s || interjection.test(s) || mood.test(s) || feeling.test(s) ||
    /^(?:我(?:真的?|最|很|特别)?(?:讨厌|恨|烦死)你了?|别再催了)$|\bI (?:really )?(?:hate (?:you|this|it|myself(?: for [^,.;!?]+)?)|can['’]t stand it|am (?:so )?(?:fucking )?sick of this)$/iu.test(s);
}

// "I don't hate X" neither requires nor forbids X. Nor does disavowing
// an alleged statement establish the opposite as a recurring choice.
export function ambiguousChoice(text: string) {
  return /(?:不是|并非|没有|没说|未曾)(?:说过?|表示过?)?我?(?:不喜欢|不爱|喜欢|习惯|偏好|讨厌)|不(?:太|怎么)?(?:讨厌|反感)|(?:别|不要)(?:乱猜|乱推测|瞎猜|再?说我|擅自推断)|\b(?:don['’]t|do not|never) (?:(?:really|actually) )?(?:hate|dislike|mind|object to|assume I|say I|claim I|said I)\b/iu.test(text);
}
