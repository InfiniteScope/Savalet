/**
 * Agent Harness 个性化设置子面板集合（指令与性格、编排与预算、跨端接入、存储与归档、快捷键）。
 *
 * 严格零内联样式（兼容严格 CSP `style-src 'self'`），所有视觉状态与分段条均通过 CSS 类与 SVG 属性表达。
 */

import { JSON_AGENT_CLIENTS, jsonAgentSnippet, type JsonAgentId } from "@savalet/contracts/agent-clients";
import { settingsConflict } from "../lib/model-services.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useScenarios } from "./ProfileScenarios.tsx";
import { settingsMessage } from "../lib/settings-feedback.ts";
import { allFrozen, folderScopeKey } from "../lib/folder-activity.ts";
import { changedMcp, connectionNextStep, mcpCheckText, type McpCheck } from "../lib/mcp-doctor.ts";
import { SettingLabel } from "./SettingHelp.tsx";
import { AgentLearning } from "./AgentLearning.tsx";
import { MobilePairing } from "./MobilePairing.tsx";
import { DataTransferPanel } from "./DataTransferPanel.tsx";
import { ConfirmAction } from "./ActionMenu.tsx";
import { sessionBusy, sessionBusyMessage } from "../lib/work-status.ts";
import {
  ApiError,
  applyLocalAgentInstallApi,
  checkLocalMcp,
  detectLocalAgentsApi,
  exportLocalAgentSkill,
  exportContextPackToDirectory,
  exportPersistedSession,
  fetchContextPackPreview,
  fetchDefaultNotesWorkspace,
  fetchSessions,
  fetchStorageOverview,
  pickWorkspaceFolder,
  previewLocalAgentInstallApi,
  resetHarnessSettings,
  runStorageMaintenance,
  saveHarnessSettings,
  updateDefaultNotesWorkspace,
  updatePersistedSession,
} from "../lib/api.ts";
import type { SendKeyMode } from "../lib/ui-prefs.ts";
import type { UiLanguage } from "../lib/theme.ts";
import {
  buildContextThresholdPresets,
  formatContextTokensShort,
  sliderStepForMaxTokens,
  type ActiveModelContextLimit,
} from "../lib/context-limits.ts";
import {
  SHORTCUT_DEFINITIONS,
  eventToKeyCombo,
  findShortcutConflict,
  formatKeyComboParts,
  resolveShortcutMap,
  validateCustomCombo,
  type ShortcutActionId,
} from "../lib/shortcuts.ts";
import type {
  AgentInstallApplyResponse,
  AgentInstallComponentState,
  AgentInstallPreview,
  AgentInstallRequest,
  CitationDensity,
  ContextPackExportResult,
  ContextPackPreviewPayload,
  DefaultNotesWorkspaceInfo,
  DetectedLocalAgent,
  HarnessInstructionsSettings,
  HarnessSettingsSnapshot,
  HarnessShortcutsPatch,
  HealthPayload,
  KnowledgePartitionInfo,
  LocalAgentId,
  OutputLanguagePref,
  ReasoningEffort,
  ResponseTone,
  SessionSummaryItem,
  StorageCategoryStat,
  StorageOverviewSnapshot,
} from "../lib/types.ts";
import {
  ActivityIcon,
  ArchiveIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  RefreshIcon,
  TrashIcon,
} from "./icons.tsx";

// ---------- 通用工具 ----------

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDateTime(iso: string, en: boolean): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  try {
    return new Intl.DateTimeFormat(en ? "en-US" : "zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return iso.replace("T", " ").slice(0, 19);
  }
}

async function copyPlainText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.className = "v2-sr-copy-buffer";
    document.body.appendChild(textarea);
    try {
      textarea.select();
      return document.execCommand("copy");
    } finally {
      textarea.remove();
    }
  } catch {
    return false;
  }
}

