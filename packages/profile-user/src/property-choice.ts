import type { UserProfileEntry } from "@savalet/contracts";
import { safeSubject } from "./interests.ts";
import { operation, type Action } from "./preference-action.ts";
import { preferenceCondition, type RequestSituation } from "./preference-condition.ts";
import { matchingQuery } from "./preference-query.ts";

interface PropertyChoice {
  subject: string;
  field: string;
  activity?: Action;
  making?: string;
  incomplete: boolean;
}

const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");
const change = /^(?:(?:我|以后|今后|默认|从现在起|就|请|统一|都|想|要|还是|一律|之后|先|直接|再|会|也|从此){0,6}(?:换成|改成|改为|变成|改用|换用|换到|改选)|(?:from now on[, ]+|i |please |always ){0,4}(?:switch|change) to )/u;
const habitual = /选|挑|偏好|喜欢|偏爱|惯用|总是|固定|一向|通常|一般|每次|平时|一直|默认|习惯|用|买|\b(?:choose|use|prefer|always|normally|usually|pick|like|generally|favourite|favorite)\b/u;
const shortChoice = /^(?:我(?:通常|一般|习惯|平时|每次|总是|固定)?会?(?:选|买|挑|用|喜欢|偏好)|i (?:usually |normally |always )?(?:choose|prefer|pick|use) )/u;

// A space may also be part of a name. For a longer label require the
// reviewed sentence to establish one unambiguous break between both names.
function names(label: string, text: string) {
  if (!label || label.length > 64) return [];
  if (label.includes(" · ")) return label.split(" · ");
  const parts = label.split(" ");
  if (parts.length <= 2 || text.includes(label)) return parts;
  const pairs = [...label.matchAll(/ /gu)].map(m => [label.slice(0, m.index), label.slice(m.index + 1)])
    .filter(pair => pair.every(term => text.includes(term)));
  return pairs.length === 1 ? pairs[0]! : [];
}

// "Meeting notes" can be one title. A space on its own is insufficient
// evidence to split an English phrase unless the value separates the two
// terms or explicitly describes a property of the speaker's item.
function undividedTitle(label: string, text: string, incomplete: boolean) {
  if (!/^[a-z0-9 -]+$/u.test(label)) return false;
  if (incomplete) return true;
  // An intensifier inside an otherwise intact name is not a field break.
  const phrase = text.includes(label) ? text : matchingQuery(text);
  return phrase.includes(label) && !phrase.startsWith("my " + label + " is ") && !phrase.includes("as my " + label);
}

