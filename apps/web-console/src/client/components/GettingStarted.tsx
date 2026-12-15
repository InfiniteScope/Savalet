/**
 * Savalet 首次使用引导弹窗。
 *
 * - 仅在父级打开时挂载，使用原生 `<dialog>` + `showModal()`，兼容 React StrictMode；
 * - 全组件零内联样式，严格满足 CSP；不触碰存储或外部资源；
 * - 四步微型工作台矢量插画适配亮/暗主题，支持键盘导航、Tab 焦点环与背景快捷键隔离。
 */

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, SyntheticEvent } from "react";
import { ArrowOutIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, CpuIcon } from "./icons.tsx";
import "./GettingStarted.css";

export interface GettingStartedProps {
  language: "zh" | "en";
  onDismiss: () => void;
  onOpenModels: () => void;
}

interface StepSpec {
  id: "welcome" | "knowledge" | "evidence" | "profile";
  title: string;
  description: string;
}

interface CopyBundle {
  kicker: string;
  closeLabel: string;
  skip: string;
  prev: string;
  next: string;
  done: string;
  configureModels: string;
  progressLabel: string;
  stepAria: (index: number, title: string) => string;
  steps: readonly StepSpec[];
}

const COPY: Record<"zh" | "en", CopyBundle> = {
  zh: {
    kicker: "快速上手",
    closeLabel: "关闭",
    skip: "跳过",
    prev: "上一步",
    next: "下一步",
    done: "完成",
    configureModels: "配置模型",
    progressLabel: "引导步骤",
    stepAria: (index, title) => `第 ${index + 1} 步：${title}`,
    steps: [
      {
        id: "welcome",
        title: "你好，我是知侍",
        description:
          "先去「设置 → 模型与 RAG」配好对话模型就能开始聊天；本地资料稍后单独添加。",
      },
      {
        id: "knowledge",
        title: "在右侧知识库添加资料目录",
        description:
          "在右侧「知识库」点「添加目录」引入需要的文件夹，也可以选定单个分区收窄对话范围。",
      },
      {
        id: "evidence",
        title: "提个具体问题，按引用查原文",
        description:
          "比如问「这篇笔记里定了哪些下一步？」。回答带有引用角标时，点一下就能在右侧「证据」核对原文。",
      },
      {
        id: "profile",
        title: "在用户画像里查看和修正偏好",
        description:
          "左侧「用户画像」能查看、修改或删掉你的偏好。想重看这份引导，去「设置 → 使用帮助」。",
      },
    ],
  },
  en: {
    kicker: "Getting started",
    closeLabel: "Close",
    skip: "Skip",
    prev: "Back",
    next: "Next",
    done: "Done",
    configureModels: "Configure models",
    progressLabel: "Guide steps",
    stepAria: (index, title) => `Step ${index + 1}: ${title}`,
    steps: [
      {
        id: "welcome",
        title: "Hi, I'm Savalet",
        description:
          "Set up a chat model in Settings → Models & RAG to start chatting. You'll add local folders separately.",
      },
      {
        id: "knowledge",
        title: "Add folders in Knowledge",
        description:
          "Click Add Folder in Knowledge on the right to bring in files, or pick a partition to narrow chat scope.",
      },
      {
        id: "evidence",
        title: "Ask specifically, check citations",
        description:
          'Try asking, "What next steps are in this note?" When a reply has citations, click one to inspect the source in Evidence.',
      },
      {
        id: "profile",
        title: "Manage preferences in Profile",
        description:
          "View, edit, or clear your preferences anytime in Profile on the left. Reopen this guide from Settings → Help.",
      },
    ],
  },
};

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.tabIndex < 0) return false;
    if (el.hasAttribute("inert") || el.closest("[inert]")) return false;
    return el.getClientRects().length > 0;
  });
}

function isBlockedWorkbenchShortcut(event: KeyboardEvent): boolean {
  if (!(event.ctrlKey || event.metaKey)) return false;
  const key = event.key.toLowerCase();
  if (!event.shiftKey && (key === "n" || key === "k" || event.key === ",")) return true;
  if (event.shiftKey && key === "g") return true;
  return false;
}

