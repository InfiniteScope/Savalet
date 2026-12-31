import { isProfileObservation, profileDisplayText } from "@savalet/contracts/profile-observation";
import type { SqliteEmbeddingEndpoint, UserProfileEntry } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";
import { matchConditions, similarity, type ConditionTarget, type SemanticMatch } from "./semantic.ts";
import { getDomainShortLabel, isDomainScope, PROFILE_DOMAIN_SPECS, QUANTITATIVE_TOPIC } from "./domains.ts";
import { isLesson, matchesLesson } from "./lessons.ts";
import { routineApplies, routineTrigger, workflowTask } from "./experiences.ts";
import { exampleTopic, isCurrentInterest } from "./interests.ts";
import { relevantInterests, topicalTerms } from "./interest-relevance.ts";
import { computeEntrySalience, extractAliasPair } from "./lifecycle.ts";
import { corroboratedTopic } from "./knowledge-analyzer.ts";
import { practiceFor } from "./practice.ts";
import { GENERIC_CONCEPT, audienceMatches, participatingActivity, positiveRequest, preferenceCondition, qualifiersPresent, requestTasks, routineMatch, teachingAction, teachingSubject } from "./preference-condition.ts";
import { conflictingChoices, requestOverrides, taskChoices } from "./preference-conflicts.ts";
import { creates } from "./preference-action.ts";
import { propertyChoice, propertyRequested } from "./property-choice.ts";
import { preferenceRecall } from "./preference-recall.ts";
import { matchingQuery, requestedText, ventingPreference } from "./preference-query.ts";

import { conventionRequested } from "./device-conventions.ts";
import { compactRecall, type PreferenceReviewer } from "./compact-recall.ts";

export interface TaskProfileOptions {
  preferenceReview?: PreferenceReviewer;
  /** Re-read the owner-approved choices after waiting for an external reviewer. */
  activeChoices?: () => Promise<UserProfileEntry[]>;
  signal?: AbortSignal;
  user_id: string;
  /** 仅使用调用方已授权的范围，不从提问推断工作区。 */
  scopes: readonly string[];
  query: string;
  domain: string | null;
  /** The caller validated an explicit domain selection. This never adds a scope. */
  explicitDomain?: boolean;
  /** Set only for an automatically matched owner scenario. */
  matchedScenarioLabel?: string | undefined;
  workspaceScope?: string | null;
  small_talk?: boolean;
  /** Optional context applies only with automatically inferred, authorized scopes. */
  allowTaskContext?: boolean;
  now?: number;
}

function matchesTerm(text: string, term: string): boolean {
  if (term.length < 2) return false;
  if (!/^[a-z0-9._+-]+$/i.test(term)) return text.includes(term.toLowerCase());
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "i").test(text);
}

/** 个人术语优先按已确认的映射表达。 */
export function preferenceText(entry: UserProfileEntry): string {
  const alias = entry.category === "terminology" && extractAliasPair(entry);
  if (alias) return alias.from + " = " + alias.to;
  const text = profileDisplayText(entry);
  const property = entry.label && propertyChoice(entry);
  return property && property.incomplete ? property.subject + " · " + property.field + "，" + text : text;
}

