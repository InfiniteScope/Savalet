import type { UserProfileEntry } from "@savalet/contracts";
import { routineApplies, routineTrigger, workflowTask } from "./experiences.ts";
import { activityFrame } from "./preference-frame.ts";
import { ventOnly } from "./preference-emphasis.ts";
import { matchingQuery } from "./preference-query.ts";
import { exampleTopic } from "./interests.ts";
import { asksForGuidance, comparisonQuestion, creates, delegates, existingItem, gerundCommand, normalizeRequest, nounAction, objectText, operation, operations, sameOperation, singular, type Action, type Operation } from "./preference-action.ts";

/** Only the situation may trigger a preference. A word in an example, the
 * preferred output, or a rationale is not evidence of the current task. */
interface Situation {
  task: string;
  operation?: Action | undefined;
  audience?: string;
  roleText?: string;
  purpose?: boolean;
}
export interface RequestSituation extends Situation {
  original: string;
  source: string;
  inputAction?: Action;
  resolved?: string;
  participating?: boolean;
  usualDraft?: boolean;
}

const schoolStages: Readonly<Record<string, string>> = { 初: "初中", 高: "高中", 大: "大学" };

// Only use an explicitly named stage. A grade number alone does not
// establish a particular school system, age, or stage.
function studentGroup(name: string) {
  const school = /^(小学|初中|高中|大学|幼儿园)?(?:的)?(?:学生|生|同学|孩子)$/u.exec(name);
  if (school?.[1] || name === "学生") return { stage: school?.[1] };
  const grade = /^(?:(小学|初中|高中|大学)?[一二三四五六七八九十\d]{1,2}年级|([初高大])[一二三四])(?:的)?(?:学生|同学|孩子|新生)?$/u.exec(name);
  if (grade) return { stage: grade[2] ? schoolStages[grade[2]] : grade[1] };
}

/** A named list shares one request. A preference requiring the whole list
 * still needs the whole list. Never infer a member from a substring alone. */
function namedAudience(condition: PreferenceCondition, request: RequestSituation): boolean {
  const expected = condition.audience;
  if (!expected) return true;
  // A named group can be narrower than a generic audience. Match only
  // a literal head, in that direction. A parent of a pupil is a new head.
  if (request.audience) {
    const observed = request.audience;
    if (expected === observed) return true;
    // 我们项目的负责人 and 我们项目负责人 name the same role. Only
    // compare the complete compound, never its possessor in isolation.
    if (expected.replaceAll("的", "") === observed.replaceAll("的", "")) return true;
    const group = studentGroup(observed);
    if (group && (expected === "学生" && group.stage !== "幼儿园" ||
        group.stage && (expected === group.stage + "生" || expected === group.stage + "学生"))) return true;
    if (!incompatibleAudience(expected, observed) &&
        (observed.endsWith(" " + expected) || /^\p{Script=Han}{2,3}$/u.test(expected) && observed.endsWith(expected))) return true;
    const members = (list: string) => list.split(/、|和|与|以及| and /u).map((name, i) => {
      const value = i ? name.trim().replace(/^(?:给|替|为|向|to |for )/u, "") : name.trim();
      return singular(value.replace(/^the /u, "").replace(/们$/u, ""));
    });
    const named = new Set(members(request.roleText ?? request.audience));
    return members(condition.roleText ?? expected).every(name => named.has(name));
  }
  // "For X" and 为X can name the purpose of a deliverable. Require
  // the complete compound XY, never a mention of X or a competing role.
  const product = condition.operation?.object ?? condition.product;
  return !!(condition.purpose && product && request.operation && (creates(request.operation.family) ||
      condition.operation?.family === request.operation.family && operations.produce.test(request.operation.word + "一份")) &&
    request.operation.object.replaceAll("的", "").replaceAll(" ", "") === (expected + product).replaceAll(" ", ""));
}

// A known recipient and a known product must belong to the same clause.
// A similar document for B cannot borrow an exact match addressed to A.
export function audienceMatches(condition: PreferenceCondition, requests: readonly RequestSituation[]) {
  const named = requests.map(r => namedAudience(condition, r));
  const op = condition.operation;
  const exact = requests.length > 1 && op?.object && requests.map(r =>
    r.operation?.object === op.object && compatibleOperation(op.family, r.operation.family));
  const bound = named.includes(true);
  return named.map((same, i) => {
    if (bound && exact && exact.includes(true) && !exact[i]) return "veto";
    if (same) return "direct";
    const other = requests[i]!.audience;
    return !bound && other && !incompatibleAudience(condition.audience!, other) ? "possible" : "veto";
  });
}

export interface PreferenceCondition extends Situation {
  trigger: string;
  action: string;
  source?: string;
  teaching?: string;
  product?: string;
  described: boolean;
}

export const GENERIC_CONCEPT = /^(?:(?:新的?|陌生的?|抽象的?|复杂的?|专业的?|不熟悉的?)?(?:概念|原理|知识点|术语|方法)(?:或方法)?|(?:(?:new|complex|abstract|unfamiliar) )?(?:concepts?|ideas?|terms?|methods?))$/iu;

const norm = (s: string) => s.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");
const compact = (s: string) => norm(s).replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, "");

// Require an actual recipient position on both sides. A person mentioned
// inside the material or as its author is not necessarily the audience.
const role = /(?:收件人|听众|受众|读者|观众|沟通对象|汇报对象)(?:主要)?(?:为|是|[:：])|(?:发给|寄给|送给|面向|针对|给|供(?=.{1,20}(?:使用|看|读|听))|(?<!因|作|称|改|转|换|认|解|译|成|视|以|分|怎|行|用|方|导|倾)[为向替](?!了)|跟(?=[^,。!?;]{1,20}(?:说|讲|解释|介绍)))(?!我(?!的|们|家)|你(?!的|们)|出(?=一|点|个|些|[多少几]|$)|一[封篇段份个张]|点|个|拟一|写一|做一|[些多少几何什啥])/u;
const roleEnd = /(?:把|将|写|撰写|编写|起草|草拟|拟定?|准备|做|弄|搞|画|[来出整](?=一?[封份篇张段个则条本套幅场首页版])|制作|生成|编制|讲解?|解释|说一?下|举例|举个例|介绍|汇报|演示|呈现|说明|整理|总结|描述|设计|提供|发送|提交|发一|发个|传达|交流|沟通|分享|解答|展示|一[封篇段份个张]|致|表达|看|阅读|使用|听(?:的|$)|读(?:的|$))/gu;
const mannerPhrase = /(?:用|以)(?!什么|哪|怎样|如何)[^,。!?;]{1,10}的(?:语气|语调|口吻|方式|措辞|语言)$/u;
const roleEn = /(?<!-)\b(?:for|to|addressed to|aimed at|targeting|intended for|audience (?:is|=)|recipients? (?:is|are|=)) (?!me\b|us\b|you\b|(?:a |an |the )?(?:be|do|write|create|review|give|have|find|make|prepare|use|explain|show|draft|send|edit|learn|understand|summarize|translate)\b)([^,.;!?\n]{1,48}?)(?= (?:about|on|[a-z]+ing(?= (?:the|them|him|her|to|for|about|that) )|that|which|who|with|using|into|in(?! charge)|from|based on|and then|instead of|rather than|please)\b|[,.;!?\n]|$)/u;

// A recipient noun phrase may contain a predicate (教学设计团队).
// Prefer a later predicate when the earlier one has a role-forming suffix.
function roleBoundary(clause: string) {
  // When a predicate has its own argument, the name before it is a
  // recipient. 给合同分类 has no such argument after 分类.
  const op = operation(clause);
  const roleSuffix = /^(?:师|员|者|人|团队|组|部门|小组|负责人|代表|会(?=.{1,20}))/u;
  const predicate = op && op.index > 0 && op.object.length >= 2 && !roleSuffix.test(op.object) &&
    clause.slice(op.index + op.word.length).includes(op.object) ? op : undefined;
  for (const hit of clause.matchAll(roleEnd)) {
    if (!hit.index) continue;
    const tail = clause.slice(hit.index + hit[0].length);
    if (roleSuffix.test(tail)) continue;
    if (!predicate || hit.index <= predicate.index) return hit;
    // A role can end in an action noun (实习编辑). With two adjacent
    // predicates, prefer the one which has its own following argument.
    if (hit.index === predicate.index + predicate.word.length && !hit[0].startsWith("一") &&
        !/^(?:作|稿|法)/u.test(tail) && (tail.length >= 2 || /阅读|使用|看|听/u.test(hit[0]))) return hit;
    break;
  }
  if (predicate) return { index: predicate.index, 0: predicate.word };
}

function situation(text: string): Situation {
  const bound = recipient(text);
  const op = operation(bound.task, !!bound.audience);
  if (op && !op.object && bound.audience && ["review", "compare", "analyze"].includes(op.family) &&
      operations.produce.test(op.word + "一份")) {
    return { task: text, operation: { ...op, object: bound.audience } };
  }
  if (op?.family === "reply" && bound.audience && /^(?:这|那)[条封张份篇段]/u.test(bound.audience)) {
    return { task: text, operation: { ...op, object: bound.audience } };
  }
  // A completed verb may modify an existing object, or be the background
  // of a follow-up request. Bind the next action after removing that verb.
  if (op && (creates(op.family) || op.family === "move")) {
    const tail = bound.task.slice(op.index + op.word.length);
    const done = /^(?:过|好|完|了)?的|^(?:好|完)了(?=[,。!?;]|$)/u.exec(tail);
    if (done) {
      const task = bound.task.slice(0, op.index) + tail.slice(done[0].length);
      const current = operation(task);
      return { task: current ? task : "", operation: current };
    }
  }
  return { ...bound, operation: op };
}