/** 微型桌面工作台外框（四步共享建筑栅格与顶部栏）。 */
function MiniWorkbenchChrome({ crumb }: { crumb: string }) {
  return (
    <>
      <rect
        x="28"
        y="10"
        width="504"
        height="196"
        rx="14"
        className="gs-svg-shell"
      />
      <rect
        x="28.5"
        y="10.5"
        width="503"
        height="195"
        rx="13.5"
        className="gs-svg-stroke"
        strokeWidth="1"
      />
      {/* 迷你品牌图形标（双折框 + 品牌小橙桥） */}
      <g transform="translate(42 18)">
        <path
          d="M2.5 1.5H9.5L6.5 4.5H3.8A1.2 1.2 0 0 0 3 6.5L5.8 9.2H2.5L0.6 7.2A1.2 1.2 0 0 1 0.6 5.5L3.4 2.7Z"
          className="gs-svg-teal"
        />
        <path
          d="M9.5 10.5H2.5L5.5 7.5H8.2A1.2 1.2 0 0 0 9 5.5L6.2 2.8H9.5L11.4 4.8A1.2 1.2 0 0 1 11.4 6.5L8.6 9.3Z"
          className="gs-svg-teal"
        />
        <polygon points="5.2,4.4 7.1,6.1 7.1,8.1 5.2,6.4" className="gs-svg-orange" />
      </g>
      <text
        x="59"
        y="27"
        fontSize="8.5"
        fontWeight="600"
        letterSpacing="-0.02em"
        className="gs-svg-ink gs-svg-text"
      >
        Savalet
      </text>
      <line x1="95" y1="20" x2="95" y2="28" className="gs-svg-stroke" strokeWidth="1" />
      <text x="103" y="27" fontSize="8" className="gs-svg-ink-muted gs-svg-text">
        {crumb}
      </text>
      {/* 右上角轻量窗口控制与工具位 */}
      <rect x="468" y="21" width="12" height="6" rx="3" className="gs-svg-hover" />
      <line x1="490" y1="24" x2="496" y2="24" className="gs-svg-muted-stroke" strokeWidth="1.1" strokeLinecap="round" />
      <rect x="502" y="21.5" width="5.5" height="5.5" rx="1" className="gs-svg-muted-stroke" strokeWidth="1" />
      <path d="M514 21.5l5 5M519 21.5l-5 5" className="gs-svg-muted-stroke" strokeWidth="1.1" strokeLinecap="round" />
    </>
  );
}

/** 第 1 步：工作台 + 设置 → 模型与 RAG 对话模型配置。 */
function SceneWelcomeModels({ en }: { en: boolean }) {
  return (
    <svg
      className="gs-art-svg"
      viewBox="0 0 560 216"
      fill="none"
      aria-hidden="true"
      focusable={false}
    >
      <MiniWorkbenchChrome crumb={en ? "Workspace" : "工作台"} />

      {/* 左侧栏底图与高亮「设置」入口 */}
      <rect x="36" y="38" width="96" height="160" rx="10" className="gs-svg-panel" />
      <rect x="44" y="48" width="80" height="14" rx="5" className="gs-svg-ink gs-svg-dim" />
      <rect x="44" y="70" width="58" height="5" rx="2.5" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="44" y="83" width="68" height="5" rx="2.5" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="44" y="96" width="50" height="5" rx="2.5" className="gs-svg-ink-faint gs-svg-dim" />
      <line x1="44" y1="162" x2="124" y2="162" className="gs-svg-stroke-subtle" strokeWidth="1" />
      <rect x="44" y="170" width="80" height="20" rx="6" className="gs-svg-teal-soft" />
      <rect x="44.5" y="170.5" width="79" height="19" rx="5.5" className="gs-svg-teal-stroke" strokeWidth="0.9" />
      <circle cx="55" cy="180" r="3" className="gs-svg-teal-stroke" strokeWidth="1.2" />
      <text x="64" y="183" fontSize="8.5" fontWeight="600" className="gs-svg-teal gs-svg-text">
        {en ? "Settings" : "设置"}
      </text>

      {/* 背景主舞台弱化 */}
      <rect x="140" y="38" width="384" height="160" rx="10" className="gs-svg-panel gs-svg-soft" />

      {/* 前景「设置 → 模型与 RAG」面板 */}
      <rect x="150" y="46" width="366" height="144" rx="12" className="gs-svg-stage" />
      <rect x="150.5" y="46.5" width="365" height="143" rx="11.5" className="gs-svg-stroke" strokeWidth="1" />
      <line x1="254" y1="47" x2="254" y2="189" className="gs-svg-stroke-subtle" strokeWidth="1" />

      {/* 设置左侧导航 */}
      <rect x="160" y="56" width="84" height="14" rx="4.5" className="gs-svg-panel" />
      <circle cx="168" cy="63" r="2.2" className="gs-svg-muted-stroke" strokeWidth="1" />
      <rect x="174" y="61" width="38" height="3.5" rx="1.75" className="gs-svg-ink-faint gs-svg-dim" />

      <rect x="160" y="79" width="44" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="160" y="92" width="56" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />

      <rect x="158" y="106" width="90" height="22" rx="6" className="gs-svg-teal-soft" />
      <rect x="164" y="113" width="8" height="8" rx="1.6" className="gs-svg-teal-stroke" strokeWidth="1.1" />
      <text x="176" y="120" fontSize="8" fontWeight="600" className="gs-svg-teal gs-svg-text">
        {en ? "Models & RAG" : "模型与 RAG"}
      </text>

      <rect x="160" y="138" width="52" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="160" y="151" width="46" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="160" y="164" width="60" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />

      {/* 右侧「模型与 RAG」正文 */}
      <text x="268" y="64" fontSize="9.5" fontWeight="600" className="gs-svg-ink gs-svg-text">
        {en ? "Models & RAG" : "模型与 RAG"}
      </text>
      <circle cx="502" cy="61" r="2.6" className="gs-svg-orange" />

      {/* 子标签：LLM / Embedding / RAG */}
      <rect x="268" y="73" width="38" height="16" rx="5" className="gs-svg-panel" />
      <rect x="268.5" y="73.5" width="37" height="15" rx="4.5" className="gs-svg-stroke" strokeWidth="0.9" />
      <text x="278" y="84" fontSize="7.8" fontWeight="600" className="gs-svg-ink gs-svg-mono">
        LLM
      </text>
      <text x="315" y="84" fontSize="7.8" className="gs-svg-ink-muted gs-svg-text">
        Embedding
      </text>
      <text x="369" y="84" fontSize="7.8" className="gs-svg-ink-muted gs-svg-text">
        RAG
      </text>

      <line x1="268" y1="97" x2="504" y2="97" className="gs-svg-stroke-subtle" strokeWidth="1" />

      {/* 对话模型配置行（待测试连接示例） */}
      <circle cx="274" cy="113" r="3" className="gs-svg-teal-stroke" strokeWidth="1.2" />
      <rect x="284" y="109" width="76" height="5.5" rx="2.75" className="gs-svg-ink" />
      <rect x="366" y="109" width="44" height="5.5" rx="2.75" className="gs-svg-hover" />
      {/* 脱敏 API Key 占位点 */}
      <circle cx="287" cy="124" r="1.6" className="gs-svg-ink-muted" />
      <circle cx="294" cy="124" r="1.6" className="gs-svg-ink-muted" />
      <circle cx="301" cy="124" r="1.6" className="gs-svg-ink-muted" />
      <circle cx="308" cy="124" r="1.6" className="gs-svg-ink-muted" />
      <circle cx="315" cy="124" r="1.6" className="gs-svg-ink-muted" />
      <circle cx="322" cy="124" r="1.6" className="gs-svg-ink-muted" />
      <rect x="332" y="122" width="52" height="4" rx="2" className="gs-svg-ink-faint gs-svg-dim" />

      {/* 测试连接按钮胶囊 */}
      <rect x="442" y="108" width="62" height="20" rx="6" className="gs-svg-teal-cta" />
      <text
        x="473"
        y="120.8"
        textAnchor="middle"
        fontSize="7.8"
        fontWeight="600"
        className="gs-svg-inverse gs-svg-text"
      >
        {en ? "Test" : "测试连接"}
      </text>

      <line x1="268" y1="138" x2="504" y2="138" className="gs-svg-stroke-subtle" strokeWidth="1" />

      {/* 底部路由行 */}
      <rect x="268" y="150" width="48" height="4.5" rx="2.25" className="gs-svg-ink-2" />
      <rect x="268" y="160" width="88" height="4" rx="2" className="gs-svg-ink-faint gs-svg-dim" />

      <rect x="382" y="149" width="40" height="16" rx="5" className="gs-svg-panel" />
      <text x="392" y="160" fontSize="7.5" className="gs-svg-ink-muted gs-svg-mono">
        Fast
      </text>
      <rect x="428" y="149" width="42" height="16" rx="5" className="gs-svg-teal-soft" />
      <text x="438" y="160" fontSize="7.5" fontWeight="600" className="gs-svg-teal gs-svg-mono">
        Main
      </text>

      {/* 开关 */}
      <rect x="480" y="151" width="24" height="13" rx="6.5" className="gs-svg-teal-cta" />
      <circle cx="497.5" cy="157.5" r="4.5" className="gs-svg-stage" />
    </svg>
  );
}

