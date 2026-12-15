/** 主人登录弹窗与受控写入确认弹窗。 */

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type {
  ImportEmbeddingPolicy,
  KnowledgeGroup,
  KnowledgePartitionInfo,
  PendingApproval,
  WorkspaceInspectPayload,
} from "../lib/types.ts";
import { KeyIcon } from "./icons.tsx";
import { languageOf, SyntaxCode } from "./SyntaxCode.tsx";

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
    <div className="savalet-sheet-layer" onClick={onClose}>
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
            ? "服务器版：公开访客免登录只读；主人提交一次 Token 后，服务端签发 HttpOnly 会话 Cookie，刷新页面自动保持登录。"
            : mode === "local"
              ? "本地版：通常由本机启动器自动完成回环鉴权。若自动鉴权未生效，请确认通过 127.0.0.1 直连打开，或在此提交一次主人 Token。"
              : "兼容模式：服务端尚未提供 /api/auth/* 接口，Token 仅保存在当前标签页的 sessionStorage，并随请求附带 Bearer 头。"}
        </p>
        {canLogin ? (
          <form onSubmit={submit}>
            <label className="field-label" htmlFor="owner-token">
              SAVALET_OWNER_TOKEN
            </label>
            <input
              id="owner-token"
              className="text-input"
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
  busy: boolean;
  status: string;
  onCancel: () => void;
  onConfirm: () => void;
}

function textOf(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

export function ApprovalDialog({ approval, busy, status, onCancel, onConfirm }: ApprovalDialogProps) {
  if (!approval) return null;
  const args = approval.arguments ?? {};
  const workspaceId = textOf(args.workspace_id, "-");
  const relPath = textOf(args.rel_path, "-");
  const mode = textOf(args.mode, "create");
  const isVerifier =
    approval.tool_name === "verifier.run_script" ||
    approval.approval_kind === "verifier_run" ||
    args.approval_kind === "verifier_run";
  const isPatch = !isVerifier && (approval.tool_name === "research.patch_note" || mode === "patch");
  const content = textOf(args.content, "");
  const diff = textOf(args.diff_preview, "");
  const commandPreview = textOf(approval.command_preview ?? args.command_preview, "");
  const scriptPreview = textOf(approval.script_preview ?? args.script_preview, "");
  const runner = textOf(args.runner, "-");
  const timeoutSec = typeof args.timeout_sec === "number" ? args.timeout_sec : 15;

  return (
    <div className="savalet-sheet-layer">
      <div className="savalet-sheet-box" role="dialog" aria-modal="true" aria-labelledby="approval-title">
        <h2 id="approval-title" className="modal-title">
          {isVerifier
            ? "待确认的受控验证脚本执行（桌面沙箱）"
            : isPatch
              ? "待确认的受控笔记修订（Diff）"
              : "待确认的受控写入"}
        </h2>
        <p className="modal-text">
          {isVerifier
            ? "仅在桌面端白名单验证器中运行，已剥离所有密钥环境变量、禁止裸 Shell、超时自动终止。每次执行均需人工明确确认。"
            : isPatch
              ? "确认后，服务端会重新校验目标并自动创建 .savalet-bak 备份，再写入修订。"
              : "确认前不会写入文件。确认后服务端会重新检查路径、工作区与插件开关。"}
        </p>
        <dl className="modal-dl">
          <dt>工具</dt>
          <dd>{textOf(approval.tool_name, "local_notes.write")}</dd>
          <dt>工作区</dt>
          <dd>{workspaceId}</dd>
          {isVerifier ? (
            <>
              <dt>白名单验证器</dt>
              <dd>{runner}</dd>
              <dt>目标脚本</dt>
              <dd>{relPath}</dd>
              <dt>超时上限</dt>
              <dd>{timeoutSec}s</dd>
              {commandPreview ? (
                <>
                  <dt>执行命令</dt>
                  <dd>{commandPreview}</dd>
                </>
              ) : null}
            </>
          ) : (
            <>
              <dt>目标路径</dt>
              <dd>{relPath}</dd>
              <dt>写入模式</dt>
              <dd>{isPatch ? "精确替换（patch）" : mode === "append" ? "追加（append）" : "新建（create）"}</dd>
            </>
          )}
          {typeof args.reason === "string" && args.reason ? (
            <>
              <dt>{isVerifier ? "验证说明" : "修订原因"}</dt>
              <dd>{args.reason}</dd>
            </>
          ) : null}
        </dl>
        {isVerifier ? (
          <pre className="approval-preview" aria-label="验证脚本预览">
            <SyntaxCode lang={relPath === "-" ? runner : languageOf(relPath)} code={scriptPreview || commandPreview || "（无脚本预览）"} />
          </pre>
        ) : isPatch ? (
          <pre className="approval-preview approval-diff" aria-label="笔记修订差异">
            {diff ? diff.split("\n").map((line, index) => {
              const tone = line.startsWith("@@") || index < 2 ? "header"
                : line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : "context";
              return <span className={`approval-diff-${tone}`} key={index}>{line}{"\n"}</span>;
            }) : "差异预览不可用"}
          </pre>
        ) : (
          <pre className="approval-preview"><SyntaxCode lang={languageOf(relPath)} code={content || "（空内容）"} /></pre>
        )}
        <p className="modal-status" role="status">
          {status ||
            (isVerifier
              ? "在此确认后才会调用 /api/admin/verifier/confirm。"
              : "在此确认后才会调用 /api/admin/notes/confirm。")}
        </p>
        <div className="modal-actions">
          <button type="button" className="ghost-btn" onClick={onCancel} disabled={busy}>
            {isVerifier ? "取消（不执行）" : "取消（不落盘）"}
          </button>
          <button
            type="button"
            className="primary-btn"
            onClick={onConfirm}
            disabled={
              busy ||
              (isPatch && !diff) ||
              /APPROVAL_EXPIRED|APPROVAL_MISMATCH|TARGET_EXISTS|TARGET_CHANGED/.test(status)
            }
          >
            {busy
              ? isVerifier
                ? "正在验证…"
                : "正在写入…"
              : status
                ? "重试确认"
                : isVerifier
                  ? "确认运行验证"
                  : "确认写入"}
          </button>
        </div>
      </div>
    </div>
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
    writablePartitions.length,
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
    if (mode === "append_root" && !targetPartitionId) return;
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

  const innerContent = (
    <>
      <h2 id="ws-confirm-title" className={inline ? "korg-import-title" : "modal-title"}>
        确认让 Savalet 开始阅读此目录？
      </h2>
      <form onSubmit={submit} className={inline ? "import-form" : "import-form modal-card-form"}>
        <div className={inline ? "korg-import-body" : "modal-scroll-body"}>
            <p className="modal-text">
              点击确认前不会扫描或入库任何文件；确认后将自动执行增量扫描、RAG 知识库入库与文档画像归纳：
            </p>
            <dl className="modal-dl">
              <dt>所选目录</dt>
              <dd className="mono-path">{inspection.path}</dd>
              <dt>预计文件</dt>
              <dd>
                {inspection.estimated_files}
                {inspection.count_capped ? "+" : ""} 个非敏感可读文件
                {typeof inspection.total_bytes === "number" && inspection.total_bytes > 0
                  ? ` · 约 ${formatBytesLabel(inspection.total_bytes)}`
                  : ""}
              </dd>
              <dt>向量估算</dt>
              <dd>
                {inspection.embedding_mode === "remote" ? (
                  <>
                    约 {formatTokenCount(inspection.estimated_embed_tokens ?? 0)} tokens
                    {inspection.embedding_model ? `（当前模型：${inspection.embedding_model}）` : "（远程 Embedding API）"}
                  </>
                ) : (
                  "本机哈希向量模式（不消耗远程 Embedding API 额度）"
                )}
              </dd>
              <dt>顶层内容</dt>
              <dd>
                {inspection.top_entries.length > 0
                  ? inspection.top_entries.join("、")
                  : "（当前目录下暂无可读文件）"}
              </dd>
            </dl>
            {requiresLargeConfirm ? (
              <div className="import-cost-warn" role="alert">
                <div className="import-cost-warn-head">
                  <strong>
                    检测到较大文档 / 高向量消耗风险
                    {largeFilesCount > 0 ? `（共 ${largeFilesCount} 个大文档）` : ""}
                  </strong>
                  <span className="import-cost-warn-tag">额度保护提醒</span>
                </div>
                <p className="import-cost-warn-desc">
                  目录内包含较大文档或密集表格/数据文件，若全量调用远程 Embedding API，容易消耗大量额度并让大文档占满向量库。默认已为您勾选「跳过大文档向量化，保留全文词法检索」；如需对大文档也做向量化，请在下方主动切换并二次确认。
                </p>
                {largeFiles.length > 0 ? (
                  <ul className="import-large-list">
                    {largeFiles.slice(0, 8).map((item) => (
                      <li key={item.rel_path} className="import-large-row">
                        <span className="import-large-path" title={item.rel_path}>
                          {item.rel_path}
                        </span>
                        <span className="import-large-meta">
                          {formatBytesLabel(item.size_bytes)} · 约 {formatTokenCount(item.estimated_embed_tokens)} tok
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {largeFilesCount > 8 ? (
                  <p className="import-cost-warn-more">
                    仅展示体积最大的前 8 个文件，其余 {largeFilesCount - 8} 个大文档同样适用以下策略。
                  </p>
                ) : null}
              </div>
            ) : null}
            {inspection.will_actions.length > 0 ? (
              <ul className="modal-list">
                {inspection.will_actions.map((action, index) => (
                  <li key={index}>{action}</li>
                ))}
              </ul>
            ) : null}

            <fieldset className="import-mode-group" disabled={busy || inspection.already_registered}>
              <legend className="field-label">向量化与 API 额度保护策略</legend>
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
                  <strong>
                    跳过大文档向量化（推荐 · 省额度）
                  </strong>
                  <small>
                    常规文档启用语义向量 + 词法混合检索；超过 {thresholdMb} MB 的大文档自动仅建全文词法检索（单文件向量上限 48 段），既可检索又不刷爆 API 额度。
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
                  <strong>整个目录仅词法检索（零远程 Embedding 消耗）</strong>
                  <small>
                    不调用任何远程 Embedding API，仍完整建立 SQLite FTS5 全文倒排索引与原文阅读，适合归档资料、大表格集或海量日志。
                  </small>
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
                  <strong>全量开启向量化（包含大文档）</strong>
                  <small>
                    对目录内全部文档启用深度向量检索（单文件安全硬顶 200 段）；将消耗较多 Embedding API 额度，仅建议确需语义搜索大文档时启用。
                  </small>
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
                <span>
                  我已核对上述大文档清单，知晓全量向量化会消耗较多 Embedding API 额度，确认允许继续执行向量化。
                </span>
              </label>
            ) : null}

            <fieldset className="import-mode-group" disabled={busy || inspection.already_registered}>
              <legend className="field-label">接入方式（分区归属）</legend>
              <label className={mode === "new_partition" ? "import-mode-card import-mode-card-active" : "import-mode-card"}>
                <input
                  type="radio"
                  name="import-mode"
                  value="new_partition"
                  checked={mode === "new_partition"}
                  onChange={() => setMode("new_partition")}
                />
                <span>
                  <strong>作为新的顶级分区根目录</strong>
                  <small>新建独立知识库分区（独立权限作用域与目录画像），后续还可继续往此分区追加其他目录。</small>
                </span>
              </label>
              <label
                className={
                  mode === "append_root"
                    ? "import-mode-card import-mode-card-active"
                    : !canAppend
                      ? "import-mode-card import-mode-card-disabled"
                      : "import-mode-card"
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
                  <strong>添加到已有分区（合并入同一知识库）</strong>
                  <small>
                    {canAppend
                      ? "增量扫描并归入目标分区，与该分区原有目录共用 RAG 检索与统一文档画像。"
                      : "当前尚无已创建的个人分区，请先新建顶级分区。"}
                  </small>
                </span>
              </label>
            </fieldset>

            {mode === "new_partition" ? (
              <>
                <label className="field-label" htmlFor="confirm-ws-name">
                  顶级分区名称
                </label>
                <input
                  id="confirm-ws-name"
                  className="text-input"
                  type="text"
                  value={name}
                  disabled={busy || inspection.already_registered}
                  placeholder="例如：InfBlog、npm-safe"
                  onChange={(event) => setName(event.target.value)}
                />
                <label className="field-label" htmlFor="confirm-group-select">
                  归入分组（可选，纯展示分类，不影响知识库检索边界）
                </label>
                <select
                  id="confirm-group-select"
                  className="select-input"
                  value={groupId}
                  disabled={busy || inspection.already_registered}
                  onChange={(event) => setGroupId(event.target.value)}
                >
                  <option value="">暂不分组（未分组）</option>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </>
            ) : (
              <>
                <label className="field-label" htmlFor="confirm-target-partition">
                  选择要追加到的分区
                </label>
                <select
                  id="confirm-target-partition"
                  className="select-input"
                  value={targetPartitionId}
                  disabled={busy || inspection.already_registered}
                  onChange={(event) => setTargetPartitionId(event.target.value)}
                >
                  {writablePartitions.map((partition) => (
                    <option key={partition.id} value={partition.id}>
                      {partition.name}（已有 {partition.roots.length} 个目录 · {partition.scope}）
                    </option>
                  ))}
                </select>
                <label className="field-label" htmlFor="confirm-root-name">
                  该目录在分区内的备注名称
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
                {targetPartition ? (
                  <p className="muted-small">
                    确认后将增量扫描此目录并更新「{targetPartition.name}」的 RAG 索引与统一目录画像。
                  </p>
                ) : null}
              </>
            )}

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={allowWrite}
                disabled={busy || inspection.already_registered}
                onChange={(event) => setAllowWrite(event.target.checked)}
              />
              允许 Savalet 对此目录内的笔记发起新建或修订（默认只读，每次写盘均需你逐次确认）
            </label>
            {inspection.already_registered ? (
              <p className="error-text" role="alert">
                该目录已经挂载在知识库中，无需重复添加。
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
              取消（暂不读取）
            </button>
            <button
              type="submit"
              className="primary-btn"
              disabled={
                busy ||
                inspection.already_registered ||
                submitBlockedByAck ||
                (mode === "append_root" && !targetPartitionId)
              }
            >
              {busy
                ? "正在扫描入库与编译画像…"
                : submitBlockedByAck
                  ? "请先勾选上方大文档额度确认"
                  : mode === "append_root"
                    ? "确认追加目录并增量入库"
                    : "确认建为顶级分区并入库"}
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