function triggerMarkdownDownload(filename: string, markdown: string): void {
  downloadAgentFile(filename, new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
}

function downloadAgentFile(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ============================================================================
// 1. 指令与性格（InstructionsSettingsPanel）
// ============================================================================

const toneOptions = (en: boolean): ReadonlyArray<{
  value: ResponseTone;
  title: string;
  desc: string;
}> => [
  {
    value: "partner",
    title: en ? "Conversational" : "自然交流",
    desc: en ? "Adapt the tone and detail to your question and confirmed preferences (default)." : "根据问题和你确认过的偏好调整详略与语气（默认）",
  },
  {
    value: "concise",
    title: en ? "Concise" : "极致简洁",
    desc: en ? "Get to the point quickly with short lists and key findings." : "压缩铺垫与寒暄，多用条目与关键结论，适合高频查资料",
  },
  {
    value: "deep",
    title: en ? "In depth" : "深度剖析",
    desc: en ? "Explain the reasoning, trade-offs, limitations and risks." : "展开推演链路、边界条件、多方案取舍与潜在风险",
  },
  {
    value: "academic",
    title: en ? "Academic" : "学术严谨",
    desc: en ? "Use precise terms and distinguish verified facts from inferences." : "克制客观，严格区分已验证事实与合理推断，适合综述与论文",
  },
];

const promptSnippets = (en: boolean): ReadonlyArray<{ label: string; text: string }> => [
  {
    label: en ? "+ Compare in a table" : "+ 对比结论用表格",
    text: en ? "When comparing options, tools or ideas, highlight their key differences in a short Markdown table." : "当涉及多个方案、工具或概念对比时，优先用简洁 Markdown 表格呈现核心差异。",
  },
  {
    label: en ? "+ Add English terms in Chinese answers" : "+ 中文解释配英文术语",
    text: en ? "In Chinese answers, include the English term the first time a technical term appears." : "专业名词首次出现时，在中文后附上英文原词。",
  },
  {
    label: en ? "+ Lead with the conclusion" : "+ 先给结论再给步骤",
    text: en ? "Start with one or two actionable sentences. Then give the evidence and reasoning in separate sections." : "每个回答首段直接给出 1-2 句可执行结论，再分节补充证据与推导细节。",
  },
  {
    label: en ? "+ Include file paths" : "+ 代码示例附文件路径",
    text: en ? "When quoting or suggesting changes to project code, include the exact relative paths and relevant function names." : "引用项目代码或提出修改建议时，标明精确相对路径与关键函数名。",
  },
];

function previewCompiledInstructionBlock(draft: HarnessInstructionsSettings, en: boolean): string {
  const lines: string[] = [];
  if (draft.tone === "concise") {
    lines.push(en ? "- Keep answers concise. Use short paragraphs and lists." : "- 表达风格：极致简洁，直奔主题，压缩铺垫，优先用短段落与列表。");
  } else if (draft.tone === "deep") {
    lines.push(en ? "- Explain the reasoning, trade-offs and limitations in depth." : "- 表达风格：深度剖析，展开原理解析、取舍对比与边界条件。");
  } else if (draft.tone === "academic") {
    lines.push(en ? "- Use precise terminology and distinguish verified facts from inferences." : "- 表达风格：学术严谨，术语准确，明确区分已证实事实与推断。");
  } else {
    lines.push(en ? "- Adapt to the question and confirmed preferences (default)." : "- 表达风格：跟随当前问题和已确认的偏好（默认）。");
  }

  if (draft.output_language === "zh") {
    lines.push(en ? "- Answer in clear, concise Simplified Chinese." : "- 输出语言：优先使用简洁自然的简体中文回答。");
  } else if (draft.output_language === "en") {
    lines.push("- Output language: respond in clear, concise English unless requested otherwise.");
  } else {
    lines.push(en ? "- Answer in the language of the question." : "- 输出语言：自动跟随当前提问语言。");
  }

  if (draft.citation_density === "strict") {
    lines.push(en ? "- Verify each key fact and cite the exact source [n] whenever possible." : "- 引用密度：严格核验，每条关键事实尽量附上精确 [n] 证据编号。");
  } else if (draft.citation_density === "minimal") {
    lines.push(en ? "- Use inline citations [n] only for key arguments and source conclusions." : "- 引用密度：精简内联，仅在关键论点与原文结论处标注 [n]。");
  } else {
    lines.push(en ? "- Cite key facts and quotations with [n] (standard)." : "- 引用密度：标准模式，在关键事实与引用处自然标注 [n]。");
  }

  const trimmed = draft.custom_prompt.trim();
  if (trimmed.length > 0) {
    lines.push("", en ? "[Custom instructions]" : "【主人自定义补充指令】", trimmed);
  }
  return lines.join("\n");
}

export interface InstructionsSettingsPanelProps {
  settings: HarnessSettingsSnapshot;
  language?: UiLanguage;
  onUpdated: (next: HarnessSettingsSnapshot) => void;
  onNotify?: (message: string) => void;
}

// A response to another settings change carries the whole snapshot. Follow
// the confirmed values for untouched fields without discarding local edits.
function usePanelDraft<T extends object>(section: T) {
  const [edits, setEdits] = useState<Partial<T>>({});
  function setDraft(update: (prev: T) => T) {
    setEdits(prev => {
      const next = update({ ...section, ...prev });
      const changed: Partial<T> = {};
      for (const key of Object.keys(section) as (keyof T)[]) {
        if (next[key] !== section[key]) changed[key] = next[key];
      }
      return changed;
    });
  }
  return { draft: { ...section, ...edits }, setDraft, clearDraft: () => setEdits({}) };
}

export function InstructionsSettingsPanel({
  settings,
  language = "zh",
  onUpdated,
  onNotify,
}: InstructionsSettingsPanelProps) {
  const en = language === "en";
  const { draft, setDraft, clearDraft } = usePanelDraft(settings.instructions);
  const [confirmReset, setConfirmReset] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showPreview, setShowPreview] = useState(false);

  const dirty =
    draft.tone !== settings.instructions.tone ||
    draft.output_language !== settings.instructions.output_language ||
    draft.citation_density !== settings.instructions.citation_density ||
    draft.custom_prompt.trim() !== settings.instructions.custom_prompt.trim();

  const compiledPreview = useMemo(() => previewCompiledInstructionBlock(draft, en), [draft, en]);

  async function handleSave() {
    setSaving(true);
    try {
      const res = await saveHarnessSettings({ instructions: draft });
      onUpdated(res.settings);
      clearDraft();
      onNotify?.(en ? "Instructions saved for your next chat turn." : "指令已保存，下一轮对话生效");
    } catch (err) {
      onNotify?.(settingsConflict(en, err) ?? (en ? "Could not save instructions. Try again." :
        err instanceof Error ? `保存失败：${err.message}` : "保存指令设置失败"));
    } finally {
      setSaving(false);
    }
  }

  async function handleReset() {
    setConfirmReset(false);
    setSaving(true);
    try {
      const res = await resetHarnessSettings("instructions");
      onUpdated(res.settings);
      clearDraft();
      onNotify?.(en ? "Default instructions restored." : "已重置指令与性格为默认设置");
    } catch (err) {
      onNotify?.(settingsConflict(en, err) ?? (en ? "Could not reset instructions. Try again." :
        err instanceof Error ? `重置失败：${err.message}` : "重置失败"));
    } finally {
      setSaving(false);
    }
  }

  function appendSnippet(text: string) {
    setDraft((prev) => {
      const existing = prev.custom_prompt.trim();
      if (existing.includes(text)) return prev;
      const nextText = existing ? `${existing}\n- ${text}` : `- ${text}`;
      return { ...prev, custom_prompt: nextText.slice(0, 4000) };
    });
  }

  return (
    <div className="v2-settings-pane" inert={saving} data-settings-draft={saving ? "saving" : dirty ? "instructions" : undefined}>
      {confirmReset && <ConfirmAction
        title={en ? "Reset instructions?" : "恢复默认指令与性格？"}
        explanation={en
          ? "This clears your saved custom instructions and unsaved edits, and resets the tone, language and citation preferences."
          : "将清除已保存的自定义指令和本页未保存的修改，语气、回答语言和引用密度也会恢复默认。"}
        cancel={en ? "Cancel" : "取消"} confirm={en ? "Reset instructions" : "恢复默认"}
        onCancel={() => setConfirmReset(false)} onConfirm={() => void handleReset()}
      />}
      <div className="v2-harness-banner">
        <strong>{en ? "Owner only" : "主人独占隔离 · 不可覆写安全红线"}</strong>
        <span>
          {en ? "These instructions apply to your chats. They cannot change tool permissions." : "这些指令用于你的对话，不能更改工具的权限。"}
        </span>
      </div>

      <section className="v2-st-section" data-setting="persona" tabIndex={-1}>
        <div className="v2-st-section-head">
          <h4>{en ? "Response style" : "对话性格与回答风格"}</h4>
          <span className="v2-muted-hint">{en ? "Sets the default tone across models." : "影响所有对话路由的默认表达节奏"}</span>
        </div>
        <div className="v2-tone-grid">
          {toneOptions(en).map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={draft.tone === opt.value ? "v2-tone-card active" : "v2-tone-card"}
              onClick={() => setDraft((prev) => ({ ...prev, tone: opt.value }))}
            >
              <span className="v2-tone-title">{opt.title}</span>
              <span className="v2-tone-desc">{opt.desc}</span>
            </button>
          ))}
        </div>
      </section>

      <div className="v2-setting-row">
        <div className="v2-setting-info">
          <SettingLabel en={en} label={en ? "Response language" : "默认输出语言"}
            hint={en ? "Quoted passages keep their original language." : "约束模型回答语言（不改变知识库原文引用语言）"} />
        </div>
        <div className="v2-seg-pills">
          {(
            [
              ["auto", en ? "Match question" : "跟随提问"],
              ["zh", en ? "Simplified Chinese" : "简体中文"],
              ["en", "English"],
            ] as ReadonlyArray<[OutputLanguagePref, string]>
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              className={draft.output_language === val ? "v2-seg-pill active" : "v2-seg-pill"}
              onClick={() => setDraft((prev) => ({ ...prev, output_language: val }))}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="v2-setting-row">
        <div className="v2-setting-info">
          <SettingLabel en={en} label={en ? "Citation density" : "证据引用密度"}
            hint={en ? "Set how often to verify claims and include source numbers [n]." : "调节正文中 [n] 证据角标与逐句核验的严谨程度"} />
        </div>
        <div className="v2-seg-pills">
          {(
            [
              ["standard", en ? "Standard" : "标准"],
              ["strict", en ? "Strict" : "严格核验"],
              ["minimal", en ? "Minimal" : "精简内联"],
            ] as ReadonlyArray<[CitationDensity, string]>
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              className={draft.citation_density === val ? "v2-seg-pill active" : "v2-seg-pill"}
              onClick={() => setDraft((prev) => ({ ...prev, citation_density: val }))}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <section className="v2-st-section" data-setting="prompt" tabIndex={-1}>
        <div className="v2-st-section-head">
          <h4>{en ? "Custom instructions for all chats (like CLAUDE.md or AGENTS.md)" : "全局自定义指令（类似 CLAUDE.md / AGENTS.md）"}</h4>
          <span className="v2-muted-mono">{draft.custom_prompt.length} / 4000</span>
        </div>
        <div className="v2-snippet-chips">
          {promptSnippets(en).map((item) => (
            <button
              key={item.label}
              type="button"
              className="v2-snippet-chip"
              onClick={() => appendSnippet(item.text)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <textarea
          className="v2-harness-textarea"
          rows={6}
          maxLength={4000}
          value={draft.custom_prompt}
          onChange={(e) => setDraft((prev) => ({ ...prev, custom_prompt: e.target.value }))}
          placeholder={en ? "Describe your preferred format, how to address you, terms to use or topics to avoid…" : "写下希望 Savalet 在每次回答时默认遵循的规则，例如输出格式、称呼、常用术语、需要避开的内容等…"}
          aria-label={en ? "Global custom instructions" : "全局自定义指令"}
        />

        <div className="v2-harness-preview-toggle">
          <button
            type="button"
            className="v2-link-btn"
            onClick={() => setShowPreview((v) => !v)}
          >
            {showPreview ? en ? "Hide instruction preview" : "收起生效提示词片段预览" : en ? "Preview instructions" : "预览将注入的系统提示词片段"}
          </button>
        </div>
        {showPreview ? <pre className="v2-code-block">{compiledPreview}</pre> : null}
      </section>

      <div className="v2-harness-actions">
        <button
          type="button"
          className="v2-btn-pill"
          disabled={saving}
          onClick={() => setConfirmReset(true)}
        >
          {en ? "Reset defaults" : "恢复默认"}
        </button>
        <button
          type="button"
          className="v2-btn-pill primary"
          disabled={saving || !dirty}
          onClick={() => void handleSave()}
        >
          {saving ? en ? "Saving…" : "保存中…" : dirty ? en ? "Save instructions" : "保存指令设置" : en ? "Saved" : "已同步"}
        </button>
      </div>
    </div>
  );
}

// ============================================================================
// 2. 编排与预算（OrchestrationSettingsPanel）
// ============================================================================

export interface OrchestrationSettingsPanelProps {
  settings: HarnessSettingsSnapshot;
  onUpdated: (next: HarnessSettingsSnapshot) => void;
  autoCompactTokens: number;
  compactPresets: number[];
  modelContextLimit?: ActiveModelContextLimit;
  language?: UiLanguage;
  onCompactThresholdChange: (tokens: number) => Promise<void>;
  health: HealthPayload | null;
  onNotify?: (message: string) => void;
}

const MAX_OUTPUT_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: "跟随路由默认" },
  { value: 2048, label: "2048" },
  { value: 4096, label: "4096" },
  { value: 8192, label: "8192" },
  { value: 16384, label: "16384" },
  { value: 32768, label: "32768" },
  { value: 65536, label: "65536" },
];

const TIMEOUT_OPTIONS = [30, 60, 90, 120, 180] as const;

export function OrchestrationSettingsPanel({
  settings,
  onUpdated,
  autoCompactTokens,
  compactPresets,
  modelContextLimit,
  language = "zh",
  onCompactThresholdChange,
  health,
  onNotify,
}: OrchestrationSettingsPanelProps) {
  const { draft, setDraft, clearDraft } = usePanelDraft(settings.orchestration);
  const [confirmReset, setConfirmReset] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sliderValue, setThresholdDraft] = useState<number | null>(null);
  const [typedValue, setThresholdInput] = useState<string | null>(null);
  const [savingThreshold, setSavingThreshold] = useState(false);
  const thresholdDraft = sliderValue ?? autoCompactTokens;
  const thresholdInput = typedValue ?? String(thresholdDraft);

  const dirty =
    draft.max_agent_steps !== settings.orchestration.max_agent_steps ||
    draft.max_output_tokens !== settings.orchestration.max_output_tokens ||
    draft.temperature !== settings.orchestration.temperature ||
    draft.reasoning_effort !== settings.orchestration.reasoning_effort ||
    draft.step_timeout_sec !== settings.orchestration.step_timeout_sec ||
    draft.compaction_tail_turns !== settings.orchestration.compaction_tail_turns ||
    draft.enable_model_router_fallback !== settings.orchestration.enable_model_router_fallback;

  const maxContextTokens = Math.max(
    16_000,
    modelContextLimit?.maxTokens ?? Math.max(128_000, autoCompactTokens),
  );
  const modelMaxLabel = modelContextLimit?.modelLabel ?? (health?.llm?.main_model?.trim() || "Default");
  const presets = useMemo(() => {
    const dynamicPresets = buildContextThresholdPresets(maxContextTokens);
    if (dynamicPresets.length > 0) return dynamicPresets;
    return compactPresets.length > 0 ? [0, ...compactPresets] : [0, 32000, 64000, 96000, 128000];
  }, [compactPresets, maxContextTokens]);
  const sliderStep = sliderStepForMaxTokens(maxContextTokens);

  const commitThreshold = useCallback(
    async (raw: number) => {
      if (savingThreshold) return;
      const clamped = Math.max(0, Math.min(maxContextTokens, Math.round(raw)));
      setThresholdInput(null);
      if (clamped === autoCompactTokens) {
        setThresholdDraft(null);
        return;
      }
      setThresholdDraft(clamped);
      setSavingThreshold(true);
      try {
        await onCompactThresholdChange(clamped);
      } finally {
        // Use the confirmed server value after both rejection and normalization.
        setThresholdDraft(null);
        setSavingThreshold(false);
      }
    },
    [autoCompactTokens, maxContextTokens, onCompactThresholdChange, savingThreshold],
  );

  const commitThresholdInput = useCallback(() => {
    const trimmed = thresholdInput.trim();
    if (!trimmed) {
      setThresholdInput(String(thresholdDraft));
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setThresholdInput(String(thresholdDraft));
      return;
    }
    commitThreshold(parsed);
  }, [commitThreshold, thresholdDraft, thresholdInput]);

  const fastModel = health?.llm?.fast_model?.trim() || "—";
  const mainModel = health?.llm?.main_model?.trim() || "—";

  async function handleSave() {
    setSaving(true);
    try {
      const res = await saveHarnessSettings({ orchestration: draft });
      onUpdated(res.settings);
      clearDraft();
      onNotify?.(en ? "Orchestration settings saved." : "已保存 Agent 编排与预算参数");
    } catch (err) {
      onNotify?.(settingsConflict(en, err) ?? (en ? "Could not save orchestration settings. Try again." :
        err instanceof Error ? `保存失败：${err.message}` : "保存编排参数失败"));
    } finally {
      setSaving(false);
    }
  }

  async function handleResetAll() {
    setConfirmReset(false);
    setSaving(true);
    try {
      const res = await resetHarnessSettings("orchestration");
      onUpdated(res.settings);
      clearDraft();
      onNotify?.(en ? "Default orchestration settings restored." : "已恢复编排与预算参数为默认值");
    } catch (err) {
      onNotify?.(settingsConflict(en, err) ?? (en ? "Could not reset orchestration settings. Try again." :
        err instanceof Error ? `恢复默认失败：${err.message}` : "恢复默认失败"));
    } finally {
      setSaving(false);
    }
  }

  const en = language === "en";

  return (
    <div className="v2-settings-pane" inert={saving} data-settings-draft={saving || savingThreshold ? "saving" : dirty ? "orchestration" : undefined}>
      {confirmReset && <ConfirmAction
        title={en ? "Reset orchestration and budget?" : "恢复默认编排与预算？"}
        explanation={en
          ? "This replaces saved parameters and discards unsaved edits. The auto-compaction threshold stays unchanged."
          : "将覆盖已保存的编排与预算参数并放弃本页未保存的修改。自动压缩阈值保持不变。"}
        cancel={en ? "Cancel" : "取消"} confirm={en ? "Reset defaults" : "恢复默认"}
        onCancel={() => setConfirmReset(false)} onConfirm={() => void handleResetAll()}
      />}
      <section className="v2-st-section" data-setting="compaction" tabIndex={-1}>
        <div className="v2-st-section-head">
          <h4>{en ? "Context compaction" : "上下文压缩"}</h4>
          <span className="v2-muted-hint">
            {modelMaxLabel} · {en ? "Limit " : "上限 "}{formatContextTokensShort(maxContextTokens, language)}
          </span>
        </div>

        <div className="v2-setting-row v2-ctx-threshold-row">
          <div className="v2-setting-info">
            <SettingLabel en={en} label={en ? "Auto-compaction threshold" : "自动压缩阈值"}
              hint={en ? "Shorten the context sent to the model at this threshold. Local history stays intact. Choose a preset or enter a token count. Set 0 to turn off."
                : "达到阈值后，缩短发给模型的上下文，保留本地原文。可选预设或输入 Token 数，设为 0 关闭。"} />
          </div>
          <div className="v2-ctx-threshold-ctrl">
            <div
              className="v2-seg-pills"
              role="group"
              aria-label={en ? "Context threshold presets" : "上下文长度预设档位"}
            >
              {presets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={savingThreshold}
                  aria-pressed={thresholdDraft === preset}
                  className={thresholdDraft === preset ? "v2-seg-pill active" : "v2-seg-pill"}
                  onClick={() => commitThreshold(preset)}
                >
                  {formatContextTokensShort(preset, language)}
                </button>
              ))}
            </div>
            <div className="v2-ctx-custom-row">
              <input
                type="range"
                className="v2-ctx-range"
                min={0}
                max={maxContextTokens}
                step={sliderStep}
                disabled={savingThreshold}
                value={Math.min(maxContextTokens, Math.max(0, thresholdDraft))}
                aria-label={en ? "Context length slider" : "上下文长度连续滑块"}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setThresholdDraft(next);
                  setThresholdInput(String(next));
                }}
                onPointerUp={() => commitThreshold(thresholdDraft)}
                onKeyUp={() => commitThreshold(thresholdDraft)}
                onBlur={() => commitThreshold(thresholdDraft)}
              />
              <div className="v2-ctx-num-wrap">
                <input
                  type="number"
                  className="v2-ctx-num-input"
                  min={0}
                  max={maxContextTokens}
                  step={1}
                  disabled={savingThreshold}
                  inputMode="numeric"
                  value={thresholdInput}
                  aria-label={en ? "Exact context tokens" : "自定义上下文 Token 数值"}
                  onChange={(e) => setThresholdInput(e.target.value)}
                  onBlur={commitThresholdInput}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitThresholdInput();
                    }
                  }}
                />
                <span className="v2-ctx-num-unit">tok</span>
              </div>
              <span className="v2-ctx-num-badge">
                {thresholdDraft <= 0
                  ? (en ? "Off" : "不自动压缩")
                  : formatContextTokensShort(thresholdDraft, language)}
              </span>
            </div>
          </div>
        </div>

        <div className="v2-setting-row">
          <div className="v2-setting-info">
            <SettingLabel en={en} label={en ? "Recent turns to keep" : "保留最近对话"}
              hint={en ? "Keep the latest turns in full when compacting context." : `最近 ${draft.compaction_tail_turns} 轮对话保留原文。`} />
          </div>
          <div className="v2-slider-ctrl">
            <input
              type="range"
              min={2}
              max={8}
              step={1}
              value={draft.compaction_tail_turns}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  compaction_tail_turns: Number(e.target.value),
                }))
              }
              aria-label={en ? "Recent turns to keep" : "保留最近对话"}
            />
            <span className="v2-slider-val">{draft.compaction_tail_turns}{en ? " turns" : " 轮"}</span>
          </div>
        </div>
      </section>

      <section className="v2-st-section" data-setting="budget" tabIndex={-1}>
        <div className="v2-st-section-head">
          <h4>{en ? "Task limits and reasoning" : "任务执行与推理预算"}</h4>
        </div>

        <div className="v2-setting-row">
          <div className="v2-setting-info">
            <SettingLabel en={en} label={en ? "Agent steps" : "Agent 执行步数"}
              hint={en ? "Slide left for Auto. Long tasks can grow by 4 steps at a time only while making progress, up to 80 steps. A limit of 2–32 stays fixed. Timeouts still apply."
                : "最左侧为自动。长任务持续取得实质进展时才可每次增加 4 步，最多 80 步。手动设置的 2–32 步上限固定，超时限制仍有效。"} />
            <span className="v2-setting-desc">
              {en ? "Extra steps in Auto may increase model costs." : "自动加步可能增加模型费用。"}
            </span>
          </div>
          <div className="v2-slider-ctrl">
            <input
              type="range"
              min={1}
              max={32}
              step={1}
              value={draft.max_agent_steps || 1}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  max_agent_steps: Number(e.target.value) === 1 ? 0 : Number(e.target.value),
                }))
              }
              aria-label={en ? "Agent steps" : "Agent 执行步数"}
              aria-valuetext={draft.max_agent_steps ? draft.max_agent_steps + (en ? " steps" : " 步") : en ? "Auto" : "自动"}
            />
            <span className="v2-slider-val">{draft.max_agent_steps ? draft.max_agent_steps + (en ? " steps" : " 步") : en ? "Auto" : "自动"}</span>
          </div>
        </div>

        <div className="v2-setting-row">
          <div className="v2-setting-info">
            <SettingLabel en={en} label={en ? "Temperature" : "采样温度"}
              hint={en ? "Use 0.0–0.2 for precise citations and code analysis or 0.5–0.9 for brainstorming and editing." : "0.0–0.2 适合引证与代码分析，0.5–0.9 适合创意写作。"} />
          </div>
          <div className="v2-slider-ctrl">
            <input
              type="range"
              min={0}
              max={1.2}
              step={0.05}
              value={draft.temperature}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  temperature: Number(Number(e.target.value).toFixed(2)),
                }))
              }
              aria-label={en ? "Temperature" : "采样温度"}
            />
            <span className="v2-slider-val">{draft.temperature.toFixed(2)}</span>
          </div>
        </div>

        <div className="v2-setting-row">
          <div className="v2-setting-info">
            <SettingLabel en={en} label={en ? "Reasoning effort" : "推理深度"}
              hint={en ? "Set how deeply the model analyzes complex questions and compares documents." : "调节模型在复杂问答与多文档比对时的思考展开深度"} />
          </div>
          <div className="v2-seg-pills">
            {(
              [
                ["auto", en ? "Auto" : "自动"],
                ["low", en ? "Low" : "轻度"],
                ["medium", en ? "Medium" : "均衡"],
                ["high", en ? "High" : "深度"],
              ] as ReadonlyArray<[ReasoningEffort, string]>
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={draft.reasoning_effort === val ? "v2-seg-pill active" : "v2-seg-pill"}
                onClick={() => setDraft((prev) => ({ ...prev, reasoning_effort: val }))}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="v2-setting-row">
          <div className="v2-setting-info">
            <SettingLabel en={en} label={en ? "Output token limit" : "单次输出 Token 上限"}
              hint={en ? "The default depends on the task. Model limits still apply." : "默认按任务分配，实际长度还受模型限制。"} />
          </div>
          <select
            className="select-input"
            aria-label={en ? "Output token limit" : "单次输出 Token 上限"}
            value={draft.max_output_tokens}
            onChange={(e) => {
              const value = Number(e.currentTarget.value);
              setDraft((prev) => ({ ...prev, max_output_tokens: value }));
            }}
          >
            {!MAX_OUTPUT_OPTIONS.some(opt => opt.value === draft.max_output_tokens) && (
              <option value={draft.max_output_tokens}>{draft.max_output_tokens}</option>
            )}
            {MAX_OUTPUT_OPTIONS.map(opt => (
              <option key={opt.value} value={opt.value}>{en && opt.value === 0 ? "Routing default" : opt.label}</option>
            ))}
          </select>
        </div>

        <div className="v2-setting-row">
          <div className="v2-setting-info">
            <SettingLabel en={en} label={en ? "Timeout per step" : "单步等待上限"}
              hint={en ? "The timer resets while the model continues to respond." : "每步等待模型响应的时间，持续输出时会续期。"} />
          </div>
          <div className="v2-seg-pills">
            {TIMEOUT_OPTIONS.map((sec) => (
              <button
                key={sec}
                type="button"
                className={draft.step_timeout_sec === sec ? "v2-seg-pill active" : "v2-seg-pill"}
                onClick={() => setDraft((prev) => ({ ...prev, step_timeout_sec: sec }))}
              >
                {`${sec}s`}
              </button>
            ))}
          </div>
        </div>

        <div className="v2-setting-row">
          <div className="v2-setting-info">
            <span className="v2-setting-label">{en ? "Use the fast model for fallback routing" : "用快速模型辅助路由"}</span>
            <span className="v2-setting-desc">{en ? "If rules are inconclusive, a model call may incur charges." : "规则无法判断时会调用模型，可能产生费用。"}</span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={draft.enable_model_router_fallback}
            className={draft.enable_model_router_fallback ? "v2-switch on" : "v2-switch"}
            onClick={() =>
              setDraft((prev) => ({
                ...prev,
                enable_model_router_fallback: !prev.enable_model_router_fallback,
              }))
            }
          >
            <span className="v2-switch-thumb" />
          </button>
        </div>
      </section>

      <section className="v2-st-section">
        <div className="v2-st-section-head">
          <h4>{en ? "Models and service status" : "当前引擎与路由运行态"}</h4>
        </div>
        <div className="v2-setting-row">
          <div className="v2-setting-info">
            <span className="v2-setting-label">{en ? "Model routing" : "当前双档模型路由"}</span>
            <span className="v2-setting-desc">
              {en ? "Fast handles lookups and summaries. Main combines sources. Switch for one turn in the composer." : "Fast 档负责快速检索与摘要，Main 档负责多文档深度综合；可在输入框左下角单轮切换"}
            </span>
          </div>
          <span className="v2-pill-tag mono">
            {fastModel} / {mainModel}
          </span>
        </div>
        <div className="v2-setting-row">
          <div className="v2-setting-info">
            <span className="v2-setting-label">{en ? "Local data service and index" : "本地数据面与索引状态"}</span>
            <span className="v2-setting-desc">
              {health?.ipc?.ok
                ? en ? `savaletd v${health.ipc.version ?? "0.1"} · Ready workspaces ${health.ipc.workspaces_ready ?? health.workspaces_count ?? 0} · Index queue ${health.ipc.index_queue_depth ?? 0}`
                : `savaletd v${health.ipc.version ?? "0.1"} · 已就绪工作区 ${health.ipc.workspaces_ready ?? health.workspaces_count ?? 0} 个 · 待索引队列 ${health.ipc.index_queue_depth ?? 0}`
                : en ? "The data service is starting or disconnected. Check Diagnostics for details." : "savaletd 数据面当前未连接或正在启动，请切换至「诊断日志」排查。"}
            </span>
          </div>
          <span className={health?.ipc?.ok ? "v2-pill-tag confirmed" : "v2-pill-tag danger"}>
            {health?.ipc?.ok ? en ? "Running" : "运行正常" : en ? "Disconnected" : "连接异常"}
          </span>
        </div>
      </section>

      <div className="v2-harness-actions">
        <button
          type="button"
          className="v2-btn-pill"
          disabled={saving}
          onClick={() => setConfirmReset(true)}
        >
          {en ? "Reset defaults" : "恢复默认"}
        </button>
        <button
          type="button"
          className="v2-btn-pill primary"
          disabled={saving || !dirty}
          onClick={() => void handleSave()}
        >
          {saving ? en ? "Saving…" : "保存中…" : dirty ? en ? "Save orchestration" : "保存编排参数" : en ? "Saved" : "已同步"}
        </button>
      </div>
    </div>
  );
}

