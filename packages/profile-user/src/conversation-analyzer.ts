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
import { parseExamplePreference, parseInterestStatement } from "./interests.ts";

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
    statement: "先给结论，再说理由或步骤",
    patterns: [
      /(先给出?结论|先结论|先说结论|结论先行|先给结果|先给方案|直奔主题|先总结再展开|直接说重点|先讲重点)/,
    ],
    highSignal: true,
  },
  {
    dimension: "structured_format",
    category: "communication",
    key: "response_structure",
    statement: "对比方案时用清单或表格",
    patterns: [
      /(用表格|列个表|列表呈现|分点(?:说|列|说明|回答|讲)|条理清晰|清晰明了|分门别类|结构化(?:输出|整理|总结))/,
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
    statement: "先说思路，需要时再推公式",
    patterns: [
      /(别(?:上来就)?列公式|不要(?:上来就)?列公式|不用(?:写|列)公式|少写公式|先(?:说|讲)思路|先讲原理|思路为主|别堆公式)/,
    ],
    highSignal: true,
  },
  {
    dimension: "rigorous_math",
    category: "communication",
    key: "explanation_style",
    statement: "讲算法时写出完整的数学推导",
    patterns: [
      /(严格(?:的)?数学推导|完整公式推导|多写(?:点)?公式|给出数学证明|按数学推导来|偏爱数学公式)/,
    ],
    highSignal: true,
  },
  {
    dimension: "example_driven",
    category: "communication",
    key: "explanation_style",
    statement: "讲抽象概念时，举一个具体例子",
    patterns: [
      /(?:顺便|最好|优先|直接|多)(?:举个?例子|给个?(?:例子|案例|示例|代码)|结合(?:案例|实例|例子)|附(?:上)?代码)|(?:举个?(?:具体|通俗)?例子(?:说明|讲)|给个?(?:具体|简单)?(?:示例|代码例子))/,
    ],
    highSignal: true,
  },
  {
    dimension: "deep_evidence",
    category: "communication",
    key: "response_depth",
    statement: "讲技术细节时，说清原理和依据",
    patterns: [
      /(底层原理|详细推导|严谨|展开讲|讲细一点|深入(?:一点|讲)|结合(?:源码|代码|原文)|给出完整(?:代码|步骤)|带引用|可验证)/,
    ],
  },
  {
    dimension: "casual_tone",
    category: "communication",
    key: "chat_tone",
    statement: "聊天时语气自然一点，像朋友一样说话",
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
  {
    dimension: "prefer_ts",
    category: "coding_style",
    key: "preferred_languages",
    statement: "代码优先用 TypeScript",
    patterns: [/(?:优先|统一|默认|尽量|都)(?:使?用)\s*typescript|\btypescript\b.*(?:优先|为主|风格)/i],
    highSignal: true,
    fixedScope: "domain:open_source",
  },
  {
    dimension: "prefer_rust",
    category: "coding_style",
    key: "preferred_languages",
    statement: "代码优先用 Rust",
    patterns: [/(?:优先|统一|默认|尽量|都)(?:使?用)\s*rust|\brust\b.*(?:优先|为主)/i],
    highSignal: true,
    fixedScope: "domain:open_source",
  },
  {
    dimension: "prefer_python",
    category: "coding_style",
    key: "preferred_languages",
    statement: "代码优先用 Python",
    patterns: [/(?:优先|统一|默认|尽量|都)(?:使?用)?\s*python\s*(?:代码|示例|写|实现|为主|优先)?/i],
    highSignal: true,
  },
  {
    dimension: "functional_clean",
    category: "coding_style",
    key: "coding_conventions",
    statement: "代码注重模块化拆分、清晰边界与函数式/可读性风格，并保持单元测试覆盖",
    patterns: [/(函数式|模块化|解耦|代码(?:整洁|简洁|规范)|写单元测试|补充测试|不要顺手重构)/],
    fixedScope: "domain:open_source",
  },
  {
    dimension: "programmatic_low_llm",
    category: "constraint",
    key: "engineering_constraints",
    statement: "能用程序化规则解决时，少调 LLM",
    patterns: [/(减少\s*llm|少调(?:用)?\s*(?:模型|llm)|程序化(?:实现|代码)|确定性(?:算法|实现)|别(?:频繁)?调模型|节省(?:额度|token))/i],
    highSignal: true,
    fixedScope: "domain:open_source",
  },
  {
    dimension: "performance_first",
    category: "constraint",
    key: "engineering_constraints",
    statement: "优先保证操作流畅，避免卡顿和闪烁",
    patterns: [/(性能优先|不要卡顿|避免卡顿|避免闪烁|别掉帧|基于高性能)/],
    highSignal: true,
    fixedScope: "domain:open_source",
  },
  {
    dimension: "continuous_corners",
    category: "workflow",
    key: "surface_corners",
    statement: "面板用连续曲率圆角",
    patterns: [/(?:希望|喜欢|偏好|采用|使用|请用|改成|优先|以后).{0,32}连续曲率(?:的)?(?:圆角|R角)/i],
    highSignal: true,
    fixedScope: "domain:design_ui",
  },
  {
    dimension: "secondary_actions",
    category: "workflow",
    key: "secondary_actions",
    statement: "把低频操作收进「更多」菜单",
    patterns: [/(?:低频|不常用|次要)(?:的)?(?:操作|按钮|功能).{0,12}(?:放|收|移|藏).{0,6}更多/],
    highSignal: true,
    fixedScope: "domain:design_ui",
  },
  {
    dimension: "aesthetic_restraint",
    category: "workflow",
    key: "visual_design_taste",
    statement: "界面尽量克制清爽，突出主要操作",
    patterns: [/(不要.*(?:材质|花哨|廉价)|看着.*(?:廉价|混乱|杂乱)|缺乏美感|克制|极简|瑞士风格|清爽)/],
    highSignal: true,
    fixedScope: "domain:design_ui",
  },
  {
    dimension: "safety_no_destructive",
    category: "constraint",
    key: "hard_constraints",
    statement: "严格遵守最小权限与安全红线：禁止擅自删改、越权读写或跳过人工确认",
    patterns: [/(不要删除|禁止删除|严禁删除|未经确认不要(?:修改|写入|删除)|只读访问|不能修改文件)/],
    highSignal: true,
    fixedScope: "global",
  },
];

function exclusiveGroup(dimension: string | undefined) {
  return dimension && EXCLUSIVE_DIMENSIONS.find(spec => spec.poles.includes(dimension))?.group;
}

function matchesPreferenceRule(rule: PreferenceRule, sentence: string): boolean {
  if (!rule.patterns.some(re => re.test(sentence))) return false;
  // 对带具体行为的否定句不做正向归纳。
  if (rule.dimension === "conclusion_first" && /(?:别|不要|不用|避免|不再)(?:再)?先(?:给出?|讲|说)?结论/.test(sentence)) return false;
  if (rule.dimension === "lang_en" && /(?:别|不要|不用|避免|不再)(?:再)?(?:使?用)?英[文语]/.test(sentence)) return false;
  if (rule.dimension === "lang_zh" && /(?:别|不要|不用|避免|不再)(?:再)?(?:使?用)?中文/.test(sentence)) return false;
  if (rule.dimension === "continuous_corners" && /(?:不要|不喜欢|不用|别|避免).*连续曲率/.test(sentence)) return false;
  if (rule.dimension === "secondary_actions" && /(?:不要|不用|别|避免).*更多/.test(sentence)) return false;
  if (rule.dimension === "structured_format" && /(?:不要|不用|别|避免).*表格/.test(sentence)) return false;
  if (rule.dimension.startsWith("prefer_") && /(?:不要|不用|别|避免|不再).*用/.test(sentence)) return false;
  return true;
}

interface DialogueTopicDef {
  id: string;
  label: string;
  domainScope: string;
  patterns: readonly RegExp[];
}

const DIALOGUE_TOPIC_DEFS: readonly DialogueTopicDef[] = [
  {
    id: "math-modeling",
    label: "数学建模、优化求解与数据分析",
    domainScope: "domain:math_modeling",
    patterns: [/(数学建模|数模|数据清洗|回归|聚类|优化模型|优化方法|统计建模|五一杯|预测模型|特征工程|异常值|缺失值|cp-?sat|or-?tools|求解器|约束规划|线性规划)/i],
  },
  {
    id: "algorithm",
    label: "算法与数据结构",
    domainScope: "domain:math_modeling",
    patterns: [/(算法|数据结构|图论|动态规划|Tarjan|最短路|时间复杂度|社区搜索)/i],
  },
  {
    id: "ai-knowledge",
    label: "大模型、RAG 与个人知识库",
    domainScope: "domain:ai_agent",
    patterns: [/(大模型|智能体|Agent|RAG|MCP|知识库|知识图谱|用户画像|向量|提示词|上下文压缩)/i],
  },
  {
    id: "frontend-ui",
    label: "前端可视化与交互体验",
    domainScope: "domain:design_ui",
    patterns: [/(Canvas|WebUI|React|界面|交互|放缩|动效|视觉|排版|布局|图谱|二级菜单)/i],
  },
  {
    id: "backend-arch",
    label: "开源项目与服务端工程",
    domainScope: "domain:open_source",
    patterns: [/(开源|架构|接口|路由|守护进程|Rust|SQLite|部署|VPS|鉴权|权限边界|性能|代码库)/i],
  },
  {
    id: "writing-blog",
    label: "博客写作与知识复盘",
    domainScope: "domain:writing",
    patterns: [/(博客|写作风格|主题脉络|文章|总结|笔记|复盘|交接)/i],
  },
  {
    id: "academic",
    label: "论文研读与学术写作",
    domainScope: "domain:math_modeling",
    patterns: [/(论文|文献|综述|引用|实验|LaTeX|期刊|顶会)/i],
  },
];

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
 * 捕获如「我喜欢把 DeepSeekHarness 叫做 DSH」「以后 DSH 指 DeepSeekHarness」「SV = Savalet」等表达。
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
 * 捕获如「我说的名词多数指向计算机或电子信息领域」「默认按计算机/EE语境理解术语」等声明。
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
    /(以后|今后|之后|平时|记住|偏好|习惯|喜欢|希望你|请优先|先给结论|先结论|先说思路|不要(?:用|输出|给|让|把|直接|列)|不用(?:列|写)|避免|严禁|尽量|减少\s*llm|程序化|高性能|用中文|用英文|统一使用|优先使用|简洁|精简|通俗|说人话|太学术|太长了|换种讲法|调整.*回答|简称|简称为|缩写为|叫做|叫作|指代|指的是|默认.*(?:语境|领域|背景)|(?:名词|术语|概念).*(?:指向|偏向|默认|属于)|我的(?:专业|技术)背景|->|→)/i.test(
      text,
    )
  ) {
    return true;
  }
  return PREFERENCE_RULES.some((rule) => rule.patterns.some((re) => re.test(text)));
}