function recipient(text: string): Situation {
  const named = /^([^,。!?;]{1,18}?)(?:是|作为)(?:主要)?(?:收件人|听众|受众|读者|沟通对象|汇报对象)[,。;]\s*(.+)$/u.exec(text);
  if (named) text = "受众是" + named[1] + "," + named[2];
  // An indirect object has the same role as a recipient introduced by
  // "to". Canonicalize only explicit teaching and audience constructions.
  text = text.replace(/^([a-z -]{2,36}) (?:is|are) (?:the )?(?:intended )?(?:audience|recipients?)[,.;]\s*/u, "audience is $1, ")
    .replace(/\b(?:walk (.{2,36}?) through|help (.{2,36}?) understand) ([^,.;!?]+)/u, "explain $3 to $1$2")
    .replace(/\b(write|draft|compose) ((?:(?:the|our|my) )?(?!(?:to|for|me|us|a|an)\b)[a-z-]+(?: (?!about|for|to|with|and)[a-z-]+){0,2}?) (an? [^,.;!?]+)(?=[,.;!?]|$)/u, "$1 $3 for $2")
    .replace(/用([^,。!?;]{1,18}?)(?:能|可以)(?:听|看|读)懂的(?:话|方式|语言)/u, "给$1");
  const mark = role.exec(text);
  const en = mark ? null : roleEn.exec(text);
  if (!mark && !en) return { task: text };
  let start: number, end: number, name: string;
  if (mark) {
    start = mark.index;
    const from = start + mark[0].length;
    const clause = text.slice(from).split(/[,。!?;:]/u, 1)[0]!;
    const named = /(?:是|为|:)$/u.test(mark[0]) && mark[0].length > 1;
    // A role can start with an action ("讲解员", "设计师"). Search
    // for the next action only after at least one character of the role.
    const boundary = named ? undefined : roleBoundary(clause);
    const possessive = clause.lastIndexOf("的", boundary?.index ?? clause.length);
    // 给 can introduce the object of an operation (给照片分类) rather
    // than a recipient. Require a recipient construction or a prior verb.
    if (/^[给为向替跟]$/u.test(mark[0]) && !boundary && possessive < 0 && !operation(text.slice(0, start))) return { task: text };
    const limit = boundary?.index ?? clause.length;
    // In 给新来的同事写, the possessive is part of the name. In 写给
    // 新来的同事的通知, only the final 的 introduces the deliverable.
    const followsAction = /(?:[写拟][封份篇条段个]?|制作|做|起草|编制|准备|想要|需要|一[封份篇张段个则条本套幅场首页版])$/u.test(text.slice(0, start));
    const afterTask = !boundary && (operation(text.slice(0, start)) || mark[0] !== "给" && /[,;。]/u.test(text[from + clause.length] ?? "")) && !followsAction;
    const stop = !named && possessive > 0 && (!afterTask || possessive === clause.length - 1) &&
      (!boundary || followsAction || /(?:把|将)$/u.test(text.slice(0, start)) ||
        /^(?:一?[下遍份个]|吧|呗|吗)?$/u.test(clause.slice(limit + boundary[0].length)))
      ? possessive : limit;
    if (!stop || stop > 22) return { task: text };
    // A prepositional phrase specifying manner belongs with the verb.
    // Leave it on the task so a preference requiring that manner stays narrow.
    const manner = boundary && mannerPhrase.exec(clause.slice(0, stop));
    const until = manner?.index || stop;
    name = clause.slice(0, until).replace(/(?:使用|阅读|收听|看|听)?的$/u, "")
      .replace(/(?:(?:通俗|简单|简短|详细|仔细|大致|认真|简要|直接|具体|清晰|快速)地?|帮忙|帮我|麻烦|请你?|分别|各自|一起|各|先|也|再|都){1,3}$/u, "");
    end = from + until + (until === stop && stop !== limit ? 1 : 0);
    const tail = /^(?:阅读|使用|看|听|读)(?:的|(?=[,。!?;]|$))/u.exec(text.slice(end));
    if (tail) end += tail[0].length;
  } else if (en) {
    start = en.index;
    if (en[0].startsWith("to ") && operations.translate.test(text.slice(0, start))) return { task: text };
    if (/\b(?:prepare|preparing|preparation|ready|ask|asking|search|searching|look|looking|tips|advice|ideas|pointers|guidance)\s*$/u.test(text.slice(0, start))) return { task: text };
    end = en.index + en[0].length;
    name = en[1]!;
    // A participle may modify a recipient ("incoming students"), while
    // a recognizable action in "for drafting reports" describes a purpose.
    if (/^[a-z]+ing\b/u.test(name) && (!name.includes(" ") || operation(name)?.index === 0)) return { task: text };
  } else return { task: text };
  const roleText = name.trim().replace(/^(?:我的|我们的?|我家(?!人)|我(?=家人)|咱们的?|这群|这些|那群|那些|一群|一位|(?:the|a|an|this|these|that|those|my|our|your|a group of|an audience of) ){1,2}/u, "")
    .replace(/(?:吧|呗|哈|呀|啦|呢|啊|吗)?$/u, "").replace(/们$/u, "").replace(/ audience$/u, "").trim();
  const audience = singular(roleText);
  if (!audience || /^(?:了|什么|啥|何|我|你|大家|一下|怎么)$/u.test(audience)) return { task: text };
  const task = (text.slice(0, start) + text.slice(end)).replace(/\s+/gu, " ").replace(/^[\s,.。!?;]+|[\s,.。!?;]+$/gu, "");
  return { task, audience, roleText, purpose: !!mark && /^(?:为|针对|面向)$/u.test(mark[0]) || !!en?.[0].startsWith("for ") };
}

export function requestSituation(query: string): RequestSituation {
  const normalized = normalizeRequest(compact(query));
  const withSource = (task: string, source: string) => ({ ...situation(task), original: normalized, source });
  // A passage may be the material being cited or searched. It is never
  // the output of a writing task merely because it follows "from".
  const from = /(?:从|在)([^,。!?;]{2,60}?)(?:里面|当中|之中|里|中)[,。]?(?=[^,。!?;]{1,48})/u.exec(normalized);
  if (from) {
    const bound = situation(normalized.replace(from[0], ""));
    if (bound.operation && ["extract", "search"].includes(bound.operation.family)) {
      return { ...bound, source: from[1]!, original: normalized };
    }
  }
  // Select the requested output before interpreting mentions in its input.
  const output = /(?:把|将|由|用|根据)([^,。!?;]{1,72}?)(整理|汇总|归纳|梳理|提炼|分析|编写|撰写|改写|写|编|做|制作|总结)(?:成|为)([^。!?;]+)/u.exec(normalized);
  if (output && !operation(normalized.slice(0, output.index))) {
    const [, source, audience] = /^(.+?)(给[^,。!?;]{1,20})?$/u.exec(output[1]!)!;
    // 整理A成B explicitly requests work on A and a deliverable B. Keep
    // both roles. Writing B based on A does not ask for another copy of A.
    const input = operation(output[2]! + source);
    const goal = normalized.slice(0, output.index) + (audience ?? "") + "整理成" + output[3];
    return { ...withSource(goal, source!), ...(input && !creates(input.family) && { inputAction: input }) };
  }
  const basis = /\b(?:use|take) (.{2,90}?) as (?:the |a |an )?(?:source(?: material)?|input|background|basis|material|template|reference),? (for|and(?: then)?|to) (.+)/u.exec(normalized);
  if (basis) return withSource((basis[2] === "for" ? "create " : "") + basis[3], basis[1]!);
  const transform = /\b(turn|convert|make|transform|organi[sz]e|summari[sz]e|rewrite) (.{2,90}?) into (.+)/u.exec(normalized);
  if (transform && !operation(normalized.slice(0, transform.index))) {
    const input = operation(transform[1] + " " + transform[2]);
    return { ...withSource(normalized.slice(0, transform.index) + "create " + transform[3], transform[2]!),
      ...(input?.index === 0 && !creates(input.family) && { inputAction: input }) };
  }
  const using = /\buse (.{2,90}?) to (.+)/u.exec(normalized);
  if (using) return withSource(normalized.slice(0, using.index) + using[2], using[1]!);
  const madeFrom = /\b(?:build|make|create|compose) (.{2,90}?) out of (.+)/u.exec(normalized);
  if (madeFrom) return withSource("create " + madeFrom[1], madeFrom[2]!);
  const basedOn = /(?:以|拿|把|将|用)([^,。!?;]{2,80}?)(?:为|作(?:为)?|做)(?:依据|基础|参考(?:资料)?|素材|准),?/u.exec(normalized);
  if (basedOn) return withSource(normalized.replace(basedOn[0], ""), basedOn[1]!);
  const after = /^(.{2,100}?)\s+(?:based on|using|from|according to|by referring to)\s+(.{2,100})$/u.exec(normalized);
  if (after && operation(after[1]!)) return withSource(after[1]!, after[2]!);
  const source = /(?:根据|基于|参考|参照|依照|按照?|照着?|结合|依据|利用|围绕|读完|看完|[用拿从](?=[这那])|(?<!使|作|应|利|采)用(?=[^,。!?;]{2,36}(?:写|编|出|做|拟|画|整理|设计|起草)一?[封篇份个张段条版])|based on |using |given |^from )([^,。!?;]{2,80}?)(?:[,，]\s*|(?:来|再|帮我|替我)?(?=给|面向|为(?=.{1,18}(?:写|起草|拟|做|准备))|起草|拟一|写|撰写|编写|制作|整理|生成|制定|制订|规划|分析|提取|列出|[做编出画拟](?=一?[封篇份个张段条版])|设计|总结|归纳|整理成|汇总成))/u.exec(normalized);
  if (source) {
    // Prefer an explicit clause boundary. A verb inside the input's title
    // (e.g. "总结") must not outrank the operation after the comma.
    const prefix = normalized.slice(0, source.index);
    const tail = normalized.slice(source.index + source[0].length);
    const clause = /^([^,。!?;]{1,60}),\s*(.+)$/u.exec(tail);
    if (clause && !source[0].includes(",") && operation(clause[2]!)) {
      return withSource(prefix + clause[2], source[1]! + clause[1]!);
    }
    // A determiner alone cannot be the source. In "根据这份分析提纲起草
    // 一份通知", the predicate after the title has its own object.
    if (/^[这那]一?[份批篇本封张个]$/u.test(source[1]!)) {
      const title = /^([^,。!?;]{2,48}?)(?=(?:给|为|面向|撰写|编写|写|起草|制作|拟|做|生成|整理|设计)[^,。!?;]{2})/u.exec(tail);
      if (title) return withSource(prefix + tail.slice(title[0].length), source[1]! + title[0]);
    }
    return withSource(prefix + tail, source[1]!);
  }
  const background = /^(?:我(?:们)?[^,。!?;]{0,28}?(?:写|做|拟|编|画|整理|准备)(?:了|过|好|完)|这是|(?:我)?(?:已经|刚刚?|刚才|之前|昨天|上次)|i (?:just |already )?wrote )[^,。!?;]{1,80}[,，]\s*/u.exec(normalized);
  if (background) {
    const past = operation(background[0]);
    if (past) {
      const current = normalized.slice(background[0].length);
      const task = situation(current);
      // An implicit pronoun can resolve the object of a follow-up review.
      // Never turn a completed operation into a new request to produce it.
      const action = task.operation;
      if (action?.family === "review" && /^(?:你|它|这(?:个|份)?|it|this)?$/u.test(action.object) && past.object) {
        task.operation = { ...action, object: past.object.replace(/^完了?/u, "") };
      }
      return { ...task, original: normalized, source: background[0] };
    }
  }
  return { ...situation(normalized), original: normalized, source: "" };
}

