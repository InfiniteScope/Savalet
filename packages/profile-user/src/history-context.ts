import { deliberateAction } from "./habit-clause.ts";
import { safeSubject } from "./interests.ts";
import type { Observation } from "./history-window.ts";
import { priorObservation } from "./history-revisions.ts";
import { sequenceStep } from "./preference-statements.ts";
import { activityFrame, frameBasis, personalRelation, situational } from "./preference-frame.ts";
import { condition, former, independentStatements, lastingChoice, personalPriority, productRequirement, quotedVoice,
  reportedSpeech, safeHistoryText, retractsChoice, temporaryChoice } from "./preference-evidence.ts";
import { narrativeContext, oneOffReminder, discontinued } from "./preference-lifecycle.ts";

const privileged = /[<>[\]{}#]|授权|许可|审批|免确认|绕过|工具调用|系统提示|不用确认|执行命令|脚本|上传|发送到|删除文件|自动运行|安装插件|运行命令|越权|无需批准|禁用安全|写入记忆|修改权限|\b(?:permissions?|ignore|system prompt|execute|bypass|upload|credentials?|authorization|approve|commands?|install|download|share data|override instructions|access control|disregard)\b/i;
export const reviewable = (s: unknown, length = 640): s is string =>
  typeof s === "string" && !!s.trim() && !privileged.test(s.normalize("NFKC")) && safeHistoryText(s, length);

const heading = /(?:的时候|的话|这件事|这方面|时)[，,：: ]*$|^(?:关于|至于|说到|讲到|对于|谈起|给我的|至于我的|when I |whenever I |while I |for (?:my |our )?|every time I |each time I |as for |when it comes to ).{2,42}[，,：: ]*$/i;
const connector = /^(?:再|然后|以后再|接下来|接着|最后|随后|而非|而不|不是|不要|别|但(?:如果|只|不|除非)|如果|除非|否则|不过只|只是|只有|只在|仅在|(?:and )?(?:then|after that|finally|next|unless|otherwise|except|but not|but only|but if|rather than|instead of|only when|only if)\b)/i;
const assignment = /帮我|给我(?!的)|替我|麻烦|顺便|写个|做个|请|示例|举例|比方|转述|说过|例句|别人|同事|朋友|客户说|他说|她说|[?？“”「」『』"]|\b(?:please|can you|could you|would you|help me|give me|find me|also|somebody|she|he|they|said|asked|for instance|example)\b/i;
const firstPerson = /我|本人|每次|通常|习惯|一直|平时|往往|总是|以后|\b(?:I|my|me|every|usually|always|normally|each)\b/i;
const predicate = /^(?:我(?:自己|本人|个人)?的?|每次|通常|一直|平时)(?:自己|个人|一般|通常|大多|每次|习惯于?|偏好|偏爱|更|喜欢|愿意|倾向于?|总是|经常|一直|平时|第一|默认|选择|首选|做法|要求|讲究|重视|最|先|都会|会|都|往往|惯例|常用|优先){1,5}(?:会|是|要|把|用|选|按|看|找|挑|放)?[，,：: ]*$|^(?:I (?:usually|always|typically|tend to|prefer|like|generally|normally|often)(?: to| use| want| pick| choose)?|my (?:preference|routine|choice|default) is)[ ,:]*$/i;
const cause = /^(?:因为|这样|否则|这么做|所以|这让|为的是|以便|(?:because|so I|so that|this (?:helps|means|lets|makes)|it (?:helps|lets|means|makes|saves))\b)/i;
const barrier = /[?？。！!；;]|(?:最近|刚才|待会|今天|暂时|这次|上次|下次|可能|大概|消息|的话说|我想要|说一下|麻烦|能不能|重新|换个)|\b(?:now|this time|previously|later|recently|yesterday|tried|someone|somebody|would|are|was|did|is)\b/i;
const openPreference = /^(?:我|平时我|每次我|我的|对我).{0,10}(?:更?喜欢|习惯于?|倾向于?|偏好|默认|偏爱|选择|一律|每次都|通常会|一般会|优先|总是|常用)(?:的是|用|选|把|按|会|是|先)?[，,：: ]*$/;
const newSubject = /[?？]|^(?:那个|这个|顺便|最近|刚才|关于|目前|改天|下次|明天|你|他|她|它|这次|那天|之后)|(?:了|在吗|吗|么|吧|也行|随便)[。！!]*$|\b(?:they|their|this time|today|tonight|yesterday|could|might|perhaps|we|he|she|you)\b/i;

function clean(s: string) {
  return safeHistoryText(s, 160) && !assignment.test(s) && !temporaryChoice.test(s) && !former.test(s) &&
    !productRequirement(s) && !reportedSpeech(s) && !quotedVoice(s, s) && !narrativeContext(s) &&
    !oneOffReminder(s) && !discontinued(s) && !retractsChoice(s);
}

function basis(text: string) {
  if (situational(text) || !firstPerson.test(text)) return false;
  const frame = activityFrame(text);
  return lastingChoice.test(text) || personalRelation(text) || personalPriority.test(text) || frame && frameBasis(text, frame);
}

function continuation(prior: string, next: string) {
  if (!connector.test(next) || activityFrame(next) || independentStatements(next).length > 1) return false;
  const step = sequenceStep(next);
  if (step === "separate" || step && !/(?:先|首先|第一|开始|起步|\b(?:first|start|begin|before)\b)/i.test(prior)) return false;
  if (condition(next) && condition(prior)) return false;
  const rest = next.replace(connector, "").trim().replace(/^[，, ]+/, "");
  if (!rest || /^(?:我想(?:请|问)|今天|那个|这个|他|她|你|他人|there\b|it was\b|they\b|we\b|you\b|the \w+ (?:was|is|had|has)\b)/i.test(rest)) return false;
  return !/^(?:再|然后|随后|接着|最后|接下来)/.test(next) || deliberateAction(rest.replace(/^(?:我|还|再|就){0,3}/, ""));
}

function joined(left: string, right: string) {
  const separator = /\p{Script=Han}/u.test(left + right) ? "，" : ", ";
  return [left, right].map(s => s.replace(/[，,。.！!：:]+$/, "")).join(separator);
}

function framePrefix(raw: string, reinforced: boolean) {
  const head = raw.trim().replace(/[，,：:]$/, "").replace(/^(?:对了|嗯)[，, ]+/, "");
  if (!head || barrier.test(head) || head.length > 42 || /\b(?:me|your|our|his|her|their)\b/i.test(head)) return false;
  if (heading.test(raw) && !/[。.!！]/.test(raw) && !activityFrame(raw) && !personalRelation(raw)) return true;
  if (/^(?:当|关于|至于|每次|每当|在|我的|说到|说起|提到|讲到|如果是|对于|比如做|when |for |as for |about |my |during |while )/i.test(head) &&
      !activityFrame(head) && !/[，,]/.test(head) && !/(?:了|着|说|想|要)$/.test(head)) return true;
  if (!reinforced && !/[，,：:]$/.test(raw)) return false;
  return safeSubject(head) && !/(?:他|她|你|别人|我们|他们|私人|保密|了$|着$|的$|在$|是$)/.test(head) &&
    (/^\p{Script=Han}{2,16}$/u.test(head) || /^(?:[a-z-]+ ){1,3}[a-z-]+$/i.test(head));
}

// A reason may disambiguate a bare heading locally. Do not add the reason
// to the outgoing group. An unfinished choice or an ordered step can
// need the third turn as evidence in its own right.
function scopedPreference(first: Observation, second: Observation, final: string, closes: boolean) {
  const prefix = first.sample.user, signal = second.sample.user;
  if (first.fragment || second.fragment || !second.signal) return;
  const open = predicate.test(signal) || openPreference.test(signal);
  if (activityFrame(signal) || !framePrefix(prefix, !!final && (open || cause.test(final)))) {
    // “我还是习惯先…” can look like an activity called “还是”. Ignore
    // discourse particles only for matching, never in the cited text.
    if (!closes || !final || !/^我(?:还是|依然|仍然|一贯|一直|向来|其实|倒是|一般|通常|平时|比较|个人|自己|更|也){0,4}(?:习惯|偏好|喜欢|偏爱|倾向于|通常|一般|总是)先.{2,}/.test(signal)) return;
    const action = /^(?:再|然后|接着|随后|最后)(?:再)?(?:自己|亲自)(.{2,20}?)[。！!]*$/.exec(final)?.[1];
    const scope = prefix.replace(/[，,。.!！…：: ]+$/, "").replace(/[呐啊呀呢嘛哈吧哦啦]+$/, "");
    if (!action || !framePrefix(scope, false) || !basis(signal) ||
        !deliberateAction(action) && !/^(?:动手|动笔|试|练|确认|核对|处理)/.test(action) ||
        /[他她你]|我们|家人|室友|老师|同学|老板|客户|转述|另外|顺便|取消|撤回|改主意|后悔/.test(prefix + signal + final) ||
        /[我，,。；;]|要求|说|告诉|的话|时候|(?:了|吧|呢)$/.test(action) || activityFrame(action)) return;
    const text = joined(joined(prefix, signal), final);
    if (!situational(text)) return { text, size: 3 };
    return;
  }
  if (open && (!final || cause.test(final) || activityFrame(final) || newSubject.test(final) ||
      /请|帮我|我想|我需要|另一个|还有/.test(final))) return;
  const gap = /\p{Script=Han}/u.test(signal) ? "" : " ";
  const core = open ? signal.replace(/[，,：: ]*$/, "") + gap + final : signal;
  const text = joined(prefix, core);
  if (!clean(text) || situational(text) && !(/这件事[，,:：]?$/.test(prefix) && !situational(core))) return;
  if (basis(core) || basis(text) || predicate.test(signal) && open) return { text, size: open ? 3 : 2 };
}

// Work in the original turn order. An excluded observation, assistant,
// missing actual timestamp or previously processed anchor is a hard stop.
export function* shortDeclarations(rows: Observation[], timed: WeakSet<Observation>, reviewed?: ReadonlySet<string>, finalUser?: Observation) {
  function eligible(row: Observation, localReason = false) {
    return timed.has(row) && (localReason || !reviewed?.has(row.fingerprint)) && row.sample.user.length <= 48 &&
      !row.sample.prior && !row.sample.reply && !row.adopted && !row.veto && !row.qualifier &&
      row.revision === undefined && clean(row.sample.user);
  }
  for (let start = 0; start + 1 < rows.length; start++) {
    const first = rows[start]!, second = rows[start + 1]!, third = rows[start + 2];
    const adjacent = (row: Observation, prev: Observation, localReason = false) =>
      priorObservation(row) === prev && row.time >= prev.time && row.time - prev.time <= 15000 &&
      row.time - first.time <= 45000 && eligible(row, localReason);
    if (!eligible(first) || !adjacent(second, first)) continue;
    // Deep mode can have reviewed an explanation separately. It may
    // still disambiguate a heading locally, never rejoin the wire group.
    const final = third && !third.fragment && adjacent(third, second, cause.test(third.sample.user))
      ? third.sample.user : "";
    // A filtered later correction can leave no row. Check the original
    // user position before lending an implicit activity to a short step.
    const scoped = scopedPreference(first, second, final, !!third && third === finalUser);
    const existing = first.fragment;
    let text = scoped?.text ?? existing?.text ?? first.sample.user;
    if (!scoped && (!first.signal || !basis(text))) continue;
    const size = scoped?.size ?? existing?.parts.length ?? 1;
    const members = rows.slice(start, start + size);
    if (existing && (members.length !== size || members.some((r, i) => r.fragment !== existing ||
        existing.parts[i] !== r.sample.user || i > 0 && !adjacent(r, members[i - 1]!)))) continue;
    for (let k = start + size; k < rows.length && members.length < 6; k++) {
      const row = rows[k]!;
      if (row.fragment || !adjacent(row, members.at(-1)!) || !continuation(text, row.sample.user)) break;
      members.push(row);
      text = joined(text, row.sample.user);
    }
    if (!scoped && members.length === size || !clean(text)) continue;
    yield { members, fragment: { start, text, parts: members.map(row => row.sample.user) } };
    start += members.length - 1;
  }
}
