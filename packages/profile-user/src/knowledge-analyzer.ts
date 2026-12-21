import type { UserProfileCategory, UserProfileEntryMeta } from "@savalet/contracts";
import type { KnowledgeProfileSource } from "./index.ts";
import { QUANTITATIVE_TOPIC } from "./domains.ts";
import { safeSubject } from "./interests.ts";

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

// Only for old, already reviewed snapshots. Never use these labels to classify
// new documents. The topics below are the bounded vocabulary sent by older apps.
const LEGACY_TOPICS = [
  { label: "数学建模与统计分析", scope: "domain:math_modeling", pattern: /(?:数学|统计)建模|统计分析|数据分析|\b(?:modelling|modeling|statistics)\b/i, related: QUANTITATIVE_TOPIC },
  { label: "算法与计算机基础", scope: "domain:math_modeling", pattern: /算法|数据结构|计算机基础|\balgorithms?\b/i },
  { label: "人工智能与 Agent 工程", scope: "domain:ai_agent", pattern: /大模型|人工智能|智能体|向量检索|\b(?:llm|rag|agent)\b/i },
  { label: "论文研读与学术研究", scope: "domain:math_modeling", pattern: /论文|文献|学术研究|\b(?:thesis|research)\b/i },
  { label: "系统架构与后端工程", scope: "domain:open_source", pattern: /系统架构|后端|数据库|\b(?:backend|database)\b/i },
  { label: "前端交互与视觉设计", scope: "domain:design_ui", pattern: /前端|界面|视觉设计|\b(?:frontend|ui|ux)\b/i },
  { label: "技术写作与博客沉淀", scope: "domain:writing", pattern: /技术写作|博客|\bblog\b/i },
];

const TOPIC_PREFIX = "多份资料中出现了";

/** Only the current query may supply a new label to an external task hint. */
export function corroboratedTopic(
  knowledge: string, discussion: string, domain: string, query: string,
): { label: string; examples?: string } | undefined {
  const topicList = discussion.match(/^(?:最近聊过|在近期.{1,100}持续聚焦于)\s*((?:「[^」]+」、?){1,4})/u)?.[1];
  if (!topicList) return;
  if (knowledge.startsWith(TOPIC_PREFIX)) {
    for (const [, label] of knowledge.matchAll(/「([^」]{2,32})」/gu)) {
      if (!label || topicLabel(label) !== label) continue;
      // Don't match a fragment inside a longer Latin word. Keep the user's
      // present wording, never copy a path or private topic list into a hint.
      const term = new RegExp("(?<![a-z0-9_])" + label + "(?![a-z0-9_])", "iu");
      const match = term.exec(query);
      if (match && term.test(topicList)) return { label: match[0] };
    }
    return;
  }
  if (!/^(?:资料中有|长期深耕的核心方向|核心关注[：:])/.test(knowledge)) return;
  const labels = knowledge.split(/跨「|（覆盖|[；;。]/)[0]!;
  const common = LEGACY_TOPICS.filter(d => d.scope === domain && labels.includes(d.label) && d.pattern.test(topicList));
  const direct = common.find(d => d.pattern.test(query));
  const notation = /电子表格|表格公式|化学(?:反应|方程|式)|配平|\b(?:excel|sheets|chemical|spreadsheet)\b/i.test(query);
  const match = direct ?? (notation ? undefined : common.find(d => d.related?.test(query)));
  return match ? { label: match.label } : undefined;
}

const GENERIC_NAMES = new Set([
  "src", "lib", "dist", "build", "out", "docs", "doc", "notes", "note", "posts", "post",
  "content", "assets", "static", "public", "img", "imgs", "image", "images", "fig", "figs",
  "figure", "figures", "files", "file", "data", "misc", "other", "others", "tmp", "temp",
  "test", "tests", "node_modules", "readme", "index", "desktop", "downloads", "documents",
  "attachment", "attachments", "附件", "图片", "资料", "其他", "文档", "代码", "文件", "备份",
  "归档", "未分类", "下载", "桌面", "新建文件夹", "个人", "工作", "学习", "笔记", "记录",
]);

