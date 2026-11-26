import type { UserProfileCategory } from "@savalet/contracts";
import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";

interface PreferenceRule {
  dimension: string;
  category: UserProfileCategory;
  key: string;
  statement: string;
  patterns: readonly RegExp[];
  /** 是否属于纠偏/约束类高权重信号。 */
  highSignal?: boolean;
}

/**
 * 规范化偏好规则表：
 * 将自然对话中的零散表达归纳到语义清晰的标准 key 与自然语言陈述，
 * 彻底替代早期 `communication_<hash>: 原话照抄` 的杂乱草稿。
 */
const PREFERENCE_RULES: readonly PreferenceRule[] = [
  {
    dimension: "conclusion_first",
    category: "communication",
    key: "response_structure",
    statement: "回答优先采用「先给核心结论，再展开依据或步骤」的结构，避免冗长铺垫",
    patterns: [
      /(先给结论|先结论|先说结论|结论先行|先给结果|先给方案|直奔主题|先总结再展开)/,
    ],
    highSignal: true,
  },
  {
    dimension: "structured_format",
    category: "communication",
    key: "response_structure",
    statement: "对比分析或复杂信息偏好分点条理化、清单或表格呈现，便于快速扫读",
    patterns: [
      /(用表格|列表呈现|分点(?:说|列|说明|回答)|条理清晰|清晰明了|分门别类|结构化(?:输出|整理|总结))/,
    ],
  },
  {
    dimension: "concise",
    category: "communication",
    key: "response_conciseness",
    statement: "偏好简洁直白、高信息密度的表达，减少客套话和重复解释",
    patterns: [
      /(简洁|精简|简明|简短|少废话|直白|不要太长|别写太长|不要长篇大论|言简意赅|紧凑一点)/,
    ],
    highSignal: true,
  },
  {
    dimension: "deep_evidence",
    category: "communication",
    key: "response_depth",
    statement: "涉及技术与学术问题时偏好严谨推导、具体实例与可核验依据，而非泛泛而谈",
    patterns: [
      /(底层原理|详细推导|严谨|举例说明|结合(?:源码|代码|原文|例子)|给出(?:完整|具体)(?:代码|示例|步骤)|带引用|可验证)/,
    ],
  },
  {
    dimension: "lang_zh",
    category: "communication",
    key: "language_preference",
    statement: "默认使用中文交流与撰写注释，专业术语可保留英文原词或首次简明解释",
    patterns: [/(用中文(?:回答|回复|解释|写)|中文为主|中英文双(?:语|版)|默认中文)/],
    highSignal: true,
  },
  {
    dimension: "lang_en",
    category: "communication",
    key: "language_preference",
    statement: "在特定场景下偏好英文回复或英文技术表达",
    patterns: [/(用英文(?:回答|回复|写)|英文输出|reply in english|answer in english)/i],
    highSignal: true,
  },
  {
    dimension: "prefer_ts",
    category: "coding_style",
    key: "preferred_languages",
    statement: "代码示例与前端/控制面工程优先使用 TypeScript",
    patterns: [/(?:优先|统一|默认|尽量|都)用\s*typescript|\btypescript\b.*(?:优先|为主|风格)/i],
    highSignal: true,
  },
  {
    dimension: "prefer_rust",
    category: "coding_style",
    key: "preferred_languages",
    statement: "系统底层或高性能模块优先使用 Rust",
    patterns: [/(?:优先|统一|默认|尽量|都)用\s*rust|\brust\b.*(?:优先|为主)/i],
    highSignal: true,
  },
  {
    dimension: "prefer_python",
    category: "coding_style",
    key: "preferred_languages",
    statement: "数据处理、建模与实验脚本优先使用 Python",
    patterns: [/(?:优先|统一|默认|尽量|都)用\s*python|\bpython\b.*(?:优先|为主)/i],
    highSignal: true,
  },
  {
    dimension: "functional_clean",
    category: "coding_style",
    key: "coding_conventions",
    statement: "代码注重模块化拆分、清晰边界与函数式/可读性风格，并保持测试覆盖",
    patterns: [/(函数式|模块化|解耦|代码(?:整洁|简洁|规范)|写单元测试|补充测试|不要顺手重构)/],
  },
  {
    dimension: "programmatic_low_llm",
    category: "constraint",
    key: "engineering_constraints",
    statement: "能用确定性程序化代码解决的问题优先用代码实现，尽量减少不必要的 LLM 调用与额度开销",
    patterns: [/(减少\s*llm|少调(?:用)?\s*(?:模型|llm)|程序化(?:实现|代码)|确定性(?:算法|实现)|别调模型|节省(?:额度|token))/i],
    highSignal: true,
  },
  {
    dimension: "performance_first",
    category: "constraint",
    key: "engineering_constraints",
    statement: "实现交互与算法时以高性能和流畅体验为硬前提，避免卡顿、闪烁与高开销渲染",
    patterns: [/(高性能|流畅度|不要卡顿|避免卡顿|闪烁|别掉帧|性能优先|基于高性能)/],
    highSignal: true,
  },
  {
    dimension: "aesthetic_restraint",
    category: "constraint",
    key: "visual_design_taste",
    statement: "界面审美偏好克制、清爽、信息层级清晰，反对花哨廉价的装饰特效与杂乱控件堆砌",
    patterns: [/(不要.*(?:材质|花哨|廉价)|看着.*(?:廉价|混乱|杂乱)|缺乏美感|克制|极简|瑞士风格|清爽|二级菜单|不要直接显示)/],
    highSignal: true,
  },
  {
    dimension: "safety_no_destructive",
    category: "constraint",
    key: "hard_constraints",
    statement: "严格遵守最小权限与安全红线：禁止擅自删改、越权读写或跳过人工确认",
    patterns: [/(不要删除|禁止删除|严禁|绝不|未经确认不要|先确认再|只读|不能修改)/],
    highSignal: true,
  },
];

