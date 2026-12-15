/** 内置线性图标（内联 SVG，不依赖外链图标库）。 */

import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

function base(props: IconProps) {
  return {
    width: 17,
    height: 17,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    focusable: false,
    ...props,
  };
}

export function MoreIcon(props: IconProps) {
  return <svg {...base(props)}><path d="M5 12h.5m6.25 0h.5m6.25 0h.5" strokeWidth="2.5"/></svg>;
}

export function ChatFolderIcon(props: IconProps) {
  return <svg {...base(props)}>
    <path d="M6 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-5 3v-3Z"/>
    <path d="M9 11h6m-3-3v6"/>
  </svg>;
}

export function ArrowOutIcon(props: IconProps) {
  return <svg {...base(props)}><path d="M6 18 18 6M7 6h11v11"/></svg>;
}

export function SunIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
    </svg>
  );
}

export function PanelIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16" />
    </svg>
  );
}

export function SendIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="m4 12 16-8-5.5 16-2.7-6.3L4 12Z" />
      <path d="M11.8 13.7 20 4" />
    </svg>
  );
}

export function StopIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function ArrowDownIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 4v16m-7-7 7 7 7-7" />
    </svg>
  );
}

export function RefreshIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M20 11a8 8 0 1 0-2.3 6.3" />
      <path d="M20 4v7h-7" />
    </svg>
  );
}

export function BookIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15.5A2.5 2.5 0 0 0 17.5 16H4Z" />
      <path d="M4 5.5V21h13.5" />
    </svg>
  );
}

export function KeyIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="8" cy="15" r="4" />
      <path d="m11 12 8-8M16 4l3 3M14 6l2 2" />
    </svg>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

export function LeftPanelIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M9 4v16" />
    </svg>
  );
}

export function SettingsIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

export function ActivityIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
    </svg>
  );
}

export function UserIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.35-3.35" />
    </svg>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

export function ArrowUpIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <line x1="12" y1="19" x2="12" y2="5" />
      <polyline points="5 12 12 5 19 12" />
    </svg>
  );
}

export function FolderIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
    </svg>
  );
}

export function TrashIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </svg>
  );
}

export function EditIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
    </svg>
  );
}

export function StarIcon(props: IconProps & { filled?: boolean }) {
  const { filled, ...rest } = props;
  return (
    <svg {...base(rest)} fill={filled ? "currentColor" : "none"}>
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  );
}

export function ChevronLeftIcon(props: IconProps) {
  return <svg {...base(props)}><polyline points="15 18 9 12 15 6" /></svg>;
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

export function EyeIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

export function BulbIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M9 18h6" />
      <path d="M10 22h4" />
      <path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1 2v.3h6v-.3c0-.8.4-1.5 1-2A7 7 0 0 0 12 2Z" />
    </svg>
  );
}

export function WrenchIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
    </svg>
  );
}

export function AtlasIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9" strokeDasharray="3 2.2" />
      <circle cx="12" cy="12" r="4.5" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="18.2" cy="7.4" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="6.2" cy="16.4" r="1.3" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function PinIcon(props: IconProps & { filled?: boolean }) {
  const { filled, ...rest } = props;
  return (
    <svg {...base(rest)} fill={filled ? "currentColor" : "none"}>
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </svg>
  );
}

export function TargetIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="3.5" />
      <path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22" />
    </svg>
  );
}

export function ShareIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="m8.6 13.5 6.8 4M15.4 6.5l-6.8 4" />
    </svg>
  );
}

export function SlidersIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <line x1="4" y1="6" x2="20" y2="6" />
      <circle cx="9" cy="6" r="2" fill="currentColor" stroke="none" />
      <line x1="4" y1="12" x2="20" y2="12" />
      <circle cx="15" cy="12" r="2" fill="currentColor" stroke="none" />
      <line x1="4" y1="18" x2="20" y2="18" />
      <circle cx="10" cy="18" r="2" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

