import { deliberateAction } from "./habit-clause.ts";
import type { ConversationProfileSource } from "./index.ts";
import type { WithdrawalVeto } from "./preference-withdrawal.ts";
import { condition, eligibleConversations, former, independentStatements, lastingChoice, personalPriority, practiceHistory, productRequirement,
  reportedSpeech, retractsChoice, temporaryChoice } from "./preference-evidence.ts";

// Locate the scope independently of the method. A bounded activity is
// useful for checking a model's claim even when the statement is too weak
// to create a local draft or was phrased as an instruction.
export interface ActivityFrame {
  activity: string;
  method: string;
  english?: string;
  recurring: boolean;
}

// Discourse particles and the copula belong to the statement, not to
// the activity or its stable key. Avoid emitting “…的时候时”.
export function activityName(raw: string) {
  const text = raw.trim();
  if (!/\p{Script=Han}/u.test(text)) return text;
  return text.replace(/(?:有(?:一)?个|嘛|啊|呀|呢|的话|的时候|(?<!目)的|(?<![小工平同临暂限计及随准定耗超延])时){1,3}$/u, "").trim();
}

export function scopedAction(activity: string, method: string) {
  return activity + (/(?:前|后)$/.test(activity) ? "，" : "时，") + method;
}

// Resolve a scoped revision before any parser can use the earlier turn.
// Keep the quoted words unchanged for review. Local parsers can separately
// reuse an activity inherited from an unambiguous immediately preceding turn.
type Turn = ConversationProfileSource["turns"][number];

