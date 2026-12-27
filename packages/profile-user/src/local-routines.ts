import { parseRoutine } from "./experiences.ts";
import { deliberateAction } from "./habit-clause.ts";
import { safeSubject } from "./interests.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { audienceMasked, condition, former, lastingChoice, openingCondition, productRequirement, retractsChoice } from "./preference-evidence.ts";
import { activityFrame, personalEffect, scopedAction, situational } from "./preference-frame.ts";
import { closesMethod } from "./preference-fragments.ts";
import { genericCorrection } from "./preference-proof.ts";
import { safeRoutineSource } from "./preference-statements.ts";

// Inspect the last step of the candidate as well as the original text.
// A parser may have stripped a connector or retained a bare predicate.
function unfinishedStep(body: string) {
  const last = body.split(/[，,]/).at(-1)!.trim();
  if (/\p{Script=Han}/u.test(last)) {
    const step = last.replace(/^(?:但(?:是)?|不过|然后|接着|再|除非|只有|要是|只要)?也?/, "")
      .replace(/^(?:我|一般|通常|总是|往往|都会|更|先|只|偏爱|习惯|喜欢|愿意|爱用|偏好){1,6}/, "");
    return step !== last && (step.length < 2 || /^(?:核对|对比|腾出|记下|要看|仅限|尽量|[看找选挑]一下)$/.test(step));
  }
  // A bare noun may be a choice ("I prefer cork"). A procedural step
  // needs an action and an object, or another explicit complement.
  return /^(?:and )?(?:then (?:I )?[a-z-]+|I (?:usually|always|normally|typically|generally|prefer to|like to) (?:start|check|add|count|verify)|not always)$/i.test(last) ||
    /\b(?:unless|if|when|then|but|before|after) I$/i.test(last) ||
    /\b(?:unless|if|when|then|but) (?:I|it|they|we) (?:have|has|is|am|are|also|may|might|will|would)$/i.test(last);
}

// An open connector in the final clause cannot prove a complete choice.
function incomplete(text: string) {
  const body = text.trim().replace(/[。！!]+$|(?<!\.)\.$/, "");
  if (unfinishedStep(body)) return true;
  if (/(?:[，,、…]|\.{2,}|先|然后|接着|随后|最后再?|再|除非|如果|只有|但是|而是|而不(?:是)?|而非|以及|并且|只要|尤其是|还有|其中|除了|仅在|按照|比如|例如|包括|通过|使用|选择|[把将按从]|(?:先|再|只|不)(?:看|读|写|选|列|放|加|给|做|找|标|用))$/.test(body)) return true;
  if (/\b(?:a|an|the|with|by|to|from|of|for|in|and|or|but|then|than|if|unless|except|before|after|when|only|prefer|using|use|choose|include|put|give|rather|without)$|\b(?:with|by|using|before|after),? then\b/i.test(body)) return true;
  const branch = /\bbut (?:if|during|before|after) ([^,]+)$/i.exec(body);
  if (branch && !/\S I (?:[a-z]+ ){1,6}\S+/i.test(branch[1]!)) return true;
  const tail = /[，,]\s*(?:但(?:是)?|不过)?(?:如果|只有|要是|只要)([^，,]+)$/i.exec(body);
  return !!tail && !/.+(?:才|就|我|会|则|改|用|先|再).{2,}/.test(tail[1]!);
}

