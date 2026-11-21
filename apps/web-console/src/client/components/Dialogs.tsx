/** 主人登录弹窗与受控写入确认弹窗。 */

import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { PendingApproval, WorkspaceInspectPayload } from "../lib/types.ts";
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
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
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
    <div className="modal-backdrop">
      <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="approval-title">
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

export interface WorkspaceConfirmDialogProps {
  inspection: WorkspaceInspectPayload | null;
  initialName?: string;
  initialAllowWrite?: boolean;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: (input: { root_path: string; name: string; allow_owner_write: boolean }) => void;
}

export function WorkspaceConfirmDialog({
  inspection,
  initialName,
  initialAllowWrite = false,
  busy,
  error,
  onCancel,
  onConfirm,
}: WorkspaceConfirmDialogProps) {
  const [name, setName] = useState("");
  const [allowWrite, setAllowWrite] = useState(false);

  useEffect(() => {
    if (!inspection) return;
    setName(initialName && initialName.trim().length > 0 ? initialName.trim() : inspection.suggested_name);
    setAllowWrite(initialAllowWrite);
  }, [inspection, initialName, initialAllowWrite]);

  if (!inspection) return null;

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (inspection.already_registered || busy) return;
    onConfirm({
      root_path: inspection.path,
      name: name.trim().length > 0 ? name.trim() : inspection.suggested_name,
      allow_owner_write: allowWrite,
    });
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="ws-confirm-title">
        <h2 id="ws-confirm-title" className="modal-title">
          确认让 Savalet 开始阅读此目录？
        </h2>
        <p className="modal-text">
          你选择了以下本机目录。点击确认前，Savalet 不会扫描或入库任何文件；确认后将自动执行知识库索引与画像构建：
        </p>
        <dl className="modal-dl">
          <dt>目录路径</dt>
          <dd>{inspection.path}</dd>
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
        <form onSubmit={submit}>
          <label className="field-label" htmlFor="confirm-ws-name">
            工作区显示名称
          </label>
          <input
            id="confirm-ws-name"
            className="text-input"
            type="text"
            value={name}
            disabled={busy || inspection.already_registered}
            onChange={(event) => setName(event.target.value)}
          />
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
              该目录已在工作区列表中，无需重复添加。
            </p>
          ) : null}
          {error ? (
            <p className="error-text" role="alert">
              {error}
            </p>
          ) : null}
          <div className="modal-actions">
            <button type="button" className="ghost-btn" onClick={onCancel} disabled={busy}>
              取消（暂不读取）
            </button>
            <button
              type="submit"
              className="primary-btn"
              disabled={busy || inspection.already_registered}
            >
              {busy ? "正在扫描入库与编译画像…" : "确认，开始阅读并入库"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
