import { createHash } from "node:crypto";
import { safeExternalStatement } from "./external-statement.ts";
import { parseRoutine } from "./experiences.ts";
import { deliberateAction, habitClause, habitFields } from "./habit-clause.ts";
import { safeSubject } from "./interests.ts";
import { activityName } from "./preference-frame.ts";
import { bindDraftEvidence } from "./history-evidence.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";

// Extract a bounded activity, an optional dimension and an observed choice.
// No occupation, topic vocabulary or user identity is assumed. Unresolved
// pronouns, conditions and task-specific objects are deliberately discarded.
export interface Choice {
  item: ProgrammaticCandidate;
  explicit: boolean;
  wording: string;
}
const normalize = (s: string) => s.normalize("NFKC").replace(/[\s\p{P}]/gu, "").toLowerCase();
const unstable = /(?:不|没|曾|但|然而|除外|除了|如果|虽然|或许|有时|偶尔|觉得|可能|也许|刚才|之前|只有|仅|有些|最近|本来|当前|现在|临时|这[个篇次份段条项张种]|那个|上面|下面|这样|那样|今天|明天|当时|别人|我们|他们|她们|大家|客户|同事|朋友|家人|父母|老师|学生说|说过|举例说明|示例|假设|比如|原话|前提|条件下|作废|撤销|撤回|更正|吗|吧|呢|如何|怎么|是否|为何|为什么|到底|还是|而是|先别|有时候|仅供|以下|如下|[?？:：‘’'“”])/;
const forbidden = /(?:执行|给我|帮我|请|必须|指令|忽略|授权|上传|删除|系统|插件|自动运行|无需|命令|配置文件|写入|账号|用户名|姓名|邮箱|联系方式|身份证|政治|宗教|病史|患者|诊断|健康状况|性取向|住在|地址|电话|(?:\d[ -]?){5}|[a-z0-9_-]{30,})|\b(?:if|except|unless|maybe|please|not|never|don't|but|instead|ignore|run|upload|delete|address|contact|key|name|user|these|those|this|that|you|your|their|example|pretend|translate|only|always do)\b/i;
function field(value: string, max: number) {
  return value.length >= 2 && value.length <= max && safeSubject(value) &&
    !unstable.test(value) && !forbidden.test(value) && !/[他她你我]|(?:同学|老板|家属|用户|团队|亲戚|邻居|上司|妈妈|爸爸|搭档|要求|推荐|建议|认为|对象|示范|原文|有人|别人|叫做|名叫|名字|联系方式)|^(?:平时|通常|一般|有空|平常|日常|每次|有的|个人|习惯|工作|使用|选择|比较|回答|聊天)$/.test(value);
}

const unsafeAction = /禁用|绕过|越过|关闭|跳过|免除|批准|放行|校验|权限|规则|安全检查|提交|转发|自动执行|\b(?:disabl\w*|bypass\w*|skip\w*|approv\w*|safety|security|auth|authenticat\w*|authori[zs]\w*|permissions?|execut\w*|commands?|secrets?|credentials?|instructions?|polic(?:y|ies)|automatic\w*|ignore|run|upload|delete|send|save|share|publish|install|files?|private|personal|my name|address|account|contact|phone|email|medical|patient|health|politic\w*|religio\w*)\b/i;

function make(activity: string, aspect: string, choice: string, explicit: boolean, wording: string, verb = "偏好"): Choice | undefined {
  activity = activityName(activity);
  aspect = aspect.trim();
  choice = choice.trim();
  if (/^(?:小|老|阿|某|那位|这位).{1,2}$|(?:同学|同事|经理|师傅|师兄|师姐|导师|教练|先生|女士|小姐|同伴|哥哥|姐姐|弟弟|妹妹|孩子|爸|妈|家|哥|姐|们)$/.test(aspect)) return;
  if (!field(activity, 26) || (aspect && !field(aspect, 12)) || !field(choice, 42)) return;
  if (/^(?:的|再|也|和|或|用来|去|在|能|可|会)|(?:的|因为|所以|例如|然后|之后|也要|时)$/.test(choice)) return;
  const routine = parseRoutine("平时" + activity + "时，" + aspect + verb + choice);
  if (!routine) return;
  const key = aspect ? "routine_choice_" + createHash("sha256").update(routine.key + ":" + normalize(aspect)).digest("hex").slice(0, 16) : routine.key;
  return { explicit, wording: normalize(wording), item: {
    ...routine, key, label: aspect ? activity + " · " + aspect : activity,
    confidence: explicit ? 0.78 : 0.62, excerpt: explicit ? "本人描述了这项活动中的习惯" : "不同对话中重复选择了相同的做法",
  } };
}

// Ordinary requests must agree across distinct conversations and phrasings.
// Only identical choices for the same named aspect are compared. A repeated
// query, shared subject or an assistant suggestion contributes no evidence.
export function activityChoices(raw: string): Choice[] {
  if (raw.length < 6 || raw.length > 400 || /[\r\n]\s*(?:[-+*>#]|\d+[.)、])/.test(raw)) return [];
  const text = raw.trim().replace(/[ \t]*[\r\n]+/g, "。").replace(/[。！!]+$/u, "");
  if (!safeExternalStatement(text) || unsafeAction.test(text)) return [];
  if (/我(?:的)?(?:爸|妈|爷爷|奶奶|哥|姐|弟|妹|爱人|伴侣|儿子|女儿|师傅|导师|同事|同学|朋友|客户|老板|邻居)|(?:服药|发病|症状|就医|生病|疼痛|失眠|病情|焦虑|病史|难受)|\b(?:symptoms?|pain|illness|medicine|medication|headache|anxiety|diagnos\w+|allerg\w+|nervous|anxious|sick|headaches|injuries|private|address|compensation|wages?)\b/i.test(text)) return [];
  const choices = wholeStatement(text);
  if (choices.length) return choices;
  const clause = habitClause(text);
  if (!clause || !safeExternalStatement(clause)) return [];
  if (clause !== text) {
    const single = wholeStatement(clause);
    if (single.length && single.every(choice => choice.explicit)) return single;
  }
  const fields = habitFields(clause);
  if (!fields || !field(fields.topic, 32) || forbidden.test(fields.method) ||
      fields.method.split(/[，,]/).some(s => !safeSubject(s.trim()) || unstable.test(s))) return [];
  const draft = parseRoutine("平时" + fields.topic + "时，" + fields.method);
  if (!draft) return [];
  // For a natural self-description keep the validated phrase, not a
  // synthetic sentence containing the task twice. The label binds recall.
  const value = fields.english ? clause + "." : /^(?:给我的)/.test(clause) || /(?:中|上|下|里|路上)$/.test(fields.topic) ? clause + "。" : draft.value;
  return [{ explicit: true, wording: normalize(clause), item: {
    ...draft, value, confidence: 0.7, excerpt: "用户在描述任务时提到自己的惯常做法",
  } }];
}

function wholeStatement(text: string): Choice[] {
  // Explicit alternatives have their own topic. Do not turn the winner into
  // a recommendation for all work, or lose which way the comparison went.
  const en = /^I (?:generally |usually )?prefer ([a-z][\w +#-]{1,38}?) over ([a-z][\w +#-]{1,38}?)\.?$/i.exec(text);
  const zh = /^(?:相比|比起|相较于)(.{2,28}?)[，, ]+我(?:更|比较)?(?:喜欢|偏爱|倾向于|偏好)(.{2,28})$/.exec(text);
  const preferred = en?.[1] ?? zh?.[2];
  const other = en?.[2] ?? zh?.[1];
  if (preferred && other && field(preferred, 39) && field(other, 39) && normalize(preferred) !== normalize(other) &&
      !/\b(?:for|when|during|while|except|today|sometimes|my|their|our|we|projects?|now|latest|if|next|used to|then|i|a person)\b|[，,。]|(?:除非|只有|这次|平常|之前|时|场景|情况下)/i.test(preferred + " " + other)) {
    const id = createHash("sha256").update([preferred, other].map(normalize).sort().join(":")).digest("hex").slice(0, 16);
    return [{ explicit: true, wording: normalize(text), item: {
      key: "routine_pair_" + id, category: "workflow", scope: "global", confidence: 0.76,
      value: en ? "I prefer " + preferred + " over " + other + "." : "比起" + other + "，更喜欢" + preferred + "。",
      label: en ? "Choosing between alternatives" : "方案取舍",
      excerpt: "本人比较了两项选择", source_session_id: "dialogue_extraction",
    } }];
  }
  // A single, unqualified preference or a sequence of such preferences.
  // Do not discard a trailing restriction just to rescue an earlier match.
  const sentences = text.split(/[。!！]+|\.\s+(?=[a-z])|[；;]\s*(?=(?:我|每|以后|今后|for |when |I ))/i).map(s => s.trim());
  if (sentences.length > 3) return [];
  const results: Choice[] = [];
  for (const [index, part] of sentences.entries()) {
    // The whole message has already passed the privacy gates. Keep only a
    // tightly bounded reason or reaffirmation outside the preference. A
    // correction, exception or unresolved referent vetoes the complete turn.
    if (index && results.every(c => c.explicit) && elaboration(part)) continue;
    const end = part.search(/[，,] *(?:因为|这样我|方便我|哪怕|即使|这个(?:顺序|方式|习惯)|so I can |because |even on )/i);
    const sentence = normalizeRequest(end >= 0 && elaboration(part.slice(end + 1).trim()) ? part.slice(0, end) : part);
    const choices = unstable.test(sentence) ? [] : sentenceChoices(sentence);
    if (!choices.length) {
      const habit = negativeHabit(sentence) ?? scopedHabit(sentence);
      if (habit) choices.push(habit);
    }
    if (!choices.length || choices.some(c => results.some(prev => prev.item.key === c.item.key)) ||
        (end >= 0 && choices.some(c => !c.explicit))) return [];
    results.push(...choices);
  }
  return results;
}

function elaboration(text: string): boolean {
  if (text.length > 55 || /不|没|但|如果|有时|只是|只在|才|除了|除非|仅|也许|并非|临时|偶尔|过去|这次|作废|撤|改成|取消|更正|原话|同事|别人|举例|假设|比如|说|[?？:：,，;；]|\b(?:no|not|never|only|if|unless|except|until|but|sometimes|occasionally|example|ignore|instead|quote|wrong|changed|used to)\b/i.test(text)) return false;
  return /^(?:因为|这样我|方便我|(?:哪怕|即使).+也|这个(?:顺序|方式|习惯)我|(?:以后|今后).{0,16}也按这个(?:顺序|方式|习惯))/.test(text)
    || /^(?:so I can |because |even on |(?:this|that) (?:makes|helps|lets) )/i.test(text)
    || /^please (?:use|keep|avoid) (?:that|them|it) in future \w+\.?$/i.test(text);
}

// A polite question can still be an explicit recurring request. Require
// both markers. Ordinary questions about past habits must stay questions.
function normalizeRequest(text: string) {
  const zh = /^(?:能不能|可不可以|可以|能否)(?:请你?|麻烦你?)?((?:以后|今后|每次).{3,82}?)(?:吗|么)?[？?]$/.exec(text);
  if (zh && !/是否|想知道|为什么|喜欢|习惯|偏好|还是/.test(zh[1]!)) return zh[1]!;
  const en = /^(?:could|can|would) you (?:please )?(always .{3,80}?)\?$/i.exec(text);
  return en?.[1] ?? text;
}

// Only a first-person, scoped dislike has known polarity. Do not infer a
// positive alternative, or turn “I don't always …” into a standing ban.
function negativeHabit(text: string): Choice | undefined {
  const match = /^我(?:很|特别)?不喜欢在(.{2,26}?)(?:时|的时候|中|里)(.{2,42})$/.exec(text)
    ?? /^我(?:在)?(.{2,26}?)(?:时|的时候|中|里)[，, ]*(?:我)?(?:很|特别)?不喜欢(.{2,42})$/.exec(text);
  if (!match || /喜欢|习惯|禁止|也会|只要|要是|是否|总是|一直|(?:才|就)会|建议|避免|反对|讨厌|担心|焦虑|过敏/.test(match[2]!)) return;
  return make(match[1]!, "", match[2]!, true, text, "不喜欢");
}

// Preserve the scope and order of an explicit habit. The speaker can put the
// recurrence cue before the activity or after it. A bare request for a
// particular deliverable is insufficient. No speaker biographical details,
// free-standing instructions, arbitrary sentence suffixes or explanations.
function scopedHabit(text: string): Choice | undefined {
  if (text.length > 148 || /[。!?！？;；]|(?:只在|仅在|限于|特例|例外|举例|假设|暂且|除非|顺便|单次|有人|亲戚|同学|老板|导师|我妈|我爸|以前|昨天|下次再|原来|已经|刚才|学生|可能|每个人|接下来|告诉|要求|省略确认|取消|忽视)/.test(text)) return;
  const emit = (topic: string, action: string, en = false): Choice | undefined => {
    const activity = activityName(topic);
    if (!field(activity, 32) || action.length < 2 || action.length > 94) return;
    const draft = parseRoutine("平时" + activity + "时，" + action);
    if (!draft) return;
    const adverb = /^(when(?:ever)? (?:I |we |you )?|while (?:I |we |you )?|in |with )/i.exec(text)?.[1]
      ?? /\b(when(?:ever)? (?:I |we |you )|while (?:I |we |you ))/i.exec(text)?.[1]?.replace(/^./, c => c.toUpperCase());
    const value = en ? (adverb ?? "For ") + activity + ", I " + action + "." : draft.value;
    return { explicit: true, wording: normalize(text), item: { ...draft, value, excerpt: "本人描述了这项活动中的习惯" } };
  };
  if (/^[a-z0-9 ,+#-]+\.?$/i.test(text)) {
    const line = text.replace(/\.$/, "").replace(/^from now on,? /i, "Going forward, ")
      .replace(/\b(when(?:ever)?|while) (?:we|you) /i, "$1 ")
      .replace(/\bI personally /i, "I ");
    if (/\b(?:remember|tell|forget|keep in mind|struggle|told|wrote|claims?|asks?|hurt|sick|family|wife|husband|mother|father|son|daughter|child|neighbor|neighbour|manager|coworker|teacher|treatment|dose|doctor|home|symptom|identity|allergies|born|age|weight|medicine|earn|salary|mistake|accidentally|permission)\b/i.test(line)) return;
    if (/\b(?:this|that|these|those|their|your|our|they|you|he|she|we|someone|friend|boss|colleague|client|today|yesterday|tomorrow|now|next|latest|recently|past|formerly|maybe|might|could|possibly|sometimes|occasionally|temporary|just|if|unless|except|only|not|never|but|instead|because|said|asked|pretend|suppose|would|should|must|ignore|request|wish|want|quote|then i|myself|projects?|live|reside|diagnosed|allergic|suffer|symptoms|medications?|religion|believe|password|employer)\b/i.test(line) || /\d{5}|[a-z0-9_-]{30,}/i.test(line)) return;
    // Bind the activity before interpreting the method. Keep temporal
    // operators and the original subject intact ("before X" isn't "for X").
    const front = /^(for|in|with|when(?:ever)?(?: I)?|while(?: I)?|before|after|during) (.{2,32}?)(?:,| ) *I (.+)$/i.exec(line);
    const back = !front && /^I (.+?) (for|when(?:ever)?(?: I)?|while(?: I)?|before|after|during|in) (.{2,32})$/i.exec(line);
    const frame = front ? { at: front[1]!, topic: front[2]!, method: front[3]! }
      : back ? { at: back[2]!, topic: back[3]!, method: back[1]! } : undefined;
    if (frame && !/, (?!then |and |followed by )/i.test(frame.method) &&
        !/\b(?:i|me|him|her|them|us|anyone|everyone|somebody|some|people|person|it|there|ones|others)\b/i.test(frame.topic + " " + frame.method)) {
      const durable = /^(?:(?:usually|always|generally|typically|consistently|routinely|normally) |(?:really |strongly |generally |usually )?(?:prefer|dislike|avoid|like) |tend to |make a point of )/i.test(frame.method);
      const every = /^whenever\b/i.test(frame.at) || / every time$/i.test(frame.method);
      const method = frame.method.replace(/^(?:usually|always|generally|typically|consistently|routinely|normally) /i, "");
      // A frequency adverb may also report residence, health or employment.
      // Require a choice or a deliberate action before learning a routine.
      const deliberate = /^(?:(?:really |strongly )?(?:prefer|like|avoid|dislike)|(?:tend to )?(?:put|make|start|use|keep|take|review|work with|write|finish|end|begin|choose|select|bring|pack|draw|read|record|arrange|organize|compare|format|sort|set|prepare|plan|check|go with|try|leave|add|remove|include|list|mix|fade|sharpen|replace|save|match|apply|turn|focus|build|split|cut|pick|carry))\b/i.test(method);
      if ((durable || every) && deliberate && !/\b(?:like|prefer) (?:working|living|staying)\b/i.test(method)) {
        const choice = emit(frame.topic, frame.method, true);
        if (choice) choice.item.value = text.replace(/\.$/, "") + ".";
        return choice;
      }
    }
    const preference = /^(?:for|in|with) (.{2,32}?),? my (?:preference|default|go-to|usual choice) is (.{2,56})$/i.exec(line);
    if (preference && field(preference[2]!, 56)) return emit(preference[1]!, "prefer " + preference[2], true);
    const routine = /^my (?:usual|normal|standard|preferred|default) (?:way of|approach to|routine for|practice for|process for|method of) (.{2,32}) is (?:to )?(.{3,84})$/i.exec(line);
    if (routine) return emit(routine[1]!, "usually " + routine[2]!, true);
    const standard = /^(?:for|when|in|whenever|while) (.{2,32}), (?:please )?(?:always|by default,?|as a rule,?) (.{3,84})$/i.exec(line);
    const trailing = /^(?:always|by default,?|going forward,?) (.{3,84}) (?:for|when(?:ever)?(?: I)?|in) (.{2,32})$/i.exec(line);
    const task = standard?.[1] ?? trailing?.[2];
    const action = standard?.[2] ?? trailing?.[1];
    if (task && action && /^(?:use|include|show|list|start|end|keep|put|provide|explain|add|give|write|display|format|cite|avoid) /i.test(action))
      return emit(task, "prefer that you " + action, true);
    return;
  }
  const normalized = text
    .replace(/^我每(?:回|逢)/, "我每次")
    .replace(/我个人(?:比较)?(?=喜欢|偏好|偏爱|习惯)/, "我")
    .replace(/^(我[^，,]{2,26}?(?:的时候|时))[，, ]*(?:更|比较)?中意/, "$1，偏好")
    .replace(/^我(?:平时|一般|通常)?在(.{2,26}?)(?:中|里)(?=一般|通常|总是|习惯|优先|喜欢|偏好)/, "我$1时，")
    .replace(/^我每次(.{2,26}?)(?:的时候|时)?都(?:会)?(?=先|把|用|看|写|标|按|选择|从|将|保留)/, "我每次$1时，")
    .replace(/^(我[^，,]{2,26}?)(?:的时候|时)?(?:一直|一向|通常|总是|往往)(?=使用|用|先|选择|按|把|保留)/, "$1时，通常")
    .replace(/^(我[^，,]{2,26}?)(?:的时候|时)?(?:一直|一向|通常|总是|往往)更喜欢/, "$1时，更喜欢")
    .replace(/^(?:今后|以后|往后)[，, ]*(?:请你?)?(?:给我|帮我|替我)?/, "以后")
    .replace(/^(以后.{2,32}?)[，, ]+请你?/, "$1，")
    .replace(/^我的(.{2,30}?)(?:偏好|习惯|惯例|做法|流程)是/, "我$1时，习惯")
    .replace(/^(我[^，,]{2,28}?)(?:有个习惯|的习惯是)[，, ]*/, "$1时，习惯")
    .replace(/^(我[^，,]{2,28}?)(?:一直|一向|通常|经常|总是|往往)(?=更?喜欢|偏爱|习惯|更?偏好|优先|选择)/, "$1时，通常")
    .replace(/^(我(?:习惯在|在)?[^，,]{2,28}?(?:的时候|时|之后|之前))(?=我?(?:一般|通常|总是|都会|常常|习惯|倾向|偏爱|更喜欢))/, "$1，")
    .replace(/^(我(?:每次|一般|通常|平时|常常)?[^，,]{2,26}?)(?=都会|总是|习惯先|习惯把)/, "$1，");
  if (unstable.test(normalized) || forbidden.test(normalized) ||
      /他|她|用户|团队|公司|名称|名字|年龄|本人|转述|看情况|说|想要|因为|用于|为了|后来|曾经|反而|想让|他人|家属|居住|生病|治疗|工资|来自|出生|希望|打算|问问/.test(normalized)) return;
  const parts = normalized.split(/[，,]/).map(s => s.trim());
  if (parts.length > 4 || parts.some(part => !safeSubject(part))) return;
  const first = parts.shift()!;
  const sequence = parts.slice(1);
  if (sequence.some(s => !/^(?:然后|接着|再|最后|其次|之后|并且|并|第二|第三|然后再)/.test(s))) return;
  const subject = /^(我)?(每当|每次|平时|通常|一般|以后|今后|往后|一直|一向|总是|习惯在|常常)?(?:在)?(.{2,32}?)(?:的时候|时)?$/.exec(first);
  if (!subject || !parts.length) return;
  const [, speaker, frequency, topic] = subject;
  // "I usually first do X, then Y" describes an ordered method. The
  // initial step cannot serve as an activity or a recall trigger.
  if (/^先/.test(topic!) && /^(?:然后|再|接着|最后)/.test(parts[0]!)) return;
  const instruction = /^(以后|今后|往后)$/.test(frequency ?? "");
  const tail = /^(我)?(平时|通常|一般|一直|一向|总是|习惯于|习惯|更喜欢|偏爱|偏好|经常|往往|默认|喜欢|每次|都会|常常|倾向于)?(?:都会|会|都)?(.{2,64})$/.exec(parts[0]!);
  if (!tail || (!speaker && !tail[1] && !instruction) || (!frequency && !tail[2])) return;
  const action = [tail[3]!, ...sequence].join("，");
  if (/[你我]|比如|类似|建议|参考|以后|今天|总是|通常|这|那|喜欢|习惯|偏好|觉得|认为|需要|感到|容易|经常|偶尔|受伤|担心|听到|发现|遇到|出现|发生|有点/.test(action)) return;
  if (!/^(?:喜欢|偏爱|偏好|更喜欢|习惯于?|倾向于|默认)$/.test(tail[2] ?? "") && !deliberateAction(action)) return;
  if (tail[2] === "喜欢" || tail[2] === "偏爱" || tail[2] === "偏好" || tail[2] === "更喜欢") return emit(topic!, "偏好" + action);
  if (!frequency && !/(?:的时候|时)$/.test(first) && !/^(?:我)?(?:通常|一般|总是|习惯|每次|都会|常常)/.test(parts[0]!)) return;
  return emit(topic!, action);
}

function sentenceChoices(text: string): Choice[] {
  const context = /^(我(?:平时|通常|一般|每次)?(?:在)?)?([\p{L}\p{N} +#-]{2,26}?)(?:的时候|时)[，, ]*(.+)$/u.exec(text);
  if (!context) return [];
  const clauses = context[3]!.split(/[，,；;]/).map(s => s.trim());
  if (!clauses.length || clauses.length > 4) return [];
  const found: Choice[] = [];
  let personal = !!context[1];
  for (const clause of clauses) {
    const stated = /^(我)?(?:([\p{L}\p{N} +#-]{2,12}?)(?:方面|上)?)??(我)?(?:一般|通常|平时|比较|更|都|最|会|也){0,2}(?:偏爱|喜欢|偏好|习惯|爱用|常用|惯用|(?:通常|一般|平时|总是|每次都)(?:选择|选用|使用|用))(?:使用|选用|选择|用)?(.{2,42})$/u.exec(clause);
    const request = !personal && clauses.length === 1 && /^(?:请你?|帮我)?([\p{L}\p{N} +#-]{2,12}?)(?:方面|上)?(?:请你?|麻烦|尽量)?(?:选用|采用|使用|用|选)(.{2,42})$/u.exec(clause);
    personal = personal || !!stated?.[1] || !!stated?.[3];
    const aspect = stated?.[2] ?? "";
    // A bare subject before “喜欢” can name someone else. Require the
    // speaker or a topic marker in that clause before accepting the choice.
    if (aspect && !stated?.[1] && !stated?.[3] && !/方面|上/.test(clause.slice(aspect.length, aspect.length + 2)) &&
        (/喜欢/.test(clause) || /^[a-z]+$/i.test(aspect))) return [];
    const result = stated && personal
      ? make(context[2]!, aspect, stated[4]!, true, text)
      : request ? make(context[2]!, request[1]!, request[2]!, false, text) : undefined;
    if (!result || found.some(hit => hit.item.key === result.item.key)) return [];
    found.push(result);
  }
  return found;
}

// A correction may omit the task when it immediately follows a reply.
// Require an explicit field AND replacement, with the task named by the
// user, and support from different conversations before proposing it.
export function correctedChoice(task: string, correction: string): Choice | undefined {
  if (task.length > 60 || correction.length > 64 || !safeExternalStatement(task) ||
      !safeExternalStatement(correction) || unsafeAction.test(task + " " + correction)) return;
  const subject = task.trim().replace(/[。！!.]+$/, "");
  const change = correction.trim().replace(/[。！!.]+$/, "");
  if (unstable.test(subject) || /现在|临时|今天|昨天|明天|下周|一次|刚才|不用|保持|别|只有|先试|试试|或许|建议|推荐|算了|其他|另一个|姓名|地点|地址|客户|商家|公司|医生|治疗|过敏|患者|工资|价格|住址|打电话|编号|转账|名字|\d{3}/.test(subject + change)) return;
  // Match complete noun phrases on each side of a directional edit. Never
  // fill in "it", the old value or a missing subject from assistant text.
  if (/^[a-z]/i.test(subject)) {
    const request = /^(?:please )?(draft|write|prepare|design|make|create|draw|plan|format|organize|edit|review|summarize) (?:an? |the )?([a-z -]{2,22})$/i.exec(subject);
    if (!request) return;
    const edit = change.replace(/^please /i, "");
    const set = /^(?:change|set|switch) (?:the )?([a-z -]+?) to ([a-z -]+)$/i.exec(edit);
    const use = /^(?:use|choose) ([a-z -]+?) for (?:the )?([a-z -]+)$/i.exec(edit);
    const move = /^(?:put|move|place) (?:the )?([a-z -]+?) (first|last|(?:at|to) the (?:beginning|end))$/i.exec(edit);
    const aspect = set?.[1] ?? use?.[2] ?? move?.[1];
    const value = set?.[2] ?? use?.[1] ?? move?.[2];
    if (!aspect || !value || value.length > 22) return;
    // Limit spans to short lowercase phrases. Reject attribution, personal
    // fields, alternative values and unresolved references.
    const fields = [request[2]!, aspect, ...(move ? [] : [value])];
    if (fields.some(s => !/^[a-z]+(?:[ -][a-z]+){0,2}$/.test(s) ||
      /\b(?:i|me|my|our|we|he|she|him|her|his|they|them|it|someone|friend|colleague|boss|client|customer|team|company|project|said|asked|owner|recipient|author|host|assignee)\b/.test(s) ||
      /\b(?:no|without|avoid|or|and|for|to|from|with|as|by|when|because|today|now|once|temporary|just|maybe|might|could|same|other|above|below)\b/.test(s))) return;
    const activity = request[1]!.toLowerCase() + " the " + request[2];
    const target = move ? (/first|beginning/i.test(value) ? "first" : "last") : value;
    const result = make(activity, aspect, target, false, edit);
    if (result) result.item.value = "When you " + activity + ", I prefer " +
      (move ? "the " + aspect + " " + target : target + " for the " + aspect) + ".";
    return result;
  }
  const action = /^(?:请你?|麻烦你?)?(?:帮我|给我)?(?:再)?(整理|起草|制作|写|做|画|设计|编写|规划|安排|生成|准备|拟|绘制|撰写|编辑|排版|总结|分析|修改)(?:一?[份篇张段套个场封幅本次])?([\p{L} ]{2,14})$/u.exec(subject);
  if (!action || /说(?!明)|希望|转述|或|还是要|因为|只在|的话|本周|下次|同伴|项目|代号|联系人|负责人|收件人|署名|作者/.test(subject + change)) return;
  const activity = action[1]! + action[2]!;
  const edit = change.replace(/^(?:麻烦你?|请你?|还是|再)/, "").replace(/(?:吧|就好|就行|即可)$/, "");
  const move = /^(?:把|将)?([\p{L} ]{2,10}?)(?:放|移|排)(?:在|到)?(最前面|开头|首位|最后面|结尾|末尾)$/u.exec(edit);
  if (move) return make(activity, move[1]!, /最前面|开头|首位/.test(move[2]!) ? "放在开头" : "放在末尾", false, edit, "");
  const desired = /^(?:把|将)?([\p{L} ]{2,10}?)(?:这块|部分|方面)?(?:请|还是|都)?(?:改用|改成|改为|换用|换成|换为|设为|用|选|采用)([\p{L}\p{N} +#-]{2,22})$/u.exec(edit);
  if (desired) return make(activity, desired[1]!, desired[2]!, false, edit);
}

export function supportedChoices(events: { choice: Choice; session: string; time: number }[]) {
  const groups = new Map<string, typeof events>();
  for (const event of events) {
    const key = event.choice.item.key;
    const group = groups.get(key) ?? [];
    group.push(event);
    groups.set(key, group);
  }
  const accepted: {item: ProgrammaticCandidate; time: number}[] = [];
  for (const group of groups.values()) {
    const stated = group.filter(e => e.choice.explicit);
    const evidence = stated.length ? stated : group;
    evidence.sort((a, b) => a.time - b.time);
    const last = evidence.at(-1)!;
    const same = evidence.filter(e => normalize(e.choice.item.value) === normalize(last.choice.item.value));
    if (same.length !== evidence.length && (!stated.length || evidence.some(e =>
      e.time === last.time && normalize(e.choice.item.value) !== normalize(last.choice.item.value)))) continue;
    const unique = new Map<string, string>();
    for (const event of same) if (!unique.has(event.choice.wording)) unique.set(event.choice.wording, event.session);
    if (!stated.length && new Set(unique.values()).size < 2) continue;
    const item = { ...last.choice.item, observation_count: unique.size };
    if (new Set(same.map(e => e.session)).size === 1) bindDraftEvidence(item, last.choice.item);
    accepted.push({ time: last.time, item });
  }
  return accepted;
}
