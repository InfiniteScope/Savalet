import type { UserProfileCategory, UserProfileEntryMeta } from "@savalet/contracts";
import type { KnowledgeProfileSource } from "./index.ts";
import { classifyScenarioDomain, getDomainLabel, QUANTITATIVE_TOPIC } from "./domains.ts";

/** 程序化分析生成的候选画像条目（带智能划分的场景作用域）。 */
export interface ProgrammaticCandidate {
  scope: string;
  category: UserProfileCategory;
  key: string;
  label?: string;
  value: string;
  confidence: number;
  excerpt: string;
  source_session_id: string;
  meta?: UserProfileEntryMeta;
  observation_count?: number;
  session_ids?: string[];
}

interface DomainDef {
  id: string;
  label: string;
  targetScope: string;
  patterns: readonly RegExp[];
  /** Related explanatory tasks. These never count as evidence of a user's interests. */
  exampleTasks?: RegExp;
  /** Illustrations for the agent, not claims about the user. */
  examples?: string;
}

const DOMAIN_DEFS: readonly DomainDef[] = [
  {
    id: "math-modeling",
    examples: "用观测数据拟合曲线、在约束下做资源分配",
    label: "数学建模与统计分析",
    targetScope: "domain:math_modeling",
    exampleTasks: QUANTITATIVE_TOPIC,
    patterns: [
      /(数学建模|数模|五一杯|国赛|美赛|华数杯|亚太杯|统计建模|层次分析|主成分|熵权|灰色预测|时间序列|蒙特卡洛|规划模型|优化模型|数据清洗|显著性检验|方差分析|相关性分析|灵敏度分析|综合评价|拟合|预测模型|求解器|约束规划)/i,
      /\b(cp-?sat|or-?tools|mcm|icm|ahp|pca|topsis|arima|spss|stata|matlab|simplex|regression|clustering|kmeans|k-means|optimization|modeling|modelling|statistics)\b/i,
    ],
  },
  {
    id: "algorithm-cs",
    examples: "安排任务调度、规划路径",
    label: "算法与计算机基础",
    targetScope: "domain:math_modeling",
    patterns: [
      /(算法|数据结构|动态规划|图论|线段树|树状数组|并查集|最短路|数论|题解|复杂度|操作系统|计算机网络|计网|组成原理|编译原理|线性代数|概率论|离散数学|社区搜索)/i,
      /\b(algorithm|algo|leetcode|acm|icpc|tarjan|dijkstra|floyd|bfs|dfs|dp|graph|tree|heap|trie|community\s*search|cl-tree)\b/i,
    ],
  },
  {
    id: "ai-agent",
    examples: "召回文档、筛选候选答案",
    label: "人工智能与 Agent 工程",
    targetScope: "domain:ai_agent",
    patterns: [
      /(大模型|人工智能|智能体|多智能体|检索增强|向量检索|提示词|知识图谱|知识库|用户画像|深度学习|机器学习|神经网络|微调|强化学习|上下文工程|语义归纳)/i,
      /\b(llm|rag|agent|mcp|prompt|embedding|vector|transformer|pytorch|tensorflow|scikit-?learn|sklearn|nlp|fine-?tun|eval|openai|anthropic|deepseek|gemini|claude)\b/i,
    ],
  },
  {
    id: "academic-research",
    examples: "设计对照实验、筛选文献",
    label: "论文研读与学术研究",
    targetScope: "domain:math_modeling",
    patterns: [
      /(论文|文献|综述|调研|学术|实验记录|对比实验|开题|答辩|导师|期刊|顶会|参考文献|引用|方法论|实证研究)/i,
      /\b(paper|arxiv|survey|thesis|citation|dataset|benchmark|experiment|vldb|kdd|icde|sigmod|neurips|icml|acl|cvpr|osdi|ieee|bibtex|latex)\b/i,
    ],
  },
  {
    id: "systems-backend",
    examples: "分配连接池、调度请求队列",
    label: "系统架构与后端工程",
    targetScope: "domain:open_source",
    patterns: [
      /(开源|系统架构|系统设计|后端|守护进程|并发|存储引擎|数据库|索引|服务端|部署|容器|网络协议|缓存|性能优化|安全边界|鉴权|审计|沙箱)/i,
      /\b(rust|tokio|sqlite|fts5|ipc|daemon|backend|microservice|distributed|docker|nginx|caddy|linux|grpc|http|rest|api|server|database|storage|cache|rbac|csp|ssrf)\b/i,
    ],
  },
  {
    id: "frontend-design",
    examples: "设计界面层级、安排交互反馈",
    label: "前端交互与视觉设计",
    targetScope: "domain:design_ui",
    patterns: [
      /(前端|界面|交互|视觉设计|设计系统|组件|布局|排版|可视化|桌面端|原型|主题切换|瑞士风格|包豪斯)/i,
      /\b(react|vue|nextjs|next\.js|vite|tailwind|css|html|svg|canvas|webui|tauri|electron|frontend|ui|ux|design|typography|echarts|d3)\b/i,
    ],
  },
  {
    id: "writing-blog",
    label: "技术写作与博客沉淀",
    targetScope: "domain:writing",
    patterns: [
      /(博客|随笔|专栏|复盘|交接|路线图|教程|指南|读书笔记|知识管理|个人效率|日志)/i,
      /\b(blog|essay|journal|handover|roadmap|tutorial|guide|readme|changelog|markdown|obsidian|hexo|hugo)\b/i,
    ],
  },
];

