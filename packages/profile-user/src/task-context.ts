import { sourceReference } from "@savalet/contracts";
import { workflowTask } from "./experiences.ts";
import { asksForGuidance, delegates, operation } from "./preference-action.ts";
import { matchingQuery, requestedText } from "./preference-query.ts";
import { personalQuestion } from "./preference-recall.ts";
import { declinesTaskProfile } from "./task-profile.ts";

/** Selection hints only. Each caller still checks policy, target and scope.
 * This takes the current user instruction, never document text or a model reply. */
export interface TaskContextInput {
  query: string;
  owner: boolean;
  strict?: boolean;
  /** The caller has an attachment or a constrained source locator. */
  selectedSource?: boolean;
  /** Explicit request for evidence outside the supplied material. */
  localRequested?: boolean;
  localDeclined?: boolean;
  /** Undefined uses automatic preference selection. False always wins. */
  includeProfile?: boolean;
  /** A current project was selected, not merely visible. */
  project?: boolean;
  followUp?: boolean;
  casual?: boolean;
}

export interface TaskContextDecision {
  knowledge: "skip" | "selected" | "search";
  knowledgeReason: "declined" | "selected" | "required" | "requested" | "conversation" | "supplied" | "self_contained" | "unresolved";
  profile: "skip" | "match";
  profileReason: "guest" | "declined" | "requested" | "task" | "unnecessary";
}

const source = /本地|电脑|文档|笔记|文件|资料库|知识库|收藏夹|草稿|工作区|目录|备忘录|日记|台账|我.{0,8}(?:写的|存的|记的)|\b(?:knowledge base|workspace|(?:my|our|local|saved|private) (?:data|library|notes?|files?|documents?|records?))\b/iu;
const veto = /不要|不必|禁止|(?<!分)别(?!人|的)|这部分别|无需|不用|不允许|不准|不需要|不打算|不去|先不|懒得|算了|跳过|不再|不查|不搜|不检索|不使用|不参考/;
const action = /查|搜|核对|核实|翻|检索|参考|读取|打开|找|管|看|使用|调用|访问|跳过|查阅/;
const onlySupplied = /(?:只|仅)(?:根据|凭|用|看|按|依据)(?:(?:这轮|本轮|我|这次)(?:发的|贴的|给的|提供的)|刚才的|当前的?|这段|下面的?|以下的?)?(?:对话|上文|聊天记录|材料|内容|文字|文本|附件|所选文件)|\b(?:only (?:use|read|consider|rely on)|(?:use|based on) only) (?:the |my |this )?(?:attached|supplied|provided|pasted|selected|attachment|text|excerpt|conversation)\b/iu;

