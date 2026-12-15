/**
 * 底部悬浮圆角输入框（v2.3）：
 * - 临时附件上传（G2，调用真实 `/api/admin/attachments` 复用 D020 解析器）
 * - 自绘圆角模型切换浮层（G3，展示真实配置的 Fast/Main 模型）
 * - 自绘圆角写入权限切换浮层（G4，支持向严格只读收紧）
 * - 24px 270° 刻度圆弧+指针微型上下文仪表盘，点击展开精确 Token 数值与「立即手动压缩」
 * - 零内联样式，严格 CSP 合规
 */

import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, FormEvent, KeyboardEvent, RefObject } from "react";
import type {
  ChatInteractionMode,
  ChatModelOverride,
  ChatPermissionMode,
  KnowledgePartitionInfo,
  ModelRegistrySnapshot,
  SessionContextStats,
  UploadedAttachment,
} from "../lib/types.ts";
import { CheckIcon, ArrowUpIcon, ChevronDownIcon, FolderIcon, PlusIcon, StopIcon } from "./icons.tsx";
import { ModelPickerPopover } from "./ModelPickerPopover.tsx";
import { formatContextTokensShort } from "../lib/context-limits.ts";
import { t } from "../lib/i18n.ts";
import type { UiLanguage } from "../lib/theme.ts";

export interface ComposerBarProps {
  language?: UiLanguage;
  input: string;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  onInputChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onStop: () => void;
  streaming: boolean;
  canManage: boolean;
  /** 仅本机部署主人可开启免确认「自动写入（Auto）」模式，服务器模式物理隐藏。 */
  canAutoWrite?: boolean;
  placeholder: string;
  sendShortcut: string;
  fastModelName: string;
  mainModelName: string;
  modelRegistry: ModelRegistrySnapshot | null;
  modelOverride: ChatModelOverride;
  onModelOverrideChange: (mode: ChatModelOverride) => void;
  onToggleSmartRouting: (enabled: boolean) => void;
  onToggleModelFavorite: (modelId: string, favorite: boolean) => void;
  onOpenModelSettings: () => void;
  interactionMode: ChatInteractionMode;
  onInteractionModeChange: (mode: ChatInteractionMode) => void;
  permissionMode: ChatPermissionMode;
  onPermissionModeChange: (mode: ChatPermissionMode) => void;
  partitions: KnowledgePartitionInfo[];
  /** 未入长期知识库索引、仅作工作目录（catalog-only）的工作区 ID 集合。 */
  workOnlyWorkspaceIds?: ReadonlySet<string>;
  activePartitionId: string;
  defaultPartitionId: string | null;
  onSelectPartition: (partitionId: string) => void;
  /** 本机主人允许直接从对话工作区浮层选择/挂载任意安全本地目录。 */
  canPickLocalWorkspace?: boolean;
  attachingWorkspace?: boolean;
  onPickLocalWorkspace?: (indexIntoKb: boolean) => Promise<boolean>;
  onAttachWorkspacePath?: (path: string, indexIntoKb: boolean) => Promise<boolean>;
  strictGrounding: boolean;
  onStrictGroundingChange: (strict: boolean) => void;
  attachments: UploadedAttachment[];
  uploadingAttachment: boolean;
  onUploadFile: (file: File) => void;
  onRemoveAttachment: (attachmentId: string) => void;
  contextStats: SessionContextStats | null;
  autoCompactTokens: number;
  modelMaxTokens?: number;
  compacting: boolean;
  onManualCompact: () => void;
}

type OpenMenu = null | "model" | "workspace" | "perm" | "ctx";

const GAUGE_ARC_LEN = 44.77; // 270 deg of r=9.5 circle

