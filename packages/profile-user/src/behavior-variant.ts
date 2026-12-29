import { historyDigest, reviewable, type Observation } from "./history-window.ts";
import { condition, lastingChoice, personalPriority, practiceHistory, quotedVoice, reportedSpeech,
  retractsChoice, temporaryChoice } from "./preference-evidence.ts";
import { operation } from "./preference-action.ts";
import { briefQuestion } from "./repeated-explanations.ts";
import { activityFrame, frameBasis, personalEffect, situational } from "./preference-frame.ts";
import { directedAtOthers, hasBoundTerms, limitedInput, procedure, restrictedScope } from "./behavior-identity.ts";

// A request has an object and can separately choose how to present or
// manipulate it. Neither possession of the object ("my …") nor asking a
// second time makes the requested transformation a standing instruction.
const request = /^(?:请你?|给我|替我|帮忙|帮我|麻烦|把|将|为|给|做|写|列|排|出|画|讲|介绍|说明|教|拟|编|规划|安排|标|改|生成|整理|设计|(?:please|can you|could you|would you|help me|make|put|show|teach|outline|describe|build|give|use|add|list|include|mark|set|do|plan|leave|keep|draft|create|write|turn|tell|rewrite|draw|prepare|provide|try)\b)/i;
const modifier = /(?:按|以|用|附|加|列|放|分|保留|标|排|配|对照|对比|比较|注明|给出|突出|单独|分别|省略|去掉|留下|只要|不要|别|先|优先|每|一起|并列|显示|改为|写明|换成)|\b(?:by|with|without|as|into|each|every|include|add|also|give|show|use|keep|put|mark|leave|avoid|start|save|separate|group|sort|label|place|next to|beside|before|after|instead|first|only|list)\b/i;
const imposed = /(?:要求|限定|按.+原话|规定|指示|同事说|他们|只能|必须|不然|否则|没法|不得不|强制|试试|试一下|暂时|能否|还没|不确定|上一次|刚才|照旧|下周|今天|本次|这次)|\b(?:required?|requires?|mandated?|policy|contract|instructions?|trial|experiment|testing|try|see if|undecided|mandatory|must|otherwise|had to|have to|won't|can't|only accepts?|for now|this time|today|tomorrow|next week|again)\b/i;
const declaration = /(?:我|本人)(?!们).{0,12}(?:想要|喜欢|习惯|希望|每次|通常|大都|偏好|讨厌|不喜欢|更|总是|平常|倾向|常常|会|用惯)|以后|今后|往后|每当|每次|一律|默认|\b(?:i (?:like|want|prefer|hate|tend|would|usually|need)|i'm|my (?:preference|usual|default)|always|usually|normally|whenever|each time|from now on|going forward|in future|as a rule|every time)\b/i;

export function assignment(text: string) {
  const s = text.trim();
  if (lastingChoice.test(s) || personalPriority.test(s) || practiceHistory(s) || personalEffect(s) ||
      declaration.test(s) || /(?:我|本人).{0,8}(?:总|通常|要求|一般|一向)|\b(?:i (?:use|keep|do|always|have)|my (?:rule|choice|test|habit|routine|policy))\b/i.test(s) || /^(?:[^，,。]{2,40}(?:时|的时候)[，,]|(?:when|whenever|during|while) )/iu.test(s)) return false;
  const action = operation(s.toLowerCase());
  return imposed.test(s) && (request.test(s) || /(?:他人|他[们的]|老板|上级|公司|规则|规定|强制|否则|限定|只能|试试|试一下)|\b(?:trial|try|mandatory|requires?|policy|testing|experiment)\b/i.test(s)) ||
    modifier.test(s) && (request.test(s) || !!action && !action.index && !!action.object) ||
    /^(?:for (?:my|this|the) |(?:我)?这[个张篇份次轮])/.test(s.toLowerCase()) && modifier.test(s);
}

// A rule about who decides takes priority over similar wording. A mere
// mention of a job, a client or a tool is not proof of compulsion.
export function externallyConstrained(s: string) {
  return /(?:按|根据|照着|依照).{0,16}(?:要求|规定|原话|指示|规范)|(?:公司|老板|客户|平台|系统|对方|主办方|甲方|规定|条例|合同|设备|程序).{0,15}(?:只(?:能|许|收|支持|允许|接受)|要求|不[收许接]|规定|必须|强制|不允许|指定)|不得不|不然.{0,12}(?:不能|不收|没法|过不了)|(?:看看|试试).{0,10}(?:行不行|效果|可不可)|\b(?:only (?:accepts?|works?|supports?|reads?|permits?)|(?:won't|doesn't) (?:support|allow|accept)|rejects? (?:all|anything|everything)|have to|must comply|as required|to comply|no other .{1,20} works|see (?:how|if)|just (?:a )?(?:try|trial|experiment))\b/iu.test(s);
}

export function standalone(row: Observation) {
  if (!row.sample.prior) return true;
  // Deep review adds prior turns even to unrelated, self-contained requests.
  // Do not import or vectorize the prior conversation to resolve a reference.
  if (!row.sample.reply || /刚才|上次|上面|前面|同样|那[个种样]|这[个种样]|照旧|照着|沿用|继续|还是|换成|第二|前者|后者|它|\b(?:that|this|them|it|also|same|again|previous|instead)\b/i.test(row.sample.user)) return false;
  const scope = activityFrame(row.sample.user);
  return !!briefQuestion(row.sample.user) || !!(scope && frameBasis(row.sample.user,scope)) || !!operation(row.sample.user.toLowerCase())?.object &&
    /[，,；;。.!?！？]\s*\S|(?:先|优先).{2,20}(?:再|然后)|\b(?:first|before|instead of)\b/i.test(row.sample.user);
}

function actionClause(s: string) {
  return request.test(s) || operation(s.toLowerCase())?.index === 0;
}

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const filler = /^(?:please|don't|also|have|some|only|same|this|those|these|include|each|every|other|then|that|will|next|from|with|your|their|they|make|where|what|which|using|show|give|keep|before|after|into|about|them|帮我|可以|一个|每个|给我|这份|这里|一下|不要|需要|按照|使用|只要|两个|一份|上面|没有|然后|放在|作为|分别|单独|同时)$/iu;
function terms(choice: string) {
  const words = new Set<string>();
  for (const token of segmenter.segment(choice.toLowerCase().normalize("NFKC"))) {
    const word = token.segment.replace(/([a-z]{4,})s$/, "$1");
    if (!token.isWordLike || filler.test(word) || !/^(?:\p{Script=Han}{2,}|[a-z]{4,})$/iu.test(word)) continue;
    words.add(word);
  }
  return [...words];
}

// Prefer the earliest independent instruction to a comma *inside* that
// instruction. A contextual noun phrase is sufficient; the method itself
// still has to express a concrete relation, not just name a topic.
function splitMethod(clean: string) {
  const boundary = /^([^，,；;。:：]{3,80}?)(?:[，,；;。:：]|\.\s+)\s*(.{4,112})$/iu.exec(clean);
  const inner = /^([^，,；;。:：]{3,80}?)(?:\s+(?=(?:and |with |using |without |by |as |in |beside |next to |please |first )\b)|(?=请|记得|并且|同时|按|并在|单独|分别|每一?[个项条行页段次张份本]|(?:首先|先(?!前|生)).{2,36}(?:再|然后|接着)))\s*(.{4,112})$/iu.exec(clean);
  if (!inner || boundary && boundary[1]!.length <= inner[1]!.length) return boundary;
  return inner;
}

// A locative or a temporal frame can specify where an action belongs
// without explicitly naming the speaker or the task verb. It is a vote
// about a single choice, never a personal declaration in its own right.
function framedMethod(clean: string) {
  const frame = activityFrame(clean);
  if (frame && explicitPhrase(frame.method)) return [frame.activity, frame.method] as const;
}

const ordering = /先.+(?:接着|再|然后)|(?:由|从).+(?:到|至)|(?:换|改|转)[成为]|\b(?:first\b.*\bthen|before|after|from .* to|replace|instead of)\b/iu;
function explicitPhrase(choice: string) {
  const clause = procedure(choice).replace(/^(?:我(?:自己)?(?:会|都|就)?|I\s+)(?=\S)/iu,"")
    .replace(/^(?:把|将)(?=.{2,}(?:放|单独|分别|列|写在|排在|标|置于))/u, "");
  if (!/[\p{Script=Han}]/u.test(clause) ? clause.split(/\s+/).length < 5 : clause.length < 8) return;
  if (!ordering.test(clause) && !/(?:按|每|分别|逐|单独|独立|并列|放在|置于|列出|写在|附上|标注|注明|分开|排在|优先|开头|结尾|一并)|(?:前|后|旁|边|下|里)(?:面|边|都)?(?:加|附|标|列|给|写|放)|^让.{2,12}(?:能|可以).{2,24}(?:并|再|同时)|\b(?:each|separately|alongside|together|individually|beside|include|attach|next to|start with|end with|place|put|group|order|sort)\b/iu.test(clause)) return;
  return clause;
}

// These uses of 一 describe distribution, manner or co-occurrence. Keep
// them in the method and its embedding, but don't interpret them as the
// quantity "one". Counts, ranks and bounds remain binding.
function numericalContext(text: string) {
  return text.replace(/每一(?=[个张项条份页本段行])/gu,"每")
    .replace(/(?<![零〇一二两三四五六七八九十百千万亿])(?:一并|一同|一律|一起|一样|一直|一致|一一|统一|逐一|一下)(?![零〇一二两三四五六七八九十百千万亿])/gu," ");
}

// Require a relation inside the method itself: a grouping key, a
// placement, or a per-item annotation. A complete extra deliverable
// ("also write ...") or a pair of independent jobs is not such a relation.
function dependentChoice(s: string) {
  return /^(?:按(?:照)?.+(?:分组|排序|归类|排列)|(?:把|将).+(?:放在|置于|列在|写在|排在|标在).+|(?:每一?[个项条行页段张份本]|逐[个项条行页段张份本]).{0,24}(?:标出|标注|注明|附上|附带|并列|分栏|标明|放在|写在|列在|置于).+)$/u.test(s) ||
    /^(?:(?:place|put) .{2,44} (?:next to|beside|alongside|at the (?:beginning|end) of) .+|(?:group|sort) by .+|for each .{2,22} (?:attach|label|include|mark|list) .+)$/iu.test(s);
}

function incidentalNote(s: string) {
  if (/^(?:谢谢你?|辛苦了|麻烦了|多谢|thanks|thank you)$/iu.test(s)) return true;
  return /^(?:(?:方便|便于|以便)(?:我|后续|日后)|这样(?:我(?:就)?(?:可以|能)|更方便|便于)|so (?:that )?I can |this lets me )/iu.test(s) &&
    !hasBoundTerms(numericalContext(s)) && !/(?:先|再|然后|但|除|别|改|换|需要|要把|适用|若|时才|也请|还要|规定|希望|喜欢|给|他|她|客户|限定|\b(?:first|then|unless|but|instead|when|prefer|need|must|for|them|they)\b)/iu.test(s);
}

// A self-contained method can precede its task, or be followed by a
// separate explanation. Only move whole clauses. Never take a common
// prefix out of an order, a comparison, or a list of deliverables.
// undefined means ordinary parsing; null means an ambiguous extra clause.
export function isolatedInstruction(text: string) {
  const parts = text.trim().replace(/[。！!.]+$/, "").split(/(?:[，,；;。！!](?!\d)|\.\s+)\s*/u).map(s => s.trim());
  if (parts.length < 2 || parts.length > 5 || parts.some(s => !s)) return;
  const clauses = parts.map(s => s.replace(/^(?:请你?|帮我|麻烦你?|记得|(?:please|could you|would you)\s+){1,2}/iu,"").trim());
  const steps = clauses.filter(s => s.length <= 96 && dependentChoice(s) && explicitPhrase(s));
  if (!steps.length || clauses.length === 2 && steps.length === 1 && steps[0] === clauses[1]) return;
  if (steps.length !== 1) return null;
  const choice = steps[0]!;
  const remaining = clauses.filter(s => s !== choice && !incidentalNote(s));
  if (remaining.length !== 1) return null;
  const label = remaining[0]!;
  const action = operation(label.toLowerCase());
  if (!action?.object || action.index !== 0 || action.object.length < 2 || label.length > 54 ||
      limitedInput(label) || /(?:只|仅|但|若|不|先|再|然后|换|别|限定|需|前提|例外|才能|改为|指定|其他|另外|顺便|还有|\b(?:and|but|not|only|also|then|before|after|instead|else|additionally)\b)/iu.test(label) ||
      /[?？]|(?:\b(?:it|them|this|these|that|those|their|his|her)\b)|(?:它|这些|这里|那边|上述|此处|他的|她的|他们)/iu.test(choice+label)) return null;
  return { label, choice, supportOnly:false };
}

// Episodic evidence is useful for finding a pattern, but the speaker
// must control the outcome. Do not confuse a deadline, an experiment or
// somebody else's instructions with the user's preferred method.
const imposedOutcome = /(?:被迫|硬性|照办|上面规定|不得不用|没(?:有)?得选|别无选择|没(?:有)?办法.{0,8}只能|只能照|只好|强制|硬要我|不由我|迫于|无奈|合规要求|按.{1,12}的意思|不是我(?:的|自己)|(?:让|叫|要|催|逼)我(?:把|去|用|按|做|先|给|改|在)|(?:暂且|先)?(?:试试看|试一试|试一次|试验一下|试用一下)|还(?:没|在考虑)|并不代表)|\b(?:no (?:say|choice|alternative)|forced to|obliged to|not (?:my|our) (?:call|idea|choice|decision)|as (?:instructed|requested|required)|(?:told|asked|requires?|made|wants?) me to|had to|have to|(?:just|still) (?:trying|testing|experimenting|exploring)|haven't (?:settled|decided)|not sure (?:if|whether))\b/iu;
export function notMyChoice(text: string) {
  return externallyConstrained(text) || imposedOutcome.test(text) || reportedSpeech(text);
}

// An optional step can be reported as something the speaker did rather
// than as an imperative. Separate activity from method; the semantic
// comparison will still have to agree on both views in independent chats.
function reportedMethod(text: string) {
  const frame = activityFrame(text);
  if (frame && frameBasis(text, frame)) return [frame.activity, frame.method] as const;
  const split = /^([^，,。；;!?！？]{2,76}?)(?:[，,。；;:：]|\.\s+)\s*(.{4,110})$/u.exec(text);
  if (!split) {
    // One clause may still contain a separate scope and a deliberate
    // method. Keep the actual source wording, including its qualifier.
    const phrase = /^(我(?!们|的|想|听说|看到|希望|觉得|需要|朋友|同事|家人)[^，。？！]{3,38}?)(?=都会|总会|往往|会先|会把|习惯|只用|优先|只看|更愿意|更爱|喜欢|先把|就把|就用)(.{4,80})$/u.exec(text);
    if (phrase) return [phrase[1]!,phrase[2]!] as const;
    return;
  }
  const [context, step] = [split[1]!.trim(), split[2]!.trim()];
  if (!/(?:我(?:自己|本人)?(?:会|就|都|把|用|选|先|只|留|改|放|在|将|拿|加|给|按|照|从|让|挑|标|贴|带|写|做|靠|把)|\bI (?!am\b|was\b|need\b|have\b|want\b|think\b|hope\b|may\b|might\b|wonder\b|saw\b)[a-z]{3,}\b)/iu.test(step) &&
      !(/我(?!们)|\bI\b/iu.test(context) && modifier.test(step))) return;
  if (/^因为|^为了|^所以|^(?:because|so that|in order to)\b/iu.test(step)) return;
  return [context, step] as const;
}

// Collection and publication have different gates. A self-report does
// not have to look like a command to be useful. A poorly isolated clause
// can corroborate another choice, but cannot supply the wording itself.
function supportingSpan(text: string) {
  const self = /我(?!们|的(?:同事|朋友|家人|老板|上司))|本人|自己|\b(?:I|my|me|myself)\b/iu;
  const directed = request.test(text) || operation(text.toLowerCase())?.index === 0;
  if (!self.test(text) && !directed) return;
  const pieces = text.split(/(?:[，,；;。:：！!]|\.\s+)\s*/u).map(s=>s.trim()).filter(Boolean);
  // Keep an independent action when the rest of the utterance describes
  // motivation or an outcome. Never concatenate non-contiguous fragments.
  const context = pieces[0];
  if (!context) return;
  const action = pieces.slice(1).find(s=>self.test(s) && !/^(?:因为|所以|为了|because\b|so\b)/iu.test(s));
  if (action && context.length >= 3 && !/[?？]/.test(context)) {
    const controlled = !/^(?:我(?:的|们|也?没|想|觉得|不知道|听|看见)|my\b|I (?:was|am|saw|think|feel|wonder|need|want)\b)/iu.test(action)
      && /^(?:我(?:自己|本人)?(?!的|们)|I\s)/iu.test(action);
    return { label:context, choice:action, supportOnly:!controlled || pieces.length>2 };
  }
  const tail = pieces.at(-1)!;
  if (pieces.length > 1 && tail.length >= 4 && !/^(?:因为|所以|为了|because\b|so\b)/iu.test(tail))
    return { label:context, choice:tail, supportOnly:true };
  // No punctuation. Use the predicate after the speaker, or the
  // complement after an instrumental phrase, as a weak secondary view.
  const inner = /^(?:.{2,60}?(?:(?<![帮替给让请为叫])我(?!的|们)|\bI\s+)|我(?:自己)?(?:把|将)?|I\s+|.{3,60}?\s(?:by|with|using)\s+)(.{4,110})$/iu.exec(text);
  if (inner && inner[1]!.length < text.length) return { label:"", choice:inner[1]!, supportOnly:true };
  // Never treat the object of a bare command as a method. Only the
  // person's own account can supply an unsegmented retrieval hint.
  if (!/^(?:我(?!们|的|要你|想让|想请|希望你)|本人|I\s)/iu.test(text)) return;
  const tokens = Array.from(segmenter.segment(text)).filter(t=>t.isWordLike);
  if (tokens.length >= 5) {
    const span = tokens[Math.max(2, Math.floor(tokens.length/3))]!;
    return {label:"",choice:text.slice(span.index),supportOnly:true};
  }
}

// Keep only bounded fingerprints, never the user's clauses, in the ledger.
// Even short fingerprints can give away a topic. They have the same TTL,
// model identity and authorization boundary as the original vote.
export function variant(row: Observation) {
  const text = row.sample.user.trim();
  if (!row.time || !row.datedTurn || !standalone(row) || row.qualifier || row.veto || row.fragment ||
      row.adopted || row.revision !== undefined || !reviewable(text, 240) ||
      imposed.test(text) || directedAtOthers(text) || restrictedScope(text) || notMyChoice(text) || condition(text) || situational(text) || temporaryChoice.test(text) ||
      quotedVoice(text,text) || retractsChoice(text) ||
      /[?？]|\b(?:if|unless|depending|same|prior|previous|those)\b|如果|假如|除非|按上|只在|仅限|那个|这种|同样/i.test(text)) return;
  const clean = text.replace(/[。！!.]+$/, "");
  // Split the contextual clause from the discretionary step before
  // interpreting either. A first-person description, a noun phrase or a
  // previously unseen verb can introduce an activity. Do not require the
  // activity itself to be an imperative or a member of the task lexicon.
  const cut = splitMethod(clean);
  const report = reportedMethod(clean) ?? framedMethod(clean);
  const tail = (report?.[1] ?? cut?.[2] ?? "").replace(/^(?:请你?|记得|麻烦你?|并且|and\s+|please\s+){1,2}/i,"").trim();
  const clear = report || cut && (!!explicitPhrase(tail) || modifier.test(tail) && (assignment(text) || actionClause(tail) ||
    /^(?:按|请|另|也|再|用|别|加|附|标|配|保留|单独|分别|每|只|同时|优先|不要|(?:without|with|using|each|omit|separate|place|leave|keep|include|avoid|start)\b)/iu.test(tail)));
  const isolated = isolatedInstruction(clean);
  if (isolated === null) return;
  const span = isolated ?? (clear && !/[。；;!]|\.\s+/u.test(tail)
    ? {label:(report?.[0] ?? cut![1]!).trim(),choice:tail,supportOnly:false}
    : supportingSpan(clean));
  if (!span) return;
  const {label,choice,supportOnly} = span;
  if (!reviewable(choice,112) || limitedInput(label) || /[。；;!]|\.\s+/i.test(choice)) return;
  const words = terms(choice);
  if (!words.length) return;
  const phrase = !supportOnly && words.length >= 2 ? explicitPhrase(choice) : undefined;
  const english = !/\p{Script=Han}/u.test(text);
  const directional = supportOnly ? text : choice;
  const guardText = numericalContext(directional);
  const guards = guardText.match(/(?:不要|不|未(?!来)|无|避免|(?<![分特类个识差区])别|升序|降序|从高到低|从低到高|之前|之后|在前|在后|优先|最后|第一|第二|[一二三四五六七八九十百千万两]+(?=[\p{Script=Han}])|\d+(?:\.\d+)?%?|\b[A-Z]{2,}\b|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|before|after|first|last|only|least|most|more|less|avoid|never|no|not|without|don't|ascending|descending)\b)/gu);
  // In "group by …" the key is a value. Matching the surrounding
  // operation provides no evidence about which column to use.
  const key = /(?:按(?:照)?|依照|根据)([^，,。；;]{1,28}?)(?:进行|来)?(?:排[序列好]|归类|分类|分组|汇总|统计|筛选|过滤|合并|聚合|划分)/u.exec(directional)?.[1] ??
    /\b(?:sort|order|group|classify|filter|rank|aggregate)(?:ed|ing|s)?\b[^.,;]{0,28}?\bby (?:the )?([^,.;]{2,48})$/iu.exec(directional)?.[1];
  // An unordered bag of shared words cannot establish which of two
  // actions comes first, or which direction to change a value.
  const ordered = ordering.test(directional);
  if (ordered && !phrase) return;
  // Embeddings of opposite transformations of the same object are often
  // near neighbours. Never let lexical overlap overrule a polarity change.
  // Distinguish preservation from omission, and abstain on mixed edits
  // where the object of each verb cannot be resolved from a fingerprint.
  const remove = /删(?:掉|去|除)?|去掉|去除|省(?:去|略)|移除|清除|排除|剔除|舍弃|抹去|隐藏|略去|跳过|\b(?:remove|omit|exclude|drop|strip|discard|delete|skip|hide|leave out|cut out|without)\b/iu.test(directional);
  const keep = /保留|留(?:下|着)|保存|维持|展示|显示|留下|\b(?:preserve|retain|keep|show|display|leave in)\b/iu.test(directional);
  if (remove && keep) return;
  const bound = hasBoundTerms(guardText) || ordered ? [phrase ?? procedure(directional)] : [];
  const signature = historyDigest(JSON.stringify([english,guards,remove,key?.trim().toLowerCase(),...bound])).slice(0,8) +
    words.slice(0,7).map(w=>historyDigest("method|"+w).slice(0,8)).join("").padEnd(56,"0");
  return { label, choice, signature, english, supportOnly, phrase };
}

export function sharedChoice(keys: string[]) {
  const common = keys[0]!.slice(8).match(/.{8}/g) ?? [];
  return common.filter(w=>w!=="00000000" && keys.every(k=>k.startsWith(keys[0]!.slice(0,8)) &&
    k.slice(8).match(/.{8}/g)?.includes(w))).length;
}