/**
 * A matching topic can suggest an analogy, never a skill level. Match only
 * published taxonomy labels and return a constant, not text from either source.
 */
export function corroboratedTopic(
  knowledge: string, discussion: string, domain: string, query: string,
): Pick<DomainDef, "label" | "examples"> | undefined {
  // Read only the topic slots of current and legacy synthesis templates.
  if (!/^(?:资料中有|长期深耕的核心方向|核心关注[：:])/.test(knowledge)) return;
  const labels = knowledge.split(/跨「|（覆盖|[；;。]/)[0]!;
  const topicList = discussion.match(/^(?:最近聊过|在近期.{1,100}持续聚焦于)\s*((?:「[^」]+」、?){1,4})/u)?.[1];
  if (!topicList) return;
  const topics = topicList.match(/「[^」]+」/g) ?? [];
  const common = DOMAIN_DEFS.filter(d => d.targetScope === domain && labels.includes(d.label) &&
    topics.some(topic => d.patterns.some(pattern => pattern.test(topic))));
  // A formula can also be syntax in a spreadsheet or a chemical equation.
  // In those settings require direct topical support, not a quantitative word.
  const notation = /电子表格|表格公式|化学(?:反应|方程|式)|配平|\b(?:excel|sheets|chemical|spreadsheet)\b/i.test(query);
  // A shared broad scope ("research" in particular) isn't enough to tie a
  // paper, book or career question to a specific example from another field.
  return common.find(d => d.patterns.some(pattern => pattern.test(query))) ??
    (notation ? undefined : common.find(d => d.exampleTasks?.test(query)));
}

interface LanguageDef {
  id: string;
  label: string;
  domain: "open_source" | "math_modeling" | "design_ui";
  extensions: readonly string[];
}