// ============================================================================
// 3. 跨端接入与镜像（InteropSettingsPanel）
// ============================================================================

const setupPrompt = (en: boolean) => en ? "Install Savalet from https://github.com/InfiniteScope/Savalet or use my existing installation. Keep existing settings, connect your current client and verify the connection. Ask before accessing private files or credentials." : "请从 https://github.com/InfiniteScope/Savalet 安装或复用本机 Savalet，保留已有配置，接入你当前的客户端并验证连接。涉及私人资料或密钥时先征求我的同意。";

type ClientKey =
  | JsonAgentId
  | "generic"
  | "antigravity"
  | "claude-code"
  | "opencode"
  | "codex"
  | "kimi-code"
  | "deepseek-harness";

type InteropModeKey = "cli-skill" | "stdio" | "http";
export type InteropView = "local" | "manual" | "pack" | "mobile";

const interopViews = (en: boolean) => [
  { id: "local", title: en ? "Local clients" : "本机接入", desc: en ? "Connect or preview changes" : "选择客户端，一键接入或预览变更" },
  { id: "pack", title: en ? "Export brief" : "导出简报", desc: en ? "Choose what to copy or download" : "自选偏好与资料，复制或下载" },
  { id: "manual", title: en ? "Manual setup" : "手动配置", desc: en ? "Commands and MCP examples" : "查看命令与 MCP 配置示例" },
  { id: "mobile", title: en ? "Pair a phone" : "手机配对", desc: en ? "Scan a QR code or use a key" : "扫码或通过密钥连接" },
] as const;

const interopModes = (en: boolean) => [
  { id: "cli-skill", title: "CLI + Skill", desc: en ? "For local agents that can run commands. No background service required." : "CLI + Skill 无服务模式，适合可以执行命令的本机 Agent。" },
  { id: "stdio", title: "MCP stdio", desc: en ? "The client starts MCP over stdio. If the service is offline, it can still read the local index." : "MCP stdio（离线直读兜底）由客户端启动，未运行后台服务时只读访问本机索引。" },
  { id: "http", title: "MCP HTTP", desc: en ? "Connect to a running Savalet service using Streamable HTTP." : "通过 Streamable HTTP 连接已运行的 Savalet 服务。" },
] as const;

const interopClients = (en: boolean): ReadonlyArray<{
  id: ClientKey;
  label: string;
  configPath: string;
  skillPath: string;
}> => [
  {
    id: "generic",
    label: en ? "Other clients" : "其他客户端",
    configPath: en ? "Your client’s MCP settings" : "客户端的 MCP 设置",
    skillPath: en ? "<client skills folder>/savalet-context/SKILL.md" : "<客户端技能目录>/savalet-context/SKILL.md",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    configPath: "~/.gemini/config/mcp_config.json",
    skillPath: "~/.gemini/config/skills/savalet-context/SKILL.md",
  },
  {
    id: "claude-code",
    label: "Claude Code",
    configPath: ".mcp.json",
    skillPath: ".claude/skills/savalet-context/SKILL.md",
  },
  {
    id: "opencode",
    label: "OpenCode",
    configPath: "opencode.json",
    skillPath: ".opencode/skills/savalet-context/SKILL.md",
  },
  {
    id: "codex",
    label: "Codex",
    configPath: "~/.codex/config.toml",
    skillPath: "~/.agents/skills/savalet-context/SKILL.md",
  },
  {
    id: "kimi-code",
    label: "Kimi Code",
    configPath: "~/.kimi-code/mcp.json",
    skillPath: "~/.kimi-code/skills/savalet-context/SKILL.md",
  },
  ...JSON_AGENT_CLIENTS.map(([id, label, dir, file]) => ({
    id, label, configPath: "~/" + dir + "/" + file,
    skillPath: "~/" + dir + "/skills/savalet-context/SKILL.md",
  })),
  {
    id: "deepseek-harness",
    label: "DeepSeek Harness",
    configPath: "~/.dsh/profiles/desktop/cordis.patch.yml",
    skillPath: en ? "<Savalet repository>/skills (via cordis.patch.yml)" : "<Savalet仓库>/skills（通过 cordis.patch.yml 挂载）",
  },
];

type StdioLaunch = { command: string; args: string[] };

function dshSettings(mode: InteropModeKey, mcpEndpoint: string, stdio: StdioLaunch, en: boolean) {
  if (mode === "cli-skill") return [
    en ? "# Append the absolute path to skills in customSkillDirs. Keep the existing folders." : "# 将 skills 的绝对路径追加到 customSkillDirs，保留原有的目录",
    "- id: skill-filesystem",
    "  config:",
    "    customSkillDirs:",
    '      - "<Savalet>/skills"',
  ].join("\n");
  return [
    en ? "# Append to the top-level list in the desktop or headless cordis.patch.yml. Replace [] if empty." : "# 在 desktop 或 headless 的 cordis.patch.yml 顶层列表中追加，空列表 [] 则替换",
    "- insert:",
    "    - id: mcp-savalet",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    "        serverName: savalet",
    ...(mode === "http" ? [
      "        transport: streamable-http",
      "        url: " + JSON.stringify(mcpEndpoint),
      "        headers:",
      "          Authorization: !!js '\"Bearer \" + process.env.SAVALET_OWNER_TOKEN'",
    ] : [
      "        transport: stdio",
      "        command: " + JSON.stringify(stdio.command),
      "        args: " + JSON.stringify(stdio.args),
    ]),
  ].join("\n");
}

function buildClientSnippet(
  client: ClientKey,
  mode: InteropModeKey,
  mcpEndpoint: string,
  en: boolean,
  stdio: StdioLaunch = {command: "savalet-mcp", args: []},
): string {
  if (client === "deepseek-harness") return dshSettings(mode, mcpEndpoint, stdio, en);
  const tokenPlaceholder = "${SAVALET_OWNER_TOKEN}";
  const authHeader = { Authorization: `Bearer ${tokenPlaceholder}` };

  if (mode === "cli-skill") {
    const clients = interopClients(en);
    const meta = clients.find((c) => c.id === client) ?? clients[0]!;
    return [
      en ? `# 1) Install the shared skill for ${meta.label}` : `# 1) 将通用技能文件安装到 ${meta.label}：`,
      en ? `#    Copy skills/savalet-context/SKILL.md -> ${meta.skillPath}` : `#    复制 skills/savalet-context/SKILL.md -> ${meta.skillPath}`,
      "",
      en ? "# 2) Search the local library and preferences directly via SQLite. No server required." : "# 2) 无需启动任何后台服务，直接检索本地知识库与分域画像（自动离线直读 SQLite）：",
      en ? 'savalet brief "search terms" --top-k 5' : 'savalet brief "你的检索关键词" --top-k 5',
      en ? 'savalet brief "action items from our last meeting" --partition "<collection>"' : 'savalet brief "上次会议的待办事项" --partition "<分区名>"',
      "savalet slice doc_xxx --start 1 --end 80",
      "",
      en ? "# On Windows, if bin/ is missing from PATH, use the launcher in your checkout." : "# Windows 未将 bin/ 加入 PATH 时，可直接调用仓库内启动器：",
      en ? '# <Savalet repository>\\bin\\savalet.cmd brief "search terms"' : '# <Savalet仓库>\\bin\\savalet.cmd brief "你的检索关键词"',
    ].join("\n");
  }

  if (client === "claude-code") {
    return JSON.stringify(
      mode === "http"
        ? { mcpServers: { savalet: { type: "http", url: mcpEndpoint, headers: authHeader } } }
        : { mcpServers: { savalet: stdio } },
      null,
      2,
    );
  }
  if (client === "opencode") {
    return JSON.stringify(
      mode === "http"
        ? {
            $schema: "https://opencode.ai/config.json",
            mcp: { servers: { savalet: {
              type: "remote", url: mcpEndpoint, oauth: false,
              headers: { Authorization: "Bearer {env:SAVALET_OWNER_TOKEN}" },
            } } },
          }
        : {
            $schema: "https://opencode.ai/config.json",
            mcp: { servers: { savalet: { type: "local", command: [stdio.command, ...stdio.args] } } },
          },
      null,
      2,
    );
  }
  if (client === "codex") {
    return mode === "http"
      ? [
          "[mcp_servers.savalet]",
          `url = "${mcpEndpoint}"`,
          'bearer_token_env_var = "SAVALET_OWNER_TOKEN"',
        ].join("\n")
      : ["[mcp_servers.savalet]", "command = " + JSON.stringify(stdio.command), "args = " + JSON.stringify(stdio.args)].join("\n");
  }
  const spec = mode === "http" ? {url: mcpEndpoint, headers: authHeader} : stdio;
  return JSON.stringify(client === "generic" || client === "antigravity" || client === "kimi-code"
    ? { mcpServers: { savalet: spec } } : jsonAgentSnippet(client, spec), null, 2);
}
export interface InteropSettingsPanelProps {
  en: boolean;
  view: InteropView;
  onReviewSuggestions?: () => void;
  onViewChange: (view: InteropView) => void;
  partitions: KnowledgePartitionInfo[];
  mcpEndpoint: string;
  briefEndpoint: string;
  local: boolean;
  onNotify?: (message: string) => void;
}

const agentStatusLabels = (en: boolean): Record<AgentInstallComponentState, string> => ({
  installed: en ? "Configured" : "已配置",
  outdated: en ? "Update available" : "可更新",
  missing: en ? "Not configured" : "未配置",
  invalid_config: en ? "Needs review" : "需检查",
  manual: en ? "Manual setup" : "手动配置",
});

const agentActionLabels = (en: boolean): Record<string, string> => ({
  create: en ? "Create file" : "新建文件",
  merge: en ? "Merge" : "合并",
  update: en ? "Update" : "更新内容",
  remove: en ? "Disconnect and back up" : "断开并备份",
  unchanged: en ? "Up to date" : "已是最新",
  error: en ? "Skipped due to an error" : "跳过（异常）",
});

function LocalMcpCheck({ en }: { en: boolean }) {
  const pending = useRef<AbortController | null>(null);
  const [result, setResult] = useState<McpCheck | "running" | null>(null);
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);

  async function check() {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setResult("running");
    const timer = window.setTimeout(() => request.abort(), 30_000);
    try {
      const next = await checkLocalMcp(request.signal);
      if (pending.current === request) setResult(next);
    } finally {
      window.clearTimeout(timer);
      if (pending.current === request) pending.current = null;
    }
  }

  const running = result === "running";
  const failed = !!result && !running && !result.ok;
  return <>
    <button type="button" className="v2-btn-pill" disabled={running} onClick={() => void check()}
      aria-describedby="local-mcp-status"
      title={en ? "Test startup and retrieval in a new process. Existing clients stay connected."
        : "用新进程检查启动和检索，不影响已有客户端连接。"}>
      <ActivityIcon width={14} height={14} />
      {running ? (en ? "Checking MCP…" : "自检中…") : failed ? (en ? "Retry MCP check" : "重试 MCP 自检")
        : (en ? "Check MCP" : "MCP 自检")}
    </button>
    <span id="local-mcp-status" className="v2-setting-desc" role="status" aria-live="polite"
      data-state={!result || running ? undefined : !result.ok ? "failed" : result.reduced ? "partial" : "passed"}>
      {running ? (en ? "Checking startup and retrieval in a new process…" : "正在检查新进程的启动和检索…")
        : result ? mcpCheckText(result, en) : (en ? "Local MCP not checked · New process only" : "本机 MCP 尚未检查 · 仅检查新进程")}
    </span>
  </>;
}