/** 第 2 步：右侧知识库添加资料目录并选择对话范围。 */
function SceneKnowledgeScope({ en }: { en: boolean }) {
  return (
    <svg
      className="gs-art-svg"
      viewBox="0 0 560 216"
      fill="none"
      aria-hidden="true"
      focusable={false}
    >
      <MiniWorkbenchChrome crumb={en ? "Knowledge" : "知识库"} />

      {/* 左侧栏弱化 */}
      <rect x="36" y="38" width="66" height="160" rx="10" className="gs-svg-panel gs-svg-soft" />
      <rect x="44" y="48" width="50" height="12" rx="4" className="gs-svg-hover" />
      <rect x="44" y="70" width="38" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="44" y="83" width="44" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="44" y="96" width="34" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />

      {/* 中间对话区：顶部范围胶囊高亮 */}
      <rect x="110" y="38" width="198" height="160" rx="10" className="gs-svg-stage" />
      <rect x="110.5" y="38.5" width="197" height="159" rx="9.5" className="gs-svg-stroke-subtle" strokeWidth="1" />

      <rect x="120" y="48" width="104" height="22" rx="7" className="gs-svg-teal-soft" />
      <rect x="120.5" y="48.5" width="103" height="21" rx="6.5" className="gs-svg-teal-stroke" strokeWidth="0.9" />
      <path
        d="M128 56.5a1.2 1.2 0 0 1 1.2-1.2h3l1.1 1.4h4.2a1.2 1.2 0 0 1 1.2 1.2v4.3a1.2 1.2 0 0 1-1.2 1.2h-8.3a1.2 1.2 0 0 1-1.2-1.2Z"
        className="gs-svg-teal-stroke"
        strokeWidth="1.1"
      />
      <text x="144" y="62" fontSize="8.3" fontWeight="600" className="gs-svg-teal gs-svg-text">
        {en ? "Research" : "研究笔记"}
      </text>

      {/* 对话骨架 */}
      <rect x="136" y="96" width="146" height="5" rx="2.5" className="gs-svg-hover" />
      <rect x="150" y="109" width="118" height="5" rx="2.5" className="gs-svg-hover" />

      <rect x="120" y="158" width="178" height="30" rx="9" className="gs-svg-panel" />
      <rect x="120.5" y="158.5" width="177" height="29" rx="8.5" className="gs-svg-stroke-subtle" strokeWidth="1" />
      <rect x="130" y="170" width="76" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="272" y="165" width="18" height="16" rx="5" className="gs-svg-hover" />

      {/* 右侧知识库检查栏（视觉重点） */}
      <rect x="316" y="38" width="208" height="160" rx="10" className="gs-svg-stage" />
      <rect x="316.5" y="38.5" width="207" height="159" rx="9.5" className="gs-svg-stroke" strokeWidth="1" />

      {/* 顶部双标签：知识库（选中） / 证据 */}
      <rect x="326" y="46" width="188" height="24" rx="8" className="gs-svg-panel" />
      <rect x="329" y="49" width="90" height="18" rx="6" className="gs-svg-stage" />
      <rect x="329.5" y="49.5" width="89" height="17" rx="5.5" className="gs-svg-stroke-subtle" strokeWidth="0.9" />
      <text x="374" y="61" textAnchor="middle" fontSize="8.3" fontWeight="600" className="gs-svg-ink gs-svg-text">
        {en ? "Knowledge" : "知识库"}
      </text>
      <text x="466" y="61" textAnchor="middle" fontSize="8.3" className="gs-svg-ink-muted gs-svg-text">
        {en ? "Evidence" : "证据"}
      </text>

      {/* 添加目录按钮 */}
      <rect x="326" y="78" width="188" height="24" rx="7" className="gs-svg-panel" />
      <rect x="326.5" y="78.5" width="187" height="23" rx="6.5" className="gs-svg-stroke" strokeWidth="0.9" />
      <path d="M340 86v8M336 90h8" className="gs-svg-teal-stroke" strokeWidth="1.4" strokeLinecap="round" />
      <text x="351" y="93" fontSize="8.5" fontWeight="600" className="gs-svg-ink gs-svg-text">
        {en ? "Add Folder" : "添加目录"}
      </text>
      <circle cx="502" cy="90" r="2.6" className="gs-svg-orange" />

      {/* 分区行 1：对话中 */}
      <rect x="326" y="110" width="188" height="38" rx="8" className="gs-svg-teal-soft" />
      <rect x="326.5" y="110.5" width="187" height="37" rx="7.5" className="gs-svg-teal-stroke" strokeWidth="0.9" />
      <path
        d="M336 123.5a1.2 1.2 0 0 1 1.2-1.2h3.4l1.2 1.5h4.8a1.2 1.2 0 0 1 1.2 1.2v5a1.2 1.2 0 0 1-1.2 1.2h-9.4a1.2 1.2 0 0 1-1.2-1.2Z"
        className="gs-svg-teal-stroke"
        strokeWidth="1.2"
      />
      <text x="354" y="127" fontSize="8.5" fontWeight="600" className="gs-svg-teal gs-svg-text">
        {en ? "Research" : "研究笔记"}
      </text>
      <rect x="354" y="134" width="60" height="3.8" rx="1.9" className="gs-svg-ink-muted gs-svg-dim" />
      <rect x="462" y="121" width="44" height="16" rx="5" className="gs-svg-teal-cta" />
      <text x="484" y="131.5" textAnchor="middle" fontSize="7.4" fontWeight="600" className="gs-svg-inverse gs-svg-text">
        {en ? "Active" : "对话中"}
      </text>

      {/* 分区行 2：其他目录 */}
      <rect x="326" y="154" width="188" height="34" rx="8" className="gs-svg-panel" />
      <path
        d="M336 167.5a1.2 1.2 0 0 1 1.2-1.2h3.4l1.2 1.5h4.8a1.2 1.2 0 0 1 1.2 1.2v4.6a1.2 1.2 0 0 1-1.2 1.2h-9.4a1.2 1.2 0 0 1-1.2-1.2Z"
        className="gs-svg-muted-stroke"
        strokeWidth="1.1"
      />
      <rect x="354" y="166" width="68" height="4.5" rx="2.25" className="gs-svg-ink-2 gs-svg-soft" />
      <rect x="354" y="175" width="46" height="3.5" rx="1.75" className="gs-svg-ink-faint gs-svg-dim" />
      <text x="498" y="174" textAnchor="end" fontSize="7.6" className="gs-svg-ink-muted gs-svg-mono">
        42
      </text>

      {/* 范围联动虚线：右栏分区 → 中间范围标签 */}
      <path
        d="M324 128 C 282 128, 274 59, 228 59"
        className="gs-svg-teal-stroke"
        strokeWidth="1.25"
        strokeDasharray="3.5 3"
        strokeLinecap="round"
      />
      <circle cx="324" cy="128" r="2.6" className="gs-svg-teal" />
      <circle cx="228" cy="59" r="2.6" className="gs-svg-teal" />
    </svg>
  );
}