export function HelpCircleIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9.5" />
      <path d="M9.4 9.2a2.6 2.6 0 0 1 5.1.8c0 1.6-2.5 2-2.5 3.4" />
      <circle cx="12" cy="16.8" r="0.85" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function GuideArrowIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M5.2 3.5 L4.7 10.4 L11.1 8.3 Z" />
      <path
        d="M18.6 19.8 C 12.8 19.6, 10.9 14.5, 13.8 11.4 C 16.2 8.9, 19.9 11.2, 17.7 14.3 C 15.7 17.0, 11.2 15.2, 8.3 10.3"
        strokeDasharray="2.3 2.4"
      />
    </svg>
  );
}

/** 按最近对话时间排序/分组图标（逆时针时钟历史弧）。 */
export function RecentClockIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

/** 按对话创建时间排序/分组图标（带新增 + 标记的简洁日历）。 */
export function CreatedCalendarIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="3" y="4.5" width="18" height="16.5" rx="2.5" />
      <path d="M8 2.5v3.5M16 2.5v3.5M3 9.5h18" />
      <path d="M12 13v5M9.5 15.5h5" />
    </svg>
  );
}

/** 按最近知识库范围归类图标（带底部抽屉提手与横杠的档案文件夹）。 */
export function ScopeFolderIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M21 17.4a2.6 2.6 0 0 1-2.6 2.6H5.6A2.6 2.6 0 0 1 3 17.4V6.6A2.6 2.6 0 0 1 5.6 4h3.7c.62 0 1.2.3 1.56.8l.98 1.4c.36.5.94.8 1.56.8h5A2.6 2.6 0 0 1 21 9.6Z" />
      <path d="M7.6 20v-3.1a2.1 2.1 0 0 1 2.1-2.1h4.6a2.1 2.1 0 0 1 2.1 2.1V20" />
      <path d="M10.2 17.4h3.6" />
    </svg>
  );
}

/** 外观与主题图标（标准几何调色盘）。 */
export function PaletteIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z" />
      <circle cx="13.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="17.5" cy="10.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="6.5" cy="12.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="8.5" cy="7.5" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** 键盘快捷键图标。 */
export function KeyboardIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="2.5" y="5" width="19" height="14" rx="2.6" />
      <path d="M6.5 9.5h.01M10 9.5h.01M13.5 9.5h.01M17 9.5h.01" />
      <path d="M6.5 13h.01M17 13h.01M9.5 15.2h5" />
    </svg>
  );
}

/** 模型与计算芯片图标。 */
export function CpuIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="6" y="6" width="12" height="12" rx="2.2" />
      <rect x="9.5" y="9.5" width="5" height="5" rx="0.8" />
      <path d="M9 2.5v3.5M15 2.5v3.5M9 18v3.5M15 18v3.5M2.5 9h3.5M2.5 15h3.5M18 9h3.5M18 15h3.5" />
    </svg>
  );
}

/** 指令与性格图标（带星标的系统提示词文档）。 */
export function SparklesDocIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M14 3H7a2.5 2.5 0 0 0-2.5 2.5v13A2.5 2.5 0 0 0 7 21h10a2.5 2.5 0 0 0 2.5-2.5V10.5" />
      <path d="M8.5 11.5h5M8.5 15.5h7" />
      <path d="M18.5 2.8v4.4M16.3 5h4.4" />
    </svg>
  );
}

/** 编排与预算图标（双分支工作流节点）。 */
export function WorkflowIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="3.5" y="4" width="6" height="6" rx="1.6" />
      <rect x="14.5" y="4" width="6" height="6" rx="1.6" />
      <rect x="14.5" y="14" width="6" height="6" rx="1.6" />
      <path d="M9.5 7h5M6.5 10v5a2 2 0 0 0 2 2h6" />
    </svg>
  );
}

/** 跨端接入 (MCP) 图标（简洁插头连接器）。 */
export function PlugIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 22v-5" />
      <path d="M9 8V3M15 8V3" />
      <path d="M18 8v5a6 6 0 0 1-12 0V8Z" />
    </svg>
  );
}

export function PuzzlePluginIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 4h5V3a2.5 2.5 0 0 1 5 0v1h5v5h1a2.5 2.5 0 0 1 0 5h-1v6h-6v-1a2.5 2.5 0 0 0-5 0v1H4v-6h1a2.5 2.5 0 0 0 0-5H4Z" />
    </svg>
  );
}