export function ComposerBar({
  language = "zh",
  input,
  textareaRef,
  onInputChange,
  onSubmit,
  onKeyDown,
  onStop,
  streaming,
  canManage,
  canAutoWrite = false,
  placeholder,
  sendShortcut,
  fastModelName,
  mainModelName,
  modelRegistry,
  modelOverride,
  onModelOverrideChange,
  onToggleSmartRouting,
  onToggleModelFavorite,
  onOpenModelSettings,
  interactionMode,
  onInteractionModeChange,
  permissionMode,
  onPermissionModeChange,
  partitions,
  workOnlyWorkspaceIds,
  activePartitionId,
  defaultPartitionId,
  onSelectPartition,
  canPickLocalWorkspace = false,
  attachingWorkspace = false,
  onPickLocalWorkspace,
  onAttachWorkspacePath,
  strictGrounding,
  onStrictGroundingChange,
  attachments,
  uploadingAttachment,
  onUploadFile,
  onRemoveAttachment,
  contextStats,
  autoCompactTokens,
  modelMaxTokens = 128_000,
  compacting,
  onManualCompact,
}: ComposerBarProps) {
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [manualPathOpen, setManualPathOpen] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const [manualPathError, setManualPathError] = useState<string | null>(null);
  const [indexIntoKbOnAttach, setIndexIntoKbOnAttach] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const modelButton = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (openMenu !== "workspace") {
      setManualPathOpen(false);
      setManualPathError(null);
      setIndexIntoKbOnAttach(false);
    }
  }, [openMenu]);

  useEffect(() => {
    if (!openMenu) return;
    const onDocClick = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) setOpenMenu(null);
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [openMenu]);

  const activeTokens = contextStats?.active_tokens ?? 0;
  const thresholdTokens = contextStats?.threshold_tokens ?? autoCompactTokens;
  const autoCompactOff = thresholdTokens <= 0;
  const gaugeDenom = autoCompactOff ? Math.max(16_000, modelMaxTokens) : thresholdTokens;
  const ratio = gaugeDenom > 0 ? Math.min(1, activeTokens / gaugeDenom) : 0;
  const pct = Math.round(ratio * 100);
  const nearLimit = pct >= 80;
  const remainTokens = Math.max(0, gaugeDenom - activeTokens);
  const filledArc = (GAUGE_ARC_LEN * pct) / 100;
  const needleDeg = -135 + (270 * pct) / 100;

  const verifiedModels = (modelRegistry?.llm_models ?? []).filter((m) => m.verified);
  const routing = modelRegistry?.routing ?? null;
  const smartRoutingActive =
    modelOverride === "auto" && (routing ? routing.smart_routing_enabled : true);

  const resolvedModelLabel = (() => {
    if (smartRoutingActive) return language === "en" ? "Smart Route" : "智能路由";
    if (modelOverride === "fast") {
      const m = verifiedModels.find((item) => item.id === routing?.fast_model_id);
      return m?.display_name ?? fastModelName;
    }
    if (modelOverride === "main") {
      const m = verifiedModels.find((item) => item.id === routing?.main_model_id);
      return m?.display_name ?? mainModelName;
    }
    if (modelOverride === "auto") {
      const def =
        verifiedModels.find((item) => item.id === routing?.default_model_id) ??
        verifiedModels[0];
      return def?.display_name ?? mainModelName;
    }
    const pinned = verifiedModels.find(
      (item) => item.id === modelOverride || item.model_id === modelOverride,
    );
    return pinned?.display_name ?? modelOverride;
  })();
  const permLabel =
    permissionMode === "read_only"
      ? t(language, "composer.writeReadOnly")
      : permissionMode === "auto_write" && canAutoWrite
        ? t(language, "composer.writeAuto")
        : t(language, "composer.writeAsk");
  const activePartition = partitions.find((item) => item.id === activePartitionId) ?? null;
  const workspaceLabel = activePartition ? activePartition.name : t(language, "nav.allKb");

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) onUploadFile(file);
  };

  const handlePickLocalFolder = async () => {
    if (!onPickLocalWorkspace || attachingWorkspace) return;
    setManualPathError(null);
    try {
      const ok = await onPickLocalWorkspace(indexIntoKbOnAttach);
      if (ok) {
        setOpenMenu(null);
      }
    } catch (error) {
      setManualPathError(error instanceof Error ? error.message : "选择本机目录失败");
    }
  };

  const handleAttachManualPath = async () => {
    if (!onAttachWorkspacePath || attachingWorkspace) return;
    const trimmed = manualPath.trim();
    if (!trimmed) {
      setManualPathError("请输入本机文件夹路径");
      return;
    }
    setManualPathError(null);
    try {
      const ok = await onAttachWorkspacePath(trimmed, indexIntoKbOnAttach);
      if (ok) {
        setManualPath("");
        setManualPathOpen(false);
        setOpenMenu(null);
      }
    } catch (error) {
      setManualPathError(error instanceof Error ? error.message : "挂载目录失败");
    }
  };

  return (
    <div className="v2-composer-dock">
      <div className="v2-composer-layout" ref={wrapRef}>
        <form className="v2-composer-shell" onSubmit={onSubmit}>
          {attachments.length > 0 || uploadingAttachment ? (
            <div className="v2-attach-strip">
              {attachments.map((att) => (
                <span key={att.attachment_id} className="v2-attach-pill" title={`${att.parser_used} · ${att.char_count} 字符`}>
                  <span className="v2-attach-name">{att.file_name}</span>
                  <button
                    type="button"
                    className="v2-attach-remove"
                    aria-label={`移除附件 ${att.file_name}`}
                    onClick={() => onRemoveAttachment(att.attachment_id)}
                  >
                    ×
                  </button>
                </span>
              ))}
              {uploadingAttachment ? (
                <span className="v2-attach-pill">正在解析本机文件…</span>
              ) : null}
            </div>
          ) : null}

          <textarea
            ref={textareaRef}
            className="v2-composer-input"
            rows={1}
            value={input}
            onChange={(event) => onInputChange(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={placeholder}
            title={sendShortcut}
            aria-label="提问输入框"
          />

          <div className="v2-composer-bar">
            <div className="v2-composer-tools-left">
              {canManage ? (
                <>
                  <div
                    className="v2-mode-seg"
                    role="radiogroup"
                    aria-label="对话与工作模式"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={interactionMode === "chat"}
                      disabled={streaming}
                      className={
                        interactionMode === "chat"
                          ? "v2-mode-seg-btn active"
                          : "v2-mode-seg-btn"
                      }
                      title="Chat 对话模式：轻快问答与知识检索；当模型判断需要工作区工具时可自动临时切换至 Work 执行"
                      onClick={() => onInteractionModeChange("chat")}
                    >
                      Chat
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={interactionMode === "work"}
                      disabled={streaming}
                      className={
                        interactionMode === "work"
                          ? "v2-mode-seg-btn work active"
                          : "v2-mode-seg-btn work"
                      }
                      title="Work 工作模式：直接启用受控工具循环，主动探查当前工作区目录、精读文档或受控写入笔记"
                      onClick={() => onInteractionModeChange("work")}
                    >
                      Work
                    </button>
                  </div>

                  <input
                    ref={fileInputRef}
                    type="file"
                    className="v2-sr-file"
                    onChange={handleFileChange}
                    aria-label="选择本机附件文件"
                  />
                  <button
                    type="button"
                    className="v2-composer-btn"
                    disabled={uploadingAttachment || streaming}
                    title="上传本机文件作为本轮参考资料（PDF/DOCX/PPTX/XLSX/MD/代码等）"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <PlusIcon width={15} height={15} />
                    <span>
                      {uploadingAttachment
                        ? (language === "en" ? "Parsing…" : "解析中…")
                        : t(language, "composer.attach")}
                    </span>
                  </button>

                  <div className="v2-pop-wrap model-wrap">
                    <button
                      ref={modelButton}
                      title={resolvedModelLabel}
                      aria-label={(language === "en" ? "Choose model · " : "选择模型 · ") + resolvedModelLabel}
                      type="button"
                      className={openMenu === "model" ? "v2-pop-trigger open" : "v2-pop-trigger"}
                      aria-haspopup="dialog"
                      aria-expanded={openMenu === "model"}
                      onClick={() => setOpenMenu(openMenu === "model" ? null : "model")}
                    >
                      <span>{resolvedModelLabel}</span>
                      <ChevronDownIcon width={13} height={13} />
                    </button>
                    {openMenu === "model" ? (
                      <ModelPickerPopover
                        language={language}
                        models={modelRegistry?.llm_models ?? []}
                        routing={routing}
                        modelOverride={modelOverride}
                        onSelectModel={(modelId) => onModelOverrideChange(modelId)}
                        onToggleSmartRouting={(enabled) => onToggleSmartRouting(enabled)}
                        onToggleFavorite={(modelId, fav) => onToggleModelFavorite(modelId, fav)}
                        onOpenModelSettings={onOpenModelSettings}
                        onClose={() => {
                          setOpenMenu(null);
                          modelButton.current?.focus({ preventScroll: true });
                        }}
                      />
                    ) : null}
                  </div>

                  {/* Knowledge-only strict grounding switch (Owner-only) */}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={strictGrounding}
                    aria-label={language === "en" ? "Library only" : "仅限知识库内回答"}
                    className={
                      strictGrounding
                        ? "v2-grounding-toggle active"
                        : "v2-grounding-toggle"
                    }
                    title={
                      strictGrounding
                        ? "仅使用本地资料，未找到证据时不调用模型。"
                        : "未找到本地证据时，允许使用模型的通用知识。"
                    }
                    onClick={() => onStrictGroundingChange(!strictGrounding)}
                  >
                    <span className="v2-grounding-track" aria-hidden="true">
                      <span className="v2-grounding-thumb" />
                    </span>
                    <span>{language === "en" ? t(language, "composer.kbOnly") : "仅知识库"}</span>
                  </button>
                </>
              ) : (
                <span className="v2-guest-readonly-hint">公开访客严格只读 · 仅检索公开文章</span>
              )}
            </div>

            <div className="v2-composer-tools-right">
              {/* Compact 24px 270° Radial Context Usage Gauge -> Click opens stats & manual compact */}
              {canManage ? (
                <div className="v2-pop-wrap">
                  <button
                    type="button"
                    className={`v2-ctx-gauge-btn${openMenu === "ctx" ? " open" : ""}${nearLimit ? " near-limit" : ""}`}
                    aria-haspopup="dialog"
                    aria-expanded={openMenu === "ctx"}
                    title={
                      autoCompactOff
                        ? (language === "en"
                            ? `Auto-compaction off · ${activeTokens.toLocaleString()} tokens used · Click to compact manually`
                            : `自动压缩已关闭 · 当前 ${activeTokens.toLocaleString()} tokens · 点击查看详情与手动压缩`)
                        : (language === "en"
                            ? `Context ${pct}% (${formatContextTokensShort(activeTokens, "en")} / ${formatContextTokensShort(thresholdTokens, "en")}) · Click to inspect or compact`
                            : `上下文占用 ${pct}%（${formatContextTokensShort(activeTokens, "zh")} / ${formatContextTokensShort(thresholdTokens, "zh")}）· 点击查看数值与手动压缩`)
                    }
                    onClick={() => setOpenMenu(openMenu === "ctx" ? null : "ctx")}
                  >
                    <svg className="v2-ctx-gauge-svg" viewBox="0 0 28 28" aria-hidden="true">
                      <g transform="rotate(135 14 14)">
                        <circle
                          className="v2-ctx-gauge-track"
                          cx="14"
                          cy="14"
                          r="9.5"
                          strokeDasharray={`${GAUGE_ARC_LEN} 60`}
                          strokeDashoffset="0"
                        />
                        <circle
                          className="v2-ctx-gauge-arc"
                          cx="14"
                          cy="14"
                          r="9.5"
                          strokeDasharray={`${filledArc.toFixed(2)} 60`}
                          strokeDashoffset="0"
                        />
                      </g>
                      <line
                        className="v2-ctx-gauge-needle"
                        x1="14"
                        y1="14"
                        x2="14"
                        y2="7.5"
                        transform={`rotate(${needleDeg.toFixed(1)} 14 14)`}
                      />
                      <circle className="v2-ctx-gauge-center" cx="14" cy="14" r="1.8" />
                    </svg>
                  </button>

                  {openMenu === "ctx" ? (
                    <div
                      className="v2-pop-menu open align-right v2-ctx-popover"
                      role="dialog"
                      aria-label="上下文占用详情"
                    >
                      <div className="v2-ctx-pop-head">
                        <span className="v2-ctx-pop-title">上下文窗口占用</span>
                        <span className={nearLimit ? "v2-ctx-pop-pct near-limit" : "v2-ctx-pop-pct"}>
                          {pct}%
                        </span>
                      </div>
                      <svg className="v2-ctx-bar-svg" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">
                        <rect className="v2-bar-track-rect" x="0" y="0" width="100" height="6" rx="3" />
                        <rect
                          className={nearLimit ? "v2-ctx-bar-fill near-limit" : "v2-ctx-bar-fill"}
                          x="0"
                          y="0"
                          width={pct}
                          height="6"
                          rx="3"
                        />
                      </svg>
                      <div className="v2-ctx-stat-list">
                        <div className="v2-ctx-stat-row">
                          <span>已用 Token</span>
                          <span className="v2-ctx-stat-val">
                            {autoCompactOff
                              ? `${activeTokens.toLocaleString()} tokens`
                              : `${activeTokens.toLocaleString()} / ${thresholdTokens.toLocaleString()}`}
                          </span>
                        </div>
                        <div className="v2-ctx-stat-row">
                          <span>{autoCompactOff ? "模型参考上限" : "剩余可用"}</span>
                          <span className="v2-ctx-stat-val">
                            {autoCompactOff
                              ? `${gaugeDenom.toLocaleString()} tokens`
                              : `${remainTokens.toLocaleString()} tokens`}
                          </span>
                        </div>
                        <div className="v2-ctx-stat-row">
                          <span>自动压缩阈值</span>
                          <span className="v2-ctx-stat-val">
                            {autoCompactOff
                              ? "已关闭（仅手动压缩）"
                              : `${formatContextTokensShort(thresholdTokens, language)}（可在设置调整）`}
                          </span>
                        </div>
                      </div>
                      <div className="v2-ctx-pop-note">
                        非破坏性检查点压缩：仅浓缩模型输入窗口，本地对话完整原文始终保留可回翻。
                      </div>
                      <button
                        type="button"
                        className="v2-ctx-compact-btn"
                        disabled={compacting || streaming}
                        onClick={() => onManualCompact()}
                      >
                        {compacting ? "正在压缩上下文…" : "立即手动压缩"}
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {streaming ? (
                <button type="button" className="v2-send-btn stop" onClick={onStop}>
                  <StopIcon width={14} height={14} />
                  <span>{t(language, "composer.stop")}</span>
                </button>
              ) : (
                <button
                  type="submit"
                  className="v2-send-btn"
                  title={sendShortcut}
                  disabled={input.trim().length === 0 || uploadingAttachment}
                >
                  <span>{t(language, "composer.send")}</span>
                  <ArrowUpIcon width={14} height={14} />
                </button>
              )}
            </div>
          </div>
        </form>

        {/* External Workspace & Write-Mode Controls (side card on wide stage, clean strip below on compact stage) */}
        {canManage ? (
          <div className="v2-composer-aside" aria-label="工作区与写入权限设置">
            <div className="v2-pop-wrap v2-aside-pop-wrap">
              <button
                type="button"
                disabled={streaming}
                className={`v2-pop-trigger v2-aside-trigger v2-ws-trigger${openMenu === "workspace" ? " open" : ""}${activePartition ? " active" : ""}`}
                aria-haspopup="listbox"
                aria-expanded={openMenu === "workspace"}
                title={
                  activePartition
                    ? `当前对话工作区：${activePartition.name}（点击切换，新对话将自动记住你的常用选择）`
                    : "当前对话范围：全部知识库（点击为本对话指定专属工作区）"
                }
                onClick={() => setOpenMenu(openMenu === "workspace" ? null : "workspace")}
              >
                <FolderIcon width={14} height={14} />
                <span className="v2-ws-trigger-label">{workspaceLabel}</span>
                <ChevronDownIcon width={13} height={13} />
              </button>
              {openMenu === "workspace" ? (
                <div className="v2-pop-menu v2-aside-pop-menu v2-ws-pop-menu open" role="listbox" aria-label="选择本对话工作区">
                  <div className="v2-ws-pop-head">
                    <span>本对话工作区</span>
                    <span className="v2-ws-pop-sub">切换后自动记住为新对话默认</span>
                  </div>
                  <div className="v2-ws-pop-list">
                    <button
                      type="button"
                      role="option"
                      aria-selected={!activePartition}
                      className={!activePartition ? "v2-pop-item selected" : "v2-pop-item"}
                      onClick={() => {
                        onSelectPartition("");
                        setOpenMenu(null);
                      }}
                    >
                      <span className="v2-pop-item-info">
                        <span className="v2-pop-item-title">
                          全部知识库
                          {defaultPartitionId === null ? (
                            <span className="v2-ws-mem-badge">默认</span>
                          ) : null}
                        </span>
                        <span className="v2-pop-item-desc">
                          跨所有目录检索 · 新建笔记默认存至本地笔记库
                        </span>
                      </span>
                      <span className="v2-pop-check"><CheckIcon width={14} height={14}/></span>
                    </button>
                    {partitions.map((partition) => {
                      const isDefaultNotes = partition.roots.some((r) => r.is_default_notes);
                      const isWorkOnly =
                        partition.roots.length > 0 &&
                        Boolean(workOnlyWorkspaceIds) &&
                        partition.roots.every((r) => workOnlyWorkspaceIds!.has(r.workspace_id));
                      const hasWritable =
                        !partition.protected && partition.roots.some((r) => r.allow_owner_write);
                      const statusTag = isDefaultNotes
                        ? "默认笔记区"
                        : isWorkOnly
                          ? hasWritable
                            ? "工作目录 · 可写"
                            : "工作目录 · 只读"
                          : hasWritable
                            ? "可修订"
                            : "只读";
                      const isSelected = activePartitionId === partition.id;
                      const isRemembered = defaultPartitionId === partition.id;
                      return (
                        <button
                          key={partition.id}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className={isSelected ? "v2-pop-item selected" : "v2-pop-item"}
                          onClick={() => {
                            onSelectPartition(partition.id);
                            setOpenMenu(null);
                          }}
                        >
                          <span className="v2-pop-item-info">
                            <span className="v2-pop-item-title">
                              <span className="v2-ws-opt-name">{partition.name}</span>
                              <span
                                className={
                                  isDefaultNotes || hasWritable
                                    ? "v2-ws-status-tag writable"
                                    : "v2-ws-status-tag"
                                }
                              >
                                {statusTag}
                              </span>
                              {isRemembered ? <span className="v2-ws-mem-badge">默认</span> : null}
                            </span>
                            <span className="v2-pop-item-desc">
                              {isWorkOnly
                                ? `${partition.roots.length} 目录 · 仅作工作目录（不入长期知识库索引）`
                                : `${partition.roots.length} 目录 · 已索引 ${partition.indexed_count}/${partition.file_count} 文档`}
                            </span>
                          </span>
                          <span className="v2-pop-check"><CheckIcon width={14} height={14}/></span>
                        </button>
                      );
                    })}
                  </div>
                  {canPickLocalWorkspace ? (
                    <div className="v2-ws-pop-footer">
                      <label className="v2-ws-write-opt">
                        <input
                          type="checkbox"
                          checked={indexIntoKbOnAttach}
                          disabled={attachingWorkspace}
                          onChange={(event) => setIndexIntoKbOnAttach(event.target.checked)}
                        />
                        <span>同时加入长期知识库并建立索引（默认仅作可读写工作目录）</span>
                      </label>
                      <div className="v2-ws-pop-actions">
                        <button
                          type="button"
                          className="v2-ws-pick-btn"
                          disabled={attachingWorkspace}
                          onClick={() => void handlePickLocalFolder()}
                        >
                          <PlusIcon width={13} height={13} />
                          <span>{attachingWorkspace ? "挂载中…" : "选择本机文件夹…"}</span>
                        </button>
                        <button
                          type="button"
                          className={manualPathOpen ? "v2-ws-path-toggle active" : "v2-ws-path-toggle"}
                          disabled={attachingWorkspace}
                          onClick={() => {
                            setManualPathOpen((prev) => !prev);
                            setManualPathError(null);
                          }}
                        >
                          输入路径
                        </button>
                      </div>
                      {manualPathOpen ? (
                        <div className="v2-ws-manual-row">
                          <input
                            type="text"
                            className="v2-ws-manual-input"
                            value={manualPath}
                            disabled={attachingWorkspace}
                            placeholder="如 D:\Savalet\my-project"
                            aria-label="输入本机文件夹路径"
                            onChange={(event) => {
                              setManualPath(event.target.value);
                              if (manualPathError) setManualPathError(null);
                            }}
                            onKeyDown={(event) => {
                              if (
                                event.key === "Enter" &&
                                !event.nativeEvent.isComposing &&
                                event.keyCode !== 229
                              ) {
                                event.preventDefault();
                                event.stopPropagation();
                                void handleAttachManualPath();
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="v2-ws-manual-submit"
                            disabled={attachingWorkspace || manualPath.trim().length === 0}
                            onClick={() => void handleAttachManualPath()}
                          >
                            绑定
                          </button>
                        </div>
                      ) : null}
                      {manualPathError ? (
                        <div className="v2-ws-pop-err" role="alert">
                          {manualPathError}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="v2-pop-wrap v2-aside-pop-wrap">
              <button
                type="button"
                disabled={streaming}
                className={`v2-pop-trigger v2-aside-trigger${openMenu === "perm" ? " open" : ""}${permissionMode === "read_only" ? " readonly-warn" : ""}${permissionMode === "auto_write" && canAutoWrite ? " auto-write-warn" : ""}`}
                aria-haspopup="listbox"
                aria-expanded={openMenu === "perm"}
                onClick={() => setOpenMenu(openMenu === "perm" ? null : "perm")}
              >
                <span className="v2-ws-trigger-label">{permLabel}</span>
                <ChevronDownIcon width={13} height={13} />
              </button>
              {openMenu === "perm" ? (
                <div className="v2-pop-menu v2-aside-pop-menu v2-perm-pop-menu open" role="listbox" aria-label="本轮写入权限">
                  <button
                    type="button"
                    role="option"
                    aria-selected={permissionMode === "controlled_write"}
                    className={
                      permissionMode === "controlled_write" ? "v2-pop-item selected" : "v2-pop-item"
                    }
                    onClick={() => {
                      onPermissionModeChange("controlled_write");
                      setOpenMenu(null);
                    }}
                  >
                    <span className="v2-pop-item-info">
                      <span className="v2-pop-item-title">受控写入 · 逐次确认</span>
                      <span className="v2-pop-item-desc">
                        向已授权可写目录发起笔记/纯文本源码提案，每次写盘前强制人工确认
                      </span>
                    </span>
                    <span className="v2-pop-check"><CheckIcon width={14} height={14}/></span>
                  </button>
                  {canAutoWrite ? (
                    <button
                      type="button"
                      role="option"
                      aria-selected={permissionMode === "auto_write"}
                      className={
                        permissionMode === "auto_write" ? "v2-pop-item selected" : "v2-pop-item"
                      }
                      onClick={() => {
                        onPermissionModeChange("auto_write");
                        setOpenMenu(null);
                      }}
                    >
                      <span className="v2-pop-item-info">
                        <span className="v2-pop-item-title">
                          自动写入 · Auto
                          <span className="v2-auto-badge">Bypass</span>
                        </span>
                        <span className="v2-pop-item-desc">
                          对已授权可写目录的笔记与纯文本源码免确认直接落盘并留备份；仍禁止删文件、写敏感配置与改只读目录
                        </span>
                      </span>
                      <span className="v2-pop-check"><CheckIcon width={14} height={14}/></span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="option"
                    aria-selected={permissionMode === "read_only"}
                    className={
                      permissionMode === "read_only" ? "v2-pop-item selected" : "v2-pop-item"
                    }
                    onClick={() => {
                      onPermissionModeChange("read_only");
                      setOpenMenu(null);
                    }}
                  >
                    <span className="v2-pop-item-info">
                      <span className="v2-pop-item-title">严格只读</span>
                      <span className="v2-pop-item-desc">
                        本轮禁止一切写入提案与隐式画像提炼，仅检索与回答
                      </span>
                    </span>
                    <span className="v2-pop-check"><CheckIcon width={14} height={14}/></span>
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
