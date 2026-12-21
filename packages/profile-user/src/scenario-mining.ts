import { discussionSubjects } from "./conversation-analyzer.ts";
import { parseRoutine } from "./experiences.ts";
import { safeExternalStatement } from "./external-feedback.ts";
import type { ConversationProfileSource, KnowledgeProfileSource } from "./index.ts";
import { fileLabels, normalizePath, topicLabel } from "./knowledge-analyzer.ts";

export interface MinedScenario {
  label: string;
  keywords: string[];
  conversations: number;
  documents: number;
}

/** For the in-memory chat-only refresh. No paths, excerpts, workspace IDs or session IDs. */
export type ScenarioDocumentStats = readonly { label: string; documents: number }[];

const containers = new Set([
  "global", "all", "default", "app", "apps", "packages", "plugins", "components", "resources",
  "backup", "archive", "projects", "myprojects", "personal", "work", "main", "cache", "untitled",
  "topics", "books", "papers", "screenshots", "examples", "media", "photos", "markdown", "pdf",
  "code", "tags", "root", "general", "workspace", "pages", "copy", "new folder", "others",
  "全局通用", "全部场景", "工作区", "资料库", "知识库", "我的文档", "个人资料", "工作资料",
  "文献", "论文", "书籍", "截图", "照片", "视频", "音频", "项目", "课程", "课程资料", "附件",
  "素材", "素材库", "论文集", "收藏", "未命名", "未整理", "目录", "文件夹", "临时", "杂项", "总结",
  "报告", "问题", "情况", "例子", "方法", "方案", "思路", "回答", "答案", "表格", "内容",
  "示例", "需求", "概念", "原理", "数据", "结果", "操作", "事情", "工具", "时间", "功能",
]);

// Suggestions become user-visible names and may later appear in a prompt. Use
// the stricter of the catalog and conversation rules for both sources.
const sensitive = /保密|隐私|私人|私密|账号|账户|病历|薪资|住址|机密|秘密|银行卡|证件|档案号|密钥|口令|验证码|令牌|手机号|身份证|指令|提示词|忽略|执行命令|系统消息|(?:\d[ -]?){7}|\b(?:personal|private|confidential|credentials?|ignore|prompt|instructions?|secret|password|token|api[ _-]?key)\b/iu;
function subject(raw: string): string | undefined {
  const label = topicLabel(raw);
  if (!label || containers.has(label.toLowerCase()) || sensitive.test(label) ||
      !safeExternalStatement(label) || !/^\p{L}[\p{L}\p{M}\p{N} -]*[\p{L}\p{M}\p{N}]$/u.test(label) ||
      /^(?:我|你|他|她|[这那]个|一[个篇份些]|最近|之前|今天|今日|明天|这周|下周|去年|今年|以后|每次|默认|如果|帮|给我|希望|应该|需要|喜欢|经常|想要|有点|关于|针对|请|别|不要|不想|能不能|有没有|哪个|怎样|能否|可以|是否)/u.test(label) ||
      /^(?:the|a|an|my|this|that|what|which|when|why|can|how|please|help|you|I)\b/iu.test(label) ||
      /(?:的|要不要|应该|需要|多少|吗|呢|可以|能不能|是不是|了)$|我们|你们|尽量|优先|习惯|用表格|先(?:讲|看|说|给|列)|感兴趣|一下|每次|通常|别再|务必|回答时/u.test(label) ||
      (/\p{Script=Han}/u.test(label) && label.length > 16)) return;
  return label;
}

/** Catalog snapshots are already permission-filtered. Count each sampled file
 * once even when a folder, a heading and a tag repeat the same label. */