interface DialogueTopicDef {
  id: string;
  label: string;
  patterns: readonly RegExp[];
}

const DIALOGUE_TOPIC_DEFS: readonly DialogueTopicDef[] = [
  {
    id: "math-modeling",
    label: "数学建模与数据分析",
    patterns: [/(数学建模|数模|数据清洗|回归|聚类|优化模型|统计建模|五一杯|预测模型|特征工程|异常值|缺失值)/i],
  },
  {
    id: "algorithm",
    label: "算法与数据结构",
    patterns: [/(算法|数据结构|图论|动态规划|Tarjan|最短路|时间复杂度|社区搜索)/i],
  },
  {
    id: "ai-knowledge",
    label: "大模型、RAG 与个人知识库",
    patterns: [/(大模型|智能体|Agent|RAG|MCP|知识库|知识图谱|用户画像|向量|提示词|上下文压缩)/i],
  },
  {
    id: "frontend-ui",
    label: "前端可视化与交互体验",
    patterns: [/(Canvas|WebUI|React|界面|交互|放缩|动效|视觉|排版|布局|图谱|二级菜单)/i],
  },
  {
    id: "backend-arch",
    label: "系统架构与服务端工程",
    patterns: [/(架构|接口|路由|守护进程|Rust|SQLite|部署|VPS|鉴权|权限边界|性能)/i],
  },
  {
    id: "writing-blog",
    label: "博客写作与知识复盘",
    patterns: [/(博客|写作风格|主题脉络|文章|总结|笔记|复盘|交接)/i],
  },
  {
    id: "academic",
    label: "论文研读与学术写作",
    patterns: [/(论文|文献|综述|引用|实验|LaTeX|期刊|顶会)/i],
  },
];

const TASK_PATTERN_DEFS: ReadonlyArray<{ id: string; label: string; pattern: RegExp }> = [
  { id: "build-iterate", label: "功能设计与多轮迭代打磨", pattern: /(优化|修复|改进|调整|重新设计|重构|实现|加入.*功能)/ },
  { id: "research-compare", label: "知识检索与方法对比梳理", pattern: /(梳理|对比|有哪些|总结|概括|脉络|区别|优缺点)/ },
  { id: "coding-debug", label: "编码实现与问题排查", pattern: /(报错|bug|失败|无法使用|代码|接口|测试|构建|调试)/i },
  { id: "writing-review", label: "文档写作与内容提炼", pattern: /(写作|润色|自然语言|文档|大纲|笔记|整理)/ },
];

