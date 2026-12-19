/**
 * 设置中心 -> 使用帮助（仅主人可见、按需加载的离线参考面板）。
 *
 * - 顶部提供「入门指引」四步概览、品牌线稿与重看入口，直接透传宿主 onReplayGuide；
 * - 支持中英双语实时搜索，覆盖常见任务分组步骤与可键盘展开的 FAQ；
 * - 提供真实设置页直达跳转（模型、快捷键、跨端接入、安全、常规等），零外部依赖。
 */

import { Fragment, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { t } from "../lib/i18n.ts";
import { formatKeyComboParts } from "../lib/shortcuts.ts";
import type { UiLanguage } from "../lib/theme.ts";
import type { SettingsTab } from "./SettingsModal.tsx";
import "./UsageHelp.css";

export interface UsageHelpProps {
  language: UiLanguage;
  canManage: boolean;
  guideLinesShortcut: string;
  onNavigateTab: (tab: SettingsTab) => void;
  onReplayGuide: () => void;
}

type TextPart =
  | string
  | { readonly term: string }
  | { readonly kbd: string };

interface JumpTarget {
  readonly tab: SettingsTab;
  readonly zh: string;
  readonly en: string;
}

interface OnboardingOverviewStep {
  readonly num: string;
  readonly title: { readonly zh: string; readonly en: string };
  readonly desc: { readonly zh: string; readonly en: string };
}

interface HelpWorkflow {
  readonly id: string;
  readonly index: string;
  readonly title: { readonly zh: string; readonly en: string };
  readonly summary: { readonly zh: string; readonly en: string };
  readonly steps: {
    readonly zh: ReadonlyArray<ReadonlyArray<TextPart>>;
    readonly en: ReadonlyArray<ReadonlyArray<TextPart>>;
  };
  readonly jumps: ReadonlyArray<JumpTarget>;
  readonly keywords: string;
}

interface HelpFaqItem {
  readonly id: string;
  readonly question: { readonly zh: string; readonly en: string };
  readonly answer: { readonly zh: string; readonly en: string };
  readonly jump?: JumpTarget;
  readonly keywords: string;
}

function partsToPlainText(parts: ReadonlyArray<TextPart>): string {
  return parts
    .map((part) => {
      if (typeof part === "string") return part;
      return "term" in part ? part.term : part.kbd;
    })
    .join("");
}

function renderParts(parts: ReadonlyArray<TextPart>) {
  return parts.map((part, idx) => {
    if (typeof part === "string") {
      return <Fragment key={idx}>{part}</Fragment>;
    }
    if ("term" in part) {
      return (
        <span key={idx} className="sv-help-term">
          {part.term}
        </span>
      );
    }
    return (
      <kbd key={idx} className="sv-help-kbd">
        {part.kbd}
      </kbd>
    );
  });
}

const ONBOARDING_STEPS: ReadonlyArray<OnboardingOverviewStep> = [
  {
    num: "01",
    title: { zh: "配置模型", en: "Set up a model" },
    desc: { zh: "在「模型与 RAG」接入对话模型", en: "Connect a chat model in Models & RAG" },
  },
  {
    num: "02",
    title: { zh: "添加目录", en: "Add folders" },
    desc: { zh: "在右侧「知识库」挂载目录或选分区", en: "Attach folders or choose a partition" },
  },
  {
    num: "03",
    title: { zh: "点引用看证据", en: "Inspect evidence" },
    desc: { zh: "提问后点角标，右侧对照原文", en: "Click citations to view source slices" },
  },
  {
    num: "04",
    title: { zh: "修正偏好", en: "Tune preferences" },
    desc: { zh: "在左侧「用户画像」管理风格与术语", en: "Review style and terms in Profile" },
  },
];

const QUICK_JUMPS: ReadonlyArray<JumpTarget> = [
  { tab: "models", zh: "模型与 RAG", en: "Models & RAG" },
  { tab: "shortcuts", zh: "快捷键", en: "Shortcuts" },
  { tab: "interop", zh: "Agent 接入", en: "Agent Interop" },
  { tab: "security", zh: "安全与权限", en: "Security" },
  { tab: "general", zh: "常规", en: "General" },
];

function buildWorkflows(guideLinesKeyParts: readonly string[]): ReadonlyArray<HelpWorkflow> {
  const guideKbdParts: TextPart[] = guideLinesKeyParts.flatMap((key, idx) =>
    idx > 0 ? [" + ", { kbd: key }] : [{ kbd: key }],
  );

  return [
    {
      id: "folders-scope",
    index: "01",
    title: {
      zh: "添加目录与范围",
      en: "Folders & Scope",
    },
    summary: {
      zh: "挂载资料并限定当前对话的检索范围。",
      en: "Attach folders and narrow active chat retrieval.",
    },
    steps: {
      zh: [
        [
          "右侧",
          { term: "知识库" },
          "点",
          { term: "添加目录" },
          "或",
          { term: "粘贴路径" },
          "加入分区；也可在输入框右侧工作区菜单快速挂载。",
        ],
        [
          "分组仅整理视图，分区决定范围。点分区",
          { term: "用于对话" },
          "限定检索，点顶部范围标签恢复",
          { term: "全部知识库" },
          "。",
        ],
        [
          "开启输入框",
          { term: "仅知识库" },
          "后仅依据本地资料作答，无证据时直接提示不足。",
        ],
      ],
      en: [
        [
          "In ",
          { term: "Knowledge" },
          ", click ",
          { term: "Add Folder" },
          " or ",
          { term: "Paste Path" },
          " to add to a partition, or attach from the composer workspace menu.",
        ],
        [
          "Groups organize display only; partitions control scope. Click ",
          { term: "Use" },
          " on a partition, or click the top scope pill to return to ",
          { term: "All Workspaces" },
          ".",
        ],
        [
          "Enable ",
          { term: "KB Only" },
          " in the composer to stay strictly grounded in local files and report missing evidence.",
        ],
      ],
    },
    jumps: [
      { tab: "storage", zh: "默认笔记与存储", en: "Storage" },
      { tab: "models", zh: "模型与 RAG", en: "Models & RAG" },
    ],
    keywords:
      "添加目录 挂载 文件夹 粘贴路径 分区 分组 范围 全部知识库 仅知识库 索引 workspace folder partition group scope kb only index rag",
  },
  {
    id: "citations-sources",
    index: "02",
    title: {
      zh: "引用与原文来源",
      en: "Citations & Sources",
    },
    summary: {
      zh: "核对回答角标与文档原文切片。",
      en: "Verify citation badges against source slices.",
    },
    steps: {
      zh: [
        [
          "点击正文引用角标定位右侧",
          { term: "证据" },
          "原文，再次点击取消选中；悬停不会触发滚动。",
        ],
        [
          "按 ",
          ...guideKbdParts,
          " 或顶栏按钮开关",
          { term: "证据辅助线" },
          "，连线对照正文与来源。",
        ],
        [
          "文档预览可切",
          { term: "大纲" },
          "、原文切片与",
          { term: "批注" },
          "；默认连线与引用密度可在设置调整。",
        ],
      ],
      en: [
        [
          "Click a citation badge to jump to ",
          { term: "Evidence" },
          "; click again to deselect. Hover never scrolls the right panel.",
        ],
        [
          "Press ",
          ...guideKbdParts,
          " or the topbar toggle for ",
          { term: "citation guide lines" },
          ".",
        ],
        [
          "Inspect ",
          { term: "Outline" },
          ", source slices, and ",
          { term: "Annotations" },
          " in previews; tune defaults and citation density in Settings.",
        ],
      ],
    },
    jumps: [
      { tab: "general", zh: "常规", en: "General" },
      { tab: "instructions", zh: "引用密度", en: "Instructions" },
      { tab: "shortcuts", zh: "快捷键", en: "Shortcuts" },
    ],
    keywords:
      "引用 来源 证据 角标 原文 切片 辅助线 连线 大纲 批注 快捷键 citation source evidence slice guide lines outline annotation shortcut",
  },
  {
    id: "preferences-profile",
    index: "03",
    title: {
      zh: "偏好与用户画像",
      en: "Preferences & Profile",
    },
    summary: {
      zh: "管理术语、表达风格与个人指令。",
      en: "Control terms, tone, and owner instructions.",
    },
    steps: {
      zh: [
        [
          "左侧",
          { term: "用户画像" },
          "可手动录入术语、语境与规则，手动条目优先且不被覆盖。",
        ],
        [
          "自动归纳与外部 Agent 建议仅入",
          { term: "待审建议" },
          "草稿，确认后生效；可在安全设置暂停自动归纳。",
        ],
        [
          "回答风格、输出语言与全局指令位于",
          { term: "指令与性格" },
          "，仅对主人会话生效。",
        ],
      ],
      en: [
        [
          "Add explicit terms, context, or rules in ",
          { term: "Profile" },
          "; manual entries stay top priority and are never overwritten.",
        ],
        [
          "Auto-extracted and external-agent suggestions land in ",
          { term: "Drafts" },
          " until confirmed; pause extraction anytime in Security.",
        ],
        [
          "Tone, output language, and global prompts live in ",
          { term: "Instructions" },
          " for authenticated owner sessions only.",
        ],
      ],
    },
    jumps: [
      { tab: "instructions", zh: "指令与性格", en: "Instructions" },
      { tab: "security", zh: "安全与权限", en: "Security" },
    ],
    keywords:
      "偏好 控制 用户画像 术语 简称 草稿 待审 指令 性格 提示词 prompt profile preference draft terminology tone custom instructions",
  },
  {
    id: "discover-digest",
    index: "04",
    title: {
      zh: "「发现」知识简报",
      en: "Discover Digest",
    },
    summary: {
      zh: "本地筛选公开论文与博客并存为笔记。",
      en: "Filter papers and blogs locally, then save notes.",
    },
    steps: {
      zh: [
        [
          "左侧",
          { term: "发现" },
          "点",
          { term: "兴趣与来源" },
          "选择论文、博客或 Hacker News。可选每日更新。主题留空可浏览全部，最多添加 12 项。",
        ],
        [
          "打开",
          { term: "离线翻译" },
          "，优先导入 Firefox 的英译简中语言包，只下载缺少的部分（完整包约 41 MB）。中断后可继续，安装后可离线使用。桌面版也能选中英文，右键翻译或引用到对话。",
        ],
        [
          "按 / 在本机搜索，用 J、K 上下选文。论文缺少摘要时先点「获取摘要」，再按 T 翻译。可用",
          { term: "稍后阅读" },
          "和",
          { term: "隐藏" },
          "整理列表。",
        ],
        [
          "点",
          { term: "存为笔记" },
          "或",
          { term: "AI 总结" },
          "编辑后入库。主动选用已配置模型翻译时会发送标题和摘要，总结发送文章正文。Hacker News 支持保存链接。",
        ],
      ],
      en: [
        [
          "In ",
          { term: "Discover" },
          ", click ",
          { term: "Interests & sources" },
          " to choose sources and optional daily updates. Add up to 12 topics or leave them blank to browse everything.",
        ],
        [
          "Open ",
          { term: "Offline translation" },
          " to reuse compatible Firefox files and download any missing parts of the English to Simplified Chinese pack (41 MB total). Downloads can resume. On desktop, right-click selected text to translate or quote it in chat.",
        ],
        [
          "Search locally with / and navigate with J and K. Use Load abstract for title-only papers, then T to translate. Organize entries using ",
          { term: "Save" },
          " or ",
          { term: "Hide" },
          ".",
        ],
        [
          "Use ",
          { term: "Save note" },
          " or ",
          { term: "AI summary" },
          " to edit before indexing. Choosing your configured model sends titles and excerpts. Summaries send article text. Hacker News saves links.",
        ],
      ],
    },
    jumps: [
      { tab: "security", zh: "联网开关", en: "Security" },
      { tab: "models", zh: "模型与 RAG", en: "Models & RAG" },
    ],
    keywords:
      "发现 知识简报 论文 arxiv 技术博客 翻译 语言包 右键 Hacker News offline translation context menu 订阅 兴趣 存为笔记 ai总结 联网 discover digest paper blog subscribe save note summary web",
  },
  {
    id: "work-write-permissions",
    index: "05",
    title: {
      zh: "工作模式与写入权限",
      en: "Work Mode & Writes",
    },
    summary: {
      zh: "按需切换工具循环与落盘确认边界。",
      en: "Switch tool loops and file-write approval.",
    },
    steps: {
      zh: [
        [
          "输入框左下角",
          { term: "Chat" },
          "适合直接问答；切至",
          { term: "Work" },
          "直接启用受控工具循环，探查目录、读切片或起草笔记。",
        ],
        [
          "权限默认",
          { term: "写入前确认" },
          "，也可选",
          { term: "严格只读" },
          "。仅本机直连的主人可选",
          { term: "自动写入" },
          "。切换对话、工作区或可写目录后，自动写入会重置。执行验证始终需要确认。",
        ],
        [
          "展开输入框上方的",
          { term: "任务" },
          "，查看文件和验证结果。中断后可以续做，已回滚的改动需选择自动写入才能恢复。回滚前会核对文件，遇到外部修改会停止。",
        ],
        [
          "新对话默认值在",
          { term: "常规" },
          "设置，步数与超时在",
          { term: "编排与预算" },
          "调节。模型无法删除文件或自行运行任意命令。",
        ],
      ],
      en: [
        [
          "Use ",
          { term: "Chat" },
          " for direct answers. Switch to ",
          { term: "Work" },
          " to inspect folders, read files and draft notes.",
        ],
        [
          "Writes default to ",
          { term: "Ask to write" },
          ". You can choose ",
          { term: "Read Only" },
          ". Local owners connecting directly can also choose ",
          { term: "Auto write" },
          ". This resets when you change chats, workspaces or writable folders. Verification always requires approval.",
        ],
        [
          "Open ",
          { term: "Task" },
          " above the composer to check files and verification, resume or roll back. Restoring rolled-back edits requires automatic writing. Conflicting file changes stop recovery.",
        ],
        [
          "Set new-chat defaults in ",
          { term: "General" },
          " and step budgets in ",
          { term: "Orchestration" },
          ". The model cannot delete files or run arbitrary commands.",
        ],
      ],
    },
    jumps: [
      { tab: "general", zh: "常规", en: "General" },
      { tab: "orchestration", zh: "编排与预算", en: "Orchestration" },
      { tab: "security", zh: "安全与权限", en: "Security" },
    ],
    keywords:
      "工作模式 chat work 任务 断点 续做 恢复 回滚 验证 resume rollback 写入 权限 受控写入 确认 自动写入 只读 步数 编排 红线 mode write permission confirm auto read only orchestration safety",
  },
  ];
}

const FAQ_ITEMS: ReadonlyArray<HelpFaqItem> = [
  {
    id: "faq-interop",
    question: {
      zh: "如何把 Claude Code、Codex 等外部 Agent 接到同一套知识库？",
      en: "How do I connect Claude Code, Codex, or other external agents?",
    },
    answer: {
      zh: "打开「跨端接入 → 本机接入」，勾选客户端后点击「一键接入」，也可以先预览。已有配置会先备份，冲突项会跳过。完成后重启对应客户端。",
      en: "In Agent Interop, select local clients and connect, or preview the changes first. Existing files are backed up and conflicts are skipped. Restart the client to finish.",
    },
    jump: { tab: "interop", zh: "前往跨端接入", en: "Open Agent Interop" },
    keywords:
      "mcp cli skill context pack claude codex opencode antigravity 跨端 接入 外部 agent 离线",
  },
  {
    id: "faq-root-boundary",
    question: {
      zh: "为什么不能挂载家目录或整个磁盘根目录？",
      en: "Why can't I mount my home folder or a drive root?",
    },
    answer: {
      zh: "内核红线禁止挂载家目录与磁盘根，避免误索引敏感文件或扩大写入面。请挂载具体的项目、笔记或资料子目录。",
      en: "Core safety invariants block home-root and drive-root mounts to prevent unintended indexing or writes. Attach specific project or note folders instead.",
    },
    jump: { tab: "security", zh: "查看安全与权限", en: "Open Security" },
    keywords:
      "家目录 磁盘 根目录 安全 红线 边界 路径 禁止 path forbidden home root drive mount security",
  },
  {
    id: "faq-work-only-folder",
    question: {
      zh: "「仅作工作目录」和「加入长期知识库」有什么区别？",
      en: "What is the difference between a work folder and an indexed workspace?",
    },
    answer: {
      zh: "工作区菜单默认只添加工作目录。需要长期检索时勾选「同时加入知识库」。只想查阅时取消「新目录允许写入」。已添加的目录保留原有设置。",
      en: "The workspace menu adds folders for work by default. Select Add to Knowledge for indexing or clear Allow writes for read-only access. Existing folders keep their settings.",
    },
    jump: { tab: "storage", zh: "查看存储与数据", en: "Open Storage" },
    keywords:
      "工作目录 长期知识库 索引 catalog only work folder workspace storage index",
  },
  {
    id: "faq-compaction",
    question: {
      zh: "「上下文压缩」会删掉之前的对话记录吗？",
      en: "Does context compaction delete earlier messages?",
    },
    answer: {
      zh: "不会。压缩只浓缩发往模型的上下文窗口，本地完整对话始终保留。可在输入框右下角仪表盘手动压缩，或在「编排与预算」调阈值。",
      en: "No. Compaction only condenses the prompt window while full local history stays intact. Trigger it from the composer gauge or tune thresholds in Orchestration.",
    },
    jump: { tab: "orchestration", zh: "前往编排与预算", en: "Open Orchestration" },
    keywords:
      "上下文 压缩 token 检查点 阈值 历史 记录 context compaction checkpoint threshold budget",
  },
  {
    id: "faq-model-recall",
    question: {
      zh: "未配置模型密钥，或检索命中不够准怎么办？",
      en: "What if no model key is set or retrieval misses notes?",
    },
    answer: {
      zh: "在「模型与 RAG」配置大语言、向量与重排模型，并用「召回测试」验证单分区命中切片；连接异常可查「诊断日志」。",
      en: "Configure LLM, embedding, and rerank models in Models & RAG, verify hits with Recall test, and inspect Diagnostics if the local daemon is down.",
    },
    jump: { tab: "models", zh: "前往模型与 RAG", en: "Open Models & RAG" },
    keywords:
      "模型 密钥 api key llm embedding 向量 rerank 重排 召回 测试 日志 排查 recall test logs diagnostics",
  },
  {
    id: "faq-profile-location",
    question: {
      zh: "更换版本后，原来的对话和偏好在哪里？",
      en: "Where are my chats and preferences after switching versions?",
    },
    answer: {
      zh: "安装版和开发版分别存储数据。在「存储与数据 → 迁移旧数据」选择旧目录，勾选内容并预览，确认后重启。也可以在这里创建或恢复备份。",
      en: "Installed and development builds use separate folders. In Storage & Data, choose the old folder, select what to migrate, preview and confirm, then restart. You can also create or restore a backup here.",
    },
    jump: { tab: "storage", zh: "查看数据位置", en: "Open Storage" },
    keywords: "目录 数据 安装 开发 历史 对话 画像 迁移 备份 恢复 data folder profile history backup restore migrate",
  },
];

/* ---------- 自绘 1.5px 线性 SVG 图标与品牌线稿 ---------- */

function HelpBrandLineArt() {
  return (
    <svg
      className="sv-help-art"
      width={40}
      height={40}
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
      focusable={false}
    >
      <path
        className="sv-help-art-muted"
        d="M13.5 8.5H28.5A3 3 0 0 1 31.5 11.5V26.5"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect
        className="sv-help-art-primary"
        x={8.5}
        y={12.5}
        width={19}
        height={19}
        rx={3.5}
        strokeWidth={1.5}
      />
      <path
        className="sv-help-art-muted"
        d="M13 18.25H23M13 22.5H20"
        strokeWidth={1.5}
        strokeLinecap="round"
      />
      <path
        className="sv-help-art-teal"
        d="M13 26.75H17.5"
        strokeWidth={1.5}
        strokeLinecap="round"
      />
      <circle className="sv-help-art-dot" cx={27.5} cy={12.5} r={2.8} />
    </svg>
  );
}

function ReplayGuideIcon() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable={false}
    >
      <path d="M4.5 12a7.5 7.5 0 1 1 2.2 5.3" />
      <path d="M4.5 7.5V12H9" />
    </svg>
  );
}