// This check runs before reading any profile, including the owner's aliases.
// Use the complete message and bounded context on each side of the object.
// A previous instruction is personal context. An arbitrary instruction or
// the task's background alone is not.
const profileObject = /偏好|喜好|偏爱|画像|(?:个人|用户)档案|个人资料|习惯|记忆|个性化|(?:聊天|会话|对话)(?:历史|记录)|\b(?:(?:user[_-])?profiles?|preferences?|prefs|memor(?:y|ies)|personali[zs](?:ation|e|ing|ed)|habits?|personal (?:context|data|information)|(?:conversation|chat) history|profile me|tailor(?:ing)? (?:it|this|(?:this|your|the) (?:reply|answer|response)) to me)\b/gu;
const contextualObject = /要求|指令|指示|建议|约定|规则|规矩|惯例|做法|选择|方法|习性|口味|喜爱|喜欢|喜恶|爱好|兴趣|格式|风格|方式|模式|套路|设置|设定|默认值|档案|记录|信息|资料|数据|背景|情况|经历|身份|印象|了解|认识|认知|推断|推测|判断|上下文|历史|聊天|会话|对话|谈话|交流|互动|对谈|沟通|消息|内容|东西|事情|说过|聊过|谈过|讲过|说的话|怎么做的|学到的|学过的|\b(?:instructions?|requirements?|requests?|directions?|guidelines?|rules?|routines?|approach|likes|tastes?|choices?|interests?|style|settings?|setup|defaults?|history|background|information|knowledge|details?|context|chats?|conversations?|discussions?|sessions?|messages?|interactions?|exchanges?|correspondence|about me)\b/gu;
const previous = /(?:历史|之前|以前|先前|从前|过去|以往|过往|往日|往昔|原来|原先|此前|曾经|往期|上(?:一)?[次轮回]|老|旧|一贯|平时|往常|惯常|平常|日常|通常|保存|(?:储存|存[储档下的])|记录|记下|记住|学到|学过|学来|累积|积累|已知|长期|既有|已有|常用).{0,12}$|\b(?:past|old|prior|earlier|previous(?:ly)?|last|former|existing|usual|typical|normal|regular|standing|long[- ]term|custom|stored|saved|recorded|remembered|learned|learnt|default)\b.{0,28}$/u;
const personal = /(?:我(?:们|自己)?的|(?:关于|对|和|跟|与)我|本人|自己|咱们|个人|我(?:们)?(?=说|学|提|聊|讲|谈|存|保存|留|记录)).{0,6}$|\b(?:my|our|personal|about me|with me)\b.{0,24}$/u;
const recalled = /上文|(?:照|按|用|依|跟)(?:照|据)?(?:以前|之前|原先|过去|往常|平时)的?(?=来|那套|一样|[。!?;,]|$)|(?:跟我|和我|与我|我们|我俩).{0,10}(?:聊|说|谈|提|讨论)过|(?:你|我|我们).{0,10}(?:知道|记得|学过|学到|记住|说过|谈过|提过)的|(?:已|曾经)(?:经)?学(?:过|到)的|\b(?:what|anything|everything) (?:that )?(?:you|i|we)(?:['’]ve| have| had| once| previously| usually| already)? (?:know|knew|said|told|learned|learnt|discussed|talked|asked|ask|shared|remember|remembered)\b/gu;

// In "do not ignore my preferences" the negation governs the exclusion
// itself. In "ignore her preferences" it governs a different person's data.
const otherOwner = /(?:他人|别人|旁人|对方|对手|竞对|竞品|客户|同事|朋友|同学|第三方|人员|人物|成员|队友|家人|同伴|(?<!使用)者|其他(?:用户|人|个体|成员)|(?<!其)[他她]们?)(?:本人)?的?(?:个人|以前|历史|平常|过去|日常|平时|以往|之前|所有|全部|已保存|的){0,3}$|\b(?:(?:someone else|(?:an)?other user)['’]s|(?!(?:it|let|user)\b)[a-z]+(?:['’]s|s['’])|others|other people|his|her|their|its|third[- ]party|competitors?|customers?|clients?)\s+(?:(?!(?:my|our|me|not)\b)[a-z-]+ ){0,3}$/u;
const quotedUse = /(?:翻译|转述|改写|原文|原话|说|translate|quote|rewrite|said|what does|phrase)\s*[:：]?\s*["'“‘「][^”’」"]*$/u;
const positiveUse = /(?:不是(?:要|说|让你)|没(?:有)?说).{0,6}(?:不要|别|忽略|跳过|不用)|(?:不要|别|勿|不能|不必|避免|无需)(?:再|去|把.{1,8})?(?:忘|漏|忽略|忽视|无视|跳过|停用|关掉|关闭|禁用|取消|删除|清除|改动|删掉|修改|改(?!为|成))|\b(?:not|no|never|without|avoid|[a-z]+n['’]?t) (?:ever |just |to |accidentally |want you to )?(?:forget|miss|overlook|skip|ignore|disregard|turn off|disable|stop|remove|delete|clear|modify|change|reset|override|erase|say|ask)\w*\b/u;
const dismiss = /忽略|忽视|无视|省略|跳过|抛开|撇开|去掉|排除|忘掉|忘记|忘了|停掉|停用|停止|暂停|关掉|关闭|禁用|屏蔽|撤回|撤销|取消|禁止|严禁|拒绝|绕开|搁置|放在?一[边旁]|\b(?:ignore|ignoring|skip|disable|avoid|disregard|forget|exclude|discard|omit|bypass|stop|turn off|switch off|(?:put|set) aside|leave out|opt out of|refrain from|without)\b/u;
const deny = /不要|勿|莫|(?<!分|特|区|个|识|差|告)别|不许|不准|不想|不希望|不允许|不再|不可|不能|不得|无需|无须|不必|不需要/u;
const useAction = /看|读|查|取|拿|用|管|按|提|把|将|带|加|记|调|套|照|依|根据|沿用|采用|结合|遵循|关联|参考|参照|考虑|采纳|基于|加载|匹配|接入|涉及|导出|显示|列出|展示|返回|分享|告诉|公开|暴露|披露|透露|访问|保存|投喂|代入|利用|适用|生效|参与|作为|回顾|回忆|借鉴|推断|推测|借助/u;
function refusesUse(text: string): boolean {
  const no = deny.exec(text);
  if (no && useAction.test(text.slice(no.index + no[0].length, no.index + no[0].length + 18))) return true;
  return /不(?:管|看|读|查|按|照|依|根据|基于|参考|参照|考虑|结合|调用|带入|读取|引入|[使沿复运应引采套]?用)/u.test(text);
}
const refuseUseEn = /\b(?:not|never|[a-z]+n['’]?t|no need to) (?:ever |to |automatically |keep |want (?:you to |this )?)?(?:use|apply|follow|take|consider|include|refer|rely|base|depend|draw|factor|read|access|consult|check|invoke|fetch|retrieve|bring|look|tailor|personali[zs]e[d]?|profile|incorporate|share|return|print|show|list|mention|reveal|expose|export|save|remember|know|fall back|carry|assume|let|add)\b/u;
const bareNo = /(?:不要|别|请勿|不许|不准|无需|无须|不必|不需要)(?:再|我的?|任何|用户|个人|历史|已有|以前|平时|保存|所有|全部|的){0,6}$|\b(?:no|neither) (?!.*\b(?:and|but|use|apply|follow)\b)(?:[a-z-]+ ){0,5}$/u;
const afterObject = /^(?:本次|本轮|这(?:一)?次|这回|回答|请你?|先|就|都|也|一律|统统|暂时|全部|完全|一概|通通|暂且|暂|要|的|了|内容|记录|信息|设置|话|[, ])*/u;
const passive = /^(?:(?:please|should|must|can|will|is|are|to|be|do|stay|remain|this time|for now|temporarily) ){0,6}(?:off|unused|disabled|ignored|excluded|turned off|left out|set aside|(?:not|don['’]?t|shouldn['’]?t|mustn['’]?t) (?:be |get )?(?:apply|applied|use(?:d| it| them| this)?|included|considered|read|consulted|influence|affect)|out of (?:this|the|your))\b/u;

function deniedAgain(tail: string): boolean {
  return /不要|不许|别用|不用|请勿|\b(?:never|not|don['’]?t|without)\b/u.test(tail);
}

// An audit trail belongs to the named artifact, even if an ordinal or
// date appears between the artifact and the modification.
const documentChange = /(?:文件|文档|稿件|表格|代码|报告|系统|资料).{0,16}(?:修订|编辑|修改|更新|变更)的?$|\b(?:file|document|spreadsheet|code)\b.{0,32} (?:changes?|revision|edit|modification) $/u;

function rejectsContext(before: string, target: string, after: string): boolean {
  const phrase = before.trimStart();
  if (otherOwner.test(phrase) || quotedUse.test(phrase) ||
      (/^(?:记录|历史|history)$/u.test(target) && documentChange.test(phrase)) ||
      /(?:合同|文档|文件|代码|报告|表格|产品|系统|软件|应用)里?的?$|\b(?:app|system|software|device|document|browser|account|file) $/u.test(phrase) ||
      /(?:如何|怎样|怎么|是否应该|how (?:do i |to )?)(?:关闭|停用|禁用|忽略|disable|ignore|turn off|switch off)/u.test(phrase)) return false;
  if (/^\s*(?:sticks?|cards?|leaks?|allocations?|safety|pictures?|fields?|columns?|buttons?|panels?|modules?)\b/u.test(after) ||
      /^\s+(?:section|tab) (?:of|in|on) (?:the |this |that |a )?(?:form|document|page|template)\b/u.test(after) ||
      /^\s*(?:的)?(?:卡|棒|泄漏|设置?按钮|功能|面板|模块|字段|列名|(?:这|那|一)?栏|算法)/u.test(after)) return false;
  const tail = after.replace(afterObject, "");
  if (/^我(?:个人|更|通常|一般)?$/u.test(phrase) && /^(?:习惯|偏好|喜欢)$/u.test(target) && !after.startsWith(",")) return false;
  if (passive.test(tail) || /^(?:放到?一[旁边]|作废|不生效|不算)/u.test(tail)) return true;
  if (deny.test(phrase) && /(?:从|根据|基于|借助|通过|结合).{0,16}$/u.test(phrase) &&
      /^(?:中|里|里面|中去)?(?:提取|推测|推断|推理|总结|归纳|得出|生成|检索|提|找|搜|查|翻|看|读|取|调|拿|获取|回溯|挖掘|寻找)/u.test(tail)) return true;
  if (/^\p{Script=Han}/u.test(tail) && !positiveUse.test(tail) &&
      (dismiss.exec(tail)?.index === 0 || /^(?:不|别|请勿|无须|无需|勿)/u.test(tail) && refusesUse(tail))) return true;
  // Quotes elsewhere in a message preserve the full request. Check a
  // negated use instruction outside those quotes even with an adverb.
  const directive = phrase.replace(/\b(?:damn|goddamn|fucking) +/gu, "");
  const countermand = positiveUse.exec(directive);
  if (countermand && !deniedAgain(directive.slice(countermand.index + countermand[0].length))) return false;
  if (/\b(?:have|has|there (?:is|are)) no $/u.test(phrase)) return false;
  return dismiss.test(phrase) || /(?<!\bnot )(?<!n['’]t )\b(?:withdraw|retract) (?:my |our |the )?(?:saved |previous )?$/u.test(directive) ||
    refusesUse(phrase) || refuseUseEn.test(directive + target) || bareNo.test(phrase) ||
    /\b(?:leave|keep|put|set)\b/u.test(phrase) && /^(?:out|aside|off|alone)\b/u.test(tail) ||
    /[把将]/u.test(phrase) && /^(?:放|搁)(?:在|到)?一[旁边]/u.test(tail);
}

function declinesContext(query: string): boolean {
  const text = query.normalize("NFKC").toLowerCase().replace(/\p{Cf}/gu, "").replace(/\s+/gu, " ")
    .replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, "");
  if (/(?:只|仅)(?:根据|按(?:照)?|基于|参考|使用|用|看|考虑|依据)(?:本|这|当)(?:次|条|轮|前|个)(?:提供的|的)?(?:问题|提问|消息|信息|请求|内容|输入|指令)|\b(?:use|using|consider|based? on|answer|respond) (?:only|just|solely)(?: from| on| using)? (?:the current|this) (?:prompt|message|question|request)\b/u.test(text)) return true;
  // Treating the speaker as a new user is an instruction to start without
  // prior context. A request to write *about* new users has no such scope.
  if (/(?:把我|将我|当我|视我).{0,10}(?:当|成|作|为|是).{0,12}(?:新用户|陌生人|第一次|初次)|(?:假设|假如|就当|请当|当作|当做|当成|视为|好像|像是|如同|犹如|就像).{0,10}(?:初次|第一次|首次|从未|没(?:有)?|不曾).{0,4}(?:认识|接触|见面|交流|交谈|对话|聊|说过|谈过)|\b(?:treat|consider) me (?:as|like) (?:a )?(?:new user|stranger|first[- ]time user)\b|\bas if (?:we(?:['’]ve| have)? never met|you (?:didn['’]?t|don['’]?t) know me)\b/u.test(text)) return true;
  for (const object of [profileObject, contextualObject, recalled]) {
    for (const hit of text.matchAll(object)) {
      const before = text.slice(Math.max(0, hit.index - 96), hit.index)
        .split(/[,。.!?;]|但是|而是|虽然|尽管|并(?:继续|沿用|采用)|强调|突出显示|\b(?:but|though|although|and then|and (?:use|follow|honor|include)|while)\b/u).at(-1)!;
      const start = hit.index + hit[0].length;
      const after = text.slice(start, start + 88).split(/[。.!?;]/u, 1)[0]!;
      if (object === contextualObject && !previous.test(before) && !personal.test(before) && hit[0] !== "about me" &&
          !(before.endsWith("我") && /^(?:身份|资料|信息|档案|情况)$/u.test(hit[0]))) continue;
      if (rejectsContext(before, hit[0], after)) return true;
    }
  }
  return false;
}

export function declinesTaskProfile(query: string): boolean {
  if (declinesContext(query)) return true;
  const request = matchingQuery(query);
  return request !== query && declinesContext(request);
}

const NO_EXAMPLE = /(?:不要|不用|无需|(?<!分|特|个|区|识|告)别|不必|不|不需要|省略|禁止|严禁|避免|跳过)(?:再)?(?:举(?:一?个)?例|提供(?:例子|示例|实例)|举.{0,5}例子|例子|用.{0,10}例子|给(?:出)?(?:例子|示例|实例))|只(?:想)?(?:要|给|输出|写|看|列出?)(?:出)?(?:代码|结论|答案|结果|公式|定义)|一句话(?!.*(?:举例|例子|类比|比喻))|\b(?:no|without) examples?\b/i;
const NO_ANALOGY = /(?:不要|不用|无需|(?<!分|特|个|区|识|告)别|不必|不|不需要|省略|禁止|严禁|避免|跳过)(?:再)?(?:用.{0,10}|做|作|使用)?(?:打(?:一?个)?比方|类比|比喻)|\b(?:no|without) (?:analogies|an analogy|metaphors?)\b/i;

const ANALOGY = /类比|比喻|打(?:一?个)?比方/;
const EXAMPLE = /例子|举(?:一?个)?例|实例|示例/;

// An example can be the whole follow-up, with no verb such as "explain".
// Match the request itself. A mention inside a quote, a negative clause or
// a request to edit an existing example isn't a teaching request.
function exampleFollowUp(query: string): boolean {
  const text = query.trim().replace(/[。.!！?？]+$/u, "");
  return /^(?:可以|能否|能不能|请你?|麻烦你?)?(?:给我)?(?:再)?(?:举|给我?|来|换)(?:一两?|两|几|[1-5])?[个些]?(?:具体|简单|实际|日常|现实|生活|工作|贴近|真实|身边|常见|小|中|的){0,6}(?:例子|实例|示例)(?:来?(?:说说|说一下|说下|说明|讲讲|解释|看看)(?:一下|下)?)?[吧吗呢]?$/u.test(text) ||
    /^(?:can you |could you |please )?(?:(?:show|give) me )?(?:an?|another|some) (?:concrete |real[- ]world |practical |simple |everyday )?examples?(?: please)?$/iu.test(text);
}

/** Limit automatic teaching cues to explanatory tasks, including short requests. */
function explains(query: string): boolean {
  if (exampleFollowUp(query)) return true;
  // A noun in a course, file or book title is not a request for an explanation.
  const short = /教我(?:理解|弄懂|看懂)|(?:用|请用)(?:通俗|简单|浅显|易懂)的(?:话|语言|方式)(?:说[明说]|讲解)|讲一?个[^,。!?;]{0,12}(?:概念|原理|术语)/u.test(query) ||
    /说说|谈谈|聊聊|说一下|通俗点|通俗地说|没弄懂|没看懂/.test(query) && (QUANTITATIVE_TOPIC.test(query) || /概念|原理|机制|术语/.test(query)) ||
    /想(?:弄|搞|整)(?:明白|懂)|没搞懂|不太懂|弄不明白|讲明白|讲清楚|(?:是|到底)(?:个)?啥(?:意思|东西)|咋回事|啥叫|是干什么的|说人话|通俗易懂地讲|\b(?:clarify|help me make sense of|how come|in plain (?:words|english)|explain like)\b/i.test(query);
  if (!short && !teachingAction.test(query) && !/讲[讲解下]|讲一讲|讲一下|解释|解读|介绍|什么是|什么叫|是什么|是啥|怎么回事|是什么意思|怎么理解|如何理解|怎么用|如何使用|什么原理|为何|为什么|干嘛的|怎么来的|怎么起作用|怎么运作|看不懂|没听懂|(?:的原理|的定义|的概念|区别)[?？]?$|举例|入门|科普|类比|打比方|\b(?:explain|what (?:is|are|does|causes)|what['’]s|walk me through|how (?:does|do|is)|why|teach me|help me understand|break down|eli5)\b/i.test(query)) return false;
  if (/我的|你的|你觉得|推荐|最新|怎么写|联网查|翻译|润色|改写|出(?:一|个|份|套)?(?:试)?卷|试题|试卷|考试题|自我介绍|介绍(?:一下|下)?(?:你自己|自己|你能|你会)|(?:查询|搜索|查找|找到|找出|列出|整理|摘录|定位).{0,24}(?:文件|文章|文档|资料|笔记|记录|原文|原话)|\b(?:translate|rewrite|exam|quiz)\b/i.test(query)) return false;
  if (/出题|出(?:一|两|三|几|\d+)?道.{0,24}题|(?:撰写|写|起草|生成|制作)(?:一[封篇份张段]|.{0,24}(?:报告|文章|文案|讲稿|邮件|演示文稿))|\b(?:draft|write|edit|proofread|summarize|summarise|transcribe|find the|locate)\b/i.test(query)) return false;
  return !practiceFor(query);
}

/** Some older profiles put general teaching instructions alongside casual tone.
 * The caller still has to authorize this scope before reading any entry. */
export function taskSupplementScopes(query: string, domain: string | null): string[] {
  return domain !== "domain:casual_chat" && !declinesTaskProfile(query) && !NO_EXAMPLE.test(query) && !NO_ANALOGY.test(query) && explains(query)
    ? ["domain:casual_chat"] : [];
}

function generalAnalogy(entry: UserProfileEntry): boolean {
  if (entry.scope !== "domain:casual_chat" || entry.category !== "communication" ||
      entry.origin !== "explicit" || entry.key === "chat_tone") return false;
  // Require a single, unconditional instruction about explaining concepts.
  // Do not carry topic-specific examples, project details or chat tone across scopes.
  const text = entry.value.trim().replace(/[。！!]$/, "");
  const object = text.match(/^(?:讲解?|解释|介绍|解读|理解)(.{2,12}?)(?:时|的时候)[，, ]*(?:请|应|优先|尽量|可以|可|通常|多)?(?:使用|用|借助|做|加入|配上)(?:一个|些)?(?:生动|恰当|准确|贴切|直观|简单|形象|合适|通俗|易懂|生活化|自然|具体|的|、|和|且|又|而){0,12}(?:类比|比喻)$/u)?.[1] ??
    text.match(/^(?:用|借助)(?:类比|比喻)(?:来)?(?:讲解?|解释|介绍|解读|理解)(.{2,12})$/u)?.[1];
  return !!object && GENERIC_CONCEPT.test(object);
}

function conflictsWithRequest(entry: UserProfileEntry, query: string, explanatory: boolean): boolean {
  if (entry.category === "communication" || entry.category === "workflow") {
    const text = preferenceText(entry);
    if (((/不主动举例/.test(text) || (EXAMPLE.test(text) && NO_EXAMPLE.test(text))) && EXAMPLE.test(query)) ||
        ((/不主动打比方/.test(text) || NO_ANALOGY.test(text)) && ANALOGY.test(query)) ||
        (/默认不用表格/.test(text) && /表格|用表/.test(query))) return true;
    if (entry.key === "behavior_steps" && (!/步骤|操作|配置|安装|使用|流程|上手|实操|教我|怎么做|怎么办|如何做|\b(?:how to|how (?:do|can) i|configure|install|set up|walk me through)\b/i.test(query) ||
        /不.{0,4}步骤|只要|只给|一句话|\b(?:no steps|without steps|one sentence|answer only)\b/i.test(query))) return true;
    if (NO_EXAMPLE.test(query) && (EXAMPLE.test(text) || ANALOGY.test(text) || exampleTopic(text))) return true;
    if (NO_ANALOGY.test(query) && ANALOGY.test(text)) return true;
    if (exampleTopic(entry.value) && !explanatory) return true;
    if (entry.key.endsWith("_method") && /(?:不用|不要|别|不必|无需|跳过|省略|不需要|免去).{0,12}(?:测|运行|验证|验收|出处|来源|链接|保留|口吻|语气|对比|比较|页码)|\b(?:skip|don't|avoid|no|not|never|without|stop|shouldn't)\b.{0,32}\btests?\b/i.test(query)) return true;
    if (entry.key === "behavior_examples" && (!explains(query) || /只要|只给|只用|直接写|\b(?:only|just) (?:the )?(?:answer|formula|definition)\b/i.test(query))) return true;
    if (entry.key === "behavior_compare" && (!/比较|对比|区别|选型|如何选|怎么选|权衡|优缺点|versus|compare/i.test(query) || /(?:不要|别|不用|禁止).{0,5}表/.test(query))) return true;
    if (entry.key === "behavior_brief" && /详细|深入|展开|长文|全面|逐步|一步一步|\b(?:in detail|detailed|in.depth|thoroughly|comprehensive)\b/i.test(query)) return true;
    if (entry.key === "behavior_plain" && /只(?:要|给|用)|严格|严谨|正式|术语|学术|专业表述|不用通俗|不要白话|无需.{0,6}解释/.test(query)) return true;
    if (entry.key === "behavior_takeaway" && /只(?:要|给|写|输出)|先(?:讲|说|看|分析|推导|解释)(?:原因|理由|思路|过程|依据)?|最后.{0,5}结论|别剧透|一步一步|逐步|讲故事|翻译|润色|改写|写(?:一|这|篇|封|份)|\b(?:answer only|walk me through|step by step)\b/i.test(query)) return true;
    if (entry.key === "behavior_natural" && /正式|文书|书面|公文|严肃/.test(query)) return true;
    if (entry.category !== "communication") return false;
    if ((ANALOGY.test(text) || /陌生概念|解释方法时/.test(text)) && !explanatory) return true;
  }
  if (entry.category !== "coding_style") return false;
  const languages = /(?<![a-z0-9_])(?:c\+\+|c#|cpp|csharp|go(?:lang)?|rust|python|typescript|javascript|java|kotlin|swift|ruby|php|scala|lua|dart|c)(?![a-z0-9_+#])/g;
  const canonical = (name: string) => ({ cpp: "c++", csharp: "c#", golang: "go" } as Record<string,string>)[name] ?? name;
  const defaults = entry.value.toLowerCase().match(languages)?.map(canonical);
  if (defaults) {
    const requested: string[] = [];
    for (const match of query.matchAll(languages)) {
      const verb = query.slice(0, match.index).trimEnd();
      const after = query.slice(match.index + match[0].length).trimStart();
      const language = canonical(match[0]);
      if (/(?:(?:不(?:要|再)?|别|禁止|避免)(?:使?用|写)|\b(?:no|avoid|without))$/.test(verb)) {
        if (defaults.includes(language)) return true;
      } else if (/(?:用|改成|写成|改为|只要|写(?:一[段份个])?|提供|生成|\bin|\buse)$/.test(verb) ||
          /^(?:版|代码|脚本|函数|程序|实现|示例|语言|\b(?:function|snippet|implementation|code)\b)/.test(after)) {
        requested.push(language);
      }
    }
    if (requested.length && !requested.some(language => defaults.includes(language))) return true;
    const named = query.match(languages);
    if (/^preferred_languages?$/.test(entry.key) && named?.length === 1 && !defaults.includes(canonical(named[0]!))) return true;
  }
  return /(?:不加|不要|不用|无需|不写|不要写)(?:单元)?测试|\bno tests\b/i.test(query) &&
    /测试|assert|\btests?\b/i.test(entry.value);
}

interface Candidate extends ConditionTarget {
  property?: string;
  checkAudience?: boolean;
  checkModifier?: boolean;
  choices: Map<string, string>;
}

/** First resolve contradictions among applicable preferences. Frequency and
 * the similarity of an activity must not resurrect an earlier choice. */
function consistent<T extends Candidate>(rows: T[], options: TaskProfileOptions): T[] {
  const specificity = (row: T) =>
    Number(row.entry.scope === options.workspaceScope || isDomainScope(row.entry.scope) && row.entry.scope === options.domain) * 2 +
    Number(!!row.property || !!row.condition && (!row.condition.teaching || !GENERIC_CONCEPT.test(row.condition.teaching))) +
    Number(!!row.condition?.audience);
  const priority = (a: T, b: T) =>
    Number(!!b.entry.pinned) - Number(!!a.entry.pinned) ||
    specificity(b) - specificity(a) ||
    Number(b.entry.origin === "explicit") - Number(a.entry.origin === "explicit") ||
    (Date.parse(b.entry.updated_at) || 0) - (Date.parse(a.entry.updated_at) || 0);
  const retained: T[] = [];
  const uncertain = new Set<T>();
  const fields = new Map<string, T>();
  for (const row of [...rows].sort(priority)) {
    const explicitField = row.property ?? row.entry.meta?.dimension ?? (row.entry.label?.includes(" · ") ? row.entry.label : undefined);
    const field = explicitField?.normalize("NFKC").trim().toLowerCase();
    const prior = field ? fields.get(field) : undefined;
    const conflict = prior ?? retained.find(other => {
      // Two deliverables may each have a different first line. An operation
      // on the same object (e.g. writing it and then editing it) is not
      // enough evidence of separate outputs.
      const a = row.request?.operation;
      const b = other.request?.operation;
      const separate = !!row.fragment && !!other.fragment && !!a?.object && !!b?.object &&
        a.object !== b.object && creates(a.family) && creates(b.family);
      return conflictingChoices(row.choices, other.choices, separate);
    });
    if (conflict) {
      if (!priority(row, conflict) && preferenceText(row.entry) !== preferenceText(conflict.entry)) uncertain.add(conflict);
      continue;
    }
    if (field) fields.set(field, row);
    retained.push(row);
  }
  const keep = new Set(retained.filter(row => !uncertain.has(row)));
  return rows.filter(row => keep.has(row));
}

function taskQuery(text: string) {
  const request = matchingQuery(text);
  const original = text.slice(0, 1200);
  const bounded = request.slice(0, 1200);
  const tasks = requestedText(bounded);
  const context = [];
  if (bounded !== original) context.push(original.toLowerCase());
  if (tasks !== bounded) context.push(bounded.toLowerCase());
  return { request, positive: positiveRequest(tasks), context };
}

function eligible(entries: readonly UserProfileEntry[], options: TaskProfileOptions, view: ReturnType<typeof taskQuery>,
    recall?: ReturnType<typeof preferenceRecall>, choicesForReview?: UserProfileEntry[]): Candidate[] {
  const now = options.now ?? Date.now();
  const scopes = new Set(options.scopes);
  if (!options.user_id || !options.query.trim() || declinesContext(options.query) ||
      view.request !== options.query && declinesContext(view.request)) return [];
  const original = options.query.toLowerCase();
  const query = view.request.toLowerCase();
  const positive = view.positive.toLowerCase();
  const requests = requestTasks(positive);
  const activity = requests.length === 1 ? participatingActivity(requests[0]!) : undefined;
  const explanatory = requests.map(r => explains(r.task));
  const requested = taskChoices(query);
  const originalChoices = original !== query ? taskChoices(original) : undefined;
  const explicit = options.explicitDomain && !options.small_talk && requests.length === 1 &&
    PROFILE_DOMAIN_SPECS.find(spec => spec.scope === options.domain && spec.scope !== "global");
  const names = explicit && [explicit.slug, explicit.label, explicit.short_label, explicit.label.split("与")[0]!]
    .map(label => label.trim().toLowerCase());
  const supplements = options.allowTaskContext ? taskSupplementScopes(query, options.domain) : [];
  const workspaces = [...scopes].filter(s => s.startsWith("ws:"));
  const workspace = options.workspaceScope ?? (workspaces.length === 1 ? workspaces[0] : null);
  const visible = entries.filter(entry => {
    if (entry.user_id !== options.user_id || entry.status !== "active" || entry.rejected_at || entry.visibility !== "owner-private" ||
        !scopes.has(entry.scope) || !isCurrentInterest(entry, now) || isProfileObservation(entry)) return false;
    if (entry.scope !== "global" && !isDomainScope(entry.scope) &&
        (!/^ws:[A-Za-z0-9._-]+$/u.test(entry.scope) || entry.scope !== workspace || /^ws:(?:ws_)?blog[-_]public$/iu.test(entry.scope))) return false;
    if (isDomainScope(entry.scope) && options.domain !== entry.scope &&
        !(supplements.includes(entry.scope) && generalAnalogy(entry))) return false;
    return !options.small_talk || !!entry.pinned || entry.category === "communication" || entry.category === "constraint";
  });
  // Resolve replacement links before testing overrides. If the current choice
  // is vetoed there must be no fallback to the obsolete one.
  const superseded = new Set(visible.filter(e => e.supersedes_entry_id)
    .map(e => [e.scope, e.category, e.supersedes_entry_id].join("\0")));
  // Only use a reviewed, directly mentioned alias. Do not expand it
  // recursively, turn it into an operation, or forward it to an encoder.
  const aliases = new Set<string>();
  for (const entry of visible) {
    if (entry.category !== "terminology" || superseded.has([entry.scope, entry.category, entry.entry_id].join("\0"))) continue;
    const alias = extractAliasPair(entry);
    if (alias && matchesTerm(positive, alias.from)) aliases.add(alias.to.toLowerCase());
    if (alias && matchesTerm(positive, alias.to)) aliases.add(alias.from.toLowerCase());
  }
  const result: Candidate[] = [];
  for (const entry of visible) {
    if (superseded.has([entry.scope, entry.category, entry.entry_id].join("\0"))) continue;
    const lesson = isLesson(entry.key);
    if (!lesson && /^(?:decision_|episode_)/u.test(entry.key)) continue;
    if (lesson && (!matchesLesson(entry, positive) ||
        (entry.scope.startsWith("ws:") && options.workspaceScope !== entry.scope) ||
        (entry.key.startsWith("decision_") && !entry.scope.startsWith("ws:")))) continue;
    if (conflictsWithRequest(entry, query, explanatory.some(Boolean)) ||
        originalChoices && conflictsWithRequest(entry, original, explanatory.some(Boolean))) continue;
    if (entry.key.startsWith("device_convention_") && entry.origin === "inferred" && !entry.pinned) {
      if (!options.small_talk && entry.label && conventionRequested(query, entry.label)) choicesForReview?.push(entry);
      continue;
    }
    if (entry.key.startsWith("compact_") && entry.origin === "inferred" && entry.scope === "global" && !entry.pinned) {
      if (!options.small_talk && !requestOverrides(query, requested, entry, entry.value, taskChoices(entry.value, entry), false))
        choicesForReview?.push(entry);
      continue;
    }
    const property = lesson ? undefined : propertyChoice(entry, positive);
    if (property === false) continue;
    const requestedField = property && propertyRequested(property, query, positive, requests);
    if (property && !requestedField && !recall) continue;
    const condition = lesson || property ? undefined : preferenceCondition(entry);
    // An aside we excluded from the requested tasks may still name an
    // exception. It must not make an otherwise restricted habit apply.
    if (condition && view.context.some(text => !qualifiersPresent(condition, text))) continue;
    const action = condition?.action ?? preferenceText(entry);
    if (!lesson && !property && (entry.category === "workflow" || entry.category === "communication") &&
        ventingPreference(action)) continue;
    const checkChoices = !lesson && ["workflow", "communication", "coding_style"].includes(entry.category);
    const choices = checkChoices ? taskChoices(action, entry) : new Map<string, string>();
    const translating = condition?.operation?.family === "translate";
    if (checkChoices && (requestOverrides(query, requested, entry, action, choices, translating) ||
        originalChoices && requestOverrides(original, originalChoices, entry, action, choices, translating))) continue;

    if (!lesson && !requestedField && recall?.defer(entry, choices, positive, condition, property)) continue;
    if (property) {
      if (!requestedField) continue;
      result.push({ entry, choices, match: "direct", property: property.subject + " · " + property.field });
      continue;
    }
    if (!condition) {
      if (!lesson && entry.key.startsWith("routine_") && !routineApplies(entry.value, positive, entry.label)) continue;
      result.push({ entry, choices, match: "ordinary" });
      continue;
    }
    // Do not use a whole-sentence score to disambiguate several independent
    // operations. Each matching condition needs its own bound object and role.
    const pending: Candidate[] = [];
    const sceneConfirmed = requests.length === 1 && !condition.teaching && coversScenario(entry, query, options);
    const domainStyle = !!names && entry.scope === options.domain && entry.category === "communication" &&
      entry.origin === "explicit" && condition.described && names.includes(condition.trigger) &&
      (!query.includes(condition.trigger) || positive.includes(condition.trigger));
    const audience = condition.audience && audienceMatches(condition, requests);
    for (const [index, whole] of requests.entries()) {
      if (audience?.[index] === "veto") continue;
      const request = activity && condition.described && !condition.teaching && !condition.audience &&
        !condition.source && !condition.operation && !condition.product && !sceneConfirmed &&
        /\p{Script=Han}/u.test(activity.task) !== /\p{Script=Han}/u.test(condition.task) ? activity : whole;
      let match = routineMatch(entry, condition, request, !request.participating && explanatory[index]!, sceneConfirmed, domainStyle);
      if (match === "veto") continue;
      // Do not borrow a named material from a different operation. A
      // lexical match in this clause can still prove an equivalent name.
      const object = condition.operation?.object ?? condition.product;
      if (match !== "direct" && object && requests.length > 1 && request.operation?.object !== object &&
          requests.some(other => other.operation?.object === object)) continue;
      const checkModifier = match === "qualified";
      if (match === "qualified") match = "possible";
      if (condition.teaching) {
        const subject = teachingSubject(condition.teaching);
        if (GENERIC_CONCEPT.test(condition.teaching) || matchesTerm(request.task, subject) ||
          requests.length === 1 && aliases.has(subject)) match = "direct";
      }
      const checkAudience = audience?.[index] === "possible";
      if (sceneConfirmed) match = "direct";
      const scene = options.matchedScenarioLabel?.toLowerCase();
      if (match === "possible" && scene && entry.scope === options.domain && condition.trigger.includes(scene)) continue;
      const next: Candidate = { entry, choices, condition, request, match, checkModifier, checkAudience };
      if (request.participating) {
        next.fragment = request.task;
        next.match = "possible";
      } else if (requests.length > 1) next.fragment = request.resolved ?? request.original;
      if (match === "direct" && !checkAudience) {
        pending.length = 0;
        pending.push(next);
        break;
      }
      pending.push(next);
    }
    result.push(...pending);
  }
  return result;
}

// Only a habit describing the entire matched topic may rely on the scene
// paraphrase. A subtask, deliverable or qualifying condition still needs the
// original trigger, even if its vector is close to the broader scene.
function coversScenario(entry: UserProfileEntry, query: string, options: TaskProfileOptions): boolean {
  if (!options.matchedScenarioLabel || entry.scope !== options.domain || !isDomainScope(entry.scope) ||
      entry.category !== "workflow" || options.small_talk) return false;
  const trigger = routineTrigger(entry.value);
  const norm = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  if (!trigger || norm(trigger) !== norm(options.matchedScenarioLabel)) return false;
  if (workflowTask(trigger) || workflowTask(query) ||
      /如果|除非|仅限|只在|例外|特定|遇到|[，,]|^(?:写|读|整理|制作|审查|评审|编写|翻译|回答|解释|讲解|介绍|讨论)/u.test(trigger)) return false;
  return !/不要|不用|无需|别用|排除|忽略|翻译|原样|逐字|查找|找出|搜索|摘录|\b(?:without|avoid|ignore|don't|not|translate|verbatim|search)\b/u.test(query);
}

/** Shared by chat and external clients. Semantic matches may recover paraphrases,
 * never an unauthorized scope, an explicit veto or an unrelated project decision. */
export async function selectTaskContext(
  entries: readonly UserProfileEntry[], options: TaskProfileOptions,
  endpoint?: SqliteEmbeddingEndpoint | null, fetchImpl?: typeof fetch,
) {
  const recall = options.small_talk ? undefined : preferenceRecall(options.query, options.user_id, endpoint);
  const view = taskQuery(options.query);
  const compact: UserProfileEntry[] = [];
  let candidates = eligible(entries, options, view, recall, compact);
  const matches = new Map<UserProfileEntry, SemanticMatch>();
  if (recall) {
    if (!candidates.some(c => c.property)) candidates.push(...await recall.select(fetchImpl));
  } else if (endpoint && !options.small_talk && options.query.length <= 1200 && redactText(options.query) === options.query) {
    const soft = candidates.filter(({ entry, condition, checkAudience, property }) => !property && !isLesson(entry.key) &&
      (condition ? checkAudience || !condition.teaching || !GENERIC_CONCEPT.test(condition.teaching)
        : !entry.pinned && (entry.category === "interest" || entry.category === "workflow")));
    // A known result only competes with uncertain alternatives in its own
    // clause. A scenario may still share the encoding prepared by routing.
    const unresolved = new Set(soft.filter(c => c.match !== "direct" || c.checkAudience).map(c => c.fragment));
    if (options.matchedScenarioLabel || unresolved.size) {
      try {
        const targets = options.matchedScenarioLabel ? soft : soft.filter(c => unresolved.has(c.fragment));
        const scores = await matchConditions(targets, view.positive, endpoint, fetchImpl);
        // If several clauses survive, require independent evidence for the
        // recipient and object in one and the same clause, or abstain.
        const chosen = new Map<UserProfileEntry, Candidate>();
        for (const [entry, rows] of Map.groupBy(targets, row => row.entry)) {
          const verified = rows.length === 1 ? rows : rows.filter(row => {
            const score = scores.get(row);
            return (!row.checkAudience || score?.audienceConfirmed) && (row.match === "direct" || score?.sameProduct);
          });
          if (verified.length !== 1) continue;
          const row = verified[0]!;
          const score = scores.get(row);
          if (score) matches.set(entry, score);
          if (rows.length > 1) chosen.set(entry, row);
        }
        if (chosen.size) candidates = candidates.filter(row => !chosen.has(row.entry) || chosen.get(row.entry) === row);
      } catch {
        // Unconfigured, busy or malformed local models must not suppress rule-based results.
      }
    }
  }
  const selected = rankEntries(candidates, options, view.positive, matches);
  const device = compact.filter(e => e.key.startsWith("device_convention_"));
  const choice = device.length === 1 ? device[0] : await compactRecall(
    compact.filter(e => !e.key.startsWith("device_convention_")), options, endpoint, fetchImpl);
  if (choice && !selected.some(e => e.key === choice.key || e.value === choice.value || conflictingChoices(
    taskChoices(e.value, e), taskChoices(choice.value, choice)))) selected.push(choice);
  return { entries: selected, exampleHint: exampleContextHint(entries, options, selected) };
}

export function selectTaskPreferences(entries: readonly UserProfileEntry[], options: TaskProfileOptions): UserProfileEntry[] {
  const view = taskQuery(options.query);
  return rankEntries(eligible(entries, options, view), options, view.positive);
}

// Two ways of naming the same action on the same object should not
// compete. Keep modifiers inside the object and compare each score on its
// own merits. An exact descriptor or a group can occupy only one place.
function competition(entries: readonly Candidate[], matches?: ReadonlyMap<UserProfileEntry, SemanticMatch>) {
  type Kind = "teaching" | "task" | "classification" | "equivalent";
  type Group = Float32Array | string;
  type Leader = { group: Group; score: number };
  const groups = new Map<SemanticMatch, Group>();
  const leaders: Record<Kind, Leader[]> = { teaching: [], task: [], classification: [], equivalent: [] };
  const add = (kind: Kind, group: Group, score: number) => {
    const best = leaders[kind];
    const prior = best.find(item => item.group === group);
    if (prior) prior.score = Math.max(prior.score, score);
    else best.push({ group, score });
    best.sort((a, b) => b.score - a.score);
    if (best.length > 2) best.pop();
  };
  if (matches?.size) for (const { entry, condition, checkAudience, checkModifier } of entries) {
    if (!condition || condition.teaching && GENERIC_CONCEPT.test(condition.teaching)) continue;
    const score = matches.get(entry);
    if (!score || score.differentProduct || checkAudience && !score.audienceConfirmed || checkModifier && !score.sameProduct) continue;
    const op = condition.operation;
    const group = !condition.teaching && op?.index === 0 && op.object.length >= 2
      ? (creates(op.family) ? "create" : op.family) + ":" + op.object : score.vector;
    groups.set(score, group);
    add(condition.teaching ? "teaching" : "task", group, score.similarity);
    if (score.classification) add("classification", group, score.classification.score);
    if (score.equivalentTask) add("equivalent", group, score.equivalentTask.score);
  }
  return (kind: Kind, match: SemanticMatch) => leaders[kind].find(item => item.group !== groups.get(match))?.score;
}

function rankEntries(entries: readonly Candidate[], options: TaskProfileOptions, query: string, matches?: ReadonlyMap<UserProfileEntry, SemanticMatch>): UserProfileEntry[] {
  const now = options.now ?? Date.now();
  const alternatives = new Map([...Map.groupBy(entries, row => row.fragment)]
    .map(([part, rows]) => [part, competition(rows, matches)] as const));
  const terms = topicalTerms(query);
  const interests = relevantInterests(entries.map(row => row.entry).filter(e => e.category === "interest" && !e.pinned),
    query, terms, now, matchesTerm, matches);
  const coding = options.domain === "domain:open_source" ||
    /代码|编程|脚本|实现|修复|调试|开发|编译|重构|函数|算法示例|单元测试|返回(?:值|空|索引|下标)|\b(?:code|coding|function|snippet|implement(?:ation)?|programming|unit test|debug|refactor|python|rust|typescript)\b/i.test(query) ||
    (/查找|排序|遍历|递归|搜索树|链表|数组|队列|哈希表|正则|算法|\b(?:binary search|sort|recursion)\b/i.test(query) &&
      /例子|范例|示例|示范|样例|返回|空值|边界条件|\b(?:example|sample|return|none|null)\b/i.test(query));
  const applicable: Array<Candidate & { rank: number; score: number }> = [];
  for (const row of entries) {
    const { entry, condition } = row;
    const inDomain = isDomainScope(entry.scope);
    const match = matches?.get(entry);
    if (row.checkAudience && !match?.audienceConfirmed) continue;
    if (row.checkModifier && !match?.sameProduct) continue;
    const relevant = match && match.similarity >= 0.58 && match.margin >= 0.09;
    const lesson = isLesson(entry.key);
    const routine = !!row.property || !!condition || entry.key.startsWith("routine_");
    if (row.match === "possible") {
      if (!match || !matches || !condition) continue;
      // A shared hobby can be a weak topical match. Require agreement of
      // the raw activity and the cross-language task comparison.
      if (row.request?.participating && Math.min(match.rawSimilarity ?? 0, match.equivalentTask?.score ?? 0) < 0.70) continue;
      const alternative = alternatives.get(row.fragment)!;
      // Descriptors with different instructions for the same activity are
      // complementary evidence, not competing nearest neighbours.
      const other = alternative(condition.teaching ? "teaching" : "task", match);
      const lead = match.similarity - Math.max(0, other ?? 0);
      if (condition.teaching) {
        if (match.subjectMargin !== undefined) {
          const direct = match.subjectMargin >= 0.09 && match.margin >= 0.21 &&
            (match.similarity >= 0.65 && lead >= 0.05 || match.similarity >= 0.58 && lead >= 0.09 ||
             match.similarity >= 0.50 && lead >= 0.14);
          const second = match.classification;
          // For a named teaching audience compare the subject with a
          // generic discipline too, even when no competing subject exists.
          const corroborated = second && second.score - Math.max(0, alternative("classification", match) ?? 0) >= 0.04 &&
            match.similarity >= 0.38 && lead >= -0.06 &&
            (second.disciplineMargin === undefined ? second.score >= 0.84 && second.margin >= 0.34 && match.margin >= 0.10 :
              second.disciplineMargin >= 0.025 && second.margin >= 0.20 && match.margin >= 0.06 && match.subjectMargin >= -0.08);
          if (!direct && !corroborated) continue;
        } else if (!(relevant && lead >= 0.07) &&
            !(match.similarity >= 0.50 && match.margin >= 0.20 && lead >= 0.10)) continue;
      } else {
        const product = match.sameProduct && match.similarity >= 0.46 && match.margin >= 0.11 && lead >= 0.05;
        if (match.differentProduct || (!product && match.taskEvidence && match.taskEvidence.lead < -0.025)) continue;
        if (match.sourceSimilarity !== undefined && match.rawSimilarity !== undefined &&
            match.sourceSimilarity >= 0.63 && match.sourceSimilarity > match.rawSimilarity + 0.03) continue;
        const strong = match.similarity >= 0.72 && match.margin >= 0.18 && lead >= 0.07;
        // A singleton has no measured lead. It must pass the absolute test.
        const distinct = other === undefined || match.equivalentTask
          ? match.margin >= 0.21 && (match.similarity >= 0.58 ||
            !match.equivalentTask && match.similarity >= 0.54 && (match.rawSimilarity ?? 0) >= 0.67) && lead >= 0.10
          : match.margin >= 0.19 && (match.similarity >= 0.53 && lead >= 0.10 || match.similarity >= 0.48 && lead >= 0.18);
        const equivalent = match.equivalentTask;
        const translated = equivalent && equivalent.score >= 0.59 && equivalent.margin >= 0.10 &&
          equivalent.score - Math.max(0, alternative("equivalent", match) ?? 0) >= 0.075 &&
          match.similarity >= 0.49 && match.margin >= 0.13 && (match.rawSimilarity ?? 0) >= 0.56 && lead >= 0.04;
        const action = match.taskEvidence;
        const supported = action && action.lead >= 0.03 && action.score >= 0.65 && action.margin >= 0.11 &&
          (match.rawSimilarity === undefined ? action.lead >= 0.05 && match.similarity >= 0.51 : match.rawSimilarity >= 0.61) &&
          match.similarity >= 0.46 && match.margin >= 0.09 && lead >= 0.075;
        if (!(strong || distinct || translated || supported || product) ||
            !condition.operation && /翻译|原样|逐字|(?:查找|搜索|摘录).{0,24}(?:资料|文件|原文)|\b(?:translate|verbatim|transcribe|find)\b/iu.test(row.fragment ?? query)) continue;
      }
    }
    let rank = 0;
    if (entry.pinned) rank = 10;
    else if (entry.category === "constraint") rank = 9;
    else if (lesson) rank = 8;
    else if (routine) rank = 7;
    else if (entry.category === "terminology") {
      const pair = extractAliasPair(entry);
      if (!pair || !(matchesTerm(query, pair.from) || matchesTerm(query, pair.to))) continue;
      rank = 8;
    } else if (entry.category === "interest") {
      const priority = interests.get(entry);
      if (!priority) continue;
      rank = priority;
    } else if (entry.category === "workflow") {
      const overlap = [...topicalTerms(entry.value)].filter(token => terms.has(token));
      const matched = overlap.length >= 2 || overlap.some(t => /^[a-z0-9]/.test(t) || entry.value.trim() === t || query === t);
      if (!matched && !relevant && !inDomain) continue;
      rank = matched ? 7 : relevant ? 6 : 4;
    } else if (entry.category === "coding_style") {
      if (!coding && !inDomain) continue;
      rank = 6;
    } else if (entry.category === "communication") {
      if (entry.key === "chat_tone" && !options.small_talk && options.domain !== "domain:casual_chat") continue;
      rank = inDomain ? 6 : 5;
    } else if (entry.category === "domain_context") rank = 4;
    applicable.push({ ...row, rank, score: computeEntrySalience(entry, now) +
      (match ? Math.max(-0.15, Math.min(0.3, match.margin)) : 0) });
  }
  const ranked = consistent(applicable, options);
  ranked.sort((a, b) => b.rank - a.rank ||
    Number(b.entry.origin === "explicit") - Number(a.entry.origin === "explicit") ||
    Number(b.entry.scope === options.domain) - Number(a.entry.scope === options.domain) ||
    b.score - a.score || b.entry.updated_at.localeCompare(a.entry.updated_at));
  const chosen = new Map<string, UserProfileEntry>();
  const seen = new Set<string>();
  // Diversify only optional candidates of the same priority. Two instructions
  // sharing a trigger (e.g. examples and analogies) can both be useful.
  const picked: typeof ranked = [];
  if (matches?.size) {
    const remaining = ranked.slice(0, 32);
    const categories = new Set<string>();
    while (remaining.length) {
      const first = remaining[0]!;
      let best = 0;
      let bestScore = -Infinity;
      for (const [i, row] of remaining.entries()) {
        if (row.rank !== first.rank || row.entry.origin !== first.entry.origin || row.rank >= 8 ||
            (row.entry.scope === options.domain) !== (first.entry.scope === options.domain)) break;
        const vector = matches.get(row.entry)?.vector;
        let redundancy = 0;
        if (vector) for (const prev of picked) {
          if (prev.entry.category !== row.entry.category) continue;
          const other = matches.get(prev.entry)?.vector;
          if (other) redundancy = Math.max(redundancy, similarity(vector, other));
        }
        const value = row.score - 0.22 * redundancy + (categories.has(row.entry.category) ? 0 : 0.12);
        if (value > bestScore) { bestScore = value; best = i; }
      }
      const next = remaining.splice(best, 1)[0]!;
      picked.push(next);
      categories.add(next.entry.category);
    }
    picked.push(...ranked.slice(32));
  }
  for (const { entry } of picked.length ? picked : ranked) {
    const key = `${entry.category}/${entry.key}`;
    const text = preferenceText(entry).toLowerCase().replace(/[。.!！]+$/, "");
    if (entry.key === "behavior_examples" && ranked.some(other => other.entry !== entry && EXAMPLE.test(preferenceText(other.entry)))) continue;
    if (entry.key === "behavior_takeaway" && ranked.some(other => other.entry !== entry && /先(?:给出?|说|讲)结论|结论先行/.test(preferenceText(other.entry)))) continue;
    if (chosen.has(key) || seen.has(text)) continue;
    chosen.set(key, entry);
    seen.add(text);
  }
  return [...chosen.values()];
}

/** An optional analogy source is a task hint, never a new user preference.
 * Require two independent observations and an applicable teaching instruction.
 * No raw observation, topic list, path, source excerpt or inferred proficiency leaves this process. */
export function exampleContextHint(
  entries: readonly UserProfileEntry[], options: TaskProfileOptions, selected: readonly UserProfileEntry[],
): string | undefined {
  const { query, scopes, domain, user_id } = options;
  if (!options.allowTaskContext || !domain || !scopes.includes("global") || !scopes.includes(domain) ||
      options.small_talk || declinesTaskProfile(query) || NO_EXAMPLE.test(query) || NO_ANALOGY.test(query) || !explains(query)) return;
  // The user's chosen analogy or prior explicit background always takes precedence.
  if (/(?:(?<!应)用|拿|结合|以|换成|从)[^，。；：,;:]{1,22}(?:类比|举例|比喻|例子|为例|打比方|角度)|(?:别|不要|不用|不考虑|忽略).{0,10}(?:背景|资料|兴趣|历史)|零基础|没基础|新手|小白|儿童|小学生?|初中生|初学|\b(?:beginner|using|without prior)\b/i.test(query)) return;
  if (selected.some(e => e.category === "domain_context" || e.category === "interest" || exampleTopic(e.value) ||
      /(?:不要|别|避免|不用|不主动).{0,8}(?:类比|比喻|例子|举例|打比方)|(?:用|拿|结合|以).{1,16}(?:为例|来举例|来类比)/.test(e.value))) return;
  if (!selected.some(e => e.category === "communication" && ANALOGY.test(e.value)) &&
      !ANALOGY.test(query)) return;
  const trusted = entries.filter(e => e.user_id === user_id && e.status === "active" && !e.rejected_at && e.visibility === "owner-private" &&
    scopes.includes(e.scope) && (e.scope === "global" || e.scope === domain) &&
    e.category === "interest" && isProfileObservation(e) && isCurrentInterest(e, options.now ?? Date.now()));
  const knowledge = trusted.find(e => e.key === "primary_domains" && e.evidence.source_session_id === "knowledge_synthesis");
  const discussion = trusted.find(e => e.key === "dialogue_focus" && e.evidence.source_session_id === "conversation_synthesis");
  if (!knowledge || !discussion) return;
  const topic = corroboratedTopic(knowledge.value, discussion.value, domain, query);
  if (!topic) return;
  const examples = topic.examples ? "（如" + topic.examples + "）" : "";
  const worked = QUANTITATIVE_TOPIC.test(query) && selected.some(e => EXAMPLE.test(preferenceText(e)))
    ? "另给一个简短算例，代入原式核对结果。" : "";
  return "这次讲解优先从" + topic.label + "中选一个场景" + examples +
    "做类比。点明两者的对应关系和类比的局限。" + worked +
    "若关联牵强就放弃这个类比，不推断用户水平。";
}

/** 外部 Agent 只需可直接使用的偏好，不带来源会话、用户原话摘录或完整导出模板。 */
export function formatTaskBrief(entries: readonly UserProfileEntry[], budget: number, exampleHint?: string, labels?: Record<string, string>): { text: string; truncated: boolean } {
  const header = "# 用户画像";
  let text = header;
  let truncated = false;
  for (const entry of entries) {
    const scope = isDomainScope(entry.scope) && !generalAnalogy(entry) ? `[${labels?.[entry.scope] ?? getDomainShortLabel(entry.scope)}] ` : "";
    const line = `\n- ${scope}${preferenceText(entry)}`;
    if (text.length + line.length <= budget) text += line;
    else truncated = true;
  }
  if (exampleHint && !truncated && text !== header) {
    const line = "\n\n" + exampleHint;
    if (text.length + line.length <= budget) text += line;
    else truncated = true;
  }
  return { text: text === header ? "" : text, truncated };
}
