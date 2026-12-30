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
  KnowledgeGroup,
  KnowledgePartitionInfo,
  ModelRegistrySnapshot,
  PdfSelection,
  SessionContextStats,
  UploadedAttachment,
} from "../lib/types.ts";
import { PermissionMenu, WorkspaceMenu } from "./ComposerMenus.tsx";
import { ArrowUpIcon, ChevronDownIcon, FolderIcon, PlusIcon, StopIcon } from "./icons.tsx";
import { ModelPickerPopover } from "./ModelPickerPopover.tsx";
import { PdfButton, pdfRecipient } from "./PdfReader.tsx";
import { formatContextTokensShort } from "../lib/context-limits.ts";
import { t } from "../lib/i18n.ts";
import type { UiLanguage } from "../lib/theme.ts";
import type { NewFolderOptions } from "../lib/composer-choices.ts";

export interface ComposerBarProps {
  language?: UiLanguage;
  savingChat?: { locked: boolean; archive: boolean } | undefined;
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
  needsModel: boolean;
  modelOverride: ChatModelOverride;
  savingModel: boolean;
  onModelOverrideChange: (mode: ChatModelOverride) => void;
  onToggleSmartRouting: (enabled: boolean) => void;
  onToggleModelFavorite: (modelId: string, favorite: boolean) => void;
  onOpenModelSettings: () => void;
  interactionMode: ChatInteractionMode;
  onInteractionModeChange: (mode: ChatInteractionMode) => void;
  permissionMode: ChatPermissionMode;
  onPermissionModeChange: (mode: ChatPermissionMode) => void;
  partitions: KnowledgePartitionInfo[];
  groups: KnowledgeGroup[];
  /** 未入长期知识库索引、仅作工作目录（catalog-only）的工作区 ID 集合。 */
  workOnlyWorkspaceIds?: ReadonlySet<string>;
  activePartitionId: string;
  defaultPartitionId: string | null;
  onSelectPartition: (partitionId: string) => void;
  /** 本机主人允许直接从对话工作区浮层选择/挂载任意安全本地目录。 */
  canPickLocalWorkspace?: boolean;
  attachingWorkspace?: boolean;
  onPickLocalWorkspace?: (options: NewFolderOptions) => Promise<boolean>;
  onAttachWorkspacePath?: (path: string, options: NewFolderOptions) => Promise<boolean>;
  strictGrounding: boolean;
  onStrictGroundingChange: (strict: boolean) => void;
  attachments: UploadedAttachment[];
  uploadingAttachment: boolean;
  onUploadFile: (file: File) => void;
  onRemoveAttachment: (attachmentId: string) => void;
  onPdfSelection: (attachmentId: string, selection?: PdfSelection) => void;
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
  savingChat,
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
  needsModel,
  modelOverride,
  savingModel,
  onModelOverrideChange,
  onToggleSmartRouting,
  onToggleModelFavorite,
  onOpenModelSettings,
  interactionMode,
  onInteractionModeChange,
  permissionMode,
  onPermissionModeChange,
  partitions,
  groups,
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
  onPdfSelection,
  contextStats,
  autoCompactTokens,
  modelMaxTokens = 128_000,
  compacting,
  onManualCompact,
}: ComposerBarProps) {
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const menuWrap = useRef<HTMLDivElement>(null);
  const closeMenu = () => {
    menuWrap.current?.querySelector<HTMLButtonElement>(":scope > button")?.focus({ preventScroll: true });
    setOpenMenu(null);
  };
  const modelButton = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!openMenu) return;
    const outside = (event: Event) => {
      if (menuWrap.current && !menuWrap.current.contains(event.target as Node)) setOpenMenu(null);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      event.preventDefault();
      closeMenu();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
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
    if (needsModel) return language === "en" ? "Connect model" : "接入模型";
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
  const workspaceLabel = activePartition?.name ?? (activePartitionId
    ? (language === "en" ? "Choose a folder" : "重新选择范围") : t(language, "nav.allKb"));

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) onUploadFile(file);
  };

  const en = language === "en";
  const workspaceTitle = (en ? "Choose workspace · " : "切换工作区 · ") + workspaceLabel;
  const permissionTitle = (en ? "Write permissions · " : "写入权限 · ") + permLabel;

  return (
    <div className="v2-composer-dock">
      <div className="v2-composer-layout">
        <form className="v2-composer-shell" onSubmit={onSubmit}>
          {savingChat && <div role="status" className="sv-composer-saving">
            {savingChat.locked
              ? en ? "Deleting… Draft locked. Start a new chat to keep writing." : "正在删除，草稿暂时只读。可新建对话继续写。"
              : savingChat.archive
                ? en ? "Archiving… New text stays as a draft." : "正在归档，新输入会保留为草稿。"
                : en ? "Deleting… New text stays as a draft." : "正在删除，新输入会保留为草稿。"}
          </div>}
          {attachments.length > 0 || uploadingAttachment ? (
            <div className="v2-attach-strip">
              {attachments.map((att) => (
                <span key={att.attachment_id} className="v2-attach-pill" title={`${att.parser_used} · ${att.char_count} 字符`}>
                  {att.pdf_pages && canManage && Date.parse(att.expires_at) > Date.now() ?
                    <PdfButton en={en} source={{ attachment_id: att.attachment_id, file_name: att.file_name,
                      page: att.pdf_selection?.page, figure: att.pdf_selection?.figure }}
                      label={att.file_name + (att.pdf_selection ? ` · ${en ? "p." : "第"}${att.pdf_selection.page}${en ? "" : "页"}` +
                        (att.pdf_selection.vision ? en ? " · image" : " · 附图" : en ? " · text" : " · 文字")
                        : en ? " · View PDF" : " · 查看原页")}
                      selection={att.pdf_selection} target={pdfRecipient(modelRegistry, interactionMode)}
                      onPick={selection => onPdfSelection(att.attachment_id, selection)}/> :
                    <span className="v2-attach-name">{att.file_name}{Date.parse(att.expires_at) <= Date.now()
                      ? (language === "en" ? " · Expired" : " · 已过期") : ""}</span>}
                  <button
                    type="button"
                    className="v2-attach-remove"
                    disabled={!!savingChat}
                    aria-label={en ? `Remove attachment ${att.file_name}` : `移除附件 ${att.file_name}`}
                    onClick={() => onRemoveAttachment(att.attachment_id)}
                  >
                    ×
                  </button>
                </span>
              ))}
              {uploadingAttachment ? (
                <span className="v2-attach-pill">{en ? "Reading local file…" : "正在解析本机文件…"}</span>
              ) : null}
            </div>
          ) : null}

          <textarea
            ref={textareaRef}
            className="v2-composer-input"
            rows={1}
            value={input}
            readOnly={savingChat?.locked}
            onChange={(event) => onInputChange(event.target.value)}
            onKeyDown={savingChat?.locked ? undefined : onKeyDown}
            placeholder={placeholder}
            title={sendShortcut}
            aria-label={en ? "Message" : "提问输入框"}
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
                  aria-label={en ? "Choose an attachment" : "选择本机附件文件"}
                  />
                  <button
                    type="button"
                    className="v2-composer-btn"
                    disabled={!!savingChat || uploadingAttachment || streaming}
                    title={language === "en"
                      ? "Attach a document or image (5 MiB per image). Text models use local OCR for PNG/JPEG. WebP requires vision."
                      : "上传文档或图片（每张最多 5 MiB）。文字模型会尝试在本机识别 PNG、JPEG 中的文字，WebP 需要视觉模型。"}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <PlusIcon width={15} height={15} />
                    <span>
                      {uploadingAttachment
                        ? (language === "en" ? "Parsing…" : "解析中…")
                        : t(language, "composer.attach")}
                    </span>
                  </button>

                  <div className="v2-pop-wrap model-wrap" ref={openMenu === "model" ? menuWrap : null}>
                    <button
                      ref={modelButton}
                      title={resolvedModelLabel}
                      aria-label={(language === "en" ? "Choose model · " : "选择模型 · ") + resolvedModelLabel}
                      type="button"
                      className={openMenu === "model" ? "v2-pop-trigger open" : "v2-pop-trigger"}
                      aria-haspopup="dialog"
                      aria-expanded={needsModel ? undefined : openMenu === "model"}
                      onClick={() => needsModel ? onOpenModelSettings() : setOpenMenu(openMenu === "model" ? null : "model")}
                    >
                      <span aria-live="polite">{savingModel ? (en ? "Saving…" : "保存中…") : resolvedModelLabel}</span>
                      {!needsModel && <ChevronDownIcon width={13} height={13} />}
                    </button>
                    {openMenu === "model" ? (
                      <ModelPickerPopover
                        language={language}
                        models={modelRegistry?.llm_models ?? []}
                        routing={routing}
                        modelOverride={modelOverride}
                        saving={savingModel}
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
                <span className="v2-guest-readonly-hint">仅检索公开资料</span>
              )}
            </div>

            <div className="v2-composer-tools-right">
              {/* Compact 24px 270° Radial Context Usage Gauge -> Click opens stats & manual compact */}
              {canManage ? (
                <div className="v2-pop-wrap" ref={openMenu === "ctx" ? menuWrap : null}>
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
                        disabled={!!savingChat || compacting || streaming}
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
                  disabled={!!savingChat || !input.trim() || uploadingAttachment || savingModel || attachingWorkspace || compacting}
                >
                  <span>{t(language, "composer.send")}</span>
                  <ArrowUpIcon width={14} height={14} />
                </button>
              )}
            </div>
          </div>
        </form>

        {canManage && (
          <div className="v2-composer-aside" role="group" aria-label={en ? "Workspace and permissions" : "工作区与写入权限"}>
            <div className="v2-pop-wrap v2-aside-pop-wrap" ref={openMenu === "workspace" ? menuWrap : null}>
              <button type="button" disabled={streaming || attachingWorkspace}
                className={`v2-pop-trigger v2-aside-trigger v2-ws-trigger${openMenu === "workspace" ? " open" : ""}${activePartition ? " active" : ""}`}
                aria-haspopup="dialog" aria-expanded={openMenu === "workspace"} aria-label={workspaceTitle} title={workspaceTitle}
                onClick={() => setOpenMenu(openMenu === "workspace" ? null : "workspace")}>
                <FolderIcon width={14} height={14} />
                <span className="v2-ws-trigger-label">{workspaceLabel}</span>
                <ChevronDownIcon width={13} height={13} />
              </button>
              {openMenu === "workspace" && !streaming && (
                <WorkspaceMenu language={language} partitions={partitions} groups={groups} activeId={activePartitionId}
                  defaultId={defaultPartitionId} workOnlyIds={workOnlyWorkspaceIds} onSelect={onSelectPartition}
                  allowWriteByDefault={permissionMode !== "read_only"}
                  onClose={closeMenu} attaching={!!attachingWorkspace}
                  pick={canPickLocalWorkspace ? onPickLocalWorkspace : undefined}
                  attach={canPickLocalWorkspace ? onAttachWorkspacePath : undefined}/>
              )}
            </div>
            <div className="v2-pop-wrap v2-aside-pop-wrap" ref={openMenu === "perm" ? menuWrap : null}>
              <button type="button" disabled={streaming || attachingWorkspace}
                className={`v2-pop-trigger v2-aside-trigger${openMenu === "perm" ? " open" : ""}${permissionMode === "read_only" ? " readonly-warn" : ""}${permissionMode === "auto_write" && canAutoWrite ? " auto-write-warn" : ""}`}
                aria-label={permissionTitle} title={permissionTitle}
                aria-haspopup="listbox" aria-expanded={openMenu === "perm"}
                onClick={() => setOpenMenu(openMenu === "perm" ? null : "perm")}>
                <span className="v2-ws-trigger-label">{permLabel}</span>
                <ChevronDownIcon width={13} height={13} />
              </button>
              {openMenu === "perm" && !streaming && (
                <PermissionMenu language={language} mode={permissionMode} canAutoWrite={canAutoWrite} all={!activePartitionId}
                  onSelect={mode => { onPermissionModeChange(mode); closeMenu(); }}/>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
