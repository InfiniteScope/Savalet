import type { UserProfileCategory } from "@savalet/contracts";
import type { KnowledgeProfileSource } from "./index.ts";

/** 程序化分析生成的候选画像条目。 */
export interface ProgrammaticCandidate {
  category: UserProfileCategory;
  key: string;
  value: string;
  confidence: number;
  excerpt: string;
  source_session_id: string;
}

interface DomainDef {
  id: string;
  label: string;
  patterns: readonly RegExp[];
}

const DOMAIN_DEFS: readonly DomainDef[] = [
  {
    id: "math-modeling",
    label: "数学建模与统计分析",
    patterns: [
      /(数学建模|数模|五一杯|国赛|美赛|华数杯|亚太杯|统计建模|层次分析|主成分|熵权|灰色预测|时间序列|蒙特卡洛|规划模型|优化模型|数据清洗|显著性检验|方差分析|相关性分析|灵敏度分析|综合评价|拟合|预测模型)/i,
      /\b(mcm|icm|ahp|pca|topsis|arima|spss|stata|matlab|simplex|regression|clustering|kmeans|k-means|optimization|modeling|modelling|statistics)\b/i,
    ],
  },
  {
    id: "algorithm-cs",
    label: "算法与计算机基础",
    patterns: [
      /(算法|数据结构|动态规划|图论|线段树|树状数组|并查集|最短路|数论|题解|复杂度|操作系统|计算机网络|计网|组成原理|编译原理|线性代数|概率论|离散数学|社区搜索)/i,
      /\b(algorithm|algo|leetcode|acm|icpc|tarjan|dijkstra|floyd|bfs|dfs|dp|graph|tree|heap|trie|community\s*search|cl-tree)\b/i,
    ],
  },
  {
    id: "ai-agent",
    label: "人工智能与 Agent 工程",
    patterns: [
      /(大模型|人工智能|智能体|多智能体|检索增强|向量检索|提示词|知识图谱|知识库|用户画像|深度学习|机器学习|神经网络|微调|强化学习|上下文工程|语义归纳)/i,
      /\b(llm|rag|agent|mcp|prompt|embedding|vector|transformer|pytorch|tensorflow|scikit-?learn|sklearn|nlp|fine-?tun|eval|openai|anthropic|deepseek|gemini|claude)\b/i,
    ],
  },
  {
    id: "academic-research",
    label: "论文研读与学术研究",
    patterns: [
      /(论文|文献|综述|调研|学术|实验记录|对比实验|开题|答辩|导师|期刊|顶会|参考文献|引用|方法论|实证研究)/i,
      /\b(paper|arxiv|survey|thesis|citation|dataset|benchmark|experiment|vldb|kdd|icde|sigmod|neurips|icml|acl|cvpr|osdi|ieee|bibtex|latex)\b/i,
    ],
  },
  {
    id: "systems-backend",
    label: "系统架构与后端工程",
    patterns: [
      /(系统架构|系统设计|后端|守护进程|并发|存储引擎|数据库|索引|服务端|部署|容器|网络协议|缓存|性能优化|安全边界|鉴权|审计|沙箱)/i,
      /\b(rust|tokio|sqlite|fts5|ipc|daemon|backend|microservice|distributed|docker|nginx|caddy|linux|grpc|http|rest|api|server|database|storage|cache|rbac|csp|ssrf)\b/i,
    ],
  },
  {
    id: "frontend-design",
    label: "前端交互与视觉设计",
    patterns: [
      /(前端|界面|交互|视觉设计|设计系统|组件|布局|排版|可视化|桌面端|原型|主题切换|瑞士风格|包豪斯)/i,
      /\b(react|vue|nextjs|next\.js|vite|tailwind|css|html|svg|canvas|webui|tauri|electron|frontend|ui|ux|design|typography|echarts|d3)\b/i,
    ],
  },
  {
    id: "writing-blog",
    label: "技术写作与博客沉淀",
    patterns: [
      /(博客|随笔|专栏|复盘|交接|路线图|教程|指南|读书笔记|知识管理|个人效率|日志)/i,
      /\b(blog|essay|journal|handover|roadmap|tutorial|guide|readme|changelog|markdown|obsidian|hexo|hugo)\b/i,
    ],
  },
];