export function topicLabel(raw: string): string | undefined {
  const label = raw.normalize("NFKC").trim().replace(/ +/g, " ");
  if (label.length > 32 || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} _-]+$/u.test(label) ||
      !/\p{L}.*\p{L}/u.test(label) || !safeSubject(label)) return;
  const base = label.replace(/^[\d _-]+/, "").toLowerCase();
  if (GENERIC_NAMES.has(base) || /^(?:\d+[年月日])+$|^[\da-f]{12,}$/i.test(label) ||
      /^(?:gh[pousr]|github_pat|sk)[_-]|^[a-z0-9]{20,}$/i.test(label) ||
      /(?:指令|忽略|提示词|系统消息|执行命令|请|手机号|账号|身份证|机密)|\b(?:ignore|instruction|system|secret|prompt|token|password)\b/iu.test(label)) return;
  return label;
}

export function normalizePath(raw: string): string | undefined {
  const path = raw.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+/g, "/");
  if (!path || /^(?:\/|[a-z]:)|(?:^|\/)\.\.(?:\/|$)|\/$|[\x00-\x1f]/i.test(path)) return;
  return path;
}

/** A directory, structured title or explicit tag is a lead, not a personal interest. */
export function fileLabels(path: string, title?: string, excerpt?: string): string[] {
  const segments = path.split("/");
  const name = segments.pop()!.replace(/\.[^.]+$/, "");
  const labels = new Map<string, string>();
  const add = (value: string) => {
    const label = topicLabel(value);
    if (label) labels.set(label.toLowerCase(), label);
    return Boolean(label);
  };
  for (const segment of segments) if (add(segment)) break;
  for (const text of [name, title]) {
    const prefix = text?.match(/^(?:【([^】]+)】|(.+?)(?:[：:｜|—_]| - |-(?=\d|\p{Script=Han})))/u);
    if (prefix) add(prefix[1] ?? prefix[2]!);
  }
  // Only simple, explicit metadata. Neither the body nor repeated words in
  // an excerpt may create additional votes for a document.
  const header = excerpt?.slice(0, 700).match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u)?.[1];
  const tags = header?.match(/^(?:tags|标签):[ \t]*\[([^\]\r\n]+)\]/imu)?.[1];
  if (tags) for (const tag of tags.split(/[,，]/u).slice(0, 5)) add(tag.trim().replace(/^["']|["']$/g, ""));
  return [...labels.values()];
}

const SOURCE_LANGUAGES = new Map<string, string>([
  ["py", "Python"], ["pyi", "Python"], ["rs", "Rust"], ["go", "Go"], ["java", "Java"],
  ["ts", "TypeScript"], ["tsx", "TypeScript"], ["mts", "TypeScript"], ["cts", "TypeScript"],
  ["js", "JavaScript"], ["jsx", "JavaScript"], ["mjs", "JavaScript"], ["cjs", "JavaScript"],
  ["cpp", "C++"], ["cc", "C++"], ["cxx", "C++"], ["hpp", "C++"], ["c", "C"], ["cs", "C#"],
  ["r", "R"], ["sql", "SQL"], ["rb", "Ruby"], ["swift", "Swift"], ["kt", "Kotlin"],
  ["sh", "Shell"], ["bash", "Bash"], ["ps1", "PowerShell"], ["php", "PHP"],
  ["html", "HTML"], ["css", "CSS"], ["tex", "TeX"], ["ipynb", "Jupyter Notebook"],
]);

function formatLabel(ext: string, mime: string, language?: string): string | undefined {
  if (mime.startsWith("image/") || /^(?:png|jpe?g|webp|tiff?|gif|heic|svg|avif)$/.test(ext)) return "图片";
  if (mime.startsWith("audio/") || /^(?:mp3|wav|flac|m4a|aac|ogg)$/.test(ext)) return "音频";
  if (mime.startsWith("video/") || /^(?:mp4|mov|mkv|webm|avi)$/.test(ext)) return "视频";
  if (mime === "application/pdf" || ext === "pdf") return "PDF";
  if (/^(?:xls[xm]?|csv|tsv|ods|numbers)$/.test(ext)) return "表格";
  if (/^(?:pptx?|odp)$/.test(ext)) return "演示文稿";
  if (/^(?:docx?|odt|rtf|pages)$/.test(ext)) return "文档";
  if (/^(?:epub|mobi|azw3)$/.test(ext)) return "电子书";
  if (/^(?:json|ya?ml|toml|xml)$/.test(ext)) return "结构化数据";
  if (language) return "源码与脚本";
  if (mime.includes("markdown") || /^(?:md|mdx|markdown)$/.test(ext)) return "Markdown";
  if (mime.startsWith("text/") || ext === "txt") return "文本";
}

type Counts = Map<string, { label: string; count: number }>;

function count(counts: Counts, label: string): void {
  const key = label.toLowerCase();
  const prior = counts.get(key);
  if (prior) prior.count += 1;
  else counts.set(key, { label, count: 1 });
}

function top(counts: Counts, limit: number, minimum = 1) {
  return [...counts.values()].filter(item => item.count >= minimum)
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, limit);
}

/** Local-only observations from unique private catalog rows. No default subject or skill. */
export function analyzeKnowledgeSourcesProgrammatically(
  sources: readonly KnowledgeProfileSource[],
  nowMs: number = Date.now(),
): ProgrammaticCandidate[] {
  const seen = new Set<string>();
  const topics: Counts = new Map();
  const recentTopics: Counts = new Map();
  const languages: Counts = new Map();
  const formats: Counts = new Map();
  let recentCount = 0;
  for (const src of sources) {
    if (!src || !src.workspace_id || src.file_count <= 0 || !src.visibility || src.visibility.startsWith("blog-public")) continue;
    const excerpts = new Map(src.excerpts.map(e => [normalizePath(e.rel_path), e.text]));
    for (const file of src.sample_files) {
      const path = normalizePath(file.rel_path);
      if (!path) continue;
      const id = src.workspace_id + "\0" + path;
      if (seen.has(id)) continue;
      seen.add(id);
      const ext = path.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? "";
      const mime = file.mime?.toLowerCase() ?? "";
      const language = /^(?:video|audio|image)\//.test(mime) ? undefined : SOURCE_LANGUAGES.get(ext);
      if (language) count(languages, language);
      const format = formatLabel(ext, mime, language);
      if (format) count(formats, format);
      const updated = Date.parse(file.source_updated_at ?? "");
      const recent = updated <= nowMs && updated >= nowMs - 30 * 86_400_000;
      if (recent) recentCount++;
      for (const label of fileLabels(path, file.title, excerpts.get(path))) {
        count(topics, label);
        if (recent) count(recentTopics, label);
      }
    }
  }
  if (seen.size < 2) return [];
  const candidates: ProgrammaticCandidate[] = [];
  const observe = (key: string, category: UserProfileCategory, value: string, excerpt: string) => {
    candidates.push({ scope: "global", category, key, value, excerpt, confidence: 0.8, source_session_id: "knowledge_synthesis" });
  };
  const subjectLabels = (items: Counts) => top(items, 4, 2).map(t => "「" + t.label + "」").join("、");
  const counts = (items: Counts) => top(items, 4).map(t => t.label + "（" + t.count + " 份）").join("、");
  const labels = subjectLabels(topics);
  if (labels) observe("primary_domains", "interest", TOPIC_PREFIX + labels + "。",
    "抽样 " + seen.size + " 份资料。每个词至少见于两份资料的目录、标题或标签，仅反映收录内容。");
  if (recentCount >= 2) {
    const recent = subjectLabels(recentTopics);
    observe("recent_focus", "interest", "样本中有 " + recentCount + " 份资料在近 30 天更新" +
      (recent ? "，其中多次出现" + recent : "") + "。", "按文件修改时间统计，包含导入资料。");
  }
  if (languages.size) observe("tech_stack", "coding_style", "样本中的源码与脚本包括 " + counts(languages) + "。",
    "按文件类型统计，不推断使用习惯或熟练程度。");
  if (formats.size) observe("knowledge_workflow", "workflow", "样本中有 " + counts(formats) + "。",
    "按 " + seen.size + " 份资料的文件类型统计。");
  return candidates;
}