// Called only after visibility and supersession checks. An unbound change
// must not enter ordinary (including pinned or semantic) fallback. Neither a
// storage key, internal dimension nor evidence may supply the missing noun.
export function propertyChoice(entry: UserProfileEntry, requested = ""): PropertyChoice | false | undefined {
  if (!["workflow", "communication", "constraint", "interest"].includes(entry.category)) return;
  const text = normalize(entry.value);
  const changed = change.test(text);
  const label = normalize(entry.label ?? "");
  const parts = text.replace(/[。.!]$/u, "").split(/\s*[,;:]\s*/u);
  const [first, second, value] = parts;
  // A three-clause activity ("when …, first …, then …") is not a record
  // of three names. Keep any such condition and its exceptions intact.
  const compact = parts.length === 3 && first && second && value &&
    (label === first + " " + second || label === first + " · " + second ||
      (!label || label === first) && entry.category === "workflow" && !preferenceCondition(entry));
  const pair = compact ? [first!, second!] : names(label, text);
  if (pair.length !== 2 || !pair.every(s => /^[\p{L}\p{N} -]{2,26}$/u.test(s) && safeSubject(s))) {
    if (first === "我的" + label && second && shortChoice.test(second)) return false;
    return changed ? false : undefined;
  }
  const [title, field] = pair as [string, string];
  // The reviewed title can be a compound ending in the same field name.
  const stem = title.endsWith(field) ? title.slice(0, -field.length).trim().replace(/的$/u, "") : title;
  // A reviewed label can itself name the whole occasion of making an
  // item. Preserve the condition. Only allow the shorter form on an
  // explicit question about the user's habitual choice below.
  const occasion = /^(做|制作)([\p{Script=Han}\p{N}]{2,18}?)(?:的时候|时)(?=,|$)/u.exec(text);
  const made = occasion && (title === occasion[0] || title === occasion[1]! + occasion[2]!
    && (requested.includes(field) || choiceIntent(requested))) && occasion;
  const subject = made ? made[2]! : stem.length >= 2 ? stem : title;
  if (subject === field || field.includes(subject)) return changed ? false : undefined;
  const at = text.indexOf(subject);
  const incomplete = at < 0 || !text.includes(field);
  if (!compact && undividedTitle(label, text, incomplete)) return changed ? false : undefined;
  if (!changed && !compact && (!habitual.test(text) || incomplete && !shortChoice.test(text))) return;
  // Keep existing activities on the routine path. A noun beginning with
  // an apparent verb (e.g. 写字板) does not by itself establish an action.
  if (!changed && !compact && label.includes(" · ") && text.startsWith(subject) &&
      /^(?:的时候|时)/u.test(text.slice(subject.length))) return;
  const verb = at > 0 ? operation(text.slice(0, at + subject.length)) : undefined;
  const activity = verb && verb.index < at ? verb : undefined;
  if (activity?.object && activity.object !== subject) return;
  return { subject, field, incomplete, ...(activity?.object && { activity }), ...(made && { making: made[1] }) };
}

// Only grammatical links and the intent to choose may intervene. An
// unrecognised noun could name a different item, even in an adjacent clause.
const particles = /给我|为我|帮我|替我|告诉|自己|一下|下|你|我|的|对|时|是|最|个|只|还|先|请|再|就|更|比较|应该|要|都/gu;
const habit = /每次|惯例|规矩|平常|平时|之前|通常|一般|一向|一贯|总是|固定|习惯|记得|以往|这次|照|旧|老|按/gu;
const decision = /决定|选择|采用|喜欢|偏好|偏爱|适合|哪种|哪个|什么|怎样|怎么|多大|用|选|挑|写|填|定/gu;
const english = /\b(?:i|my|me|the|a|an|for|of|on|with|prefer|to|do|will|would|should|usually|normally|tend|what|which|choose|like|pick|use|get|please|its|in|terms)\b/gu;
function linked(gap: string) {
  return gap.length <= 64 && !gap.replace(english, "").replace(decision, "").replace(habit, "")
    .replace(particles, "").replace(/[\s:.-]/gu, "");
}