/** 第 3 步：提问、正文引用角标与右侧证据原文定位。 */
function SceneAskCitation({ en }: { en: boolean }) {
  return (
    <svg
      className="gs-art-svg"
      viewBox="0 0 560 216"
      fill="none"
      aria-hidden="true"
      focusable={false}
    >
      <MiniWorkbenchChrome crumb={en ? "Chat · Evidence" : "对话 · 证据"} />

      {/* 左侧栏弱化 */}
      <rect x="36" y="38" width="58" height="160" rx="10" className="gs-svg-panel gs-svg-soft" />
      <rect x="44" y="48" width="42" height="12" rx="4" className="gs-svg-hover" />
      <rect x="44" y="70" width="34" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="44" y="83" width="38" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />

      {/* 中间对话区 */}
      <rect x="102" y="38" width="206" height="160" rx="10" className="gs-svg-stage" />
      <rect x="102.5" y="38.5" width="205" height="159" rx="9.5" className="gs-svg-stroke" strokeWidth="1" />

      {/* 用户具体问题气泡 */}
      <rect x="158" y="50" width="140" height="28" rx="9" className="gs-svg-panel" />
      <rect x="168" y="59" width="114" height="4.5" rx="2.25" className="gs-svg-ink" />
      <rect x="168" y="68" width="76" height="4" rx="2" className="gs-svg-ink-muted gs-svg-soft" />

      {/* 助手回答与可点引用角标 */}
      <rect x="114" y="92" width="164" height="4.8" rx="2.4" className="gs-svg-ink" />
      <rect x="114" y="105" width="106" height="4.8" rx="2.4" className="gs-svg-ink-2" />
      {/* 选中角标 [ev_01] */}
      <rect x="226" y="99" width="44" height="16" rx="4.5" className="gs-svg-teal-soft" />
      <rect x="226.5" y="99.5" width="43" height="15" rx="4" className="gs-svg-teal-stroke" strokeWidth="1" />
      <text x="248" y="110" textAnchor="middle" fontSize="7.8" fontWeight="600" className="gs-svg-teal gs-svg-mono">
        ev_01
      </text>

      <rect x="114" y="120" width="136" height="4.8" rx="2.4" className="gs-svg-ink-2 gs-svg-soft" />
      <rect x="256" y="115" width="38" height="15" rx="4.5" className="gs-svg-panel" />
      <text x="275" y="125" textAnchor="middle" fontSize="7.4" className="gs-svg-ink-muted gs-svg-mono">
        ev_02
      </text>

      <rect x="114" y="135" width="108" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />

      {/* 底部输入框 */}
      <rect x="112" y="160" width="186" height="28" rx="9" className="gs-svg-panel" />
      <rect x="112.5" y="160.5" width="185" height="27" rx="8.5" className="gs-svg-stroke-subtle" strokeWidth="1" />
      <rect x="122" y="172" width="84" height="4.2" rx="2.1" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="272" y="166" width="20" height="16" rx="5.5" className="gs-svg-teal-cta" />
      <path d="M282 177.5v-6.5M279.2 173.8l2.8-2.8 2.8 2.8" className="gs-svg-inverse-stroke" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />

      {/* 右侧证据栏 */}
      <rect x="316" y="38" width="208" height="160" rx="10" className="gs-svg-stage" />
      <rect x="316.5" y="38.5" width="207" height="159" rx="9.5" className="gs-svg-stroke" strokeWidth="1" />

      {/* 顶部双标签：知识库 / 证据（选中） */}
      <rect x="326" y="46" width="188" height="24" rx="8" className="gs-svg-panel" />
      <text x="374" y="61" textAnchor="middle" fontSize="8.3" className="gs-svg-ink-muted gs-svg-text">
        {en ? "Knowledge" : "知识库"}
      </text>
      <rect x="421" y="49" width="90" height="18" rx="6" className="gs-svg-stage" />
      <rect x="421.5" y="49.5" width="89" height="17" rx="5.5" className="gs-svg-stroke-subtle" strokeWidth="0.9" />
      <text x="466" y="61" textAnchor="middle" fontSize="8.3" fontWeight="600" className="gs-svg-ink gs-svg-text">
        {en ? "Evidence" : "证据"}
      </text>

      {/* 命中的证据卡片 ev_01 */}
      <rect x="326" y="78" width="188" height="68" rx="8" className="gs-svg-panel" />
      <rect x="326.5" y="78.5" width="187" height="67" rx="7.5" className="gs-svg-teal-stroke" strokeWidth="1" />
      <rect x="326" y="86" width="3" height="52" rx="1.5" className="gs-svg-teal" />

      <text x="338" y="93" fontSize="8.3" fontWeight="600" className="gs-svg-teal gs-svg-mono">
        ev_01
      </text>
      <circle cx="372" cy="90" r="2.3" className="gs-svg-orange" />
      <text x="504" y="93" textAnchor="end" fontSize="7.4" className="gs-svg-ink-muted gs-svg-mono">
        L18–26
      </text>
      <rect x="338" y="100" width="96" height="3.8" rx="1.9" className="gs-svg-ink-muted gs-svg-soft" />
      {/* 原文高亮片段 */}
      <rect x="336" y="109" width="168" height="15" rx="4" className="gs-svg-teal-soft" />
      <rect x="342" y="114.5" width="136" height="4" rx="2" className="gs-svg-ink" />
      <rect x="338" y="130" width="118" height="4" rx="2" className="gs-svg-ink-2 gs-svg-soft" />

      {/* 第二条次要证据 */}
      <rect x="326" y="153" width="188" height="35" rx="8" className="gs-svg-panel" />
      <text x="338" y="167" fontSize="7.8" className="gs-svg-ink-muted gs-svg-mono">
        ev_02
      </text>
      <rect x="338" y="174" width="124" height="3.8" rx="1.9" className="gs-svg-ink-faint gs-svg-dim" />

      {/* 知侍标志性手写感引用辅助线：[ev_01] → 右侧证据卡 */}
      <path
        d="M271 107 C 296 107, 298 92, 324 92"
        className="gs-svg-teal-stroke"
        strokeWidth="1.35"
        strokeDasharray="3.5 3"
        strokeLinecap="round"
      />
      <circle cx="271" cy="107" r="2.6" className="gs-svg-teal" />
      <circle cx="324" cy="92" r="2.6" className="gs-svg-teal" />
    </svg>
  );
}

