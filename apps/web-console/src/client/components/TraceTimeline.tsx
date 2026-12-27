/**
 * 助手执行轨迹：思考过程折叠块 + 工具调用步骤条。
 *
 * 参考 OpenCode / Claude Code / Antigravity 的克制风格：
 * - 思考流式到达时自动展开，正文开始后自动收成一行胶囊；
 * - 工具步骤保持单行，点击才展开脱敏预览，避免纵向空间被 JSON 淹没；
 * - 只渲染纯文本节点，不使用 HTML 注入或内联样式。
 */

import { useEffect, useRef, useState } from "react";
import { CheckIcon, CloseIcon, RecentClockIcon, BulbIcon, ChevronDownIcon, ChevronRightIcon } from "./icons.tsx";
import { SyntaxCode } from "./SyntaxCode.tsx";
import type { TraceStep, TraceStepStatus } from "../lib/types.ts";
import { dshSearchSummary } from "../lib/dsh-bridge.ts";

function formatSeconds(value: number | null): string | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  if (value >= 60) {
    const minutes = Math.floor(value / 60);
    const seconds = Math.round(value % 60);
    return `${minutes}m ${seconds}s`;
  }
  return `${value.toFixed(1)}s`;
}

const STATUS_LABEL: Record<TraceStepStatus, string> = {
  running: "运行中",
  success: "完成",
  denied: "已拒绝",
  failed: "失败",
  pending_approval: "待确认",
  cancelled: "已取消",
};

const workLabels = new Map([
  ["local_notes.write", "Write file"], ["local_notes.patch", "Edit file"],
  ["research.patch_note", "Edit note"], ["verifier.run_script", "Run verification"],
]);

const STATUS_LABEL_EN: Record<TraceStepStatus, string> = {
  running: "Running", success: "Done", denied: "Denied", failed: "Failed",
  pending_approval: "Needs approval", cancelled: "Cancelled",
};

const STATUS_CLASS: Record<TraceStepStatus, string> = {
  running: "tool-status-running",
  success: "tool-status-success",
  denied: "tool-status-denied",
  failed: "tool-status-failed",
  pending_approval: "tool-status-pending",
  cancelled: "tool-status-cancelled",
};

function StatusMark({ status, label }: { status: TraceStepStatus; label: string }) {
  if (status === "running") {
    return <span className="tool-spinner" aria-label={label} />;
  }
  if (status === "success") {
    return (
      <span className="tool-status-mark tool-status-success" aria-label={label}>
        <CheckIcon width={14} height={14}/>
      </span>
    );
  }
  if (status === "pending_approval") {
    return (
      <span className="tool-status-mark tool-status-pending" aria-label={label}>
        <RecentClockIcon width={14} height={14}/>
      </span>
    );
  }
  return (
    <span className={`tool-status-mark ${STATUS_CLASS[status]}`} aria-label={label}>
      <CloseIcon width={14} height={14}/>
    </span>
  );
}

interface ThinkingBlockProps {
  text: string;
  active: boolean;
  startedAt?: number | null;
  durationMs?: number | null;
  defaultExpanded?: boolean;
}

function ThinkingBlock({
  text,
  active,
  startedAt,
  durationMs,
  defaultExpanded = false,
}: ThinkingBlockProps) {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const previousActive = useRef(active);

  useEffect(() => {
    if (previousActive.current === active) return;
    previousActive.current = active;
    // 阶段切换时恢复自动策略：思考中展开，正文开始/回答完成后按偏好收起或保留展开。
    setManualOpen(null);
  }, [active]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 120);
    return () => window.clearInterval(timer);
  }, [active]);

  if (text.trim().length === 0) return null;

  const elapsedSeconds =
    active && typeof startedAt === "number"
      ? Math.max(0, (now - startedAt) / 1000)
      : typeof durationMs === "number"
        ? durationMs / 1000
        : null;
  const elapsed = formatSeconds(elapsedSeconds);
  const open = manualOpen ?? (active || defaultExpanded);

  return (
    <section
      className={[
        "thinking-block",
        active ? "thinking-block-live" : "thinking-block-done",
        open ? "thinking-block-open" : "thinking-block-collapsed",
      ].join(" ")}
      aria-label="思考过程"
    >
      <button
        type="button"
        className="thinking-head"
        aria-expanded={open}
        onClick={() => setManualOpen(!open)}
      >
        {active ? (
          <span className="thinking-live-dot" aria-hidden="true" />
        ) : (
          <span className="thinking-glyph" aria-hidden="true">
            <BulbIcon width={14} height={14}/>
          </span>
        )}
        {active ? (
          <>
            <span className="thinking-title">思考中…</span>
            {elapsed ? <span className="thinking-time">{elapsed}</span> : null}
          </>
        ) : (
          <>
            <span className="thinking-title">思考过程</span>
            {elapsed ? <span className="thinking-time">· {elapsed}</span> : null}
            <span className="thinking-toggle">{open ? <>收起 <ChevronDownIcon /></> : <>展开 <ChevronRightIcon /></>}</span>
          </>
        )}
      </button>
      <div
        className={open ? "thinking-body-wrap thinking-body-wrap-open" : "thinking-body-wrap"}
        aria-hidden={!open}
      >
        <div className="thinking-body-clip">
          <div className="thinking-body">{text}</div>
        </div>
      </div>
    </section>
  );
}