/** 安全与权限图标（带校验勾的盾牌）。 */
export function ShieldIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 3 4.5 6.2v5.4c0 4.7 3.2 8.2 7.5 9.4 4.3-1.2 7.5-4.7 7.5-9.4V6.2L12 3Z" />
      <path d="m9.2 12.2 2 2 3.8-4.2" />
    </svg>
  );
}

/** 存储与数据图标（圆柱数据库）。 */
export function DatabaseIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <ellipse cx="12" cy="5.5" rx="7.5" ry="2.8" />
      <path d="M4.5 5.5v13c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8v-13" />
      <path d="M4.5 12c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8" />
    </svg>
  );
}

/** 诊断日志图标（圆角终端框）。 */
export function TerminalDocIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="3" y="4" width="18" height="16" rx="2.6" />
      <path d="m7.5 10 2.8 2.5-2.8 2.5M12.5 15h4" />
    </svg>
  );
}

/** 关于图标（信息圆环）。 */
export function InfoCircleIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9.2" />
      <path d="M12 11v5" />
      <circle cx="12" cy="7.8" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** 归档盒图标（会话归档与管理）。 */
export function ArchiveIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="3" y="4" width="18" height="4.5" rx="1.4" />
      <path d="M4.8 8.5v9.2A2.3 2.3 0 0 0 7.1 20h9.8a2.3 2.3 0 0 0 2.3-2.3V8.5" />
      <path d="M9.8 13h4.4" />
    </svg>
  );
}

/** 导出下载图标。 */
export function DownloadIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 4v11M7.5 11.5 12 16l4.5-4.5" />
      <path d="M4.5 19.5h15" />
    </svg>
  );
}

/** 知识批注书签图标。 */
export function BookmarkNoteIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 4.2A1.7 1.7 0 0 1 7.7 2.5h8.6A1.7 1.7 0 0 1 18 4.2V21l-6-3.8L6 21V4.2Z" />
      <path d="M9.2 8.2h5.6M9.2 11.6h3.8" />
    </svg>
  );
}

/** 分层章节大纲树图标。 */
export function OutlineTreeIcon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M4.5 6h15M8.5 12h11M11.5 18h8" />
      <circle cx="5" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="8" cy="18" r="1.2" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Savalet（知侍）官方品牌图形标（明暗自适应纯矢量 SVG，零内联样式严格过 CSP）。
 *
 * - 浅色模式（`[data-theme="light"]`）：纸白留白 × 14px 精准镂空深翡翠双册折框 × 13% 孔雀绿玉影 × 熔岩橘书脊连桥；
 * - 深色模式（`[data-theme="dark"]`）：曜石炭灰 × 实心亮白折面 × 沉静孔雀绿暗层 × 熔岩橘书脊连桥。
 */
