import { behaviorSuggestions, excludedFeedback, observeStyle, repeatsPriorChoice } from "./behavior.ts";
import type { UserProfileCategory } from "@savalet/contracts";
import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import {
  classifyScenarioDomain,
  getDomainLabel,
  isExplicitGlobalDirective,
} from "./domains.ts";
import { computeCompoundedConfidence, EXCLUSIVE_DIMENSIONS, normalizeProfileKey } from "./lifecycle.ts";
import { parseLesson, projectStatement } from "./lessons.ts";
import { parseExplanationCorrection, parseRoutine } from "./experiences.ts";
import { collectInterests, declaredInterests } from "./interest-observations.ts";
import { parseExamplePreference, parseInterestStatement, safeSubject } from "./interests.ts";
import { activityChoices } from "./activity-choices.ts";
import { completeRoutine, routineStatements, safeRoutineSource, statedRoutines } from "./preference-statements.ts";
import { safeExternalStatement } from "./external-statement.ts";
import { currentConversations, lacksAgency } from "./preference-frame.ts";
import { repeatedSequences } from "./ordered-methods.ts";
import { former, isTemporaryPreference, productRequirement, reportedSpeech,
  retractsChoice, temporaryChoice, withdraws } from "./preference-evidence.ts";
export { isTemporaryPreference };

interface PreferenceRule {
  dimension: string;
  category: UserProfileCategory;
  key: string;
  statement: string;
  patterns: readonly RegExp[];
  /** 是否属于高权重纠偏/偏好信号（即使没写“以后请...”也能可靠捕获）。 */
  highSignal?: boolean;
  /** 若偏好天然属于某一固定细分领域（如审美、工程性能、闲聊口吻），可直接指定。 */
  fixedScope?: string;
}

/**
 * 规范化偏好与追问纠偏规则表：
 * 覆盖显式声明 + 真实对话中让 AI 调整回答方式的自然口语反馈（如“太学术了通俗点”“先说思路别列公式”“直接给代码”“精简点”），
 * 并按上下文主题智能归入对应细分领域或全局通用。
 */
const PREFERENCE_RULES: readonly PreferenceRule[] = [
  {
    dimension: "conclusion_first",
    category: "communication",
    key: "response_structure",
    statement: "",
    patterns: [
      /(先给出?结论|先结论|先说结论|结论先行)/,
    ],
    highSignal: true,
  },
  {
    dimension: "structured_format",
    category: "communication",
    key: "response_structure",
    statement: "", // Keep the requested format and its condition verbatim.
    patterns: [
      /(用表格|列个表|列表呈现|分点(?:说|列|说明|回答|讲)|条理清晰|清晰明了|分门别类|结构化(?:输出|整理|总结))/,
      /(先给结果|先给方案|先总结再展开)/,
    ],
    highSignal: true,
  },
  {
    dimension: "concise",
    category: "communication",
    key: "response_conciseness",
    statement: "直接说重点，少铺垫",
    patterns: [
      /(简洁|精简|简明|简短|再短点|少废话|别啰嗦|太啰嗦|直白|不要太长|别写太长|太长了|不要长篇大论|言简意赅|紧凑一点|别铺垫)/,
    ],
    highSignal: true,
  },
  {
    dimension: "accessible_plain",
    category: "communication",
    key: "explanation_style",
    statement: "讲新概念时先用通俗的话解释",
    patterns: [
      /(通俗(?:一点|点|些|易懂)?|说人话|别太学术|太学术|太抽象|太晦涩|接地气|直观(?:一点|点|些)|白话(?:一点|讲)|好懂(?:一点|些)|浅显(?:一点|些))/,
    ],
    highSignal: true,
  },
  {
    dimension: "intuition_before_formula",
    category: "communication",
    key: "explanation_style",
    statement: "",
    patterns: [
      /(别(?:上来就)?列公式|不要(?:上来就)?列公式|不用(?:写|列)公式|少写公式|先(?:说|讲)思路|先讲原理|思路为主|别堆公式)/,
    ],
    highSignal: true,
  },
  {
    dimension: "rigorous_math",
    category: "communication",
    key: "explanation_style",
    statement: "需要推导时写出完整过程",
    patterns: [
      /(严格(?:的)?数学推导|完整公式推导|多写(?:点)?公式|给出数学证明|按数学推导来|偏爱数学公式)/,
    ],
    highSignal: true,
  },
  {
    dimension: "example_driven",
    category: "communication",
    key: "explanation_style",
    statement: "",
    patterns: [
      /(?:顺便|最好|优先|直接|多)(?:举个?例子|给个?(?:例子|案例|示例|代码)|结合(?:案例|实例|例子)|附(?:上)?代码)|(?:举个?(?:具体|通俗)?例子(?:说明|讲)|给个?(?:具体|简单)?(?:示例|代码例子))/,
    ],
    highSignal: true,
  },
  {
    dimension: "deep_evidence",
    category: "communication",
    key: "response_depth",
    statement: "说明细节时，说清原理和依据",
    patterns: [
      /(底层原理|详细推导|严谨|展开讲|讲细一点|深入(?:一点|讲)|结合(?:源码|代码|原文)|给出完整(?:代码|步骤)|带引用|可验证)/,
    ],
  },
  {
    dimension: "casual_tone",
    category: "communication",
    key: "chat_tone",
    statement: "",
    patterns: [
      /(轻松(?:一点|些)|自然(?:一点|些)|像朋友|别太正式|别太机械|机器腔|不用太客气|口语(?:化|一点)|闲聊时)/,
    ],
    highSignal: true,
    fixedScope: "domain:casual_chat",
  },
  {
    dimension: "formal_tone",
    category: "communication",
    key: "chat_tone",
    statement: "用正式的书面语",
    patterns: [
      /(正式(?:一点|些)|书面语(?:一点|表达)?|保持(?:正式|严谨)语气|用学术严谨口吻)/,
    ],
    highSignal: true,
  },
  {
    dimension: "lang_dual", category: "communication", key: "language_preference",
    statement: "用中英文双语回答", patterns: [/中英(?:文)?双(?:语|版)|中英对照|双语(?:回答|输出)/], highSignal: true,
  },
  {
    dimension: "avoid_en", category: "communication", key: "language_preference",
    statement: "不要用英文回答", patterns: [/(?:不要|别|避免|不再|不用)(?:再)?(?:使?用)?英[文语]/], highSignal: true,
  },
  {
    dimension: "avoid_zh", category: "communication", key: "language_preference",
    statement: "不要用中文回答", patterns: [/(?:不要|别|避免|不再|不用)(?:再)?(?:使?用)?中文/], highSignal: true,
  },
  {
    dimension: "avoid_conclusion_first", category: "communication", key: "response_structure",
    statement: "不要先给结论", patterns: [/(?:不要|别|避免|不再|不用)(?:再)?先(?:给出?|说|讲)结论/], highSignal: true,
  },
  {
    dimension: "lang_zh",
    category: "communication",
    key: "language_preference",
    statement: "用中文回答",
    patterns: [/(用中文(?:回答|回复|解释|写)|中文为主|默认中文)/],
    highSignal: true,
  },
  {
    dimension: "lang_en",
    category: "communication",
    key: "language_preference",
    statement: "用英文回答",
    patterns: [/(用英文(?:回答|回复|写)|英文输出|reply in english|answer in english)/i],
    highSignal: true,
  },
];