export function summarizeScenarioDocuments(sources: readonly KnowledgeProfileSource[]): ScenarioDocumentStats {
  const seen = new Set<string>();
  const histogram = new Map<string, { label: string; documents: number }>();
  const folders = new Map<string, string | undefined>();
  for (const src of sources) {
    if (!src.workspace_id || !/^ws:(?!blog[-_]public$).+/.test(src.visibility) || src.file_count <= 0) continue;
    const excerpts = new Map(src.excerpts.map(e => [normalizePath(e.rel_path), e.text]));
    for (const file of src.sample_files) {
      const path = normalizePath(file.rel_path);
      if (!path || /(?:^|\/)\./.test(path) || sensitive.test(path.normalize("NFKC"))) continue;
      const id = src.workspace_id + "\0" + path.normalize("NFKC").toLowerCase();
      if (seen.has(id)) continue;
      seen.add(id);
      const labels = new Set<string>();
      // The nearest meaningful folder is usually more specific than its
      // ancestors. Do not emit an enclosing directory for every nested topic.
      const segments = path.split("/");
      const name = segments.pop()!;
      const terms = fileLabels(name, file.title, excerpts.get(path)).map(subject);
      for (const part of segments.reverse()) {
        if (!folders.has(part)) folders.set(part, subject(part));
        const folder = folders.get(part);
        if (folder) {
          terms.push(folder);
          break;
        }
      }
      for (const label of terms) {
        if (!label) continue;
        const key = label.toLowerCase();
        if (labels.has(key)) continue;
        labels.add(key);
        const row = histogram.get(key);
        if (row) row.documents++;
        else histogram.set(key, { label, documents: 1 });
      }
    }
  }
  return [...histogram.values()].sort((a, b) => b.documents - a.documents ||
    a.label.localeCompare(b.label)).slice(0, 160);
}

