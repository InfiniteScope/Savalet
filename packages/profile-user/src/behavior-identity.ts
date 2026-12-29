import { historyDigest } from "./history-window.ts";
import { responseChoices } from "./preference-conflicts.ts";

// Only substitutes for one operation belong together. The intent router's
// broad families also include different jobs (e.g. editing and converting).
// These are verbs, not a list of subjects or preferred ways of doing them.
const forms = [
  ["撰写", "写", "编写", "起草", "草拟", "拟写"],
  ["write", "draft", "compose", "write up"],
  ["检查", "核对", "核查", "复核", "查验"],
  ["审阅", "审读", "审查", "评审"],
  ["修改", "修订", "修正"], ["改写", "重写", "重新写"],
  ["搜集", "收集"], ["查找", "检索", "搜索", "查阅"],
  ["绘制", "画"], ["提取", "抽取"], ["答复", "回复", "回应"],
  ["整理", "汇整"], ["安排", "编排"], ["对比", "比较", "对照"],
  ["解释", "讲解", "说明"], ["总结", "概括", "归纳"],
  ["analyze", "analyse"], ["summarize", "summarise", "recap"],
  ["compare", "contrast"], ["reply", "respond"], ["review", "assess", "evaluate"],
  ["edit", "revise"], ["organize", "organise"],
];
const synonym = new Map(forms.flatMap(group => group.map(v => [v, group[0]!] as const)));

// The whole clause is retained in the digest. Never infer an instruction
// from a repeated noun, or from the overlap of two unrelated instructions.
export function phraseKey(action: string, clause: string) {
  // Under the *same* explicit predicate a substituted operand can be the
  // entire decision. Compare it before any semantic fallback. Omit this
  // constraint for genuinely different syntactic frames.
  const slot = /^\s*((?:逐项|分别|单独|逐条|一并|另行)?(?:列出|列明|写明|保留|附上|说明|注明|标注|显示|添加|展示|加上|删除|省略|去掉|去除|隐藏|排除|移除|采用|使用|选用|用)|(?:separately )?(?:include|omit|add|use|preserve|keep|retain|drop|display|show|list|label|attach|remove|exclude) )(?=.{2,})/iu.exec(clause)?.[1] ??
    /(?:放在|写在|放到|置于|列在|排在|排到|标在|标到|放入|放进)/u.exec(clause)?.[0];
  return historyDigest(synonym.get(action) ?? action).slice(0,16) +
    (slot ? historyDigest(slot.toLowerCase()).slice(0,16) : "0".repeat(16)) +
    historyDigest(clause).slice(0,32);
}

export function substitutedOperand(a?: string, b?: string) {
  return !!a && !!b && !a.startsWith("0".repeat(16),16) &&
    a.slice(16,32) === b.slice(16,32) && a.slice(32) !== b.slice(32);
}

// Restore omitted connective punctuation, never drop an argument, number,
// unit, exclusion or ordering operator. Keep case inside a method (units,
// product names, identifiers). The proposal still quotes an entire method.
export function procedure(choice: string) {
  return choice.normalize("NFKC").trim().replace(/\s+/gu, " ")
    .replace(/^(?:Group by|Sort by|Place|Put|For each)\b/u, verb => verb.toLowerCase())
    .replace(/^首先/u, "先")
    .replace(/^(先[^,;。]+?)(?:,\s*)?(?:然后|接着|再)(?=\S)/u, "$1再")
    .replace(/^(?:按照|依照)(?=.{2,}(?:分组|分类|排序|排列|筛选|过滤|合并|统计))/u, "按")
    .replace(/^(?:使用|采用)(?=.{2,})/u, "用")
    .replace(/^first (.+?),?\s+then /iu, (_, first: string) => "first " + first + " then ");
}