function exclusiveGroup(dimension: string | undefined) {
  return dimension && EXCLUSIVE_DIMENSIONS.find(spec => spec.poles.includes(dimension))?.group;
}

// A speaker can address a continuing request to the assistant. Parse
// the recipient separately: a subject after "回答" instead belongs to a
// scoped routine. Do not turn unrelated objects into global styles.
const replyLead = /^(?:(?:我(?:希望|需要)你?|请你?|麻烦你?)?(?:以后|今后|往后|从现在起|每次)[，, ]*(?:请你?|你)?|我(?:更|比较)?(?:偏好|喜欢|希望)(?:你的?)?)(?:给我)?(?:(回答|回复|答复|解答)(?:我的问题|我|问题)?(?:的时候|时)?[，, ]*)?/u;
const enLead = /^(?:from now on,? |going forward,? |(?:please )?always |I (?:prefer|like) )/i;
const speaking = /^(?:跟我|对我)?(?:寒暄|客套话?|打招呼|问候|问我好|夸我|道歉|恭维我|绕弯子?|废话|啰嗦|开门见山|直截了当|直奔主题|进入主题|[讲说]重点)$/u;
const phrasing = /^(?:写得?|说得?|讲得?|保持)?(?:太|更)?(?:简短|精简|简明|简洁|短|长|通俗|口语化|自然|正式|直白|有条理|能短就短)(?:一?点|一些|些|点儿|为主)?$/u;
const format = /^(?:用|使用|分|按|控制在|不超过|限制在|保持)?(?:[中英]文|表格|分?点|列表|[一二三四五六七八九十百两\d]+[行字句段条])(?:为主|以内|内|左右)?$/u;
const followUp = /^(?:.{0,6}等我(?:再)?(?:追问|问|要求|需要)(?:时|后)?(?:再(?:说|讲|展开|解释|补充))?|我(?:追问|问)(?:时|了)?再(?:说|讲|展开|解释|补充))$/u;
const pointedReply = /^(?:以后|今后|每次)(?:请你?|你)?(?:解答|回答|回复)(?:你|我)?(?:刚才|刚刚|上面|前面|之前)?[这那](?:一?[个道条])(?:问题|题|提问|咨询|消息)/u;
function replyClause(part: string, addressed: boolean) {
  const action = part.replace(/^(?:请|都|尽量|最好|一律|默认|开头|结尾|然后|但|也|不必|不用|不需要|不要|别|再|少|直接|先|只|反复){0,6}/u, "")
    .replace(/(?:吧|就好|就行|即可|了)$/u, "");
  if (speaking.test(action)) return addressed || part !== action;
  if (!addressed || !action || action.length > 28) return false;
  if (/(?:别|不用|不要|不必|不需要)/.test(part.slice(0, -action.length)) &&
      /^(?:说|写|讲|问|猜|编|夸|劝|重复|反问|假设|举例|整页|替我|瞎|乱|加|用)[\p{Script=Han}]{1,8}$/u.test(action)) return true;
  return phrasing.test(action) || format.test(action) ||
    /^(?:给|用|讲|说|列|分|写|附|加|问|标|说明|举|复述|重复|解释|提供|陈述|段落|每段|每句).*(?:结论|原因|理由|依据|步骤|数字|条件|事实|例子|建议|问题|原话|地方|行|解释|概括|回答|说明|总结)$/u.test(action);
}

// The only content we retain is the validated choice itself. In particular,
// matching "the point" never adds a requirement to explain why or how.
export function standingReply(raw: string): ProgrammaticCandidate | undefined {
  if (raw.length > 140) return;
  const line = raw.trim().replace(/[。！!.]+$/u, "");
  const zh = replyLead.exec(line);
  const lead = zh ?? enLead.exec(line);
  if (!lead || /[。；;.!！?？：:]|因为|方便我|这样我|如果|这[个样种]|刚才|可能|别人|朋友|功能|界面|执行|修改|配置|提交|安全|规则|\b(?:if|because|when|script|prompt|policy|run)\b/i.test(line) ||
      !safeExternalStatement(raw) || productRequirement(line) || retractsChoice(line) || temporaryChoice.test(line) || former.test(line)) return;
  const method = line.slice(lead[0].length);
  if (!safeRoutineSource(method.replace(/我的(?=问题|提问|原话)/g, ""))) return;
  if (zh) {
    const clauses = method.split(/[，,]\s*/);
    if (clauses.length > 3 || !clauses.every((s, i) => replyClause(s, !!zh[1]) || i > 0 && followUp.test(s))) return;
  } else {
    if (!/^(?:please )?(?:(?:keep|make|give me|use) )?(?:(?:your|the) )?(?:(?:brief|concise|short|long|plain|direct|formal|casual) )?(?:answers?|responses?|replies|reply)\b|\bin your (?:answers|replies|responses)$/i.test(method) ||
        !/\b(?:brief|concise|short|long|bullets?|greetings?|headings?|points?|paragraphs?|lines?|words?|sentences?|first|repeat|direct|plain|formal|casual)\b/i.test(method) ||
        /,|\b(?:about|regarding|for|from|by|to|with respect to|and|then|which|who|are|were|was|his|her|their|our|my)\b/i.test(method)) return;
  }
  const match = PREFERENCE_RULES.find(rule => matchesPreferenceRule(rule, method) &&
    (rule.dimension.startsWith("avoid_") || !/(?:别|不用|不要|不必|不需要)[^，,]*$/u.test(method.slice(0, method.search(rule.patterns[0]!)))));
  const language = /^(?:请|都|默认|一律|尽量)*(?:使?用)?([中英])文(?:为主)?$/u.exec(method);
  const dimension = language ? language[1] === "中" ? "lang_zh" : "lang_en" : match?.dimension;
  const key = language ? "language_preference" : match?.key ??
    (/语气|敬语|寒暄|问候|客套|\b(?:greetings?|formal|casual)\b/i.test(method) ? "chat_tone" :
      /[长短]|[行字句段](?:以内|内|左右)|\b(?:short|long|brief|concise|words?|sentences?|lines?)\b/i.test(method) ? "response_conciseness" :
      /步骤|结论|分点|表格|\b(?:bullets?|headings?|points?|first)\b/i.test(method) ? "response_structure" : "communication_style");
  return {
    scope: "global", category: "communication", key,
    value: line + (zh ? "。" : "."), confidence: 0.78, excerpt: "本人明确表达的偏好",
    source_session_id: "dialogue_extraction", meta: { dimension: dimension ?? key },
  };
}