// Check the whole utterance for attribution before isolating a clause.
// A question following a complete assertion may be a separate new task.
const otherVoice = /(?:给|替|帮|代).{0,8}(?:问的|代问|转达|捎话)|代(?:人|为)(?:问|说|写)|代笔|摘自|举个例子|(?:模拟|虚构)(?:的|场景|问答)|(?:角色的|说这话的|书里的)(?:是|设定|原句)|(?:这|那|只是)(?:是|个|一|段|句|仅仅|拿来|举){0,5}(?:例子|引文|示范|假设|举例)|(?:我在|正在)(?:写|编|念)(?:的|个|一段)?(?:剧本|台词|对白)|\b(?:speaking for|someone else|for a character|in character|as an? (?:example|character)|(?:just |only )?an? (?:example|quotation|quote) (?:of|from)|roleplay|off the record)\b/i;
const uncertain = /是否应该|是不是|好不好|行不行|对不对|我想知道|不确定|说不准|假定|假设|假如|假使|我猜|我怀疑|或许|也许|说不定|未必|不一定|[吗呢么]$|\b(?:whether|I wonder|do I|should I|would I|could I|unsure|not sure|I suspect|I guess|perhaps|maybe|might|assuming|hypothetically)\b/i;
const unresolved = /(?:用|按|照|选|挑|看|喜欢|习惯|偏好|偏爱|保留)(?:这|那)(?:个|套|种|样|么|些|方面)|另一种$|前者|后者|上面那个|前面那个|刚才的|\b(?:prefer|choose|pick|use|like|avoid|keep|with|do|doing|try) (?:it|that|this|them|those|these|the (?:former|latter|same|above|(?:first|second|third|other|last|previous|old) (?:one|option|approach)|second$))\b/i;
const task = /帮我|请你|麻烦|替我|顺便|这份|这条|这篇|这道|这封|刚才|\b(?:please|help me|can you|could you|would you|this (?:draft|document|one|task)|just now)\b/i;
const notChosen = /只是(?:随口|照抄)|(?:不用|不必|不要)每次|(?:别|不要).{0,12}(?:推广到|沿用到|留到)(?:之后|以后|下次)|提醒我|通知我|叫醒我|设置提醒|(?:每次|经常|总是|总会|总|老是).{0,8}(?:[选写看填读记拿]错|搞混|忘[了记带]|没法|被要求)|\b(?:remind me|notify me|set an? (?:reminder|alarm)|wake me|(?:always|typically|normally|usually|often) (?:feel|realize|realise|arrive late)|forced to|asked to|I ask you to|regret|wake up|keep losing|make mistakes)\b/i;

export function unsuitableRoutine(text: string) {
  if (!text || text.length > 600 || otherVoice.test(text) || notChosen.test(text)) return true;
  const statement = assertion(text) ?? text;
  return incomplete(statement) || unresolved.test(statement) || uncertain.test(statement) ||
    task.test(text) && !lastingChoice.test(text) && !personalEffect(text);
}

// In a surviving replacement clause, a complete commitment can stand on
// its own. Never borrow the topic or action of the withdrawn declaration.
const commitment = /^(从今以后|今后|往后|以后)[，, ]*我(?!们|的)/;