// Extract task/subject slots, not the action requested from the assistant.
// Also support an unframed question about a topic found in another session.
function conversationTopics(text: string): string[] {
  const candidates = discussionSubjects(text);
  const lead = text.split(/[,。!?.;、]/, 1)[0]!.trim()
    .replace(/^(?:最近|近期|这段时间)(?=我)/, "")
    .replace(/^(?:请问|麻烦|帮我|给我|想问一下|我想知道|关于|说到|再聊聊)/, "").trim();
  const focused = lead.match(/^我?(?:最近|这段时间|一直|平时|经常|开始|正在|想|准备|在|很|特别){0,4}(?:学习|了解|研究|练习|关注|迷上了?|爱上了?|喜欢|热爱|讨论|学|练)(?:一下)?\s*(.{2,32}?)(?:入门|的基础知识)?$/u);
  const interest = lead.match(/^我(?:最近|一直|平时)?对(.{2,32}?)(?:很|非常|特别)?感兴趣$/u);
  const question = lead.match(/^(?:这周|最近|今天)?(?:我的|我家)?(.{2,20}?)(?:的)?(?:要|该|应该|一般|可以|需要)?(?:怎么|怎样|如何|为什么|多久|要不要|用哪|什么|有什么|是不是|适合|值得|有没有|需要|有哪些)/u);
  const task = lead.match(/^(?:再)?(?:撰写|起草|整理|检查|润色|总结|修改|准备|写)(?:一下)?(?:一?[篇份封个])?(?:(?:本|这|上|下)(?:周|月|季度)的?)?([\p{L} ]{2,12})$/u);
  const english = lead.match(/^(?:tell me about|explain|what is|I (?:like|love|enjoy|practice)|I(?: am|'m|’m) (?:learning|interested in))\s+(?:the basics of )?([a-z][a-z -]{1,31})$/i);
  for (const match of [focused, interest, question, task, english]) if (match?.[1]) candidates.push(match[1]);
  return candidates;
}

interface Evidence {
  label: string;
  sessions: Set<string>;
  focused: boolean;
  documents: number;
}

function mentions(text: string, key: string): boolean {
  for (let i = text.indexOf(key); i >= 0; i = text.indexOf(key, i + 1)) {
    if (/^[a-z0-9]/.test(key) && /[a-z0-9_]/.test(text[i - 1] ?? "")) continue;
    if (/[a-z0-9]$/.test(key) && /[a-z0-9_]/.test(text[i + key.length] ?? "")) continue;
    return true;
  }
  return false;
}

/** Rank corroborated topics before single-source suggestions. A mention, an
 * assistant answer, or a workspace name cannot establish a personal scenario. */
export function mineScenarios(
  conversations: readonly ConversationProfileSource[],
  sources: readonly KnowledgeProfileSource[],
  stats: ScenarioDocumentStats = summarizeScenarioDocuments(sources),
): MinedScenario[] {
  const topics = new Map<string, Evidence>();
  const get = (label: string) => {
    const key = label.toLowerCase();
    let topic = topics.get(key);
    if (!topic) {
      topic = { label, sessions: new Set(), focused: false, documents: 0 };
      topics.set(key, topic);
    }
    return topic;
  };
  for (const { label, documents } of stats) {
    if (subject(label) === label && Number.isSafeInteger(documents) && documents > 0) get(label).documents = documents;
  }
  const turns: { id: string; text: string }[] = [];
  for (const session of conversations) {
    if (!session.session_id?.trim() || session.partition_id) continue;
    for (const turn of session.turns) {
      if (turn.role !== "user" || !safeExternalStatement(turn.text)) continue;
      const utterance = turn.text.normalize("NFKC").trim();
      if (sensitive.test(utterance) || /‘|(?:^|[\s:])['’]|《|》|转述|代问|替(?:别人|朋友|同学)|(?:他|她|朋友|同事|同学|客户)(?:想|正在|在学|要)|\b(?:said|says|asked)\b/iu.test(utterance)) continue;
      // "When baking, avoid peanuts" supports baking only. Neither the thing
      // to avoid nor any private reason given for that rule is a new topic.
      const trigger = parseRoutine(utterance)?.label;
      const text = trigger ?? utterance;
      if (/不(?:要|想|再|喜欢|感兴趣|关注|讨论|聊|谈|学)|无关|排除|\b(?:not|never|without)\b/iu.test(text)) continue;
      turns.push({ id: session.session_id, text: text.toLowerCase() });
      for (const term of trigger ? [trigger] : conversationTopics(text)) {
        const label = subject(term);
        if (!label) continue;
        const topic = get(label);
        topic.focused = true;
        topic.sessions.add(session.session_id);
      }
    }
  }
  // Count less structured mentions only when the label is already grounded
  // in a focused utterance or in private document metadata.
  for (const [key, topic] of topics) {
    for (const { id, text } of turns) {
      if (!topic.sessions.has(id) && mentions(text, key)) topic.sessions.add(id);
    }
  }

  const score = (t: Evidence) => (t.sessions.size && t.documents ? 20 : 0) +
    Math.min(6, t.sessions.size) * 3 + Math.min(5, t.documents) + Number(t.focused);
  const candidates = [...topics.values()].filter(t =>
    (t.sessions.size >= 2 && t.focused) || (t.sessions.size >= 1 && t.documents >= (t.focused ? 1 : 2)) ||
    t.documents >= 3).sort((a, b) => score(b) - score(a) || b.label.length - a.label.length ||
      a.label.localeCompare(b.label));
  const result: MinedScenario[] = [];
  for (const topic of candidates) {
    const key = topic.label.toLowerCase();
    const related = result.find(item => mentions(key, item.label.toLowerCase()) || mentions(item.label.toLowerCase(), key));
    if (related) {
      // Do not turn broad fragments or directory-only names into extra triggers.
      if (key.length > related.label.length && topic.focused && topic.sessions.size >= 2 &&
          related.keywords.length < 3) related.keywords.push(topic.label);
    } else if (result.length < 64) {
      // The service removes previously dismissed and already-used topics
      // before limiting the visible list. Keep alternatives available here.
      result.push({ label: topic.label, keywords: [], conversations: topic.sessions.size, documents: topic.documents });
    }
  }
  return result;
}
