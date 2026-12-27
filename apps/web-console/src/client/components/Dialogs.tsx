/** 主人登录弹窗与受控写入确认弹窗。 */

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type {
  ImportEmbeddingPolicy,
  KnowledgeGroup,
  KnowledgePartitionInfo,
  PendingApproval,
  WorkspaceInfo,
  WorkspaceInspectPayload,
} from "../lib/types.ts";
import { KeyIcon } from "./icons.tsx";
import { languageOf, SyntaxCode } from "./SyntaxCode.tsx";
import { officePreview } from "../lib/office-preview.ts";
import { parsePatchPreview } from "../lib/patch-preview.ts";

export interface LoginDialogProps {
  open: boolean;
  mode: "server" | "legacy" | "local";
  canLogin: boolean;
  onClose: () => void;
  onSubmit: (token: string) => Promise<void>;
}

export function LoginDialog({ open, mode, canLogin, onClose, onSubmit }: LoginDialogProps) {
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) {
      setToken("");
      setError("");
      setBusy(false);
    }
  }, [open]);

  if (!open) return null;

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const candidate = token.trim();
    if (candidate.length === 0) {
      setError("请输入主人 Token。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onSubmit(candidate);
      setToken("");
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "登录失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="savalet-sheet-layer" onClick={() => { if (!busy) onClose(); }}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        if (!busy) onClose();
      }}>
      <div
        className="savalet-sheet-box"
        role="dialog"
        aria-modal="true"
        aria-labelledby="login-title"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id="login-title" className="modal-title">
          <KeyIcon /> 主人登录
        </h2>
        <p className="modal-text">
          {mode === "server"
              ? "使用访问令牌登录，验证成功后此浏览器会保持登录。"
              : mode === "local"
                ? "自动登录未完成，请从 Savalet 重新打开窗口，或使用访问令牌登录。"
                : "当前版本仅在此标签页内保留访问令牌。关闭标签页后需要重新输入。"}
        </p>
        {canLogin ? (
          <form onSubmit={submit}>
            <label className="field-label" htmlFor="owner-token">
              SAVALET_OWNER_TOKEN
            </label>
            <input
              id="owner-token"
              className="text-input"
              disabled={busy}
              type="password"
              autoComplete="off"
              autoFocus
              value={token}
              placeholder="输入主人 Token"
              onChange={(event) => setToken(event.target.value)}
            />
            {error ? <p className="answer-error">{error}</p> : null}
            <p className="modal-status">
              Token 不会写入 localStorage，也不会出现在 URL 中；正式模式下由服务端写入 HttpOnly Cookie。
            </p>
            <div className="modal-actions">
              <button type="button" className="ghost-btn" onClick={onClose} disabled={busy}>
                取消
              </button>
              <button type="submit" className="primary-btn" disabled={busy}>
                {busy ? "正在验证…" : "登录"}
              </button>
            </div>
          </form>
        ) : (
          <>
            <p className="muted-small">服务端当前未启用 Token 登录能力。</p>
            <div className="modal-actions">
              <button type="button" className="ghost-btn" onClick={onClose}>
                关闭
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export interface ApprovalDialogProps {
  approval: PendingApproval | null;
  en: boolean;
  workspace?: WorkspaceInfo;
  busy: boolean;
  status: string;
  onCancel: () => void;
  onConfirm: () => void;
}

function textOf(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function PatchPreview({ diff, en, label }: { diff: string; en: boolean; label: string }) {
  const [raw, setRaw] = useState(false);
  const parsed = parsePatchPreview(diff);
  return (
    <>
      {parsed && <div className="v2-patch-bar">
        <span>{en ? `${parsed.removed} removed · ${parsed.added} added` : `移除 ${parsed.removed} 行 · 新增 ${parsed.added} 行`}</span>
        <button type="button" className="v2-ghost-pill" aria-pressed={raw} onClick={() => setRaw(!raw)}>
          {en ? "Raw diff" : "原始 Diff"}
        </button>
      </div>}
      <pre className="approval-preview approval-diff" tabIndex={0} aria-label={label}>
        {parsed && !raw ? parsed.rows.map((row, index) => (
          <span key={index} className={row.added ? "approval-diff-added" : "approval-diff-removed"}>
            <span className="v2-patch-num">{row.line}</span><span>{row.added ? "+" : "−"}</span>
            <span>{row.text}{row.noNewline && <small>{en ? "No final newline" : "末尾无换行"}</small>}</span>
          </span>
        )) : diff || (en ? "No preview available" : "差异预览不可用")}
      </pre>
    </>
  );
}

async function matchesVerifierSnapshot({ script_preview, script_preview_complete, expected_sha256 }: PendingApproval) {
  if (script_preview_complete !== true || typeof script_preview !== "string" || /[\ud800-\udfff]/u.test(script_preview) ||
      typeof expected_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(expected_sha256)) return false;
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(script_preview));
    return new Uint8Array(digest).every((byte, i) => byte === parseInt(expected_sha256.slice(2 * i, 2 * i + 2), 16));
  } catch {
    return false;
  }
}

export function ApprovalDialog({ approval, en, workspace, busy, status, onCancel, onConfirm }: ApprovalDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<{ approval: PendingApproval; state: "verified" | "partial" | "local" }>();
  const id = approval?.approval_id ?? approval?.call_id;
  const visible = !!approval;
  useEffect(() => {
    setReview(undefined);
    if (approval?.tool_name !== "verifier.run_script") return;
    let active = true;
    void matchesVerifierSnapshot(approval).then(verified => {
      if (active) setReview({ approval, state: verified ? "verified" : "partial" });
    });
    return () => { active = false; };
  }, [approval]);
  useEffect(() => {
    const el = dialog.current;
    if (!visible || !el) return;
    el.showModal();
    cancel.current?.focus({ preventScroll: true });
    return () => el.close();
  }, [visible, id]);

  if (!approval) return null;
  const args = approval.arguments ?? {};
  const workspaceId = textOf(args.workspace_id, "-");
  const relPath = textOf(args.rel_path, "");
  const isVerifier = approval.tool_name === "verifier.run_script";
  const reviewState = review?.approval === approval ? review.state : "checking";
  const isPatch = !isVerifier && (approval.tool_name === "research.patch_note" || approval.tool_name === "local_notes.patch" || args.mode === "patch");
  const content = textOf(args.content, "");
  const diff = textOf(args.diff_preview, "");
  const command = textOf(approval.command_preview, "");
  const script = typeof approval.script_preview === "string" ? approval.script_preview
    : (en ? "Preview unavailable" : "暂无预览");
  const runner = textOf(args.runner, "");
  const manifest = isVerifier && runner === "cargo_test";
  const title = isVerifier ? (en ? "Run verification" : "运行验证")
    : isPatch ? (en ? "Review changes" : "核对修订")
    : args.mode === "append" ? (en ? "Append to file" : "追加内容")
    : (en ? "Create file" : "新建文件");
  const explanation = isVerifier
    ? (en ? "Runs with your OS privileges. Check the whole project before confirming each run."
      : "程序将以当前系统用户权限运行。请检查整个项目，每次运行都需单独确认。")
    : isPatch
      ? (en ? "A .savalet-bak copy is saved first. Changes to the original stop this edit."
        : "修订前保留 .savalet-bak 备份。原文有变动时会中止本次修订。")
      : args.mode === "append"
        ? (en ? "Adds the previewed text at the end of the file." : "预览内容会写到文件末尾，保留原有内容。")
        : (en ? "Existing files will not be overwritten." : "遇到同名文件会停止写入，原文件保持不变。");
  const immutable = /APPROVAL_EXPIRED|APPROVAL_MISMATCH|TARGET_EXISTS|TARGET_CHANGED/.test(status);
  const action = isVerifier ? (en ? "Run" : "确认运行验证") : (en ? "Write file" : "确认写入");
  const preview = isVerifier ? script : content;
  const root = workspace?.root_path ?? workspace?.path;
  const office = !isVerifier && !isPatch && officePreview(relPath, content);
  const previewLabel = manifest ? "Cargo.toml" : isVerifier ? (en ? "Script preview" : "验证脚本预览")
    : isPatch ? (en ? "Changes" : "文件修订差异") : (en ? "File preview" : "写入预览");

  return (
    <dialog ref={dialog} className="v2-approval" aria-labelledby="approval-title" aria-describedby="approval-description"
      onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }}>
      <div className="v2-approval-content">
        <h2 id="approval-title">{title}</h2>
        <p id="approval-description">{explanation}</p>
        {manifest && <p>{en ? "Only Cargo.toml is shown. Tests and build scripts may also run."
          : "仅预览 Cargo.toml。测试和构建脚本也可能运行。"}</p>}
        {isVerifier && (!command ? <p role="alert">{en ? "Command unavailable. Cancel and request verification again."
          : "无法核对命令，请取消并重新申请验证。"}</p>
          : reviewState === "checking" ? <p role="status">{en ? "Checking preview…" : "正在核对预览…"}</p>
          : reviewState !== "verified" && <>
            <p id="verification-warning"><strong>{en ? "Preview shortened, redacted or unverifiable."
              : "预览已截短、脱敏或无法核实。"}</strong>{" "}{en ? "Check the full local file or cancel."
              : "请在本地核对完整原件，无法核对时请取消。"}</p>
            <label className="checkbox-row import-confirm-ack">
              <input type="checkbox" disabled={busy || immutable} checked={reviewState === "local"}
                aria-describedby="verification-warning"
                onChange={event => setReview({ approval, state: event.target.checked ? "local" : "partial" })} />
              <span>{en ? "I reviewed the original file for this run." : "我已核对本次运行的本地原件"}</span>
            </label>
          </>)}
        <dl>
          <dt>{en ? "Target" : "目标"}</dt>
          <dd><strong>{manifest ? "Cargo.toml" : relPath || command || runner}</strong></dd>
          <dt>{en ? "Workspace" : "工作区"}</dt>
          <dd title={workspaceId}>{workspace?.name || workspaceId}{root && <small>{root}</small>}</dd>
          {isVerifier && command && (!!relPath || manifest) && <>
            <dt>{en ? "Command" : "命令"}</dt><dd><code>{command}</code></dd>
          </>}
          {isVerifier && <>
            <dt>{en ? "Timeout" : "超时"}</dt><dd>{typeof args.timeout_sec === "number" ? args.timeout_sec : 15} s</dd>
          </>}
          {typeof args.reason === "string" && args.reason && <>
            <dt>{en ? "Reason" : "原因"}</dt><dd>{args.reason}</dd>
          </>}
        </dl>
        {isPatch ? (
          <PatchPreview key={id} diff={diff} en={en} label={previewLabel}/>
        ) : office ? (
          <section className="v2-office-preview" aria-label={previewLabel} key={id}>
            {office.kind === "sheet" ? <>
              <strong>{en ? "Excel workbook" : "Excel 工作簿"} · {office.rows.length} {en ? "rows" : "行数据"}
                {office.totals && (en ? " + totals" : " + 合计行")}</strong>
              <div className="v2-office-table" tabIndex={0}>
                <table>
                  <thead><tr>{office.columns.map((column, i) => <th scope="col" key={i}>{column}</th>)}</tr></thead>
                  <tbody>{office.rows.slice(0, 8).map((row, i) => <tr key={i}>
                    {row.map((cell, j) => <td key={j}>{cell}</td>)}
                  </tr>)}</tbody>
                </table>
              </div>
              {office.rows.length > 8 && <p>{en ? "First 8 rows shown. All rows are in the source below." : "预览前 8 行，展开下方源数据可核对全部内容。"}</p>}
              {office.formulas.map((formula, i) => <p key={i}>{formula}</p>)}
            </> : <>
              <strong>{office.title}</strong>
              {office.sections.map((section, i) => <section key={i}>
                <h3>{office.kind === "slides" && (i + 1) + " / "}{section.heading}</h3>
                {section.lines.map((line, j) => <p key={j}>{line}</p>)}
              </section>)}
            </>}
            <details>
              <summary>{en ? "Full source data" : "完整源数据"}</summary>
              <pre className="approval-preview" tabIndex={0}>{content}</pre>
            </details>
          </section>
        ) : (
          <pre className="approval-preview" tabIndex={0} aria-label={previewLabel}>
            <SyntaxCode lang={relPath ? languageOf(relPath) : runner} code={preview || (en ? "(empty)" : "（空内容）")} />
          </pre>
        )}
      </div>
      <footer>
        {status && <p role="status">{status}</p>}
        <button ref={cancel} type="button" className="v2-ghost-pill" onClick={onCancel} disabled={busy}>
          {en ? "Cancel" : "取消"}
        </button>
        <button type="button" className="v2-btn-pill primary" onClick={onConfirm}
          disabled={busy || (isPatch && !diff) ||
            (isVerifier && (!command || (reviewState !== "verified" && reviewState !== "local"))) || immutable}>
          {!busy && status ? (en ? "Retry" : "重试确认") : action}
        </button>
      </footer>
    </dialog>
  );
}
export type DirectoryImportMode = "new_partition" | "append_root";

function formatBytesLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 1 : 2)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 100_000) {
    return `${(tokens / 10_000).toFixed(1)} 万`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`;
  }
  return String(Math.round(tokens));
}

export interface DirectoryImportConfirmInput {
  mode: DirectoryImportMode;
  root_path: string;
  name: string;
  group_id: string | null;
  target_partition_id: string | null;
  allow_owner_write: boolean;
  embedding_policy: ImportEmbeddingPolicy;
  confirm_large_file_embedding: boolean;
}

export interface WorkspaceConfirmDialogProps {
  inspection: WorkspaceInspectPayload | null;
  groups: KnowledgeGroup[];
  partitions: KnowledgePartitionInfo[];
  defaultMode?: DirectoryImportMode;
  defaultPartitionId?: string | null;
  defaultGroupId?: string | null;
  initialName?: string;
  initialAllowWrite?: boolean;
  /** 为 true 时直接内联渲染在「知识库」面板顶部，彻底规避弹窗拦截插件与小屏裁切。 */
  inline?: boolean;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: (input: DirectoryImportConfirmInput) => void;
}

export function WorkspaceConfirmDialog({
  inspection,
  groups,
  partitions,
  defaultMode = "new_partition",
  defaultPartitionId = null,
  defaultGroupId = null,
  initialName,
  initialAllowWrite = false,
  inline = false,
  busy,
  error,
  onCancel,
  onConfirm,
}: WorkspaceConfirmDialogProps) {
  const writablePartitions = partitions.filter((partition) => !partition.protected);
  const [mode, setMode] = useState<DirectoryImportMode>("new_partition");
  const [name, setName] = useState("");
  const [groupId, setGroupId] = useState<string>("");
  const [targetPartitionId, setTargetPartitionId] = useState<string>("");
  const [allowWrite, setAllowWrite] = useState(false);
  const [embeddingPolicy, setEmbeddingPolicy] = useState<ImportEmbeddingPolicy>("skip_large");
  const [confirmLargeEmbed, setConfirmLargeEmbed] = useState(false);
  const cardRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!inspection) return;
    const canAppend = writablePartitions.length > 0;
    const nextMode: DirectoryImportMode =
      defaultMode === "append_root" && canAppend ? "append_root" : "new_partition";
    setMode(nextMode);
    setName(
      initialName && initialName.trim().length > 0 ? initialName.trim() : inspection.suggested_name,
    );
    setGroupId(defaultGroupId ?? "");
    const resolvedTarget =
      defaultPartitionId && writablePartitions.some((p) => p.id === defaultPartitionId)
        ? defaultPartitionId
        : (writablePartitions[0]?.id ?? "");
    setTargetPartitionId(resolvedTarget);
    setAllowWrite(initialAllowWrite);
    setEmbeddingPolicy("skip_large");
    setConfirmLargeEmbed(false);
    if (inline) {
      window.setTimeout(() => {
        cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }, 30);
    }
  }, [
    inspection,
    defaultMode,
    defaultPartitionId,
    defaultGroupId,
    initialName,
    initialAllowWrite,
    inline,
  ]);

  if (!inspection) return null;

  const canAppend = writablePartitions.length > 0;
  const targetPartition = writablePartitions.find((p) => p.id === targetPartitionId);
  const largeFiles = inspection.large_files ?? [];
  const largeFilesCount = inspection.large_files_count ?? largeFiles.length;
  const requiresLargeConfirm = inspection.requires_large_file_confirm === true;
  const thresholdMb = inspection.large_file_threshold_mb ?? 2;
  const needsExplicitAck = requiresLargeConfirm && embeddingPolicy === "embed_all";
  const submitBlockedByAck = needsExplicitAck && !confirmLargeEmbed;

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (inspection.already_registered || busy || submitBlockedByAck) return;
    if (mode === "append_root" && !targetPartition) return;
    onConfirm({
      mode,
      root_path: inspection.path,
      name: name.trim().length > 0 ? name.trim() : inspection.suggested_name,
      group_id: mode === "new_partition" && groupId.length > 0 ? groupId : null,
      target_partition_id: mode === "append_root" ? targetPartitionId : null,
      allow_owner_write: allowWrite,
      embedding_policy: embeddingPolicy,
      confirm_large_file_embedding: embeddingPolicy === "embed_all" ? confirmLargeEmbed : false,
    });
  };

  const hasExtraDetails = inspection.top_entries.length > 0 || inspection.will_actions.length > 0;
  const visibleLargeFiles = largeFiles.slice(0, 3);
  const hiddenLargeFiles = largeFiles.slice(3, 12);

  const innerContent = (
    <>
      <div className="korg-import-head">
        <h2 id="ws-confirm-title" className={inline ? "korg-import-title" : "modal-title"}>
          {inline ? "入库确认" : "确认让 Savalet 开始阅读此目录？"}
        </h2>
        {inline ? (
          <button
            type="button"
            className="korg-import-close"
            onClick={onCancel}
            disabled={busy}
            aria-label="取消入库"
            title="取消"
          >
            ×
          </button>
        ) : null}
      </div>
      <form onSubmit={submit} className={inline ? "import-form" : "import-form modal-card-form"}>
        <div className={inline ? "korg-import-body" : "modal-scroll-body"}>
          <div className="import-summary-card">
            <div className="import-summary-path" title={inspection.path}>
              {inspection.path}
            </div>
            <div className="import-summary-metrics">
              <span className="import-metric-pill">
                {inspection.estimated_files}
                {inspection.count_capped ? "+" : ""} 文件
              </span>
              {typeof inspection.total_bytes === "number" && inspection.total_bytes > 0 ? (
                <span className="import-metric-pill">{formatBytesLabel(inspection.total_bytes)}</span>
              ) : null}
              {inspection.embedding_mode === "remote" ? (
                <span
                  className="import-metric-pill"
                  title={inspection.embedding_model ? `模型：${inspection.embedding_model}` : "远程 Embedding API"}
                >
                  远程向量 · 约 {formatTokenCount(inspection.estimated_embed_tokens ?? 0)} tok
                </span>
              ) : (
                <span className="import-metric-pill" title={inspection.embedding_model}>
                  {inspection.embedding_mode === "local_hash" ? "本地哈希"
                    : inspection.embedding_mode === "local_bridge" ? "本地向量服务"
                    : inspection.embedding_mode === "disabled" ? "仅关键词" : "向量模式未知"}
                </span>
              )}
            </div>
            {hasExtraDetails ? (
              <details className="import-details">
                <summary className="import-details-toggle">
                  查看目录预览与执行步骤
                  {inspection.top_entries.length > 0 ? `（${inspection.top_entries.length} 项）` : ""}
                </summary>
                <div className="import-details-body">
                  {inspection.top_entries.length > 0 ? (
                    <p className="import-details-entries">
                      <strong>顶层内容：</strong>
                      {inspection.top_entries.join("、")}
                    </p>
                  ) : null}
                  {inspection.will_actions.length > 0 ? (
                    <ul className="import-details-list">
                      {inspection.will_actions.map((action, index) => (
                        <li key={index}>{action}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </details>
            ) : null}
          </div>

          {requiresLargeConfirm ? (
            <div className="import-cost-warn" role="alert">
              <div className="import-cost-warn-head">
                <strong>
                  含大文档{largeFilesCount > 0 ? `（${largeFilesCount} 个 > ${thresholdMb} MB）` : ""}
                </strong>
                <span className="import-cost-warn-tag">额度保护</span>
              </div>
              <p className="import-cost-warn-desc">
                默认仅建词法索引以省额度；若需语义搜索可在下方切换全量向量化。
              </p>
              {visibleLargeFiles.length > 0 ? (
                <ul className="import-large-list">
                  {visibleLargeFiles.map((item) => (
                    <li key={item.rel_path} className="import-large-row">
                      <span className="import-large-path" title={item.rel_path}>
                        {item.rel_path}
                      </span>
                      <span className="import-large-meta">
                        {formatBytesLabel(item.size_bytes)} · {formatTokenCount(item.estimated_embed_tokens)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {hiddenLargeFiles.length > 0 || largeFilesCount > visibleLargeFiles.length ? (
                <details className="import-large-more">
                  <summary className="import-details-toggle">
                    展开其余 {Math.max(hiddenLargeFiles.length, largeFilesCount - visibleLargeFiles.length)} 个大文档
                  </summary>
                  {hiddenLargeFiles.length > 0 ? (
                    <ul className="import-large-list">
                      {hiddenLargeFiles.map((item) => (
                        <li key={item.rel_path} className="import-large-row">
                          <span className="import-large-path" title={item.rel_path}>
                            {item.rel_path}
                          </span>
                          <span className="import-large-meta">
                            {formatBytesLabel(item.size_bytes)} · {formatTokenCount(item.estimated_embed_tokens)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </details>
              ) : null}
            </div>
          ) : null}

          <fieldset className="import-mode-group" disabled={busy || inspection.already_registered}>
            <legend className="field-label">
              {inline ? "向量化策略" : "向量化与 API 额度保护策略"}
            </legend>
            <label
              className={
                embeddingPolicy === "skip_large"
                  ? "import-mode-card import-mode-card-active"
                  : "import-mode-card"
              }
            >
              <input
                type="radio"
                name="import-embedding-policy"
                value="skip_large"
                checked={embeddingPolicy === "skip_large"}
                onChange={() => {
                  setEmbeddingPolicy("skip_large");
                  setConfirmLargeEmbed(false);
                }}
              />
              <span>
                <span className="import-card-title-row">
                  <strong>{inline ? "跳过大文档" : "跳过大文档向量化"}</strong>
                  <em className="import-opt-badge recommended">推荐</em>
                </span>
                <small>
                  常规混合检索；&gt; {thresholdMb} MB 仅建词法（上限 48 段/文件）
                </small>
              </span>
            </label>
            <label
              className={
                embeddingPolicy === "lexical_only"
                  ? "import-mode-card import-mode-card-active"
                  : "import-mode-card"
              }
            >
              <input
                type="radio"
                name="import-embedding-policy"
                value="lexical_only"
                checked={embeddingPolicy === "lexical_only"}
                onChange={() => {
                  setEmbeddingPolicy("lexical_only");
                  setConfirmLargeEmbed(false);
                }}
              />
              <span>
                <span className="import-card-title-row">
                  <strong>{inline ? "仅词法检索" : "整个目录仅词法检索"}</strong>
                  <em className="import-opt-badge">零额度</em>
                </span>
                <small>仅本地 FTS5 全文检索，不调用 Embedding API</small>
              </span>
            </label>
            <label
              className={
                embeddingPolicy === "embed_all"
                  ? "import-mode-card import-mode-card-active import-mode-card-warn"
                  : "import-mode-card"
              }
            >
              <input
                type="radio"
                name="import-embedding-policy"
                value="embed_all"
                checked={embeddingPolicy === "embed_all"}
                onChange={() => setEmbeddingPolicy("embed_all")}
              />
              <span>
                <span className="import-card-title-row">
                  <strong>全量向量化</strong>
                  <em className="import-opt-badge warn">含大文档</em>
                </span>
                <small>全部建向量（上限 200 段/文件，消耗较多额度）</small>
              </span>
            </label>
          </fieldset>

          {needsExplicitAck ? (
            <label className="checkbox-row import-confirm-ack">
              <input
                type="checkbox"
                checked={confirmLargeEmbed}
                disabled={busy || inspection.already_registered}
                onChange={(event) => setConfirmLargeEmbed(event.target.checked)}
              />
              <span>已知晓全量向量化会消耗较多 Embedding 额度，确认继续</span>
            </label>
          ) : null}

          <fieldset className="import-mode-group" disabled={busy || inspection.already_registered}>
            <legend className="field-label">{inline ? "分区归属" : "接入方式（分区归属）"}</legend>
            <div className="import-mode-grid-2">
              <label
                className={
                  mode === "new_partition"
                    ? "import-mode-card import-mode-card-compact import-mode-card-active"
                    : "import-mode-card import-mode-card-compact"
                }
                title="新建独立知识库分区（独立权限作用域与目录画像）"
              >
                <input
                  type="radio"
                  name="import-mode"
                  value="new_partition"
                  checked={mode === "new_partition"}
                  onChange={() => setMode("new_partition")}
                />
                <span>
                  <strong>{inline ? "新建独立分区" : "作为新的顶级分区根目录"}</strong>
                  <small>独立作用域与画像</small>
                </span>
              </label>
              <label
                className={
                  mode === "append_root"
                    ? "import-mode-card import-mode-card-compact import-mode-card-active"
                    : !canAppend
                      ? "import-mode-card import-mode-card-compact import-mode-card-disabled"
                      : "import-mode-card import-mode-card-compact"
                }
                title={
                  canAppend
                    ? "增量扫描并归入目标分区，共用 RAG 检索与统一画像"
                    : "当前尚无已创建的个人分区，请先新建分区"
                }
              >
                <input
                  type="radio"
                  name="import-mode"
                  value="append_root"
                  checked={mode === "append_root"}
                  disabled={!canAppend}
                  onChange={() => setMode("append_root")}
                />
                <span>
                  <strong>添加到已有分区</strong>
                  <small>{canAppend ? "并入同一知识库" : "暂无可用分区"}</small>
                </span>
              </label>
            </div>
          </fieldset>

          {mode === "new_partition" ? (
            <div className="import-fields-stack">
              <div className="import-field-item">
                <label className="field-label" htmlFor="confirm-ws-name">
                  分区名称
                </label>
                <input
                  id="confirm-ws-name"
                  className="text-input"
                  type="text"
                  value={name}
                  disabled={busy || inspection.already_registered}
                  placeholder="例如：读书笔记、项目资料"
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <div className="import-field-item">
                <label
                  className="field-label import-label-inline"
                  htmlFor="confirm-group-select"
                  title="仅用于侧栏展示分类，不影响检索与权限边界"
                >
                  <span>归入分组</span>
                  <span className="import-label-opt">可选 · 仅展示分类</span>
                </label>
                <select
                  id="confirm-group-select"
                  className="select-input"
                  value={groupId}
                  disabled={busy || inspection.already_registered}
                  onChange={(event) => setGroupId(event.target.value)}
                >
                  <option value="">未分组</option>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          ) : (
            <div className="import-fields-stack">
              <div className="import-field-item">
                <label className="field-label" htmlFor="confirm-target-partition">
                  目标分区
                </label>
                <select
                  id="confirm-target-partition"
                  className="select-input"
                  value={targetPartitionId}
                  disabled={busy || inspection.already_registered}
                  onChange={(event) => setTargetPartitionId(event.target.value)}
                >
                  {!targetPartition && <option value={targetPartitionId} disabled>请重新选择分区</option>}
                  {writablePartitions.map((partition) => (
                    <option key={partition.id} value={partition.id}>
                      {partition.name}（{partition.roots.length} 目录）
                    </option>
                  ))}
                </select>
              </div>
              <div className="import-field-item">
                <label className="field-label" htmlFor="confirm-root-name">
                  目录备注名
                </label>
                <input
                  id="confirm-root-name"
                  className="text-input"
                  type="text"
                  value={name}
                  disabled={busy || inspection.already_registered}
                  placeholder="例如：博客暂存处"
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              {targetPartition ? (
                <p className="muted-small import-target-hint">
                  将并入「{targetPartition.name}」并增量更新索引。
                </p>
              ) : null}
            </div>
          )}

          <label className="checkbox-row import-write-check">
            <input
              type="checkbox"
              checked={allowWrite}
              disabled={busy || inspection.already_registered}
              onChange={(event) => setAllowWrite(event.target.checked)}
            />
            <span className="import-write-copy">
              <strong>允许受控写入笔记</strong>
              <small>默认只读；写入或修订前需逐次确认</small>
            </span>
          </label>
          {inspection.already_registered ? (
            <p className="error-text" role="alert">
              该目录已在知识库中，无需重复添加。
            </p>
          ) : null}
          {error ? (
            <p className="error-text" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className={inline ? "modal-actions korg-import-actions" : "modal-actions modal-sticky-actions"}>
          <button type="button" className="ghost-btn" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button
            type="submit"
            className="primary-btn"
            disabled={
              busy ||
              inspection.already_registered ||
              submitBlockedByAck ||
              (mode === "append_root" && !targetPartition)
            }
          >
            {busy
              ? "正在入库…"
              : submitBlockedByAck
                ? "请先勾选额度确认"
                : mode === "append_root"
                  ? "确认追加目录"
                  : "确认入库"}
          </button>
        </div>
      </form>
    </>
  );

  if (inline) {
    return (
      <section ref={cardRef} className="korg-import-card" role="region" aria-labelledby="ws-confirm-title">
        {innerContent}
      </section>
    );
  }

  return (
    <div className="savalet-sheet-layer">
      <div className="savalet-sheet-box savalet-sheet-wide" role="dialog" aria-modal="true" aria-labelledby="ws-confirm-title">
        {innerContent}
      </div>
    </div>
  );
}