/** 第 4 步：左侧用户画像查看/修正偏好 + 设置 → 使用帮助提示。 */
function SceneProfileHelp({ en }: { en: boolean }) {
  return (
    <svg
      className="gs-art-svg"
      viewBox="0 0 560 216"
      fill="none"
      aria-hidden="true"
      focusable={false}
    >
      <MiniWorkbenchChrome crumb={en ? "Profile" : "用户画像"} />

      {/* 左侧导航栏（高亮用户画像 + 底部设置入口） */}
      <rect x="36" y="38" width="116" height="160" rx="10" className="gs-svg-panel" />
      <rect x="36.5" y="38.5" width="115" height="159" rx="9.5" className="gs-svg-stroke" strokeWidth="1" />

      <rect x="44" y="48" width="100" height="15" rx="5" className="gs-svg-hover" />
      <rect x="44" y="72" width="60" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="44" y="85" width="52" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="44" y="98" width="68" height="4.5" rx="2.25" className="gs-svg-ink-faint gs-svg-dim" />

      {/* 选中「用户画像」 */}
      <rect x="44" y="110" width="100" height="22" rx="6" className="gs-svg-teal-soft" />
      <rect x="44.5" y="110.5" width="99" height="21" rx="5.5" className="gs-svg-teal-stroke" strokeWidth="0.9" />
      <circle cx="55" cy="118.5" r="2.3" className="gs-svg-teal-stroke" strokeWidth="1.1" />
      <path d="M51.2 125a3.8 3.8 0 0 1 7.6 0" className="gs-svg-teal-stroke" strokeWidth="1.1" strokeLinecap="round" />
      <text x="64" y="124" fontSize="8.5" fontWeight="600" className="gs-svg-teal gs-svg-text">
        {en ? "Profile" : "用户画像"}
      </text>

      {/* 底部设置 → 使用帮助提示 */}
      <line x1="44" y1="162" x2="144" y2="162" className="gs-svg-stroke-subtle" strokeWidth="1" />
      <rect x="44" y="170" width="100" height="20" rx="6" className="gs-svg-stage" />
      <rect x="44.5" y="170.5" width="99" height="19" rx="5.5" className="gs-svg-stroke-subtle" strokeWidth="0.9" />
      <circle cx="54" cy="180" r="2.8" className="gs-svg-muted-stroke" strokeWidth="1.1" />
      <text x="62" y="182.8" fontSize="7.6" className="gs-svg-ink-2 gs-svg-text">
        {en ? "Settings · Help" : "设置 · 帮助"}
      </text>
      <circle cx="136" cy="180" r="2.4" className="gs-svg-orange" />

      {/* 中间用户画像主舞台 */}
      <rect x="160" y="38" width="364" height="160" rx="10" className="gs-svg-stage" />
      <rect x="160.5" y="38.5" width="363" height="159" rx="9.5" className="gs-svg-stroke" strokeWidth="1" />

      {/* 标题与分类胶囊 */}
      <text x="176" y="57" fontSize="9.5" fontWeight="600" className="gs-svg-ink gs-svg-text">
        {en ? "Profile" : "用户画像"}
      </text>
      <rect x="234" y="46" width="52" height="16" rx="5" className="gs-svg-teal-soft" />
      <text x="260" y="56.8" textAnchor="middle" fontSize="7.6" fontWeight="600" className="gs-svg-teal gs-svg-text">
        {en ? "Style" : "回答风格"}
      </text>
      <rect x="292" y="46" width="44" height="16" rx="5" className="gs-svg-panel" />
      <text x="314" y="56.8" textAnchor="middle" fontSize="7.6" className="gs-svg-ink-muted gs-svg-text">
        {en ? "Terms" : "术语"}
      </text>
      <rect x="342" y="46" width="44" height="16" rx="5" className="gs-svg-panel" />
      <text x="364" y="56.8" textAnchor="middle" fontSize="7.6" className="gs-svg-ink-muted gs-svg-text">
        {en ? "Code" : "工程"}
      </text>

      <line x1="176" y1="70" x2="508" y2="70" className="gs-svg-stroke-subtle" strokeWidth="1" />

      {/* 偏好行 1：已生效偏好，可随时编辑或删除 */}
      <circle cx="184" cy="92" r="7" className="gs-svg-teal-soft" />
      <path
        d="M180.8 92.2l2.1 2.1 4.2-4.4"
        className="gs-svg-teal-stroke"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="200" y="86" width="148" height="5" rx="2.5" className="gs-svg-ink" />
      <rect x="200" y="96" width="106" height="4" rx="2" className="gs-svg-ink-muted gs-svg-soft" />
      {/* 编辑 / 删除按钮 */}
      <rect x="458" y="83" width="22" height="18" rx="5" className="gs-svg-panel" />
      <rect x="458.5" y="83.5" width="21" height="17" rx="4.5" className="gs-svg-stroke-subtle" strokeWidth="0.9" />
      <path d="M466 95l5.8-5.8 1.7 1.7-5.8 5.8-2.2.5Z" className="gs-svg-ink-stroke" strokeWidth="1" strokeLinejoin="round" />
      <rect x="486" y="83" width="22" height="18" rx="5" className="gs-svg-panel" />
      <rect x="486.5" y="83.5" width="21" height="17" rx="4.5" className="gs-svg-stroke-subtle" strokeWidth="0.9" />
      <path d="M494 89l6 6M500 89l-6 6" className="gs-svg-muted-stroke" strokeWidth="1.1" strokeLinecap="round" />

      <line x1="176" y1="116" x2="508" y2="116" className="gs-svg-stroke-subtle" strokeWidth="1" />

      {/* 偏好行 2：待审建议，可采纳或忽略 */}
      <circle cx="184" cy="140" r="7" className="gs-svg-orange-soft" />
      <circle cx="184" cy="140" r="3" className="gs-svg-orange" />
      <rect x="200" y="134" width="132" height="5" rx="2.5" className="gs-svg-ink-2" />
      <rect x="200" y="144" width="92" height="4" rx="2" className="gs-svg-ink-faint gs-svg-dim" />
      <rect x="424" y="131" width="42" height="18" rx="5.5" className="gs-svg-teal-cta" />
      <text x="445" y="142.8" textAnchor="middle" fontSize="7.6" fontWeight="600" className="gs-svg-inverse gs-svg-text">
        {en ? "Keep" : "采纳"}
      </text>
      <rect x="472" y="131" width="36" height="18" rx="5.5" className="gs-svg-panel" />
      <rect x="472.5" y="131.5" width="35" height="17" rx="5" className="gs-svg-stroke" strokeWidth="0.9" />
      <text x="490" y="142.8" textAnchor="middle" fontSize="7.6" className="gs-svg-ink-muted gs-svg-text">
        {en ? "Skip" : "忽略"}
      </text>

      <line x1="176" y1="164" x2="508" y2="164" className="gs-svg-stroke-subtle" strokeWidth="1" />

      {/* 底部轻提示条 */}
      <circle cx="181" cy="180" r="4.5" className="gs-svg-muted-stroke" strokeWidth="1" />
      <text x="181" y="182.7" textAnchor="middle" fontSize="6.5" fontWeight="600" className="gs-svg-ink-muted gs-svg-text">
        ?
      </text>
      <text x="192" y="183" fontSize="7.8" className="gs-svg-ink-muted gs-svg-text">
        {en ? "Settings → Help" : "设置 → 使用帮助"}
      </text>
    </svg>
  );
}