/** 一条完整且含义明确的自述可直接生成候选，省去额外的偏好模型调用。 */
export function parsePersonalStatement(text: string): ProgrammaticCandidate | null {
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

/** 局部指令只影响当前回答，历史重算也应遵守同一边界。 */
export function isTemporaryPreference(text: string): boolean {
  return /^(?:请|麻烦你?)?(?:仅限?|只限?|就)?(?:这次|这一次|这回|本次|这轮|这一轮|本轮|这条回答|这次回复|今天先)/.test(text.trim())
    || /(?:不用记住|不要记住|别记住|不要记入画像|不要保存为偏好|仅此一次)/.test(text);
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
): ProgrammaticCandidate[] {
  if (isTemporaryPreference(conversation) || excludedFeedback(conversation) || repeatsPriorChoice(conversation)) return [];
  const personal = parsePersonalStatement(conversation);
  if (personal) return [personal];
  const terminologyDrafts = extractTerminologyCandidates(conversation, "dialogue_extraction");
  const domainContextDrafts = extractDomainContextCandidates(conversation, "dialogue_extraction");
  const sentences = splitCleanSentences(conversation).filter((s) => !isInterrogativeQuestion(s));
  if (sentences.length === 0 && terminologyDrafts.length === 0 && domainContextDrafts.length === 0) {
    return [];
  }

  const strongDirectiveRe =
    /(以后(?:都|请|尽量|优先|不要)?|今后(?:都|请|尽量|优先|不要)?|我(?:更|比较)?(?:希望|偏好|习惯|喜欢)|不要(?:用|输出|给|让|直接|列)|不用(?:列|写)|先给结论|先结论|先说思路|优先使用|统一使用|用中文回答|用英文回答|减少\s*llm|程序化|高性能|通俗|说人话|太学术|太长了|精简|换种讲法|调整.*回答)/i;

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
    for (const rule of PREFERENCE_RULES) {
      if (!matchesPreferenceRule(rule, sentence)) continue;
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
  const validSessions = sessions.filter(
    (s) => s && Array.isArray(s.turns) && s.turns.some((t) => t.role === "user" && t.text.trim().length > 0),
  );
  if (validSessions.length === 0) return [];

  const topicScores = new Map<string, { label: string; domainScope: string; userHits: number }>();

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
  for (const session of unscoped) {
    let prevWasAssistant = false;
    let lastAnswer = "";
    let rollingTopicContext = session.title ?? "";

    for (const turn of session.turns) {
      const text = typeof turn.text === "string" ? turn.text.trim() : "";
      if (!text) continue;

      if (turn.role === "user") {
        if (isTemporaryPreference(text) || excludedFeedback(text) || projectStatement(text)) {
          prevWasAssistant = false;
          continue;
        }
        for (const topic of DIALOGUE_TOPIC_DEFS) {
          if (topic.patterns.some((re) => re.test(text))) {
            const cur = topicScores.get(topic.id) ?? {
              label: topic.label,
              domainScope: topic.domainScope,
              userHits: 0,
            };
            cur.userHits += 2;
            topicScores.set(topic.id, cur);
          }
        }

        // 临时要求不形成长期风格；兴趣声明在实时提炼时已有准确的工作区与日期。
        const personal = parsePersonalStatement(text);
        if (personal) {
          // 不把项目内的选择回填到全局。已审核的做法也不能被旧会话重新改写。
          if (personal.key.startsWith("routine_") || personal.key.startsWith("episode_") ||
              personal.key.startsWith("example_for_") || personal.key === "answer_structure" ||
              personal.key === "explanation_focus" || personal.key === "domain_communication_style") {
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
          for (const rule of PREFERENCE_RULES) {
            if (!matchesPreferenceRule(rule, sentence)) continue;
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
            const hitKey = `${scope}::${rule.dimension}`;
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

  const candidates: ProgrammaticCandidate[] = [...routines.values(), ...behaviorSuggestions(validSessions).drafts];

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

  // ---- 1) 近期对话高频探讨主题（自动归入主导场景或 global） ----
  const rankedTopics = [...topicScores.values()]
    .map((t) => ({
      label: t.label,
      domainScope: t.domainScope,
      score: t.userHits,
    }))
    .filter((t) => t.score >= 2)
    .sort((a, b) => b.score - a.score);

  if (rankedTopics.length > 0) {
    const topNames = rankedTopics
      .slice(0, 3)
      .map((t) => `「${t.label}」`)
      .join("、");
    const dominantTopicScope =
      rankedTopics.length === 1 || rankedTopics[0]!.score >= (rankedTopics[1]?.score ?? 0) * 1.6
        ? rankedTopics[0]!.domainScope
        : "global";
    candidates.push({
      scope: dominantTopicScope,
      category: "interest",
      key: "dialogue_focus",
      value: `最近聊过${topNames}。`,
      confidence: Math.min(0.88, 0.68 + Math.min(0.2, unscoped.length / 15)),
      excerpt: `综合分析 ${unscoped.length} 段历史会话中用户提到的话题`,
      source_session_id: "conversation_synthesis",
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

  return candidates;
}