// A future commitment sometimes replaces an existing instruction without
// an explicit "switch to". Require the same activity and a single, mutually
// exclusive position. Independent attributes and branches are not slots.
function position(method: string) {
  if (condition(method) || /[，,；;、]|然后|接着|再|以及|另外|不|没|避免|\b(?:and|then|except|unless|never|not|avoid|without|hate|dislike)\b|n['’]t\b/i.test(method)) return;
  const text = method.trim().replace(/[。.!！]+$/, "")
    .replace(/^我?(?:通常|平时|一般|会|总是|习惯于?|偏好|喜欢|经常|都|一律|一定|要|更){0,5}/, "");
  if (/^(?:先|首先)?按(?:照)?.{2,28}(?:排列|排|排序)$|\b(?:sort|order|rank)(?:ed|ing)? by\b/i.test(text)) return "order";
  if (/^(?:先|首先).{2,80}$|\b(?:start|begin) (?:with|by)\b|\bfirst$/i.test(text)) return "first";
  const field = /^([\p{Script=Han}]{2,12}?)(?:我)?(?:偏好|偏爱|喜欢|习惯用|选用).{2,36}$/u.exec(text);
  return field && !/我|你|他|她|不|只|最|上次|现在|以后/.test(field[1]!) ? "field:" + field[1] : undefined;
}

const renewal = /^(?:我)?(?:现在|如今|以后|今后|往后|从现在起|从今以后)[，, ]*|^(?:from now on|going forward|now)[, ]+/i;

export function currentConversations(sessions: readonly ConversationProfileSource[], invalid = new Set<string>(),
    qualifiers?: Map<object, string>, retired?: Map<Turn, WithdrawalVeto[]>) {
  const revisions = new Map<object, ActivityFrame | null>();
  const removed = new Set<Turn>();
  const amended = new Set<Turn>();
  const replacements = new Map<Turn, string>();
  const withdrawn = new Map<string, number>();
  const vetoes = new Map<Turn, WithdrawalVeto>();
  const safe = eligibleConversations(sessions, invalid, qualifiers, { removed, amended, replacements, withdrawn, vetoes, retired });
  const active = new Map<string, {turn: Turn; chat: string; time: number}>();
  const positions = new Map<string, { turn: Turn; chat: string; time: number }[]>();
  const timeline = safe.flatMap(s => s.turns.flatMap((t, i) => t.role === "user" ? [{
    s, t, i, time: Date.parse(t.created_at ?? s.updated_at ?? "") || 0,
  }] : [])).sort((a, b) => a.time - b.time);
  const previous = new Map<Turn, ActivityFrame>();
  for (const {s, t, i, time} of timeline) {
    const partition = (s.partition_id ?? "") + "\n";
    if (!t.text || independentStatements(t.text).length !== 1 || temporaryChoice.test(t.text) ||
        productRequirement(t.text) || reportedSpeech(t.text) || /[?？]/.test(t.text)) continue;
    const change = /^(?:我)?(?:从今以后|以后|今后|往后|现在|从现在起)[，, ]*(.{0,32}?)(?:的时候|时)?[，, ]*(?:我)?(?:都|一律)?(?:改成|改用|改为|换成|换用)([^。；;！!]{2,100})[。！!]?$/u.exec(t.text);
    const reply = s.turns[i - 1];
    const priorUser = reply?.role === "assistant" && /^(?:好的?|收到|明白了?|ok(?:ay)?|sure|understood|got it)[。！!. ]*$/i.test(reply.text)
      ? s.turns[i - 2] : reply;
    const last = priorUser && previous.get(priorUser);
    const old = replacements.get(t);
    const origin = old && activityFrame(old);
    const inherited = old && origin && frameBasis(old, origin) ? origin : undefined;
    const scope = change ? activityName(change[1]!) || inherited?.activity || last?.activity : undefined;
    const body = t.text.replace(renewal, "").replace(/^I now /i, "I ");
    const renewed = !change && body !== t.text;
    const frame = scope && change ? { activity: scope, method: change[2]!.trim(), recurring: true } :
      (renewed && activityFrame(body)) || activityFrame(t.text);
    if (!frame || (!change && !frameBasis(t.text, frame))) continue;
    const key = partition + frame.activity.normalize("NFKC").toLowerCase();
    const prior = active.get(key);
    const slot = !condition(t.text) && !qualifiers?.has(t) && position(frame.method);
    if (slot) {
      const path = key + "\n" + slot;
      const earlier = positions.get(path) ?? [];
      if (renewed) for (const old of earlier) {
        if (!old.turn.text || old.chat !== s.session_id && (!old.time || time <= old.time)) continue;
        if (retired && old.chat === s.session_id) {
          retired.set(old.turn, [(activity, _, method) => activity === frame.activity && position(method) === slot]);
        }
        old.turn.text = "";
        removed.add(old.turn);
        revisions.set(old.turn, null);
        invalid.add(old.chat);
      }
      earlier.push({ turn: t, chat: s.session_id, time });
      positions.set(path, earlier);
    }
    // A replacement with an elided subject can itself be withdrawn.
    // Recheck the resolved activity against strictly later events only.
    if (scope && !change?.[1] && vetoes.get(t)?.(scope, "", frame.method)) {
      revisions.set(t, null);
      t.text = "";
      removed.add(t);
      invalid.add(s.session_id);
      continue;
    }
    if (scope && inherited && !change?.[1]) {
      // The user explicitly rejected a value and immediately supplied its
      // replacement. Only the activity survives, never the old method.
      revisions.set(t, frame);
    } else if (scope && prior && (prior.chat === s.session_id || (change?.[1] && time > prior.time && prior.time))) {
      revisions.set(t, frame);
      revisions.set(prior.turn, null);
      if (retired && prior.chat === s.session_id && !/[，,；;].+[，,；;]/.test(prior.turn.text)) {
        retired.set(prior.turn, [(activity) => activity === scope]);
      }
      prior.turn.text = "";
      removed.add(prior.turn);
      invalid.add(s.session_id);
      invalid.add(prior.chat);
    }
    active.set(key, { turn: t, chat: s.session_id, time });
    previous.set(t, frame);
  }
  return { sessions: safe, revisions, removed, amended, withdrawn, vetoes };
}

const generic = /^(?:通常|一般|平时|平常|往往|经常|小时|这|那|每次|比较|个人|自己|平|有时|有时候|喜欢|习惯|我|这次|我每次|以前|现在|有个|most|now|me|myself|us|them|it|you|this|that)$/i;
const limited = /刚刚|刚才|方才|那次|上(?:次|回|周|个)|去年|前天|最近|待会|等会|过会|下(?:次(?!起)|周|午|个)|明年|一会儿|到时候|有一次|第一次|曾经|当时|刚(?:用|选|买|换)|试了|试过|打算|这(?:份|张|本|个|篇|场|道|款|封|件|个月)|(?:也许|可能|大概|偶尔|有时|希望|想试|要是|假如|也会变)|\b(?:tonight|later|recently|soon|just now|I just|I tried|I bought|I chose|I picked|I used|last (?:time|week|year)|next|yesterday|this (?:project|one|time)|once|maybe|perhaps|occasionally|sometimes|might|plan to|hope to|want to|going to)\b/i;
const involuntary = /总(?:是|会)?(?:忘|出错|有点|遇到|弄错)|经常(?:出错|忘|遇)|身体|过敏|不舒服|腰疼|头疼|心慌|生病|生气|难受|紧张|焦虑|睡不|受伤|犯错|来不及|手忙脚乱|\b(?:hurt|suffer|forget|forgot|sick|anxious|pain|diagnos\w*|allerg\w*|headaches?|nervous|live (?:in|at|with)|born|employed|struggle)\b/i;
const preference = /^(?:我)?(?:都|也|一般|就|会|更|最|比较|特别|非常|挺|还是|通常|一直|习惯性地|真的|实在是?|太|从来|很|很少|尤其){0,3}(?:喜欢|偏爱|偏好|常用|惯用|爱用|爱看|只认|习惯|倾向|首选|优先|宁愿|宁可|宁肯|看重|注重|重视|看中|在意|在乎|讲究|中意|不喜欢|讨厌|最烦(?=[^，。！？]{2})|反感|不爱|避免|尽量不|离不开|只(?:选|看|用|要|挑|拿|吃|买|读|听))|^(?:I |my )(?:(?:really|personally|usually|especially|much|strongly|always|normally|typically|generally|particularly|do not|don['’]t) ){0,3}(?:prefer|like|love|hate|avoid|enjoy|prioriti[sz]e|value|care (?:most )?about|favo[u]?r|dislike|tend to|stick (?:to|with)|rely on|would rather|lean toward|default|usual|go-to|favo[u]?rite|first choice|rule)\b/i;
const result = /(?:更|才|才能|才好|最|就|比较|容易|能|让我|对我.{0,8})(?:能|会|容易|好|更|比较|最|很|特别|一下|一下子|看得|听得|读得){0,3}(?:懂|明白|理解|跟[得不]上|记[得不]住|弄懂|看[得不]懂|听[得不]懂|读[得不]进|看[得不]进|看懂|听懂|学会|记住|清楚|直观|顺手|省事|省心|省力|方便|舒服|合适|好用|管用|好记)|\b(?:works? (?:best |well |better )?for me|helps? me (?:understand|remember|learn|focus|follow)|I (?:can |only |actually )*(?:understand|learn|follow|remember|focus|work) (?:best|better|more easily))\b/i;
const self = /(?<![帮替给让问])我(?!们)|对我|让我|\b(?:I|my|me)\b/i;

// A verb in a habitual frame can describe a recurring failure instead of
// something the speaker chooses. Never convert it to a preferred action.
export function lacksAgency(s: string) {
  // In a habitual sentence a result complement can make a deliberate
  // verb describe repeated failure instead (写 vs 写错, 记 vs 记不住).
  if (/(?:不是|并非|没有|并不)(?:每[次回]|总是|一直|通常|一向)|(?:总是?|总会|经常|常常|每[次回]|一向|向来|一般|一直|通常)(?:都|会|先|直接){0,3}(?:把[^，,。]{1,9})?(?:[写画选填记算弹听看放拿读]错|[拿写画看穿放]反|[看听记读学做跟]不[住懂清好会上]|[用弄摔]坏|结巴|发呆|(?:看|听)[到见])/.test(s)) return true;
  return involuntary.test(s) || /(?:总是|经常|常常|每次|总会|最烦|老是|偶尔|不小心).{0,8}(?:误|弄丢|搞错|打翻|迟到|(?:放|加|做|写)(?:多|少)了|犯困|走神|忘|失败|没能|困惑|看不懂)|\b(?:(?:usually|always|often) spill|never manage|fail to|accidentally|end up|wind up|keep forgetting|get distracted)\b/i.test(s);
}

export function personalEffect(s: string) {
  // The user can describe a recurring obstacle or enabling condition
  // without asking for the converse. Preserve that relation verbatim.
  const outcome = /(?:就|才|会)(?:看|听|记|学|跟|读)[不得](?:清|懂|住|上|明白|进去)|\bI [a-z]+ .{1,40} (?:best|better) (?:when|if|with)\b/i;
  return self.test(s) && (outcome.test(s) || result.test(s) || /\bhelps? me [a-z]{3,}/i.test(s) ||
    /(?:比.{1,30}更|才(?:看|读|听|跟|学|记)|让我(?:很|比较|更|能|容易)|我(?:总是|就|才|会)(?:看|听|记|读|跟)(?:不|得))|\b(?:I get more (?:out of|from)|I find .+ (?:easier|better|clearer)|makes? it easier for me|I can only .{1,32} (?:if|with|when))\b/i.test(s)) &&
    !limited.test(s) && !lacksAgency(s);
}

export function situational(s: string) {
  return limited.test(s) || temporaryChoice.test(s) || lacksAgency(s);
}

// Ground indirect statements in a relation the speaker actually expressed:
// a condition and its consequence, a comparison, or a stated way of working.
// A reason for one commissioned deliverable is not enough.
export function personalRelation(s: string, contextual = false) {
  if (/[?？]|打算|我想(?:请|要|让|知道|试)|我希望|我需要你|帮我|替我|能不能|能否|我猜|我以为|请问|刚才那|未必|有时|偶尔|有可能|也许|暂时|前几天|上(?:次|周)|昨天|上回|曾经|试过|试了|刚(?:用|选|买)|\b(?:I (?:want|need you|hope|wish|ask|plan|just|tried|bought|chose|picked)|help me|can you|could you|last time|last week|maybe|perhaps|occasionally|sometimes|might|used to)\b/i.test(s)
      || productRequirement(s) || temporaryChoice.test(s) || former.test(s) || retractsChoice(s) || lacksAgency(s)) return false;
  if (personalEffect(s)) return true;
  const owns = self.test(s);
  const recurring = practiceHistory(s) || lastingChoice.test(s) || /每(?:当|逢|次|回)|例行|照例|我一.{1,18}就|只要.{1,28}就|凡是|\b(?:every|whenever|each time|tend to|keep finding)\b/i.test(s);
  const relation = /宁(?:可|愿|肯)|比.{1,28}(?:更|好|省|有用|实用)|对我(?:而言|来说)|更(?:适合我|合我|对胃口|管用|自然|好用)|我(?:只|就|离不开|在意|看重|讲究|受不了|怕|不爱|不吃|吃不消)|(?:没|不|少|光|只|一|如果).{1,28}(?:我就|我才|让我|我会)|(?:才|最|更)(?:容易|省事|直观|能记|听懂|能懂|省力|方便|合适|好懂|好找|有用|顺手|管用|有帮助)|先.{1,42}(?:再|然后|接着)|\b(?:for me|to me|my (?:way|rule|habit|first choice)|I (?:find|rely on|stick with|care about|enjoy|can only|would rather)|I['’]d rather|helps? me|makes? me|easier|better than|works? better|rather than)\b/i.test(s);
  const enduring = /^(?:我)?(?:以后|今后|往后|每次|一向|每逢|每当|通常|一直|常常|一般|平时|总是|默认|一律)|\b(?:from now on|going forward|in future|always|regularly|usually|never)\b/i.test(s);
  if (relation && (owns || recurring)) return true;
  if (owns && (recurring || preference.test(s.trim())) && !/我想|我需要|我得|我准备|\bI (?:need|intend|have to)\b/i.test(s)) return true;
  return contextual && (enduring || (owns && /合适|适合|合我|顺手|更好|喜欢|受用|有用|需要的|希望的|正合|用惯|合拍|\b(?:prefer|like|love|works? for me|my choice|my favorite)\b/i.test(s)));
}

export function activityFrame(sentence: string): ActivityFrame | undefined {
  const text = sentence.trim().replace(/[。.!！]+$/, "");
  if (text.length > 240 || /[?？]|\.(?=\s)|[。！!]/.test(text)) return;
  if (!/\p{Script=Han}/u.test(text)) {
    if (/^my .{2,40} for .{2,50} (?:is|are) /i.test(text)) return;
    const front = /^(for|during|on|in|with|(?:before|after|when(?:ever)?|while|every time|each time)(?: I)?) ([\p{L}\d -]{2,62}?)(?:,\s*|\s+(?=I ))(.{3,138})$/iu.exec(text);
    const back = !front && /^((?:I |my ).{3,104}?) (before|after|during|when(?:ever)?(?: I)?|while(?: I)?|for) ([\p{L}\d -]{2,62})$/iu.exec(text);
    const activity = front?.[2] ?? (back && back[3]);
    const method = front?.[3] ?? (back && back[1]);
    const prefix = front?.[1] ?? (back && back[2]);
    if (!activity || !method || !prefix || generic.test(activity) ||
        /\b(?:my friend|I|we|they|this|that|their|it|you|them|he|she|your)\b/i.test(activity)) return;
    const english = prefix.replace(/^./, c => c.toUpperCase());
    return { activity, method, english, recurring: /whenever|every time|each time/i.test(prefix) };
  }
  // Stop at the first genuine temporal marker. "时间" and "小时" each
  // contain 时 but neither introduces the action.
  const head = /^(我(?:自己|本人|个人)?)?(每当|每逢|每回|每次|凡是|只要|一向|平常|平时|平日|一直|通常|一般|总是|每到|以后|今后|往后|从今以后)?(?:在)?/.exec(text)!;
  const tail = text.slice(head[0].length);
  const timed = /^([^，,。；;]{2,40}?)(?:的时候|时(?!间|长|候|段|差|代|机)|(?<=之[前后]|[前后])(?=[，,]))[，, ]*(.{2,138})$/u.exec(tail);
  const subject = !timed && /^([^，,。；;]{2,32}?)[，, ]*(我(?:自己|本人|平时|通常|每次|会|都|就|总|只|最|比较|更|宁|偏|倾向|习惯|爱|喜欢|不|在意|看重|得|才|先|往往|一向|一般|对).{2,112})$/u.exec(tail);
  const implied = !timed && !subject && head[0] &&
    (/^([^，,。；;]{2,32}?)[，, ]*((?:就会|总会|总是|都要|一律|一定|每次|往往|通常|都会|会先|都先|首先|优先|一向|习惯|喜欢|偏好|常用|只(?:用|选|买|看|吃|挑)|宁愿|宁可|更喜欢|(?:主要|最|更|首先)?(?:在乎|在意|看重|关心|关注)).{2,112})$/u.exec(tail)
    ?? /^([^，,。；;]{2,32})[，,]\s*((?:得|需要|有|靠|看|配|用|按|把|都|总|先|只|不).{2,112})$/u.exec(tail));
  const match = timed || subject || implied;
  if (!match) return;
  const activity = activityName(match[1]!);
  const method = match[2]!.trim();
  if (!activity || !method || generic.test(activity) || /[我他她你]|^先|^(?:喜欢|讨厌|偏爱|偏好|想|希望|帮|替|请|假设|假如|也许|可能|据说|觉得|以为|如果|对(?!比|照|齐))|(?:不|更|最|习惯|经常|喜欢|偏好|先|怕|想|朋友|同事|同学|家人|领导|老板|家长|客户|师傅|同伴|孩子|爸|妈|使|让)$/.test(activity)) return;
  return { activity, method, recurring: !!head[2] };
}

// Simple present in a recurring context can express a stable choice even
// without "usually". Require a controllable action; mere circumstances,
// one-off requests, vague feedback and descriptions of the product fail.
export function frameBasis(sentence: string, frame: ActivityFrame) {
  if (situational(sentence) || former.test(sentence) || reportedSpeech(sentence) ||
      retractsChoice(sentence) || productRequirement(sentence) || /[?？]|请|帮我|替我|想让|给我|麻烦|顺便|\b(?:please|can you|could you|would you)\b/i.test(sentence)) return;
  const { method, english, recurring } = frame;
  const owned = self.test(sentence);
  if (!owned && !recurring) return;
  if (owned && personalEffect(sentence)) return "effect";
  const avoided = /^我?(?:从来不|从不|绝不)(.+)$/u.exec(method)?.[1];
  if (owned && (avoided && deliberateAction(avoided) ||
      preference.test(method.replace(/^主要/, "")) || personalPriority.test(sentence))) return "choice";
  if (english) {
    // A temporal frame can also describe a single event or a state.
    // A result tied to a method was already handled above.
    if (/^I (?:am|feel|felt|was|lost|became|got|saw|forgot|seem|noticed|missed)\b/i.test(method) ||
        / I$/i.test(english) && /^[a-z]+ed\b/i.test(frame.activity)) return;
    if (/^(?:When(?:ever)?|While|Before|After|Each time|Every time) I$/i.test(english) &&
        /^I [a-z]{3,}\b/i.test(method) && !/^I (?:[a-z]+ed|may|must|had|did|went|saw|wore|made|took|would|could|need|want|have|hope|think|wish|expect|know|should|will|can|often|always|usually|never)\b/i.test(method)) {
      return "routine";
    }
    if (!/^I (?:(?:always|usually|generally|typically|normally|routinely|only|never|often|first|start by) )?(?:use|start|keep|choose|pick|check|read|write|listen|look|compare|ask|put|pack|try|begin|take|leave|make|order|bring|sort|save|skip|add|leave out|avoid|cut|set|select|list|go for|look for|reach for|stick to|work with|insist on)\b/i.test(method)) return;
  } else {
    const action = method.replace(/^我?(?:(?:自己|一向|平时|每次|往往|基本|经常|通常|一般|总是|一定|一律|从来|总|就|都|常|会|得|要)){0,4}/, "");
    if (!deliberateAction(action) || /^(?:看到|看见|听到|听见|先是|给我|从来|从不|[看听读记写找]不(?:清|懂|进|住|出|到))/.test(action)) return;
  }
  return recurring || lastingChoice.test(sentence) || practiceHistory(sentence) ? "choice" : "routine";
}