const boundary = /(?:[,。;.!?]\s*)?(?:然后(?:再)?|接着|随后|之后|同时|顺便|顺手|另外|(?<!改天|回头|下次|以后|日后|明天)再(?!次|三)|并(?:且)?|(?:和|以及|与|、)(?=一[封篇段份个张]|\s*[给替为])|\b(?:and(?: then)?|then|as well as|before|after)\b)\s*|[,。;.!?]\s*/gu;
export const teachingAction = /讲[讲解下清]|讲一[讲下]|(?:^|请你?|帮我|麻烦)讲(?!座|师|稿|台|堂|义)(?=[^,。!?;]{2})|解释|介绍|\b(?:explain|teach|walk me through)\b/u;
const inputClause = /(?:是|作为)(?:主要)?(?:收件人|听众|受众|读者|沟通对象|汇报对象)$|^(?:根据|基于|参考|参照|依照|按照|照着|结合|依据|利用|我(?:们)?(?:已经|刚刚?|之前|昨天|上次)|这是|based on |(?:use|take) (?=.+ as )|using |given |from |i (?:just |already )?wrote )/u;
const ellipsis = /^(?:它们?|这个|这份|it|them|this|that|these|those|(?:(?:could|can|would|will) you|please|帮我|帮忙|请|先|再|也|麻烦|顺便|\s)*)$/u;

/** Bind actions only across real clause boundaries. Noun coordination,
 * introductory material and output constraints stay with their predicate. */
export function requestTasks(text: string): RequestSituation[] {
  const normalized = compact(text);
  const tasks = splitTasks(normalized);
  // "整理" can omit the classifier of a new document when the user
  // explicitly invokes their usual method. An existing item or a filing
  // instruction, including one in the following clause, is not a draft.
  if (normalized.includes("整理") && !operations.move.test(normalized) && !operations.translate.test(normalized) &&
      !/归档|存档|分类|收好|打包|文件夹|现有|已有|写[完好过]|成稿|旧的/u.test(normalized) &&
      !pastItem.test(normalized) && !existingItem(normalized)) {
    for (const task of tasks) {
      const op = task.operation;
      if (op?.word === "整理" && isCommandAt(task, op.index) &&
          /^(?:我的?)?(?:(?:平时|平常|一贯|日常|惯常|以往)的?(?:方式|做法|习惯|风格|偏好)|习惯|惯例|老规矩)$/u.test(task.source) &&
          !/^(?:一下)?[这那][一两]?[\d份篇张封个批些]/u.test(task.task.slice(op.index + op.word.length))) task.usualDraft = true;
    }
  }
  return tasks;
}

function splitTasks(normalized: string): RequestSituation[] {
  const stops = [...normalized.matchAll(boundary)];
  if (!stops.length || stops.length > 16) return [requestSituation(normalized)];
  const tasks: RequestSituation[] = [];
  let start = 0;
  let sharedVerb = "";
  for (const [i, stop] of stops.entries()) {
    const next = stop.index + stop[0].length;
    const left = sharedVerb + normalized.slice(start, stop.index).trim();
    const right = normalized.slice(next, stops[i + 1]?.index).trim();
    if (!left || !right || /^我[^,。!?;]{0,32}(?:写|做|拟|编|画|整理|准备)(?:了|过|好|完)/u.test(left)) continue;
    const before = requestSituation(left);
    if (inputClause.test(left) && (!before.source || !before.operation?.object)) continue;
    if (!before.operation && !teachingAction.test(before.task)) continue;
    const after = requestSituation(right);
    // A new article or classifier can introduce another whole object.
    // Never copy a recipient or split a comparison into separate tasks.
    const inherit = before.operation?.object && before.operation.family !== "compare" &&
      !after.source && (!before.audience || after.audience) && (
        /\band\b/u.test(stop[0]) && /^(?:a|an|the) [a-z]/u.test(right) ||
        !/[。.!?]/u.test(stop[0]) && (after.audience || /和|以及|与|、|另外|再/u.test(stop[0])) &&
        /^一[封篇段份个张][^,。!?;]{2}/u.test(after.task)
      );
    if (!inherit && !after.operation && !teachingAction.test(after.task)) continue;
    if (after.operation?.family === "advise" || /^(?:关于|介绍一下如何|about |regarding |including |such as )/u.test(right)) continue;
    tasks.push(before);
    sharedVerb = inherit ? before.operation!.word + " " : "";
    start = next;
    if (tasks.length === 3) return [requestSituation(normalized)];
  }
  tasks.push(requestSituation(sharedVerb + normalized.slice(start)));
  if (tasks.length === 2) {
    const first = tasks[0]!.operation;
    const last = tasks[1]!.operation;
    // Only a missing argument or a pronoun can share the other object.
    // A named recipient never migrates across the boundary.
    if (first && last && ellipsis.test(first.object) !== ellipsis.test(last.object)) {
      const [short, full] = ellipsis.test(first.object) ? [tasks[0]!, last] : [tasks[1]!, first];
      const action = short.operation!;
      action.object = full.object;
      if (!short.audience && !short.source) {
        short.resolved = action.word + (/[a-z]$/u.test(action.word) ? " " : "") + full.object;
      }
    }
  }
  return tasks;
}

// Handwritten entries can put the condition on either side of the choice.
// Reuse the learner's structural split, never its authority to create a draft.
// Keep the original text for display, and never encode the preferred method.
function conditionParts(text: string) {
  const cn = /^(?:以后|今后|每次|每回|平时|我习惯在)?([^，,。！？\n]{2,60}?)(?:的时候|时)(?:[，, ]+|(?=我|用|请|先|要|别|不|只|多|给|最好|尽量|避免|优先|默认|(?:特别|非常|很|最)?(?:讨厌|反感|喜欢)))(.+)$/u.exec(text);
  const en = /^(?:for |in |with |when(?:ever)? (?:i |we |you )?|while (?:i |we |you )?)([^,，\n]{2,72})[,，]\s*(.+)$/iu.exec(text);
  if (cn || en) return { trigger: cn?.[1] ?? en![1]!.replace(/ by default$/iu, ""), action: (cn ?? en)![2]!, product: /^for /iu.test(text) };
  // "I prefer X to contain Y" describes an output. A comparison with a
  // second noun ("I prefer X to Y") does not establish an activity.
  const output = /^i (?:usually |always )?(?:prefer|like|want) ((?:[a-z-]+ ){0,4}[a-z-]+s) to ((?:include|contain|show|have|list|omit|(?:link|refer) to|(?:begin|start|end) with) [^,.;!?]{2,68}[.!]?)$/iu.exec(text);
  if (output) return { trigger: output[1]!, action: output[2]!, product: true };
  const frame = activityFrame(text);
  if (frame && !/\b(?:is|are)\b/iu.test(frame.activity)) return { trigger: frame.activity, action: frame.method, product: frame.english?.toLowerCase() === "for" };
  const recurring = /^(?:每次|每当|每逢|如果是|只要是)([^,，。!！?？]{2,44})[,，]\s*(.+)$/u.exec(text);
  if (recurring) return { trigger: recurring[1]!, action: recurring[2]!, product: false };
  const suffix = /^(.{2,100}?)[,，]\s*(?:尤其是|特别是|仅限|仅)?在([^,，。!?]{2,44}?)(?:的时候|时)[。.!]?$/u.exec(text)
    ?? /^(i (?:prefer|like|usually|always|normally|typically) [^,.!?]{3,92}) in ((?:[a-z-]+ ){1,5}[a-z-]+)[.!]?$/iu.exec(text);
  if (suffix) return { trigger: suffix[2]!, action: suffix[1]!, product: /^[a-z]/iu.test(suffix[2]!) };
}

// A short aside before a conditional cannot make it a global style.
// Preserve a substantive opinion alongside the method for override checks.
function scopedChoice(text: string) {
  const lead = /^([^，,。.!！?？;；\n]{1,42})[，,。.!！?？;；]+\s*(?:所以|因此|so )?(.+)$/iu.exec(text);
  if (lead) {
    const first = matchingQuery(lead[1]!);
    const aside = ventOnly(first);
    if (aside || /^(?:我(?:特别|很|非常|最)?(?:讨厌|反感|不喜欢)|i (?:really )?(?:hate|dislike) )/iu.test(first) && !operation(first)) {
      const next = conditionParts(matchingQuery(lead[2]!));
      if (next) return aside ? next : { ...next, action: next.action.replace(/[。.!！]+$/u, "") + "。" + first };
    }
  }
  return conditionParts(matchingQuery(text));
}