export function SavaletMark(props: IconProps & { framed?: boolean }) {
  const { framed = false, className, width = 24, height = 24, ...rest } = props;
  const classes = [
    "savalet-mark-svg",
    framed ? "savalet-mark-framed" : "savalet-mark-bare",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  const transform = framed
    ? "translate(256 256) scale(0.64) translate(-512 -512)"
    : "translate(256 256) scale(1.12) translate(-512 -512)";

  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 512 512"
      fill="none"
      aria-hidden="true"
      focusable={false}
      className={classes}
      {...rest}
    >
      {framed ? (
        <path
          className="savalet-mark-bg"
          d="M 256 2 C 401.0 2 455.2 2 483.1 29.9 C 510 56.8 510 111.0 510 256 C 510 401.0 510 455.2 483.1 482.1 C 455.2 510 401.0 510 256 510 C 111.0 510 56.8 510 28.9 482.1 C 2 455.2 2 401.0 2 256 C 2 111.0 2 56.8 28.9 29.9 C 56.8 2 111.0 2 256 2 Z"
        />
      ) : null}
      <g transform={transform}>
        <path
          className="savalet-mark-fold"
          d="M 672 332 L 700 360 C 706 366 706 375 700 381 L 624 457 C 619 462 613 464 606 464 L 494 464 L 494 524 L 438.12 468.12 A 42.25 42.25 0 0 1 468 396 L 594 396 Z"
        />
        <path
          className="savalet-mark-fold"
          d="M 352 692 L 324 664 C 318 658 318 649 324 643 L 400 567 C 405 562 411 560 418 560 L 530 560 L 530 500 L 585.88 555.88 A 42.25 42.25 0 0 1 556 628 L 430 628 Z"
        />
        <path
          className="savalet-mark-core"
          d="M 443.94 312 L 665.93 312 A 5 5 0 0 1 669.46 320.54 L 594 396 L 468 396 A 42.25 42.25 0 0 0 438.12 468.12 L 530 560 L 433.94 560 A 24 24 0 0 1 416.97 552.97 L 319.14 455.14 A 20 20 0 0 1 319.14 426.86 L 426.97 319.03 A 24 24 0 0 1 443.94 312 Z"
        />
        <path
          className="savalet-mark-frame"
          fillRule="evenodd"
          d="M 443.94 312 L 665.93 312 A 5 5 0 0 1 669.46 320.54 L 594 396 L 468 396 A 42.25 42.25 0 0 0 438.12 468.12 L 530 560 L 433.94 560 A 24 24 0 0 1 416.97 552.97 L 319.14 455.14 A 20 20 0 0 1 319.14 426.86 L 426.97 319.03 A 24 24 0 0 1 443.94 312 Z M 443.94 326 A 10 10 0 0 0 436.87 328.93 L 329.04 436.76 A 6 6 0 0 0 329.04 445.24 L 426.87 543.07 A 10 10 0 0 0 433.94 546 L 496.20 546 L 428.23 478.02 A 56.25 56.25 0 0 1 468 382 L 588.20 382 L 644.20 326 Z"
        />
        <path
          className="savalet-mark-core"
          d="M 580.06 712 L 358.07 712 A 5 5 0 0 1 354.54 703.46 L 430 628 L 556 628 A 42.25 42.25 0 0 0 585.88 555.88 L 494 464 L 590.06 464 A 24 24 0 0 1 607.03 471.03 L 704.86 568.86 A 20 20 0 0 1 704.86 597.14 L 597.03 704.97 A 24 24 0 0 1 580.06 712 Z"
        />
        <path
          className="savalet-mark-frame"
          fillRule="evenodd"
          d="M 580.06 712 L 358.07 712 A 5 5 0 0 1 354.54 703.46 L 430 628 L 556 628 A 42.25 42.25 0 0 0 585.88 555.88 L 494 464 L 590.06 464 A 24 24 0 0 1 607.03 471.03 L 704.86 568.86 A 20 20 0 0 1 704.86 597.14 L 597.03 704.97 A 24 24 0 0 1 580.06 712 Z M 580.06 698 A 10 10 0 0 0 587.13 695.07 L 694.96 587.24 A 6 6 0 0 0 694.96 578.76 L 597.13 480.93 A 10 10 0 0 0 590.06 478 L 527.80 478 L 595.77 545.98 A 56.25 56.25 0 0 1 556 642 L 435.80 642 L 379.80 698 Z"
        />
        <polygon className="savalet-mark-bridge" points="494,464 530,500 530,560 494,524" />
        <polygon className="savalet-mark-bridge-fold" points="494,464 530,500 530,518" />
      </g>
    </svg>
  );
}

/** 自定义无边框桌面窗口控制图标（1px 精密线性风格，对齐 Antigravity / Windows 11）。 */
export function WindowMinimizeIcon(props: IconProps) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" {...props}>
      <path d="M2 6.5h8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

export function WindowMaximizeIcon(props: IconProps) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" {...props}>
      <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1.2" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}

export function WindowRestoreIcon(props: IconProps) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" {...props}>
      <rect x="2" y="3.6" width="6.4" height="6.4" rx="1" stroke="currentColor" strokeWidth="1.15" />
      <path d="M4.2 3.6V2.5a.9.9 0 0 1 .9-.9h4.4a.9.9 0 0 1 .9.9v4.4a.9.9 0 0 1-.9.9H8.4" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" />
    </svg>
  );
}

export function WindowCloseIcon(props: IconProps) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" {...props}>
      <path d="M2.6 2.6l6.8 6.8M9.4 2.6l-6.8 6.8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    </svg>
  );
}