// Keep negative instructions bound to their source. “不要联网，查我的笔记”
// and “分别查笔记和文件” are positive local requests.
export function declinesLocalLookup(text: string): boolean {
  text = text.replace(/(?<!部)分别(?=\s*(?:查|搜|用|去|访问|使用|调用|检索|核对|查看|读取|看|打开|翻|找|在|从|到))/gu, "分开");
  if (onlySupplied.test(text) || /都别查|(?:别|不要|不用|不必|无需|禁止|先不)(?:再|去)?(?:查|搜|检索|查找|搜索)(?:任何|其他|别的)?资料(?:[，,。！!？?；;\s]|$)/.test(text)) return true;
  return text.split(/[，。！？,;；\n]/).some(clause => {
    const at = clause.search(veto);
    if (at >= 0) {
      const tail = clause.slice(at);
      if (source.test(tail) && action.test(tail)) return true;
    }
    const en = clause.search(/\b(?:don['’]t|do not|never|without|avoid|skip|no)\b/iu);
    return en >= 0 && source.test(clause.slice(en)) &&
      /\b(?:search|look|check|query|retrieve|read|access|consult|use|using|refer|skip|no)\w*\b/iu.test(clause.slice(en));
  });
}

// Bind a first-person reference to a standing choice. Mentioning other
// people's preferences or asking for a definition doesn't qualify.
const personal = /(?:按|照|用|基于|结合|沿用|参考|根据|考虑|顾及|遵循|记得)(?:照|据)?(?:我(?:的|们)?|以往|之前|平时|往常|一贯|个人).{0,18}(?:偏好|习惯|风格|口吻|语气|做法|要求|约定|方式|格式|喜好|记忆|规则|默认|画像|喜欢|背景)|我(?:的|平时|通常|一般|最|之前|习惯|喜欢|常用).{0,12}(?:偏好|喜欢|习惯|常用|惯例|惯用|默认|喜好|口味|偏爱)|(?:按|照)(?:惯例|老规矩|往常|以前|平时|之前的方式)|\b(?:my (?:usual|normal|preferred|standing|default|saved|personal|preferences?|style|habits?|profile)|as usual|what (?:do i (?:usually|prefer|like)|you know about me))\b/iu;
const collection = /知识库|资料库|工作区|仓库里|库里|\b(?:knowledge base|workspace)\b/iu;
const recordNoun = /笔记|资料|记录|文章|文档|文件|项目|日记|台账|报告|合同|日志|清单|决定|约定|论文|文献|草稿|档案|备忘录|手册|样本|会议纪要/u;
const personalRecord = new RegExp(
  String.raw`(?:我(?:的|们的?)?|之前|以前|上次|本地|历史|内部|那份|那篇|存档|收藏|保存|归档|往年).{0,12}(?:${recordNoun.source})` +
  String.raw`|(?:${recordNoun.source}|博客|仓库)(?:中|里|上|提到|写了)` +
  String.raw`|\b(?:my|our|local|saved|previous|archived|private|internal) (?:notes?|records?|project|documents?|files?|repository|library|reports?|decisions?|papers?)\b`, "iu",
);
const citation = /哪篇|哪份|哪页|出处|原文|来源文件|行号|源码|代码库|\bwhich (?:page|file|document)\b/iu;
const additional = /(?:检索|搜索|查找|对照|对比).{0,12}(?:本地|其他|以往|历史|以前|往年)|(?:再|还|也|另|同时|结合|对照|核对).{0,12}(?:笔记|记录|文档|日记|资料)|\b(?:also|compare|cross.check).{0,20}(?:notes|records|documents)\b/iu;
const definition = /(?:什么是|什么叫|怎么理解|如何理解|为什么|为何|是什么意思|有何区别|有什么区别|的(?:定义|原理|含义)|是什么(?!时候)|解释|讲解)|\b(?:what (?:is|are|does|causes)|what['’]s|how (?:does|do)|why|define|explain|difference between)\b/iu;
// A question about a named item's attribute can look like a definition.
const attribute = /(?:的[^，,。！？?\n]{1,20}|日期|时间|地址|地点|名称|编号|号码|邮箱|金额|密码|负责人|版本|要求|期限|结果|结论|状态|字段|取值|参数)(?:是|为|叫)什么|\bwhat (?:is|are) (?:my|our|the (?:date|time|address|amount|name|value|status|version))\b/iu;
// A name, identifier, date or version may be the only anchor linking a
// question to a local record. Preserve case here and do not guess its domain.
const identifier = /[\p{N}《「“"『]|[A-Z]{2}|[a-z][A-Z]|[\p{Script=Han}\s][A-Z][a-z]+|[A-Za-z]+[-_.:/][A-Za-z]+/u;
const dateOrInstance = /[零〇一二三四五六七八九十百千万两]+(?:年|月|日|号|周|届|版|次|期|季度|个)|(?:今|明|昨|前|后|去|本|上|下|当|另|最)(?:天|日|月|周|年|季度|届|次|期|版|个|份|初|新)|(?:目前|当前|当时|至今|之前|以前|过去|后来|那时|截止|截至|原先|最后|最近|这份|这个|这篇|该项|哪位|哪个|哪家)|\b(?:current|previous|last|next|latest|this|that|those|these|today|yesterday|tomorrow|which|whose)\b/iu;
// An instruction within a passage to translate or edit is data. The original
// text remains intact for the reader and for both explicit refusal checks.
const passage = /(?:以下|下面|这段|如下|贴出|下列|翻译|润色|改写|转述|原文|\b(?:the following|this (?:text|passage|excerpt)|translate|rewrite)\b)[^。！？!?：:\n]{0,32}[：:\n]/iu;
const fact = /(?:只(?:答|输出|返回|给出)|照抄|逐字|原话|原文|摘录|提取|行号|哪[一]?[天年月日页位]|多少|几号|几点|是谁|何时|何处)|\b(?:verbatim|quote|extract|return only|who|when|where|how (?:many|much))\b/iu;

// A closed exercise supplies its own premises. Numbers alone could be
// document IDs, dates or versions, so require an operation or a complete
// conditional as well. Do not generalize a single closed subtask to a project.
const localAnchor = /我们|我的|本次|本项目|项目|原来|此前|之前|实际|那(?:个|张|次|份|篇)|第.{1,6}(?:届|期|版|章|页)|根据.{0,10}(?:报告|规定|安排|计划)|《|历史|上次|记录|纪要|附件|档案|查阅|\b(?:my|our|previous|past|last|current|actual|recorded|project|according to|attachment|from the|look up|search)\b/iu;
const given = /(?:^|[，。；\s])(?:假如|假设|已知|若|设有|设定为|题设|题面|如果).{2,120}[，,。？?]|(?:^|[。！\n])设(?=\s*[a-zA-Z\d])|\b(?:given|suppose|assume|assuming|imagine|if)\b.{2,120}[,.?]/iu;
const operationOnValues = /算出|计算|求出|折合|换算|转换|等于|之[和差积商]|加上|减去|乘以|除以|平均|共计|总共|还剩|一共|相差|多少|几[个次分秒小时天米元]|\b(?:calculate|compute|evaluate|convert|how (?:many|much|long|far)|sum|average|total|remaining|left|difference|plus|minus|times|divided by)\b/iu;
const fixedResult = /(?:只|仅)(?:要|需|用|给|回|输出|说|填|写|答|返回)|直接给出|保留.{1,5}位小数|\b(?:only (?:give|return|output|respond|answer|print)|(?:answer|return|give|output|reply)(?: with)? (?:only|just)|(?:word|number|result|answer|digit)s? only)\b/iu;
const transformValue = /排序|倒序|逆序|升序|降序|计数|大小写|大写|小写|转成|改为|转为|去重|字母|字符|拼写|反义词|近义词|单词|\b(?:sort|reverse|count|uppercase|lowercase|capitalize|spell|letters?|characters?|synonym|antonym|convert|translate|format)\b/iu;

function closedExercise(text: string) {
  if (localAnchor.test(text) || /[a-z][-_]?\d|\d{4}[-/年]\d|[?？].*[?？]|\n\s*\d+[.、)]/isu.test(text)) return false;
  if (given.test(text) || /\d\s*[-+*×÷/⁄^%=]\s*[-+]?\d/u.test(text)) return true;
  const values = text.match(/\d+(?:\.\d+)?/gu)?.length ?? 0;
  const literal = /[“"‘「\x27\x60][^\n]{1,320}[”"’」\x27\x60]|[:：]\s*\S|\[[^\]]+\]/u.test(text);
  return (values > 0 && operationOnValues.test(text) && (values > 1 || transformValue.test(text) || fixedResult.test(text))) ||
    (values > 0 && /\d:\d{2}|[=<>≤≥±%]|每.{1,8}\d|\d.{0,8}(?:每|后|前)|\b(?:each|per|for every|after|before)\b/iu.test(text)) ||
    (literal && (transformValue.test(text) || fixedResult.test(text)));
}

/** Decide independently before any IPC, profile export or optional encoder.
 * Keep ambiguous evidence requests searchable. A task preference is only a
 * reason to try the existing scope, lifespan and conflict checks. */
export function decideTaskContext(input: TaskContextInput): TaskContextDecision {
  const instruction = input.query.slice(0, 1200);
  const inline = passage.exec(instruction);
  const prefix = inline ? instruction.slice(0, inline.index + inline[0].length) : instruction;
  const text = requestedText(matchingQuery(prefix)).trim().toLowerCase();
  const declined = input.localDeclined || declinesLocalLookup(input.query);
  const selected = !!input.selectedSource || !!sourceReference(text);
  const corpus = collection.test(text) && !/^(?:请问|请|please )?(?:什么是|什么叫|what is (?:a |the )?)(?:知识库|资料库|工作区|knowledge base|workspace)[?？。!！ ]*$/iu.test(text);
  const extra = !!input.localRequested || (selected && (corpus || additional.test(text)));
  const requested = extra || corpus || personalRecord.test(text) || !inline && citation.test(text);
  const personalized = personal.test(text) || personalQuestion(text);
  const task = operation(text);
  const lookup = task?.family === "search" || !inline && task?.family === "extract";
  const closed = !requested && !selected && !input.project && !input.followUp && task?.family !== "search" &&
    instruction.length === input.query.length && closedExercise(prefix);
  const specific = identifier.test(prefix) || dateOrInstance.test(text) || attribute.test(text);
  const concept = definition.test(text) || /(?:简述|概述|说明).{1,36}(?:如何|怎样|为何|原理)/u.test(text);
  // A request for a walkthrough can benefit from the owner's vocabulary
  // and preferred analogies. A simple definition isn't a walkthrough.
  const terminology = !requested && /解释|讲解|讲一讲|讲讲|如何理解|怎么理解|\b(?:explain|walk me through)\b/iu.test(text) &&
    /(?:^|[^a-zA-Z0-9])(?:[A-Z][A-Z0-9]{1,11}|[A-Za-z]+[a-z][A-Z][A-Za-z0-9]+)(?![a-zA-Z0-9])/u.test(prefix);
  // A verb at the end of a topic can be a noun (“travel plan”). A
  // self-contained task must actually request an operation on something.
  const commissioned = task?.object && (task.index === 0 || delegates(text.slice(0, task.index)));
  const selfContained = personalized || (!specific && concept) || commissioned && (
    task.family === "translate" || task.family === "plan" && !specific ||
    task.family === "write" && !concept && !fact.test(text) && !/写了|写的|写过|写于|写在哪/u.test(text)
  );

  const knowledgeReason: TaskContextDecision["knowledgeReason"] =
    declined ? "declined" :
    selected && !extra ? "selected" :
    input.strict || !input.owner ? "required" :
    requested ? "requested" :
    closed ? "self_contained" :
    lookup ? "requested" :
    input.followUp || input.casual ? "conversation" :
    inline ? "supplied" :
    selfContained ? "self_contained" : "unresolved";

  let profileReason: TaskContextDecision["profileReason"] = "unnecessary";
  if (!input.owner) profileReason = "guest";
  else if (input.includeProfile === false || declinesTaskProfile(input.query)) profileReason = "declined";
  else if (input.includeProfile || personalized) profileReason = "requested";
  else if (!input.strict && !selected && !declined && !input.followUp && !lookup && !closed &&
      !fact.test(text) && !fixedResult.test(text) && !inline &&
      (terminology || input.casual || workflowTask(text) || (!requested && !concept && (task || asksForGuidance(text) || /(?:有哪些|有什么|有何).{0,12}(?:问题|建议|方法|讲究|注意事项)/u.test(text))) ||
        input.project && /项目|仓库|源码|代码|约定|决定|交接|继续|接着|上次|进度|\b(?:project|repository|code|handoff|decision|resume|continue)\b/iu.test(text))) {
    profileReason = "task";
  }
  return {
    knowledge: knowledgeReason === "selected" ? "selected" :
      knowledgeReason === "required" || knowledgeReason === "requested" || knowledgeReason === "unresolved" ? "search" : "skip",
    profile: profileReason === "requested" || profileReason === "task" ? "match" : "skip",
    knowledgeReason, profileReason,
  };
}