// Treat comparisons as relations on operands, not as bags of words. The
// same number can denote a floor, a ceiling, or an exact requirement, and
// two numbers may be attached to different fields in a similar sentence.
// When we cannot recover those bindings from a digest, insist on a whole
// matching clause. Encoding the clause in the guard also prevents a third,
// looser statement being used as a bridge around a restriction.
export function hasBoundTerms(text: string) {
  return /[\d%<>=≤≥≈±≠]|\p{Sc}|[零〇一二两三四五六七八九十百千万亿半]+(?=[\p{Script=Han}]|$)|(?:不|未|无|仅|只|免|避免|除外|至多|至低|至少|至高|高于|低于|多于|少于|大于|小于|等于|超过|超出|以内|以外|以上|以下|上限|下限|最多|最少|最高|最低|最晚|最早|最大|最小|严格|恰好|刚好|限定|限于|封顶|起步|起算|不足|之间|区间|升序|降序|逆序|正序)|\b(?:no|not|don't|without|never|only|zero|one|two|three|four|five|six|seven|eight|nine|ten|half|twice|least|most|maximum|minimum|more|fewer|less|greater|above|below|exceed\w*|exactly|equal|under|over|between|within|strictly|upper|lower|ceiling|floor|cap|ascending|descending|reverse)\b/iu.test(text);
}

// Some operations carry their own scope (e.g. comparing, irrespective of
// which products). Generic acts like writing need the *same named object
// class* in every witness. Do not infer that class from a nearby vector.
const portable = new Set(["对比", "总结", "解释", "compare", "summarize", "explain"]);
const vague = /^(?:一下|一个|这个|那种|东西|内容|任务|项目|一些|一次|问题|资料|材料|事情|它们|today|this|that|item|thing|stuff|material|content|task|project)$/iu;
export function equivalentMethod(label: string, subject: string, choice: string, english: boolean) {
  const action = synonym.get(label) ?? label;
  if (!subject || vague.test(subject)) return;
  const group = portable.has(action) ? [action, english] : [action, english, subject];
  // Keep only the digests of the operation, procedure, and an optional
  // argument. An absent argument gives no evidence in either direction.
  const value = methodArgument(choice);
  return historyDigest(JSON.stringify(group)).slice(0,24) + historyDigest(procedure(choice)).slice(0,24) +
    (value ? historyDigest(value).slice(0,16) : "0".repeat(16));
}

export const activityKey = (key: string) => key.slice(0,24);
export const procedureKey = (key: string) => key.slice(24,48);
export function argumentConflict(a: string, b: string) {
  const left = a.slice(48), right = b.slice(48), missing = "0".repeat(16);
  return left !== missing && right !== missing && left !== right;
}

// A recipient in the task is a condition, even if the task happens to
// end in the same noun. The ledger cannot retain or reconstruct it.
export function directedAtOthers(text: string) {
  return /(?:写给|交给|发给|寄给|讲给|面向|提供给)(?!我|自己|本人)[^,，。;；]{1,24}(?:的|使用|阅读)|(?:^|[，,。；;])(?:请你?|帮我|麻烦你?)?(?:给|替|向|为)(?!我|自己|本人).{1,16}?(?:写|改|拟|做|介绍|讲解|说明|解释|设计)|\b(?:addressed to|aimed at|intended for|on behalf of|tailored to)\b/iu.test(text) ||
    /^(?:(?:please|can you|would you|could you)\s+){0,2}(?:write|draft|compose|explain|describe|present|prepare)\b[^,;.]{0,48}\b(?:for|to)\s+(?!me\b|us\b)/iu.test(text);
}

export function restrictedScope(text: string) {
  return /(?:限定|只限|限于|仅限|仅在|只在|只对|仅对|仅用于|只用于|只针对|仅针对|例外|除非|除此以外|除[^。；]{1,16}之外)|\b(?:restricted to|only (?:for|in|if|when|on|during)|except|unless|provided that)\b/iu.test(text);
}

// A bound on the *input* cannot be reconstructed from the procedure.
// Do not suggest the same treatment of all material if it was selected
// only for a subset (e.g. orders under a given amount).
export function limitedInput(head: string) {
  // The split must not strand a negation or an order operator in the
  // label, leaving what looks like a positive statement in the tail.
  return /[<>=≤≥≈±≠]|至多|至少|大于|小于|超过|少于|多于|高于|低于|等于|以内|以外|以上|以下|上限|下限|最多|最少|不得|不满|不足|恰好|不要|不许|不能|避免|禁止|只需|仅需|(?<![分特类个识差区])别(?:把|将|按|用|给|写|标|让|放)|^(?:请你?)?(?:先|再|最后|只|仅)|\b(?:at least|at most|less than|fewer than|more than|greater than|under|over|above|below|exactly|up to|don't|do not|never|avoid|only)\b/iu.test(head);
}

// "Keep the arrival date" and "keep the arrival time" share a topic and
// an operator. Their arguments are the very decision under review.
function methodArgument(choice: string) {
  const normalized = procedure(choice);
  const value = /^(?:保留|留下|去掉|省略|删除|只列|只用|附上|用|避免|只显示|(?:use|keep|retain|avoid|include|preserve|remove|omit|exclude|only use|without) (?:the )?)(.{2,})$/iu.exec(normalized);
  return value?.[1]?.trim();
}

// A fully specified ordering includes both the field and the direction.
// Even without a common noun we can retain that explicit applicability
// requirement, rather than extending the rule to everything a verb covers.
export function orderingField(choice: string) {
  const normalized = procedure(choice);
  const zh = /^(?:按|以|根据)([\p{L}\p{N}]{2,18}?)(?:(?:从|由).{1,4}(?:到|至).{1,4}|[升降倒正逆]序)(?:排列|排序|排好|列出|排(?:列)?|展示)?$/u.exec(normalized);
  const en = /^(?:sort|order|rank) by (?:the )?([a-z][a-z -]{1,36}?) (?:in )?(?:ascending|descending|reverse)(?: order)?$/iu.exec(normalized);
  const field = zh?.[1] ?? en?.[1];
  return field && !/(?:不要|不按|除外|仅|只按|except|not )/iu.test(normalized) ? field : undefined;
}

// Repetition alone is not a licence to drop the object. A column, format
// identifier, transformation or operation on the source requires a named
// common subject. Only a short, independently interpretable presentation
// choice can follow the task across different types of material.
export function presentation(label: string, choice: string, english: boolean) {
  const method = procedure(choice);
  const field = orderingField(choice);
  if (field) return english ? "Ordering by " + field : "按" + field + "排序";
  if (label.length < 2 || /[;:。!！%\/\\\d]|(?:改为|转为|设为|按.+(?:排序|排列|分组|筛选|归档|统计)|删除|清除|发送|上传|下载|提交|付款|执行|运行)|\b(?:sort|order by|group by|filter|convert|delete|upload|download|send|submit|execute|run)\b/iu.test(method)) return;
  const order = /^(?:先.{2,24}再.{2,24}|first .{2,40} then .{2,40})$/iu.test(method);
  const dimensions = responseChoices(choice);
  if (dimensions.has("order") || order && portable.has(synonym.get(label) ?? label))
    return english ? "Presentation order" : "步骤顺序";
  if (["examples","analogy","table","bullets","citations","conciseness","tone"].some(key => dimensions.has(key)))
    return english ? "Presentation" : "表达方式";
}