const recall = /平时|平常|一贯|通常|常用|惯例|习惯|以前|之前|偏爱|偏好|喜欢|总是|一般|记得|惯用|默认|照常|老规矩|\b(?:prefer|usual|usually|normally|habitual|always|like|favorite|favourite)\b/u;
const choose = /选(?!购|择题)|挑|决定|定下|定一|推荐|合适|适合|(?:用|买)(?=哪|什|多|几|啥)|\b(?:choose|select|get|pick|buy|recommend|decide|prefer)\b/u;
const ask = /[?]|什么|哪|多少|几|怎么|怎样|如何|适合|合适|还是|啥|来着|呢|吗|帮我|替我|给我|\b(?:choose|please|what|which|should|pick|help|recommend|select)\b/u;
function choiceIntent(s: string) {
  if (/为什么|有哪些|做的|注意|原理|介绍|标准|详解|(?:怎么|如何)用|有用|指南|调查|表格|别人|他人|多久|多长时间|\b(?:why|how (?:do|can)|people|his|her|their|someone|my [a-z]+['’]s|my [a-z]+ (?:pick|use|choose))\b/u.test(s)) return false;
  if (recall.test(s) && (ask.test(s) || /按|照|选|写|填|决定|告诉/u.test(s))) return true;
  return choose.test(s) && (ask.test(s) || /请|帮|要|想|打算|决定/u.test(s));
}

const excluded = /不要|勿|不用|无需|不必|别|跳过|忽略|不选|换成|改成|改为|改用|而非|本次固定|\b(?:not|without|ignore|avoid|skip|switch to|change to)\b/u;
const assigned = /#(?:我|请|已|已经|直接|这次|本次|都|决定|打算|就|先){0,5}(?:改成|换成|改为|改用|设为|必须|确定|指定|不用|不选|选|用|采用)(?!择|哪|什|几|多少|啥|多大|不|[?。!,.;]|$)|(?:这次|本次|此次)(?:就|请|都)?(?:选|改|换|用)(?!哪|什|几|多少|啥)/u;
const thirdParty = /(?:别人|朋友|同事|同学|他|她)(?:的|问|说|买|用|挑|选|请|喜欢)|(?:给|替|为|帮)(?!我|自己)[\p{Script=Han}]{1,5}(?:挑|选|买)|(?:给|替|为)(?:他|她|别人)/u;

// Both terms have already passed the strict name character check above.
function mark(text: string, term: string, symbol: string) {
  return /^[a-z0-9 -]+$/u.test(term)
    ? text.replace(new RegExp("(?<![a-z0-9_])" + term + "(?![a-z0-9_])", "gu"), symbol)
    : text.replaceAll(term, symbol);
}

export function propertyRequested(choice: PropertyChoice, query: string, positive: string, requests: readonly RequestSituation[]) {
  const { subject, field, activity } = choice;
  const text = normalize(query.slice(0, 1200));
  if (!normalize(positive).includes(subject) ||
      /(?:只|仅)(?:要|给我?|需|用|提供|输出|看|列出)[^,。!?]{0,10}(?:格式|表头|字段|空白|模板|示例|占位)|翻译|改写|转述|举例|假设|原话|\b(?:translate|rewrite|quote|example|hypothetical|placeholders? only|template only)\b/u.test(text)) return false;
  const scope = mark(mark(text.replace(/[@#]/gu, " "), subject, "@"), field, "#");
  if (!scope.includes("@") || thirdParty.test(scope) || assigned.test(scope) || /[“「"‘][^”」"’\n]{0,120}#/u.test(scope)) return false;
  if (choice.making && !scope.includes(choice.making + "@") && !recall.test(scope)) return false;
  if (!scope.includes("#")) return !!activity && requests.some(r =>
    r.operation?.family === activity.family && r.operation?.object === subject);

  const parts = scope.split(/[,。.!;]|(?<=\?)/u);
  for (const [i, part] of parts.entries()) {
    if (!part.includes("#") || excluded.test(part)) continue;
    const prev = parts[i - 1] ?? "", next = parts[i + 1] ?? "";
    for (const m of part.matchAll(/#/gu)) {
      const before = part.slice(0, m.index), after = part.slice(m.index + 1);
      const a = before.lastIndexOf("@"), b = after.indexOf("@");
      const earlier = prev.includes("@") || /不用选|已.*定/u.test(prev) && parts[i - 2]?.includes("@");
      const forward = (a >= 0 || earlier) && linked(before.slice(a + 1));
      const reverse = (b >= 0 || next.includes("@")) && linked((b >= 0 ? after.slice(0, b) : after).replace(/\?$/u, ""));
      if (!forward && !reverse || !reverse && /^.{0,32}\b(?:for|of|on) (?!me\b)[a-z]/u.test(after)) continue;
      if (choiceIntent(part) || activity && ask.test(part) && /#(?:是|该)/u.test(part)) return true;
      if (!next.includes("@") && !next.includes("#") && linked(next.replace(/\?$/u, "")) && choiceIntent(next)) return true;
    }
  }
  return false;
}
