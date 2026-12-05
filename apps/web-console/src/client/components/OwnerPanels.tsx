/**
 * 主人态受控面板：工作区索引与局部用户画像。
 *
 * 这里只负责展示与发起请求；身份与权限始终由服务端校验，
 * 前端切换视图不会提升任何权限。本机目录的选择、注册与移除入口
 * 只在 `local` 部署模式且主人已鉴权时出现。
 */

import { useState } from "react";
import type { AuthMode, FolderPickResult, WorkspaceInfo } from "../lib/types.ts";
import { PlusIcon, RefreshIcon } from "./icons.tsx";

export { ProfileSection, ProfileView, type ProfileSectionProps } from "./ProfileView.tsx";

export interface WorkspaceAddInput {
  root_path: string;
  name: string;
  allow_owner_write: boolean;
}

export interface WorkspaceAddResult {
  scanned_files?: number;
  changes_count?: number;
}

export interface WorkspaceSectionProps {
  workspaces: WorkspaceInfo[];
  workspaceId: string;
  onWorkspaceChange: (workspaceId: string) => void;
  onScan: () => void;
  scanning: boolean;
  scanStatus: string;
  canManage: boolean;
  deploymentMode: AuthMode;
  onPickFolder: () => Promise<FolderPickResult>;
  onRequestConfirmWorkspace: (input: {
    root_path: string;
    name?: string;
    allow_owner_write?: boolean;
  }) => Promise<void>;
  onRemoveWorkspace: (workspaceId: string) => Promise<void>;
  onScanWorkspace: (workspaceId: string) => Promise<void>;
}

const PROTECTED_WORKSPACE_IDS = new Set(["ws_blog_public"]);

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

function basename(path: string): string {
  const segments = path.split(/[\\/]/).filter((segment) => segment.length > 0);
  return segments.length > 0 ? (segments[segments.length - 1] ?? "") : "";
}

function isProtectedWorkspace(workspace: WorkspaceInfo): boolean {
  return (
    PROTECTED_WORKSPACE_IDS.has(workspace.id) ||
    workspace.visibility === "blog-public" ||
    workspace.id.startsWith("ws_blog")
  );
}