interface LanguageDef {
  id: string;
  label: string;
  extensions: readonly string[];
  codeHints?: readonly RegExp[];
}

const LANGUAGE_DEFS: readonly LanguageDef[] = [
  { id: "python", label: "Python", extensions: ["py", "ipynb", "pyi"] },
  { id: "typescript", label: "TypeScript", extensions: ["ts", "tsx", "mts", "cts"] },
  { id: "rust", label: "Rust", extensions: ["rs"] },
  { id: "matlab", label: "MATLAB", extensions: ["m", "mlx", "mat"] },
  { id: "javascript", label: "JavaScript", extensions: ["js", "jsx", "mjs", "cjs"] },
  { id: "latex", label: "LaTeX", extensions: ["tex", "bib", "cls", "sty"] },
  { id: "cpp", label: "C/C++", extensions: ["cpp", "cc", "cxx", "c", "h", "hpp"] },
  { id: "java", label: "Java", extensions: ["java"] },
  { id: "go", label: "Go", extensions: ["go"] },
  { id: "r", label: "R", extensions: ["r", "rmd"] },
  { id: "sql", label: "SQL", extensions: ["sql"] },
  { id: "shell", label: "Shell / PowerShell", extensions: ["sh", "bash", "zsh", "ps1"] },
  { id: "web-style", label: "HTML / CSS", extensions: ["html", "htm", "css", "scss"] },
];

interface ToolDef {
  label: string;
  filePattern?: RegExp;
  contentPattern: RegExp;
}