export function InteropSettingsPanel({
  en,
  view,
  onReviewSuggestions,
  onViewChange,
  partitions,
  mcpEndpoint,
  briefEndpoint,
  local,
  onNotify,
}: InteropSettingsPanelProps) {
  const [mode, setMode] = useState<InteropModeKey>("cli-skill");
  const [client, setClient] = useState<ClientKey>("generic");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // 一键扫描并无损接入本机 Agent 向导状态（仅本地版）
  const [detectedAgents, setDetectedAgents] = useState<DetectedLocalAgent[]>([]);
  const [detectionError, setDetectionError] = useState(false);
  const [lookup, setLookup] = useState("");
  const [lastLookup, setLastLookup] = useState("");
  const [clients, setClients] = useState<Awaited<ReturnType<typeof detectLocalAgentsApi>>>();
  const scanRevision = useRef(0);
  const [detectingAgents, setDetectingAgents] = useState<boolean>(false);
  const [selectedAgents, setSelectedAgents] = useState<LocalAgentId[]>([]);
  const [feature, setFeature] = useState<"tools" | "disconnect" | NonNullable<AgentInstallRequest["preferences"]>>("tools");
  const [skillBusy, setSkillBusy] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [wizardError, setWizardError] = useState("");
  const [installSkill, setInstallSkill] = useState<boolean>(true);
  const [installMcp, setInstallMcp] = useState<boolean>(true);
  const [wizardPreview, setWizardPreview] = useState<AgentInstallPreview | null>(null);
  const [wizardPreviewing, setWizardPreviewing] = useState<boolean>(false);
  const [wizardApplying, setWizardApplying] = useState<boolean>(false);
  const [wizardApplied, setWizardApplied] = useState<AgentInstallApplyResponse | null>(null);
  const [checkRevision, setCheckRevision] = useState(0);
  const showTools = feature === "tools" || feature === "disconnect";
  const removing = feature === "remove" || feature === "disconnect";
  const visible = (agent: DetectedLocalAgent) => {
    if (feature === "disconnect") return [agent.skill_status, agent.mcp_status].some(s => s === "installed" || s === "outdated");
    if (feature === "remove") return agent.preferences_status === "installed" || agent.preferences_status === "outdated";
    return agent.detected || showMore || selectedAgents.includes(agent.id);
  };
  const availableAgents = detectedAgents.filter(visible).sort((a, b) => Number(b.detected) - Number(a.detected));
  const extraAgents = detectedAgents.filter(a => !a.detected);
  const manuallySelected = extraAgents.some(a => selectedAgents.includes(a.id));
  const install: AgentInstallRequest = {
    agents: selectedAgents,
    install_skill: showTools && installSkill,
    install_mcp: !showTools || installMcp,
    ...(!showTools ? { preferences: feature } : {}),
    ...(feature === "disconnect" ? { disconnect: true } : {}),
  };
  const wizardBusy = wizardApplying || wizardPreviewing;
  const reducingMcp = install.install_mcp && detectedAgents.some(agent => selectedAgents.includes(agent.id) && (
    (feature === "disconnect" && ["installed", "outdated"].includes(agent.mcp_status)) ||
    (feature === "remove" && agent.preferences_status === "installed") ||
    (feature === "read" && agent.preferences_mode === "feedback")
  ));
  const needsPreview = removing || manuallySelected || feature === "feedback";
  const canPreview = !wizardBusy && !detectingAgents && !detectionError &&
    selectedAgents.length > 0 && (install.install_skill || install.install_mcp);
  const changedFiles = wizardPreview ? wizardPreview.summary.total_files -
    wizardPreview.summary.unchanged_count - wizardPreview.summary.error_count : 0;

  const scanLocalAgents = useCallback(async (command = "") => {
    if (!local) return;
    const revision = ++scanRevision.current;
    setDetectingAgents(true);
    setWizardError("");
    setDetectionError(false);
    setWizardPreview(null);
    setWizardApplied(null);
    try {
      const res = await detectLocalAgentsApi(command);
      if (revision !== scanRevision.current) return;
      setClients(res);
      setLastLookup(command);
      setDetectedAgents(res.agents);
      setSelectedAgents(prev => prev.filter(id => res.agents.some(a => a.id === id && a.detected)));
    } catch {
      if (revision !== scanRevision.current) return;
      setDetectionError(true);
      setDetectedAgents([]);
      setSelectedAgents([]);
      setClients(undefined);
    } finally {
      if (revision === scanRevision.current) setDetectingAgents(false);
    }
  }, [local]);

  useEffect(() => {
    if (view === "local" || view === "manual") void scanLocalAgents();
  }, [scanLocalAgents, view]);

  function toggleAgentSelection(id: LocalAgentId) {
    setWizardError("");
    setWizardPreview(null);
    setWizardApplied(null);
    setSelectedAgents((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  async function handlePreviewWizard() {
    if (!canPreview) return;
    setWizardError("");
    setWizardPreviewing(true);
    setWizardPreview(null);
    setWizardApplied(null);
    try {
      const res = await previewLocalAgentInstallApi(install);
      setWizardPreview(res);
    } catch (err) {
      setWizardError(err instanceof ApiError && err.detail ? settingsMessage(err.detail, en)
        : en ? "Could not preview changes. Try again." : "预览配置变更失败，请重试。");
    } finally {
      setWizardPreviewing(false);
    }
  }

  async function handleApplyWizard() {
    if (!canPreview || (wizardPreview && !changedFiles) || (needsPreview && !wizardPreview)) return;
    setWizardError("");
    setWizardApplying(true);
    setWizardApplied(null);
    try {
      const checked = wizardPreview ?? await previewLocalAgentInstallApi(install);
      if (!checked.plans.some(p => p.action !== "error" && p.action !== "unchanged")) {
        setWizardPreview(checked);
        return;
      }
      const res = await applyLocalAgentInstallApi({ ...install, preview_hash: checked.preview_hash });
      if (changedMcp(res, install.install_mcp)) setCheckRevision(value => value + 1);
      setWizardApplied(res);
      setDetectedAgents(res.agents);
      setSelectedAgents([]);
      setWizardPreview(null);
      onNotify?.(en ? `Updated ${res.summary.succeeded} files.${res.summary.failed ? ` Failed to write ${res.summary.failed}.` : ""}` : `已更新 ${res.summary.succeeded} 个配置文件${res.summary.failed ? "，未写入 " + res.summary.failed + " 个" : ""}`);
    } catch (err) {
      setWizardPreview(null);
      setWizardError(err instanceof ApiError && err.detail ? settingsMessage(err.detail, en)
        : en ? "Could not save changes. Preview again." : "未能写入配置，请重新预览。");
    } finally {
      setWizardApplying(false);
    }
  }

  const connectButton = (
    <button type="button" className="v2-btn-pill primary" disabled={!canPreview || (!!wizardPreview && !changedFiles)}
      onClick={() => void handleApplyWizard()}>
      {wizardApplying ? en ? "Updating…" : "正在更新…" : removing ? en ? "Disconnect selected services" : "断开所选服务" : feature === "feedback" ? en ? "Enable suggestions" : "确认开启偏好建议" :
        wizardPreview?.summary.error_count && changedFiles ? en ? `Connect · Skip ${wizardPreview.summary.error_count}` : `一键接入 · 跳过 ${wizardPreview.summary.error_count} 项` : en ? "Connect" : "一键接入"}
    </button>
  );

  const instructions = setupPrompt(en);
  const modes = interopModes(en);
  const clientOptions = interopClients(en);
  const agentStatus = agentStatusLabels(en);
  const actionLabels = agentActionLabels(en);
  const componentLabels = en ? { skill: "Skill", patch: "DSH patch", mcp: "MCP", prefs: "Preferences" }
    : { skill: "技能", patch: "DSH 补丁", mcp: "MCP", prefs: "偏好服务" };
  const clientName = (name: string) => settingsMessage(name, en);
  const activeClient = clientOptions.find((c) => c.id === client) ?? clientOptions[0]!;
  const snippet = useMemo(() => buildClientSnippet(client, mode, mcpEndpoint, en, clients?.stdio),
    [client, mode, mcpEndpoint, en, clients?.stdio]);
  async function downloadSkill() {
    setSkillBusy(true);
    try {
      downloadAgentFile("savalet-context.zip", await exportLocalAgentSkill());
      onNotify?.(en ? "Import the skill package in your client. Keep it private because it includes local paths." : "请在目标客户端导入技能包。文件含本机路径，请勿公开分享。");
    } catch {
      onNotify?.(en ? "Could not download the skill package. Scan again and retry." : "无法下载技能包，请重新扫描后重试。");
    } finally {
      setSkillBusy(false);
    }
  }

  async function handleCopy(id: string, value: string, label: string) {
    const ok = await copyPlainText(value);
    if (ok) {
      setCopiedId(id);
      onNotify?.(en ? `Copied ${label.trim()}` : `已复制${label}`);
      setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1800);
    } else {
      onNotify?.(en ? "Copy failed. Select and copy the text manually." : "复制失败，请手动选中复制");
    }
  }

  return (
    <div className="v2-settings-pane v2-interop">
      <div className="v2-interop-mode-grid" role="group" aria-label={en ? "External connections" : "外部接入模式"} data-setting={view}>
        {interopViews(en).map(item => !local && (item.id === "local" || item.id === "mobile") ? null : (
          <button
            key={item.id}
            type="button"
            className={view === item.id ? "v2-interop-mode-card active" : "v2-interop-mode-card"}
            aria-pressed={view === item.id}
            disabled={wizardBusy}
            onClick={() => onViewChange(item.id)}
          >
            <span className="v2-interop-mode-title">{item.title}</span>
            <span className="v2-interop-mode-desc">{item.desc}</span>
          </button>
        ))}
      </div>
      {view === "mobile" && local && <MobilePairing en={en} onCopy={copyPlainText} />}
      {(view === "local" || view === "manual") && local && (
        <div className="v2-agent-prompt">
          <details>
            <summary>{en ? "Ask an agent to set up the connection" : "让常用的 Agent 帮你接入"}</summary>
            <p className="v2-setting-desc">{instructions}</p>
          </details>
          <button type="button" className="v2-btn-pill" onClick={() => void handleCopy("agent-setup", instructions, en ? "setup prompt" : "接入提示词")}>
            <CopyIcon width={14} height={14}/>{copiedId === "agent-setup" ? en ? "Copied" : "已复制" : en ? "Copy setup prompt" : "复制接入提示词"}
          </button>
        </div>
      )}
      {view === "pack" ? (
        <ContextPackPanel en={en} local={local} partitions={partitions} {...(onNotify ? { onNotify } : {})} />
      ) : null}
      {view === "local" && local && <AgentLearning en={en} launch={clients?.stdio}
        onReviewSuggestions={onReviewSuggestions} />}
      {view === "local" && local ? (
        <section className="v2-st-section v2-wizard-card">
          <div className="v2-st-section-head">
            <div className="v2-interop-tabs" role="group" aria-label={en ? "Connection type" : "接入内容"}>
              {([["tools", en ? "Library & tools" : "知识库与工具"], ["read", en ? "Read-only preferences" : "只读偏好"], ["feedback", en ? "Preference suggestions" : "偏好建议"], ["disconnect", en ? "Disconnect tools & skills" : "断开工具与技能"], ["remove", en ? "Disconnect preferences" : "断开偏好"]] as const).map(([key, label]) => (
                <button type="button" disabled={wizardBusy} aria-pressed={feature === key} key={key}
                  className={feature === key ? "v2-interop-tab active" : "v2-interop-tab"}
                  onClick={() => {
                    if (key === feature) return;
                    setFeature(key);
                    setShowMore(false);
                    setSelectedAgents([]);
                    setWizardPreview(null);
                    setWizardApplied(null);
                    setWizardError("");
                  }}>{label}</button>
              ))}
            </div>
            <div className="v2-btn-row">
              <button
                type="button"
                className="v2-btn-pill"
                disabled={wizardBusy || detectingAgents}
                onClick={() => void scanLocalAgents()}
              >
                <RefreshIcon width={13} height={13} />
                <span>{detectingAgents ? en ? "Scanning…" : "扫描中…" : en ? "Scan again" : "重新扫描"}</span>
              </button>
              <LocalMcpCheck key={checkRevision} en={en} />
            </div>
          </div>

          {detectionError && <div role="alert" className="answer-error">{en ? "Could not read local clients. Scan again or use manual setup." : "无法读取本机客户端，请重新扫描或使用手动配置。"}</div>}
          <div className="v2-setting-desc">
            {feature === "disconnect" ? en ? "Only disconnect tools and skills configured by this Savalet installation. Original files are backed up and separate preference services stay connected." : "仅断开由当前 Savalet 配置的工具和技能。原文件会备份，独立的偏好服务不受影响。"
              : showTools ? en ? "Allow trusted clients to search local files and preferences, annotate sources and submit draft preferences. Clients using remote models may send results to the provider." : "允许可信客户端查询本机资料和偏好、提交批注与偏好草稿。客户端使用远程模型时，结果可能发送给模型服务。"
              : feature === "feedback" ? en ? "Selected clients can read active preferences and quote your corrections or habits for review. This requires no access to your library or chat history. Clients using remote models may send preferences to the provider." : "允许所选客户端读取生效偏好，遇到你的长期习惯或纠正时，主动摘录一句原话供你审核。无需开放知识库或读取历史对话。客户端使用远程模型时，偏好可能发送给模型服务。"
              : feature === "read"
                ? en ? "Share only active preferences relevant to the task. Clients may send them to remote models. Existing preference services switch to read-only. Submitted suggestions are kept." : "只分享与任务相关的生效偏好，可能发送给远程模型。已有的 prefs 服务会切回只读，已提交的建议会保留。"
                : en ? "Remove only preference connections added by Savalet. Your local profile, library and other tools are kept." : "只移除 Savalet 添加的 prefs 接入项。保留本地画像、知识库和其他工具。"}
          </div>
          {!availableAgents.length && !detectingAgents && !detectionError && <p className="v2-setting-desc">
            {removing ? en ? "No connected services to disconnect." : "没有可断开的已接入服务。" : en ? "No programs found. Choose from supported clients or use the import options below." : "未找到程序。可以从已支持的客户端中选择，或使用下方的导入方式。"}
          </p>}
          {!removing && extraAgents.length > 0 && (
            <button type="button" className="v2-agent-expand" aria-expanded={showMore} disabled={wizardBusy || detectingAgents}
              onClick={() => setShowMore(open => !open)}>
              {showMore ? en ? "Hide undetected clients" : "收起未检测到的客户端" : en ? `See ${extraAgents.length} other supported clients` : `找不到客户端？查看其他 ${extraAgents.length} 个支持的客户端`}
            </button>
          )}
          <div className="v2-wizard-agent-grid">
            {availableAgents.map((agent) => {
              const checked = selectedAgents.includes(agent.id);
              const needInit = !showTools && (agent.preferences_status === "invalid_config" || agent.preferences_status === "manual");
              return (
                <button
                  key={agent.id}
                  type="button"
                  className={
                    checked
                      ? "v2-wizard-agent-card selected"
                      : agent.detected
                        ? "v2-wizard-agent-card detected"
                        : "v2-wizard-agent-card"
                  }
                  title={agent.executable ?? (en ? clientName(agent.name) : agent.description)}
                  disabled={wizardBusy || detectingAgents || needInit}
                  aria-pressed={checked}
                  onClick={() => toggleAgentSelection(agent.id)}
                >
                  <span className="v2-wizard-agent-top">
                    <span className="v2-wizard-agent-name">
                      <span className={checked ? "v2-wizard-check on" : "v2-wizard-check"}>
                        {checked && <CheckIcon width={14} height={14}/>}
                      </span>
                      <strong>{clientName(agent.name)}</strong>
                    </span>
                    <span className={agent.detected ? "v2-pill-tag confirmed" : "v2-pill-tag"}>
                      {agent.detected ? en ? "Detected" : "已找到程序" : agent.config_only ? en ? "Config only" : "仅发现配置" : en ? "Not detected" : "未检测到"}
                    </span>
                  </span>
                  {showTools ? <span className="v2-wizard-agent-pills">
                    <span
                      className={
                        agent.skill_status === "installed" ? "v2-wizard-mini ok" : "v2-wizard-mini"
                      }
                    >
                      {en ? "Skill" : "技能"} · {agentStatus[agent.skill_status]}
                    </span>
                    <span
                      className={
                        agent.mcp_status === "installed"
                          ? "v2-wizard-mini ok"
                          : agent.mcp_status === "invalid_config"
                            ? "v2-wizard-mini err"
                            : "v2-wizard-mini"
                      }
                    >
                      MCP · {agentStatus[agent.mcp_status]}
                    </span>
                  </span> : <span className="v2-setting-desc">
                    {en ? "Preferences" : "偏好服务"} · {agent.preferences_mode === "feedback" ? en ? "Suggestions enabled" : "已开启偏好建议" :
                      agent.preferences_mode === "read" ? en ? "Read only" : "只读" : agentStatus[agent.preferences_status ?? "missing"]}
                  </span>}
                  {agent.issue && <span className="v2-setting-desc">{settingsMessage(agent.issue, en)}</span>}
                </button>
              );
            })}
          </div>

          {manuallySelected && !removing && <p className="v2-setting-desc">
            {en ? "The selected program was not detected. Check that it is installed and review the configuration path in the preview." : "未检测到所选程序，请确认已安装，并在预览中核对配置路径。"}
          </p>}
          {showTools && installSkill && selectedAgents.includes("codex") && <p className="v2-setting-desc">
            {en ? "Codex desktop and CLI share a configuration. Other compatible clients may read new skills in ~/.agents/skills." : "Codex 桌面端与 CLI 共用配置。新技能写入 ~/.agents/skills，其他兼容客户端也可能读取。"}
          </p>}
          {selectedAgents.some(id => id === "codebuddy" || id === "codebuddy-ide") &&
            <p className="v2-setting-desc">{en ? "CodeBuddy IDE and CLI share a skills folder. Some versions also share an MCP file. Check the paths in the preview." : "CodeBuddy IDE 与 CLI 共用技能目录。部分版本也共用 MCP 文件，建议预览确认路径。"}</p>}
          {!showTools && selectedAgents.some(id => detectedAgents.some(a => a.id === id && a.mcp_status === "installed")) &&
            <p className="v2-setting-desc">{en ? "Existing library tools can still search files and submit drafts. For preferences alone, disconnect tools and skills separately." : "已有的知识库工具仍可查询资料与提交草稿。仅需偏好服务时，请另行断开工具与技能。"}</p>}
          {reducingMcp &&
            <p className="v2-setting-desc">{en
              ? "Existing connections may keep their previous permissions. Before reducing access, disconnect Savalet MCP in the selected clients or fully quit those clients."
              : "旧连接可能沿用原授权。收窄权限前，请先在所选客户端中断开 Savalet MCP，或完全退出这些客户端。"}</p>}
          <div className="v2-wizard-controls">
            {showTools ? <div className="v2-wizard-checks">
              <label className="v2-wizard-opt">
                <input
                  type="checkbox"
                  disabled={wizardBusy}
                  checked={installSkill}
                  onChange={(e) => {
                    setInstallSkill(e.target.checked);
                    setWizardError("");
                    setWizardPreview(null);
                    setWizardApplied(null);
                  }}
                />
                <span>{removing ? en ? "Disconnect Savalet skill" : "断开 Savalet 技能" : en ? "Install Savalet skill (CLI)" : "安装 Savalet 技能（CLI）"}</span>
              </label>
              <label className="v2-wizard-opt">
                <input
                  type="checkbox"
                  disabled={wizardBusy}
                  checked={installMcp}
                  onChange={(e) => {
                    setInstallMcp(e.target.checked);
                    setWizardError("");
                    setWizardPreview(null);
                    setWizardApplied(null);
                  }}
                />
                <span>{removing ? en ? "Disconnect MCP stdio" : "断开 MCP stdio" : en ? "Merge MCP stdio settings" : "合并 MCP stdio 配置"}</span>
              </label>
            </div> : <span className="v2-setting-desc">{en ? `Selected clients · ${selectedAgents.length}` : `已选 ${selectedAgents.length} 个客户端`}</span>}

            <div className="v2-btn-row">
              <button
                type="button"
                className="v2-btn-pill"
                disabled={!canPreview}
                onClick={() => void handlePreviewWizard()}
              >
                {wizardPreviewing ? en ? "Preparing preview…" : "生成预览…" : en ? "Preview changes" : "预览变更"}
              </button>
                {(!needsPreview || (wizardPreview && changedFiles > 0)) && connectButton}
              </div>
            </div>
            <p className="v2-setting-desc">{feature === "feedback" && !wizardPreview && !wizardApplied && (en ? "Preview the changes before enabling suggestions. " : "请先预览，再确认开启。")}{en ? "Files are checked and backed up before editing. Conflicts are skipped so other changes can proceed." : "自动检查并备份将修改的文件。冲突项保留原样，其他配置可单独生效。"}</p>
            {wizardError && <div role="alert" className="answer-error">{wizardError}</div>}
            {wizardPreview ? (
              <div className="v2-wizard-preview">
                <div className="v2-wizard-preview-head" role="status">
                  <strong>{changedFiles ? en ? `Files to update · ${changedFiles}` : `将更新 ${changedFiles} 个文件` : en ? "No files to update" : "没有需要写入的文件"}
                    {wizardPreview.summary.error_count ? en ? ` · Needs review · ${wizardPreview.summary.error_count}` : `，${wizardPreview.summary.error_count} 项需手动核对` : ""}
                  </strong>
                </div>
              <div className="v2-wizard-plan-list">
                {wizardPreview.plans.map((plan) => (
                  <div
                    key={`${plan.agent_id}:${plan.component}`}
                    className={plan.action === "error" ? "v2-wizard-plan err" : "v2-wizard-plan"}
                  >
                    <div className="v2-wizard-plan-top">
                      <span>
                        <strong>{clientName(plan.agent_name)}</strong> · {componentLabels[plan.component]}
                      </span>
                      <span className="v2-wizard-plan-badges">
                        <span className="v2-pill-tag">{actionLabels[plan.action] ?? plan.action}</span>
                        {plan.will_backup ? (
                          <span className="v2-pill-tag confirmed">{en ? "Keep backup" : "保留备份"}</span>
                        ) : null}
                      </span>
                    </div>
                    <code className="v2-wizard-path">{plan.target_path}</code>
                    {plan.notice && <p className="v2-setting-desc">{settingsMessage(plan.notice, en)}</p>}
                    {plan.error ? <p className="answer-error">{settingsMessage(plan.error, en)}</p> : null}
                    {plan.action !== "unchanged" && plan.action !== "error" ? (
                      <pre className="v2-wizard-diff">{settingsMessage(plan.after_preview, en)}</pre>
                    ) : null}
                  </div>
                ))}
              </div>
                {changedFiles > 0 && wizardPreview.plans.length > 2 && connectButton}
            </div>
          ) : null}

          {wizardApplied ? (
            <div className="v2-wizard-result" role="status">
              <strong>
                {en ? `Updated ${wizardApplied.summary.succeeded} files and created ${wizardApplied.summary.backups_created} backups` : `已更新 ${wizardApplied.summary.succeeded} 个文件，已备份 ${wizardApplied.summary.backups_created} 份`}
                {wizardApplied.summary.failed > 0 && (en ? ` · Failed to write ${wizardApplied.summary.failed}.` : `，未写入 ${wizardApplied.summary.failed} 项`)}
              </strong>
              {wizardApplied.summary.succeeded > 0 && <p className="v2-setting-desc">
                {changedMcp(wizardApplied, install.install_mcp) ? connectionNextStep(removing, en)
                  : en ? "Reload skills in the updated clients or restart them." : "请在配置已更新的客户端重新加载技能，或重启客户端。"}
              </p>}
              {feature === "feedback" && wizardApplied.summary.succeeded > 0 && <p className="v2-setting-desc">
                {en ? "Review the original quotes in Profile → Suggestions. To stop new suggestions, switch that client to read-only preferences." : "在「用户画像 → 待审建议」核对原话并采纳。想停止接收建议，可将对应客户端切回「只读偏好」。"}
              </p>}
              <ul className="v2-wizard-result-list">
                {wizardApplied.applied.map((item) => (
                  <li key={`${item.agent_id}:${item.component}`}>
                    <span>
                      {clientName(item.agent_name)} · {componentLabels[item.component]} · {actionLabels[item.action] ?? item.action}
                    </span>
                    {item.backup_path ? (
                      <span className="v2-muted-hint"> · {en ? "Backed up to" : "已备份至"} {item.backup_path}</span>
                    ) : null}
                    {item.notice && <span className="v2-muted-hint"> · {settingsMessage(item.notice, en)}</span>}
                    {item.error ? <span className="answer-error"> · {settingsMessage(item.error, en)}</span> : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {feature === "tools" && clients?.stdio && <div className="v2-agent-discovery">
            <div className="v2-st-section-head">
              <strong>{en ? "Marvis and other clients" : "Marvis 与其他客户端"}</strong>
              <div className="v2-btn-row">
                <button type="button" className="v2-btn-pill" disabled={skillBusy}
                  onClick={() => void downloadSkill()}>
                  <DownloadIcon width={14} height={14}/>{skillBusy ? en ? "Preparing…" : "正在生成…" : en ? "Download skill package" : "下载技能包"}
                </button>
                <button type="button" className="v2-btn-pill"
                  onClick={() => void handleCopy("client-stdio", JSON.stringify({ mcpServers: { savalet: clients.stdio } }, null, 2), en ? "local MCP configuration" : "本机 MCP 配置")}>
                  <CopyIcon width={14} height={14}/>{copiedId === "client-stdio" ? en ? "Copied" : "已复制" : en ? "Copy local MCP settings" : "复制本机 MCP 配置"}
                </button>
              </div>
            </div>
            <span className="v2-setting-desc">{en ? "Import a custom skill into Marvis or paste the configuration into your client’s MCP settings. Both include local paths. Keep them private." : "在 Marvis 中导入自定义技能，或把配置粘贴到客户端的 MCP 设置。两者都含本机路径，请勿公开分享。"}</span>
            <details>
              <summary>{en ? "Find a program by command" : "按启动命令查找程序"}{clients.candidates.length ? " · " + clients.candidates.length + (en ? " other programs" : " 个其他程序") : ""}</summary>
              <form className="v2-agent-search" onSubmit={event => { event.preventDefault(); void scanLocalAgents(lookup.trim()); }}>
                <input className="text-input" aria-label={en ? "Find client command" : "查找客户端命令"} placeholder={en ? "Command name, e.g. aider" : "输入命令名，如 aider"} maxLength={64}
                  value={lookup} onChange={e => setLookup(e.target.value)} />
                <button type="submit" className="v2-btn-pill" disabled={wizardBusy || detectingAgents || !/^[a-z0-9][a-z0-9._+-]{0,63}$/i.test(lookup.trim())}>{en ? "Find" : "查找"}</button>
              </form>
              {lastLookup && <span role="status" className="v2-setting-desc">{lastLookup} · {
                [...clients.agents, ...clients.candidates].some(c => c.executable?.split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase() === lastLookup.toLowerCase())
                  ? en ? "Detected" : "已找到程序" : en ? "Not found on PATH" : "未在搜索路径中找到"}</span>}
              {clients.candidates.map(c => <div key={c.name} className="v2-agent-found"><strong>{c.name}</strong><code title={c.executable}>{c.executable}</code></div>)}
            </details>
          </div>}
        </section>
      ) : null}

      {view === "manual" ? (
        <>
          <div className="v2-interop-tabs" role="group" aria-label={en ? "Setup method" : "配置方式"}>
            {modes.map(item => (
              <button type="button" key={item.id} aria-pressed={mode === item.id}
                className={mode === item.id ? "v2-interop-tab active" : "v2-interop-tab"}
                onClick={() => { setMode(item.id); setCopiedId(null); }}>
                {item.title}
              </button>
            ))}
          </div>
          <div className="v2-setting-desc">{modes.find(item => item.id === mode)?.desc}</div>
        </>
      ) : null}

      {view === "manual" && mode === "http" ? (
        <>
          <div className="v2-setting-row">
            <div className="v2-setting-info">
              <span className="v2-setting-label">{en ? "MCP Streamable HTTP endpoint" : "MCP Streamable HTTP 端点"}</span>
              <span className="v2-setting-desc">
                {en ? "Clients with MCP support can search your library on demand." : "用于支持 MCP 的客户端，可按需检索资料。"}
              </span>
            </div>
            <div className="v2-copy-inline">
              <code className="v2-muted-mono">{mcpEndpoint}</code>
              <button
                type="button"
                className="v2-btn-pill compact"
                onClick={() => void handleCopy("mcp", mcpEndpoint, en ? "MCP endpoint" : " MCP 端点")}
              >
                {copiedId === "mcp" ? (
                  <CheckIcon width={13} height={13} />
                ) : (
                  <CopyIcon width={13} height={13} />
                )}
                <span>{copiedId === "mcp" ? en ? "Copied" : "已复制" : en ? "Copy" : "复制"}</span>
              </button>
            </div>
          </div>

          <div className="v2-setting-row">
            <div className="v2-setting-info">
              <span className="v2-setting-label">{en ? "Context brief endpoint (HTTP)" : "单跳上下文简报端点（HTTP）"}</span>
              <span className="v2-setting-desc">
                {en ? "Get relevant excerpts and preferences in one request to reduce token use." : "单次请求同时返回精选知识片段与分域用户画像，显著压缩外部 Agent Token 消耗"}
              </span>
            </div>
            <div className="v2-copy-inline">
              <code className="v2-muted-mono">{briefEndpoint}</code>
              <button
                type="button"
                className="v2-btn-pill compact"
                onClick={() => void handleCopy("brief", briefEndpoint, en ? "brief endpoint" : "简报端点")}
              >
                {copiedId === "brief" ? (
                  <CheckIcon width={13} height={13} />
                ) : (
                  <CopyIcon width={13} height={13} />
                )}
                <span>{copiedId === "brief" ? en ? "Copied" : "已复制" : en ? "Copy" : "复制"}</span>
              </button>
            </div>
          </div>
        </>
      ) : null}

      {view === "manual" ? (
        <section className="v2-st-section">
          <div className="v2-st-section-head">
            <h4>
              {mode === "cli-skill"
                ? en ? "Install skill" : "安装技能"
                : mode === "stdio"
                  ? en ? "MCP stdio settings" : "MCP stdio 配置"
                  : en ? "MCP HTTP settings" : "MCP HTTP 配置"}
            </h4>
            <span className="v2-muted-mono">
              {mode === "cli-skill" && client !== "deepseek-harness" ? "skills/savalet-context/SKILL.md" : activeClient.configPath}
            </span>
          </div>

          <div className="v2-interop-tabs" role="group" aria-label={en ? "Target client" : "目标 Agent 客户端"}>
            {clientOptions.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={client === item.id}
                className={client === item.id ? "v2-interop-tab active" : "v2-interop-tab"}
                onClick={() => { setClient(item.id); setCopiedId(null); }}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="v2-code-card">
            <div className="v2-code-card-head">
              <span className="v2-muted-mono">
                {client === "deepseek-harness" ? en ? "Select the desktop or headless cordis.patch.yml" : "选择 desktop 或 headless 对应的 cordis.patch.yml" : mode === "cli-skill"
                  ? en ? `Skill path · ${activeClient.skillPath}` : `技能路径：${activeClient.skillPath}`
                  : en ? `Suggested file · ${activeClient.configPath}` : `建议文件：${activeClient.configPath}`}
              </span>
              <button
                type="button"
                className="v2-btn-pill compact"
                onClick={() =>
                  void handleCopy(
                    "snippet",
                    snippet,
                    en ? `${activeClient.label} ${mode === "cli-skill" ? "CLI and skill instructions" : "configuration"}` : ` ${activeClient.label} ${mode === "cli-skill" ? "CLI+Skill 指引" : "配置片段"}`,
                  )
                }
              >
                {copiedId === "snippet" ? (
                  <CheckIcon width={13} height={13} />
                ) : (
                  <CopyIcon width={13} height={13} />
                )}
                <span>{copiedId === "snippet" ? en ? "Copied" : "已复制" : en ? "Copy" : "复制"}</span>
              </button>
            </div>
            <pre className="v2-code-block">{snippet}</pre>
          </div>
        </section>
      ) : null}

      {view === "manual" && mode === "http" && (
        <div className="v2-harness-banner">
          <strong>{en ? "Credentials" : "访问凭据"}</strong>
          <span>{en ? "These examples use placeholders. Set your token in the client’s credential settings. Keep real tokens out of the repository." : "示例只包含占位符。请通过客户端的凭据设置提供令牌，不要把真实令牌提交到仓库。"}</span>
        </div>
      )}
    </div>
  );
}

type PackSelectionProps = Pick<InteropSettingsPanelProps, "en" | "partitions" | "onNotify" | "local">;

function ContextPackPanel({ en, partitions, local, onNotify }: PackSelectionProps) {
  const [knowledge, setKnowledge] = useState("profile");
  const [domain, setDomain] = useState("all");
  const scenes = useScenarios();
  const [drafts, setDrafts] = useState(false);
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    request: object;
    preview?: ContextPackPreviewPayload;
    error?: string;
  }>();
  const [dir, setDir] = useState("");
  const [busy, setBusy] = useState<"pick" | "export" | null>(null);
  const [exported, setExported] = useState<ContextPackExportResult>();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const profileOnly = knowledge === "profile";
  const partitionId = knowledge.startsWith("partition:") ? knowledge.slice("partition:".length) : undefined;
  const collection = partitions.find(p => p.id === partitionId);
  const frozen = !!collection && allFrozen(collection.roots);
  const missing = partitionId !== undefined && (!collection || frozen);
  const scopeKey = profileOnly ? "" : folderScopeKey(collection ? [collection] : partitions);
  // Retain the identity of the request, including explicit refreshes. A previous
  // result must never become actionable while a narrower preview is loading.
  const request = useMemo(() => ({
    revision, missing,
    selection: {
      domain, include_drafts: drafts, profile_only: profileOnly,
      ...(partitionId !== undefined ? { partition_id: partitionId } : {}),
    },
  }), [domain, drafts, profileOnly, partitionId, revision, missing, scopeKey]);
  const current = snapshot?.request === request ? snapshot : undefined;
  const preview = current?.preview;
  const loading = !current && !missing;

  useEffect(() => {
    setError("");
    setCopied("");
    setExported(undefined);
    setSnapshot(undefined);
    if (request.missing) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetchContextPackPreview(request.selection, signal).then(result => {
      if (!signal.aborted) setSnapshot({ request, preview: result });
    }, err => {
      if (!signal.aborted) {
        const error = err instanceof ApiError && err.detail ? settingsMessage(err.detail, en)
          : en ? "Could not preview the brief. Try again." : "暂时无法预览，请重试。";
        setSnapshot({ request, error });
      }
    });
    return () => controller.abort();
  }, [request, en]);

  function changeDir(value: string) {
    setDir(value);
    setExported(undefined);
    setError("");
  }

  async function pickDir() {
    setBusy("pick");
    try {
      const picked = await pickWorkspaceFolder();
      if (!picked.cancelled) {
        if (picked.path && !picked.unavailable) changeDir(picked.path);
        else setError(en ? "Enter the destination folder manually." : picked.message || "请手动输入目标目录。");
      }
    } catch {
      setError(en ? "Could not open the folder picker. Enter the destination path manually." : "无法打开文件夹选择器，请手动输入目标目录。");
    } finally {
      setBusy(null);
    }
  }

  async function exportDir() {
    if (!preview || !dir.trim() || busy) return;
    setBusy("export");
    setError("");
    setExported(undefined);
    try {
      const result = await exportContextPackToDirectory({
        ...request.selection, target_dir: dir.trim(), preview_hash: preview.preview_hash,
      });
      setExported(result);
      onNotify?.(en ? `Wrote ${result.written_files.length} files.` : `已写入 ${result.written_files.length} 个文件`);
    } catch (err) {
      const reason = err instanceof ApiError && err.detail ? settingsMessage(err.detail, en)
        : en ? "Export failed. Check the destination and try again." : "导出失败。请检查目标目录，再试一次。";
      if (err instanceof ApiError && err.code === "CONTEXT_PACK_CHANGED") {
        setSnapshot({ request, error: reason });
      } else setError(reason);
    } finally {
      setBusy(null);
    }
  }

  async function copyPreview() {
    if (!preview) return;
    if (await copyPlainText(preview.combined_markdown)) {
      setCopied(preview.preview_hash);
      onNotify?.(en ? "Brief copied." : "已复制简报");
    } else onNotify?.(en ? "Copy failed. Expand the brief and copy the text manually." : "复制失败，请展开简报并手动复制。");
  }

  return (
    <section className="v2-ctxpack" aria-label={en ? "Context pack" : "静态上下文镜像"}>
      <div className="v2-ctxpack-filters">
        <label>
          <span className="v2-setting-label">{en ? "Profile scenario" : "画像场景"}</span>
          <select aria-label={en ? "Profile scenario" : "画像场景"} className="select-input" value={domain} disabled={!!busy} onChange={e => setDomain(e.target.value)}>
            <option value="all">{en ? "All scenarios" : "全部场景"}</option>
            <option value="global">{en ? "Global only" : "仅全局"}</option>
            {scenes.items.map(item => <option key={item.scope} value={item.scope.slice(7)}>{en && !item.custom ? item.scope.slice(7).replaceAll("_", " ") : item.label}</option>)}
          </select>
        </label>
        <label>
          <span className="v2-setting-label">{en ? "Library scope" : "知识范围"}</span>
          <select aria-label={en ? "Library scope" : "知识范围"} className="select-input" value={knowledge} disabled={!!busy} onChange={e => setKnowledge(e.target.value)}>
            <option value="profile">{en ? "Preferences only" : "仅协作偏好"}</option>
            {missing && !frozen && <option disabled value={knowledge}>{en ? "Selected collection unavailable" : "所选分区不可用"}</option>}
            {partitions.length > 0 && (
              <optgroup label={en ? "Include one collection" : "附带一个分区"}>
                {partitions.map(p => (
                  <option key={p.id} value={`partition:${p.id}`} disabled={allFrozen(p.roots)}>
                    {p.name} · {allFrozen(p.roots) ? en ? "Frozen" : "已冻结" : p.file_count + (en ? " files" : " 个文件")}
                  </option>
                ))}
              </optgroup>
            )}
            <option value="all">{en ? "Include all visible collections" : "附带全部可见分区"}</option>
          </select>
        </label>
      </div>
      <div className="v2-setting-desc">
        {scenes.failed && (en ? "Could not load scenarios. Reopen settings to retry. " : "场景未能加载，请重新打开设置重试。")}
        {domain !== "all" && domain !== "global" && (en ? "Includes global preferences. " : "此场景同时保留全局偏好。")}
        {profileOnly
          ? en ? "Excludes workspace preferences, folders and file names." : "不含工作区偏好、目录和文件名。"
          : en ? `Includes collection descriptions, file names, existing summaries${domain === "all" ? " and workspace preferences" : ""}. Review before sharing.` : `将包含所选范围的分区说明、文件名和已有摘要${domain === "all" ? "及工作区偏好" : ""}。分享前请核对内容。`}
      </div>
      <div className="v2-setting-row">
        <div className="v2-setting-info">
          <span className="v2-setting-label">{en ? "Include pending preferences" : "包含待审偏好"}</span>
          <span className="v2-setting-desc">{drafts ? en ? "Drafts will be marked as pending in the brief." : "草稿会出现在简报里，标为待确认。" : en ? "Only active preferences are included." : "只带入已生效的偏好。"}</span>
        </div>
        <button type="button" role="switch" aria-label={en ? "Include pending preferences" : "包含待审偏好"} aria-checked={drafts} disabled={!!busy}
          className={drafts ? "v2-switch on" : "v2-switch"} onClick={() => setDrafts(v => !v)}>
          <span className="v2-switch-thumb" />
        </button>
      </div>
      <div className="v2-ctxpack-head">
        <h4>{en ? "Brief preview" : "简报预览"}</h4>
        <button type="button" className="v2-btn-pill compact" disabled={loading || missing || !!busy}
          onClick={() => setRevision(v => v + 1)}>
          <RefreshIcon width={13} height={13} />
          {loading ? en ? "Generating…" : "正在生成…" : en ? "Refresh preview" : "刷新预览"}
        </button>
      </div>
      {missing || current?.error ? (
        <div role="alert" className="answer-error">{frozen ? en ? "Unfreeze a folder or choose another scope." : "请先解冻目录或选择其他知识范围。"
          : missing ? en ? "The collection was removed. Choose another scope." : "分区已移除，请重新选择知识范围。" : current?.error}</div>
      ) : null}
      {preview && (
        <>
          <div className="v2-ctxpack-kpis" aria-live="polite">
            {[
              [en ? "Preferences" : "协作偏好", preview.stats.profile_entries_count],
              [en ? "Collections" : "知识分区", preview.stats.partitions_count],
              [en ? "Files" : "编目文件", preview.stats.documents_count],
              [en ? "Est. tokens" : "预计 Token", preview.stats.estimated_combined_tokens],
            ].map(([label, value]) => (
              <div key={label} className="v2-ctxpack-kpi">
                <span className="v2-ctxpack-kpi-label">{label}</span>
                <span className="v2-ctxpack-kpi-val">{value}</span>
              </div>
            ))}
          </div>
          <details className="v2-ctxpack-detail">
            <summary>{en ? "View full brief" : "查看简报正文"}</summary>
            <pre className="v2-code-block">{preview.combined_markdown}</pre>
          </details>
          <div className="v2-ctxpack-actions">
            <button type="button" className="v2-btn-pill primary" onClick={() => void copyPreview()}>
              {copied === preview.preview_hash ? <CheckIcon width={13} height={13} /> : <CopyIcon width={13} height={13} />}
              {copied === preview.preview_hash ? en ? "Copied" : "已复制" : en ? "Copy brief" : "复制简报"}
            </button>
            <button type="button" className="v2-btn-pill" onClick={() =>
              triggerMarkdownDownload(`savalet-brief-${domain}.md`, preview.combined_markdown)
            }>
              <DownloadIcon width={13} height={13} />
              {en ? "Download Markdown" : "下载 Markdown"}
            </button>
          </div>
        </>
      )}
      {(preview?.can_export ?? local) && <>
      <div className="v2-ctxpack-head"><h4>{en ? "Export to folder" : "导出到文件夹"}</h4></div>
      <div className="v2-setting-desc">{en ? "Direct local connections only. Choose an empty folder. Savalet only updates files unchanged since the last export." : "仅本机直连可用。建议选择空目录，只更新上次导出后未被改动的文件。"}</div>
      {preview && (
        <details className="v2-ctxpack-detail">
          <summary>{en ? `Files · ${preview.files.length}` : `文件清单 · ${preview.files.length} 个文件`} · {formatBytes(preview.stats.total_bytes)}</summary>
          <div className="v2-ctxpack-files">
            {preview.files.map(file => (
              <span key={file.rel_path} className="v2-ctxpack-file-chip">
                <span>{file.rel_path}</span>
                <span>{formatBytes(file.bytes)}</span>
              </span>
            ))}
          </div>
        </details>
      )}
      <div className="v2-ctxpack-dir-row">
        <input type="text" className="v2-ctxpack-dir-input" aria-label={en ? "Brief export folder" : "简报导出目录"} value={dir} disabled={!!busy}
          onChange={e => changeDir(e.target.value)} placeholder={local ? en ? "Enter or choose a folder" : "输入或选择目标目录" : en ? "Enter destination folder" : "输入目标目录"} />
        {local && <button type="button" className="v2-btn-pill compact" disabled={!!busy} onClick={() => void pickDir()}>
          {en ? "Choose folder" : "选择目录"}
        </button>}
        <button type="button" className="v2-btn-pill compact" disabled={!!busy || !preview || !dir.trim()}
          onClick={() => void exportDir()}>
          {busy === "export" ? en ? "Exporting…" : "正在导出…" : en ? "Write files" : "写入目录"}
        </button>
      </div>
      </>}
      {error && <div role="alert" className="answer-error">{error}</div>}
      {exported && <div role="status" className="v2-muted-hint">
        {en ? `Wrote ${exported.written_files.length} files` : `已写入 ${exported.written_files.length} 个文件`} · {exported.target_dir} · {formatDateTime(exported.generated_at, en)}
      </div>}
    </section>
  );
}

// ============================================================================
// 4. 存储与数据（StorageSettingsPanel）
// ============================================================================

const storageLabels: Record<StorageCategoryStat["id"], [string, string]> = {
  index_db: ["SQLite index and vectors", "Full-text chunks, local vectors and the versioned catalog including the write-ahead log."],
  sessions: ["Chats and checkpoints", "Saved chat transcripts, compaction checkpoints and archived chats."],
  atlas: ["Knowledge graph cache", "Graph layouts, custom node labels and public snapshots."],
  logs: ["Diagnostic logs", "Daily redacted logs for the server, data service and search."],
  profiles: ["User and folder profiles", "Preferences by scenario and folder summaries for each workspace."],
  config_telemetry: ["Settings and usage", "Models, retrieval, instructions, library organization and external agent usage."],
};

const CATEGORY_SEG_CLASS: Record<string, string> = {
  index_db: "seg-0",
  sessions: "seg-1",
  atlas: "seg-2",
  logs: "seg-3",
  profiles: "seg-4",
  config_telemetry: "seg-5",
};

interface BarSegment {
  id: string;
  segClass: string;
  x: number;
  width: number;
}

function buildSvgSegments(categories: StorageCategoryStat[], totalBytes: number): BarSegment[] {
  const nonZero = categories.filter((c) => c.bytes > 0);
  if (nonZero.length === 0 || totalBytes <= 0) return [];
  const totalWidth = 1000;
  const gap = nonZero.length > 1 ? 4 : 0;
  const usable = Math.max(100, totalWidth - gap * (nonZero.length - 1));
  // 保证非零项至少有清晰可见的最小宽度，同时保持总宽度精确贴合 1000。
  const rawWidths = nonZero.map((c) => Math.max(14, (c.bytes / totalBytes) * usable));
  const rawSum = rawWidths.reduce((a, b) => a + b, 0);
  const scale = usable / rawSum;
  let cursor = 0;
  return nonZero.map((cat, idx) => {
    const w =
      idx === nonZero.length - 1
        ? Math.max(4, totalWidth - cursor)
        : Math.max(4, Math.round(rawWidths[idx]! * scale));
    const seg: BarSegment = {
      id: cat.id,
      segClass: CATEGORY_SEG_CLASS[cat.id] ?? "seg-5",
      x: cursor,
      width: w,
    };
    cursor += w + gap;
    return seg;
  });
}

export interface StorageSettingsPanelProps {
  local?: boolean;
  language?: UiLanguage;
  onNotify?: (message: string) => void;
  onSessionsChanged?: () => Promise<void> | void;
  onDeleteArchived: (id: string) => Promise<boolean>;
  onWorkspacesChanged?: () => Promise<void> | void;
}

export function StorageSettingsPanel({
  local,
  language = "zh",
  onNotify,
  onSessionsChanged,
  onDeleteArchived,
  onWorkspacesChanged,
}: StorageSettingsPanelProps) {
  const en = language === "en";
  const [overview, setOverview] = useState<StorageOverviewSnapshot | null>(null);
  const [defaultNotes, setDefaultNotes] = useState<DefaultNotesWorkspaceInfo | null>(null);
  const [showManualNotesPath, setShowManualNotesPath] = useState(false);
  const [manualNotesEdit, setManualNotesEdit] = useState<string | null>(null);
  const [confirmNotes, setConfirmNotes] = useState<"reset" | "pick" | null>(null);
  const manualNotesPath = manualNotesEdit ?? defaultNotes?.resolved_path ?? "";
  const notesDirty = manualNotesEdit !== null && manualNotesPath.trim() !== defaultNotes?.resolved_path;
  const [notesError, setNotesError] = useState("");
  const [archivedSessions, setArchivedSessions] = useState<SessionSummaryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const sectionNames = en
    ? { storage: "storage details", archive: "archived chats", notes: "notes folder" }
    : { storage: "存储详情", archive: "归档对话", notes: "默认笔记目录" };
  const [unavailable, setUnavailable] = useState<Array<keyof typeof sectionNames>>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [archiveError, setArchiveError] = useState<{ id: string; message: string } | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const loadAll = useCallback(async () => {
    setLoading(true);
    const [storage, archive, notes] = await Promise.allSettled([
      fetchStorageOverview(),
      fetchSessions({ archived: true }),
      fetchDefaultNotesWorkspace(),
    ]);
    setOverview(storage.status === "fulfilled" ? storage.value : null);
    setArchiveError(null);
    setConfirmDeleteId(null);
    setArchivedSessions(archive.status === "fulfilled" ? archive.value.sessions : []);
    setDefaultNotes(notes.status === "fulfilled" ? notes.value : null);
    const results = { storage, archive, notes };
    setUnavailable((["storage", "archive", "notes"] as const).filter(key => results[key].status === "rejected"));
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const sortedCategories = useMemo(() => {
    if (!overview) return [];
    const categories = [...overview.categories].sort((a, b) => b.bytes - a.bytes);
    if (!en) return categories;
    return categories.map(category => {
      const [label, description] = storageLabels[category.id] ?? [category.label, category.description];
      const hint = category.id === "sessions"
        ? `${overview.sessions.total} chats · ${overview.sessions.messages_total} messages`
        : `${category.file_count} ${category.file_count === 1 ? "file" : "files"}`;
      return { ...category, label, description, record_hint: hint };
    });
  }, [overview, en]);

  const segments = useMemo(() => {
    if (!overview) return [];
    return buildSvgSegments(sortedCategories, overview.total_bytes);
  }, [overview, sortedCategories]);

  async function handleMaintenance(action: "clear_attachments" | "prune_old_logs") {
    setBusyAction(action);
    try {
      const res = await runStorageMaintenance(action);
      setOverview(res.storage);
      if (action === "clear_attachments") {
        onNotify?.(
          res.removed > 0
            ? en ? `Cleared ${res.removed} temporary attachments. Freed ${formatBytes(res.freed_bytes)}.` : `已清理 ${res.removed} 个临时附件（释放 ${formatBytes(res.freed_bytes)}）`
            : en ? "No temporary attachments to clear." : "当前无内存临时附件需要清理",
        );
      } else {
        onNotify?.(
          res.removed > 0
            ? en ? `Cleared ${res.removed} expired log files. Freed ${formatBytes(res.freed_bytes)}.` : `已清理 ${res.removed} 个过期日志文件（释放 ${formatBytes(res.freed_bytes)}）`
            : en ? "No expired logs to clear. Today’s logs are kept." : "当前没有可清理的历史过期日志（当日活跃日志始终保留）",
        );
      }
    } catch (err) {
      onNotify?.(en ? "Maintenance failed. Try again." : err instanceof Error ? `维护操作失败：${err.message}` : "维护操作失败");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRestoreSession(session: SessionSummaryItem) {
    setBusyAction(`restore:${session.session_id}`);
    try {
      await updatePersistedSession(session.session_id, { archived: false });
      onNotify?.(en ? `Restored “${session.title}” to the sidebar.` : `已将「${session.title}」恢复至左侧对话列表`);
      await Promise.all([loadAll(), Promise.resolve(onSessionsChanged?.())]);
    } catch (err) {
      onNotify?.(en ? "Could not restore this chat. Try again." : err instanceof Error ? `恢复失败：${err.message}` : "恢复对话失败");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleExportSession(session: SessionSummaryItem) {
    setBusyAction(`export:${session.session_id}`);
    try {
      const exported = await exportPersistedSession(session.session_id);
      triggerMarkdownDownload(exported.filename, exported.markdown);
      onNotify?.(en ? `Exported “${session.title}” as Markdown.` : `已导出「${session.title}」为 Markdown`);
    } catch (err) {
      onNotify?.(en ? "Could not export this chat. Try again." : err instanceof Error ? `导出失败：${err.message}` : "导出对话失败");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDeleteArchived(session: SessionSummaryItem) {
    setBusyAction(`delete:${session.session_id}`);
    setArchiveError(null);
    try {
      if (!await onDeleteArchived(session.session_id)) {
        setConfirmDeleteId(null);
        return;
      }
      setConfirmDeleteId(null);
      setArchivedSessions(previous => previous.filter(item => item.session_id !== session.session_id));
      onNotify?.(en ? `Permanently deleted the archived chat “${session.title}”.` : `已永久删除已归档对话「${session.title}」`);
      await loadAll();
    } catch (err) {
      setConfirmDeleteId(null);
      setArchiveError({
        id: session.session_id,
        message: sessionBusy(err) ? sessionBusyMessage("delete", en) : (en
          ? "Could not confirm deletion. Refresh archived chats before retrying."
          : "无法确认删除结果，请刷新归档列表后再重试。"),
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCopyLocation(key: string, pathText: string) {
    const ok = await copyPlainText(pathText);
    if (ok) {
      setCopiedPath(key);
      onNotify?.(en ? "Path copied." : "已复制路径到剪贴板");
      setTimeout(() => setCopiedPath((cur) => (cur === key ? null : cur)), 1600);
    }
  }

  async function saveDefaultNotes(input: { path?: string; reset?: boolean }, successMessage: string) {
    setBusyAction(input.reset ? "notes-reset" : "notes-save");
    setNotesError("");
    try {
      const updated = await updateDefaultNotesWorkspace(input);
      setDefaultNotes(updated);
      setManualNotesEdit(null);
      setShowManualNotesPath(false);
      onNotifyRef.current?.(
        updated.persisted
          ? successMessage
          : en ? `${successMessage} Could not update local settings. This may revert on restart.` : `${successMessage}（注意：未能写入本地配置文件，重启后可能还原）`,
      );
      await Promise.resolve(onWorkspacesChanged?.());
    } catch (err) {
      const msg = en ? "Could not change the notes folder. Check the path and permissions, then try again." : err instanceof Error ? err.message : "更新默认笔记目录失败";
      setNotesError(msg);
      onNotify?.(en ? `Update failed. ${msg}` : `更新失败：${msg}`);
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePickDefaultNotesFolder() {
    setBusyAction("notes-pick");
    setNotesError("");
    try {
      const picked = await pickWorkspaceFolder();
      if (!picked.path) {
        if (!picked.cancelled) {
          setShowManualNotesPath(true);
          setNotesError(en ? "Folder picker unavailable. Enter the folder path below." : picked.message || "系统文件夹选择器不可用，请直接在下方输入文件夹路径。");
        }
        return;
      }
      await saveDefaultNotes({ path: picked.path }, en ? `Default notes folder set to ${picked.path}` : `已将默认笔记目录设为「${picked.path}」`);
    } catch (err) {
      const msg = en ? "Could not open the folder picker. Enter the path manually." : err instanceof Error ? err.message : "无法打开文件夹选择器";
      setNotesError(msg);
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="v2-settings-pane" data-loading={loading}>
      {unavailable.length > 0 && <div className="v2-mc-banner err" role="alert">
        {en ? "Could not load " : "未能读取"}{unavailable.map(key => sectionNames[key]).join(en ? ", " : "、")}{en ? "." : "。"}
        <button type="button" className="v2-btn-pill compact" disabled={loading || !!busyAction}
          onClick={() => void loadAll()}>{en ? "Retry" : "重新读取"}</button>
      </div>}
      {local && <DataTransferPanel en={en} onCopy={copyPlainText} />}
      {/* 数据位置 */}
      {overview ? (
        <section className="v2-st-section" data-setting="locations" tabIndex={-1}>
          <div className="v2-st-section-head">
            <h4>{en ? "Data locations" : "当前数据位置"}</h4>
          </div>
          <p className="v2-setting-desc">{en ? "Chats, preferences and indexes are stored here. Installed and development versions use separate folders by default. Switching versions does not move your data." : "对话、偏好与索引保存在当前数据目录。安装版和源码开发版默认使用不同目录，切换版本不会自动迁移数据。"}</p>
          <div className="v2-st-list-card">
            {(
              [
                { key: "data_dir", label: en ? "Chats and settings" : "对话与设置", path: overview.data_dir },
                { key: "sqlite_path", label: en ? "SQLite index and vectors" : "SQLite 索引与向量库", path: overview.sqlite_path },
                ...(overview.config_path
                  ? [{ key: "config_path", label: en ? "Local configuration file" : "本地运行配置文件", path: overview.config_path }]
                  : []),
              ] as const
            ).map((loc) => (
              <div key={loc.key} className="v2-st-loc-row">
                <div className="v2-st-loc-info">
                  <div className="v2-st-row-title">{loc.label}</div>
                  <div className="v2-st-loc-path">{loc.path}</div>
                </div>
                <button
                  type="button"
                  className="v2-btn-pill compact"
                  onClick={() => void handleCopyLocation(loc.key, loc.path)}
                >
                  {copiedPath === loc.key ? en ? "Copied" : "已复制" : en ? "Copy path" : "复制路径"}
                </button>
              </div>
            ))}
          </div>
        </section>
      ) : null}
      {/* 默认笔记目录（双层写策略·第 1 层：不打扰用户现有资料目录） */}
      {defaultNotes ? (
        <section className="v2-st-card v2-notes-dir-card" data-setting="notes" tabIndex={-1}
          data-settings-draft={busyAction === "notes-save" || busyAction === "notes-reset" ? "saving"
            : notesDirty ? "notes" : undefined}>
          <div className="v2-st-card-top">
            <div>
              <div className="v2-st-title">{en ? "Default notes folder" : "默认笔记目录"}</div>
              <div className="v2-st-sub">
                {en ? "New notes, reviews and drafts go here. Existing library folders stay unchanged." : "Savalet 帮你新建的笔记、综述和草稿会默认保存在这里，不改动你原有的资料文件夹。"}
              </div>
            </div>
            <span className={defaultNotes.is_custom ? "v2-pill-tag confirmed" : "v2-pill-tag"}>
              {defaultNotes.is_custom ? en ? "Custom folder" : "自定义目录" : en ? "Default location" : "默认位置"}
            </span>
          </div>

          <div className="v2-notes-path-row">
            <code className="v2-notes-path-code" title={defaultNotes.resolved_path}>
              {defaultNotes.resolved_path}
            </code>
            <button
              type="button"
              className="v2-btn-pill compact"
              onClick={() => void handleCopyLocation("default-notes", defaultNotes.resolved_path)}
            >
              {copiedPath === "default-notes" ? en ? "Copied" : "已复制" : en ? "Copy" : "复制"}
            </button>
          </div>

          {local && defaultNotes.editable ? (
            <>
              {confirmNotes && <ConfirmAction
                title={confirmNotes === "reset"
                  ? en ? "Restore the default notes folder?" : "恢复默认笔记目录？"
                  : en ? "Choose a folder instead?" : "改用文件夹选择器？"}
                explanation={confirmNotes === "reset"
                  ? en ? "New notes will use the built-in folder. This discards any unsaved path. Existing files stay in place."
                    : "新笔记将保存到内置目录，未保存的路径会被放弃。原有文件保留在原处。"
                  : en ? "Choosing a folder saves it immediately and replaces the path you typed."
                    : "选定的目录会立即保存并替换手动输入的路径。"}
                cancel={en ? "Cancel" : "取消"}
                confirm={confirmNotes === "reset" ? en ? "Restore default" : "恢复默认" : en ? "Choose folder" : "选择文件夹"}
                onCancel={() => setConfirmNotes(null)}
                onConfirm={() => {
                  setConfirmNotes(null);
                  if (confirmNotes === "reset") void saveDefaultNotes({ reset: true }, en ? "Restored the default notes folder." : "已恢复为 Savalet 内置默认笔记目录");
                  else void handlePickDefaultNotesFolder();
                }}
              />}
              <div className="v2-notes-actions">
                <button
                  type="button"
                  className="v2-btn-pill primary compact"
                  disabled={busyAction !== null}
                  onClick={() => notesDirty ? setConfirmNotes("pick") : void handlePickDefaultNotesFolder()}
                >
                  {busyAction === "notes-pick" ? en ? "Choosing…" : "选择中…" : en ? "Choose folder" : "选择文件夹"}
                </button>
                <button
                  type="button"
                  className="v2-btn-pill compact"
                  disabled={busyAction !== null}
                  onClick={() => {
                    setShowManualNotesPath(open => !open);
                    setNotesError("");
                  }}
                >
                  {showManualNotesPath ? en ? "Hide input" : "收起输入框" : notesDirty ? en ? "Resume editing" : "继续编辑路径" : en ? "Enter path" : "手动输入路径"}
                </button>
                {defaultNotes.is_custom ? (
                  <button
                    type="button"
                    className="v2-btn-pill compact"
                    disabled={busyAction !== null}
                    onClick={() => setConfirmNotes("reset")}
                  >
                    {busyAction === "notes-reset" ? en ? "Restoring…" : "恢复中…" : en ? "Restore default" : "恢复默认"}
                  </button>
                ) : null}
              </div>

              {showManualNotesPath ? (
                <form
                  className="v2-notes-manual-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const trimmed = manualNotesPath.trim();
                    if (!trimmed || !notesDirty || busyAction !== null) return;
                    void saveDefaultNotes({ path: trimmed }, en ? `Default notes folder set to ${trimmed}` : `已将默认笔记目录设为「${trimmed}」`);
                  }}
                >
                  <input
                    className="text-input v2-notes-manual-input"
                    type="text"
                    value={manualNotesPath}
                    disabled={busyAction !== null}
                    placeholder={en ? "e.g. D:\\Savalet (created if missing)" : "例如：D:\\Savalet（若文件夹不存在将自动创建）"}
                    aria-label={en ? "Default notes folder path" : "默认笔记目录路径"}
                    onChange={(event) => setManualNotesEdit(event.target.value)}
                  />
                  <button
                    type="submit"
                    className="v2-btn-pill primary compact"
                    disabled={busyAction !== null || !manualNotesPath.trim() || !notesDirty}
                  >
                    {busyAction === "notes-save" ? en ? "Saving…" : "保存中…" : en ? "Save path" : "保存路径"}
                  </button>
                </form>
              ) : null}

              <div className="v2-st-row-desc">
                {en ? "Project folders are read-only by default. To allow new notes or edits, enable writing for that folder in the library." : "已有项目目录默认保持只读；如需允许 Savalet 对某个项目内的笔记发起新建或修订，可在右侧「知识库」对应目录中单独开启。"}
              </div>
              {notesError ? (
                <p className="v2-fb-error" role="alert">
                  {notesError}
                </p>
              ) : null}
            </>
          ) : (
            <div className="v2-st-row-desc">
              {en ? "The host’s notes folder cannot be changed remotely in server mode." : "服务器部署模式下不可远程修改宿主机本地笔记路径。"}
            </div>
          )}
        </section>
      ) : null}

      {/* 总览卡片（参考桌面端 Agent 磁盘可视化风格，严格零内联样式） */}
      <section className="v2-st-card">
        <div className="v2-st-card-top">
          <div>
            <div className="v2-st-title">{en ? "Total storage" : "数据目录总占用"}</div>
            <div className="v2-st-sub">
              {overview
                ? en ? `${overview.sessions.total} chats (${overview.sessions.active} active · ${overview.sessions.archived} archived) · ${overview.sessions.messages_total} messages` : `${overview.sessions.total} 段对话（${overview.sessions.active} 活跃 · ${overview.sessions.archived} 已归档）· ${overview.sessions.messages_total} 条消息`
                : en ? "Checking local storage…" : "正在统计本机 Savalet 数据目录…"}
            </div>
          </div>
          <div className="v2-st-total-num">
            {overview ? formatBytes(overview.total_bytes) : "—"}
          </div>
        </div>

        <div className="v2-st-bar-wrap" aria-label={en ? "Storage by category" : "各存储模块空间占比"}>
          <svg
            className="v2-st-bar"
            viewBox="0 0 1000 10"
            preserveAspectRatio="none"
            role="img"
            aria-label={en ? "Storage usage chart" : "存储空间分布条"}
          >
            <rect x="0" y="0" width="1000" height="10" rx="5" className="v2-st-bar-track" />
            {segments.map((seg) => (
              <rect
                key={seg.id}
                x={seg.x}
                y="0"
                width={seg.width}
                height="10"
                rx="4"
                className={`v2-st-seg ${seg.segClass}`}
              />
            ))}
          </svg>
        </div>

        <div className="v2-st-legend">
          {sortedCategories.map((cat) => (
            <div key={cat.id} className="v2-st-legend-item">
              <span className={`v2-st-dot ${CATEGORY_SEG_CLASS[cat.id] ?? "seg-5"}`} />
              <span className="v2-st-legend-name">{cat.label}</span>
              <span className="v2-st-legend-val">
                {formatBytes(cat.bytes)} · {cat.file_count}{en ? cat.file_count === 1 ? " file" : " files" : " 文件"}
              </span>
            </div>
          ))}
        </div>

        <div className="v2-st-divider" />

        <div className="v2-st-inline-row">
          <div>
            <div className="v2-st-row-title">{en ? "Temporary attachments" : "内存临时附件"}</div>
            <div className="v2-st-row-desc">{en ? "Held in memory until restart. No files are written to your workspace." : "仅驻留当前会话内存，不写入工作区目录，重启自动清空"}</div>
          </div>
          <div className="v2-st-row-right">
            <span className="v2-muted-mono">
              {overview
                ? en ? `${formatBytes(overview.attachments.memory_bytes)} · ${overview.attachments.active_count} attachments` : `${formatBytes(overview.attachments.memory_bytes)} · ${overview.attachments.active_count} 个`
                : "—"}
            </span>
          </div>
        </div>

        <div className="v2-st-divider" />

        <div className="v2-st-inline-row">
          <div>
            <div className="v2-st-row-title">{en ? "Storage check" : "重新统计"}</div>
            <div className="v2-st-row-desc">
              {overview ? en ? `Last checked ${formatDateTime(overview.computed_at, en)}` : `上次统计：${formatDateTime(overview.computed_at, en)}` : en ? "Waiting for storage details" : "等待统计完成"}
            </div>
          </div>
          <button
            type="button"
            className="v2-btn-pill compact"
            disabled={loading || !!busyAction}
            onClick={() => void loadAll()}
          >
            <RefreshIcon width={13} height={13} />
            <span>{loading ? en ? "Checking…" : "统计中…" : en ? "Refresh" : "重新统计"}</span>
          </button>
        </div>
      </section>

      {/* 占比最大的存储模块 */}
      <section className="v2-st-section">
        <div className="v2-st-section-head">
          <h4>{en ? "Storage details" : "存储构成明细"}</h4>
          <span className="v2-muted-hint">{en ? "Only Savalet data is counted. Original workspace files are excluded." : "仅统计 Savalet 自有运行数据，不含用户工作区原文件"}</span>
        </div>
        <div className="v2-st-list-card">
          {sortedCategories.map((cat) => (
            <div key={cat.id} className="v2-st-detail-row">
              <div className="v2-st-detail-main">
                <div className="v2-st-detail-title">
                  <span className={`v2-st-dot ${CATEGORY_SEG_CLASS[cat.id] ?? "seg-5"}`} />
                  <strong>{cat.label}</strong>
                  <span className="v2-st-detail-size">{formatBytes(cat.bytes)}</span>
                </div>
                <div className="v2-st-detail-desc">{cat.description}</div>
              </div>
              <span className="v2-st-detail-hint">{cat.record_hint}</span>
            </div>
          ))}
        </div>
      </section>

      {/* 已归档的对话 */}
      <section className="v2-st-section" data-setting="archive" tabIndex={-1}>
        <div className="v2-st-section-head">
          <h4>
            {en ? "Archived chats" : "已归档的对话"}{archivedSessions.length > 0 ? en ? ` (${archivedSessions.length})` : `（${archivedSessions.length}）` : ""}
          </h4>
          <span className="v2-muted-hint">{en ? "Archived chats are hidden from the sidebar. Restore or export them as Markdown anytime." : "归档会话会从侧栏隐藏，可随时恢复或导出 Markdown"}</span>
        </div>
        {loading || unavailable.includes("archive") ? (
          <div className="v2-st-empty">{loading ? en ? "Loading…" : "读取中…" : en ? "Could not load archived chats." : "暂时无法读取归档对话。"}</div>
        ) : archivedSessions.length === 0 ? (
          <div className="v2-st-empty">
            <ArchiveIcon width={16} height={16} />
            <span>{en ? "No archived chats. Hover over a chat in the sidebar and choose Archive to move it here." : "暂无已归档对话。悬停左侧对话列表任意条目即可点击「归档」收纳历史记录。"}</span>
          </div>
        ) : (
          <div className="v2-st-list-card">
            {archivedSessions.map((item) => {
              const confirming = confirmDeleteId === item.session_id;
              return (
                <div key={item.session_id} className="v2-st-archive-row">
                  <div className="v2-st-archive-meta">
                    <div className="v2-st-archive-title">{item.title}</div>
                    <div className="v2-st-archive-sub">
                      {en ? `${item.turn_count} ${item.turn_count === 1 ? "turn" : "turns"} · ${item.message_count} ${item.message_count === 1 ? "message" : "messages"} · Updated ` : `${item.turn_count} 轮 · ${item.message_count} 条消息 · 更新于 `}
                      {formatDateTime(item.updated_at, en)}
                    </div>
                    {archiveError?.id === item.session_id && <>
                      <p role="alert" className="v2-fb-error">{archiveError.message}</p>
                      <button type="button" className="v2-btn-pill compact" disabled={busyAction !== null || loading}
                        onClick={() => void loadAll()}>{en ? "Refresh list" : "刷新列表"}</button>
                    </>}
                  </div>
                  <div className="v2-st-archive-actions">
                    <button
                      type="button"
                      className="v2-btn-pill compact"
                      disabled={busyAction !== null}
                      onClick={() => void handleRestoreSession(item)}
                    >
                      {en ? "Restore" : "恢复"}
                    </button>
                    <button
                      type="button"
                      className="v2-icon-btn"
                      title={en ? "Export as Markdown" : "导出为 Markdown"}
                      aria-label={en ? `Export ${item.title}` : `导出 ${item.title}`}
                      disabled={busyAction !== null}
                      onClick={() => void handleExportSession(item)}
                    >
                      <DownloadIcon width={14} height={14} />
                    </button>
                    {confirming ? (
                      <button
                        type="button"
                        className="v2-btn-pill compact danger"
                        disabled={busyAction !== null}
                        onClick={() => void handleDeleteArchived(item)}
                      >
                        {en ? "Confirm deletion" : "确认删除"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="v2-icon-btn danger"
                        title={en ? "Delete permanently" : "永久删除"}
                        aria-label={en ? `Delete ${item.title}` : `删除 ${item.title}`}
                        disabled={busyAction !== null}
                        onClick={() => { setArchiveError(null); setConfirmDeleteId(item.session_id); }}
                      >
                        <TrashIcon width={14} height={14} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>



      {/* 安全维护操作 */}
      <section className="v2-st-section">
        <div className="v2-st-section-head">
          <h4>{en ? "Maintenance (original files kept)" : "维护（保留原文件）"}</h4>
        </div>
        <div className="v2-st-maint-row">
          <button
            type="button"
            className="v2-btn-pill"
            disabled={busyAction !== null}
            onClick={() => void handleMaintenance("clear_attachments")}
          >
            {busyAction === "clear_attachments" ? en ? "Clearing…" : "清理中…" : en ? "Clear temporary attachments" : "清理内存临时附件"}
          </button>
          <button
            type="button"
            className="v2-btn-pill"
            disabled={busyAction !== null}
            onClick={() => void handleMaintenance("prune_old_logs")}
          >
            {busyAction === "prune_old_logs" ? en ? "Clearing…" : "清理中…" : en ? "Clear expired logs (keep today’s)" : "清理过期历史日志（保留今日）"}
          </button>
        </div>
      </section>
    </div>
  );
}

// ============================================================================
// 5. 键盘快捷键（ShortcutsSettingsPanel）
// ============================================================================

export interface ShortcutsSettingsPanelProps {
  sendKeyMode: SendKeyMode;
  language?: UiLanguage;
  canManage?: boolean;
  desktopTerminalAvailable?: boolean;
  customShortcuts?: Record<string, string>;
  onSaveShortcuts?: (patch: HarnessShortcutsPatch) => Promise<void> | void;
  onResetAllShortcuts?: () => Promise<void> | void;
}

export function ShortcutsSettingsPanel({
  sendKeyMode,
  language = "zh",
  canManage = false,
  desktopTerminalAvailable = false,
  customShortcuts,
  onSaveShortcuts,
  onResetAllShortcuts,
}: ShortcutsSettingsPanelProps) {
  const en = language === "en";
  const resolved = useMemo(() => resolveShortcutMap(customShortcuts), [customShortcuts]);
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [feedback, setFeedback] = useState<{ actionId: ShortcutActionId; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const visibleDefs = useMemo(
    () =>
      SHORTCUT_DEFINITIONS.filter((def) => {
        if (def.ownerOnly && !canManage) return false;
        if (def.desktopOnly && !desktopTerminalAvailable) return false;
        return true;
      }),
    [canManage, desktopTerminalAvailable],
  );

  const hasCustomOverrides = useMemo(
    () => visibleDefs.some((def) => resolved[def.id] !== def.defaultCombo),
    [resolved, visibleDefs],
  );

  const applyBinding = useCallback(
    async (actionId: ShortcutActionId, nextCombo: string | null) => {
      if (!onSaveShortcuts || saving) return;
      setSaving(true);
      try {
        await onSaveShortcuts({ [actionId]: nextCombo });
        setFeedback(null);
      } finally {
        setSaving(false);
      }
    },
    [onSaveShortcuts, saving],
  );

  useEffect(() => {
    if (!recordingId) return;
    const targetDef = SHORTCUT_DEFINITIONS.find((d) => d.id === recordingId);
    if (!targetDef) return;

    const onCaptureKey = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();

      if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        setRecordingId(null);
        setFeedback(null);
        return;
      }

      if (
        (event.key === "Backspace" || event.key === "Delete") &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        setRecordingId(null);
        if (resolved[recordingId] !== targetDef.defaultCombo) {
          void applyBinding(recordingId, null);
        }
        return;
      }

      const combo = eventToKeyCombo(event);
      if (!combo) return;

      const checked = validateCustomCombo(combo);
      if (!checked.ok) {
        setFeedback({
          actionId: recordingId,
          text:
            checked.reason === "reserved"
              ? (en ? "System edit shortcuts cannot be overridden." : "系统编辑快捷键不可覆盖，请换一个组合")
              : (en ? "Include Ctrl / Cmd / Alt, or use F1–F12." : "请搭配 Ctrl / ⌘ / Alt 修饰键，或使用 F1–F12"),
        });
        return;
      }

      const conflictId = findShortcutConflict(recordingId, checked.combo, resolved);
      if (conflictId) {
        const conflictDef = SHORTCUT_DEFINITIONS.find((d) => d.id === conflictId);
        const conflictLabel = conflictDef ? (en ? conflictDef.labelEn : conflictDef.labelZh) : conflictId;
        setFeedback({
          actionId: recordingId,
          text: en
            ? `Already assigned to "${conflictLabel}".`
            : `已与「${conflictLabel}」冲突，请换一个组合`,
        });
        return;
      }

      setRecordingId(null);
      setFeedback(null);
      const patchValue = checked.combo === targetDef.defaultCombo ? null : checked.combo;
      void applyBinding(recordingId, patchValue);
    };

    window.addEventListener("keydown", onCaptureKey, true);
    return () => window.removeEventListener("keydown", onCaptureKey, true);
  }, [applyBinding, en, recordingId, resolved]);

  const builtinRows: ReadonlyArray<{ id: string; label: string; desc: string; keys: string[] }> = [
    {
      id: "history",
      label: en ? "Previous / next sent message" : "调出历史提问 / 恢复草稿",
      desc: en
        ? "Press ↑ on the first line to recall sent prompts; ↓ returns to your current draft"
        : "输入框首行按 ↑ 快速调出已发消息，按 ↓ 顺序返回或恢复当前草稿",
      keys: ["↑", "↓"],
    },
    {
      id: "send",
      label: en ? "Send message" : "发送当前问题",
      desc: en ? "Change the send shortcut in General" : "在「常规」中更改发送快捷键",
      keys: sendKeyMode === "ctrl_enter" ? formatKeyComboParts("Mod+Enter") : ["Enter"],
    },
    {
      id: "newline",
      label: en ? "Insert newline" : "输入框内换行",
      desc: en ? "Add multi-line text in the composer" : "在输入框中插入换行",
      keys: sendKeyMode === "ctrl_enter" ? ["Enter"] : formatKeyComboParts("Shift+Enter"),
    },
    {
      id: "dismiss",
      label: en ? "Close dialog / cancel" : "关闭弹层 / 取消编辑",
      desc: en ? "Close modals, menus, or cancel inline edits" : "关闭弹窗、浮层或取消重命名与录制",
      keys: ["Esc"],
    },
  ];

  return (
    <div className="v2-settings-pane" data-settings-draft={saving ? "saving" : undefined}>
      {canManage && confirmReset && onResetAllShortcuts && <ConfirmAction
        title={en ? "Reset all shortcuts?" : "恢复全部默认快捷键？"}
        explanation={en ? "This removes all custom key bindings." : "将清除所有自定义快捷键。"}
        cancel={en ? "Cancel" : "取消"} confirm={en ? "Reset all" : "全部恢复"}
        onCancel={() => setConfirmReset(false)}
        onConfirm={() => {
          setConfirmReset(false);
          setSaving(true);
          void Promise.resolve(onResetAllShortcuts()).finally(() => setSaving(false));
        }}
      />}
      <section className="v2-st-section">
        <div className="v2-st-section-head v2-shortcut-head">
          <div>
            <h4>{en ? "Workspace shortcuts" : "工作台快捷键"}</h4>
            <span className="v2-muted-hint">
              {canManage
                ? (en
                    ? "Click any binding to record a new shortcut (Esc cancels, Backspace resets)."
                    : "点击任意键帽即可自定义；录制时按 Esc 取消，按 Backspace 恢复默认。")
                : (en ? "Built-in workspace shortcuts." : "工作台高频导航快捷键。")}
            </span>
          </div>
          {canManage && hasCustomOverrides && onResetAllShortcuts ? (
            <button
              type="button"
              className="v2-ghost-pill v2-shortcut-reset-all"
              disabled={saving}
              onClick={() => {
                setRecordingId(null);
                setFeedback(null);
                setConfirmReset(true);
              }}
            >
              {en ? "Reset defaults" : "恢复全部默认"}
            </button>
          ) : null}
        </div>

        <div className="v2-st-list-card">
          {visibleDefs.map((def) => {
            const combo = resolved[def.id];
            const isCustomized = combo !== def.defaultCombo;
            const isRecording = recordingId === def.id;
            const keyParts = formatKeyComboParts(combo);
            const rowFeedback = feedback?.actionId === def.id ? feedback.text : null;

            return (
              <div key={def.id} className="v2-shortcut-row">
                <div className="v2-shortcut-info">
                  <div className="v2-shortcut-title">
                    <strong>{en ? def.labelEn : def.labelZh}</strong>
                  </div>
                  <div className="v2-st-row-desc">{en ? def.descEn : def.descZh}</div>
                  {rowFeedback ? (
                    <div className="v2-shortcut-error" role="alert">
                      {rowFeedback}
                    </div>
                  ) : null}
                </div>

                <div className="v2-shortcut-actions">
                  {canManage && isCustomized && !isRecording ? (
                    <button
                      type="button"
                      className="v2-shortcut-reset-one"
                      disabled={saving}
                      title={en ? "Reset to default" : "恢复默认快捷键"}
                      aria-label={en ? `Reset ${def.labelEn}` : `恢复${def.labelZh}默认快捷键`}
                      onClick={() => void applyBinding(def.id, null)}
                    >
                      {en ? "Reset" : "恢复"}
                    </button>
                  ) : null}

                  {canManage ? (
                    <button
                      type="button"
                      className={
                        isRecording
                          ? "v2-kbd-record-btn recording"
                          : isCustomized
                            ? "v2-kbd-record-btn customized"
                            : "v2-kbd-record-btn"
                      }
                      disabled={saving}
                      aria-pressed={isRecording}
                      title={
                        isRecording
                          ? (en ? "Press new shortcut, or Esc to cancel" : "请按下新的组合键，按 Esc 取消")
                          : (en ? "Click to change shortcut" : "点击修改快捷键")
                      }
                      onClick={() => {
                        setFeedback(null);
                        setRecordingId((cur) => (cur === def.id ? null : def.id));
                      }}
                    >
                      {isRecording ? (
                        <span className="v2-kbd-recording-label">
                          {en ? "Press keys…" : "按下组合键…"}
                        </span>
                      ) : (
                        <span className="v2-kbd-group">
                          {keyParts.map((k, idx) => (
                            <span key={`${def.id}-${k}-${idx}`} className="v2-kbd-item">
                              {idx > 0 ? <span className="v2-kbd-plus">+</span> : null}
                              <kbd className="v2-kbd">{k}</kbd>
                            </span>
                          ))}
                        </span>
                      )}
                    </button>
                  ) : (
                    <div className="v2-kbd-group">
                      {keyParts.map((k, idx) => (
                        <span key={`${def.id}-${k}-${idx}`} className="v2-kbd-item">
                          {idx > 0 ? <span className="v2-kbd-plus">+</span> : null}
                          <kbd className="v2-kbd">{k}</kbd>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="v2-st-section">
        <div className="v2-st-section-head">
          <h4>{en ? "Composer & general" : "输入框与通用"}</h4>
          <span className="v2-muted-hint">
            {en ? "Built-in interactions." : "内置交互快捷键。"}
          </span>
        </div>

        <div className="v2-st-list-card">
          {builtinRows.map((row) => (
            <div key={row.id} className="v2-shortcut-row">
              <div className="v2-shortcut-info">
                <div className="v2-shortcut-title">
                  <strong>{row.label}</strong>
                </div>
                <div className="v2-st-row-desc">{row.desc}</div>
              </div>
              <div className="v2-kbd-group">
                {row.keys.map((k, idx) => (
                  <span key={`${row.id}-${k}-${idx}`} className="v2-kbd-item">
                    {idx > 0 ? (
                      <span className="v2-kbd-plus">{row.id === "history" ? "/" : "+"}</span>
                    ) : null}
                    <kbd className="v2-kbd">{k}</kbd>
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