function cleanTrigger(text: string) {
  return compact(text)
    .replace(/^(?:当我?需要|当我(?:在|会)?|我(?:平时|每次|通常|一般)(?:会|在)?|(?:usually|normally|typically) )/u, "")
    .replace(/^(?:(?:当|每次)?我?(?:需要|要求|请|让|希望)(?:你|帮忙|帮我)|帮忙|给我(?!的|们|家)|(?:i |we )?(?:ask|need|want) you to )/u, "")
    .replace(/^(?:当我(?:要求|请|让)你|我?(?:每当|每次|平时|通常|习惯|更?喜欢)?在|(?:我)?(?:需要|请你?|帮我|替我)(?=给|面向|为|撰写|写|编辑|翻译|做|准备|整理|起草)|关于|每当|我(?=[^的们]))/u, "")
    .replace(/^(?:(?:am|are) |(?:asked|need|want) to |(?:help(?:ing)?|assist(?:ing)?) (?:me|us) (?:to |with )?){1,2}/u, "")
    .replace(/(?:都|我会|通常)$/u, "");
}

export function preferenceCondition(entry: UserProfileEntry): PreferenceCondition | undefined {
  if (entry.key.startsWith("behavior_") || entry.key === "chat_tone" ||
      !["workflow", "communication", "coding_style", "constraint"].includes(entry.category)) return;
  const text = entry.value.trim();
  const example = exampleTopic(text);
  const parts = /^preferred_languages?$/.test(entry.key) && !/(?:时|\bwhen\b)/iu.test(text) ? undefined : scopedChoice(text);
  const label = entry.key.startsWith("routine_") && !entry.key.startsWith("routine_pair_") ? entry.label?.split(" · ")[0] : undefined;
  const trigger = parts?.trigger ?? example ?? label;
  if (!trigger) return;
  const normalized = cleanTrigger(matchingQuery(trigger));
  const parsed = requestSituation(normalized);
  const { source, original, ...context } = parsed;
  // "For design reports" names a product. Only an action noun at the
  // head of that product or a gerund can supply an operation here.
  const noun = parts?.product ? singular(context.task.replace(/^(?:a|an|the) /u, "")) : undefined;
  if (noun && /^(?![a-z]+ing\b)[a-z]/u.test(noun)) {
    context.operation = /^(?:my|our|your) /u.test(noun) ? undefined : nounAction(noun);
  }
  const topic = example ?? /^(?:给我|向我|跟我)?(?:讲解?|解释|介绍|解读|理解|学习|explain(?:ing)? |teach(?:ing)? )(.+)$/iu.exec(context.task)?.[1];
  const product = !context.operation ? noun : undefined;
  return { trigger: normalized, ...context, ...(source && { source }), action: parts?.action ?? text, ...(topic && { teaching: compact(topic) }),
    ...(product && { product }), described: !!parts };
}

export function teachingSubject(topic: string): string {
  return topic.replace(/(?:的)?(?:概念|原理|知识点|术语|方法)$| (?:concepts?|principles?|terms?)$/u, "").trim() || topic;
}

/** Keep the requested operation separate from quoted input and negative
 * clauses. Overrides are checked against the entire original query. */