function HelpSearchIcon() {
  return (
    <svg
      className="sv-help-search-icon"
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable={false}
    >
      <circle cx={11} cy={11} r={7} />
      <path d="m20 20-3.4-3.4" />
    </svg>
  );
}

function HelpClearIcon() {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable={false}
    >
      <path d="M7 7l10 10M17 7 7 17" />
    </svg>
  );
}

function HelpArrowRightIcon() {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable={false}
    >
      <path d="M5 12h14M13 6l6 6-6 6" />
    </svg>
  );
}

function HelpChevronIcon() {
  return (
    <svg
      className="sv-help-faq-chevron"
      width={15}
      height={15}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable={false}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function UsageHelp({
  language,
  canManage,
  guideLinesShortcut,
  onNavigateTab,
  onReplayGuide,
}: UsageHelpProps) {
  const [query, setQuery] = useState("");
  const [openFaqIds, setOpenFaqIds] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedInSearch, setCollapsedInSearch] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const searchInputRef = useRef<HTMLInputElement>(null);
  const faqBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const workflows = useMemo(
    () => buildWorkflows(formatKeyComboParts(guideLinesShortcut)),
    [guideLinesShortcut],
  );
  const terms = useMemo(
    () =>
      query
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean),
    [query],
  );
  const hasQuery = terms.length > 0;

  const filteredWorkflows = useMemo(() => {
    if (!hasQuery) return workflows;
    return workflows.filter((item) => {
      const haystack = [
        item.title.zh,
        item.title.en,
        item.summary.zh,
        item.summary.en,
        ...item.steps.zh.map(partsToPlainText),
        ...item.steps.en.map(partsToPlainText),
        ...item.jumps.flatMap((j) => [j.zh, j.en]),
        item.keywords,
      ]
        .join(" ")
        .toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [hasQuery, terms, workflows]);

  const filteredFaqs = useMemo(() => {
    if (!hasQuery) return FAQ_ITEMS;
    return FAQ_ITEMS.filter((item) => {
      const haystack = [
        item.question.zh,
        item.question.en,
        item.answer.zh,
        item.answer.en,
        item.jump?.zh ?? "",
        item.jump?.en ?? "",
        item.keywords,
      ]
        .join(" ")
        .toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [hasQuery, terms]);

  if (!canManage) return null;

  const totalMatches = filteredWorkflows.length + filteredFaqs.length;

  function handleQueryChange(next: string) {
    setQuery(next);
    setCollapsedInSearch(new Set());
  }

  function handleClearQuery() {
    setQuery("");
    setCollapsedInSearch(new Set());
    searchInputRef.current?.focus({ preventScroll: true });
  }

  function isFaqOpen(id: string): boolean {
    return hasQuery ? !collapsedInSearch.has(id) : openFaqIds.has(id);
  }

  function toggleFaq(id: string) {
    if (hasQuery) {
      setCollapsedInSearch((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      return;
    }
    setOpenFaqIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleFaqKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const count = filteredFaqs.length;
    if (count <= 1) return;

    let targetIndex = -1;
    if (event.key === "ArrowDown") {
      targetIndex = (index + 1) % count;
    } else if (event.key === "ArrowUp") {
      targetIndex = (index - 1 + count) % count;
    } else if (event.key === "Home") {
      targetIndex = 0;
    } else if (event.key === "End") {
      targetIndex = count - 1;
    }

    if (targetIndex >= 0) {
      event.preventDefault();
      faqBtnRefs.current[targetIndex]?.focus();
    }
  }

  return (
    <div className="sv-help-root">
      {/* 顶部：入门指引（四步概览 + 品牌线稿 + 重看入口） */}
      <section className="sv-help-hero" aria-label={t(language, "settings.help.heroTitle")}>
        <div className="sv-help-hero-top">
          <div className="sv-help-hero-main">
            <div className="sv-help-art-wrap" aria-hidden="true">
              <HelpBrandLineArt />
            </div>
            <div className="sv-help-hero-copy">
              <h4 className="sv-help-hero-title">{t(language, "settings.help.heroTitle")}</h4>
              <p className="sv-help-hero-desc">{t(language, "settings.help.heroDesc")}</p>
            </div>
          </div>
          <button
            type="button"
            className="sv-help-replay-btn"
            onClick={onReplayGuide}
          >
            <ReplayGuideIcon />
            <span>{t(language, "settings.help.replayGuide")}</span>
          </button>
        </div>

        <ol className="sv-help-guide-steps">
          {ONBOARDING_STEPS.map((step) => (
            <li key={step.num} className="sv-help-guide-step">
              <div className="sv-help-guide-step-head">
                <span className="sv-help-guide-num">{step.num}</span>
                <span className="sv-help-guide-title">
                  {language === "en" ? step.title.en : step.title.zh}
                </span>
              </div>
              <p className="sv-help-guide-desc">
                {language === "en" ? step.desc.en : step.desc.zh}
              </p>
            </li>
          ))}
        </ol>
      </section>

      {/* 搜索与高频设置直达 */}
      <div className="sv-help-controls">
        <div className="sv-help-search-row">
          <div className="sv-help-search">
            <HelpSearchIcon />
            <input
              ref={searchInputRef}
              type="search"
              className="sv-help-search-input"
              value={query}
              onChange={(event) => handleQueryChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape" && query) {
                  event.preventDefault();
                  event.stopPropagation();
                  handleClearQuery();
                }
              }}
              placeholder={t(language, "settings.help.searchPlaceholder")}
              aria-label={t(language, "settings.help.searchPlaceholder")}
            />
            {hasQuery ? (
              <>
                <span className="sv-help-search-count" aria-live="polite">
                  {t(language, "settings.help.matchCount", { n: totalMatches })}
                </span>
                <button
                  type="button"
                  className="sv-help-search-clear"
                  onClick={handleClearQuery}
                  aria-label={t(language, "settings.help.searchClear")}
                  title={t(language, "settings.help.searchClear")}
                >
                  <HelpClearIcon />
                </button>
              </>
            ) : null}
          </div>
        </div>

        <nav className="sv-help-quick-nav" aria-label={t(language, "settings.help.quickJumps")}>
          <span className="sv-help-quick-label">{t(language, "settings.help.quickJumps")}</span>
          {QUICK_JUMPS.map((item) => (
            <button
              key={item.tab}
              type="button"
              className="sv-help-jump-chip"
              onClick={() => onNavigateTab(item.tab)}
            >
              <span>{language === "en" ? item.en : item.zh}</span>
              <HelpArrowRightIcon />
            </button>
          ))}
        </nav>
      </div>

      {/* 无匹配空态 */}
      {hasQuery && totalMatches === 0 ? (
        <div className="sv-help-empty" role="status">
          <p className="sv-help-empty-text">{t(language, "settings.help.empty")}</p>
          <button
            type="button"
            className="sv-help-replay-btn"
            onClick={handleClearQuery}
          >
            {t(language, "settings.help.resetSearch")}
          </button>
        </div>
      ) : null}

      {/* 常见任务（分组步骤） */}
      {filteredWorkflows.length > 0 ? (
        <section className="sv-help-section" aria-labelledby="sv-help-tasks-heading">
          <div className="sv-help-section-head">
            <h4 id="sv-help-tasks-heading" className="sv-help-section-title">
              {t(language, "settings.help.secTasks")}
            </h4>
            <span className="sv-help-section-meta">{filteredWorkflows.length}</span>
          </div>

          <div className="sv-help-task-list">
            {filteredWorkflows.map((flow) => {
              const stepList = language === "en" ? flow.steps.en : flow.steps.zh;
              return (
                <article key={flow.id} className="sv-help-task">
                  <div className="sv-help-task-aside">
                    <div className="sv-help-task-head">
                      <span className="sv-help-task-index">{flow.index}</span>
                      <h5 className="sv-help-task-title">
                        {language === "en" ? flow.title.en : flow.title.zh}
                      </h5>
                    </div>
                    <p className="sv-help-task-summary">
                      {language === "en" ? flow.summary.en : flow.summary.zh}
                    </p>
                  </div>

                  <div className="sv-help-task-body">
                    <ol className="sv-help-steps">
                      {stepList.map((parts, idx) => (
                        <li key={idx} className="sv-help-step">
                          <span className="sv-help-step-num">{idx + 1}.</span>
                          <span className="sv-help-step-text">{renderParts(parts)}</span>
                        </li>
                      ))}
                    </ol>

                    {flow.jumps.length > 0 ? (
                      <div className="sv-help-task-actions">
                        {flow.jumps.map((jump) => (
                          <button
                            key={jump.tab}
                            type="button"
                            className="sv-help-link-btn"
                            onClick={() => onNavigateTab(jump.tab)}
                          >
                            <span>{language === "en" ? jump.en : jump.zh}</span>
                            <HelpArrowRightIcon />
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* 常见问题（可键盘展开 FAQ） */}
      {filteredFaqs.length > 0 ? (
        <section className="sv-help-section" aria-labelledby="sv-help-faq-heading">
          <div className="sv-help-section-head">
            <h4 id="sv-help-faq-heading" className="sv-help-section-title">
              {t(language, "settings.help.secFaq")}
            </h4>
            <span className="sv-help-section-meta">{filteredFaqs.length}</span>
          </div>

          <div className="sv-help-faq-list">
            {filteredFaqs.map((item, index) => {
              const open = isFaqOpen(item.id);
              const triggerId = `sv-help-faq-btn-${item.id}`;
              const panelId = `sv-help-faq-panel-${item.id}`;
              return (
                <div key={item.id} className="sv-help-faq-item">
                  <h5 className="sv-help-faq-heading">
                    <button
                      ref={(el) => {
                        faqBtnRefs.current[index] = el;
                      }}
                      id={triggerId}
                      type="button"
                      className="sv-help-faq-trigger"
                      aria-expanded={open}
                      aria-controls={panelId}
                      onClick={() => toggleFaq(item.id)}
                      onKeyDown={(event) => handleFaqKeyDown(event, index)}
                    >
                      <span className="sv-help-faq-q">
                        {language === "en" ? item.question.en : item.question.zh}
                      </span>
                      <HelpChevronIcon />
                    </button>
                  </h5>
                  <div
                    id={panelId}
                    role="region"
                    aria-labelledby={triggerId}
                    hidden={!open}
                    className="sv-help-faq-panel"
                  >
                    <p className="sv-help-faq-answer">
                      {language === "en" ? item.answer.en : item.answer.zh}
                    </p>
                    {item.jump ? (
                      <div>
                        <button
                          type="button"
                          className="sv-help-link-btn"
                          onClick={() => onNavigateTab(item.jump!.tab)}
                        >
                          <span>{language === "en" ? item.jump.en : item.jump.zh}</span>
                          <HelpArrowRightIcon />
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
}