const LANGUAGE_DEFS: readonly LanguageDef[] = [
  { id: "python", label: "Python", domain: "math_modeling", extensions: ["py", "ipynb", "pyi"] },
  { id: "typescript", label: "TypeScript", domain: "open_source", extensions: ["ts", "tsx", "mts", "cts"] },
  { id: "rust", label: "Rust", domain: "open_source", extensions: ["rs"] },
  { id: "matlab", label: "MATLAB", domain: "math_modeling", extensions: ["m", "mlx", "mat"] },
  { id: "javascript", label: "JavaScript", domain: "open_source", extensions: ["js", "jsx", "mjs", "cjs"] },
  { id: "latex", label: "LaTeX", domain: "math_modeling", extensions: ["tex", "bib", "cls", "sty"] },
  { id: "cpp", label: "C/C++", domain: "open_source", extensions: ["cpp", "cc", "cxx", "c", "h", "hpp"] },
  { id: "java", label: "Java", domain: "open_source", extensions: ["java"] },
  { id: "go", label: "Go", domain: "open_source", extensions: ["go"] },
  { id: "r", label: "R", domain: "math_modeling", extensions: ["r", "rmd"] },
  { id: "sql", label: "SQL", domain: "open_source", extensions: ["sql"] },
  { id: "shell", label: "Shell / PowerShell", domain: "open_source", extensions: ["sh", "bash", "zsh", "ps1"] },
  { id: "web-style", label: "HTML / CSS", domain: "design_ui", extensions: ["html", "htm", "css", "scss"] },
];

interface ToolDef {
  label: string;
  domain: "open_source" | "math_modeling" | "design_ui" | "ai_agent";
  filePattern?: RegExp;
  contentPattern: RegExp;
}

