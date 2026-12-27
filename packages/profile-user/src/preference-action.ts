// Action families describe operations, not a taxonomy of subjects. Keep the
// argument literally bound (including modifiers such as audience and format).
export const operations = {
  write: /起草|撰写|编写|代写|(?<!改|重|续|誊|抄|摘)写|草拟|拟定|(?<!模)拟(?=[一下个封份篇张]|[^,。!?;]{2,12}$)|生成|制作|编制|创作|[出编发](?=一?[封份篇张段则个版])|\b(?:writ(?:e|ing)(?: up)?|draft(?:ing)?|compos(?:e|ing)|creat(?:e|ing)|generat(?:e|ing))\b/u,
  produce: /(?:来|做|准备|给我|弄|搞|整|需要|想要|要)(?=一?小?[封份篇张段个则条本套幅场首页版些点])|(?:帮忙|帮我|替我|给我|请你?)弄(?:一?下|个)|\b(?:mak(?:e|ing)|prepar(?:e|ing)|put(?:ting)? together|give me|i (?:need|want)|i['’]d like|(?:could|can|may) i (?:have|get))(?! (?:to|you|help|advice|tips?|information|feedback)\b)\b/u,
  edit: /润色|编辑|校对|改写|重写|重新写|修改|改稿|修订|修正|改成|转为|转换|修复|重构|改(?=[^成写稿为])|\b(?:edit(?:ing)?|proofread(?:ing)?|rewrit(?:e|ing)|revis(?:e|ing)|convert(?:ing)?|fix(?:ing)?|polish(?:ing)?|refactor(?:ing)?)\b/u,
  review: /审阅|审核|审读|评审|审查|走查|检查|评估|点评|评价|批改|校验|核对|核查|查验|复核|复盘(?!材料|记录|结果|报告|总结)|把?把关|过目|过一遍|看看|看一?下|瞅瞅|瞧瞧|审(?=一?[遍下]|审|[吧呗吗])|查(?:一查|查)(?=[^,。!?;]{0,32}(?:问题|遗漏|错误|准确|正确|对不对|是否|有没有))|\b(?:review(?:ing|s)?|check(?:ing)?|(?:take |have )?a look at|look(?:ing)? (?:at|over|through)|evaluat(?:e|ing)|critiqu(?:e|ing)|assess(?:ing)?)\b/u,
  organize: /整理|(?<!处|管|办|修)理(?:一?[下遍]|一?理)|归档|收好|存(?:个|一?下)?档|分类|汇整|汇总|归(?:个|一?下)?类|\b(?:organi[zs](?:e|ing)|archiv(?:e|ing)|sort(?:ing)?|fil(?:e|ing)(?= (?:my|the|these|those|this|that) )|classify(?:ing)?)\b/u,
  summarize: /总结|概括|归纳|提炼|梳理|\b(?:summari[zs](?:e|ing)|sum(?:ming)? up|(?:a )?summary of|recap(?:ping)?|distill(?:ing)?)\b/u,
  compare: /比较|对比|对照|选型|权衡|有什么区别|有何区别|\b(?:compar(?:e|ing)|contrast(?:ing)?)\b/u,
  translate: /翻译|译(?:成|为|作|一下|一下子|下)|[中英日韩法德西俄葡意阿]译[中英日韩法德西俄葡意阿]|(?:翻|转|换)(?:成|为)[中英日韩法德西俄葡意阿][文语]|\btranslat(?:e|ing|ion)\b/u,
  search: /查找|搜索|搜集|检索|查阅|调研|找回|找出|翻出|翻翻|找一下|找到|查询|定位|查查|搜搜|找找|(?:帮我|请|麻烦|我想|^)(?:查|搜|找)(?!看|一?查)|\b(?:find(?:ing)?|search(?:ing)?|locat(?:e|ing)|(?:look|pull|bring)(?:ing)? up|retriev(?:e|ing))\b/u,
  read: /精读|研读|阅读|复习|(?<!解)读(?!者|音|法)|\b(?:read(?:ing)?|go over)\b/u,
  analyze: /分析|剖析|拆解|解读|\banaly[sz](?:e|ing)\b/u,
  design: /设计|绘制|绘画|画(?!面|家)|\b(?:draw(?:ing)?|design(?:ing)?)\b/u,
  plan: /制定|制订|规划|策划|安排|编排|\b(?:plan(?:ning)?|schedul(?:e|ing))\b/u,
  reply: /答复|回复|回应|回信|回一?下|回(?=[^,。!?;]{0,12}(?:信|邮件|消息|留言))|\b(?:repl(?:y|ying)|respond(?:ing)?)\b/u,
  extract: /提取|提出来|抽取|引用|摘录|摘出|标出|挑几|选出|选几|\b(?:extract(?:ing)?|select(?:ing)?|pick(?:ing)?|quot(?:e|ing)|cit(?:e|ing))\b/u,
  discuss: /讨论|探讨|\bdiscuss(?:ing)?\b/u,
  move: /挪到|移到|移动到|存到|存入|存好|保存|发送|投递|转发|交给|提交|复制|拷贝|打印|\b(?:move|forward|share|download|save|copy|send|submit|print)\b/u,
  advise: /建议|推荐|挑选|(?:挑|选|想)(?=一?[本封份篇张段个则条套幅场首页版])|提点意见|支招|出主意|\b(?:recommend(?:ing|ations?)?|suggest(?:ing|ions?)?|advi[cs]e|tips?)\b/u,
};
export type Operation = keyof typeof operations;

export interface Action {
  family: Operation;
  index: number;
  word: string;
  object: string;
  /** A request to prepare an inspection summary also names a deliverable. */
  product?: string;
}

// Normalize a count only at the verb/argument boundary. Keep digits inside
// titles and codes, and leave genuine quantity questions ("要写几份？") intact.
export function normalizeRequest(text: string): string {
  return text.replace(/(几|两|[二三四五六七八九十\d]{1,3})([封份篇张段个则条本套幅场首页版种款])/gu,
    (phrase, n, unit, index) => {
      const preceding = text.slice(Math.max(0, index - 6), index).replace(/(?:以下|这些|这|那|上面|下面|刚才|这里)的?$/u, "").slice(-2);
      const verb = predicate(preceding + "一" + unit);
      if (!verb || verb.index + verb.word.length !== preceding.length) return phrase;
      const tail = text.slice(index + phrase.length);
      if (n === "几" && (/^(?:字|才|更|最|比|就|合适|够|为好|好)/u.test(tail) ||
          /^[?。!]*$/u.test(tail) && !/(?:帮|替|麻烦|劳驾|能否|能不能|方便)/u.test(text.slice(0, index)))) return phrase;
      return "一" + unit;
    });
}

// Regular plurals only. In particular, never strip a final s from "press".
export function singular(text: string): string {
  if (text.endsWith("analyses")) return text.slice(0, -2) + "is";
  return text.replace(/([a-z]{2,})ies\b$/u, "$1y").replace(/(ss|sh|ch|x)es$/u, "$1")
    .replace(/(?<=[a-z]{2}[^sui\W])s$/u, "");
}

// Strip function words, classifiers and utterance endings on the outside.
// Keep interior qualifiers. A requested draft of X is still an X.
export function objectText(text: string): string {
  const en = text.trim().replace(/ (?:right now|now|this time|as well|too)$/u, "")
    .replace(/ (?:beginning|starting|opening|ending) with (?=["“‘])/u, " with ")
    .replace(/^(?:me |us )?(?:(?:a|an|the|this|these|our|my|some|those|that|your|brief|short|new|quick|latest|most recent|version of|copy of|first draft of|draft of|of|both|few|couple of|several) ){0,5}/u, "")
    .split(/ (?:to|(?:[a-z]+ed|sent|written) by|dated|(?:i|you|we|they|she|he) (?:[a-z]+ed|sent|made|wrote)|exactly|verbatim|in full|against|too$|as well$|for me|for us|below|above|with|using|in|including|please|and (?:then|include|attach|add|mention|use|keep|list)|as a|but|i (?:wrote|made|drafted|created|prepared))\b/u, 1)[0]!.trim();
  const zh = en.replace(/^(?:一下|下|一?小?段|帮我|请你|把|将|给我|这次|这个|本次|本期|这些|这批|这份|那份|那封|这封|那篇|这篇|新的|一[本张份封篇则条套页幅版]|[本张份封篇则条套页幅版](?=.{2})|一?个(?!人)|一[种款场]){0,6}/u, "")
    .replace(/(?:的?(?:初稿|草稿|正文|全文)|起来|出来|完成|好|一下|一遍|下|吧|呗|哈|呀|啦|呢|啊|吗|不|谢谢|就行|就好|即可|可以吗|行吗|行不行|好吗|了){1,5}$/u, "");
  return singular(zh.trim().replace(/^for (?:a|an|the) /u, "for "));
}

// Match an unfamiliar English gerund to a literal imperative, without
// guessing a synonym or treating a noun in a different product as the task.
export function gerundCommand(activity: string, query: string): boolean {
  const cue = /^([a-z]{3,20})ing ((?:(?:a|an|the) )?[a-z-]+(?: [a-z-]+){0,3})$/u.exec(activity);
  const command = /^(?:please )?([a-z]{3,22}) ([a-z -]{2,84})[.!]*$/u.exec(query);
  if (!cue || !command || /\b(?:of|to|for|with|in|on|from|by|my|our|your|and|or)\b/u.test(cue[2]!)) return false;
  const stem = cue[1]!, verb = command[1]!;
  if (verb !== stem && verb !== stem + "e" && !(/[^aeiou]$/u.test(verb) && stem === verb + verb.at(-1))) return false;
  const subject = objectText(cue[2]!);
  const terms = command[2]!.split(" and ");
  if (terms.length > 2 || terms.length > 1 && !terms.every(term => /^(?:(?:a|an|the|this|that|these|those) )?[a-z-]+$/u.test(term))) return false;
  return terms.some(term => objectText(term) === subject);
}

// Only in a noun position, "a review of the proposals" and "a proposal
// review" can name the same action. A verb applied to the finished review
// (e.g. finding or translating it) always keeps its own operation.
const actionNouns = new Map<string, Operation>([
  ["comparison", "compare"], ["analysis", "analyze"], ["summary", "summarize"],
  ["assessment", "review"], ["review", "review"], ["check", "review"],
  ["translation", "translate"], ["revision", "edit"], ["rewrite", "edit"],
  ["edit", "edit"], ["reply", "reply"], ["response", "reply"],
]);
export function nounAction(text: string): Action | undefined {
  const of = /^([a-z]+) of (.{2,60})$/u.exec(text);
  const compound = of ? null : /^([a-z][a-z-]*(?: [a-z-]+){0,4}) ([a-z]+)$/u.exec(text);
  if (!of && !compound) return;
  const family = actionNouns.get(singular(of ? of[1]! : compound![2]!));
  if (!family) return;
  const object = objectText(of ? of[2]! : compound![1]!);
  if (object) return { family, object, word: text, product: text, index: 0 };
}

const clause = /[,。.!?;]|然后|并且|同时|顺便|一并|并附|再补/u;
function fronted(prefix: string): string {
  const pieces = prefix.split(clause).map(s => s.trim()
    .replace(/(?:给我|麻烦你?|你?帮忙|你?帮我|替我|请你?|请帮忙|也?记得|先|再|能不能|能否|能|可以|想请你|我?(?:想|要|想要)?(?:让|请)你|都|一并|逐一|分别|一起){1,5}$/u, ""))
    .filter(Boolean);
  return objectText((pieces.at(-1) ?? "").replace(/^(?:做|进行)/u, ""));
}

function predicate(text: string) {
  let best: { family: Operation; index: number; word: string } | undefined;
  for (const family of Object.keys(operations) as Operation[]) {
    const hit = operations[family].exec(text);
    if (hit && (!best || hit.index < best.index || (hit.index === best.index && hit[0].length > best.word.length))) best = { family, index: hit.index, word: hit[0] };
  }
  return best;
}

// In a choice question the comparative construction is itself the action.
// A question about the size or price of one item is still a factual lookup.
const choiceQuestion = /哪(?:一?[个款种家项门条本张份套组])?(?:对.{1,12})?(?:更|比较|最)(?!贵|便宜|大|小|多|少|高|低|早|晚)|有(?:什么|何)(?:差别|差异|不同|区别)|\bwhich\b[^,;.!?]{0,56}\b(?:better|best|more suitable)\b/u;
export function comparisonQuestion(text: string, action: Action): boolean {
  return action.family === "compare" && choiceQuestion.test(text);
}

export function operation(text: string, recipient = false): Action | undefined {
  // In a 把/将 construction the predicate follows its argument. An action
  // word inside that noun phrase (e.g. 评估报告) belongs to the argument.
  const front = /[把将]([^,。!?;]{3,64}?)(?:一?[下遍]|出来|来|去|好|完|吧|呗|可以吗|行吗){0,3}(?:[,。!?;]|$)/u.exec(text);
  if (front && !predicate(text.slice(0, front.index))) {
    const part = front[1]!;
    const translate = /(?:翻译?|译|转译|转|换)(?:为|成)[中英日韩法德西俄葡意阿][文语]$/u.exec(part);
    if (translate && translate.index >= 2) return {
      family: "translate", index: front.index + 1 + translate.index, word: translate[0],
      object: objectText(part.slice(0, translate.index)),
    };
    for (let n = Math.min(4, part.length - 2); n; n--) {
      const verb = predicate(part.slice(-n));
      if (verb?.word.length === n) return {
        ...verb, index: front.index + 1 + part.length - n, object: objectText(part.slice(0, -n).replace(/(?:先|再|也|都|一并|分别|直接)$/u, "")),
      };
    }
  }
  // A standalone request marker can separate a fronted title from its
  // predicate even without 把. Require a bare verb after the marker.
  const request = /^([^,。!?;]{2,48}?)(?:请你?|麻烦你?|帮我|替我)(.{1,5}?)(?:一?[下遍]|出来|好|吧|呗){0,2}[。!?]*$/u.exec(text);
  if (request) {
    const verb = predicate(request[2]!);
    if (verb && verb.word === request[2]) return { ...verb, index: text.lastIndexOf(verb.word), object: objectText(request[1]!) };
  }
  let best = predicate(text);
  const choice = choiceQuestion.exec(text);
  if (choice && (!best || best.index >= choice.index || /^(?:看看|看一?下)$/u.test(best.word))) {
    const tail = text.slice(choice.index + choice[0].length);
    const subject = choice.index ? text.slice(0, choice.index).replace(/[,。;]$/u, "").replace(/^(?:请你?|帮我|给我|看看|看一?下){1,3}/u, "") :
      choice[0].replace(/^which | (?:is |would be )?(?:better|best|more suitable)$/gu, "");
    return { family: "compare", index: choice.index, word: choice[0], object: objectText(subject || tail) };
  }
  if (recipient) {
    const verb = /(?:^|帮我|替我|请|麻烦)(做|准备)(?=[^,。!?;]{2})/u.exec(text);
    if (verb && (!best || verb.index < best.index)) {
      best = { family: "produce", index: verb.index + verb[0].length - verb[1]!.length, word: verb[1]! };
    }
  }
  if (!best) return;
  // "帮我看看，能不能做..." and "I need you to ..." introduce the
  // request. A review with its own material keeps its original argument.
  if (/^(?:看看|看一?下|瞧瞧|瞅瞅|i (?:need|want)|i['’]d like|give me|准备|帮我弄一下)$/u.test(best.word)) {
    const offset = best.index + best.word.length;
    const rest = text.slice(offset);
    const next = predicate(rest);
    if (next && (next.index > 0 || best.family !== "review") && /^(?:\s*(?:,|能否|可否|可以|能不能|帮忙|帮我|请你?|先|再|给我|you to|please|to)){0,5}\s*$/u.test(rest.slice(0, next.index))) {
      best = { ...next, index: offset + next.index };
    }
  }
  if (best.family === "organize" || best.family === "summarize") {
    const rest = text.slice(best.index + best.word.length);
    if (/^(?:成|为|出(?=一?[份封张篇个则]))/u.test(rest)) best.family = "produce";
  }
  const after = text.slice(best.index + best.word.length).split(clause, 1)[0]!;
  let object = objectText(creates(best.family) && /^(?:整理|汇总|总结|归纳|做|写|制作)$/u.test(best.word) ?
    after.replace(/^[成为](?!本)/u, "") : after);
  if (best.family === "search" && /^ for /u.test(after)) object = objectText(after.slice(5));
  if (best.family === "translate") {
    object = singular(object.replace(/ into [a-z-]+$/u, ""));
    if (/[成为]$/u.test(best.word) && /^[中英日韩法德西俄葡意阿][文语]$/u.test(object)) object = fronted(text.slice(0, best.index));
  }
  if (best.family === "organize" && /\bby /u.test(after)) object = objectText(after.split(" by ", 1)[0]!);
  if (best.family === "reply" && /的$/u.test(text.slice(0, best.index)) && operations.write.test(after)) {
    object = fronted(text.slice(0, best.index - 1));
  }
  if ((best.family === "review" || best.family === "edit") && !object) {
    const give = /\bgive (.+?) an? $/u.exec(text.slice(0, best.index));
    if (give) return { ...best, object: objectText(give[1]!) };
  }
  // The complement of 译成 names a language, not the material to translate.
  // 改写得... likewise supplies a manner, with the object already fronted.
  const preposed = /[把将]([^,。!?;]{2,64})$/u.exec(text.slice(0, best.index));
  if (preposed && (best.family === "translate" || best.family === "edit" && /^得/u.test(after))) {
    return { ...best, object: objectText(preposed[1]!) };
  }
  // In 做一份 A 与 B 的对比 and "make a comparison of A and B" the
  // light verb delegates the named task. Keep its actual arguments.
  if (best.family === "produce" || best.family === "write") {
    const nominal = best.family === "produce" && predicate(object);
    if (nominal && nominal.word === object && ["review", "compare", "analyze"].includes(nominal.family)) {
      return { ...best, family: nominal.family, object: fronted(text.slice(0, best.index).replace(/^.*(?:针对|对|给|为)/u, "")) };
    }
    const noun = /^(?:对|针对)?(.{2,48}?)的?(比较|对比|对照|分析|审阅|核对|检查|校对|评审|评估|归档|答复|回复|翻译|(?:[中英日韩法德西俄葡意阿][文语])?译文)$/u.exec(object);
    if (noun) return { ...best, family: noun[2]!.endsWith("译文") ? "translate" : predicate(noun[2]!)!.family, object: noun[1]! };
    const en = nounAction(object);
    if (en) return { ...best, family: en.family, object: en.object, product: object };
    if (recipient && /^(?:reply|response)$/u.test(object) || /^(?:一?句|几句)?(?:回复|答复|回应)$/u.test(object)) {
      return { ...best, family: "reply", object: fronted(text.slice(0, best.index)) };
    }
  }
  // An infinitive or a following clause can describe the content of the
  // output. "Write a notice describing X" still asks for a notice.
  if (creates(best.family)) object = object.replace(/^(.{2,32}?)(?:介绍|描述|讲讲|讲解|解释|讲述| describing | explaining | [a-z]+ing (?:the|them|him|her|to|for|about|that) ).{2,}$/u, "$1");
  if (best.family === "review") object = object.replace(/^(.{2,36}?)(?:里|中|里面)?(?:有没有|有无|是否|是不是|能不能).+$/u, "$1").replace(/的问题$/u, "");
  if (best.family === "organize" && /^(?:归档|分类|整理|收好)$/u.test(object)) object = "";
  if (!object || /^(?:一?下|一?[份封张篇个则]|起草|草拟)$/u.test(object)) object = fronted(text.slice(0, best.index));
  return { ...best, object };
}

export function creates(op: Operation): boolean {
  return op === "write" || op === "produce" || op === "plan" || op === "design";
}

export function sameOperation(a: Operation, b: Operation): boolean {
  return a === b || (a === "produce" || b === "produce") && creates(a) && creates(b);
}

// A missing predicate may be a colloquial request, or simply a statement
// about an existing item. Require evidence of a request before a task
// vector can supply an unrecognized verb.
export function delegates(text: string): boolean {
  return /(?:帮(?:忙|我)|麻烦|(?:^|[,。;])请|请你|劳驾|替我|给我|能不能|能否|可否|我(?:们)?(?:想要|需要|想请|打算)|想来|来一|求个|成一[封份篇个则段张]|(?:^|[,。;])[^这那每一]{1,2}一?[封份篇个则段张])|\b(?:please|(?:can|could|would|will) you|help me|i (?:need|want)|i['’]d like|let['’]s)\b/u.test(text);
}

export function existingItem(text: string): boolean {
  return /(?:已经|之前|之前的|原来|本来|曾经|刚刚?|昨天|上次|这[份个封篇本张段]|那[份个封篇本张段])[^,。!?;]{0,46}(?:过|完|好|了|吗|呢|如何|怎样|怎么样|能用)|(?:有多|还在|是不是|有没有|找不到|找不着|怎么办|了[吗么没])|\b(?:i|we|they) (?:already |just )?(?:have|had|received|found|lost|got|made|wrote)\b|\b(?:is|are|was|were) .{0,28}(?:ready|available|finished|missing|done)\b/u.test(text);
}

/** The user's own plans, a question about a method, and a delegated task can
 * all mention the same operation. Inspect the speech act before matching it.
 * A subordinate question after a separate request need not cancel that task. */
export function asksForGuidance(text: string, op?: Action): boolean {
  // A courtesy ending modifies the request, not its speech act.
  if (op) text = text.replace(/[,。]?\s*(?:可以|行|好|成|方便)(?:吗|么|不行|不好|不可以)\s*[?。!]*$/u, "");
  const prefix = text.slice(0, op?.index);
  const discussion = /(?:问问|想问|请问|了解|请教|想知道|想学(?:学|习)?|教教?我|聊聊|说说|讲讲|告诉我|解释|介绍|分享|讨论)(?:一?下|下)?[^,。!?;]{0,28}$|\b(?:explain|teach|tell me|show me how|learn|wonder(?:ing)?|interested in|discuss|questions? (?:on|about)|help me understand)\b[^,.!?;]*$/u;
  const how = /(?:该不该|应不应该|需不需要|有没有必要|要不要|应该|如何|怎样|怎么|为什么|为啥|是否|能否自己)|\b(?:what|when|where|why|who|which|how|should (?:we|i)|do (?:we|i) need to|is it|can i)\b/u;
  const advice = /(?:注意|留意|考虑|避免|包括|包含|涵盖|准备|需要)(?:些|点|一下|有)?(?:哪些|什么|啥|哪几)|(?:有什么|有哪些|有何|需要|请教|说说|给我?|求|有没有|有啥|聊聊)[^,。!?;]{0,18}(?:方法|办法|技巧|要点|事项|要求|规范|讲究|好处|作用|经验|步骤|建议|意见|思路|窍门|推荐|门道|坑)|\b(?:advice|tips?|suggestions?|recommendations?|pointers?|best practices?|guidance|ideas? (?:for|on|about)|guidelines?|any thoughts|ways? to|how to)\b/u;
  if (discussion.test(prefix) || how.test(prefix) || /\b(?:did|have|had) (?:we|you|i|they) /u.test(prefix)) return true;
  if (op?.family === "review" && /(?:帮我|帮忙|麻烦|请|你|看看|检查|核对|把关|审阅|审核)\s*/u.test(text)) return false;
  // An imperative may ask for a process, timetable, or itinerary as
  // the result. Do not mistake that noun for a request for instructions.
  if (op?.family === "plan" && !/[?]|(?:怎么|如何|什么|哪些)/u.test(text) &&
      (op.index === 0 || delegates(prefix)) && /(?:流程|行程|日程|步骤)[。!]*$/u.test(text)) return false;
  if (op && /(?:附上?|另加|并(?:且|请)?|再(?:列|加|补)|同时|顺便|一并|\b(?:and|also|include|add)\b)/u.test(text.slice(op.index + op.word.length))) return false;
  const attribute = /(?:最[贵便好坏大少长短多早晚]|几(?:个字|页|种|份|张|篇|段|次|封|条)|哪(?:个|份|张|篇|本|年|月|天|家|里|位|种|条)|几号|谁(?:写|做|画|编|发|设计|整理|拟|负责|的)|是谁|(?<!强|弱|好|差)在哪|放哪|用什么|有什么用|多[大长宽高久]|怎么收费|多少钱|有多[少大长宽高]|(?:规定|要求|必要|合适|适合|够|正确|合理|难|容易)吗|(?:需要|要|该)[^,。!?;]{0,10}(?:什么|哪些|多久|多长))/u;
  if (attribute.test(text) && (!op || op.family !== "review")) return true;
  if (op && /(?:有必要|需要|一般|通常|通常要|一般要|必须|要|该)$/u.test(prefix) &&
      /(?:[吗么嘛]|对不对|行不行|如何)[?。!]*$/u.test(text) && !/(?:给我|我要|想要|请你?|帮我|替我|麻烦)/u.test(prefix)) return true;
  return advice.test(text) || /(?:的|要用|该用|用|有)(?:什么|哪些|哪些常见的|哪些常用的)?(?:写法|要求|流程|方式|技巧|经验(?!分享)|方法|步骤|格式|标准|规范|注意事项|作用|目的|意义|思路|原则|建议|好处|门道|要点|软件)|(?:方法|步骤|方式|要求|规范)(?:有哪些|是什么)|(?:到底|一般|通常|到底要|应该|需要|该)(?:用|有|写|包括|怎么|怎样|如何|是|放|做|加|注意)|(?:怎样|如何|怎么)(?:做|整理|完成|处理|写|准备|规划|设计|起草|修改|分析)/u.test(text);
}