const TOOL_DEFS: readonly ToolDef[] = [
  {
    label: "NumPy / Pandas / SciPy 数据科学栈",
    contentPattern: /\b(numpy|pandas|scipy|matplotlib|seaborn|statsmodels|openpyxl|scikit-?learn|sklearn)\b/i,
  },
  {
    label: "PyTorch / 深度学习框架",
    contentPattern: /\b(torch|pytorch|tensorflow|keras|transformers|huggingface|cuda)\b/i,
  },
  {
    label: "React / Vite 前端生态",
    filePattern: /vite\.config\.|tsconfig\.json/i,
    contentPattern: /\b(react|react-dom|vite|tailwindcss|@vitejs)\b/i,
  },
  {
    label: "Node.js / pnpm 工程体系",
    filePattern: /(^|\/)(package\.json|pnpm-workspace\.yaml|pnpm-lock\.yaml)$/i,
    contentPattern: /\b(node:fs|node:http|node:test|pnpm|tsx|esbuild)\b/i,
  },
  {
    label: "Rust / Cargo 工具链",
    filePattern: /(^|\/)(Cargo\.toml|Cargo\.lock)$/i,
    contentPattern: /\b(tokio|serde|rusqlite|clap|axum|reqwest|tauri)\b/i,
  },
  {
    label: "SQLite / 本地检索存储",
    contentPattern: /\b(sqlite|fts5|rusqlite|better-sqlite3|wal)\b/i,
  },
  {
    label: "Jupyter Notebook 实验流",
    filePattern: /\.ipynb$/i,
    contentPattern: /"nbformat"|"cell_type":\s*"code"/i,
  },
  {
    label: "LaTeX 学术排版",
    filePattern: /\.(tex|bib)$/i,
    contentPattern: /\\documentclass|\\begin\{equation\}|\\usepackage|\\cite\{/i,
  },
  {
    label: "MATLAB 数值计算与仿真",
    filePattern: /\.(m|mlx)$/i,
    contentPattern: /\b(linspace|polyfit|fmincon|linprog|ode45|subplot|xlsread|readtable)\b/i,
  },
  {
    label: "Canvas 2D / 数据可视化",
    contentPattern: /\b(canvas|getContext\(['"]2d['"]\)|echarts|d3\.|plotly|matplotlib)\b/i,
  },
  {
    label: "Docker / Linux 部署工具",
    filePattern: /(^|\/)(Dockerfile|docker-compose\.ya?ml|Makefile)$/i,
    contentPattern: /\b(docker|dockerfile|nginx|caddy|systemd|ubuntu)\b/i,
  },
];

const GENERIC_DIR_NAMES = new Set([
  "src",
  "lib",
  "dist",
  "build",
  "out",
  "docs",
  "doc",
  "notes",
  "note",
  "posts",
  "post",
  "content",
  "assets",
  "static",
  "public",
  "img",
  "imgs",
  "image",
  "images",
  "fig",
  "figs",
  "figure",
  "figures",
  "files",
  "file",
  "data",
  "misc",
  "other",
  "others",
  "tmp",
  "temp",
  "test",
  "tests",
  "attachment",
  "attachments",
  "附件",
  "图片",
  "资料",
  "其他",
  "文档",
  "代码",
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

function formatShare(part: number, total: number): string {
  if (total <= 0) return "";
  const pct = Math.round((part / total) * 100);
  return pct >= 5 ? `（约 ${pct}%）` : "";
}

/**
 * 纯程序化分析用户的私有知识库（0 LLM 调用）：
 * 综合工作区名称、全量文件目录树、扩展名分布、时间戳活跃度与代表性文本摘录，
 * 生成高可读性、结构化的长期用户画像草稿。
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
  const workspaceNames = privateSources.map((src) => src.workspace_name).filter((n) => n.trim().length > 0);

  // 1) 领域打分（融合工作区名、路径/文件名、标题与正文摘录）
  const domainScores = new Map<string, { label: string; score: number; hits: number }>();
  const dirCounts = new Map<string, number>();
  const langCounts = new Map<string, { label: string; count: number }>();
  const toolCounts = new Map<string, number>();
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
        const cur = domainScores.get(def.id) ?? { label: def.label, score: 0, hits: 0 };
        cur.score += weight;
        if (countHit) cur.hits += 1;
        domainScores.set(def.id, cur);
      }
    }
  };

  for (const src of privateSources) {
    // 工作区名给适量先验权重（按规模对数缩放，避免小工作区盖过大工作区）
    const wsPrior = Math.max(2, Math.min(18, Math.round(Math.log2(src.file_count + 1) * 2.5)));
    scoreText(src.workspace_name, wsPrior, false);

    for (const file of src.sample_files) {
      sampledFileCount += 1;
      const relPath = file.rel_path ?? "";
      const ext = getExtension(relPath);
      const mime = file.mime ?? "";

      // 文件路径与标题领域信号
      const pathAndTitle = `${relPath} ${file.title ?? ""}`;
      scoreText(pathAndTitle, 2.5, true);

      // 重要子目录统计
      const dir = getMeaningfulDir(relPath);
      if (dir) {
        dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
      }

      // 文档载体统计
      const group = classifyFormatGroup(ext, mime);
      formatCounts.set(group, (formatCounts.get(group) ?? 0) + 1);

      // 编程语言统计
      if (ext) {
        for (const lang of LANGUAGE_DEFS) {
          if (lang.extensions.includes(ext)) {
            const cur = langCounts.get(lang.id) ?? { label: lang.label, count: 0 };
            cur.count += 1;
            langCounts.set(lang.id, cur);
            break;
          }
        }
      }

      // 工具/清单文件信号
      for (const tool of TOOL_DEFS) {
        if (tool.filePattern && tool.filePattern.test(relPath)) {
          toolCounts.set(tool.label, (toolCounts.get(tool.label) ?? 0) + 3);
        }
      }

      // 工程与笔记习惯信号
      if (/(\.test\.|\.spec\.|test_[^/]+\.py|\/tests?\/)/i.test(relPath)) {
        hasTests += 1;
      }
      if (/(^|\/)(readme|changelog|architecture|handover|roadmap|decisions)\.(md|txt)$/i.test(relPath)) {
        hasReadmeOrDocs += 1;
      }

      // 近期活跃文档
      if (file.source_updated_at) {
        const parsed = Date.parse(file.source_updated_at);
        if (Number.isFinite(parsed) && parsed >= recentCutoffMs) {
          recentFiles.push({
            workspace: src.workspace_name,
            rel_path: relPath,
            dir,
            ts: parsed,
          });
        }
      }
    }

    // 正文摘录信号（更高语义密度）
    for (const ex of src.excerpts) {
      const text = ex.text ?? "";
      if (!text.trim()) continue;
      scoreText(`${ex.rel_path}\n${text}`, 4.5, true);

      for (const tool of TOOL_DEFS) {
        if (tool.contentPattern.test(text)) {
          toolCounts.set(tool.label, (toolCounts.get(tool.label) ?? 0) + 2);
        }
      }
      // 从摘录中识别代码围栏语言（例如 Markdown 笔记里贴的 ```python / ```ts / ```rust）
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
          const cur = langCounts.get(def.id) ?? { label: def.label, count: 0 };
          cur.count += 1;
          langCounts.set(def.id, cur);
        }
      }

      if (/^---\r?\n[\s\S]{4,400}\r?\n---/.test(text)) hasFrontmatter += 1;
      if (/\$\$[\s\S]+?\$\$|\\frac\{|\\sum_|\\begin\{align/.test(text)) hasLatexMath += 1;
    }
  }

  const candidates: ProgrammaticCandidate[] = [];

  // ---- 条目 1：核心研究与关注领域（interest / primary_domains） ----
  const rankedDomains = [...domainScores.values()]
    .filter((d) => d.score >= 3)
    .sort((a, b) => b.score - a.score);
  const totalDomainScore = rankedDomains.reduce((s, d) => s + d.score, 0);

  const topDirs = [...dirCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name]) => name);

  if (rankedDomains.length > 0) {
    const primaryList = rankedDomains
      .slice(0, 4)
      .map((d) => `${d.label}${formatShare(d.score, totalDomainScore)}`)
      .join("、");
    const wsHighlight = workspaceNames.slice(0, 4).join("」「");
    const dirSuffix =
      topDirs.length > 0 ? `；高频专题目录包括「${topDirs.slice(0, 3).join("」「")}」` : "";
    candidates.push({
      category: "interest",
      key: "primary_domains",
      value: `长期深耕的核心领域为：${primaryList}。当前跨「${wsHighlight}」等 ${privateSources.length} 个私有工作区沉淀约 ${totalFiles} 份资料${dirSuffix}。`,
      confidence: Math.min(0.92, 0.72 + Math.min(0.2, sampledFileCount / 200)),
      excerpt: `程序化扫描 ${privateSources.length} 个私有工作区、${sampledFileCount || totalFiles} 份文件目录与正文特征`,
      source_session_id: "knowledge_synthesis",
    });
  } else {
    const wsHighlight = workspaceNames.slice(0, 5).join("、");
    const dirPart = topDirs.length > 0 ? `，代表专题目录包括 ${topDirs.slice(0, 4).join("、")}` : "";
    candidates.push({
      category: "interest",
      key: "primary_domains",
      value: `长期维护的个人私有知识库涵盖：${wsHighlight}（共 ${totalFiles} 份资料${dirPart}）。`,
      confidence: 0.74,
      excerpt: `程序化扫描私有工作区：${wsHighlight}`,
      source_session_id: "knowledge_synthesis",
    });
  }

  // ---- 条目 2：近期活跃重心（interest / recent_focus） ----
  if (recentFiles.length >= 2) {
    const recentThemeCounts = new Map<string, number>();
    for (const item of recentFiles) {
      const label = item.dir ? `${item.workspace} / ${item.dir}` : item.workspace;
      recentThemeCounts.set(label, (recentThemeCounts.get(label) ?? 0) + 1);
    }
    const topRecent = [...recentThemeCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, count]) => `「${name}」（${count} 份）`);
    candidates.push({
      category: "interest",
      key: "recent_focus",
      value: `近 30 天内的活跃重心集中在 ${topRecent.join("、")}，共新增或更新 ${recentFiles.length} 份文档，可优先围绕这些近期主题展开协作。`,
      confidence: 0.8,
      excerpt: `基于近 30 天文档修改时间统计（共 ${recentFiles.length} 份近期更新文件）`,
      source_session_id: "knowledge_synthesis",
    });
  }

  // ---- 条目 3：编程语言与工具技术栈（coding_style / tech_stack） ----
  const rankedLangs = [...langCounts.values()]
    .filter((l) => l.count >= 1)
    .sort((a, b) => b.count - a.count);
  const totalLangHits = rankedLangs.reduce((s, l) => s + l.count, 0);
  const rankedTools = [...toolCounts.entries()]
    .filter(([, score]) => score >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([label]) => label);

  if (rankedLangs.length > 0 || rankedTools.length > 0) {
    const parts: string[] = [];
    if (rankedLangs.length > 0) {
      const langDesc = rankedLangs
        .slice(0, 4)
        .map((l) => `${l.label}${totalLangHits >= 5 ? formatShare(l.count, totalLangHits) : ""}`)
        .join("、");
      parts.push(`常用编程语言与标记栈以 ${langDesc} 为主`);
    }
    if (rankedTools.length > 0) {
      parts.push(`高频使用的工具与生态包括 ${rankedTools.join("、")}`);
    }
    if (hasTests >= 2) {
      parts.push("代码仓库注重自动化单元测试覆盖");
    }
    candidates.push({
      category: "coding_style",
      key: "tech_stack",
      value: `${parts.join("；")}。给出代码示例或工程方案时优先匹配该技术栈。`,
      confidence: Math.min(0.9, 0.7 + Math.min(0.2, (totalLangHits + rankedTools.length * 2) / 30)),
      excerpt: `基于源码文件类型、工程清单与文档代码片段统计（语言样本 ${totalLangHits} 处）`,
      source_session_id: "knowledge_synthesis",
    });
  }

  // ---- 条目 4：知识组织与文档工作流（workflow / knowledge_workflow） ----
  const rankedFormats = [...formatCounts.entries()]
    .filter(([group]) => group !== "其他资料")
    .sort((a, b) => b[1] - a[1]);
  const totalFormatFiles = [...formatCounts.values()].reduce((s, n) => s + n, 0);

  if (rankedFormats.length > 0 && totalFormatFiles > 0) {
    const topFormatDesc = rankedFormats
      .slice(0, 3)
      .map(([group, count]) => `${group}${formatShare(count, totalFormatFiles)}`)
      .join("、");
    const habits: string[] = [];
    if (privateSources.length >= 2) habits.push("习惯按主题与项目分区管理资料");
    if (hasLatexMath >= 1) habits.push("文档中常包含 LaTeX 数学公式与定量推导");
    if (hasCodeBlocks >= 1) habits.push("笔记注重结合可执行代码示例");
    if (hasFrontmatter >= 1) habits.push("使用结构化前置元数据（Frontmatter）归档文档");
    if (hasReadmeOrDocs >= 1) habits.push("重视架构说明、交接文档与决策沉淀");

    const habitText = habits.length > 0 ? `；${habits.slice(0, 3).join("，")}` : "";
    candidates.push({
      category: "workflow",
      key: "knowledge_workflow",
      value: `日常知识库以 ${topFormatDesc} 为主要载体${habitText}。`,
      confidence: 0.78,
      excerpt: `基于 ${totalFormatFiles} 份已索引文件的载体结构与排版特征分析`,
      source_session_id: "knowledge_synthesis",
    });
  }

  return candidates;
}