// Normalise only grammatical markers in a checked source. A bare
// pronoun is never the activity. "自己先试" within the method must stay.
function speech(text: string) {
  return text.replace(/^(?:说实话|说真的|坦白说|其实|老实说|一般来说|说起来|对我来说|说句实话)[，,]\s*(?=我)/, "")
    .replace(/^(?:说到|说起|至于|讲到|提到|聊到)(?=[^，,]{2,30}[，,]\s*我)/, "")
    .replace(/^就拿([^，,]{2,30})来说[，,]\s*我/, "$1时，我")
    .replace(/^(?:当我|我在)(?=.{2,36}(?:时|的时候))/, "我")
    .replace(/^只要是(?=[^，,]{2,30}[，,]\s*我)/, "每次")
    .replace(/^只要我(?:在)?/, "我每次")
    .replace(commitment, "我$1")
    .replace(/^(?:每次|每回|每当|每逢|平时|通常|一般|平常)我/, s => "我" + s.slice(0, -1))
    .replace(/(?:^|(?<=[，,]|时|时候))我(?:自己|本人|个人|这个人|这人)(?:吧|啊|呢)?[，, ]*(?=[^的])/g, "我")
    .replace(/^我(一般|通常|总是|平时|每次)会在(?=.{2,36}时)/, "我$1")
    .replace(/^(对我(?:而言|来说)|我个人)[，,]\s*/, "我")
    .replace(/^一直以来/, "一直")
    .replace(/^(我?[^，,]{2,36}?)(?:这件事|这事|这块|这方面|的话|吧|啊|嘛|呢)(?=[，,]|我)/, "$1时")
    .replace(/^(?:honestly|personally|for me|as a rule|generally speaking),\s*(?=when|before|after|while|I |for )/i, "")
    .replace(/^when it comes to /i, "For ")
    .replace(/(?:^|(?<=, ))I (?:personally|myself) /gi, "I ")
    .replace(/\b(when|while|whenever) I(?:['’]m| am) (?=[a-z-]+ing\b)/gi, "$1 ");
}

const pronoun = /^(?:自己|本人|个人|这个人|这人|大家|我|这|那|别人|自己先.+|我(?:想|要|自己).+|(?:myself|yourself|me|it|they|us|that|this|them|we|my|I))$/i;
const brokenActivity = /^(?:当我|习惯|喜欢|偏好|更喜欢|更习惯|比较喜欢|有点|偏爱|要是|如果|假设|我自己|只是|我觉得|会在|会先|每次|每回|平时|平常|总是|总会|通常|一般|以来|这个人|说到|说起|就拿|是|自己|个人|本人)|(?:一般|平时|通常|总是|每次|往往|一向|比较|总|都|更|最|时我|有个规矩|这件事|这块|这事|的习惯)$|\b(?:is|are|am|always|usually|typically|never|prefer)\b/i;
// Match an explicit temporary frame at its boundary. A time of day or
// an object such as "the next chapter" can recur in a lasting routine.
const transient = /^(?:目前|眼下|刚才|刚刚|试着|有时候|前段时间|一时兴起|[本上]周|本月|[上下]一?[次回]|(?:只?为了)?[这那](?:一|几|两)?[天周次回本单页稿阵个])|\b(?:right now|for (?:the time being|a while)|just (?:trying|until)|(?:for|during) (?:the|my) (?:current|latest)|only for the (?:draft|document|task))\b/i;
export function brokenRoutine(item: ProgrammaticCandidate, source: string) {
  if (!item.key.startsWith("routine_") || !item.label || item.key.startsWith("routine_pair_")) return false;
  // Some legacy parsers split before a new first-person predicate, even
  // when it is the consequent of an exception. The entire suffix must
  // survive, including an additional condition or contrasting step.
  if (condition(source)) {
    const statement = assertion(source) ?? source;
    const body = openingCondition(statement)?.body ?? statement;
    const tail = /(?:除非|只有|如果|否则|仅当|只在|仅在|前提是|\b(?:unless|only if|only when|except|otherwise|provided that|but if)\b).+$/i.exec(body);
    const compact = (s: string) => s.toLowerCase().replace(/[\s\p{P}]/gu, "");
    if (tail && !compact(item.value).includes(compact(tail[0]))) return true;
  }
  const [activity, field] = item.label.split(" · ");
  if (activity && (transient.test(activity) || /(?<!给)我/.test(audienceMasked(activity)))) return true;
  if (incomplete(item.value) || transient.test(item.value) || /(?:试试|只能先|这页|别人(?:的|说))/.test(item.value)) return true;
  const limit = /(?:只限|仅限|限于)(.+?)。?$/.exec(item.value);
  if (limit && (transient.test(limit[1]!) || situational(limit[1]!))) return true;
  return !activity || pronoun.test(activity) || brokenActivity.test(activity) || !!field && pronoun.test(field) ||
    /时，(?:是先|就是先|时，)|(?:而非|而不是|然后|接着|以及|并且|但如果|除非|才会)[。.]$|\b(?:only|but|unless|except|before|after)\.$/i.test(item.value);
}

// Keep the activity and the predicate separate. The cue must qualify
// the first-person action itself, never a verb inside its object.
type Routine = { activity: string; method: string; english?: string; implied?: boolean; literal?: boolean };

function englishRoutine(text: string): Routine | undefined {
  const learning = /^I ([a-z-]+ [a-z0-9 -]{2,34}?) (?:best|better|more easily) (?:when I |with |by |if I )(.{3,78})$/i.exec(text);
  if (learning && !/^(?:like|love|prefer|think|hope|want|might|need|would|have|can) /i.test(learning[1]!)) {
    return { activity: learning[1]!, english: "When I", method: text, implied: true, literal: true };
  }
  const best = /^(?:for me,? the best way to|the best way for me to|my (?:favo[u]?rite|preferred) way to) ([a-z0-9 -]{3,38}) is (?:to )?(.{3,85})$/i.exec(text);
  if (best) return { activity: best[1]!, english: "When I", method: text, literal: true };
  const embedded = /^I (?:prefer|like|enjoy|usually practice|always practice) ([a-z-]+ing [a-z0-9 -]{2,30}?) (?:by|using|with|without) (.{3,82})$/i.exec(text);
  if (embedded) return { activity: embedded[1]!, english: "For", method: text, literal: true };
  const declared = /^my ((?:usual |preferred |standard |normal )?(?:habit|preference|rule|practice|routine|default|approach)) (when(?: I)?|while(?: I)?|before(?: I)?|after(?: I)?|for|during) ([a-z0-9 -]{2,40}?) is (.{3,105})$/i.exec(text);
  if (declared) return { activity: declared[3]!, english: declared[2]!, method: "my " + declared[1] + " is " + declared[4] };
  const frame = activityFrame(text);
  // In "I do A before I do B", the second I is part of the connector.
  const back = frame ? null : /^(I .{3,106}) (before|after|each time|every time) I ([a-z0-9 -]{2,40})$/i.exec(text);
  const english = frame?.english ?? (back && back[2] + " I");
  const activity = frame?.activity ?? back?.[3];
  const method = frame?.method ?? back?.[1];
  if (!english || !activity || !method || /\b(?:is|are|you|he|she|we|they|was|were|their|your|might|would|could|this|that)\b/i.test(activity)) return;
  const preference = /^(?:I (?:personally |really |usually |generally |much )?(?:prefer|like|avoid|favo[u]?r|choose|would rather|tend to|stick to|have a habit of|make a point of)|my (?:usual |personal )?(?:rule|preference|habit|routine|default) is) (.+)$/i.exec(method);
  const frequency = /^I (?:always|usually|typically|normally|generally|regularly|consistently|never|routinely|only|often) (.+)$/i.exec(method);
  const repeated = /^(?:whenever|every time|each time)\b/i.test(english) && method.match(/^I (.+)$/i);
  const verb = preference?.[1] ?? frequency?.[1] ?? (repeated && repeated[1]);
  const effect = personalEffect(text) && /\b(?:helps? me|works? (?:best|better) for me|I (?:find|learn|understand|remember|focus|work))\b/i.test(method);
  if (!verb && !effect) return;
  if (verb && !preference && !/^(?:first )?[a-z-]{3,} [a-z0-9]/i.test(verb)) return;
  if (verb && /^(?:first )?(?:am|was|have|had|do|did|feel|find myself|notice|think|seem|get|forget|forgot|see|hear|struggle|fail|lose|miss|need|must|want|plan|hope|try|live|work in|make mistakes|become|experience|encounter|ask|expect|end up|cannot|can|should|would|will|might|[a-z]+ed)\b/i.test(verb)) return;
  return { activity, english, method, implied: effect && !verb };
}

function chineseRoutine(body: string): Routine | undefined {
  const instrument = /^我(?:更|比较|平时|通常|一般|一直|总是|偏好|喜欢|习惯){1,3}((?:用|拿|靠|通过|借助)[^，,]{2,28})来([^，,]{2,25})$/u.exec(body);
  if (instrument && !/这|那|我|^做$/.test(instrument[2]!)) return { activity: instrument[2]!, method: instrument[1]!, literal: true };
  const scoped = /^我(?:平时|经常|一般|通常|每次|偏好|喜欢|习惯)?([^，,]{2,28}?)(?:的时候|时)?[，, ]*我?((?:总是|通常|一般|往往|一向|平时|总|都|更|特别|比较|最|还是){0,3}(?:偏向于?|更愿意|更爱|宁愿|更看重|习惯|总会|喜欢|更倾向于?|一向都|从来不|从不|一般都会|通常都会).{2,96})$/u.exec(body);
  // Explicit preposed preferences can precede a temporal clause. Preserve
  // the polarity, and do not treat a time word inside the object as 时.
  const opening = /^我((?:一向|通常|一直|总是|更|比较)?(?:习惯于?|喜欢|不喜欢|偏好|更喜欢|倾向于|总是|通常))(?:在)?([^，,]{2,30}?)(?:的时候|时(?!间|长|候|段|刻|差)|(?<=前|后)(?!期|勤|来|面|续|台|背|景|缀|天))[,， ]*(.{2,94})$/u.exec(body);
  if (opening) return { activity: opening[2]!, method: opening[1] + opening[3]! };
  const named = /^(?:我(?:的|在)?([^，,]{2,30}?)(?:的时候|时)?(?:有个|有一个|的)?|([^，,]{2,30}?)(?:的时候|时)[，, ]*我的)(?:习惯|惯例|规矩|做法|偏好|原则)(?:是|就是|很明确)?[，, ]*(.{2,100})$/u.exec(body);
  if (named) return { activity: named[1] ?? named[2]!, method: named[3]! };
  const frame = scoped ? { activity: scoped[1]!, method: scoped[2]!, recurring: true } : activityFrame(body);
  const recurring = /^我(?:每次|每当|每回|每逢|一向|平常|平时|通常|一般|总是)(?:在)?([^，,]{2,35}?)(?:的时候|时)?[，, ]*(?:我)?((?:都|通常|总是|一般)?(?:会|先|都).+)$/u;
  const match = frame ? null : recurring.exec(body);
  const activity = frame?.activity ?? match?.[1];
  const method = frame?.method ?? match?.[2];
  if (!activity || !method || !/^(?:我|[^，,]{2,40}?(?:的时候|时)?[，, ]*我)/.test(body)) return;
  const choice = method.replace(/^我(?:本人|个人)?/, "");
  const preference = /^(?:更|最|比较|通常|一般|一直|还是|特别|一向|很){0,2}(?:偏向于?|更愿意|更爱|习惯|喜欢|偏好|偏爱|倾向于?|不喜欢|看重|在意|宁可|宁愿|优先|坚持|避免|从不|从来不|只用|只选)/.test(choice);
  const routine = frame?.recurring || match || /^(?:总是|通常|一般|每次|一直|常常|往往|平时|一向|总会|都会|都先|一律)/.test(choice);
  const effect = personalEffect(body);
  const action = choice.replace(/^(?:每次|平时|通常|一般|一直|常常|总是|往往|一向|一律|总|都|会|就|是){0,5}/, "");
  if (!preference && !effect && !(routine && (deliberateAction(action) || /^[^，,]{3,}[，,]?(?:再|然后|接着).{2,}/.test(action)))) return;
  return { activity, method: choice, implied: effect && !preference && !routine };
}

const assignment = /^(?:请你?|帮我|麻烦|能否|能不能|可以|顺便|替我|给我|请问|(?:can you|could you|would you|please|help me)\b)/i;
const connector = /^(?:但(?:是)?|只是|只有|不过|然而|除非|如果|否则|再|接着|然后|最后|不(?:要|用|是)|而(?:不|是)|只在|(?:only|then|and|but|except|unless|if|otherwise|instead|rather|not|never|avoid|without)\b)/i;
function assertion(text: string) {
  const parts = text.trim().split(/[。；;！!]+|\.(?=\s|$)|(?<=[?？])\s*/u).map(s => s.trim()).filter(Boolean);
  if (!parts.length || parts.length > 3) return;
  const kept: string[] = [];
  for (const part of parts) {
    // A question or assignment cannot complete a dangling statement. A
    // qualifier stays attached; never turn it into a second observation.
    if (parts.length > 1 && assignment.test(part) && !condition(part) && !lastingChoice.test(part)) continue;
    if (parts.length > 1 && /[?？]$/.test(part) && !condition(part) &&
        /^(?:怎么|如何|有什|能否|可否|what |how |which |can you |could you )/i.test(part)) continue;
    if (kept.length && !connector.test(part) && !/时(?:例外|除外)$/.test(part)) return;
    kept.push(part);
  }
  if (!kept.length) return;
  const sentence = kept.join(/\p{Script=Han}/u.test(text) ? "，" : ", ");
  const end = sentence.search(/[，,]\s*(?:请你?|帮我|麻烦|能否|能不能|能给|可以帮|顺便|替我|方便我|因为|这样我|(?:can you|could you|would you|please|because|so I can)\b)/i);
  if (end < 0) return sentence;
  const rest = sentence.slice(end + 1);
  if (/[，,]|但是|不过|不一定|仅限|不算|而是|\b(?:but|only|except|instead|if)\b/i.test(rest) || condition(rest) || lastingChoice.test(rest)) return;
  return sentence.slice(0, end).trim();
}

// New drafts require an explicit relation in one complete user assertion.
// Prefer existing specialised parsers for field choices and fixed styles.
// A qualified statement must keep the condition, action and all branches.
export function localRoutine(text: string, amended = false): ProgrammaticCandidate | undefined {
  if (amended && (!commitment.test(text) || /\s{2,}/.test(text))) return;
  if (!text || text.length > 600 || !/我|\b(?:I|my|me)\b/i.test(text) || unsuitableRoutine(text) ||
      !safeRoutineSource(text) || former.test(text) || retractsChoice(text) || productRequirement(text)) return;
  const line = speech(assertion(text) ?? "");
  // The 有时 in 只有时间… is part of the condition, not "occasionally".
  // Use this disambiguation only to test duration, never in the draft.
  if (!line || line.length > 148 || situational(line.replace(/只有时(?=间|长)/g, "仅当时")) || unsuitableRoutine(line) || task.test(line) ||
      !/^[\p{L}\p{N}\p{M} ,，.+#、%-]+$/u.test(line) ||
      /(?:试试|我想|需要|不得不|被要求|试着|别人|帮忙|我知道|我觉得|忘了|告诉|发现|遇到|出错|无法|没法|没能|不小心|我要|说过|例如|我只是|这[个份段件]|那[个份段件]|这样|那样|我并非|我其实不|因为|只在[^，,]{1,20}$|(?:例外|除外)$)|\b(?:I guess|I think|I told|I need|I have to|I intend|they|them|he|she|your|you|their|someone|this|these|those|that one|maybe|occasionally|please|because|said|translated?|project|if I were|could|would like|reminder|only$)\b/i.test(line)) return;
  const opening = openingCondition(line);
  const body = opening?.body ?? line;
  const isEnglish = !/\p{Script=Han}/u.test(body);
  // For a trailing scope, remove the exception while parsing the activity,
  // then put it back verbatim. The scoped predicate can carry a second step.
  const suffix = isEnglish && /^(I .{3,110} (?:for|when(?:ever)?|while|before|after|during) [^,]{2,46}?)(,? (?:but )?(?:unless|except|only (?:if|when|for)|provided that)\b.{3,65})$/i.exec(body);
  const frame = isEnglish ? englishRoutine(suffix ? suffix[1]! : body) : chineseRoutine(body);
  if (!frame || brokenActivity.test(frame.activity) || pronoun.test(frame.activity) || !safeSubject(frame.activity) || frame.activity.length > 40 ||
      /我|^(?:这|那|如果|要是|假设|比如|有人|听说|遇到|刚|想|希望|觉得|看到|喜欢|习惯|偏好|其实|每次|以前|通常|一般|总是|的|先|替)|(?:同学|同伴|亲戚|同事|室友|家人|邻居|父母|老师|搭档|朋友|别人|队友|同桌|师傅|教练|导师)|^(?:小|老|阿|某).{1,2}$|^(?:it|anything|something|one|this|that|today|now|them|us|me|there)$/i.test(audienceMasked(frame.activity))) return;
  const method = frame.method + (suffix ? suffix[2]! : "") + (opening ? (isEnglish ? ", " : "，") + opening.guard : "");
  if (!closesMethod(frame.method) || incomplete(frame.method) || genericCorrection(frame.method) ||
      /(?:不喜欢|讨厌|避免)[^，,]{0,8}(?:不要|不喜欢|不做|不打)|(?:但|而)(?:仅|只在|只是)|(?:然后|接着|再)(?:请|帮|给我)|(?:但|不过)?只有.{1,36}才这样|(?:喜欢|偏好|习惯|通常|一般|平时|总是)$/.test(method)) return;
  if (condition(line) && !condition(method)) return;
  const routine = parseRoutine("平时" + frame.activity + "时，" + method);
  if (!routine) return;
  const value = frame.literal ? line + (isEnglish ? "." : "。") :
    frame.english ? frame.english.replace(/^./, s => s.toUpperCase()) + " " + frame.activity + ", " + method + "."
    : scopedAction(frame.activity, method) + "。";
  const candidate = { ...routine, value, excerpt: frame.implied ? "根据本人描述的使用效果推测" : "本人明确表达的偏好",
    observation_count: 1, confidence: frame.implied ? 0.62 : 0.72 };
  if (!brokenRoutine(candidate, text)) return candidate;
}