export function WorkspaceSection({
  workspaces,
  workspaceId,
  onWorkspaceChange,
  onScan,
  scanning,
  scanStatus,
  canManage,
  deploymentMode,
  onPickFolder,
  onRequestConfirmWorkspace,
  onRemoveWorkspace,
  onScanWorkspace,
}: WorkspaceSectionProps) {
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [allowOwnerWrite, setAllowOwnerWrite] = useState(false);
  const [picking, setPicking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addStatus, setAddStatus] = useState("");
  const [addError, setAddError] = useState("");
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [cardStatus, setCardStatus] = useState<Record<string, string>>({});

  const localMode = deploymentMode === "local";

  const pickFolder = async (): Promise<void> => {
    setPicking(true);
    setAddError("");
    setAddStatus("");
    try {
      const picked = await onPickFolder();
      if (picked.path.length === 0) {
        if (picked.cancelled) {
          setAddStatus("已取消选择。");
        } else {
          setAddError(
            picked.message.length > 0
              ? `${picked.message}；可直接粘贴本机路径。`
              : "当前环境无法打开文件夹选择器，可直接粘贴本机路径。",
          );
        }
        return;
      }
      setPath(picked.path);
      const suggested = name.trim().length > 0 ? name.trim() : picked.name || basename(picked.path);
      if (name.trim().length === 0 && suggested) setName(suggested);
      setAddStatus("正在预览所选目录，请确认是否允许 Savalet 开始阅读…");
      await onRequestConfirmWorkspace({
        root_path: picked.path,
        name: suggested,
        allow_owner_write: allowOwnerWrite,
      });
      setAddStatus("");
    } catch (error) {
      setAddError(messageOf(error, "无法打开本机文件夹选择器或读取所选目录，可直接粘贴路径。"));
    } finally {
      setPicking(false);
    }
  };

  const submitAdd = async (): Promise<void> => {
    const rootPath = path.trim();
    if (rootPath.length === 0) {
      setAddError("请先选择或输入本机文件夹路径。");
      return;
    }
    const displayName = name.trim().length > 0 ? name.trim() : basename(rootPath) || rootPath;
    setAdding(true);
    setAddError("");
    setAddStatus("正在检查目录并生成确认预览…");
    try {
      await onRequestConfirmWorkspace({
        root_path: rootPath,
        name: displayName,
        allow_owner_write: allowOwnerWrite,
      });
      setAddStatus("");
    } catch (error) {
      setAddError(messageOf(error, "无法检查该目录，请确认路径存在且不是磁盘根或家目录"));
      setAddStatus("");
    } finally {
      setAdding(false);
    }
  };

  const removeWorkspace = async (workspace: WorkspaceInfo): Promise<void> => {
    if (isProtectedWorkspace(workspace)) {
      setAddError("公开博客工作区受保护，不能从前端移除。");
      setConfirmingId(null);
      return;
    }
    setRemovingId(workspace.id);
    setAddError("");
    try {
      await onRemoveWorkspace(workspace.id);
      setConfirmingId(null);
      setCardStatus((current) => ({ ...current, [workspace.id]: "已移除" }));
    } catch (error) {
      setAddError(messageOf(error, `移除工作区 ${workspace.name} 失败`));
    } finally {
      setRemovingId(null);
    }
  };

  const scanOne = async (workspace: WorkspaceInfo): Promise<void> => {
    setCardStatus((current) => ({ ...current, [workspace.id]: "正在扫描…" }));
    try {
      await onScanWorkspace(workspace.id);
      setCardStatus((current) => ({ ...current, [workspace.id]: "扫描已提交" }));
    } catch (error) {
      setCardStatus((current) => ({
        ...current,
        [workspace.id]: messageOf(error, "扫描失败"),
      }));
    }
  };

  return (
    <section className="panel-section">
      <div className="panel-head">
        <h3 className="panel-title">受控工作区</h3>
        <button type="button" className="ghost-btn" onClick={onScan} disabled={!canManage || scanning}>
          <RefreshIcon />
          {scanning ? "扫描中…" : "刷新索引"}
        </button>
      </div>
      <p className="panel-hint">
        统一检索范围随工作区切换；路径规范化和工作区边界由服务端与 Rust 安全核校验。
      </p>
      {!canManage ? (
        <p className="muted-small">需要主人身份才能查看工作区列表。</p>
      ) : (
        <>
          <label className="field-label" htmlFor="workspace-select">
            当前工作区
          </label>
          <select
            id="workspace-select"
            className="select-input"
            value={workspaceId}
            onChange={(event) => onWorkspaceChange(event.target.value)}
          >
            <option value="">全部允许范围</option>
            {workspaces.map((workspace) => (
              <option key={workspace.id} value={workspace.id}>
                {workspace.name}（{workspace.id} · {workspace.visibility}）
              </option>
            ))}
          </select>
          {scanStatus ? (
            <p className="muted-small" role="status">
              {scanStatus}
            </p>
          ) : null}

          {localMode ? (
            <div className="workspace-add">
              <div className="panel-head">
                <h4 className="panel-title">添加本机目录</h4>
              </div>
              <p className="panel-hint">
                只登记你明确选择的目录；服务端会再次校验路径边界、敏感文件与软链接。
              </p>
              <div className="scan-row">
                <button type="button" className="ghost-btn" onClick={() => void pickFolder()} disabled={picking || adding}>
                  {picking ? "正在打开…" : "选择本机文件夹"}
                </button>
              </div>
              <label className="field-label" htmlFor="workspace-path">
                本机文件夹路径
              </label>
              <input
                id="workspace-path"
                className="text-input"
                type="text"
                value={path}
                placeholder="例如 D:\\Notes 或 /Users/you/notes"
                onChange={(event) => setPath(event.target.value)}
              />
              <label className="field-label" htmlFor="workspace-name">
                显示名称
              </label>
              <input
                id="workspace-name"
                className="text-input"
                type="text"
                value={name}
                placeholder="留空则使用文件夹名"
                onChange={(event) => setName(event.target.value)}
              />
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={allowOwnerWrite}
                  onChange={(event) => setAllowOwnerWrite(event.target.checked)}
                />
                允许受控写笔记（每次写入仍需人工确认）
              </label>
              <div className="scan-row">
                <button
                  type="button"
                  className="primary-btn"
                  onClick={() => void submitAdd()}
                  disabled={adding || path.trim().length === 0}
                >
                  <PlusIcon />
                  {adding ? "正在读取目录预览…" : "预览并确认添加"}
                </button>
              </div>
              {addStatus ? (
                <p className="muted-small" role="status">
                  {addStatus}
                </p>
              ) : null}
              {addError ? <p className="answer-error">{addError}</p> : null}
            </div>
          ) : (
            <p className="workspace-mode-hint">
              服务器版不提供本机目录选择与移除；工作区由服务端配置维护，WebUI 仅展示受控只读清单。
            </p>
          )}

          <div className="workspace-cards">
            {workspaces.length === 0 ? (
              <p className="muted-small">暂无已注册工作区。</p>
            ) : (
              workspaces.map((workspace) => {
                const protectedWorkspace = isProtectedWorkspace(workspace);
                const confirming = confirmingId === workspace.id;
                const removing = removingId === workspace.id;
                return (
                  <article className="workspace-card" key={workspace.id}>
                    <div className="workspace-card-top">
                      <div>
                        <h4 className="workspace-card-name">{workspace.name}</h4>
                        <p className="workspace-card-id">{workspace.id}</p>
                      </div>
                      <div className="workspace-card-tags">
                        <span className="tag">{workspace.visibility}</span>
                        <span className={workspace.allow_owner_write ? "tag tag-jade" : "tag"}>
                          {workspace.allow_owner_write ? "允许受控写笔记" : "只读"}
                        </span>
                        {protectedWorkspace ? <span className="tag tag-draft">受保护</span> : null}
                      </div>
                    </div>
                    {workspace.root_path ? (
                      <p className="workspace-card-path" title={workspace.root_path}>
                        {workspace.root_path}
                      </p>
                    ) : null}
                    <div className="scan-row">
                      <button
                        type="button"
                        className="ghost-btn"
                        onClick={() => void scanOne(workspace)}
                        disabled={scanning}
                      >
                        <RefreshIcon />
                        单独扫描
                      </button>
                      {localMode && !protectedWorkspace ? (
                        confirming ? (
                          <>
                            <button
                              type="button"
                              className="danger-btn"
                              onClick={() => void removeWorkspace(workspace)}
                              disabled={removing}
                            >
                              {removing ? "正在移除…" : "确认移除"}
                            </button>
                            <button
                              type="button"
                              className="ghost-btn"
                              onClick={() => setConfirmingId(null)}
                              disabled={removing}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="ghost-btn"
                            onClick={() => setConfirmingId(workspace.id)}
                          >
                            移除
                          </button>
                        )
                      ) : null}
                    </div>
                    {confirming ? (
                      <p className="workspace-confirm">移除后该目录的文件会从索引中删除，但不会删除磁盘文件。</p>
                    ) : null}
                    {cardStatus[workspace.id] ? (
                      <p className="muted-small" role="status">
                        {cardStatus[workspace.id]}
                      </p>
                    ) : null}
                  </article>
                );
              })
            )}
          </div>
        </>
      )}
    </section>
  );
}