function matchesPreferenceRule(rule: PreferenceRule, sentence: string): boolean {
  if (!rule.patterns.some(re => re.test(sentence))) return false;
  if (rule.dimension === "concise" && /(?:界面|布局|设计|排版|画面|菜单|代码|图标).{0,8}(?:简洁|精简|简明|简短|紧凑)|(?:简洁|精简|简明|简短|紧凑).{0,6}(?:界面|布局|设计|代码)/.test(sentence) &&
      !/(?:回答|回复|表达|解释|描述|内容).{0,6}(?:简洁|精简|简明|简短)/.test(sentence)) return false;
  // 对带具体行为的否定句不做正向归纳。
  if (rule.dimension === "conclusion_first" && /(?:别|不要|不用|不必|不需要|避免|不再)(?:再)?先(?:给出?|讲|说)?结论|不希望|不一定|不是|没说/.test(sentence)) return false;
  if (rule.dimension === "lang_en" && /(?:别|不要|不用|避免|不再)(?:再)?(?:使?用)?英[文语]/.test(sentence)) return false;
  if (rule.dimension === "lang_zh" && /(?:别|不要|不用|避免|不再)(?:再)?(?:使?用)?中文/.test(sentence)) return false;
  if (rule.dimension === "structured_format" && /(?:不要|不用|别|避免).*表格/.test(sentence)) return false;
  return true;
}