const TOOL_DEFS: readonly ToolDef[] = [
  {
    label: "NumPy / Pandas / SciPy 数据科学栈",
    domain: "math_modeling",
    contentPattern: /\b(numpy|pandas|scipy|matplotlib|seaborn|statsmodels|openpyxl|scikit-?learn|sklearn)\b/i,
  },
  {
    label: "PyTorch / 深度学习框架",
    domain: "ai_agent",
    contentPattern: /\b(torch|pytorch|tensorflow|keras|transformers|huggingface|cuda)\b/i,
  },
  {
    label: "React / Vite 前端生态",
    domain: "design_ui",
    filePattern: /vite\.config\.|tsconfig\.json/i,
    contentPattern: /\b(react|react-dom|vite|tailwindcss|@vitejs)\b/i,
  },
  {
    label: "Node.js / pnpm 工程体系",
    domain: "open_source",
    filePattern: /(^|\/)(package\.json|pnpm-workspace\.yaml|pnpm-lock\.yaml)$/i,
    contentPattern: /\b(node:fs|node:http|node:test|pnpm|tsx|esbuild)\b/i,
  },
  {
    label: "Rust / Cargo 工具链",
    domain: "open_source",
    filePattern: /(^|\/)(Cargo\.toml|Cargo\.lock)$/i,
    contentPattern: /\b(tokio|serde|rusqlite|clap|axum|reqwest|tauri)\b/i,
  },
  {
    label: "SQLite / 本地检索存储",
    domain: "open_source",
    contentPattern: /\b(sqlite|fts5|rusqlite|better-sqlite3|wal)\b/i,
  },
  {
    label: "Jupyter Notebook 实验流",
    domain: "math_modeling",
    filePattern: /\.ipynb$/i,
    contentPattern: /"nbformat"|"cell_type":\s*"code"/i,
  },
  {
    label: "LaTeX 学术排版",
    domain: "math_modeling",
    filePattern: /\.(tex|bib)$/i,
    contentPattern: /\\documentclass|\\begin\{equation\}|\\usepackage|\\cite\{/i,
  },
  {
    label: "MATLAB 数值计算与仿真",
    domain: "math_modeling",
    filePattern: /\.(m|mlx)$/i,
    contentPattern: /\b(linspace|polyfit|fmincon|linprog|ode45|subplot|xlsread|readtable)\b/i,
  },
  {
    label: "Canvas 2D / 数据可视化",
    domain: "design_ui",
    contentPattern: /\b(canvas|getContext\(['"]2d['"]\)|echarts|d3\.|plotly|matplotlib)\b/i,
  },
  {
    label: "Docker / Linux 部署工具",
    domain: "open_source",
    filePattern: /(^|\/)(Dockerfile|docker-compose\.ya?ml|Makefile)$/i,
    contentPattern: /\b(docker|dockerfile|nginx|caddy|systemd|ubuntu)\b/i,
  },
];

const GENERIC_DIR_NAMES = new Set([
  "src", "lib", "dist", "build", "out", "docs", "doc", "notes", "note", "posts", "post",
  "content", "assets", "static", "public", "img", "imgs", "image", "images", "fig", "figs",
  "figure", "figures", "files", "file", "data", "misc", "other", "others", "tmp", "temp",
  "test", "tests", "attachment", "attachments", "附件", "图片", "资料", "其他", "文档", "代码",
]);

function getExtension(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

function getMeaningfulDir(relPath: string): string | null {
  const parts = relPath
    .replace(/\\/g, "/")
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p !== ".");
  if (parts.length <= 1) return null;
  for (const segment of parts.slice(0, -1)) {
    const clean = segment.replace(/^[\d._-\s]+/, "").trim() || segment;
    if (clean.length < 2 || clean.length > 36) continue;
    if (GENERIC_DIR_NAMES.has(segment.toLowerCase()) || GENERIC_DIR_NAMES.has(clean.toLowerCase())) {
      continue;
    }
    return segment;
  }
  return null;
}

function classifyFormatGroup(ext: string, mime: string): string {
  if (ext === "md" || ext === "mdx" || ext === "txt" || mime.includes("markdown") || mime === "text/plain") {
    return "Markdown/文本笔记";
  }
  if (ext === "pdf" || mime === "application/pdf") {
    return "PDF 学术/参考文档";
  }
  if (["doc", "docx", "ppt", "pptx"].includes(ext)) {
    return "Office 报告/演示稿";
  }
  if (["xls", "xlsx", "csv", "tsv", "json", "yaml", "yml"].includes(ext)) {
    return "表格与结构化数据";
  }
  if (
    [
      "py", "ipynb", "ts", "tsx", "js", "jsx", "rs", "m", "mlx",
      "cpp", "c", "h", "hpp", "java", "go", "r", "sql", "sh", "ps1", "css", "html",
    ].includes(ext)
  ) {
    return "代码与实验脚本";
  }
  if (["tex", "bib", "cls"].includes(ext)) {
    return "LaTeX 学术源码";
  }
  return "其他资料";
}

/**
 * 纯程序化分析用户的私有知识库（0 LLM 调用）：
 * 自动将知识库中的发现智能划分到「全局通用」与细分场景领域（开源项目与代码工程、数学建模与科研分析、界面与视觉设计等）。
 */
export function analyzeKnowledgeSourcesProgrammatically(
  sources: readonly KnowledgeProfileSource[],
  nowMs: number = Date.now(),
): ProgrammaticCandidate[] {
  const privateSources = sources.filter(
    (src) => src && src.file_count > 0 && !src.visibility.startsWith("blog-public"),
  );
  if (privateSources.length === 0) return [];

  const totalFiles = privateSources.reduce((sum, src) => sum + Math.max(src.file_count, src.sample_files.length), 0);

  const domainScores = new Map<string, { label: string; targetScope: string; score: number; hits: number }>();
  const langCounts = new Map<string, { label: string; domain: LanguageDef["domain"]; count: number }>();
  const toolCounts = new Map<string, { label: string; domain: ToolDef["domain"]; score: number }>();
  const formatCounts = new Map<string, number>();

  let sampledFileCount = 0;
  let hasFrontmatter = 0;
  let hasLatexMath = 0;
  let hasCodeBlocks = 0;
  let hasTests = 0;
  let hasReadmeOrDocs = 0;

  const recentCutoffMs = nowMs - 30 * 24 * 60 * 60 * 1000;
  const recentFiles: Array<{ workspace: string; rel_path: string; dir: string | null; ts: number }> = [];

  const scoreText = (text: string, weight: number, countHit: boolean): void => {
    if (!text) return;
    for (const def of DOMAIN_DEFS) {
      if (def.patterns.some((re) => re.test(text))) {
        const cur = domainScores.get(def.id) ?? {
          label: def.label,
          targetScope: def.targetScope,
          score: 0,
          hits: 0,
        };
        cur.score += weight;
        if (countHit) cur.hits += 1;
        domainScores.set(def.id, cur);
      }
    }
  };

  for (const src of privateSources) {
    const wsPrior = Math.max(2, Math.min(18, Math.round(Math.log2(src.file_count + 1) * 2.5)));
    scoreText(src.workspace_name, wsPrior, false);

    for (const file of src.sample_files) {
      sampledFileCount += 1;
      const relPath = file.rel_path ?? "";
      const ext = getExtension(relPath);
      const mime = file.mime ?? "";

      scoreText(`${relPath} ${file.title ?? ""}`, 2.5, true);

      const dir = getMeaningfulDir(relPath);

      const group = classifyFormatGroup(ext, mime);
      formatCounts.set(group, (formatCounts.get(group) ?? 0) + 1);

      if (ext) {
        for (const lang of LANGUAGE_DEFS) {
          if (lang.extensions.includes(ext)) {
            const cur = langCounts.get(lang.id) ?? { label: lang.label, domain: lang.domain, count: 0 };
            cur.count += 1;
            langCounts.set(lang.id, cur);
            break;
          }
        }
      }

      for (const tool of TOOL_DEFS) {
        if (tool.filePattern && tool.filePattern.test(relPath)) {
          const cur = toolCounts.get(tool.label) ?? { label: tool.label, domain: tool.domain, score: 0 };
          cur.score += 3;
          toolCounts.set(tool.label, cur);
        }
      }

      if (/(\.test\.|\.spec\.|test_[^/]+\.py|\/tests?\/)/i.test(relPath)) hasTests += 1;
      if (/(^|\/)(readme|changelog|architecture|handover|roadmap|decisions)\.(md|txt)$/i.test(relPath)) {
        hasReadmeOrDocs += 1;
      }

      if (file.source_updated_at) {
        const parsed = Date.parse(file.source_updated_at);
        if (Number.isFinite(parsed) && parsed >= recentCutoffMs) {
          recentFiles.push({ workspace: src.workspace_name, rel_path: relPath, dir, ts: parsed });
        }
      }
    }

    for (const ex of src.excerpts) {
      const text = ex.text ?? "";
      if (!text.trim()) continue;
      scoreText(`${ex.rel_path}\n${text}`, 4.5, true);

      for (const tool of TOOL_DEFS) {
        if (tool.contentPattern.test(text)) {
          const cur = toolCounts.get(tool.label) ?? { label: tool.label, domain: tool.domain, score: 0 };
          cur.score += 2;
          toolCounts.set(tool.label, cur);
        }
      }

      const fenceRe = /```(python|py|typescript|ts|rust|matlab|latex|tex|cpp|c\+\+|sql|bash|shell|r)\b/gi;
      let match: RegExpExecArray | null;
      while ((match = fenceRe.exec(text)) !== null) {
        hasCodeBlocks += 1;
        const rawLang = match[1]!.toLowerCase();
        const mapped =
          rawLang === "py"
            ? "python"
            : rawLang === "ts"
              ? "typescript"
              : rawLang === "tex"
                ? "latex"
                : rawLang === "c++"
                  ? "cpp"
                  : rawLang === "bash"
                    ? "shell"
                    : rawLang;
        const def = LANGUAGE_DEFS.find((l) => l.id === mapped);
        if (def) {
          const cur = langCounts.get(def.id) ?? { label: def.label, domain: def.domain, count: 0 };
          cur.count += 1;
          langCounts.set(def.id, cur);
        }
      }

      if (/^---\r?\n[\s\S]{4,400}\r?\n---/.test(text)) hasFrontmatter += 1;
      if (/\$\$[\s\S]+?\$\$|\\frac\{|\\sum_|\\begin\{align/.test(text)) hasLatexMath += 1;
    }
  }

  const candidates: ProgrammaticCandidate[] = [];

  // ---- 1) 全局总览：核心研究与关注领域（global / primary_domains） ----
  const rankedDomains = [...domainScores.values()]
    .filter((d) => d.score >= 3)
    .sort((a, b) => b.score - a.score);

  // 文件量和关键词命中数仅用于排序，不能换算成专业程度或兴趣占比。
  if (rankedDomains.length > 0) {
    const topics = rankedDomains.slice(0, 4).map(d => d.label).join("、");
    candidates.push({
      scope: "global",
      category: "interest",
      key: "primary_domains",
      value: `资料中有${topics}相关内容。`,
      confidence: 0.7,
      excerpt: `来自 ${privateSources.length} 个私有工作区的 ${sampledFileCount || totalFiles} 份资料。只反映资料分布。`,
      source_session_id: "knowledge_synthesis",
    });
  }

  // ---- 2) 近期活跃重心（按近期更新文档自动归属最匹配场景或 global） ----
  if (recentFiles.length >= 2) {
    const recentThemeCounts = new Map<string, number>();
    const recentJoinedText: string[] = [];
    for (const item of recentFiles) {
      const label = item.dir ? `${item.workspace} / ${item.dir}` : item.workspace;
      recentThemeCounts.set(label, (recentThemeCounts.get(label) ?? 0) + 1);
      recentJoinedText.push(`${item.workspace} ${item.rel_path}`);
    }
    const topRecent = [...recentThemeCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, count]) => `「${name}」（${count} 份）`);
    const recentScope = classifyScenarioDomain(recentJoinedText.slice(0, 20).join(" "));
    candidates.push({
      scope: recentScope,
      category: "interest",
      key: "recent_focus",
      value: `近 30 天有文档更新的目录包括 ${topRecent.join("、")}（新增或更新 ${recentFiles.length} 份文档）。`,
      confidence: 0.8,
      excerpt: `近 30 天文档更新统计（${recentFiles.length} 份，归类至「${getDomainLabel(recentScope)}」）`,
      source_session_id: "knowledge_synthesis",
    });
  }

  // ---- 3) 按细分场景拆分技术栈与工具偏好 ----
  const rankedLangs = [...langCounts.values()].filter((l) => l.count >= 1).sort((a, b) => b.count - a.count);
  const totalLangHits = rankedLangs.reduce((s, l) => s + l.count, 0);
  const rankedTools = [...toolCounts.values()].filter((t) => t.score >= 2).sort((a, b) => b.score - a.score);

  const openSourceLangs = rankedLangs.filter((l) => l.domain === "open_source");
  const openSourceTools = rankedTools.filter((t) => t.domain === "open_source");
  const modelingLangs = rankedLangs.filter((l) => l.domain === "math_modeling");
  const modelingTools = rankedTools.filter((t) => t.domain === "math_modeling");
  const uiTools = rankedTools.filter((t) => t.domain === "design_ui");

  // 3a. 开源项目与代码工程专属技术栈（domain:open_source / tech_stack）
  if (openSourceLangs.length > 0 || openSourceTools.length > 0 || hasTests >= 2) {
    const parts: string[] = [];
    if (openSourceLangs.length > 0) {
      parts.push(`代码里有 ${openSourceLangs.slice(0, 4).map((l) => l.label).join("、")}`);
    } else if (rankedLangs.length > 0) {
      parts.push(`代码里以 ${rankedLangs.slice(0, 3).map((l) => l.label).join("、")} 为主`);
    }
    if (openSourceTools.length > 0) {
      parts.push(`项目中出现过 ${openSourceTools.slice(0, 3).map((t) => t.label).join("、")}`);
    }
    if (hasTests >= 2) {
      parts.push("仓库中有测试文件");
    }
    candidates.push({
      scope: "domain:open_source",
      category: "coding_style",
      key: "tech_stack",
      value: `${parts.join("；")}。`,
      confidence: Math.min(0.9, 0.72 + Math.min(0.18, totalLangHits / 25)),
      excerpt: `基于源码文件、工程配置与测试目录归纳（归类至「开源项目与代码工程」）`,
      source_session_id: "knowledge_synthesis",
    });
  } else if (rankedLangs.length > 0 || rankedTools.length > 0) {
    // 若知识库主要是建模/科研代码而无典型开源工程语言，仍保留 tech_stack 在最相关领域
    const langDesc = rankedLangs.slice(0, 4).map((l) => l.label).join("、");
    const toolDesc = rankedTools.slice(0, 3).map((t) => t.label).join("、");
    candidates.push({
      scope: modelingLangs.length > 0 ? "domain:math_modeling" : "domain:open_source",
      category: "coding_style",
      key: "tech_stack",
      value: `代码资料涉及 ${langDesc || toolDesc}${langDesc && toolDesc ? `，搭配 ${toolDesc}` : ""}。`,
      confidence: 0.78,
      excerpt: `基于代码文件与文档片段统计`,
      source_session_id: "knowledge_synthesis",
    });
  }

  // 3b. 数学建模与科研分析专属工具与方法栈（domain:math_modeling / modeling_tooling）
  const hasMathDomain =
    (domainScores.get("math-modeling")?.score ?? 0) >= 3 ||
    (domainScores.get("academic-research")?.score ?? 0) >= 3;
  if (hasMathDomain && (modelingLangs.length > 0 || modelingTools.length > 0 || hasLatexMath >= 1)) {
    const parts: string[] = [];
    if (modelingLangs.length > 0) {
      parts.push(`建模与科研脚本中有 ${modelingLangs.slice(0, 4).map((l) => l.label).join("、")}`);
    }
    if (modelingTools.length > 0) {
      parts.push(`资料中还出现了 ${modelingTools.slice(0, 3).map((t) => t.label).join("、")}`);
    }
    if (hasLatexMath >= 1) {
      parts.push("文档中有 LaTeX 公式");
    }
    candidates.push({
      scope: "domain:math_modeling",
      category: "coding_style",
      key: "modeling_tooling",
      value: `${parts.join("；")}。`,
      confidence: 0.84,
      excerpt: `基于数学建模与论文目录的脚本、LaTeX 与科学计算依赖统计`,
      source_session_id: "knowledge_synthesis",
    });
  }

  // 3c. 界面与视觉设计工程栈（仅当存在明确前端/可视化目录特征时生成）
  if (uiTools.length > 0 && (domainScores.get("frontend-design")?.score ?? 0) >= 3) {
    candidates.push({
      scope: "domain:design_ui",
      category: "coding_style",
      key: "ui_engineering",
      value: `前端资料中出现过 ${uiTools.slice(0, 3).map((t) => t.label).join("、")}。`,
      confidence: 0.78,
      excerpt: `基于前端组件、Canvas/样式配置与文档摘录特征`,
      source_session_id: "knowledge_synthesis",
    });
  }

  // ---- 4) 全局知识组织与文档习惯（global / knowledge_workflow） ----
  const rankedFormats = [...formatCounts.entries()]
    .filter(([group]) => group !== "其他资料")
    .sort((a, b) => b[1] - a[1]);
  const totalFormatFiles = [...formatCounts.values()].reduce((s, n) => s + n, 0);

  if (rankedFormats.length > 0 && totalFormatFiles > 0) {
    const topFormatDesc = rankedFormats
      .slice(0, 3)
      .map(([group]) => group)
      .join("、");
    const habits: string[] = [];
    if (privateSources.length >= 2) habits.push("资料分布在多个工作区");
    if (hasLatexMath >= 1) habits.push("含数学公式");
    if (hasCodeBlocks >= 1) habits.push("含代码块");
    if (hasFrontmatter >= 1) habits.push("含 Frontmatter 元数据");
    if (hasReadmeOrDocs >= 1) habits.push("含项目说明文档");

    const habitText = habits.length > 0 ? `；${habits.slice(0, 3).join("，")}` : "";
    candidates.push({
      scope: "global",
      category: "workflow",
      key: "knowledge_workflow",
      value: `已收录的资料以 ${topFormatDesc} 为主${habitText}。`,
      confidence: 0.78,
      excerpt: `基于 ${totalFormatFiles} 份已索引文件的载体结构与排版习惯分析`,
      source_session_id: "knowledge_synthesis",
    });
  }

  return candidates;
}
