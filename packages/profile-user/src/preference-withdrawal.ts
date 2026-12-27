import type { ConversationProfileSource, ConversationProfileTurn as Turn } from "./index.ts";
import { operation, singular } from "./preference-action.ts";
import { previousRuleChange } from "./preference-lifecycle.ts";
import { closesMethod, continuesFragments, fragmentRuns } from "./preference-fragments.ts";

// Only the reference can be split. Never build a new message from user and
// assistant text, or let a general vocabulary overlap identify the subject.
const action = /(?:撤回|撤销|撤掉|撤了|收回|作废|取消|不作数|不算了?|不用了|不要了|不再(?:喜欢|偏好|需要|习惯|希望|用|要)|\b(?:withdraw|retract|take (?:it |that )?back|scratch that|cancel|no longer)\b)/i;
const ambiguous = /[?？「」『』“”"‘’]|说过|引用|转述|复述|举例|翻译|如果|假如|假设|要是|是否|可能|也许|考虑|打算|想要|先别|不要撤|别(?:再)?(?:撤|收|取)|(?:不|没|无须|无需|并非|不是)(?:想|要|会|打算|能|用|得|有|再|愿意)?(?:撤|收回|取消|作废)|(?:他|她|你|别人|朋友|同事|客户|对方|用户|读者|家人|老板|室友|同学|老师|有人|我们)|\b(?:says?|said|asked|quote|translate|if|suppose|maybe|might|would|could|should|may|never|not|don['’]t|won['’]t|didn['’]t|his|her|their|she|they|he|you|we|our|friend|colleague|client|someone)\b/i;
const bare = /^(?:(?:请|我|把|将|那|这|一|个|条|项|上|的|偏好|习惯|默认){0,9}(?:撤回|撤销|收回|撤掉|撤了|作废|取消|不作数|不算了?|不用了|不要了)(?:了|吧|这项|那项|这条|那条)?|(?:please |I )?(?:withdraw|retract|take (?:that|it) back|scratch that|cancel)(?: (?:it|this|that)(?: one| preference| default)?)?)$/i;
const neutral = /^(?:(?:嗯|啊|哦|呃|唔|额|哎|诶|那个|就是|对了|等等|等下|我想想){1,4}|(?:[这那]一?[个项条种]|(?:刚才|原先|以前|之前|上次)(?:说的|的)?)(?:的)?(?:偏好|习惯|默认|设置|约定|选择|要求|做法)?|(?:um+|uh+|hmm+|well|(?:this|that) (?:one|preference|default|choice)))$/i;
const ending = /[，,。.!！\s]+$/u;
const removePreference = /从(?:(?:我|本人)的?)?(?:个人)?偏好(?:列表|记录)?(?:里面|里|中)?(?:拿掉|去掉|移除|清除|删掉|删除)/;

export function withdrawalIntent(text: string) {
  // Only the operator in a complete "I don't ... anymore" assertion
  // conveys cessation. Keep any other negation in the ambiguity check.
  if (/\bany ?more\b/i.test(text) && stoppedChoice(text)?.activity) {
    text = text.replace(/\bI (?:do not|don['’]t) /i, "I no longer ");
  }
  // In a dependent clause ("取决于当天需要什么"), 么 is part of
  // 什么, not a question particle. The first clause still has to express
  // a cancellation. Standalone questions and quoted speech remain blocked.
  const dependent = /[，,]\s*(?:要?看|取决于|根据)[^，,。！？?!]{0,28}什么[。.!！\s]*$/u.test(text);
  return text.length <= 600 && !ambiguous.test(text.replace(/^(?:请|麻烦)你/, "")) &&
    !/(?:差点|差一点|险些|几乎|要不要|可不可以|会不会|要不然|未曾|尚未|不要|并没有|没有|没打算|别急着|并非要|不是要)[^。；;]{0,36}(?:撤|收回|取消|作废)|\b(?:almost|nearly|considering|whether|unless|supposing|wondering|thinking of)\b/i.test(text) &&
    !/(?:撤回|取消|收回|撤了)(?:吗|么|不)/.test(text) &&
    (dependent || !/[吗么][。.!！\s]*$/u.test(text)) &&
    !(removePreference.test(text) && /别|没|不|无需|请勿/.test(text));
}

// Classify the whole grammatical object before trying its literal words
// as a named subject. "上一条" and "that rule" refer to an earlier turn.
function pointsToChoice(text: string) {
  if (text.length > 96) return false;
  const body = text.replace(/^(?:其实|不对|更正一下|改口了|actually|sorry)[，, ]+/i, "");
  const ref = body.replace(/^(?:请|我|请你)?(?:撤回|撤销|收回|取消)|我?(?:撤回|撤销|收回|取消|作废|不算|不作数)了?吧?$/g, "");
  if (ref !== body && /^(?:(?:上|前)一?[条句项]话?|(?:刚才|刚刚|前面|上面)(?:我)?(?:说的|的)?(?:[那这]一?[条句项个])?)(?:偏好|习惯|约定)?吧?$/.test(ref)) return true;
  const decision = /(?:之前|刚才|原先|以前|上面|前面)?(?:说的|的)?[这那]一?[个项条种套]?(?:习惯|做法|偏好|规则|约定)/.exec(body);
  if (decision) {
    const side = (s: string) => s.replace(/^我?(?:现在|已经|如今|以后|今后|往后)?我?(?:已经)?/, "");
    const before = side(body.slice(0, decision.index)), after = side(body.slice(decision.index + decision[0].length));
    const change = /^(?:改掉|戒掉|取消|放弃|作废|失效|不作数|不再适用|不再有|没有|不再遵循|不再沿用)了?$/;
    return !before && change.test(after) || change.test(before) && /^了?$/.test(after);
  }
  if (/^(?:please |i )?(?:withdraw|retract|cancel|take back|disregard) (?:(?:my |the )?(?:previous|last|earlier)|that|this) (?:statement|choice|preference|habit|default|rule|message|one|request)$/i.test(body)) return true;
  return /^(?:that|this|it)(?: is|'s|’s| was) no longer my (?:habit|routine|preference|rule)$/i.test(body) ||
    /^(?:that|this) (?:habit|preference|rule|default) no longer applies$/i.test(body) ||
    /^I no longer (?:have|use|follow|keep|want|need) (?:that|this) (?:habit|preference|rule|default|routine)$/i.test(body);
}

export function standaloneWithdrawal(text: string) {
  const clause = withdrawalClause(text);
  return bare.test(clause) || !!previousRuleChange(clause) || !!endedMethod(clause) || removePreference.test(text) ||
    pointsToChoice(clause) || !!stoppedChoice(clause);
}

// A trailing explanation of why the choice lapsed is not part of the
// object's name. Only remove a full, non-affirmative clause. A replacement
// or a limitation needs separate evidence and must not be swallowed.
function withdrawalClause(raw: string) {
  const text = raw.trim().replace(ending, "")
    .replace(/^(?:还是|那就|先)?算了吧?[，, ]+/, "")
    .replace(/^(?:嗯|好吧|那好|那就|对了|哦)[，, ]+/, "")
    .replace(/(?:也|同样|一并|一同|一起|正式|明确){1,2}(?=撤回|撤销|撤掉|撤了|收回|作废|取消)/, "")
    .replace(/(撤回|撤销|撤掉|撤了|收回|作废|取消)(了?)[啊呀啦哈吧]$/, "$1$2")
    .replace(/^(I )also (?=withdraw|retract|take (?:it|that) back|cancel)/i, "$1")
    .replace(/ (?:too|as well)$/i, "")
    .replace(/[，,。；;.! ]+我?(?:还|现在|目前)?(?:没(?:有)?|尚未|未)(?:想好|决定|定好|选定)[^，,。；;！!？?]{0,40}$/, "")
    .replace(/[,.!; ]+(?:I(?:'m| am) (?:still )?undecided|I (?:haven['’]t|have not) (?:yet )?decided)\b[^,.!;?]{0,60}$/i, "")
    .replace(/[，,。；; ]+我?(?:目前|现在|至今)?我?(?:还|并)?(?:没(?:有)?|尚未|未)(?:选定|决定|定好|想好|固定(?:的)?(?:做法|要求|习惯|偏好|选择|方式)?)(?:了|呢)?$/, "");
  const direct = removePreference.test(text) ? text.replace(removePreference, "撤回")
    .replace(/(?:请你?|麻烦你?|帮我|把|将|它|刚才|刚刚|上面|前面|说的|[前上]一[条句项]|[这那]一?[句项条个](?:话|做法|习惯|偏好)?)/g, "") : text;
  return direct.replace(/^(?:刚才|刚刚|前面|上面)(?:我)?(?:说的|那句话)(?=作废|不作数|撤回|收回)/, "");
}

// Keep every substantive word, including attribute, polarity, numbers and
// object. A partial word in English cannot withdraw a longer object.
function subject(raw: string) {
  return raw.normalize("NFKC").toLowerCase()
    .replace(/^(?:至于|关于|有关|说到|说起|我之前说的|之前说的|刚才说的)[，, ]*/u, "")
    .replace(/^(?:my |the )?(?:earlier|previous|old) (?=preference\b)/u, "")
    .replace(/^(?:上次|上回|先前|之前|刚才)(?:说的|定的)?(?=.{2,48}(?:约定|做法|偏好|习惯)$)/u, "")
    .replace(/(?:的(?:做法|惯例|设置)|约定|偏好|习惯)$/u, "")
    .replace(/(?:我本人|我自己|我|每次|平时|通常|一向|经常|总是|一般|都会|的时候|时(?!间|长|候|段|机|区|差)|的|习惯于?|喜欢|偏好|偏爱|默认|要求|那件?事|这件?事|那个|那条|那项|这项|这条|这个|惯用|常用|选用|使用|用(?=[\p{L}\d])|在(?=[\p{Script=Han}]))/gu, "")
    .replace(/\b(?:i|my|the|a|an|for|when(?:ever)?|while|during|in|on|about|regarding|usually|always|generally|prefer|like|use|preferences?|defaults?|habit|rule|request)\b/gu, " ")
    .replace(/[\p{P}\s]+/gu, " ").trim().replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, "");
}

function namedSubject(text: string) {
  return subject(text.replace(action, "").replace(/(?:请|帮我|关于|把|将|刚刚|之前|刚才|上次|原来|先前|以前|说的|提过的|固定的?(?:做法|方式|偏好|习惯|规则|选择)|了|吧)|\b(?:please|earlier|previous|old|that|from)\b/gi, " ").trim());
}

// Compare an English activity only within its own clause. "Bind a book",
// "binding books" and "book binding" share the action and the complete
// object. Do not stem arbitrary words in the method or reorder its steps.
function activityForm(text: string, nominal = false) {
  if (!/^[a-z]+(?: [a-z]+){0,7}$/.test(text)) return;
  const words = text.split(" ");
  const verb = nominal || (words.at(-1)!.endsWith("ing") && !words[0]!.endsWith("ing")) ? words.pop()! : words.shift()!;
  return { verb, object: words.join(" ").replace(/^of /, "") };
}

function sameActivity(scope: string, target: string, finite: boolean) {
  const left = activityForm(scope);
  if (!left) return false;
  const matches = (right: ReturnType<typeof activityForm>) => {
    if (!right || (singular(left.object) !== singular(right.object) &&
        left.object + "s" !== right.object && right.object + "s" !== left.object)) return false;
    if (left.verb === right.verb) return true;
    const [base, gerund] = left.verb.endsWith("ing") ? [right.verb, left.verb] : [left.verb, right.verb];
    const root = base.replace(/ie$/, "y").replace(/(?<!e)e$/, "");
    return base.length >= 3 && (base + "ing" === gerund || root + "ing" === gerund ||
      /[aeiou][bdgmnprt]$/.test(base) && base + base.at(-1) + "ing" === gerund ||
      !!left.object && root.length >= 4 && (root + "ion" === gerund || root + "ation" === gerund));
  };
  // Only an identified verb may alternate with a postposed noun. Two
  // unmarked noun phrases ("business travel", "travel business") may not.
  return matches(activityForm(target)) ||
    !!left.object && (finite || /ion$/.test(target)) && matches(activityForm(target, true));
}

// In an effect statement the chosen subject and the action can occur
// in different clauses: “I enjoy X more when the reader …”. Require both
// the full object and a matching action noun (reader/readings). Never
// collect isolated words from a different sentence or from an assistant.
function experience(activity: string, method: string) {
  const role = /^(?:the|an?) ([a-z]{3,24}) [a-z]{2,24}\b/i.exec(activity);
  const effect = /^I (?:enjoy|like|understand|follow|learn|remember|appreciate|grasp) ([a-z -]{2,48}?) (?:more|better|best|most|more easily)[.! ]*$/i.exec(method);
  if (!role || !effect || /\b(?:and|or|with|without|but|only|if)\b/i.test(effect[1]!)) return;
  const object = subject(effect[1]!);
  const action = singular(role[1]!.toLowerCase());
  const stem = /^([a-z]{3,20})(?:er|or)$/.exec(action)?.[1];
  if (!object) return;
  return (target: string) => {
    const noun = singular(target);
    return noun === object + " " + action || !!stem && (
      noun === object + " " + stem + "ing" || noun === object + " " + stem + "ion" ||
      target === stem + "ing " + object);
  };
}

type Scope = { name: string; finite?: boolean; effect?: (target: string) => boolean };
function englishScope(raw: string) {
  const text = raw.trim().replace(ending, "");
  const front = /^(?:for|when(?:ever)?|while|during|before|after|each time|every time) ([a-z -]{2,64}?)(?:,| I )/i.exec(text);
  const back = /\b(?:when(?:ever)?|while|each time|every time) (I [a-z -]{2,64})$/i.exec(text)
    ?? /\b(?:when(?:ever)?|while|during|before|after|for) ([a-z -]{2,64})$/i.exec(text);
  const scope = front?.[1] ?? back?.[1];
  if (scope) {
    const method = front ? text.slice(front[0].length) : text.slice(0, back!.index).trim();
    const finite = /^I /i.test(scope);
    return { name: subject(scope), finite, effect: experience(scope, method),
      activity: scope.replace(/^I /i, ""), method: front && / I $/i.test(front[0]) ? "I " + method : method };
  }
}

// A format or sort key can be implicit in the verb's complement. Check
// the entire direct object including its modifiers, and an attested
// property of that object. A shared noun or a location is insufficient.
function namedProperty(text: string, target: string) {
  const field = /^(.{2,40}) (format|formatting|order|ordering|sorting)$/.exec(singular(target));
  if (!field) return false;
  const assertion = /^I (?:always|usually|normally|typically|generally|prefer to) (.{3,58}?) (in|as|by) ([a-z\d -]{2,28})[.! ]*$/i.exec(text.trim());
  if (!assertion) return false;
  const clause = assertion[1]!.toLowerCase();
  const verb = operation(clause);
  if (!verb || verb.index || !verb.object || verb.object !== singular(field[1]!)) return false;
  const object = clause.slice(verb.word.length).trim().replace(/^(?:my|the|an?) /, "");
  if (singular(object) !== verb.object) return false;
  if (field[2]!.startsWith("format")) return /^(?:in|as)$/i.test(assertion[2]!) &&
    /^(?:write|produce|edit|design|move)$/.test(verb.family) &&
    (/^[A-Z][A-Z\d-]{1,11}$/.test(assertion[3]!) || / format$/i.test(assertion[3]!));
  return verb.family === "organize" && assertion[2] === "by";
}

// Parse both halves of an ownership correction, in either order. A
// request to ignore an earlier rule can itself be ineligible for review.
// It can only veto evidence locally, never supply text, scope or a right
// to edit a saved suggestion. Reject extra clauses, quotations and tasks.
const organization = /\b(?:my|the|our) (?:(?:old|former|previous|last|prior) )?(?:team|company|workplace|employer|office|job)\b/i;
const revokeReport = /^(?:so )?(?:please |i )?(?:ignore|disregard|forget|drop|withdraw|retract|take back|remove) (.+)$/;
const reportSubject = /^(?:it|that|this|what i (?:just )?said|(?:my |the |that |this )?(?:old |previous |earlier |last )?(?:instruction|rule|habit|preference|request|choice|statement|default))(?: (?:about|for|when) ([a-z][a-z -]{1,48}))?$/;

function reportOwner(text: string) {
  const attribution = text.replace(/(?:,? not (?:me|mine|my own|my (?:own |personal )?(?:habit|rule|preference))| rather than a preference of mine)$/, "");
  const who = /^(?:i was (?:describing|referring to|talking about)|(.+?) (?:was|is)) (?:(?:actually|only|just) )?(.+)$/.exec(attribution);
  if (!who) return;
  const owner = who[2]!;
  const possessive = /^@'s (?:practice|policy|preference|habit|convention|routine|workflow|rule|method|standard|process|approach)$/;
  const custom = /^(?:the|a) (?:rule|practice|convention|policy) (?:on|at|from|in) @$/;
  const description = /^(?:how|what|something) @ (?:worked|did(?: it| things)?|used to do it)$/;
  if (possessive.test(owner) || custom.test(owner) || description.test(owner) || !who[1] && owner === "@") {
    return reportSubject.exec(who[1] ?? "that");
  }
}

export function withdrawnReport(raw: string) {
  if (raw.length > 260 || !organization.test(raw) || !/^[a-z ,.:;'’!-]+$/i.test(raw)) return;
  // Mark the single owner. The marker is forbidden in the input.
  const line = raw.trim().toLowerCase().replace(/’/g, "'").replace(/[.!]+$/, "")
    .replace(/^(?:actually|just to clarify|to clarify|correction|sorry|i misspoke)[.,: ]+/, "")
    .replace(organization, "@");
  const parts = line.split(/[;.!]+ +|, (?=(?:so )?(?:please )?(?:disregard|ignore|drop|retract|withdraw|forget))/);
  if (parts.length !== 2) return;
  if (revokeReport.test(parts[0]!)) parts.reverse();
  const object = revokeReport.exec(parts[1]!)?.[1];
  if (!object) return;
  const first = reportOwner(parts[0]!), last = reportSubject.exec(object);
  if (!first || !last || first[1] && last[1] && first[1] !== last[1]) return;
  const topic = first[1] ?? last[1];
  const target = topic && subject(topic);
  if (topic && (!target || target.length < 3)) return;
  return { named: !!target, matches(value: string) {
    if (!target) return true;
    const scope = englishScope(value);
    return scope ? scope.name === target || sameActivity(scope.name, target, scope.finite) : namedProperty(value, target);
  } };
}

function contains(value: string, target: string, scope?: Scope) {
  if (target.length < 2) return false;
  if (/[\p{Script=Han}]/u.test(target)) return value.includes(target);
  if (scope && /^[a-z ]+$/.test(target)) {
    if (scope.effect && scope.name !== target) return scope.effect(target);
    if (sameActivity(scope.name, target, !!scope.finite)) return true;
    if (/^[a-z]{3,}ing /.test(target)) return false;
  }
  return (" " + value + " ").includes(" " + target + " ") ||
    value.split(/[\p{Script=Han}]+/u).some(part => (" " + part.trim() + " ").includes(" " + target + " "));
}

export function namesWithdrawal(text: string, activity: string, method: string) {
  const target = namedSubject(withdrawalClause(text));
  return contains(subject(activity + " " + method), target, { name: subject(activity) });
}

// Only adjacent user fragments can supply a missing object. A turn with
// unsafe or attributed content has already been made an empty boundary.
function preceding(turns: Turn[], index: number, admissible: (text: string) => boolean) {
  let latest = Date.parse(turns[index]!.created_at ?? "");
  let next = latest;
  for (let i = index - 1; i >= Math.max(0, index - 8); i--) {
    const turn = turns[i]!;
    const at = Date.parse(turn.created_at ?? "");
    if (turn.role !== "user" || at > next || latest - at > 45_000) return;
    if (Number.isFinite(at)) {
      if (!Number.isFinite(latest)) latest = at;
      next = at;
    }
    const text = turn.text.trim().replace(ending, "");
    if (!text || text.length > 96 || !admissible(text) || !withdrawalIntent(text) || action.test(text)) return;
    if (!neutral.test(text)) return { turns: turns.slice(i, index), text };
  }
}

export interface Withdrawal {
  target: string;
  stoppedIn?: string;
  reference?: "rule" | "method";
  object?: string;
  remainder?: string;
  context?: string;
  from?: Turn[];
  next?: Turn;
  crossChatAfter?: number;
}

export interface WithdrawalTrace {
  removed: Set<Turn>;
  amended: Set<Turn>;
  replacements: Map<Turn, string>;
  withdrawn: Map<string, number>;
  vetoes: Map<Turn, WithdrawalVeto>;
  retired?: Map<Turn, WithdrawalVeto[]>;
}

export type WithdrawalVeto = (activity: string, attribute: string, method: string) => boolean;

const habitual = /^(?:我)?(?:一直|一贯|始终|向来|平时|经常|每次|通常|一般|总是)(?:都|会)?(?=[\p{Script=Han}]{3,})/u;
const activityObject = (name: string) => name.replace(/^(?:办理|处理|安排|整理|挑选|选择|购买|制作|设计|挑|选|买|写|做)(?=.{2})/, "");

// The preceding clause can disown an exact method even when the
// following clause offers no stable replacement. Never infer a missing
// object from an unrelated task, an assistant, or another conversation.
function endedMethod(text: string): Withdrawal | undefined {
  const stop = /^(?:我)?(?:现在|如今|以后|今后|往后|从现在起)(?:我)?(?:不用|不再(?:使用|用|沿用))([^，,。；;！!？?]{2,48}?)了(?:[，,。；;！!]\s*(.*))?$/u.exec(text);
  if (!stop) return;
  const remainder = stop[2] ?? "";
  const target = subject(stop[1]!);
  if (target.length < 2) return;
  const scope = /^(?:我|以后|今后|往后|现在|每[次逢回当个]){1,4}([^，,。；;]{2,40}?)(?:的时候|时(?!间|长|候|段|机)|都)/u.exec(remainder);
  return { target, object: scope && subject(scope[1]!) || undefined, reference: "method", remainder };
}

function shortMethod(text: string): Withdrawal | undefined {
  const split = /^(.{3,42})的([\p{Script=Han}]{2,18})$/u.exec(text);
  if (split && habitual.test(split[1]!) && subject(split[2]!).length >= 2) {
    return { target: subject(split[1]!).replace(habitual, ""), reference: "method", object: subject(split[2]!) };
  }
  const target = subject(text);
  if (habitual.test(target)) return { target: target.replace(habitual, ""), reference: "method" };
}

function singleMethod(text: string) {
  return text.replace(/^(?:首先|先)(?=按|依|照|以)/, "")
    .replace(/^按(?:照)?([^，,。；;]{2,16}?)(?:来)?(?:排序|排列|排)$/, "按$1排");
}

// A short reference can repeat the activity verb in front of an
// explicitly chosen object, e.g. “看原声” after “看电影时偏好原声”.
// Keep the whole object, including any restrictions and negation.
function namesMethod(event: Withdrawal, activity: string, method: string) {
  const choice = subject(method).replace(habitual, "");
  const target = event.target;
  if (event.object) {
    const name = subject(activity);
    return (name === event.object || activityObject(name) === event.object ||
      name === target[0] + event.object) && singleMethod(choice) === singleMethod(target);
  }
  if (target === choice) return true;
  const object = choice.replace(/^(?:选择|挑选|选|挑)/, "");
  const verb = target.slice(0, target.length - object.length);
  return object.length >= 2 && verb.length > 0 && verb.length <= 2 && target === verb + object &&
    subject(activity).startsWith(verb);
}

function refersToMethod(event: Withdrawal, text: string) {
  const frame = methodFrame(text);
  if (frame) return namesMethod(event, frame[1]!, frame[2]!);
  const short = shortMethod(text.trim().replace(ending, ""));
  if (short?.object && event.object) return namesMethod(event, short.object, short.target) ||
    namesMethod(short, event.object, event.target);
  return namesMethod(event, "", text);
}

const methodFrame = (text: string) =>
  /^([^，,。；;]{2,42}?)(?:的时候|时(?!间|长|候|段|机))[，, ]*(.+)$/u.exec(text);

// Compare a complete action in its own activity. Keep numbers, object,
// order and restrictions intact even when the user moves the activity
// from the start of a sentence to the end.
function actionFrame(text: string) {
  const line = text.trim().replace(ending, "");
  const zh = methodFrame(line);
  if (zh) return { activity: zh[1]!.replace(/^我?(?:现在|以后|如今|今后|往后)?我?在?/, ""), method: zh[2]! };
  if (!/\b(?:before|after)\b/i.test(line)) return englishScope(line);
}

function actionName(text: string) {
  return text.normalize("NFKC").trim().toLowerCase().replace(ending, "")
    .replace(/^我?(?:每次|总是|通常|一般|经常|习惯于?|喜欢|偏好|都会|平时){0,3}/, "")
    .replace(/^(?:i )?(?:always |generally |usually |typically |normally |prefer (?:to )?|like (?:to )?)?/, "");
}

function stoppedChoice(text: string) {
  if (text.length > 160 || !/不再|已经不|现在不|\b(?:any ?more|no longer)\b/i.test(text) || endedMethod(text)) return;
  const frame = actionFrame(text);
  const clause = (frame?.method ?? text).trim().replace(ending, "");
  // A named preference for an object already has its own withdrawal
  // path. An unscoped step can refer only to the action just stated.
  if (!frame && /不再(?:喜欢|偏好)|^I no longer (?:prefer|like)\b/i.test(clause)) return;
  const zh = /^我?(?:现在|如今|以后|今后|往后)?我?(?:已经不再|不再|(?:已经不|现在不)(?=.+了$))([^，,。;；!?！？]{2,64}?)了?$/.exec(clause);
  const en = /^I no longer ([a-z][a-z -]{2,80})$/i.exec(clause) ??
    /^I (?:do not|don['’]t) ([a-z][a-z -]{2,80}) any ?more$/i.exec(clause);
  const action = zh?.[1]?.replace(/^需要(?=.{2})/, "") ?? en?.[1];
  if (!action || /这|那|固定|习惯|偏好|再|或者|而是|^(?:有|对|在|是|希望|需要|想要|能|会|太|像|用旧)/.test(action) ||
      /\b(?:this|that|it|these|those|do|have|need|want|would|could|always|usually|only|and|but|if|unless|except|instead|when|while|as)\b/i.test(action)) return;
  const target = actionName(action);
  if (target.length >= 2) return { target, activity: frame?.activity };
}

function sameChoice(event: Withdrawal, activity: string, method: string) {
  return event.stoppedIn?.toLowerCase() === activity.toLowerCase() && event.target === actionName(method);
}

// This holds only the working copy. A delayed reference cannot retire
// a receipt or support any proposal. It can keep its immediate antecedent
// out of a request without changing the 45-second linking limit.
const withheld = new WeakSet<Turn>();
export const withheldFromReview = (turn: Turn) => withheld.has(turn);
// Local-only, after speaker and refusal filtering. A cancellation can
// qualify the preceding turn even when no positive material survived.
const endings = new WeakMap<Turn, string>();
export const localEnding = (turn: Turn) => endings.get(turn);
function holdAdjacent(turns: Turn[], index: number, admissible: (text: string) => boolean) {
  const previous = turns[index - 1];
  if (previous?.role !== "user") return;
  const gap = Date.parse(turns[index]!.created_at ?? "") - Date.parse(previous.created_at ?? "");
  const text = previous.text.trim().replace(ending, "");
  if (!(gap > 45_000) || !text || text.length > 96 || !admissible(text) || !withdrawalIntent(text) ||
      neutral.test(text) || action.test(text)) return;
  withheld.add(previous);
  const first = turns[index - 2];
  if (first?.role !== "user" || !first.text || !admissible(first.text) || !withdrawalIntent(first.text)) return;
  const reference = shortMethod(text);
  if (first.text === previous.text || reference && refersToMethod(reference, first.text)) withheld.add(first);
}

// Suppressing a questionable quote is less consequential than withdrawing
// an existing draft. Require the entire activity, or activity and field,
// and never match an arbitrary substring of an unrelated activity/method.
function targetsDraft(event: Withdrawal): WithdrawalVeto {
  return (activity, attribute, method) => {
    if (event.stoppedIn) return sameChoice(event, activity, method);
    if (event.reference === "method") return namesMethod(event, activity, method);
    const name = subject(activity);
    const field = subject(attribute);
    const choice = subject(method.replace(/^用\s+/, ""));
    if (!name) return !event.context && !!choice && event.target === choice;
    const matches = (target: string) => target === name || sameActivity(name, target, true) || !!experience(activity, method)?.(target);
    if (event.context) return matches(event.context) && event.target === choice;
    if (matches(event.target) || event.target === subject(activity + " " + method)) return true;
    if (!field) return false;
    // In Chinese a field may be named directly on the object without
    // repeating the leading verb, e.g. 挑防潮袋 -> 防潮袋的图案.
    const object = activityObject(name);
    return event.target === subject(activity + " " + attribute) || event.target === object + field;
  };
}

export function withdrawalAt(turns: Turn[], index: number, admissible: (text: string) => boolean): Withdrawal | undefined {
  const text = withdrawalClause(turns[index]!.text);
  const pointer = previousRuleChange(text);
  const refers = pointsToChoice(text) && namedSubject(text).length >= 2;
  const remainder = pointer?.remainder;
  if (pointer?.previous) return { target: subject(pointer.previous), reference: "rule", remainder };
  const stop = !pointer && !refers && stoppedChoice(text);
  if (stop) {
    if (stop.activity) return { target: stop.target, stoppedIn: stop.activity };
    const prior = preceding(turns, index, admissible);
    const original = prior && actionFrame(prior.text);
    if (original && actionName(original.method) === stop.target) {
      return { target: stop.target, stoppedIn: original.activity, reference: "method" };
    }
    return { target: "" };
  }
  const named = !pointer && endedMethod(text);
  if (named) {
    if (named.object) return named;
    const prior = preceding(turns, index, admissible);
    const frame = prior && methodFrame(prior.text);
    if (frame && singleMethod(subject(frame[2]!)) === singleMethod(named.target)) {
      return { ...named, object: subject(frame[1]!) };
    }
    return { target: "", remainder: named.remainder };
  }
  if (!pointer && !refers && !action.test(text)) return;
  const last = text.split(/[。！!；;]|\.(?=\s)/).at(-1)!.trim();
  if (last !== text && !pointer) {
    if (!action.test(last)) return;
    // A final “scratch that” in a multi-sentence message refers to its
    // own context, never an unrelated user message before it.
    return { target: bare.test(last) ? "" : namedSubject(last) };
  }
  if (pointer || refers || bare.test(text)) {
    const prior = preceding(turns, index, admissible);
    if (!prior && (pointer || /偏好|习惯|默认|\b(?:preference|default)\b/i.test(text))) holdAdjacent(turns, index, admissible);
    // An unresolved short action cannot fall back to a cross-chat pointer.
    if (!prior || /(?:聊聊|说说|换个|顺便|然后|接着|帮我|请问|怎么|看看|谈谈|别的|\b(?:talk|discuss|instead|next|please|what|how)\b)/i.test(prior.text)) return { target: "", remainder };
    const target = subject(prior.text);
    if (target.length < 2 || /^(?:上次|以前|之前|原先|刚才|上面|那句|那个|这个|this|that|it|previous|earlier)$/i.test(target)) return { target: "", remainder };
    if (pointer || refers) return { target, from: prior.turns, reference: "rule", remainder };
    // A speaker can restate a method with a different habitual adverb.
    // This short reference has no independent scope in a second chat.
    return { ...shortMethod(prior.text) ?? { target }, from: prior.turns };
  }
  const target = namedSubject(text);
  if (target.length < 2) return;
  // “录音那事 / WAV 不要了” names both the activity and the obsolete
  // value. Do not infer a global ban on WAV in other activities.
  if (/(?:不要了|不用了)$/.test(text)) {
    const prior = preceding(turns, index, admissible);
    if (prior && /(?:那事|这事|那件事|的偏好|的默认)$/.test(prior.text)) {
      return { target, context: subject(prior.text), from: prior.turns };
    }
  }
  return { target };
}

// A shared activity may introduce several independently stated fields.
// Retain the original offsets with spaces at a removed field. Dependent
// steps and conditions are indivisible, even when separated by commas.
function retainFields(text: string, matches: (text: string) => boolean) {
  const head = /^([^，,。;；]{2,40}?(?:的时候|时)[，, ]*)(.+)$/u.exec(text);
  if (!head) return;
  const fields = [...head[2]!.matchAll(/[^，,；;]+/gu)];
  if (fields.length < 2 || fields.length > 4 || fields.some(field =>
      !/^\s*[^我你他她时\s，,。;；]{2,12}?我?(?:偏好|偏爱|喜欢|习惯|常用|惯用|默认|选用|使用|用|选)[^。;；]{2,48}[。！!]?$/u.test(field[0]))) return;
  const retained = fields.filter(field => !matches(head[1]! + field[0]));
  if (retained.length === fields.length) return text;
  if (!retained.length) return "";
  let result = head[1]!;
  let end = 0;
  for (const field of retained) {
    if (end) result += head[2]![end++];
    result += " ".repeat(field.index - end) + field[0];
    end = field.index + field[0].length;
  }
  return result;
}

// A standalone assertion following a completed method may have a
// different object. Its withdrawal cannot retire the preceding method.
function separateDeclaration(run: Turn[]) {
  const last = run.at(-1)?.text;
  if (!last || run.length < 3 || !closesMethod(run.at(-2)!.text) || !/[。！.!]$/.test(last.trim())) return false;
  const prior = run.slice(0, -1).map(t => t.text).join("");
  const object = /^(?:我的?)?(.{2,28}?)(?:(?:我|本人)(?:一直|一向|习惯|平时|每次|通常|总是|喜欢|向来|偏好)|(?:时|的时候)[，, ]*我(?:一直|习惯|通常|总是|喜欢))/.exec(last)?.[1];
  return !!object && !/^(?:[这那他她]|然后|另外|接着|最后|如果|但是|但|否则|只|还有)/.test(object) &&
    !prior.includes(object) && /(?:习惯|一直|喜欢|通常|总是|偏好|默认).{2,}/.test(prior);
}

// Walk backwards so a later declaration of the same words can stand on
// its own. Resolve every event before deduplication, including identical
// short verbs sent in different contexts. Only cloned turns are changed.
export function removeWithdrawn(sessions: ConversationProfileSource[], events: Map<Turn, Withdrawal>,
    invalid: Set<string>, statements: (text: string) => string[], trace?: WithdrawalTrace) {
  if (!events.size) return;
  const boundary = new Set(events.keys());
  for (const event of events.values()) event.from?.forEach(t => boundary.add(t));
  const groups = new Map<Turn, Turn[]>();
  const timeline = sessions.flatMap(s => {
    // An old declaration may itself have been split. Retire all parts of
    // a verified continuation together, without altering the quotations.
    const runs = fragmentRuns(s.turns.map(t => boundary.has(t) ? { ...t, text: "" } : t));
    for (const run of new Set(runs.values())) {
      const linked = separateDeclaration(run) ? run.slice(0, -1) : run;
      if (continuesFragments(linked.map(t => t.text))) groups.set(linked.at(-1)!, linked);
    }
    let at = Date.parse(s.turns.find(t => t.created_at)?.created_at ?? s.updated_at ?? "") || 0;
    return s.turns.flatMap((t, i) => {
      if (t.role !== "user") return [];
      at = Date.parse(t.created_at ?? "") || at;
      const event = events.get(t);
      const next = s.turns[i + 1];
      if (event?.from && next?.role === "user") {
        const gap = Date.parse(next.created_at ?? "") - Date.parse(t.created_at ?? "");
        if (!(gap < 0 || gap > 45_000)) event.next = next;
      }
      return [{ s, t, at }];
    });
  }).sort((a, b) => a.at - b.at);
  const active = new Map<string, Withdrawal[]>();
  const record = (turn: Turn, event?: Withdrawal) => {
    if (sessions.length !== 1 || !trace?.retired || !event?.target) return;
    const list = trace.retired.get(turn) ?? [];
    list.push(targetsDraft(event));
    trace.retired.set(turn, list);
  };
  const hide = (turn: Turn) => { turn.text = ""; trace?.removed.add(turn); };
  for (const { s, t } of timeline.reverse()) {
    const partition = (s.partition_id ?? "") + "\n";
    const chat = partition + s.session_id;
    const event = events.get(t);
    // A same-turn replacement is subject to later events but not its own.
    const localEnd = active.get(chat)?.length ?? 0, sharedEnd = active.get(partition)?.length ?? 0;
    if (event) {
      const add = (scope: string, value: Withdrawal) => {
        const list = active.get(scope) ?? [];
        list.push(value);
        active.set(scope, list);
      };
      if (event.stoppedIn) {
        add(chat, event);
        const start = Date.parse(t.created_at ?? s.updated_at ?? "");
        if (start && !event.reference) add(partition, { ...event, crossChatAfter: start });
      } else if (event.target) add(event.from || event.reference ? chat : partition, event);
      // Resolve a split reference only inside its own chat. A complete
      // named subject can then retire older evidence in the same reader
      // and partition if both observations have an actual time.
      if (event.from && !event.reference) {
        const at = Date.parse(t.created_at ?? s.updated_at ?? "");
        const start = Date.parse(event.from[0]?.created_at ?? s.updated_at ?? "");
        if (at && start && start <= at) {
          add(partition, {target: event.target, context: event.context, crossChatAfter: start});
        }
      }
      const declaration = event.from?.[0]?.text;
      event.from?.forEach(part => {
        if (trace && event.target && part.text) {
          const key = chat + "\n" + part.text;
          trace.withdrawn.set(key, 1 + (trace.withdrawn.get(key) ?? 0));
        }
        record(part, event);
        hide(part);
      });
      invalid.add(s.session_id);
      if (!event.remainder) {
        // An exact action was already resolved here. A later fuzzy match
        // on a shared verb cannot veto another field of the same activity.
        if (!event.stoppedIn && t.text && t.text.length <= 320) endings.set(t, t.text);
        hide(t);
        continue;
      }
      t.text = event.remainder;
      trace?.amended.add(t);
      if (declaration && trace) trace.replacements.set(t, declaration);
    }
    if (!t.text || !active.has(partition) && !active.has(chat)) continue;
    const local = active.get(chat) ?? [];
    const shared = active.get(partition) ?? [];
    const at = Date.parse(t.created_at ?? s.updated_at ?? "");
    // Capture the right-hand bounds. The backwards scan appends earlier
    // events afterwards, which must never veto a subsequent declaration.
    const matchKey = (key: string, scope?: Scope, raw?: string) => {
      let frame: ReturnType<typeof actionFrame>;
      const find = (list: Withdrawal[], end: number) => {
        for (let i = end - 1; i >= 0; --i) {
          const item = list[i]!;
          if (item.stoppedIn) {
            if (!raw || item.crossChatAfter && !(at < item.crossChatAfter)) continue;
            frame ??= actionFrame(raw);
            if (frame ? sameChoice(item, frame.activity, frame.method) : scope && sameChoice(item, scope.name, raw)) return item;
            continue;
          }
          if (item.reference === "method") {
            if (raw && refersToMethod(item, raw)) return item;
            continue;
          }
          if ((!item.crossChatAfter || at < item.crossChatAfter) && contains(key, item.target, scope) &&
              (!item.context || contains(key, item.context))) return item;
        }
      };
      return find(local, localEnd) ?? find(shared, sharedEnd);
    };
    // A model can copy a valid value yet claim it under a withdrawn field
    // on the same object. Keep this check local, outside the wire sample.
    trace?.vetoes.set(t, (activity, attribute, method) => {
      const scope = { name: subject(activity) };
      const match = matchKey(subject(activity + " " + attribute + " " + method), scope, method) ??
        matchKey(subject(activity + " " + method), scope, method);
      record(t, match);
      return !!match;
    });
    const matches = (text: string) => {
      const key = subject(text);
      const match = matchKey(key, englishScope(text), text);
      record(t, match);
      if (match?.next && !trace?.replacements.has(match.next)) trace?.replacements.set(match.next, text);
      return !!match;
    };
    const run = groups.get(t);
    if (run && run.some(part => matches(part.text))) {
      run.forEach(hide);
      invalid.add(s.session_id);
      continue;
    }
    // An embedded semicolon can also separate fields with a shared
    // heading. Only split it at the statement level for a new assertion.
    const fields = retainFields(t.text, matches);
    const parts = fields === undefined ? statements(t.text) : [t.text];
    const retained = fields === undefined ? parts.map(part => retainFields(part, matches) ?? (matches(part) ? "" : part)) : [fields];
    if (retained.every((part, i) => part === parts[i])) continue;
    invalid.add(s.session_id);
    if (trace) {
      const key = chat + "\n" + t.text;
      trace.withdrawn.set(key, 1 + (trace.withdrawn.get(key) ?? 0));
    }
    if (!retained.some(Boolean)) hide(t);
    else {
      // Keep the surviving clauses at their original positions. Never
      // concatenate the end of one clause with the start of another.
      let end = 0;
      let result = "";
      for (const [i, part] of parts.entries()) {
        const start = t.text.indexOf(part, end);
        if (start < 0) { result = ""; break; }
        if (retained[i]) result += t.text.slice(end, start) + retained[i];
        else result += " ".repeat(start + part.length - end);
        end = start + part.length;
      }
      t.text = result.trim().replace(/^[，,。;；.!！ ]+/, "");
      trace?.amended.add(t);
    }
  }
}
