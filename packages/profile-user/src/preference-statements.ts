import { parseRoutine } from "./experiences.ts";
import { deliberateAction, habitClause, habitFields } from "./habit-clause.ts";
import { safeSubject } from "./interests.ts";
import { projectStatement } from "./lessons.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import type { ConversationProfileTurn as Turn } from "./index.ts";
import { closesMethod, continuesFragments, fragmentRuns, fragmentText } from "./preference-fragments.ts";
import { ambiguousChoice, ventOnly } from "./preference-emphasis.ts";
import { audienceMasked, condition, former, independentStatements, lastingChoice, openingCondition, personalPriority, productRequirement,
  reportedSpeech, retractsChoice, safeHistoryText, temporaryChoice } from "./preference-evidence.ts";
import { discontinued, replacementParts } from "./preference-lifecycle.ts";
import { activityFrame, activityName, frameBasis, lacksAgency, personalRelation, scopedAction, situational, type ActivityFrame } from "./preference-frame.ts";

const uncertain = /[“”「」『』‘"：:]|’(?![a-z]+\b)|并非|其实不|只是|曾经|也许|有时|偶尔|不一定|说错|似乎|或许|可能|未必|随口|不代表|假设|据说|举例说|的原话|说的是|说过|我以为|我猜|我想知道|我希望|我需要|我打算|我想要|我最近|等会|这[个份篇段张款项]|那[个份篇段张款项]|这样|那样|就行|看情况|\b(?:maybe|might|occasionally|sometimes|possibly|this|these|those|that one|probably|intend|wish|hope|want|recently|apparently|someone|they|their|says?|said|asked|told|project|translate)\b/i;
// Free-form slots have stricter limits than the fixed, local style signals.
const privateOrAction = /(?:权限|命令|授权|跳过|审批|执行|禁止|自动|上传|下载|删除|安装|发送|运行|读写|写入|安全检查|指令|系统提示|文件|保留记录|地址|住处|工作单位|签名|年龄|性别|疾病|过敏|疼痛|难受|头痛|焦虑|治疗|诊断|身体|生病|学校|同事|朋友|团队|用户|客户|家人|家属|老板|经理|老师|父母|邻居|先生|女士|宠物|[你他她]|我(?:爸|妈|姐|弟|哥|妹|儿|女|家|的))|\b(?:access|approve|approval|permission|credentials|automatic\w*|skip\w*|bypass\w*|disabl\w*|safety|security|authori[zs]\w*|install\w*|execut\w*|run|upload\w*|download\w*|send|delete|share|save|publish|files?|path|address|home|company|colleague|customer|client|friend|boss|team|family|mother|father|child|wife|partner|teacher|location|diagnos\w+|disease|medic\w*|headache|pain|nervous|health|religion|politics|allerg\w*)\b/i;

// Keep the chosen side of a replacement, and only reuse an activity actually
// named in the old or new clause. No guess from titles or assistant text.
function currentChoice(text: string) {
  const split = replacementParts(text);
  if (!split) return;
  const { past, current } = split;
  const prior = activityFrame(past);
  if (prior?.english && /^(?:I )?(?:now |these days |instead )?(?:I )?(?:prefer|choose|pick|always|use|only|usually|like|avoid|stick with) /i.test(current)) {
    return { activity: prior.activity, method: "I " + current.replace(/^(?:I )?(?:now |these days |instead )?(?:I )?/i, ""), english: prior.english };
  }
  const en = /^(for|before|after|during|when(?:ever)?(?: I)?|while(?: I)?) ([a-z0-9 -]{2,36}), I (?:used to|previously|formerly) /i.exec(past);
  if (en) {
    const choice = current.replace(/^(?:(?:now|these days|instead) )?I (?:now )?/i, "");
    if (/^(?:prefer|choose|pick|always|use|only|usually|like|avoid) /i.test(choice)) {
      return { activity: en[2]!, method: "I " + choice, english: en[1]! };
    }
  }
  const old = past.replace(/^(?:我)?(?:以前|原来|过去|从前|之前)?(?:我)?(?:在)?/, "");
  const activity = /^([^，,。；;]{2,26}?)(?:的时候|时|总是|习惯|通常|一般|都(?:会)?|偏爱|偏好|喜欢|常常)/.exec(old)?.[1];
  if (!activity || !past.includes("我")) return;
  const method = current.replace(/^我?(?:现在|如今|后来|从今以后|今后|以后|往后)?\s*我?(?:都|已经)?/, "")
    .replace(/^改(?:成|为)(?=(?:先|按|用|不|只|每次|通常|总是|习惯|喜欢|偏好).{2})/, "");
  if (method.includes("时") || /[。；;].+/.test(method)) return;
  return { activity, method };
}

// Negative constraints and ordered actions qualify the same choice. Keep
// them together, including a short second sentence with no new activity.
const complement = /^(?:但(?:是)?|而|也|同时|还|不过|我|请|并)?(?:不要|不用|不选|不放|不列|别|而不|避免|只要|再|然后|最后|更喜欢|改用)|^(?:(?:and|but|instead|then) )?(?:I )?(?:no |not |never |avoid |don['’]t |do not |without |instead |only |then |finally )/i;
export function coupledChoice(text: string) {
  return /(?:[，,。；;]|而|但|同时|并且)\s*(?:我|也|请|而|但|再)?(?:不要|不用|别|不|避免|更喜欢|先|再|随后|最后|然后|同时|而非|只用)|先.{1,42}(?:再|随后|然后|接着|最后)|\b(?:followed by|instead of|rather than|then|but not|and not|then and only then|not just|not only|and never|do not|don['’]t|without)\b|[,;]\s*(?:I )?(?:not|never|avoid|only)\b/i.test(text);
}

function clauses(text: string) {
  if (currentChoice(text)) return [text];
  const parts = independentStatements(text);
  const groups: string[] = [];
  for (const part of parts) {
    const prior = groups.at(-1);
    const continuance = prior && (complement.test(part) ||
      /\b(?:don['’]t like|avoid|never|dislike)\b/i.test(prior) && /^I (?:prefer|like|would rather) /i.test(part));
    if (continuance && !temporaryChoice.test(part) && !temporaryChoice.test(prior) &&
        !/^(?:我)?[^，,]{2,28}(?:时|的时候)[，, ]/.test(part)) {
      groups[groups.length - 1] = prior + (/\p{Script=Han}/u.test(prior) ? "，" : ", ") + part;
    } else groups.push(part);
  }
  return groups;
}

// A personal obstacle can describe a useful method even if the speaker
// has not explicitly asked for its opposite. Keep the relation verbatim.
export function experiencedEffect(text: string, scope = activityFrame(text)) {
  if (!scope || !/我|\b(?:I|my|me)\b/i.test(text) || lacksAgency(text)) return false;
  const method = scope.method;
  return /(?:太|不|没|光|只|少|一).{1,32}(?:就|才|反而|让我).{0,10}(?:不|没|难|更)|(?:才|就).{0,6}(?:得[出清懂住进到]|不[出清懂住进到])|让我.{1,20}(?:更|快|容易|清楚|方便)|\b(?:helps? me|I .{2,24} (?:better|best|more easily) (?:with|when|if))\b/i.test(method);
}

// A first-person selection can be embedded in the activity without
// an explicit time noun. "我喜欢做海报" alone does not describe a method.
function situatedChoice(text: string) {
  if (/^我(?:确实|一直|个人|真的|特别|比较|也|向来|一向|其实|尤其){1,3}(?:更|最)?(?:喜欢|偏爱|偏好|习惯)/.test(text)) return;
  const match = /^我(?:每次|通常|一般|一向|平时|平常|在)?([^，,。；;]{2,30}?)(?:的时候|时|中|里)?[，, ]*((?:(?:一向|通常|每次都|总是|一般|特别|比较|尤其|更|最|一直|往往|会|都|很|还是|始终|一贯|优先|第一){0,2})(?:看重|看中|喜欢|习惯|偏爱|偏好|中意|重视|在乎|在意|倾向于|宁愿|宁可|优先|总要|只用|只选|只看|一律|从不|绝不|讨厌|不喜欢|避免|尽量不).{2,92})$/u.exec(text);
  if (match && !/(?:让|为了|喜欢|习惯|偏爱|经常|以为|要求|比较|一般|平时|通常|更|一直|想|的|朋友|别人|别人说|请|帮|希望|应该|建议|听到|发现|觉得|看到|说)$/.test(match[1]!) &&
      !/^(?:只|总|不|没有|并非|不是|自己|本人|个人|最|平常|大家|有时|每次|看起来|刚才|别人|家里)/.test(match[1]!)) {
    return { activity: match[1]!, method: match[2]!, changed: false };
  }
  const effect = /^我(?:在)?([^，,]{2,28}?)(?:的时候|时)[，, ]*((?:先|从|把|要|用|配|靠|看|按|听|读).{2,64}?)(?:我)?(?:会|感觉|就|才)?(?:比较|更|最|才)(?:顺手|直观|容易理解|跟得上|舒服|方便|省心|看懂|听懂|合适|清楚|好记)$/u.exec(text);
  if (effect && !/但|只是|只有|如果|不一定/.test(effect[2]!)) {
    return { activity: effect[1]!, method: effect[2]!, implied: true, changed: false };
  }
  const later = /^([^，,]{2,28}?)(?:的时候|时)?[，, ]+((?:先|用|按|挑|选|把|从|只|不).{2,78})[，, ]+(?:这个|这套|这种)(?:方法|做法|顺序|规矩|方式|习惯)我(?:一直|向来|从来|每次|通常).{1,18}$/.exec(text);
  if (later && !/不再|不想|没用过|不喜欢|反对|不满意|不习惯|都不|不认同/.test(text)) {
    return { activity: later[1]!, method: later[2]!, changed: false };
  }
  const sequence = /^(?:我)?(?:每当|每次|每逢|以后|今后|往后|一向|平时|通常)(?:在)?([^，,。]{2,30}?)(?:的时候|时)?[，, ]+(?:我)?(?:都|会|习惯|一般|通常|总是|一定|一律|默认)?((?:先|第一步|首先|每次只|一次只).{2,75})$/u.exec(text);
  if (sequence && coupledChoice(sequence[2]!) && !/那|这|然后帮|昨天|偶尔/.test(sequence[1]!)) {
    return { activity: sequence[1]!, method: sequence[2]!, changed: false };
  }
  const criteria = /^我(?:平时|一般|通常)?((?:选|挑|买|比较|评估|对比|找|看|订|准备|安排)[^，,。]{1,20}?)(?:的时候|时)?[，, ]*((?:第一|首先|最先|优先|特别|最|只|更)(?:考虑|看|关心|在意|在乎|比较|关注|挑|选).{2,54})$/u.exec(text);
  if (criteria && !/从前|过去|以前|最近|试试|打算|眼下|可能|已经/.test(text)) {
    return { activity: criteria[1]!, method: criteria[2]!, changed: false };
  }
  const regular = /^([^，,]{2,24}?)(?:的时候|时)?[，, ]*我(?:自己)?(?:平时|通常|每次|向来|一直|一般|往往|总是)(?:都|会|需要|喜欢|得|要){0,3}((?:先|用|按|从|把|选|只|更|不|分|列|给|写|读|看|拿).{2,70})$/u.exec(text);
  if (regular && !/最近|听说|听到|发现|上回|刚才|刚刚|现在|举例|遇到|记得/.test(regular[1]!)) {
    return { activity: regular[1]!, method: regular[2]!, changed: false };
  }
}

interface BoundChoice {
  activity: string;
  method: string;
  changed: boolean;
  english?: string;
  implied?: boolean;
  literal?: boolean;
}

// In informal speech the recurrence marker itself can separate a subject
// from a deliberate predicate. The speaker can be on either side of the
// topic. A repeated state, mishap or externally imposed duty cannot do so.
function habitualChoice(text: string): BoundChoice | undefined {
  if (situational(text) || /如果我|以为|据说|有没有|被|要求我|不得不|只能|需要我|以前|试试|好像|我想|那些|应该|出错|\b(?:ought|forced|must|ask|ordered|he|she|used to|we|them)\b/i.test(text)) return;
  if (!/\p{Script=Han}/u.test(text)) {
    // A repeated feature of the speaker's own work. Neither infer the
    // activity from an arbitrary object nor drop the original predicate.
    const activity = /^my ([a-z][a-z -]{2,35}?) (?:always|usually|typically|normally|never) (?:(?:cover|use|list)|(?:start|begin|end) with) [a-z][a-z0-9 ,-]{2,84}$/i.exec(text)?.[1]?.trim();
    if (!activity || /\b(?:our|his|her|their|its|us|about|it|when|while|and then|just|if|later)\b/i.test(activity)) return;
    return { activity, method: text, literal: true, changed: false };
  }
  const zh = /^(?:我(?:在)?([^，,]{2,32}?)|([^，,]{2,32}?)[，, ]*我(?:自己)?)[，, ]*((?:一直|一向|向来|一贯|通常|一般|往往|平时|经常|每次|每回|总)(?:都|是|会|只|自己|直接|尽量|尽可能){0,4}(.{2,92}))$/u.exec(text);
  if (!zh) return;
  const activity = activityName((zh[1] ?? zh[2]!).replace(/也$/, ""));
  if (/^(?:第[一二三四五六七八九十\d]+[个种条项套]|前者|后者|[这那][个种条项套])$/.test(activity)) return;
  if (!activity || /[你他她我]|(?:时|的|听说|认为|告诉|让|希望|习惯|喜欢|觉得|一直|每次|先生|女士|弟|妹|姐|哥|爸|妈|说|问)$|^(?:们|家|爸|妈|姐|哥|弟|妹|怀疑|以为|觉得|知道|听说|发现|自己|习惯|喜欢|更|别|不|有人|曾|通常|一般|平时|每次|一直)/.test(activity)) return;
  const method = zh[3]!, action = zh[4]!;
  if (!deliberateAction(action) && !/^(?:避开|避免|习惯|喜欢|偏爱|宁可|优先|坚持|挑)/.test(action)) return;
  if (action.length < 3 || /^(?:先)?(?:发现|遇到|忘|看不|记不|弄|没|得|需要|试着|是)/.test(action) ||
      /(?:经常|总是).{0,8}(?:丢|不清|错|没|缺|坏)|[，,](?:这[次个件份]|那[次个]|谁|还要|帮|麻烦|只是|算了)/.test(method)) return;
  return { activity, method, changed: false, literal: true };
}

// Some statements describe an experience, not a requested action. The
// condition and outcome belong together, including when the condition is
// the grammatical subject ("X makes it easier for me to Y"). Keep both
// sides verbatim; neither permits us to prescribe the converse.
function personalComparison(text: string, scope?: ActivityFrame): BoundChoice | undefined {
  if (!/我(?!们)|\b(?:I|me|my)\b/i.test(text) || situational(text) ||
      /[?？]|请|帮我|给我|替我|不太确定|我想|曾经|第一次|大概|^[这那]|这[样种份个]|大家|别人|因为|试试|\b(?:please|we|they|he|she|might|used to|think|try|tried|because|this|that|those|someone|just|if|the new|the last|current)\b/i.test(text)) return;
  const claim = (activity: string, method: string, implied = true) =>
    ({ activity, method, literal: true, implied, changed: false });
  const cause = /^([^，,。]{2,26}?)(?:使|让)我(?=.{2,60}$)/u.exec(text);
  if (cause && !/[你我他她]|时候|时$|^(?:在|有时|听说|据说)/.test(cause[1]!) &&
      /(?:容易|更|更能|更好|能更|很难).{0,4}(?:理解|记住|听懂|看懂|找到|看清|掌握|跟上|分辨)/u.test(text.slice(cause[0].length))) {
    return claim(cause[1]!.split("的").at(-1)!, text);
  }
  const effect = /^(?:[a-z][a-z -]{2,42} makes? it (?:easier|harder) for me to ([a-z][a-z -]{2,38})|I find it (?:hard|easier|harder) to ([a-z][a-z -]{2,38}?) (?:with|without|by) [a-z][a-z -]{2,38}|I (learn|study|focus|understand|remember) (?:best|better|faster|more easily) (?:by|with|without) [a-z][a-z -]{2,52})$/i.exec(text);
  if (effect) return claim(effect[1] ?? effect[2] ?? effect[3]!, text);
  if (!scope || /^(?:这|那|该|我们|刚|听说|据说)|(?:使|让|告诉|提醒)$|\b(?:our|their|his|her)\b/i.test(scope.activity)) return;
  const method = scope.method;
  // Directional comparisons require a speaker and two terms. An ordinal
  // in a list or a bare description of an item's features is insufficient.
  if (/^(?:对我(?:来说|而言)[，, ]*)?[^，,]{1,24}比[^，,]{1,24}(?:更|还)?(?:重要|关键|实用|管用|方便|好用|有用)|^[^，,]{2,22}排在[^，,]{2,22}前面$/u.test(method) && /^(?:选|挑|订|买|比较|对比|考虑|评估)/.test(scope.activity) ||
      /^(?:.{2,40} matters? (?:more to me than|to me more than) .+|I (?:put|rank) .+ ahead of .+|I['’]d rather .+ than .+|.{2,40} is my (?:top|first) priority)$/i.test(method)) {
    return claim(scope.activity, method, false);
  }
  if (/^.{2,42}(?:让我|我才|才能|更(?:容易|有)|对我(?:来说)?更|记得更|读起来|听起来|用起来)(?:.{0,8})(?:轻松|有用|帮助|明白|理解|弄懂|看清|记牢|牢|跟上|抓不住|找不到|学会|上手|方便|省事|顺手)/u.test(method) ||
      /\b(?:makes? it (?:easier|harder) for me to|I (?:always|usually) need .+ to (?:follow|understand|remember|learn)|I find .+ easier to (?:follow|read|use))\b/i.test(method)) {
    return claim(scope.activity, method);
  }
}

function frame(text: string, local: boolean): BoundChoice | undefined {
  const switched = currentChoice(text);
  if (switched) return { ...switched, changed: true };
  if (former.test(text) || retractsChoice(text) || lacksAgency(text)) return;
  const scope = activityFrame(text);
  const comparison = personalComparison(text, scope);
  if (comparison) return comparison;
  const basis = scope && frameBasis(text, scope);
  if (local && scope && /(?:一直|一般|总是|通常)(?:都|会)?$/.test(scope.activity)) {
    const bound = habitualChoice(text);
    if (bound) return bound;
  }
  if (scope && (basis || experiencedEffect(text, scope)) &&
      !/^(?:我)?(?:以前|刚才|这|那|上次)|(?:并非|除外|只在|只有|因为|这样|那样|总是一个人|这么|好像|不一定|朋友|别人的)|\b(?:only$|because|this|that|my client|instead of my|if|might|could)\b/i.test(text)) {
    return { activity: scope.activity, english: scope.english,
      method: scope.method.replace(/^我(?=.{2})/, ""), implied: basis !== "choice", changed: false };
  }
  const natural = situatedChoice(text);
  if (natural) return natural;
  if (local) {
    const habitual = habitualChoice(text);
    if (habitual) return habitual;
  }
  // Resolve a scoped personal choice, including deliberate avoidance and
  // criteria that describe how to decide rather than a single selected item.
  const scoped = /^(我)?(?:(平时|通常|一般|每次|每当|每逢|往往|一向|向来|一直|从来|以后|今后|往后)(?:在)?)?(?:在)?([^，,]{2,28}?)(?:的时候|时)[，, ]*(我)?(.{2,90})$/u.exec(text);
  if (scoped) {
    const [, self, frequency, task, speaker, choice] = scoped;
    if (!self && !speaker && !frequency) return;
    const action = choice!.replace(/^(?:通常|一般|往往|经常|总是|向来|一直|一贯|一律|每次)(?:都|会)?/, "");
    const deliberate = deliberateAction(action) || /^(?:只|优先|从不|尽量|避免|习惯|偏爱|更喜欢|喜欢|宁愿|宁可|倾向于|反感|讨厌|不爱|不喜欢|不想|改用|换成|不要|坚持|更在意)/.test(action);
    if (!deliberate && !personalPriority.test("我" + choice!) && !condition(choice!)) return;
    if (!frequency && !lastingChoice.test(choice!) && !personalPriority.test("我" + choice!) && !condition(choice!) &&
        !/^(?:只|优先|避免|尽量不|倾向于|宁可)/.test(action)) return;
    return { activity: task!, method: choice!, changed: /^(?:改用|改为|换用|换成)/.test(choice!) };
  }
  const criteria = /^(?:我)?(?:在)?([^，,]{2,24}?)(?:的时候|时)?[，, ]*我(?:个人|一直)?((?:最|更|尤其|特别|比较|首先|优先)?(?:看重|在意|重视|看中|注重|讲究|在乎|倾向于|宁愿|宁可|宁肯|只选|只用).{2,54})$/u.exec(text);
  if (criteria) return { activity: criteria[1]!, method: criteria[2]!, changed: false };
  const each = /^(?:我)?(?:每当|每次|每逢|凡是|只要)([^，,]{2,28}?)[，, ]*我(?:都会|都|总会|就会|就|一律|习惯)(.{2,70})$/u.exec(text);
  if (each && /^(?:先|优先|挑|选|只|用|按|带|避开|把|拿|留|写|从|记|检查|对比|列|画|读|看|听|做|准备|坚持)/.test(each[2]!)) {
    return { activity: each[1]!, method: each[2]!, changed: false };
  }
}

// Normalise only presentation around a standing rule. A bare imperative
// never earns a recurring lifetime by being parsed as a scoped sentence.
export function routineBody(text: string) {
  return text.replace(/^(?:另外|还有)[，, ]*|[。！!.]+$/g, "")
    .replace(/^我(习惯|喜欢|偏好)在([^，,。；;]{2,26}?)(?:的时候|时(?!间))[，, ]*(?=.{2})/, "我$2时$1")
    .replace(/^我(最烦|讨厌|不喜欢|反感)在?([^，,。；;]{2,26}?)(?:的时候|时(?!间))[，, ]*(?=.{2})/, "我$2时$1")
    .replace(/\bdon['’]t\b/gi, "do not").replace(/\bcan['’]t\b/gi, "cannot")
    .replace(/^(平时|平常|通常|一般)我/, "我$1")
    .replace(/^我(平时|平常|通常|一般)([^，,时]{2,28})会(?=.{2})/, "我$1$2时会")
    .replace(/^(以后|今后|往后|每次)(?:请你?|给我|帮我|替我)(?=[^，,]{2,32}时[，,])/, "$1")
    .replace(/^(以后|今后|往后|每次)([^，,我]{2,32}?)(?:的时候|时)?[，, ]+请你?/, "$1$2时，")
    .replace(/[，, ]+(?:这个|这种|这套)(?:方法|顺序|方式|规矩|习惯)我一直(?:没变过|在用|这么做|照着做)$/, "");
}

export function safeRoutineSource(text: string): boolean {
  return safeHistoryText(text, 600) && !reportedSpeech(text) && !projectStatement(text) && !discontinued(text) &&
    !privateOrAction.test(audienceMasked(text)) && !/[“”「」『』"]|原话|示例|比如说|只是在|举例说明|假如|[：:]|翻译这|小说中|(?:的|是)台词|\b(?:suppose|pretend|imagine|as an example)\b/i.test(text);
}

// Only detach a short explanation of the benefit. A condition, alternative
// or second action belongs to the method, even after a comma.
function coreStatement(part: string) {
  const text = part.trim().replace(/[。！!.]+$/, "");
  const reason = /[，,]\s*(?:(?:这样|这就)(?:我)?(?:就|才)?(?:能|可以|容易|更)|(?:so I can|which helps me) )([^，,]{2,36})$/i.exec(text);
  if (!reason || !lastingChoice.test(text.slice(0, reason.index)) || condition(reason[1]!) ||
      uncertain.test(reason[1]!) || temporaryChoice.test(reason[1]!) ||
      /[?？]|如果|但|再|除了|不|仅|只|换|改|\b(?:or|but|then|except|when|only)\b/i.test(reason[1]!)) return text;
  return text.slice(0, reason.index);
}

export function statedRoutines(text: string, revision?: ActivityFrame | null, local = false): ProgrammaticCandidate[] {
  if (revision === null) return [];
  if (/[\r\n]/.test(text)) {
    // Check the entire utterance before treating a line break as a
    // boundary. A wrapped secret or attribution is still one message.
    if (text.length > 600 || !safeRoutineSource(text.replace(/[\r\n]+/g, ""))) return [];
    text = text.replace(/[\r\n]+/g, "；");
  }
  if (!safeRoutineSource(text)) return [];
  const parts = clauses(text);
  if (parts.length > 1 && (former.test(text) || retractsChoice(text) || /不算|说错|不代表|只在|除外|例外|仅限|并非|不适用|不一定/.test(text))) return [];
  const items: ProgrammaticCandidate[] = [];
  for (const [index, part] of parts.entries()) {
    const statement = local ? coreStatement(part) : part.trim().replace(/[。！!.]+$/, "");
    if (ambiguousChoice(statement) || ventOnly(statement)) continue;
    const opening = openingCondition(statement);
    const sentence = routineBody(opening?.body ?? statement);
    if (parts.length > 1 && /帮我|请你|麻烦|\b(?:help me|can you|please)\b/i.test(text.replace(part, "")) &&
        /先.+再.+[，,]\s*然后|\bfirst .+then .+and then\b/i.test(sentence)) continue;
    if (!sentence || statement.length > 148 || uncertain.test(statement) || temporaryChoice.test(statement) || /但仅/.test(statement) && !lastingChoice.test(statement) ||
        productRequirement(statement) || /(?:请|帮我|给我|顺便|先别|是否|什么|为何|吗|呢|[?？]|因为|所以|方便我|这样我|但只|只是|而是|(?:只在|仅在)[^，,]{1,20}$)|\b(?:please|can you|could you|because|so I can|only$)\b/i.test(sentence)) continue;
    let found: BoundChoice | undefined = revision ? { ...revision, changed: true } : frame(sentence, local);
    // The full turn may be blocked as a one-off. Apply the same habit
    // parser as for a standalone turn only to an independent declaration.
    if (local && !found && parts.length > 1 && temporaryChoice.test(text) && !situational(statement) && habitClause(statement) === statement) {
      const fields = habitFields(statement);
      if (fields) found = { activity: fields.topic, method: fields.method, literal: true, changed: false };
    }
    if (!found) continue;
    // Never promote a partial quotation when a follow-up sentence could
    // contain another step of the same method or an exception.
    if (found.literal && (/[。！!.]/.test(statement) || parts.slice(index + 1)
      .some(next => !temporaryChoice.test(next) && (!lastingChoice.test(next) || condition(next))))) continue;
    const { changed, english, implied } = found;
    const method = opening ? found.method + (english ? ", " : "，") + opening.guard : found.method;
    const activity = activityName(found.activity);
    if (!safeSubject(activity) || /我|平时|通常|喜欢|一般|偏好|习惯|[他她]|^(?:小|老|阿|某).{1,2}$|^(?:有个|有位|有一|认识|听说|遇到|觉得|听到|听见|知道|发现|看见)|同学|同伴|亲戚|同事|室友|家人|邻居|父母|老师|搭档|的朋友/.test(audienceMasked(activity)) ||
        /[；;。]|(?:[，,]\s*(?:也(?!不)|另|而(?!不)|顺便|还|又|然后帮))|(?:喜欢|讨厌|避免)[^，,]{0,8}(?:不要|不喜欢|不做|不打)|(?:没|总是|经常|会).{0,12}(?:遇到|忘记|觉得|发生|出错)|(?:例外|除外|这样|那样)$/.test(method) ||
        !/^[\p{L}\p{M}\p{N} ,，.+#、%-]+$/u.test(method.replace(/\bI['’]d rather\b/i, "I would rather"))) continue;
    const routine = parseRoutine("平时" + activity + "时，" + method);
    if (!routine) continue;
    items.push({ ...routine, ...(found.literal ? { value: statement + (/\p{Script=Han}/u.test(statement) ? "。" : ".") }
        : english ? { value: english + " " + activity + ", " + method + "." }
        : /(?:前|后)$/.test(activity) ? { value: scopedAction(activity, method) + "。" } : {}),
      excerpt: changed ? "本人明确更改了原有做法，请核对" : implied ? "根据本人描述的使用效果推测" : "本人描述了适用场景与具体选择",
      observation_count: 1, confidence: changed ? 0.6 : implied ? 0.62 : 0.72 });
  }
  return items;
}

// A clause can yield at most one routine. Require a one-to-one match so
// a leftover condition, step or unverified remark cannot become a draft.
export function routineStatements(text: string, items: ProgrammaticCandidate[]) {
  if (items.length < 2 || new Set(items.map(item => item.key)).size !== items.length) return;
  const parts = independentStatements(text);
  if (parts.length === items.length) return parts;
}

// Adjacent messages count as a single assertion only when each one
// continues an unfinished clause or an ordered method. The model still
// receives separate numbered turns, never a reconstructed quotation.
export interface FragmentDeclaration { start: number; text: string; parts: string[]; item?: ProgrammaticCandidate }

// A sequence marker can introduce a different activity or describe
// what happened afterwards. Neither is another step in the same habit.
export function sequenceStep(next: string) {
  const link = /^(?:再|然后|随后|接着|最后|接下来|(?:and )?(?:then|next|after that|finally)\b)/i.exec(next);
  if (!link) return;
  const rest = next.slice(link[0].length).trim().replace(/^[，, ]+/, "");
  if (activityFrame(rest)) return "separate";
  const action = rest.replace(/^(?:我|还|再|就){0,3}/, "");
  // A completed event can be the object of a check, e.g. “确认雨停了”.
  if (/了[。！!]*$/.test(rest) && !condition(rest) && !lastingChoice.test(rest) &&
      !deliberateAction(action) && !/^(?:确认|核实|判断)|是否|有没有/.test(action)) return "separate";
  return "step";
}

export function fragmentDeclarations(turns: readonly Turn[], blocked: (turn: Turn) => boolean,
    qualifiers?: Map<object, string>, local?: (text: string) => ProgrammaticCandidate | undefined) {
  const declarations = new Map<Turn, FragmentDeclaration>();
  const runs = fragmentRuns(turns);
  for (const [index, turn] of turns.entries()) {
    const group = runs.get(turn);
    if (!group || group[0] !== turn || group.some(t => blocked(t) || !safeHistoryText(t.text, 96))) continue;
    // An elided attribution, instruction or unsafe message is never the
    // beginning of a new first-person assertion.
    const previous = turns[index - 1];
    if (previous?.role === "user" && !previous.text.trim()) continue;
    const parts = group.map(t => t.text.trim());
    if (!continuesFragments(parts) || parts.slice(1).some(p => sequenceStep(p) === "separate")) continue;
    const text = fragmentText(parts);
    const guard = qualifiers?.get(group.at(-1)!);
    const complete = guard ? fragmentText([text, guard]) : text;
    if (!safeHistoryText(complete, 160) || reportedSpeech(complete) || productRequirement(complete) ||
        situational(complete) || former.test(complete) || retractsChoice(complete) || projectStatement(complete) ||
        privateOrAction.test(audienceMasked(complete))) continue;
    const items = statedRoutines(complete);
    // A local parser can recognise a different word order. It cannot
    // supply a qualifier or join otherwise independent assertions.
    const item = items[0] ?? (!guard ? local?.(text) : undefined);
    // Short bursts are merely context until the combined assertion is
    // verified. Never lend an unrelated complete statement its subject.
    if (items.length > 1 || guard && !item?.value.includes(guard) ||
        !item && !personalRelation(text) && !personalPriority.test(text) && !lastingChoice.test(text)) continue;
    if (parts.slice(1).some((next, i) => {
      const prior = fragmentText(parts.slice(0, i + 1));
      const prefix = statedRoutines(prior)[0] ?? local?.(prior);
      const method = activityFrame(routineBody(prior))?.method ?? prefix?.value.split("，").at(-1)?.slice(0, -1);
      if (prefix && method && closesMethod(method, next)) return true;
      const tail = fragmentText(parts.slice(i + 1));
      return !/^(?:我|每次|以后|平时|I)$|^(?:when(?:ever)?|for|while|before|after)\b/i.test(prior) && (!!statedRoutines(tail).length || !!local?.(tail)) &&
        !/(?:习惯|偏好|喜欢|通常|总是|时|的时候|prefer|usually|always)$/i.test(prior);
    })) continue;
    if (!closesMethod(activityFrame(routineBody(complete))?.method ?? parts.at(-1)!)) continue;
    const declaration = { start: index, text, parts, item };
    for (const member of group) declarations.set(member, declaration);
  }
  return declarations;
}

// Prefer the bounded action over parsers that can only represent a single
// half. Do not merge unrelated preferences or replace established routine
// keys just because the speaker used an additional frequency adverb.
export function pairedRoutine(text: string, statements = statedRoutines(text)) {
  if (statements.length !== 1 || !coupledChoice(text)) return;
  const item = statements[0]!;
  if (!coupledChoice(item.value) || !/(?:不要|不放|别|而不|不列|避免|不选|不从|不先|不喜欢|不写|而非|不加|不看|不想|不需要|不做)|\b(?:never|do not|without|not|avoid|instead|rather than)\b/i.test(item.value)) return;
  return item;
}

// A parser that stops at the first comma loses the second operation.
// Prefer a whole, verified sequence in local extraction. A sequence by
// itself does not exempt a case from hybrid review.
export function completeRoutine(text: string, statements = statedRoutines(text)) {
  if (statements.length !== 1) return;
  // A generic "activity + 喜欢 + action" pattern can swallow the time
  // marker and a degree adverb. Prefer the fully bound scoped declaration.
  if (/(?:时|的时候)[，, ]*我?(?:真的|很|特别|非常|从来){1,2}(?:不喜欢|喜欢|讨厌|习惯)|(?:最烦|讨厌|反感|不喜欢).{2,40}[，,]我?(?:更喜欢|偏好|宁可|更愿意)/u.test(text) &&
      activityFrame(text)?.activity === statements[0]!.label) return statements[0];
  const sequence = /先.{1,42}(?:再|随后|然后|接着|最后)|\b(?:then|followed by)\b/i;
  if (sequence.test(text) && sequence.test(statements[0]!.value)) return statements[0];
  return pairedRoutine(text, statements);
}