/** 判断句子是否为普通事实/知识提问而非长期偏好声明，避免把原始问题误存为画像。 */
export function isInterrogativeQuestion(sentence: string): boolean {
  const s = sentence.trim();
  if (s.length === 0) return true;
  if (/[？?]$/.test(s)) return true;
  const hasExplicitDirective =
    /^(以后|今后|之后|从现在起|平时|我(?:比较)?(?:习惯|偏好|喜欢|希望)|请(?:以后|今后|始终|总是|优先|直接|先|不要))/.test(
      s,
    );
  if (hasExplicitDirective) return false;
  if (
    /(有哪些|有什么|是什么|怎么|如何|为什么|能否|可不可以|是否|举例说明|帮我(?:查|找|总结|对比|分析|解释|写)|介绍一下)/.test(
      s,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * 轻量预筛：判断一段用户消息是否包含潜在偏好/约束/风格信号。
 * 用于在实时聊天阶段避免对普通知识提问盲目调用 LLM。
 */
export function hasPotentialPreferenceCue(message: string): boolean {
  const text = message.trim();
  if (text.length < 4) return false;
  if (
    /(以后|今后|之后|平时|记住|偏好|习惯|喜欢|希望你|请优先|先给结论|先结论|不要(?:用|输出|给|让|把|直接)|避免|严禁|尽量|减少\s*llm|程序化|高性能|用中文|用英文|统一使用|优先使用|简洁|精简)/i.test(
      text,
    )
  ) {
    return true;
  }
  return PREFERENCE_RULES.some((rule) => rule.patterns.some((re) => re.test(text)));
}

function splitCleanSentences(text: string): string[] {
  return text
    .split(/[\r\n。！!；;]+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 4 && s.length <= 260);
}

/**
 * 单轮对话的程序化隐式偏好提炼（0 LLM 调用）：
 * 既用于无 LLM 离线模式，也确保不会生成 `communication_<hash>: 原话照抄` 这类杂乱条目。
 */
export function extractCanonicalDialogueDrafts(conversation: string): ProgrammaticCandidate[] {
  const sentences = splitCleanSentences(conversation).filter((s) => !isInterrogativeQuestion(s));
  if (sentences.length === 0) return [];

  const strongDirectiveRe =
    /(以后(?:都|请|尽量|优先|不要)?|今后(?:都|请|尽量|优先|不要)?|我(?:更|比较)?(?:希望|偏好|习惯|喜欢)|不要(?:用|输出|给|让|直接)|先给结论|先结论|优先使用|统一使用|用中文回答|用英文回答|减少\s*llm|程序化|高性能)/i;

  const grouped = new Map<
    string,
    {
      category: UserProfileCategory;
      key: string;
      statements: Set<string>;
      excerpts: string[];
      highSignal: boolean;
    }
  >();

  for (const sentence of sentences) {
    let matchedRule = false;
    for (const rule of PREFERENCE_RULES) {
      if (!rule.patterns.some((re) => re.test(sentence))) continue;
      // 非强约束规则要求句子带有一定偏好/指令语境，避免误抓普通描述
      if (!rule.highSignal && !strongDirectiveRe.test(sentence)) continue;
      matchedRule = true;
      const existing = grouped.get(rule.key) ?? {
        category: rule.category,
        key: rule.key,
        statements: new Set<string>(),
        excerpts: [],
        highSignal: false,
      };
      existing.statements.add(rule.statement);
      if (existing.excerpts.length < 2) existing.excerpts.push(sentence);
      if (rule.highSignal) existing.highSignal = true;
      grouped.set(rule.key, existing);
    }

    // 兜底：若用户明确说了强第一人称偏好（如“以后请用 bullet list”），但未命中预设词条，归到规范分类键而非随机哈希
    if (!matchedRule && strongDirectiveRe.test(sentence)) {
      const isConstraint = /(不要|禁止|绝不|避免|严禁)/.test(sentence);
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
      const cleaned = sentence
        .replace(/^(?:以后|今后|请以后|请你以后|我希望以后|我希望)[，,：:\s]*/u, "")
        .trim();
      const statement = cleaned.length >= 4 ? `偏好：${cleaned}` : sentence;
      const existing = grouped.get(key) ?? {
        category,
        key,
        statements: new Set<string>(),
        excerpts: [],
        highSignal: false,
      };
      existing.statements.add(statement);
      if (existing.excerpts.length < 2) existing.excerpts.push(sentence);
      grouped.set(key, existing);
    }
  }

  const results: ProgrammaticCandidate[] = [];
  for (const item of grouped.values()) {
    const joined = [...item.statements].join("；");
    results.push({
      category: item.category,
      key: item.key,
      value: joined.endsWith("。") ? joined : `${joined}。`,
      confidence: item.highSignal ? 0.76 : 0.65,
      excerpt: item.excerpts.join(" / ").slice(0, 260),
      source_session_id: "dialogue_extraction",
    });
  }
  return results.slice(0, 5);
}

function extractCitedThemesFromRefs(refs: readonly string[]): string[] {
  const themes: string[] = [];
  for (const ref of refs) {
    // 典型格式：[ev_1] path/to/file.md L1-20 (doc_xxx)
    const stripped = ref.replace(/^\[[^\]]+\]\s*/, "").replace(/\s*\([^)]+\)\s*$/, "").replace(/\s+L\d+-\d+$/, "");
    const parts = stripped.replace(/\\/g, "/").split("/").filter((p) => p.length > 0);
    if (parts.length >= 2) {
      const dir = parts[parts.length - 2]!;
      if (dir.length >= 2 && dir.length <= 28 && !/^(src|docs|content|notes|files)$/i.test(dir)) {
        themes.push(dir);
        continue;
      }
    }
    const base = (parts[parts.length - 1] ?? "").replace(/\.[A-Za-z0-9]{1,8}$/, "").trim();
    if (base.length >= 2 && base.length <= 30) {
      themes.push(base);
    }
  }
  return themes;
}

/**
 * 纯程序化分析历史会话全貌（0 LLM 调用）：
 * 同时融合「用户提问」「Savalet 回复正文」「回复引用的文档指针」与「多轮纠偏反馈」，
 * 提炼高频探讨主题、沟通表达风格、协作习惯与明确约束。
 */
export function analyzeConversationHistoryProgrammatically(
  sessions: readonly ConversationProfileSource[],
): ProgrammaticCandidate[] {
  const validSessions = sessions.filter(
    (s) => s && Array.isArray(s.turns) && s.turns.some((t) => t.role === "user" && t.text.trim().length > 0),
  );
  if (validSessions.length === 0) return [];

  let totalUserTurns = 0;
  let totalAssistantTurns = 0;
  let multiTurnSessions = 0;
  let cjkChars = 0;
  let latinWords = 0;
  let assistantCodeBlockTurns = 0;
  let assistantTableOrListTurns = 0;

  const topicScores = new Map<string, { label: string; userHits: number; assistantHits: number }>();
  const citedThemeCounts = new Map<string, number>();
  const taskPatternCounts = new Map<string, { label: string; count: number }>();

  // 聚合跨会话的偏好/纠偏信号（按 key 归并，并记录命中次数和代表摘录）
  const ruleHits = new Map<
    string,
    {
      rule: PreferenceRule;
      hits: number;
      correctionHits: number;
      excerpt: string;
    }
  >();

  for (const session of validSessions) {
    let sessionUserTurns = 0;
    let prevWasAssistant = false;

    // 会话标题先验信号
    if (session.title) {
      for (const topic of DIALOGUE_TOPIC_DEFS) {
        if (topic.patterns.some((re) => re.test(session.title))) {
          const cur = topicScores.get(topic.id) ?? { label: topic.label, userHits: 0, assistantHits: 0 };
          cur.userHits += 1;
          topicScores.set(topic.id, cur);
        }
      }
    }

    for (const turn of session.turns) {
      const text = typeof turn.text === "string" ? turn.text.trim() : "";
      if (!text) continue;

      if (turn.role === "user") {
        totalUserTurns += 1;
        sessionUserTurns += 1;

        // 统计用户自然语言习惯（中文 vs 英文）
        const cjk = text.match(/[\u4e00-\u9fa5]/g);
        if (cjk) cjkChars += cjk.length;
        const latin = text.match(/[A-Za-z]{2,}/g);
        if (latin) latinWords += latin.length;

        // 主题信号（用户提问）
        for (const topic of DIALOGUE_TOPIC_DEFS) {
          if (topic.patterns.some((re) => re.test(text))) {
            const cur = topicScores.get(topic.id) ?? { label: topic.label, userHits: 0, assistantHits: 0 };
            cur.userHits += 2;
            topicScores.set(topic.id, cur);
          }
        }

        // 任务协作模式统计
        for (const task of TASK_PATTERN_DEFS) {
          if (task.pattern.test(text)) {
            const cur = taskPatternCounts.get(task.id) ?? { label: task.label, count: 0 };
            cur.count += 1;
            taskPatternCounts.set(task.id, cur);
          }
        }

        // 偏好与纠偏反馈分析（若紧跟在助手回复之后，视为多轮纠偏/明确反馈，权重更高）
        const isFollowUpCorrection =
          prevWasAssistant &&
          /(不要|别|算了|太|不够|改成|换成|优化|调整|精简|简洁|不好|廉价|混乱|闪烁|直接|先给|减少)/.test(text);

        const sentences = splitCleanSentences(text);
        for (const sentence of sentences) {
          if (isInterrogativeQuestion(sentence)) continue;
          for (const rule of PREFERENCE_RULES) {
            if (!rule.patterns.some((re) => re.test(sentence))) continue;
            const cur = ruleHits.get(rule.dimension) ?? {
              rule,
              hits: 0,
              correctionHits: 0,
              excerpt: sentence,
            };
            cur.hits += 1;
            if (isFollowUpCorrection) cur.correctionHits += 1;
            if (sentence.length > cur.excerpt.length && sentence.length <= 160) {
              cur.excerpt = sentence;
            }
            ruleHits.set(rule.dimension, cur);
          }
        }
        prevWasAssistant = false;
      } else if (turn.role === "assistant") {
        totalAssistantTurns += 1;

        // 从 Savalet 回复正文中挖掘探讨主题与方法上下文（权重略低于用户直述，但能补全短问句背后涉及的实际技术/方法领域）
        for (const topic of DIALOGUE_TOPIC_DEFS) {
          if (topic.patterns.some((re) => re.test(text))) {
            const cur = topicScores.get(topic.id) ?? { label: topic.label, userHits: 0, assistantHits: 0 };
            cur.assistantHits += 1;
            topicScores.set(topic.id, cur);
          }
        }

        // 分析 Savalet 回复结构特征（是否在持续交付代码块、对比表格、分点清单）
        if (/```[\s\S]+?```/.test(text)) assistantCodeBlockTurns += 1;
        if (/^(\s*[-*]\s|\s*\d+\.\s|\|.+\|)/m.test(text)) assistantTableOrListTurns += 1;

        // 分析 Savalet 回复引用的知识库文档指针
        if (Array.isArray(turn.evidence_refs) && turn.evidence_refs.length > 0) {
          for (const theme of extractCitedThemesFromRefs(turn.evidence_refs)) {
            citedThemeCounts.set(theme, (citedThemeCounts.get(theme) ?? 0) + 1);
          }
        }
        prevWasAssistant = true;
      }
    }

    if (sessionUserTurns >= 2) multiTurnSessions += 1;
  }

  const candidates: ProgrammaticCandidate[] = [];

  // ---- 对话条 1：高频探讨主题（结合用户提问 + Savalet 回复内容 + 引用资料） ----
  const rankedTopics = [...topicScores.values()]
    .map((t) => ({ label: t.label, score: t.userHits * 1.6 + t.assistantHits }))
    .filter((t) => t.score >= 2)
    .sort((a, b) => b.score - a.score);

  const topCitedThemes = [...citedThemeCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name]) => name);

  if (rankedTopics.length > 0) {
    const topNames = rankedTopics
      .slice(0, 3)
      .map((t) => `「${t.label}」`)
      .join("、");
    const citedPart =
      topCitedThemes.length > 0
        ? `，对话中频繁关联并查阅「${topCitedThemes.join("」「")}」等资料`
        : "";
    candidates.push({
      category: "interest",
      key: "dialogue_focus",
      value: `在近期 ${validSessions.length} 段历史对话（${totalUserTurns} 轮提问与助手回复）中，持续聚焦于 ${topNames} 等方向${citedPart}。`,
      confidence: Math.min(0.88, 0.68 + Math.min(0.2, validSessions.length / 15)),
      excerpt: `综合分析 ${validSessions.length} 段历史会话的用户提问、Savalet 回复与引用线索`,
      source_session_id: "conversation_synthesis",
    });
  }

  // ---- 对话条 2：沟通与表达风格（跨会话聚合，含语言习惯与回复格式偏好） ----
  const commHits = [...ruleHits.values()].filter((h) => h.rule.category === "communication");
  const commStatements: string[] = [];
  const commExcerpts: string[] = [];
  for (const hit of commHits.sort((a, b) => b.hits + b.correctionHits * 2 - (a.hits + a.correctionHits * 2))) {
    if (!commStatements.includes(hit.rule.statement)) {
      commStatements.push(hit.rule.statement);
    }
    if (commExcerpts.length < 2 && !commExcerpts.includes(hit.excerpt)) {
      commExcerpts.push(hit.excerpt);
    }
  }

  // 自动感知中英文混排表达习惯（即使未显式说“用中文回答”）
  const hasExplicitLangRule = commHits.some((h) => h.rule.key === "language_preference");
  if (!hasExplicitLangRule && cjkChars >= 20) {
    if (latinWords >= Math.max(4, Math.floor(cjkChars / 25))) {
      commStatements.push("日常习惯以中文为主进行交流，同时自然保留英文技术术语与标识");
    } else {
      commStatements.push("日常习惯使用简洁直白的中文进行交流");
    }
  }
  if (commStatements.length === 0 && totalAssistantTurns >= 2 && assistantTableOrListTurns / totalAssistantTurns >= 0.5) {
    commStatements.push("高频消费结构化分点与清单式回答，偏好条理清晰的归纳输出");
  }

  if (commStatements.length > 0) {
    candidates.push({
      category: "communication",
      key: "communication_style",
      value: `${commStatements.slice(0, 3).join("；")}。`,
      confidence: commHits.length > 0 ? 0.82 : 0.7,
      excerpt:
        commExcerpts.length > 0
          ? `历史对话反馈提炼：${commExcerpts.join(" / ").slice(0, 220)}`
          : `基于 ${validSessions.length} 段历史会话语言与问答结构统计`,
      source_session_id: "conversation_synthesis",
    });
  }

  // ---- 对话条 3：AI 协作与工作流模式（workflow / collaboration_pattern） ----
  const rankedTasks = [...taskPatternCounts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 2)
    .map((t) => t.label);

  if (validSessions.length >= 2 || totalUserTurns >= 3) {
    const collabTraits: string[] = [];
    if (rankedTasks.length > 0) {
      collabTraits.push(`高频使用 AI 协助完成${rankedTasks.join("、")}`);
    }
    if (multiTurnSessions >= Math.max(1, Math.ceil(validSessions.length * 0.4))) {
      collabTraits.push("习惯通过多轮追问与及时反馈逐步打磨方案，而非一次接受泛泛回答");
    }
    if (totalAssistantTurns >= 2 && assistantCodeBlockTurns / totalAssistantTurns >= 0.35) {
      collabTraits.push("重视可直接落地的代码片段与具体配置步骤");
    }
    if (collabTraits.length > 0) {
      candidates.push({
        category: "workflow",
        key: "collaboration_pattern",
        value: `${collabTraits.join("；")}。`,
        confidence: 0.76,
        excerpt: `基于 ${validSessions.length} 段历史对话（多轮会话 ${multiTurnSessions} 段、共 ${totalUserTurns} 轮交互）的协作模式分析`,
        source_session_id: "conversation_synthesis",
      });
    }
  }

  // ---- 对话条 4：明确约束与审美/工程红线（constraint / hard_constraints） ----
  const constraintHits = [...ruleHits.values()]
    .filter((h) => h.rule.category === "constraint")
    .sort((a, b) => b.hits + b.correctionHits * 2 - (a.hits + a.correctionHits * 2));

  if (constraintHits.length > 0) {
    const statements = [...new Set(constraintHits.map((h) => h.rule.statement))].slice(0, 3);
    const excerpts = [...new Set(constraintHits.map((h) => h.excerpt))].slice(0, 2).join(" / ");
    candidates.push({
      category: "constraint",
      key: "hard_constraints",
      value: `${statements.join("；")}。`,
      confidence: constraintHits.some((h) => h.correctionHits > 0) ? 0.86 : 0.78,
      excerpt: `基于历史对话纠偏与明确要求：${excerpts.slice(0, 220)}`,
      source_session_id: "conversation_synthesis",
    });
  }

  // ---- 对话条 5：编码偏好补充（仅当对话中显式表达了编码偏好时产出） ----
  const codingHits = [...ruleHits.values()].filter((h) => h.rule.category === "coding_style");
  if (codingHits.length > 0) {
    const statements = [...new Set(codingHits.map((h) => h.rule.statement))].slice(0, 3);
    const excerpts = [...new Set(codingHits.map((h) => h.excerpt))].slice(0, 2).join(" / ");
    candidates.push({
      category: "coding_style",
      key: "coding_conventions",
      value: `${statements.join("；")}。`,
      confidence: 0.8,
      excerpt: `基于历史对话中的技术选型与代码要求：${excerpts.slice(0, 220)}`,
      source_session_id: "conversation_synthesis",
    });
  }

  return candidates;
}