export function positiveRequest(text: string): string {
  const normalized = compact(text);
  const request = normalized
    .replace(/(?:原文(?=\s*[:：“「"‘])|(?<!根据|按照?|基于|参照|参考|依据|对照|照着?)原文(?!引用|摘录|照抄)|原话|他说|她说|同事说|朋友说|示例[:：]|例如|比如|e\.g\.|\bquote(?=\s*[:：“「"‘]))\s*[:：]?\s*(?:[“「"‘][^”」"’\n]{0,480}[”」"’]|[^,。!?\n;]{1,240})/gu,
      // Keep the fact that the original was requested, without carrying its contents.
      s => /^(?:原文|原话)(?!\s*[:：“「"‘])/u.test(s) ? "原文" : " ")
    .replace(/[“「"‘][^”」"’\n]{0,480}[”」"’](?=.{0,12}(?:翻译|译成|改写|转述|润色|抄写|这句话))/gu, " ")
    // "Only output the translation" constrains the output. The final
    // 翻译 is a noun, not a second action with a new object.
    .replace(/只(?:给|输出|返回|要)翻译(?:结果)?(?=[,。.!?;]|$)/gu, " ")
    .replace(/(?:不要|不是要|不是让你|不是(?=给|写给|面向|发给|针对)|不准备|不打算|不需要|不必|不用|无需|先别|(?<!分|特|个|区|识|告)别(?:再|(?=翻译|校对|核对|写|整理|分析|做|讲|画|审|帮|给|发|用|放|拿|加|列|带|附))|不(?:写|做|读|审|考虑|讨论|涉及)|忽略|取消|跳过|\b(?:do not|don['’]t|no need to|skip|avoid|without|instead of|not)\b)[^,。!?\n;]{0,120}?(?=而是|改为|改成|只需|只要|只想|只做|[,。!?\n;]|$)/gu, " ")
    .trim();
  return request === normalized ? text : request;
}

// Roles that differ by a restriction on the same head are not aliases.
// Dense embeddings often score pairs such as 国内客户/国外客户 highly.
function incompatibleAudience(expected: string, observed: string): boolean {
  if (expected === observed) return false;
  const school = studentGroup(expected)?.stage, other = studentGroup(observed)?.stage;
  if (school && other && school !== other) return true;
  const unqualified = (s: string) => s.replace(/^(?:未|非|不|无|仅|non[- ]|un(?=[a-z]))/u, "");
  if (unqualified(expected) === unqualified(observed)) return true;
  const enHead = expected.split(" ").at(-1)!;
  if (expected !== enHead && /^[a-z-]+$/.test(enHead) && observed.split(" ").at(-1) === enHead) return true;
  const derivative = (long: string, short: string) => long.startsWith(short) &&
    (/^\p{Script=Han}/u.test(short) ? long.length >= short.length + 2 : /^(?: |s?[’'])/u.test(long.slice(short.length)));
  const a = expected.replaceAll("的", ""), b = observed.replaceAll("的", "");
  if (derivative(b, a) || derivative(a, b)) return true;
  const excluded = /^(?:former |ex[- ]|non[- ]|prospective |previous |inactive |未来|潜在|曾经|前任|已离|不再)/u;
  if (excluded.test(observed) !== excluded.test(expected)) return true;
  const commonHead = expected.slice(-2);
  if (/^\p{Script=Han}{2}$/u.test(commonHead) && observed.endsWith(commonHead)) {
    if (expected.endsWith(observed)) return true;
    if (!observed.endsWith(expected) && !observed.endsWith("的" + commonHead)) return true;
  }
  return false;
}

const enquiry = /^(?:请问?|我想知道|能否解释|帮我理解|请解释|解释(?:一下|下)?)?(?:为什么|为何|谁|什么是|是否有必要|有没有必要|如何理解|怎么理解|怎么|如何|怎样)|^(?:(?:could you |please )?(?:what (?:is|are)|who|why|how (?:do|can|to|should)|when should|explain))\b/iu;
const counts = /(?:统计|数数|数一数|数一下)[^,。!?;]{0,32}(?:词频|字数|次数|数量)|出现(?:了|过)?(?:几次|多少次)|\b(?:word (?:count|frequenc(?:y|ies))|frequency of|count (?:the )?(?:words?|occurrences?|how many)|how (?:often|many times) [a-z -]{1,38} appears?)\b/u;
const presentation = /(?:分享|演讲|汇报|讲座|交流会|讨论会)$/u;
const qualified = /^(?:仅(?:限于?|在|当)|只(?:限于?|在|有|当)|如果|当|only (?:if|when) |if )/iu;
const attribute = /(?:多少|有多[大小高矮长短远近重快慢深宽]|多[大高长远重宽](?:尺寸|距离|面积)?[?呢吗。!]|几[点号页公里米元块岁成]|什么时候|何时|哪(?:一?天|一?年|里|儿)|谁的|是谁|(?:地点|地址|位置|日期|时间)(?:是|在|为)?哪|了(?:吗|没)|怎么卖|贵不贵|值不值|如何[?。!]*$)|\b(?:how (?:many|much|long|large|small|far|big|tall|wide|deep|old|expensive|costly|formal)|(?:what|which) (?:size|price|length|time|day|date|company|person)|(?:what|when|where|who) (?:was|were|did|is|are)|is there|does it cost|do .+ cost)\b/u;

const literalFormat = /\b(?:[a-z]+\d+\w*|\d+\w*|json|csv|pdf|xml|yaml|xlsx|docx|html|markdown|pptx?)\b/gu;
const navigation = /(?:从哪|在哪|哪里|怎么|如何|哪儿).{0,10}(?:点|找|打开|进入|切换|开通|开启|关闭|登录|下载|访问|设置)|(?:入口|按钮|菜单|路径|页面|地址)(?:在哪|怎么|如何|是什么)|\b(?:where (?:can|do|should) i|how (?:can|do) i (?:open|find|access|enable|disable|download|sign in|log in))\b/u;
const informationOnly = /(?:有哪(?:些|几)|分(?:哪|几)|有几)(?:种|个|类|大类)|(?:是什么|什么|哪些)(?:种类|类型|类别|品种)|(?:是什么|有哪些|分几种|分几类|好不好|对不对|行不行|能不能|可以吗)[?。!]*$|\b(?:what (?:types?|kinds?|sorts?) of|how many|is there|are there|when (?:is|are|does|do))\b/u;
const scheduling = /(?:几点|哪天|几号|什么时间|什么时候|何时).{0,16}(?:开始|结束|合适|方便|比较好)|(?:提醒我|设个提醒|加到日历|放进日程)|(?:安排|预订|预约|调整|推迟|提前|改|挪|定|排|约)[^,。!?;]{0,24}(?:时间|日期|时段|日程里|日历里|到(?:下|明|后)|在(?:下周|明天|后天)|[周日号点][一二三四五六日天\d]|[一二三四五六七八九十\d][日号点])|\b(?:remind me|schedule(?= )|reschedule|postpone|move .+ to|what time|when should|time for)\b/u;
const transform = /(?:改写|逐字|原样|抄写|转述|改成|转换成|译文|外语版|[中英日韩法德西俄葡意阿]文版|\b(?:transcribe|rewrite|reformat|verbatim|convert|in translation)\b)/u;
const conditionText = (s: string) => compact(s).replace(/^(?:是|在|当|如果|this is |it is )/u, "")
  .replace(/(?:的情况(?:下)?|的时候|时|除外|适用|的话)$/u, "").replace(/(?:还|仍然|仍|尚)(?=不|没|未)/gu, "");

// Prefer a false negative over guessing an unstated precondition. Negative
// exceptions are tested even when a broad scenario has already matched.
export function qualifiersPresent(condition: PreferenceCondition, query: string): boolean {
  const action = compact(condition.action);
  const context = conditionText(query);
  for (const m of action.matchAll(/(?:除非|(?:^|[,。])除了|但不(?:适用|用)于?|\bunless |\bexcept (?:for )?)([^,。.!?;]{2,48})|(?:^|[,。])([^,。.!?;]{2,24}?)除外/gu)) {
    const exception = conditionText(m[1] ?? m[2]!);
    if (exception && context.includes(exception)) return false;
  }
  for (const m of action.matchAll(/(?:只在|仅在|仅限于?|只(?:适用|用)于|^(?:如果|当)|\bonly (?:when|if|for) |^if )([^,。.!?;]{2,48}?)(?:时|的情况下|适用|[,。.!?;]|$)/gu)) {
    const required = conditionText(m[1]!);
    if (!required || !context.includes(required)) return false;
  }
  // Specific codes, units and named formats must survive a paraphrase.
  const formats = new Set(query.match(literalFormat));
  return [...condition.task.matchAll(literalFormat)].every(m => formats.has(m[0]));
}

// Source clauses can move between the start and end of a sentence. Once
// bound, match their argument, not the wording of the preposition. A source
// condition must not be satisfied by a name in the recipient position.
function sourceMatches(condition: PreferenceCondition, request: RequestSituation): boolean {
  if (!condition.source) return true;
  const clean = (s: string) => singular(s.trim().replace(/[.。!?;]+$/u, "")
    .replace(/^(?:(?:the|a|an|my|our|your|those|these|this) |这[些份批个]?|那[些份批个]?){1,2}/u, ""));
  const expected = clean(condition.source), observed = clean(request.source);
  if (expected === observed) return true;
  if (observed.endsWith(" " + expected) && !/\b(?:for|from|of|about|on|by|with|in|to)\b/u.test(observed.slice(0, -expected.length))) return true;
  if (/\p{Script=Han}/u.test(expected) && observed.endsWith(expected)) return true;
  // Only transpose a source preposition. Unlike a deliverable, a source
  // cannot drop any modifiers, including trailing clauses and filters.
  const sourceName = (s: string) => s.replace(/^([a-z-]+) (?:from|of) (.+)$/u, (_, head: string, noun: string) =>
    clean(noun) + " " + singular(head));
  if (sourceName(expected) === sourceName(observed)) return true;
  return condition.trigger.startsWith("围绕") && !!request.operation?.object.includes(expected);
}

function modifierMatches(modifier: string, request: RequestSituation): boolean {
  if (/^(?:想要?|要|会|希望|打算|需要|准备|计划)?(?:请你?|让你)?(?:帮忙|帮我|替我|给我|进行|做)?$/u.test(modifier)) return true;
  if (/^(?:帮|替|给|为)(?:他人|别人)$/u.test(modifier)) return !!request.audience;
  if (request.task.includes(modifier) || request.source.includes(modifier)) return true;
  const topic = /^(?:以|用|就|关于|围绕|针对|根据|基于|按照?)(.{2,40}?)的?$/u.exec(modifier)?.[1];
  if (topic) return request.source.includes(topic) || !!request.operation?.object.includes(topic) ||
    request.task.slice(0, request.operation?.index).includes(topic);
  const recipient = /^(?:为|替|向|对|给|面向)(.{1,24})$/u.exec(modifier)?.[1];
  return !!recipient && recipient === request.audience;
}

function wrongObject(task: string, subject: string, writing: boolean): boolean {
  const at = task.indexOf(subject);
  if (at < 0 || subject.length < 2) return false;
  const prefix = task.slice(0, at);
  const suffix = task.slice(at + subject.length);
  return /(?:介绍|解释|谈谈|讨论|关于|涉及|如何|怎样|怎么|为什么|什么叫|原文|[“"「]|\b(?:about|describing|on how to|based on|regarding)\b)[^,。!?;的]{0,20}$/u.test(prefix) ||
    /^(?:改成|变成|转成|整理成|翻成|(?:怎么|如何|该怎么)(?:做|写|处理)|好不好|有没有|有哪些|有什么|有啥|哪里|能不能|值不值得|(?:的|相关的?)?(?:写法|用法|做法|写作技巧|优缺点|意思|含义|区别|建议|范例))/.test(suffix) ||
    writing && /^(?:(?:的|相关的?)(?!初稿|草稿|正文|全文)(?:一[封篇份段张])?[^,。!?;]{1,16}(?:$|[,。!?;])|摘要|概要|总结|评论|说明|分析|评价|解读|规范|模板)/u.test(suffix);
}

function incidentalMention(task: string, trigger: string): boolean {
  const at = task.indexOf(trigger);
  if (at < 0) return false;
  const prefix = task.slice(0, at);
  const rest = task.slice(at + trigger.length);
  if (/(?:(?:统计|数数|算算)(?:过往|之前|以前|过去|已完成的|已经)?|关于|写一.{0,6}介绍|以|说说|介绍|举例|原话|提(?:及|到|一?句)|谈及|[“「"]|\b(?:about|describing|regarding|mention(?:ing)?|refer(?:ring)? to)\b)\s*$/u.test(prefix)) return true;
  if (/^(?:时的|(?:的)?(?:次数|记录数)|(?:用|当|作)为?(?:素材|参考|例子)|的(?:时候|过程)|(?:写|做|画)得(?:怎么|如何))/u.test(rest)) return true;
  if (/^(?:的|相关的?)/u.test(rest) && /(?:讲|说|谈|涉及|包含|涵盖)$/u.test(prefix)) return true;
  if (/^(?:的|时的|相关的?)/u.test(rest) &&
      /(?:写|起草|制作|拟|生成|查|搜|找|挑|选|列出|阅读|翻阅|收集|统计|评价|评估|审阅|提取|下载|搜索|\b(?:write|find|search|list|draft|show)\b)[^,。!?;]{0,32}$/u.test(prefix)) return true;
  return /(?:已经|刚刚|刚才|之前|昨天|上次|以前|历史上|前天|曾经|刚|刚写完)[^,。!?;]{0,10}$/u.test(prefix) &&
    /^(?:时|的时候|了|过|完|的|后|以后)/u.test(rest);
}

function compatibleOperation(a: Operation, b: Operation): boolean {
  // Partial overlap permits semantic verification, never a lexical hit.
  if (sameOperation(a, b)) return true;
  if (creates(a) && creates(b)) return true;
  return (a === "organize" && b === "summarize") || (a === "summarize" && b === "organize");
}

// Keep the action reading when both sides name an operation. Against an
// explicit product request compare the full noun phrases instead, avoiding
// a match on just the material that is reviewed, translated or summarized.
function asProduct(action: Action | undefined, other: Action | undefined) {
  return action?.product && (!other || creates(other.family))
    ? { ...action, family: "produce" as const, object: action.product } : action;
}

const taskPrelude = /^(?:准备|制作|做|安排|编排|记录|制订|制定|策划|规划|拟定|撰写|起草|编写|写|整理|汇总|分析|设计|检查|审阅|评估|比较|准备好|进行)/u;
const pending = /^(?:准备|筹备|安排|编排|规划|计划|策划|制订|制定)|(?:计划|方案|提纲|大纲|议程)$|\b(?:prepar\w*|plann?\w*|schedul\w*)\b/u;
const completed = /(?:结束|完了|做完|完成|过后|事后|复盘|回顾|反思|反馈|总结|效果|表现|评价|好不好|优缺点|有哪些问题)|\b(?:afterwards|finished|already|previous|yesterday|last (?:week|month|year)|feedback|retrospective|evaluate)\b/u;
const information = /(?:我想问|想知道|请问|什么(?:样|意思|用途|好处|要求|区别|条件|原因|作用)|有何|哪个|怎么办理|在哪里|在哪[个份篇儿]|放哪|怎么(?:卖|收费|算|衡量)|[能可]找到|找到吗|是什么|是哪|是啥)|\b(?:which|who|where|whose|when|how (?:big|many|much|often))\b/u;
const pastItem = /(?:之前|以前|过去|刚才|昨天|前天|去年|上(?:次|周|回|个?月|个?季度)|已经|历史|原来|以前|最近)[^,。!?;]{0,18}(?:[做写]好|[做写]完|做过|写过|做的|写的|发的|历史|以往|以前|旧|那些|那[份封张个篇])|\b(?:old|prior|previous|existing|past|published|already written)\b/u;

// Compare both the full object and its distinguishing words in one order.
// A list of guests and a guest list share a head, not a guest biography.
function englishObject(name: string) {
  return name.replace(/^([a-z][a-z -]*?) (?:of|about|on|regarding) (.+)$/u,
    (_, noun: string, modifier: string) => objectText(modifier) + " " + singular(noun));
}

const languageDetail = /错(?:别)?字|拼写|语法|标点|措辞|\b(?:typos?|spelling|punctuation|grammar|wording)\b/u;
const isLanguageDetail = (s: string) => languageDetail.exec(s)?.[0] === s;

// Partial tasks and fronted objects are ambiguous in statements.
// Accept a bare command or a request marker outside the argument.
function isCommandAt(request: RequestSituation, index: number) {
  const prefix = request.task.slice(0, index);
  return !/别|不|没|如何|为什么|怎么|\?/u.test(prefix) &&
    (!prefix || /^(?:请你?|麻烦你?|给我|帮我|替我|我需要你){1,3}(?:[把将].+)?$/u.test(prefix) ||
     /(?:请你?|麻烦你?|帮我|替我)$/u.test(prefix));
}

// A modifier can precede the verb, describe the input ("from the project
// notes"), or follow the noun in English ("a script for the lecture").
function objectRelation(subject: string, request: RequestSituation, action: Action, activity?: Action): "same" | "different" | "qualified" | undefined {
  if (request.audience && action.object === subject) return "same";
  if (subject.length < 2 || !action.object) return;
  const clean = (s: string) => s.replace(/^(?:关于|有关)(?=.+的)/u, "").replaceAll("的", "");
  const expected = clean(subject);
  const output = clean(action.object);
  if (output === expected) return "same";
  // An unqualified list can share a verb. Do not split the subject of
  // another document, as in "a story about A and B" or "A和B的区别".
  if (creates(action.family) && /和|以及|、| and /u.test(output) &&
      !/关于|涉及|的|\b(?:of|about|regarding|from|for|to|on)\b/u.test(action.object)) {
    const items = output.split(/和|以及|、| and /u);
    if (items.length <= 3 && items.every(s => s.length >= 2) &&
        items.some(item => objectText(item) === expected)) return "same";
  }
  // A check or edit may be limited to part of the same material. A
  // separate document *about* that material has no such containment.
  if (action.family === "review" || action.family === "edit") {
    if (output.includes(expected) && /^(?:里|中|内)/u.test(output.slice(output.indexOf(expected) + expected.length))) return "same";
    const of = /^(.+?) of (.+)$/u.exec(action.object);
    if (of && isLanguageDetail(of[1]!) && objectText(of[2]!.replace(/^each /u, "")) === expected) return "same";
    if (action.object.startsWith(subject + "的") && isLanguageDetail(action.object.slice(subject.length + 1))) return "same";
    const detail = action.object.split("的").at(-1)!;
    if (activity?.word === "校对" && isLanguageDetail(detail) &&
        action.object.endsWith(subject + "的" + detail) && isCommandAt(request, action.index)) return "same";
    const container = / (?:in|within) (?:the |this |my |our )?([a-z -]+)[,.!?;]*$/u.exec(request.task);
    if (container && singular(container[1]!) === expected) return "same";
  }
  if (/^[a-z][a-z -]+$/u.test(expected) && /[a-z]/u.test(output)) {
    const actual = englishObject(output), target = englishObject(expected);
    if (actual === target || actual.endsWith(" " + target) && !/\b(?:based on|from|describing)\b/u.test(output)) return "same";
    if (activity?.family === "plan" && action.family === "plan" &&
        objectText(output.split(/ (?:along|around|through|across|near|outside|inside) /u, 1)[0]!) === target) return "same";
    // Keep the purpose attached to the product when "on/about"
    // introduces the subject of that same product.
    if (creates(action.family) && request.purpose && request.audience &&
        target === request.audience + " " + output.split(/ (?:about|on|regarding) /u, 1)[0]) return "same";
    const head = target.split(" ").at(-1)!;
    const prefix = target.slice(0, -(head.length + 1));
    if (request.audience && (request.purpose || actual === head) && target === request.audience + " " + actual) return "same";
    if (request.purpose && request.audience && target.startsWith(request.audience + " ")) return "qualified";
    if (target.endsWith(" " + actual)) return "different";
    if (output.includes(expected) || actual.includes(target) || target.startsWith(actual + " ")) return "different";
    if (prefix && actual.endsWith(" " + head)) return "qualified";
    return;
  }
  if (!/^\p{Script=Han}{2,32}$/u.test(expected)) return;
  if (output.endsWith(expected)) return "same";
  if (output.includes(expected)) {
    const tail = output.slice(output.indexOf(expected) + expected.length);
    if (action.family === "translate" && isCommandAt(request, action.index) &&
        /^(?:第|开头|末尾|最后|前|后)?[一二三四五六七八九十百两\d]+[页段行节章句字]$/u.test(tail)) return "same";
    if (/^(?:并|用|以|要|给|得|时|按|附|注意|需要|请|控制|包含|写|列|加|保持|有没|是否|是不是|可以|行不行)/u.test(tail)) return;
    return "different";
  }
  for (let length = 2; length <= Math.min(4, expected.length - 2); length++) {
    const head = expected.slice(-length);
    const qualifier = expected.slice(0, -length);
    if (!output.endsWith(head)) continue;
    const preceding = output.slice(0, -length);
    // A subtype can instantiate a meeting for the same written product.
    // The reverse is ambiguous, and many events ending in 会 are not meetings.
    if (activity?.family === "write" && qualifier === "会议" &&
        /(?:讨论|研讨|座谈|交流|探讨)会$/u.test(preceding)) return "same";
    if (preceding.includes(qualifier) || !preceding && (request.source.includes(qualifier) ||
        request.purpose && request.audience?.replace(/^(?:这|那|本)(?:次|场|届)/u, "") === qualifier ||
        request.task.slice(Math.max(0, action.index - 32), action.index).includes(qualifier))) return "same";
  }
  if (expected.length >= 4 && output.endsWith(expected.slice(-2))) {
    return output.length >= 4 && !expected.endsWith(output) ? "qualified" : "different";
  }
}

/** A topic-only alternative lets the local model test whether a matching
 * noun, rather than the requested action, explains the high similarity. */
export function activityTopic(task: string): string | undefined {
  const topic = task.replace(taskPrelude, "");
  return topic.length >= 2 && topic.length <= 26 && /\p{Script=Han}/u.test(topic) ? topic : undefined;
}

// Compare the words that change, stripping shared material at BOTH ends
// ("annual survey report" vs "annual project report"). Keep at least one
// word on each side. A Han fragment needs at least two characters.
function distinctWords(left: string, right: string, separator: string) {
  const a = left.split(separator), b = right.split(separator);
  const minimum = separator ? 1 : 2;
  const limit = Math.min(a.length, b.length) - minimum;
  let start = 0, end = 0;
  while (start < limit && a[start] === b[start]) start++;
  const reserved = start >= minimum ? minimum : 0;
  while (end + reserved < limit && a.at(-1 - end) === b.at(-1 - end)) end++;
  start = Math.min(start, limit - end);
  if (start < minimum) start = 0;
  if (!start && !end) return;
  const rest = (tokens: string[]) => tokens.slice(start, tokens.length - end).join(separator);
  return { expected: rest(a), observed: rest(b) };
}

// A bare 做 or 准备 may introduce an activity. Only interpret its argument
// as a product when the request has an explicit creation predicate.
function implicitProduct(trigger: string, requested: Action | undefined) {
  return requested && creates(requested.family) ? /^(?:准备|做)(.{2,36})$/u.exec(trigger)?.[1] : undefined;
}

/** Compare an actual deliverable only when both clauses specify production.
 * Keep modifiers inside the argument. Require separate evidence for the head
 * if two noun phrases share a topic. Neither comparison stores request text. */
export function products(condition: PreferenceCondition, request: RequestSituation) {
  const op = asProduct(request.operation, condition.operation);
  const cue = asProduct(condition.operation, request.operation);
  if (!op || cue && cue.index !== 0 || !(creates(op.family) && (!cue || creates(cue.family)) ||
      cue && op.family === cue.family)) return;
  const expected = cue?.object ?? condition.product ?? implicitProduct(condition.task, op);
  const observed = op.object;
  if (!expected || expected.length < 2 || expected.length > 48 || observed.length < 2 || observed.length > 56 ||
      /怎么|怎样|如何|什么|哪些|\b(?:what|how|why|which)\b/u.test(observed)) return;
  const phrase = { expected, observed };
  if (/^[a-z][a-z -]+$/u.test(expected) && /^[a-z][a-z -]+$/u.test(observed)) {
    const a = englishObject(expected), b = englishObject(observed);
    const purpose = request.purpose && request.audience && a.startsWith(request.audience + " ");
    const heads = distinctWords(a, purpose ? request.audience + " " + b : b, " ");
    if (heads) return { phrase, heads };
    const topic = a.slice(0, a.lastIndexOf(" ") + 1);
    const at = topic ? (" " + b).indexOf(" " + topic) : -1;
    if (at > 0) return { phrase, heads: { expected: a.slice(topic.length), observed: b.slice(at + topic.length) } };
  }
  if (/^\p{Script=Han}{3,}$/u.test(expected) && /^\p{Script=Han}{2,24}$/u.test(observed)) {
    const output = observed.replaceAll("的", "");
    const heads = distinctWords(expected, output, "");
    if (heads) return { phrase, heads };
    for (let n = expected.length - 2; n >= 2; n--) {
      const shared = expected.slice(0, n);
      if (!request.original.includes(shared)) continue;
      const remaining = output.includes(shared) ? output.slice(output.indexOf(shared) + n) : output;
      if (!remaining) break;
      return { phrase, heads: { expected: expected.slice(n), observed: remaining } };
    }
  }
  return { phrase };
}

// A personal activity may have a verb unknown to the operation families.
// Permit one grammatical insertion between two literal parts of the trigger.
// Keep the remaining noun phrase intact for the same object and intent checks.
function interruptedTask(trigger: string, query: string) {
  if (!/^\p{Script=Han}{3,28}$/u.test(trigger) || query.includes(trigger)) return;
  // When an uncommon action follows 把/将, accept only an exact
  // inversion of the user's complete predicate and object.
  const fronted = /^(?:请你?|麻烦你?|帮忙|帮我|替我){0,3}[把将](\p{Script=Han}{3,36}?)(?:一下|一遍|好|吧|呗){0,2}[。!]*$/u.exec(query);
  if (fronted) {
    const command = fronted[1]!.replace(/^(?:这|那)一?[张份幅篇个本套件段封条]/u, "");
    for (let i = 2; i <= Math.min(4, trigger.length - 2); i++) {
      const object = trigger.slice(i);
      if (command === object + trigger.slice(0, i)) return { object, task: trigger };
    }
  }
  for (let i = 1; i <= Math.min(4, trigger.length - 2); i++) {
    const verb = trigger.slice(0, i), object = trigger.slice(i);
    const at = query.indexOf(verb);
    if (at < 0) break;
    const tail = query.slice(at + i);
    const gap = /^(?:一?[下遍]|一下子)?(?:这|那|以下|这些|下面|这次的|今天的)?(?:[一两几二三四五六七八九十\d]{0,3}[封份篇张段个则条本套幅场首页版种款次组道部件])?/u.exec(tail)![0];
    if (gap && tail.startsWith(object, gap.length)) return { object, task: query.slice(0, at + i) + tail.slice(gap.length) };
  }
}

// A request about tomorrow's event is current. A clause explicitly put
// off until tomorrow is not. Keep this test local to the deferred clause.
const deferred = /(?:改天|回头|下次|以后|日后|明天|晚些(?:时候)?|稍后)(?:有空)?再|(?:留|放|等|推迟)到(?:下次|改天|下周|下个?月|以后|明天|有空)|\b(?:i|we)(?:['’]ll| will| can| plan to) [^,;.!?]{1,64} (?:later|tomorrow|another (?:day|time))\b|\b(?:save|leave|put off) [^,;.!?]{1,64} (?:for later|until |for another )/u;

// "I'm doing X. How should I proceed?" identifies X independently of
// the question. Only isolate a clearly stated activity without a known
// operation, material, recipient or second commission. Keep original for
// all exceptions and output restrictions.
export function participatingActivity(request: RequestSituation): RequestSituation | undefined {
  if (request.source || request.audience) return;
  const parts = /^([^,。.!?;]{3,88})[,.。;]\s*([^,。.!?;]{2,68})[?。!]*$/u.exec(request.original);
  if (!parts) return;
  const activity = parts[1]!, question = parts[2]!;
  const task = activity.replace(/^(?:(?:今天|明天|周末|下周)?我(?:们)?(?:正|在|想|计划|打算|准备|第一次|要|今天|明天|周末|现在|下周){1,3}去?|(?:今天|明天|周末|下周)(?:要|打算|准备|开始)|(?:i|we)(?:['’](?:m|re|ll|d)| (?:am|are|will|want|need|plan)) (?:(?:going to|about to|like to|to|be) )?)/u, "");
  if (task === activity || task.length < 2 || operation(activity) || asksForGuidance(activity) ||
      !/(?:怎么|如何|先做|注意|准备|带|技巧|哪些工具|要.{1,6}什么|需要什么|先从哪|\b(?:should|do|can|could|will) (?:i|we)\b|\bany(?: [a-z]+){0,2} (?:tips|suggestions)\b)/u.test(question) ||
      attribute.test(question) || informationOnly.test(question) || scheduling.test(question) ||
      navigation.test(question) && !/where do (?:i|we) (?:begin|start)/u.test(question)) return;
  const next = operation(question);
  if (next && next.family !== "advise") return;
  const core = task.replace(/(?:了| today| tonight| this (?:weekend|afternoon)| for the first time| now)$/u, "");
  if (core.length >= 2) return { ...request, task: core, operation: undefined, participating: true };
}

/** Distinguish a real rejection from a lexical miss. Only the latter may
 * fall through to the optional local semantic comparison. */
export function routineMatch(
  entry: UserProfileEntry, condition: PreferenceCondition, request: RequestSituation, explanation: boolean,
  scenarioContext = false, domainStyle = false,
): "direct" | "possible" | "qualified" | "veto" {
  const trigger = condition.task.replace(qualified, "");
  let query = request.task;
  if (!trigger || !query || deferred.test(request.original) ||
      !qualifiersPresent(condition, request.participating ? request.original : query) || !sourceMatches(condition, request)) return "veto";
  // A topic supplied alongside an explicit domain can be just a title.
  // Its last word may resemble a verb without asking for that operation.
  if (domainStyle && !condition.audience && !condition.source && !condition.teaching &&
      /[\p{L}\p{N}]/u.test(query) && !operations.search.test(query) && !operations.translate.test(query) &&
      !operations.move.test(query) && !transform.test(query)) return "direct";
  // A nominalized explanation such as "X讲解" still requires a request
  // to explain X. Do not transfer it to other work about X.
  const topic = condition.described && !condition.teaching &&
     /^(\p{Script=Han}{2,26}?)(?:讲解|解释)$/u.exec(trigger)?.[1];
  if (topic) {
    if (!explanation || request.operation || navigation.test(query) || scheduling.test(query)) return "veto";
    const teach = teachingAction.exec(query);
    if (teach && isCommandAt(request, teach.index)) {
      const object = query.slice(teach.index + teach[0].length).replace(/^(?:一下|[一这]?[道个条种])/u, "");
      if (object.replace(/[。!?]*$/u, "") === topic) return "direct";
    }
  }
  if (condition.teaching) {
    if (navigation.test(query) || scheduling.test(query)) return "veto";
    if (request.operation && creates(request.operation.family) &&
        !teachingAction.test(query.slice(0, request.operation.index))) return "veto";
    const learning = /^(?:学习|理解)/u.test(trigger) && /教我|学习|想学|入门/u.test(query);
    const named = query.includes(teachingSubject(condition.teaching)) && /说说|聊聊|谈谈|帮我(?:弄|搞)懂/u.test(query) && !request.operation;
    const question = !request.operation && !enquiry.test(query) && !GENERIC_CONCEPT.test(condition.teaching) &&
      /^[\p{L}\d .+#/-]{2,36}(?:呢[?。]?|\?)$/u.test(query) && !attribute.test(query) && !information.test(query);
    return (learning || explanation || named || question) && !operations.translate.test(request.original) ? "possible" : "veto";
  }
  if (/^(?:回答|解答|答复|回复|沟通|交流|对话|(?:回答|解答|回复)(?:任何|所有|我的)?问题|answering questions|responding|replies|responses)$/u.test(trigger)) return "direct";
  const activity = asProduct(trigger === condition.task ? condition.operation : operation(trigger), request.operation);
  if (activity?.family === "translate") {
    const target = (s: string) => /(?:译|翻|转|换)(?:为|成)([中英日韩法德西俄葡意阿])[文语]|\b(?:into|to) ([a-z-]+)\b/u.exec(s)?.slice(1).join("");
    const destination = target(trigger);
    if (destination && target(query) !== destination) return "veto";
  }
  if (activity && counts.test(query) && !counts.test(trigger) && ["edit", "review"].includes(activity.family)) return "veto";
  const input = activity && request.inputAction && activity.family === request.inputAction.family ? request.inputAction : undefined;
  const requested = input ?? asProduct(request.operation, condition.operation);
  if (input) query = input.word + input.object;
  const inserted = !activity && condition.described ? interruptedTask(trigger, query) : undefined;
  if (inserted) query = inserted.task;
  // Once a recipient was bound, use only the remaining task description.
  // When it was missing or different the caller must also verify it separately.
  // The legacy matcher prefers a verbatim trigger. Do not let it replace
  // the parsed task with the interjection we just removed.
  const literal = condition.described && routineTrigger(entry.value);
  const parsed = condition.audience || literal && matchingQuery(literal) !== literal;
  const exact = routineApplies(parsed ? "" : entry.value, query, trigger) ||
    !!request.source && !!requested && !condition.audience && trigger === workflowTask(request.original) &&
      routineApplies(entry.value, request.original, trigger);
  // English "For X, ..." can name a deliverable without a verb.
  const product = condition.product ?? (!activity ? implicitProduct(trigger, requested) : undefined);
  const subject = activity?.object ?? product ?? inserted?.object;
  const answers = /^(?:回答|解答|回复).+(?:问题|提问|咨询|疑问)$/u.test(trigger);
  const response = answers || /^(?:回答|解答|讨论|学习|分享|讲|解释|介绍|理解)/u.test(trigger);
  const sourceObject = requested && subject && ["extract", "search", "analyze"].includes(requested.family) &&
    singular(request.source.replace(/[.。!?;]+$/u, "")).endsWith(subject);
  const relation = sourceObject ? "same" : requested && subject ? objectRelation(subject, request, requested, activity) : undefined;
  // The counted deliverable or usual method is only evidence of creation
  // when the complete written object also matches.
  const assemble = requested && activity && relation === "same" &&
    (activity.word === "整理" && requested.family === "produce" ||
      requested.word === "整理" && activity.family === "write" &&
      (request.usualDraft || /^一?[份封篇个张段则]/u.test(query.slice(requested.index + requested.word.length))));
  const proofread = requested && activity && (activity.family === "edit" && requested.family === "review" ||
      activity.family === "review" && requested.family === "edit") &&
    /校对|proofread/u.test(activity.word + requested.word) && languageDetail.test(request.original + " " + trigger);
  const choice = requested && comparisonQuestion(query, requested);
  const explicit = requested && activity && (assemble || proofread || compatibleOperation(activity.family, requested.family));
  if (!response && (!explicit && !requested && informationOnly.test(query) ||
      !scheduling.test(trigger) && scheduling.test(query) && (!activity || activity.family !== "plan") &&
      !(product && relation === "same" && requested && creates(requested.family)) &&
      (!explicit || /(?:提醒我|设个提醒|加到日历|放进日程)|\b(?:remind me|schedule(?= )|reschedule|postpone)\b/u.test(query)))) return "veto";
  if (requested?.object && /^得(?:怎么|好不好|如何|对不对)/u.test(requested.object)) return "veto";
  if (!response && (!requested || creates(requested.family) && requested.index > 0)) {
    const current = requested ? query.slice(query.lastIndexOf(",", requested.index) + 1).split(/[,。!?;]/u, 1)[0]! : query;
    if (existingItem(current) && (!requested || !delegates(current))) return "veto";
  }
  const planned = pending.test(trigger);
  if (!response && !explicit && !choice && information.test(query)) {
    // "A list to use when hiking" gives the purpose of the list.
    // Only admit that reading for an exact match on both parts.
    const purpose = exact && !request.source && requested && creates(requested.family) &&
      /\bto use (?:when|while) ([a-z-]+ing)\b/u.exec(query);
    if (!purpose || !requested || objectText(trigger) !== purpose[1] + " " + requested.object) return "veto";
  }
  // A word inside the known argument ("个人介绍", "study guide")
  // cannot change the speech act of the enclosing request.
  let speech = requested && subject && relation === "same" && requested.object.includes(subject)
    ? query.replace(subject, " ".repeat(subject.length)) : query;
  if (requested?.index && relation === "same") {
    speech = speech.slice(0, requested.index).replace(mannerPhrase, s => " ".repeat(s.length)) + speech.slice(requested.index);
  }
  if (!response && !operations.advise.test(trigger) && (subject || planned || requested && (!exact || trigger.startsWith("做"))) &&
      !choice && asksForGuidance(speech, requested)) return "veto";
  if (!response && pastItem.test(query) && (!requested || requested.family === "write")) return "veto";
  if (planned && !completed.test(trigger) && completed.test(query) &&
      !query.includes(trigger) && !pending.test(query)) return "veto";
  if (operations.search.test(speech) && activity?.family === "write" &&
      (!requested || requested.family !== "write" ||
       /(?:写|制作|起草|拟)(?:给[^,。!?;]{1,22})?(?:过|的|好|完|了)/u.test(request.original))) return "veto";
  // Questions about a property of an existing object are not requests to
  // create it. Preserve explicit commands containing a question as content.
  if (!response && !requested && /在哪[呢啊吗?。!]/u.test(query)) return "veto";
  const property = !response && attribute.exec(query);
  if (property && (!explicit || property.index < requested!.index) &&
      !/^(?:请|麻烦|帮我|替我|请帮我)?(?:看一?下|看看|检查|判断|评估|排查|审|查查|review|check)/u.test(query)) return "veto";
  if (incidentalMention(query, trigger)) return "veto";
  if (activity && requested && /^for /u.test(activity.object) !== /^for /u.test(requested.object) &&
      activity.family === "produce" && requested.family === "write") return "veto";
  if (!activity && requested && !response) {
    // Catalog entries can name an activity without a recognizable verb.
    // Manipulating or describing its output is a distinct task.
    if ((!exact || product) && !creates(requested.family) && requested.family !== "advise") return "veto";
    if (!product && requested.object.includes(trigger) && requested.object !== trigger &&
        !requested.object.endsWith(trigger) && (creates(requested.family) || requested.family === "organize")) return "veto";
  }
  if (!(explicit && (requested?.family === "edit" || requested?.family === "translate")) &&
      (operations.translate.test(request.original) && !operations.translate.test(trigger) ||
       transform.test(request.original) && !transform.test(trigger) &&
         !(request.inputAction?.family === "edit" && requested && creates(requested.family)))) return "veto";
  if (presentation.test(trigger)) {
    if (/(?:组内|内部|对内)/u.test(trigger) && !/(?:组内|内部|对内)/u.test(request.original)) return "veto";
    if (requested && creates(requested.family) && requested.object.endsWith("报告")) return "veto";
    const kind = /技术|学术/u.exec(trigger)?.[0];
    const speaking = /我(?:们)?(?:想|打算|要|准备|即将|需要|计划|会)?(?:讲|分享|演示)[^,。!?;]{2,32}/u;
    if (kind && !request.original.includes(kind) && !speaking.test(request.original)) return "veto";
    if (exact) return "direct";
  }
  if (!choice && (entry.key.startsWith("routine_history_") || activity) && enquiry.test(query)) return "veto";
  if (qualified.test(condition.trigger) && !query.includes(trigger) &&
      (!activity || !requested || !sameOperation(activity.family, requested.family) || relation !== "same")) return "veto";
  if (subject && !(requested && ["review", "compare", "translate"].includes(requested.family) && requested.object.endsWith(subject)) &&
      wrongObject(query, subject, !!inserted || !!requested && creates(requested.family))) return "veto";
  if (subject && !sourceObject && (request.source.includes(subject) || request.audience?.includes(subject) ||
      request.audience && englishObject(request.audience) === englishObject(subject)) &&
      !query.includes(subject) && !requested?.object.includes(subject)) return "veto";
  const deliverable = workflowTask(trigger);
  const storing = requested && (requested.family === "move" || /归档|存.*档|archiv/u.test(requested.word));
  if (storing && (deliverable || !activity && /^(?:准备|制作|做)/u.test(trigger)) &&
      !/归档|存.*档|archiv/u.test(activity?.word ?? "")) return "veto";
  const output = deliverable && workflowTask(query);
  if (output) {
    if (deliverable !== output) return "veto";
    // Legacy task aliases can equate two ways of making the same item.
    // An operation on the finished item still has to match independently.
    if (exact && !storing) return "direct";
  }
  if (exact && answers) {
    // A question about a collection of enquiries is not one of them.
    if (!/回答|回复|解答|答复/u.test(query) &&
        /(?:咨询|提问|问题)(?:共|一共|总共|通常|一般|主要)?(?:有哪些|有几|有多少|分成|分为)/u.test(query)) return "veto";
    return "direct";
  }
  if (activity && requested && !explicit) return "veto";
  // A write-up describes an activity. Planning that activity is a
  // different operation even when the entire noun phrase is identical.
  if (activity?.family === "write" && activity.word.endsWith(" up") && requested?.family === "plan" ||
      activity?.family === "plan" && requested?.family === "write" && requested.word.endsWith(" up")) return "veto";
  if (subject && requested && creates(requested.family) && (!activity || creates(activity.family)) &&
      !requested.object.includes(subject)) {
    // The referenced material supplies facts for a new, different product.
    const before = query.slice(0, requested.index);
    const cited = /\b(?:cited|referenced|listed|mentioned|found|included|described) in (.+)$/u.exec(query);
    if (before.includes(subject) && /(?:用|以|从|根据|参考)[^,。!?;]{2,36}$/u.test(before) ||
        cited && objectText(cited[1]!.replace(/[.!?]+$/u, "")) === subject) return "veto";
  }
  if (activity?.family === "reply" && requested?.family === "reply" && !activity.object &&
      operations.write.test(activity.word) && !activity.index) return "direct";
  if (activity && requested && !activity.object && activity.word === trigger && condition.audience &&
      requested.family === activity.family) return "direct";
  if (requested && ["search", "extract", "move"].includes(requested.family) && activity?.family !== requested.family) return "veto";
  if (!requested && /(?:想|要|帮我|请)(?:搜|找|查)(?!看)/u.test(query) && activity?.family !== "search") return "veto";
  if (answers && requested && !explanation) return "veto";
  if (!response && explanation && (!requested || !creates(requested.family)) && (!activity || activity.family !== requested?.family) &&
      (entry.key.startsWith("routine_history_") || !!activity)) return "veto";

  if (subject && requested && (activity || product)) {
    const modifier = activity && trigger.slice(0, activity.index).trim();
    const fronted = activity && activity.index + activity.word.length === trigger.length;
    if (!fronted && modifier && !modifierMatches(modifier, request)) {
      if (/\p{Script=Han}/u.test(modifier) !== /\p{Script=Han}/u.test(query) && !/(?:仅|只|当|如果|除非)/u.test(modifier)) return "possible";
      return "veto";
    }
    if (fronted && /^做/u.test(trigger) && requested.family === "produce" && trigger.slice(1) === requested.object) return "direct";
    // A personal choice (e.g. brushwork) remains relevant to a question
    // about a step within the explicitly named activity.
    if (exact && /偏好|prefer\b/u.test(condition.action) && query.includes(trigger + "怎么")) return "direct";
    if (relation === "different") return "veto";
    if (relation === "qualified") return products(condition, request)?.heads ? "qualified" : "veto";
    if (relation === "same" && (!activity || assemble || proofread || sameOperation(activity.family, requested.family) ||
        creates(activity.family) && creates(requested.family))) return "direct";
    // If the only common action is producing a document, also require a
    // match on the complete product. Its topic alone is weak evidence.
    if (activity?.product && activity.family === "produce" ||
        requested.product && requested.family === "produce") return "qualified";
    if (activity && !sameOperation(activity.family, requested.family)) return "possible";
  }
  // A bare imperative can delegate an action outside the verb families.
  // It still needs independent semantic evidence. Exclude descriptions
  // and questions even if a noun matches the expected object literally.
  const command = !requested && !response && !!activity && !creates(activity.family) &&
    !/[?]|^(?:i|we|they|it|is|are|does|do|have|has|can)\b/u.test(query) &&
    (/^(?:please )?[a-z]{3,} (?:up |through )?(?:this|these|the|my|our|that|those) [a-z]/u.test(query) ||
     /(?:把|帮忙|请你?|麻烦|帮我).{2,46}(?:(\p{Script=Han})一\1|一[下遍])[吧呀吗。!]*$/u.test(query));
  // A future deliverable can omit the creation verb. Require the
  // entire noun phrase and rule out questions or additional conditions.
  if (!requested && activity?.family === "write" && activity.index === 0 && subject) {
    const future = /^我(?:们)?(?:需要|想要)(?:明[天年]|下[一个]?(?:周|月|季度|期|年))的(.{2,32}?)(?:初稿|草稿)?[。!]*$/u;
    if (future.exec(query)?.[1] === subject) return "direct";
  }
  if (activity && subject && !requested && !command && query.includes(subject) && !query.includes(trigger)) return "veto";
  if (condition.described && !activity && !requested && !product && gerundCommand(trigger, query)) return "direct";
  if (exact) return "direct";
  if (!requested && !response && !command && !request.participating && !(scenarioContext && !activity && !product) && !request.source && !delegates(query) &&
      (product || activity || !/(?:我(?:们)?(?:打算|准备|想|要|在|正)|准备去|计划去|接下来|希望|怎么|怎样|如何|帮|需要|\b(?:i|we) (?:plan|intend|am|are|will|want|need)|\b(?:how|help|advice|ideas?)\b)/u.test(query))) return "veto";
  // Never match a generic label derived from the answer alone by vector.
  if (!condition.described) return "veto";
  return "possible";
}