export function GettingStarted({
  language,
  onDismiss,
  onOpenModels,
}: GettingStartedProps) {
  const [stepIndex, setStepIndex] = useState(0);
  const stepIndexRef = useRef(stepIndex);
  stepIndexRef.current = stepIndex;
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stepBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const dismissedRef = useRef(false);
  const onDismissRef = useRef(onDismiss);
  const onOpenModelsRef = useRef(onOpenModels);
  onDismissRef.current = onDismiss;
  onOpenModelsRef.current = onOpenModels;

  const titleId = useId();
  const descId = useId();

  const bundle = COPY[language] ?? COPY.zh;
  const totalSteps = bundle.steps.length;
  const currentStep = bundle.steps[stepIndex] ?? bundle.steps[0];
  const isFirst = stepIndex === 0;
  const isLast = stepIndex === totalSteps - 1;
  const en = language === "en";

  const dismissOnce = useCallback(() => {
    if (dismissedRef.current) return;
    dismissedRef.current = true;
    onDismissRef.current();
  }, []);

  const handleOpenModels = useCallback(() => {
    if (dismissedRef.current) return;
    onOpenModelsRef.current();
  }, []);

  // 打开原生 modal dialog 并在卸载时安全恢复焦点（兼容 React StrictMode 双调用）。
  useEffect(() => {
    const node = dialogRef.current;
    if (!node) return;

    const active = document.activeElement;
    if (active instanceof HTMLElement && !node.contains(active)) {
      previousFocusRef.current = active;
    }

    if (!node.open) {
      if (typeof node.showModal === "function") {
        node.showModal();
      } else {
        node.setAttribute("open", "");
      }
    }
    node.focus({ preventScroll: true });

    return () => {
      const focusedBeforeClose = document.activeElement;
      const shouldRestore =
        !focusedBeforeClose ||
        focusedBeforeClose === document.body ||
        node.contains(focusedBeforeClose);

      if (node.open) {
        if (typeof node.close === "function") {
          node.close();
        } else {
          node.removeAttribute("open");
        }
      }

      const prev = previousFocusRef.current;
      if (
        shouldRestore &&
        prev instanceof HTMLElement &&
        prev.isConnected &&
        !node.contains(prev)
      ) {
        prev.focus({ preventScroll: true });
      }
    };
  }, []);

  // 切步时重置矮视口滚动位置；若步进按钮卸载导致焦点脱落，拉回弹窗内。
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    const node = dialogRef.current;
    if (!node || !node.open) return;
    const active = document.activeElement;
    if (!active || !node.contains(active)) {
      node.focus({ preventScroll: true });
    }
  }, [stepIndex]);

  const stepByDelta = useCallback(
    (delta: number) => {
      const prev = stepIndexRef.current;
      const next = Math.max(0, Math.min(totalSteps - 1, prev + delta));
      if (next === prev) return;
      setStepIndex(next);
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest(".gs-steps")) {
        stepBtnRefs.current[next]?.focus({ preventScroll: true });
      }
    },
    [totalSteps],
  );

  // 捕获阶段统一接管 Esc、左右方向键、Tab 焦点环及背景工作台快捷键。
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      const node = dialogRef.current;
      if (!node || !node.open) return;
      if (event.isComposing) return;

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        dismissOnce();
        return;
      }

      if (isBlockedWorkbenchShortcut(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }

      if (event.key === "Tab") {
        const focusables = getFocusableElements(node);
        if (focusables.length === 0) {
          event.preventDefault();
          event.stopImmediatePropagation();
          node.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (!active || !node.contains(active) || active === node) {
          event.preventDefault();
          event.stopImmediatePropagation();
          (event.shiftKey ? last : first).focus();
          return;
        }
        if (event.shiftKey && active === first) {
          event.preventDefault();
          event.stopImmediatePropagation();
          last.focus();
          return;
        }
        if (!event.shiftKey && active === last) {
          event.preventDefault();
          event.stopImmediatePropagation();
          first.focus();
          return;
        }
        return;
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          event.stopImmediatePropagation();
          stepByDelta(-1);
          return;
        }
        if (event.key === "ArrowRight") {
          event.preventDefault();
          event.stopImmediatePropagation();
          stepByDelta(1);
          return;
        }
      }
    };

    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => window.removeEventListener("keydown", onWindowKeyDown, true);
  }, [dismissOnce, stepByDelta]);

  const handleCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault();
    dismissOnce();
  };

  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDialogElement>) => {
    event.nativeEvent.stopPropagation();
  };

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      className="gs-dialog"
      aria-labelledby={titleId}
      aria-describedby={descId}
      onCancel={handleCancel}
      onKeyDown={handleDialogKeyDown}
    >
      <div className="gs-frame">
        <div className="gs-scroll" ref={scrollRef}>
          <div className="gs-stage">
            <div className="gs-stage-bar">
              <span className="gs-stage-kicker">
                <span className="gs-brand-dot" aria-hidden="true" />
                <span>{bundle.kicker}</span>
                <span aria-hidden="true">·</span>
                <span>
                  {stepIndex + 1} / {totalSteps}
                </span>
              </span>
              <button
                type="button"
                className="gs-close-btn"
                onClick={dismissOnce}
                aria-label={bundle.closeLabel}
                title={bundle.closeLabel}
              >
                <CloseIcon width={16} height={16} />
              </button>
            </div>

            <div key={currentStep.id} className="gs-art-wrap">
              {currentStep.id === "welcome" ? <SceneWelcomeModels en={en} /> : null}
              {currentStep.id === "knowledge" ? <SceneKnowledgeScope en={en} /> : null}
              {currentStep.id === "evidence" ? <SceneAskCitation en={en} /> : null}
              {currentStep.id === "profile" ? <SceneProfileHelp en={en} /> : null}
            </div>
          </div>

          <div className="gs-content">
            <h2 id={titleId} className="gs-title">
              {currentStep.title}
            </h2>
            <p id={descId} className="gs-desc">
              {currentStep.description}
            </p>
            {currentStep.id === "welcome" ? (
              <div className="gs-inline-action">
                <button
                  type="button"
                  className="gs-model-btn"
                  onClick={handleOpenModels}
                >
                  <CpuIcon width={14} height={14} />
                  <span>{bundle.configureModels}</span>
                  <ArrowOutIcon width={13} height={13} />
                </button>
              </div>
            ) : null}
          </div>
        </div>

        <footer className="gs-footer">
          <div
            className="gs-steps"
            role="group"
            aria-label={bundle.progressLabel}
          >
            {bundle.steps.map((item, idx) => {
              const active = idx === stepIndex;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    stepBtnRefs.current[idx] = el;
                  }}
                  type="button"
                  className={active ? "gs-step-btn active" : "gs-step-btn"}
                  aria-label={bundle.stepAria(idx, item.title)}
                  aria-current={active ? "step" : undefined}
                  onClick={() => setStepIndex(idx)}
                >
                  <span className="gs-step-dot" aria-hidden="true" />
                </button>
              );
            })}
          </div>

          <div className="gs-actions">
            {!isLast ? (
              <button
                type="button"
                className="gs-btn gs-btn-skip"
                onClick={dismissOnce}
              >
                {bundle.skip}
              </button>
            ) : null}
            {!isFirst ? (
              <button
                type="button"
                className="gs-btn gs-btn-secondary"
                onClick={() => setStepIndex((prev) => Math.max(0, prev - 1))}
              >
                <ChevronLeftIcon width={14} height={14} />
                <span>{bundle.prev}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="gs-btn gs-btn-primary"
              onClick={() => {
                if (isLast) dismissOnce();
                else setStepIndex((prev) => Math.min(totalSteps - 1, prev + 1));
              }}
            >
              <span>{isLast ? bundle.done : bundle.next}</span>
              {!isLast ? <ChevronRightIcon width={14} height={14} /> : null}
            </button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}
