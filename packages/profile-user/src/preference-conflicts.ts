import type { UserProfileEntry } from "@savalet/contracts";
import { detectExclusiveDimension } from "./lifecycle.ts";
import { singular } from "./preference-action.ts";

type Choices = Map<string, string>;

// A literal heading or first line occupies the same position as a required
// first word. A quote elsewhere in the request does not constrain the opener.
function fixedOpening(text: string) {
  for (const quote of text.matchAll(/[“"「‘]([^”"」’\n]{1,100})[”"」’]/gu)) {
    const before = text.slice(Math.max(0, quote.index - 48), quote.index).split(/[,。!?;\n]/u).at(-1)!
      .replace(/(?:不(?:要|用|加)|省略|去掉)(?:添加|写|加)?标题/u, "");
    const after = text.slice(quote.index + quote[0].length, quote.index + quote[0].length + 26);
    if (/不要|不用|别用|无需|省略|\b(?:not|never|without|avoid)\b/iu.test(before)) continue;
    if (/(?:标题|开头|开篇|开场|首句|首行|首词|第一个?词|第一[行句]).{0,10}$|\b(?:(?:start|open|begin|lead)(?:n?ing)? with|(?:first (?:line|word|sentence)|title|heading)(?: is| should be| must be|:)?|titled)\s*$/iu.test(before) ||
        /^\s*(?:.{0,6}(?:开头|开篇|开场)|(?:作为|当作|做|为)(?:标题|首[行句词])|as (?:the )?(?:title|first (?:word|line)))/iu.test(after)) {
      return quote[1]!.trim();
    }
  }
}

// The object itself can be a field we have never seen before. Resolve both
// directions (include vs omit) on the same full noun phrase. Do not turn a
// mere mention, a source or the first word of a longer name into a choice.
const include = /(?:标(?:明|注|上|出)?|注明|列(?:明|出|上)?|写(?:明|上|出)?|说明|提供|提(?:及|到)?|保留|包含|包括|补充?|添?加(?:上|入)?|附(?:加|带|上|送)?|带上?|放(?:上|入)?|给出|使用|采用|配上?|展示|显示|出现|插入)|\b(?:add|attach|include|including|with|keep|show|list|mention|provide|use|retain)\b/gu;
const omit = /(?:不要|不再|不需要|不必|不用|无需|请勿|不许|(?<!分|特|个|区|识|告)别|避免|禁止|不)(?:再|主动|自动|额外|特意|默认|擅自|自行|随意|随手|另外|直接){0,3}(?:给出?|写[明上出]?|列[出明上]?|有|包括|包含|提(?:供|及|到)?|附[上带加送]?|补充?|使?用|保留|放|带上?|添?加[上入]?|采用|标[明注上出]?|注明|配上?|展示|显示)?|省略|跳过|取消|免去|去掉|删掉|删除|\b(?:(?:do not|don['’]t|never|avoid|skip|omit|without|exclude|no)(?: (?:use|using|include|including|add|adding|show|mention|list|keep|attach))?|leave out)\b/gu;

// In "日期先不要写", the same omission verb follows the field.
const trailingChoice = new RegExp(
  `(?:这次|本次|先|都|也|就|暂时|请|务必|要){0,4}(${omit.source}|免了|保留|写上|附上|加上|列出|标明|` +
  " (?:(?:is|are) unnecessary|(?:(?:is|are) not|isn['’]t|aren['’]t) (?:needed|required)))(?:吧|了)?$", "u",
);

// Apply to selection only. Free-form fields are not evidence for learning
// an enduring preference from a conversation.
export function taskChoices(raw: string, entry?: UserProfileEntry): Choices {
  // Require a direct object, not a mention inside a longer complaint.
  // "I hate tables" and "I hate missing tables" have different meanings.
  const text = raw.normalize("NFKC").toLowerCase().replace(
    /(?:^|(?<=[,。.!?;\n]))\s*(?:我?(?:特别|非常|很|最)?(?:讨厌|反感|厌恶)(?:使用|用|加|写)?|i (?:really )?(?:hate|dislike) (?:using )?)([^,。.!?;\n]{2,32})(?=[,。.!?;\n]|$)/gu,
    (clause, field: string) => dimensions.some(([, pattern]) => pattern.exec(field)?.[0] === field)
      ? (/^[a-z]/u.test(field) ? "do not use " : "不要用") + field : clause,
  );
  const result = responseChoices(text, entry);
  const opening = fixedOpening(text);
  if (opening) result.set("opening", opening);
  for (const clause of text.split(/[,。.!?;\n]|并且?|同时|顺便|\b(?:but|and then|and also)\b/u)) {
    const part = clause.trim()
      .replace(/\b(?:do not|don['’]t) (?:need|require|want|have)(?: to)?\b/gu, "do not")
      .replace(/(?: this time| for now| in this case)$/u, "").replace(/^(?:这次|本次|这回|请|先|记得|务必|默认|一律|我会|最好|也|要|别忘了){1,4}/u, "");
    if (!part || part.length > 140) continue;
    if (result.has("language") && responseChoices(part).has("language")) continue;
    const skip = part.match(omit)?.[0];
    const put = part.match(include)?.[0];
    const avoid = !!skip && (!put || part.indexOf(skip) <= part.indexOf(put));
    // Position belongs to the instruction, not the field. These include
    // both "在末尾附上 X" and "把 X 放在末尾".
    const placed = /(?:把|将|^)([^,。!?;]{2,40}?)(?:也|都|请|要|务必|就|先){0,3}(?:放|写|加|标|列|附|排|印|贴|移|置)(?:在|到|于|至)/u.exec(part);
    const tail = trailingChoice.exec(part);
    if (placed) addFields(result, placed[1]!.replace(/^.*[把将]/u, ""), avoid);
    else if (tail && tail.index > 0) addFields(result, part.slice(0, tail.index), !/^(?:保留|写上|附上|加上|列出|标明)$/u.test(tail[1]!));
    else if (skip || put) {
      const verb = avoid ? skip! : put!;
      const rest = part.slice(part.indexOf(verb) + verb.length);
      addFields(result, rest, avoid);
      // A locative can intervene between the negation and the operation.
      if (avoid && /^在/u.test(rest) && put) addFields(result, part.slice(part.indexOf(put) + put.length), true);
    }
    // A specific example is independent of the generic choice to use
    // examples. Declining one source does not rule out all other examples.
    const example = /(?:用|拿|以|举|选)(.{2,26}?)(?:的|来|作|做|作为|当作|为)?(?:举例|例子|示例|案例|类比|比喻|打比方|为例|来理解|作例|做例)|\b(?:use|using|take) (.{2,36}?) as (?:an? |the )?(?:example|analogy)\b/u.exec(part);
    if (example) addFields(result, example[1] ?? example[2]!, !!skip);
  }
  return result;
}

function addFields(result: Choices, object: string, avoid: boolean) {
  const noun = object.trim().replace(/^(?:再|拿|用|把|将|举|记得|任何|一[个条份项句段行张则]|一小段|the |any |a |an ){0,3}/u, "")
    .replace(/(?:就行|就好|了|吧|啊| please|(?:放|写|加|标|列|附)(?:在|于|到).{1,12}| (?:at|in|on) (?:the )?.{1,26})$/u, "");
  for (const term of noun.split(/、|和|与|以及|\s+(?:and|or)\s+/u)) {
    const name = singular(term.trim());
    if (name.length >= 2 && name.length <= 40) result.set("field:" + name, avoid ? "avoid" : "use");
  }
}
const dimensions: ReadonlyArray<[string, RegExp]> = [
  ["title", /(?<!副)标题|\b(?:titles?|headings?|headline)\b/iu],
  ["examples", /举(?:一?个)?例|例子|示例|实例|案例|\bexamples?\b/iu],
  ["analogy", /类比|比喻|打(?:一?个)?比方|\b(?:analog(?:y|ies)|metaphors?)\b/iu],
  ["table", /表格|用表(?!示)|列表对比|\btables?\b/iu],
  ["bullets", /分点|项目符号|逐条|要点列表|\b(?:bullets?|bulleted)(?: points?)?\b/iu],
  ["steps", /步骤|分步|一步一步|\bstep(?:s|[- ]by[- ]step)?\b/iu],
  ["citations", /出处|来源|引文|引用|参考文献|\b(?:sources?|citations?|references?)\b/iu],
  ["links", /链接|网址|\blinks?\b/iu],
  ["tests", /测试|实测|验收|\btests?\b/iu],
  ["formula", /公式|算式|\b(?:formula[es]?|equations?)\b/iu],
  ["code", /代码|\bcode\b/iu],
  ["order", /先(?:给出?|讲|说|写|列|看)?(?:结论|结果)|结论先行|开头.{0,4}结论|\b(?:conclusion first|(?:lead|start|open) with (?:the |a )?(?:conclusion|answer|result))\b/iu],
];
const negative = /(?:不要|(?<!分|特|个|区|识|告)别|不用|不想|不需要|不再|不必|不主动|不喜欢|无需|避免|禁止|省略|跳过|不加|不写|请勿|不|无)(?:再|主动|额外|特别|提供|补充|使用|采用|使|用|写|给|列|举|带|加|附|做|放|保留|任何|一个|具体|相关|的|上|出|单元|回归|运行){0,5}$|\b(?:no|not|never|don['’]t|avoid|without|skip|omit|exclude|instead of)(?: [\w-]+){0,4} $/iu;
const brief = /简洁|简短|精简|简明|言简意赅|少废话|只保留要点|少铺垫|不要太长|只说重点|一句话|\b(?:concise|short|brief|succinct|one sentence)\b/iu;
const detailed = /详细|深入|展开|长文|全面|不限字|详尽|详述|说透|细讲|\b(?:in detail|detailed|in[- ]depth|thorough(?:ly)?|comprehensive|long[- ]form)\b/iu;
const units = /(?:[0-9]{1,6}|[一二两三四五六七八九十百千]{1,12})\s*(?:个?字(?!段)|句|段|words?\b|sentences?\b|paragraphs?\b|characters?\b)/iu;
const reserved = /(?:原文|原话|原句|原句子|逐字)(?:就好|就够|即可|就行|照抄)|(?:照抄|抄录|照搬|原样(?:复制|抄写|输出))[^,。!?;]{0,16}(?:原文|原句|原话)|只(?:想)?(?:要|给我?|输出|回复|返回|写|看|列出?)(?:出)?(?:代码|结论|答案|结果|公式|定义|原(?:文|话|句|样)|正文|译文|数字|选项|命令|补丁|差异|json|csv)|\b(?:(?:(?:the )?(?:original|verbatim)(?: text)?|code|answer|result|json|csv|translation|command|patch) only|(?:just|only)(?: (?:return|give|show|output))? (?:the )?(?:(?:original|verbatim)(?: text)?|answer|code|result|command|translation|formula|definition|patch|json|csv))\b/iu;

/** Interpret one decision on each axis. Negating an example should not veto
 * an unrelated tone preference. Only unambiguous alternatives compete. */
export function responseChoices(raw: string, entry?: UserProfileEntry): Choices {
  const text = raw.normalize("NFKC").toLowerCase();
  const result: Choices = new Map();
  const meta = entry && detectExclusiveDimension(entry);
  if (meta) result.set(meta.group, meta.pole);
  for (const [dimension, pattern] of dimensions) {
    const hit = text.match(pattern);
    if (!hit) continue;
    const before = text.slice(Math.max(0, hit.index! - 56), hit.index);
    const after = text.slice(hit.index! + hit[0].length).trimStart();
    const negated = /^(?:(?:这次|本次|就|先|请|都|也|一律|暂时|直接){0,4}(?:不用|别用|不写|不要|可以省|省略|免了|去掉|删掉|不必|不需要|取消|算了|不放|不加)|(?:is |are |should be )?(?:unnecessary|not (?:needed|required)|omitted|excluded)\b)/u.test(after) ||
      negative.test(before) || /(?:不要|不必|不用|(?<!分|特|个|区|识|告)别|避免|省略|禁止|忽略|跳过|无需)[^,。!?、;\n]{0,10}$/u.test(before);
    if (dimension === "order") result.set(dimension, negated ? "avoid_conclusion_first" : "conclusion_first");
    else if (negated || entry || !["code", "tests", "formula", "citations", "steps"].includes(dimension) ||
        /(?:给|附|加|列|写|补|跑|运行|需要|用|包括|展示|请).{0,8}$|\b(?:include|provide|show|use|run|write)(?: \w+){0,3} $/u.test(before))
      result.set(dimension, negated ? "avoid" : "use");
  }
  if (/(?:推导|依据|原理|过程|分析|理由|思路).{0,5}(?:在前|先说)|最后.{0,5}结论|结论.{0,4}(?:最后|结尾)|先(?:讲|说|看|分析|推导|解释)(?:原因|理由|思路|过程|依据)|\b(?:conclusion last|end with (?:the )?conclusion|reasoning first)\b/u.test(text)) {
    result.set("order", "avoid_conclusion_first");
  }
  if (units.test(text)) result.set("length", text.match(units)![0].replace(/\s/g, ""));
  const expanded = detailed.test(text) && !/(?:不要|别|不必|不用|无需).{0,4}(?:详细|展开|深入)/u.test(text);
  if (brief.test(text) && !expanded) result.set("conciseness", "concise");
  else if (expanded && !/追问时再展开|需要时再展开/u.test(text)) result.set("conciseness", "deep_evidence");
  if (/(?:轻松|口语|像朋友|少点?客套|自然的口吻|别太正式|平时聊天|\b(?:casual|informal|conversational)\b)/u.test(text)) result.set("tone", "casual_tone");
  else if (/(?:正式|书面语|公文|严肃|\bformal\b)/u.test(text)) result.set("tone", "formal_tone");
  const languages = /(?:中英(?:文)?双语|中英对照|双语(?:回答|回复)|\bbilingual\b)/u;
  if (languages.test(text)) result.set("language", "lang_dual");
  else {
    for (const m of text.matchAll(/(?:简体|繁体)?中文|汉语|英[文语]|[日韩法德西俄葡意阿][文语]|\b(?:chinese|english|french|japanese|german|spanish|korean)\b/gu)) {
      const before = text.slice(Math.max(0, m.index - 48), m.index);
      const after = text.slice(m.index + m[0].length);
      const avoid = negative.test(before.trimEnd()) || negative.test(before);
      if (!avoid && !/(?:使用|用|改成|改为|切换到|换成|换用|只要|需要|以|默认|译成|译为)\s*$|\b(?:use|in|into|only|prefer)\s+$/u.test(before) &&
          !/^\s*(?:回答|回复|输出|作答|写|版|为主|解释|only\b|please\b|responses?\b)/u.test(after)) continue;
      const name = /中文|汉语|chinese/.test(m[0]) ? "zh" : /英[文语]|english/.test(m[0]) ? "en" : m[0];
      result.set("language", (avoid ? "avoid_" : "lang_") + name);
    }
  }
  return result;
}

function incompatible(axis: string, a: string, b: string) {
  if (a === b) return false;
  if (axis === "language" && (a.startsWith("avoid_") || b.startsWith("avoid_"))) {
    return a === "lang_dual" || b === "lang_dual" || a.slice(a.indexOf("_")) === b.slice(b.indexOf("_"));
  }
  return true;
}

export function conflictingChoices(a: Choices, b: Choices, separateOutputs = false): boolean {
  for (const [axis, choice] of a) {
    if (separateOutputs && (axis === "opening" || axis === "title")) continue;
    const other = b.get(axis);
    if (other && incompatible(axis, choice, other)) return true;
  }
  return (a.has("length") && b.get("conciseness") === "deep_evidence") ||
    (b.has("length") && a.get("conciseness") === "deep_evidence");
}

// A request to check current source material supersedes old concrete
// values even when they appear in a reviewed workflow. Preserve structural
// counts (a three-column table, two paragraphs) and unrelated instructions.
function replacesHistoricalValues(query: string, action: string): boolean {
  if (!/(?:原文|原始|实际|最新|本次提供|核实|核对|准确|如实|根据|依据|以.{1,16}为准)|\b(?:verify|cross-check|actual|latest|original|source|current|accurate|according to)\b/iu.test(query)) return false;
  if (/(?:不要|不应|不再|勿|避免|别).{0,8}(?:沿用|复用|照搬|套用)|\b(?:avoid|without|not|never|don['’]?t) (?:using|copying|copy|use|reuse)\b/iu.test(action)) return false;
  const values = action.normalize("NFKC").replace(/\d+\s*(?:[行列段句项条字]|(?:lines?|columns?|sentences?|paragraphs?|words?|characters?)\b)/giu, "");
  // A wall-clock time is itself a concrete default even when the source
  // is called a usual schedule, without an explicit reference to the past.
  if (/(?:[上下]午|早上|晚上|中午|凌晨)[零一二两三四五六七八九十\d]{1,3}[点时]|\b\d{1,2}:\d\d\b|\b\d{1,2}\s*[ap]\.?m\b/iu.test(values)) return true;
  if (!/(?:旧|以往|过去|以前|上次|上回|原来|之前|先前|往年|去年|历史)|\b(?:old|prior|last|previous|former|historical)\b/iu.test(action)) return false;
  return /\d|[一二两三四五六七八九十]+(?:日|月|号|点|时|分|楼|层|室)/u.test(values);
}

// Preserving something already in the source does not append anything to
// the translation. Allow only a single retention instruction. Explanations,
// additional fields and mixed requests remain subject to the output limit.
function keepsSource(action: string) {
  return /^(?:请|要|应|优先|务必|注意|原样|完整){0,3}(?:保留|保持)(?:原文|原有|原始|文中|原句)[\p{L}\p{N} ]{1,38}[。.]?$|^(?:please |always )?(?:keep|retain|preserve) (?:the )?(?:original|source) [a-z -]{2,64}\.?$/iu.test(action) &&
    !/(?:附|增加|添加|并|再|以及|另外|同时)|\b(?:and|also|add|include|with|then)\b/iu.test(action);
}

export function requestOverrides(query: string, requested: Choices, entry: UserProfileEntry, action: string, choices: Choices, translating = false): boolean {
  if (conflictingChoices(requested, choices)) return true;
  if (requested.has("opening") && choices.get("title") === "use" && !choices.has("opening")) return true;
  if (entry.category === "workflow" && replacesHistoricalValues(query, action)) return true;
  const limit = reserved.exec(query) ?? /只(?:给|输出|返回|要)(?:翻译结果|翻译)(?=[,，。.!?;]|$)/u.exec(query);
  const preserve = limit && translating && /译文|翻译|\btranslation\b/iu.test(limit[0]) && keepsSource(action) &&
    !reserved.test(query.slice(limit.index + limit[0].length));
  if (limit && !preserve && (entry.category === "workflow" ||
      (entry.category === "communication" && (!choices.has("language") || choices.size > 1)))) return true;
  if (choices.has("length") && (requested.has("length") || requested.has("conciseness"))) return true;
  if (choices.get("table") === "use" && /改用(?:分点|列表|段落)|只用(?:文字|段落|列表|纯文本)|\b(?:plain text|bullets?) only\b/iu.test(query)) return true;
  if (choices.get("citations") === "use" && /不.{0,4}(?:引用|引文|链接|出处|来源)|\b(?:without|no) (?:links?|citations?|sources?)\b/iu.test(query)) return true;
  // For open-ended task-specific dimensions, an explicit replacement is
  // authoritative even if we cannot interpret the preferred value itself.
  const field = (entry.meta?.dimension ?? entry.label)?.split(" · ")[1]?.trim().toLowerCase();
  if (field && field.length >= 2) {
    const i = query.indexOf(field);
    // An open question ("材质选哪种") supplies no replacement value.
    if (i >= 0 && /^(?:这次|本次|请|先|都|一律|就|暂时|直接|还是|\s)*(?:改|换|不用|不要|不再|只|(?:选|采用|用|要)(?!哪|什|几|多少|啥|多大)|设为|为|is |should be |must be |:)/iu.test(query.slice(i + field.length))) return true;
  }
  // The request may omit qualifiers on a default ("don't automatically
  // attach a detailed price estimate"). Keep the whole requested field.
  for (const [name, polarity] of requested) {
    if (!name.startsWith("field:") || choices.has(name)) continue;
    const term = name.slice(6);
    const latin = /^[a-z]/u.test(term);
    let resolved = false;
    for (const [field, previous] of choices) {
      if (!field.startsWith("field:")) continue;
      const preferred = field.slice(6);
      const separator = latin ? " " : "";
      if (!preferred.endsWith(separator + term) && !term.endsWith(separator + preferred)) continue;
      if (polarity !== previous) return true;
      resolved = true;
    }
    if (!resolved && polarity === "avoid") {
      // A word like "date" must not conflict with an unrelated "update".
      const text = action.toLowerCase();
      if (latin ? (" " + text.replace(/[^a-z0-9-]+/gu, " ") + " ").includes(" " + term + " ") : text.includes(term)) return true;
    }
  }
  return false;
}