// Keep the user's wording for open-ended choices. A mention of a tool, visual
// style or engineering technique is not a request to adopt a bundle of defaults.
function* rulesFor(sentence: string): Generator<PreferenceRule> {
  if (pointedReply.test(sentence)) return;
  for (const rule of PREFERENCE_RULES) {
    if (!matchesPreferenceRule(rule, sentence)) continue;
    if (rule.statement) yield rule;
    else {
      const clause = sentence.split(/[，,]/u).filter(part => rule.patterns.some(re => re.test(part))).join("，");
      if (clause && clause.length <= 120) yield { ...rule, statement: clause.trim() };
    }
  }
  const choice = /(?:以后|今后|总是|默认|习惯|优先|尽量|希望|喜欢|偏好|统一|请用|我要|别再|不要|禁止|严禁|未经确认)/;
  const programming = /(?:代码|编程|脚本|编译|开发语言|编写程序|单元测试|重构|写函数|函数式|\b(?:rust|typescript|javascript|python|golang|java|kotlin|scala|swift|ruby|php|lua|dart|julia|haskell|elixir|csharp|cpp)\b)/i;
  for (const clause of sentence.split(/[，,]/u)) {
    const statement = clause.trim();
    if (!statement || statement.length > 160) continue;
    const direct = choice.test(statement) || (/^(?:以后|今后|每次)/.test(sentence) && /请|保持|优先|采用|使用/.test(statement));
    const rule = (key: string, category: UserProfileCategory, scope?: string): PreferenceRule =>
      ({ dimension: key, category, key, statement, patterns: [], highSignal: true, fixedScope: scope });
    if (/(?:禁止|严禁|不要|不能|未经确认不)(?:擅自|直接)?(?:删|修改文件|写入|覆盖)/.test(statement)) {
      yield rule("hard_constraints", "constraint");
    } else if (/(?:减少\s*llm|少调(?:用)?\s*(?:模型|llm)|别(?:频繁)?调模型|节省\s*token|性能优先|不要卡顿|避免卡顿|避免闪烁|别掉帧)/i.test(statement)) {
      yield rule("engineering_constraints", "constraint", "domain:open_source");
    } else if ((direct || /^(?:请)?(?:将|把).{1,24}(?:收进|移到|放到|挪到|放在|移至|改成)/.test(statement)) &&
        /界面|菜单|按钮|配色|面板|圆角|布局|动效|控件|交互设计/.test(statement)) {
      yield rule("visual_design_taste", "workflow", "domain:design_ui");
    } else if (direct && programming.test(statement) && !/(?:不要|别|避免|不再|不喜欢).{0,6}用/.test(statement)) {
      const language = /(?:示例|代码|编程|脚本)?(?:优先|默认|统一|尽量|习惯|都)?(?:使?用|选)\s*[a-z][a-z0-9+#.-]*|[a-z][a-z0-9+#.-]*\s*(?:优先|为主)/i.test(statement);
      yield rule(language ? "preferred_languages" : "coding_conventions", "coding_style", "domain:open_source");
    }
  }
}

// Repeated subjects are observations, never assumed interests. Count independent
// user sessions, not repeated assistant phrases, evidence titles or tool output.
export function discussionSubjects(text: string): string[] {
  const topics = new Set<string>();
  if (text.length > 320 || /[<>{}\x60]|(?:密码|密钥|令牌|手机号|身份证|(?:他|她|客户|同事|朋友)说)/.test(text)) return [];
  const interest = parseInterestStatement(text);
  const add = (s: string) => {
    const label = s.trim().replace(/(?:方面|这个话题|相关知识)$/, "");
    if (label.length <= 24 && safeSubject(label) && !/^(?:这|那|它|一个|一些|这些|我的|之前|刚才|关于|目前|最近|有关|更多|其他|其它|用户|问题|事情|方法|例子|内容|方案|资料|项目|工作|文章|文件|代码|数据|系统|功能|模型|原因|结果|答案|区别|原理|定义|介绍|东西|这个)/.test(label)) topics.add(label);
  };
  if (interest) {
    const label = interest.value.match(/(?:关注|感兴趣的方向是)[：:]?\s*([^。]+)/u)?.[1];
    if (label) add(label);
  }
  for (const match of text.matchAll(/(?:^|[，。！？\s])(?:请|可以|能不能|再|帮我|给我|想)?(?:了解|讨论|聊聊|讲讲|介绍|解释|学习|什么是|关于|如何学习|怎么学)(?:一下|下)?\s*([^，。？！、；,.?!]{2,24})(?=[，。？！、；,.?!]|$)/gu)) add(match[1]!);
  for (const match of text.matchAll(/(?:^|[，。！？\s])([\p{L}\p{N}+#]{2,18}?)(?:是什么|有什么|有哪些|怎么|如何|的原理|的区别|中有哪些)/gu)) add(match[1]!);
  return [...topics];
}

/** 判断句子是否为普通事实/知识提问而非长期偏好声明，避免把原始问题误存为画像。 */
export function isInterrogativeQuestion(sentence: string): boolean {
  const s = sentence.trim();
  if (s.length === 0) return true;
  if (/[？?]$/.test(s)) return true;
  const hasExplicitDirective =
    /^(以后|今后|之后|从现在起|平时|我(?:比较)?(?:习惯|偏好|喜欢|希望)|请(?:以后|今后|始终|总是|优先|直接|先|不要)|(?:回答|讲解|解释|说得)(?:太|再|稍微)?(?:长|短|学术|通俗|精简|简洁|直观)|(?:别|不要|不用)(?:一上来|上来就|这么|写|列|用))/.test(
      s,
    );
  if (hasExplicitDirective) return false;
  if (
    /(有哪些|有什么|是什么|怎么|如何|为什么|能否|可不可以|是否|帮我(?:查|找|总结|对比|分析|解释|写)|介绍一下)/.test(
      s,
    )
  ) {
    return true;
  }
  return false;
}

/** 识别用户在 AI 回复后的自然追问纠偏语句（如“太学术了通俗点”“换个讲法”“直接给代码”）。 */
export function isFollowUpStyleAdjustment(sentence: string): boolean {
  const s = sentence.trim();
  if (s.length < 3 || s.length > 220) return false;
  return /(太(?:长|短|学术|抽象|复杂|啰嗦|花哨|廉价|生硬|正式)|不够(?:通俗|简洁|直观|清晰|具体|流畅)|换(?:个|种)(?:方式|讲法|角度|风格)|调整(?:一下)?(?:回答|风格|语气|方式)|(?:按|照)(?:这种|这个)(?:风格|方式)|(?:通俗|精简|简洁|直观|白话|详细|深入|轻松|自然)(?:一点|点|些)|别(?:一上来|上来就|太|这么|写|列)|不要(?:一上来|上来就|太|这么|写|列|用)|不用(?:列|写)公式|先(?:给结论|说思路|讲思路|讲重点)|直接给(?:代码|结论|例子|步骤)|说人话|举个?例子)/.test(
    s,
  );
}

const ALIAS_STOP_LEFT = new Set([
  "我", "你", "他", "她", "它", "这", "那", "这个", "那个", "什么", "哪个", "以后", "今后",
  "平时", "一般", "默认", "这里", "上面", "下面", "其实", "就是", "以及", "或者", "如果",
  "the", "this", "that", "it", "i", "we", "you", "they",
]);

function isValidAliasPair(fromRaw: string, toRaw: string): { from: string; to: string } | null {
  const from = fromRaw.replace(/^[「《"'`(\s]+|[」》"'`)\s]+$/g, "").trim();
  const to = toRaw.replace(/^[「《"'`(\s]+|[」》"'`)\s]+$/g, "").trim();
  if (from.length < 2 || from.length > 24 || to.length < 2 || to.length > 64) return null;
  if (from.toLowerCase() === to.toLowerCase()) return null;
  if (ALIAS_STOP_LEFT.has(from.toLowerCase())) return null;
  // 排除纯数字等式（如 X = 10）或疑问句残留
  if (/^\d+(?:\.\d+)?$/.test(to) || /[?？]/.test(from) || /[?？]/.test(to)) return null;
  if (!/[A-Za-z\u4e00-\u9fff]/.test(from) || !/[A-Za-z\u4e00-\u9fff]/.test(to)) return null;
  return { from, to };
}

/**
 * 零模型提取个人术语与简称映射（Hermes 词汇表学习）：
 * 捕获用户主动说明的简称和别名。
 */
export function extractTerminologyCandidates(
  text: string,
  sourceSessionId = "dialogue_extraction",
): ProgrammaticCandidate[] {
  const sentences = splitCleanSentences(text).filter((s) => !isInterrogativeQuestion(s));
  if (sentences.length === 0) return [];

  const found = new Map<string, ProgrammaticCandidate>();

  const register = (fromRaw: string, toRaw: string, sentence: string) => {
    const pair = isValidAliasPair(fromRaw, toRaw);
    if (!pair) return;
    const slug = normalizeProfileKey(pair.from);
    if (!slug) return;
    const key = `term_${slug}`;
    if (found.has(key)) return;
    found.set(key, {
      scope: "global",
      category: "terminology",
      key,
      label: `${pair.from} → ${pair.to}`,
      value: `${pair.from} 指代 ${pair.to}`,
      confidence: 0.84,
      excerpt: sentence.slice(0, 240),
      source_session_id: sourceSessionId,
      meta: { alias_from: pair.from, alias_to: pair.to },
    });
  };

  const patCallAs =
    /(?:把|将)\s*[「《"'`]?([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff._/ -]{1,48}?)[」》"'`]?\s*(?:简称为|缩写为|叫做|叫作|简称|简写为|叫成|称为|记作|叫)\s*[「《"'`]?([A-Za-z0-9\u4e00-\u9fff_-]{2,24})[」》"'`]?(?=$|[\s，,。！!；;、）)])/gu;
  const patRefersTo =
    /(?:(?:以后|今后|平时|一般|这里|在我的习惯里)\s*)?[「《"'`]?([A-Za-z][A-Za-z0-9_-]{1,18}|[\u4e00-\u9fff]{2,6})[」》"'`]?\s*(?:指的是|指代|是指|就是指|代表|指|stands\s+for|means)\s*[「《"'`]?([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff._/ -]{1,48}?)[」》"'`]?(?=$|[\s，,。！!；;、）)])/giu;
  const patArrow =
    /(?:^|[\s，,；;（(])([A-Z][A-Za-z0-9_-]{1,16})\s*(?:->|→|=>|=|＝)\s*([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff._/ -]{2,48}?)(?=$|[\s，,。！!；;、）)])/gu;

  for (const sentence of sentences) {
    for (const m of sentence.matchAll(patCallAs)) {
      if (m[1] && m[2]) register(m[2], m[1], sentence);
    }
    for (const m of sentence.matchAll(patRefersTo)) {
      if (m[1] && m[2]) register(m[1], m[2], sentence);
    }
    for (const m of sentence.matchAll(patArrow)) {
      if (m[1] && m[2]) register(m[1], m[2], sentence);
    }
  }

  return [...found.values()].slice(0, 4);
}

/**
 * 零模型提取默认专业语境先验：
 * 捕获用户主动提供的背景和用词语境。
 */
export function extractDomainContextCandidates(
  text: string,
  sourceSessionId = "dialogue_extraction",
): ProgrammaticCandidate[] {
  const sentences = splitCleanSentences(text).filter((s) => !isInterrogativeQuestion(s));
  if (sentences.length === 0) return [];

  const patterns: readonly RegExp[] = [
    /(?:我(?:平时|一般|通常)?(?:说|提|聊)的)?(?:专业)?(?:名词|术语|概念|词汇?)(?:多数|大多数|大多|一般|通常|默认|主要)?(?:指向|偏向|属于|按|是|理解为)\s*([^。！!；;\n]{2,80})/,
    /(?:术语|名词|概念|专业语境|语境)默认(?:按|用|指向|理解为|采用|是)\s*([^。！!；;\n]{2,80})/,
    /默认(?:按|用|以|在)\s*([^。！!；;\n]{2,56}(?:领域|语境|背景|方向|学科|视角|专业))/,
    /(?:我的(?:专业|学科|技术)?背景(?:是|为)|我(?:主要)?从事|我是做)\s*([^。！!；;\n]{2,60})/,
  ];

  for (const sentence of sentences) {
    for (const re of patterns) {
      const m = re.exec(sentence);
      const captured = m?.[1]?.trim().replace(/[，,、]+$/u, "");
      if (!captured || captured.length < 2) continue;
      return [
        {
          scope: "global",
          category: "domain_context",
          key: "default_domain_context",
          label: "默认专业语境",
          value: `未特别说明时，专业术语与背景默认按「${captured}」理解，跳过基础科普。`,
          confidence: 0.84,
          excerpt: sentence.slice(0, 240),
          source_session_id: sourceSessionId,
        },
      ];
    }
  }
  return [];
}

/**
 * 轻量预筛：判断一段用户消息是否包含潜在偏好、术语简称、专业语境、风格调整或约束信号。
 * 既能跳过纯事实问答（0 LLM 调用），又能灵敏捕获自然追问纠偏、简称定义与默认语境声明。
 */
export function hasPotentialPreferenceCue(message: string, isFollowUp = false): boolean {
  const text = message.trim();
  if (text.length < 3) return false;
  if (parsePersonalStatement(text)) return true;
  if (isFollowUp && isFollowUpStyleAdjustment(text)) return true;
  if (
    /(以后|今后|之后|平时|记住|偏好|习惯|喜欢|希望你|请优先|先给结论|先结论|先说思路|不要(?:用|输出|给|让|把|直接|列)|不用(?:列|写)|避免|严禁|尽量|减少\s*llm|用中文|用英文|统一使用|优先使用|简洁|精简|通俗|说人话|太学术|太长了|换种讲法|调整.*回答|简称|简称为|缩写为|叫做|叫作|指代|指的是|默认.*(?:语境|领域|背景)|(?:名词|术语|概念).*(?:指向|偏向|默认|属于)|我的(?:专业|技术)背景|->|→)/i.test(
      text,
    )
  ) {
    return true;
  }
  return !rulesFor(text).next().done;
}

/** 一条完整且含义明确的自述可直接生成候选，省去额外的偏好模型调用。 */
export function parsePersonalStatement(text: string): ProgrammaticCandidate | null {
  if (pointedReply.test(text)) return null;
  const selfReport = parseLesson(text) ?? parseInterestStatement(text) ?? parseExamplePreference(text) ?? parseExplanationCorrection(text) ??
    (!/^(?:以后|平时)(?:闲聊|聊天)/.test(text) ? parseRoutine(text) : null);
  if (selfReport) return selfReport;
  // 限定明确的称呼请求，避免从自我介绍、提问或第三方姓名推断。
  const address = /^(?:请|希望你|我希望你)?(?:以后|今后|平时|从现在起)(?:请|可以|就|都)?(?:叫我|称呼我为?)\s*([\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z0-9_-]{0,19}?)(?:就好|就行|吧)?[。！!]*$/u.exec(text.trim());
  if (address?.[1] && !/(?:什么|怎么|如何|不要|不是|可以吗|的时候|帮我|起床|吃饭|开会|提醒|[吗呢]$)/.test(address[1])) {
    return {
      scope: "global", category: "communication", key: "preferred_address", label: "偏好称呼",
      value: `称呼我为${address[1]}`, excerpt: text.trim(), confidence: 0.85,
      source_session_id: "dialogue_extraction",
    };
  }
  const match = /^(?:以后|今后|平时)?(?:日常)?(?:闲聊|聊天)(?:时|的时候)?[，, ]*(?:请|希望你|语气)?(像朋友一样|像朋友|轻松|自然|口语化|别太正式|正式|用书面语)(?:一点|一些|点)?(?:就好|就行|吧)?[。！!]*$/u.exec(text.trim());
  if (!match) return null;
  const formal = match[1] === "正式" || match[1] === "用书面语";
  return {
    scope: "domain:casual_chat", category: "communication", key: "chat_tone",
    label: "闲聊口吻", value: text.trim(), confidence: 0.8, excerpt: text.trim(),
    source_session_id: "dialogue_extraction",
    meta: { dimension: formal ? "formal_tone" : "casual_tone" },
  };
}

// The old single-item API is also used for explicitly submitted MCP feedback.
// Keep that contract intact. In a conversation, one turn can supply several
// independent choices, each with its own activity, action and evidence.
export function personalStatements(text: string): ProgrammaticCandidate[] {
  if (reportedSpeech(text)) return [];
  const routines = statedRoutines(text);
  if (completeRoutine(text, routines)) return routines;
  const interests = declaredInterests(text);
  if (interests.length) return interests;
  if (retractsChoice(text) || former.test(text) || temporaryChoice.test(text) || productRequirement(text) || lacksAgency(text)) {
    return routines;
  }
  const single = parsePersonalStatement(text);
  if (single && routines.length < 2) return [single];
  if (excludedFeedback(text) || projectStatement(text)) return [];
  if (routineStatements(text, routines)) return routines;
  const choices = activityChoices(text).filter(c => c.explicit).map(c => c.item);
  return choices.length >= routines.length ? choices : routines;
}

// Keep short style corrections in the conversation where they were made.
// A request to produce a particular object has no lifetime outside that task.
export function standaloneAssignment(text: string): boolean {
  if (productRequirement(text) || pointedReply.test(text)) return true;
  if (/以后|今后|往后|平时|每次|一律|我(?:一般|通常|喜[欢爱]|更喜欢|习惯|偏好|不喜欢)|\b(?:always|prefer|usually|from now on)\b/i.test(text)) return false;
  return /^(?:请你?|麻烦你?|能否|可以|帮忙|给我|帮我|替我|为我|我需要你?|我想让你)(?:帮我|给我|你)?(?:先|把|将|用|写|做|修改?|加|补|列|提供|生成|排|画|设计|整理|翻译|总结|回答|实现|制作|调整|换)|^(?:please |can you |could you |i want you to |help me )(?:add|write|generate|draft|show|create|fix|change|use|make|design|build|summarize|translate|edit)\b/i.test(text.trim());
}

function splitCleanSentences(text: string): string[] {
  return text
    .split(/[\r\n。！!；;]+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 3 && s.length <= 260);
}

function resolvePreferenceScope(
  rule: PreferenceRule | null,
  sentence: string,
  contextText: string,
): string {
  if (isExplicitGlobalDirective(sentence)) return "global";
  if (rule?.fixedScope) return rule.fixedScope;
  // 先看当前句 + 上下文（如上一轮问的 CP-SAT / 开源代码 / 日常闲聊）
  const classified = classifyScenarioDomain(sentence, contextText);
  return classified;
}

/**
 * 单轮对话的程序化隐式偏好与追问调整提炼（0 LLM 调用）：
 * 结合最近会话上下文自动判定生效领域（如刚刚讨论 CP-SAT 后要求“通俗一点、别列公式” -> `domain:math_modeling`）。
 */
export function extractCanonicalDialogueDrafts(
  conversation: string,
  contextText = "",
  isFollowUp = false,
  options: { allowFreeform?: boolean } = {},
): ProgrammaticCandidate[] {
  const reply = options.allowFreeform !== false && standingReply(conversation);
  if (reply) return [{ ...reply, excerpt: conversation }];
  const personal = options.allowFreeform === false ? [] : personalStatements(conversation);
  if (isTemporaryPreference(conversation) || excludedFeedback(conversation) || repeatsPriorChoice(conversation) ||
      reportedSpeech(conversation) || retractsChoice(conversation) || standaloneAssignment(conversation)) {
    return personal.filter(c => c.key.startsWith("routine_") && c.observation_count === 1);
  }
  if (personal.length) return personal;
  const terminologyDrafts = extractTerminologyCandidates(conversation, "dialogue_extraction");
  const domainContextDrafts = extractDomainContextCandidates(conversation, "dialogue_extraction");
  const sentences = splitCleanSentences(conversation).filter((s) => !isInterrogativeQuestion(s));
  if (sentences.length === 0 && terminologyDrafts.length === 0 && domainContextDrafts.length === 0) {
    return [];
  }

  const strongDirectiveRe =
    /(以后(?:都|请|尽量|优先|不要)?|今后(?:都|请|尽量|优先|不要)?|我(?:更|比较)?(?:希望|偏好|习惯|喜欢)|不要(?:用|输出|给|让|直接|列)|不用(?:列|写)|先给结论|先结论|先说思路|优先使用|统一使用|用中文回答|用英文回答|减少\s*llm|通俗|说人话|太学术|太长了|精简|换种讲法|调整.*回答)/i;

  const grouped = new Map<
    string,
    {
      scope: string;
      category: UserProfileCategory;
      key: string;
      dimension?: string;
      statements: Set<string>;
      excerpts: string[];
      highSignal: boolean;
    }
  >();

  for (const sentence of sentences) {
    let matchedRule = false;
    const isAdjust = isFollowUp || isFollowUpStyleAdjustment(sentence);
    // 已提取为术语简称或默认语境的句子不再走通用 communication 兜底重复生成噪声
    const alreadySpecialized =
      extractTerminologyCandidates(sentence).length > 0 ||
      extractDomainContextCandidates(sentence).length > 0;
    for (const rule of rulesFor(sentence)) {
      if (!rule.highSignal && !isAdjust && !strongDirectiveRe.test(sentence)) continue;
      matchedRule = true;
      const scope = resolvePreferenceScope(rule, sentence, contextText);
      const groupId = `${scope}::${rule.key}`;
      const previous = grouped.get(groupId);
      const group = exclusiveGroup(rule.dimension);
      if (group && previous?.dimension !== rule.dimension && group === exclusiveGroup(previous?.dimension)) {
        grouped.delete(groupId);
      }
      const existing = grouped.get(groupId) ?? {
        scope,
        category: rule.category,
        key: rule.key,
        dimension: rule.dimension,
        statements: new Set<string>(),
        excerpts: [],
        highSignal: false,
      };
      existing.statements.add(rule.statement);
      if (!existing.dimension) existing.dimension = rule.dimension;
      if (existing.excerpts.length < 2 && !existing.excerpts.includes(sentence)) {
        existing.excerpts.push(sentence);
      }
      if (rule.highSignal || isAdjust) existing.highSignal = true;
      grouped.set(groupId, existing);
    }

    // 兜底：若用户明确提出了未命中预设词条的回答调整或第一人称偏好，归纳为规范语义键并归入对应领域
    if (
      options.allowFreeform !== false &&
      !matchedRule &&
      !alreadySpecialized &&
      (strongDirectiveRe.test(sentence) || (isFollowUp && isFollowUpStyleAdjustment(sentence)))
    ) {
      const isConstraint = /(不要|禁止|绝不|避免|严禁|别)/.test(sentence);
      const isCoding = /(typescript|python|rust|react|matlab|latex|代码|函数式|缩进|注释|测试)/i.test(
        sentence,
      );
      const category: UserProfileCategory = isConstraint
        ? "constraint"
        : isCoding
          ? "coding_style"
          : "communication";
      const key = isConstraint
        ? "custom_constraints"
        : isCoding
          ? "coding_conventions"
          : "communication_style";
      const scope = resolvePreferenceScope(null, sentence, contextText);
      const cleaned = sentence
        .replace(/^(?:以后|今后|请以后|请你以后|我希望以后|我希望|下次|下回)[，,：:\s]*/u, "")
        .trim();
      const statement = cleaned.length >= 3 ? cleaned : sentence;
      const groupId = `${scope}::${key}`;
      const existing = grouped.get(groupId) ?? {
        scope,
        category,
        key,
        statements: new Set<string>(),
        excerpts: [],
        highSignal: isFollowUp,
      };
      existing.statements.add(statement);
      if (existing.excerpts.length < 2 && !existing.excerpts.includes(sentence)) {
        existing.excerpts.push(sentence);
      }
      grouped.set(groupId, existing);
    }
  }

  const results: ProgrammaticCandidate[] = [...terminologyDrafts, ...domainContextDrafts];
  for (const item of grouped.values()) {
    const joined = [...item.statements].join("；");
    results.push({
      scope: item.scope,
      category: item.category,
      key: item.key,
      value: joined.endsWith("。") ? joined : `${joined}。`,
      confidence: item.highSignal ? 0.78 : 0.68,
      excerpt: item.excerpts.join(" / ").slice(0, 260),
      source_session_id: "dialogue_extraction",
      ...(item.dimension ? { meta: { dimension: item.dimension } } : {}),
    });
  }
  return results.slice(0, 6);
}

/** 只从用户发言提取偏好。助手回复可帮助理解追问的场景，不作为偏好证据。 */
export function analyzeConversationHistoryProgrammatically(
  sessions: readonly ConversationProfileSource[],
): ProgrammaticCandidate[] {
  const sources = sessions.filter(
    (s) => s && Array.isArray(s.turns) && s.turns.some((t) => t.role === "user" && t.text.trim().length > 0),
  );
  const current = currentConversations(sources);
  const { sessions: validSessions, revisions, vetoes } = current;
  if (validSessions.length === 0) return [];
  const interests = collectInterests(sources, current, undefined, false);

  const topicScores = new Map<string, { label: string; sessions: Set<string> }>();

  // 按 (scope, dimension) 聚合跨会话的偏好与追问调整，同时累计跨会话观察次数与 session_ids
  // Rebuild by observation time, not by session-list order (often newest first).
  // An explicit switch starts a fresh run; older opposing votes never raise its confidence.
  const exclusiveHits = new Map<string, Array<{
    time: number; rule: PreferenceRule; sentence: string; sessionId: string; correction: boolean; scope: string;
  }>>();
  const scopedRuleHits = new Map<
    string,
    {
      scope: string;
      rule: PreferenceRule;
      hits: number;
      correctionHits: number;
      excerpt: string;
      sessionIds: Set<string>;
    }
  >();

  // 跨会话聚合术语简称与默认专业语境
  const routineTimes = new Map<string, number>();
  const routines = new Map<string, ProgrammaticCandidate>();
  const replyTurns = new Set<object>();
  const terminologyHits = new Map<
    string,
    { candidate: ProgrammaticCandidate; hits: number; sessionIds: Set<string> }
  >();
  let domainContextHit:
    | { candidate: ProgrammaticCandidate; hits: number; sessionIds: Set<string> }
    | null = null;

  // 捕获未命中规则表但在 AI 回复后明确调整回答方式的自定义反馈（按场景聚合）
  const customAdjustmentsByScope = new Map<
    string,
    { statements: string[]; excerpts: string[]; sessionIds: Set<string> }
  >();

  // Only the live path has a trusted partition → workspace map. An offline
  // replay may corroborate an anonymous style count, never export project text.
  const unscoped = validSessions.filter(session => !session.partition_id);
  const withdrawals: { text: string; time: number }[] = [];
  for (const session of unscoped) {
    let prevWasAssistant = false;
    let lastAnswer = "";
    let rollingTopicContext = session.title ?? "";

    for (const turn of session.turns) {
      const text = typeof turn.text === "string" ? turn.text.trim() : "";
      if (!text) {
        prevWasAssistant = false;
        lastAnswer = "";
        continue;
      }

      if (turn.role === "user") {
        if (interests.bound.has(turn)) { prevWasAssistant = false; continue; }
        const reply = !revisions.has(turn) && standingReply(text);
        if (reply) replyTurns.add(turn);
        const declarations = reply ? [reply] : revisions.has(turn) ? statedRoutines(text, revisions.get(turn)) : personalStatements(text);
        if (retractsChoice(text) && !declarations.length) {
          withdrawals.push({ text, time: Date.parse(turn.created_at ?? session.updated_at ?? "") || 0 });
        }
        if (projectStatement(text) || (!declarations.length && (isTemporaryPreference(text) || excludedFeedback(text) ||
            standaloneAssignment(text) || retractsChoice(text)))) {
          prevWasAssistant = false;
          continue;
        }
        if (session.session_id) for (const label of discussionSubjects(text)) {
          const key = label.normalize("NFKC").toLowerCase();
          const topic = topicScores.get(key) ?? { label, sessions: new Set<string>() };
          topic.sessions.add(session.session_id);
          topicScores.set(key, topic);
        }

        // 兴趣在整段对话中过滤时效与撤回记录，避免重复计数。
        if (declarations.length) {
          for (const personal of declarations) {
            if (vetoes.get(turn)?.(personal.label ?? "", "", personal.value)) continue;
            // 不把项目内的选择回填到全局。已审核的做法也不能被旧会话重新改写。
            if (!reply && !personal.key.startsWith("routine_") && !personal.key.startsWith("episode_") &&
                !personal.key.startsWith("example_for_") && personal.key !== "answer_structure" &&
                personal.key !== "explanation_focus" && personal.key !== "domain_communication_style") continue;
            const scopeKey = personal.scope + "::" + personal.key;
            const old = routines.get(scopeKey);
            const time = Date.parse(turn.created_at ?? session.updated_at ?? "") || 0;
            const previousTime = routineTimes.get(scopeKey) ?? 0;
            const ids = new Set(old?.value === personal.value ? old.session_ids : []);
            ids.add(session.session_id);
            if (!old || old.value === personal.value || time > previousTime ||
                (time === previousTime && old.session_ids?.includes(session.session_id))) {
              routineTimes.set(scopeKey, Math.max(time, previousTime));
              routines.set(scopeKey, { ...(old && time < previousTime ? old : personal), session_ids: [...ids], observation_count: ids.size,
                source_session_id: "conversation_synthesis" });
            }
          }
          rollingTopicContext = `${session.title ?? ""} ${text.slice(0, 240)}`;
          prevWasAssistant = false;
          continue;
        }
        // 跨会话提取个人术语简称与默认专业语境
        for (const term of extractTerminologyCandidates(text, "conversation_synthesis")) {
          const existingTerm = terminologyHits.get(term.key);
          if (existingTerm) {
            existingTerm.hits += 1;
            if (session.session_id) existingTerm.sessionIds.add(session.session_id);
          } else {
            terminologyHits.set(term.key, {
              candidate: term,
              hits: 1,
              sessionIds: new Set(session.session_id ? [session.session_id] : []),
            });
          }
        }
        for (const dc of extractDomainContextCandidates(text, "conversation_synthesis")) {
          if (domainContextHit) {
            domainContextHit.hits += 1;
            if (session.session_id) domainContextHit.sessionIds.add(session.session_id);
          } else {
            domainContextHit = {
              candidate: dc,
              hits: 1,
              sessionIds: new Set(session.session_id ? [session.session_id] : []),
            };
          }
        }

        if (observeStyle(text, prevWasAssistant ? lastAnswer : "") || repeatsPriorChoice(text)) {
          prevWasAssistant = false;
          continue;
        }
        const isFollowUpCorrection = prevWasAssistant && isFollowUpStyleAdjustment(text);
        const sentences = splitCleanSentences(text);
        for (const sentence of sentences) {
          if (isInterrogativeQuestion(sentence)) continue;
          let matchedAny = false;
          for (const rule of rulesFor(sentence)) {
            matchedAny = true;
            const scope = resolvePreferenceScope(rule, sentence, rollingTopicContext);
            const group = exclusiveGroup(rule.dimension);
            if (group) {
              const id = scope + "::" + group;
              const events = exclusiveHits.get(id) ?? [];
              events.push({ time: Date.parse(turn.created_at ?? session.updated_at ?? "") || 0,
                rule, sentence, sessionId: session.session_id, correction: isFollowUpCorrection, scope });
              exclusiveHits.set(id, events);
              continue;
            }
            const hitKey = `${scope}::${rule.dimension}::${rule.statement}`;
            const cur = scopedRuleHits.get(hitKey) ?? {
              scope,
              rule,
              hits: 0,
              correctionHits: 0,
              excerpt: sentence,
              sessionIds: new Set<string>(),
            };
            cur.hits += 1;
            if (session.session_id) cur.sessionIds.add(session.session_id);
            if (isFollowUpCorrection) cur.correctionHits += 1;
            if (sentence.length > cur.excerpt.length && sentence.length <= 160) {
              cur.excerpt = sentence;
            }
            scopedRuleHits.set(hitKey, cur);
          }

          if (!matchedAny && isFollowUpCorrection && sentence.length >= 4) {
            const scope = resolvePreferenceScope(null, sentence, rollingTopicContext);
            const bucket = customAdjustmentsByScope.get(scope) ?? {
              statements: [],
              excerpts: [],
              sessionIds: new Set<string>(),
            };
            const cleaned = sentence.replace(/^(?:以后|今后|下次|下回|请|麻烦)[，,：:\s]*/u, "").trim();
            if (cleaned.length >= 4 && !bucket.statements.includes(cleaned)) {
              bucket.statements.push(cleaned);
            }
            if (bucket.excerpts.length < 2 && !bucket.excerpts.includes(sentence)) {
              bucket.excerpts.push(sentence);
            }
            if (session.session_id) bucket.sessionIds.add(session.session_id);
            customAdjustmentsByScope.set(scope, bucket);
          }
        }

        rollingTopicContext = `${session.title ?? ""} ${text.slice(0, 240)}`;
        prevWasAssistant = false;
      } else if (turn.role === "assistant") {
        // 把助手回答的前 280 字也纳入上下文窗口，便于识别下一轮用户追问调整到底针对什么领域（如 CP-SAT）
        rollingTopicContext = `${rollingTopicContext.slice(0, 260)} ${text.slice(0, 280)}`;
        lastAnswer = text;
        prevWasAssistant = true;
      }
    }

  }

  // A literal instruction has already claimed this turn. Do not infer a
  // second, broader style from the same witness. Keep adjacency boundaries.
  const indirect = !replyTurns.size ? validSessions : validSessions.map(s => ({ ...s,
    turns: s.turns.map(t => replyTurns.has(t) ? { ...t, text: "" } : t) }));
  const candidates: ProgrammaticCandidate[] = [...routines.values(), ...behaviorSuggestions(indirect).drafts];
  for (const item of repeatedSequences(validSessions, vetoes)) {
    if (!routines.has(item.scope + "::" + item.key)) candidates.push(item);
  }

  // ---- 0) 个人术语/简称 & 默认专业语境（最高信号优先级） ----
  for (const item of terminologyHits.values()) {
    const sids = [...item.sessionIds];
    candidates.push({
      ...item.candidate,
      confidence: computeCompoundedConfidence(0.8, item.hits, Math.max(1, sids.length)),
      observation_count: item.hits,
      session_ids: sids,
    });
  }
  if (domainContextHit) {
    const sids = [...domainContextHit.sessionIds];
    candidates.push({
      ...domainContextHit.candidate,
      confidence: computeCompoundedConfidence(0.8, domainContextHit.hits, Math.max(1, sids.length)),
      observation_count: domainContextHit.hits,
      session_ids: sids,
    });
  }

  candidates.push(...interests.drafts);
  const recurring = [...topicScores.values()].filter(t => t.sessions.size >= 2 &&
    !interests.topics.has(t.label.normalize("NFKC").toLowerCase()))
    .sort((a, b) => b.sessions.size - a.sessions.size).slice(0, 3);
  if (recurring.length) {
    const sessions = [...new Set(recurring.flatMap(topic => [...topic.sessions]))];
    candidates.push({
      scope: "global",
      category: "interest",
      key: "dialogue_focus",
      value: "最近聊过" + recurring.map(t => "「" + t.label + "」").join("、") + "。",
      confidence: Math.min(0.88, 0.68 + sessions.length / 50),
      excerpt: "来自 " + sessions.length + " 段不同对话中你反复提到的话题。",
      source_session_id: "conversation_synthesis",
      observation_count: sessions.length, session_ids: sessions,
    });
  }

  // ---- 2) 按 (scope, 规范 key) 聚合偏好与纠偏，与单轮 extractCanonicalDialogueDrafts 保持 1:1 键名统一 ----
  for (const [key, events] of exclusiveHits) {
    events.sort((a, b) => a.time - b.time);
    const last = events.at(-1)!;
    const start = events.findLastIndex(e => e.rule.dimension !== last.rule.dimension) + 1;
    const run = events.slice(start);
    scopedRuleHits.set(key, {
      scope: last.scope, rule: last.rule, excerpt: last.sentence,
      hits: run.length, correctionHits: run.filter(e => e.correction).length,
      sessionIds: new Set(run.map(e => e.sessionId).filter(Boolean)),
    });
  }

  const byScopeAndKey = new Map<
    string,
    {
      scope: string;
      category: UserProfileCategory;
      key: string;
      hits: Array<{
        rule: PreferenceRule;
        hits: number;
        correctionHits: number;
        excerpt: string;
        sessionIds: Set<string>;
      }>;
    }
  >();

  for (const hit of scopedRuleHits.values()) {
    const bucketKey = `${hit.scope}::${hit.rule.key}`;
    const bucket = byScopeAndKey.get(bucketKey) ?? {
      scope: hit.scope,
      category: hit.rule.category,
      key: hit.rule.key,
      hits: [],
    };
    bucket.hits.push({
      rule: hit.rule,
      hits: hit.hits,
      correctionHits: hit.correctionHits,
      excerpt: hit.excerpt,
      sessionIds: hit.sessionIds,
    });
    byScopeAndKey.set(bucketKey, bucket);
  }

  for (const bucket of byScopeAndKey.values()) {
    const sorted = bucket.hits.sort(
      (a, b) => b.hits + b.correctionHits * 2 - (a.hits + a.correctionHits * 2),
    );
    const statements = [...new Set(sorted.map((h) => h.rule.statement))].slice(0, 3);
    const excerpts = [...new Set(sorted.map((h) => h.excerpt))].slice(0, 2).join(" / ");
    const hasCorrection = sorted.some((h) => h.correctionHits > 0);
    const totalHits = sorted.reduce((sum, h) => sum + h.hits, 0);
    const mergedSessions = new Set<string>();
    for (const h of sorted) {
      for (const sid of h.sessionIds) mergedSessions.add(sid);
    }
    const primaryDimension = sorted[0]?.rule.dimension;
    const domainLabel = getDomainLabel(bucket.scope);
    const baseConf = hasCorrection ? 0.8 : 0.72;
    const confidence = computeCompoundedConfidence(
      baseConf,
      totalHits,
      Math.max(1, mergedSessions.size),
    );


    candidates.push({
      scope: bucket.scope,
      category: bucket.category,
      key: bucket.key,
      value: `${statements.join("；")}。`,
      confidence,
      excerpt: `基于「${domainLabel}」场景的历史对话反馈：${excerpts.slice(0, 220)}`,
      source_session_id: "conversation_synthesis",
      ...(primaryDimension ? { meta: { dimension: primaryDimension } } : {}),
      observation_count: totalHits,
      session_ids: [...mergedSessions],
    });
  }

  // 把未命中预设词条但用户明确追问调整的场景偏好也保留下来
  for (const [scope, bucket] of customAdjustmentsByScope.entries()) {
    const alreadyHasComm = candidates.some(
      (c) => c.scope === scope && c.category === "communication",
    );
    if (alreadyHasComm || bucket.statements.length === 0) continue;
    const sids = [...bucket.sessionIds];
    candidates.push({
      scope,
      category: "communication",
      key: scope === "global" ? "communication_style" : "domain_communication_style",
      value: `${bucket.statements.slice(0, 2).join("；")}。`,
      confidence: computeCompoundedConfidence(0.76, bucket.statements.length, Math.max(1, sids.length)),
      excerpt: `来自对话追问调整：${bucket.excerpts.join(" / ").slice(0, 220)}`,
      source_session_id: "conversation_synthesis",
      observation_count: bucket.statements.length,
      session_ids: sids,
    });
  }

  return candidates.filter(item => {
    const at = routineTimes.get(item.scope + "::" + item.key) ?? 0;
    return !withdrawals.some(w => (!w.time || !at || w.time >= at) &&
      withdraws(w.text, item.label ?? "", item.value.split("时，").at(-1)!));
  });
}
