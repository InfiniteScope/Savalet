/** 主人登录弹窗与受控写入确认弹窗。 */

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type {
  KnowledgeGroup,
  KnowledgePartitionInfo,
  PendingApproval,
  WorkspaceInspectPayload,
} from "../lib/types.ts";
import { KeyIcon } from "./icons.tsx";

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
  const content = textOf(args.content, "");

  return (
    <div className="savalet-sheet-layer">
      <div className="savalet-sheet-box" role="dialog" aria-modal="true" aria-labelledby="approval-title">
        <h2 id="approval-title" className="modal-title">
          待确认的受控写入
        </h2>
        <p className="modal-text">
          模型请求写入受控笔记。确认前不会落盘；确认后服务端仍会重新执行路径、工作区与插件开关校验。
        </p>
        <dl className="modal-dl">
          <dt>工具</dt>
          <dd>{textOf(approval.tool_name, "local_notes.write")}</dd>
          <dt>工作区</dt>
          <dd>{workspaceId}</dd>
          <dt>目标路径</dt>
          <dd>{relPath}</dd>
          <dt>写入模式</dt>
          <dd>{mode === "append" ? "追加（append）" : "新建（create）"}</dd>
        </dl>
        <pre className="approval-preview">{content.length > 0 ? content : "（空内容）"}</pre>
        <p className="modal-status" role="status">
          {status || "在此确认后才会调用 /api/admin/notes/confirm。"}
        </p>
        <div className="modal-actions">
          <button type="button" className="ghost-btn" onClick={onCancel} disabled={busy}>
            取消（不落盘）
          </button>
          <button type="button" className="primary-btn" onClick={onConfirm} disabled={busy}>
            {busy ? "正在写入…" : "确认写入"}
          </button>
        </div>
      </div>
    </div>
  );
}

export type DirectoryImportMode = "new_partition" | "append_root";

export interface DirectoryImportConfirmInput {
  mode: DirectoryImportMode;
  root_path: string;
  name: string;
  group_id: string | null;
  target_partition_id: string | null;
  allow_owner_write: boolean;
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

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (inspection.already_registered || busy) return;
    if (mode === "append_root" && !targetPartitionId) return;
    onConfirm({
      mode,
      root_path: inspection.path,
      name: name.trim().length > 0 ? name.trim() : inspection.suggested_name,
      group_id: mode === "new_partition" && groupId.length > 0 ? groupId : null,
      target_partition_id: mode === "append_root" ? targetPartitionId : null,
      allow_owner_write: allowWrite,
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
              </dd>
              <dt>顶层内容</dt>
              <dd>
                {inspection.top_entries.length > 0
                  ? inspection.top_entries.join("、")
                  : "（当前目录下暂无可读文件）"}
              </dd>
            </dl>
            {inspection.will_actions.length > 0 ? (
              <ul className="modal-list">
                {inspection.will_actions.map((action, index) => (
                  <li key={index}>{action}</li>
                ))}
              </ul>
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
              允许受控写笔记（每次写盘仍需人工逐次确认）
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
              disabled={busy || inspection.already_registered || (mode === "append_root" && !targetPartitionId)}
            >
              {busy
                ? "正在扫描入库与编译画像…"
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