function ToolStepRow({
  step,
  en,
  defaultExpanded = false,
}: {
  step: TraceStep;
  en: boolean;
  defaultExpanded?: boolean;
}) {
  const [open, setOpen] = useState(defaultExpanded);
  const duration =
    typeof step.duration_ms === "number" ? `${Math.round(step.duration_ms)}ms` : "";
  const localTool = step.tool_name === "plugin.run";
  const workLabel = en && workLabels.get(step.tool_name);
  const dshSearch = step.tool_name === "dsh.search";
  const profile = step.tool_name === "userProfile" && en;
  const label = profile ? "Read relevant preferences" : dshSearch ? (en ? "Search DSH knowledge" : "检索 DSH 知识库") :
    localTool ? (en ? "Run plugin tool" : "运行插件工具") : workLabel || step.label || step.tool_name;
  const status = (en ? STATUS_LABEL_EN : STATUS_LABEL)[step.status];
  const rightText = dshSearch && en ? dshSearchSummary(step.result_summary ?? "") :
    workLabel && step.result_summary === "未执行" ? "Not run" :
    workLabel && /^(未完成|已取消|已新建|已追加|已修订并备份|验证通过)$/.test(step.result_summary ?? "") ? status :
    profile ? (step.result_summary ?? "").replace(/^本轮选用 (\d+) 条偏好$/, (_, count) =>
      count === "1" ? "1 preference selected" : count + " preferences selected") :
    localTool && en && step.result_summary ?
    (step.status === "success" ? "Text returned" : status) : step.result_summary ?? "";
  const target = localTool || dshSearch || profile ? "" : step.summary?.replace(/^(?:rel_path|query|name_contains):\s*/, "");
  const preview = step.preview ?? "";
  const hasBody = preview.length > 0 || (step.result_summary?.length ?? 0) > 0;

  return (
    <li className={`tool-step ${STATUS_CLASS[step.status]}`}>
      <button
        type="button"
        className="tool-step-head"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <StatusMark status={step.status} label={status} />
        <span className="tool-step-name">{label}</span>
        {target ? <span className="tool-step-summary" title={target}>· {target}</span> : null}
        <span className="tool-step-right">
          {rightText ? <span className="tool-step-result">{rightText}</span> : null}
          {duration ? <span className="tool-step-duration">· {duration}</span> : null}
          <span className="tool-step-chevron">{open ? <ChevronDownIcon width={14} height={14}/> : <ChevronRightIcon width={14} height={14}/>}</span>
        </span>
      </button>
      {open ? (
        <div className="tool-step-body">
          {preview ? (
            <pre className="tool-step-preview"><SyntaxCode code={preview}
              lang={preview.trimStart().startsWith("{") ? "json" : /^@@|^--- /m.test(preview) ? "diff"
                : (step.summary ?? "").match(/\.([a-z0-9]+)\b/i)?.[1] ?? ""} /></pre>
          ) : hasBody ? (
            <p className="tool-step-preview-text">{rightText}</p>
          ) : (
            <p className="tool-step-preview-text muted">{en ? "No preview for this step." : "该步骤没有可展开的预览摘要。"}</p>
          )}
          <p className="tool-step-foot">
            <span>{step.tool_name}</span>
            <span>{status}</span>
            {duration ? <span>{duration}</span> : null}
          </p>
        </div>
      ) : null}
    </li>
  );
}

export interface TraceTimelineProps {
  thinking: string;
  thinkingActive: boolean;
  thinkingStartedAt?: number | null;
  thinkingDurationMs?: number | null;
  trace: TraceStep[];
  streaming?: boolean;
  en?: boolean;
  defaultExpanded?: boolean;
}

export function TraceTimeline({
  thinking,
  thinkingActive,
  thinkingStartedAt,
  thinkingDurationMs,
  trace,
  streaming = false,
  en = false,
  defaultExpanded = false,
}: TraceTimelineProps) {
  const [manual, setManual] = useState<boolean>();
  const hasThinking = thinking.trim().length > 0;
  const hasTrace = trace.length > 0;
  if (!hasThinking && !hasTrace) return null;
  const attention = trace.some(step => ["running", "pending_approval", "failed", "denied"].includes(step.status));
  const open = manual ?? (defaultExpanded || streaming || attention);
  const count = en ? `${trace.length} tool ${trace.length === 1 ? "step" : "steps"}` : `工具记录 · ${trace.length} 步`;

  return (
    <div className="trace-region">
      {hasThinking ? (
        <ThinkingBlock
          text={thinking}
          active={thinkingActive}
          startedAt={thinkingStartedAt}
          durationMs={thinkingDurationMs}
          defaultExpanded={defaultExpanded}
        />
      ) : null}
      {hasTrace ? (
        <div>
          <button type="button" className="trace-disclosure" aria-expanded={open} onClick={() => setManual(!open)}>
            {open ? <ChevronDownIcon width={14} height={14}/> : <ChevronRightIcon width={14} height={14}/>}
            {count}
          </button>
          {open && <ol className="trace-timeline" aria-label={en ? "Tool history" : "工具调用轨迹"}>
            {trace.map((step) => (
              <ToolStepRow key={step.call_id} step={step} en={en} defaultExpanded={defaultExpanded} />
            ))}
          </ol>}
        </div>
      ) : null}
    </div>
  );
}
