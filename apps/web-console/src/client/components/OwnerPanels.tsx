/**
 * 主人态受控面板：工作区索引与局部用户画像。
 *
 * 这里只负责展示与发起请求；身份与权限始终由服务端校验，
 * 前端切换视图不会提升任何权限。
 */

import { useState } from "react";
import type { ProfileEntry, WorkspaceInfo } from "../lib/types.ts";
import { RefreshIcon } from "./icons.tsx";

export interface WorkspaceSectionProps {
  workspaces: WorkspaceInfo[];
  workspaceId: string;
  onWorkspaceChange: (workspaceId: string) => void;
  onScan: () => void;
  scanning: boolean;
  scanStatus: string;
  canManage: boolean;
}

export function WorkspaceSection({
  workspaces,
  workspaceId,
  onWorkspaceChange,
  onScan,
  scanning,
  scanStatus,
  canManage,
}: WorkspaceSectionProps) {
  return (
    <section className="panel-section">
      <div className="panel-head">
        <h3 className="panel-title">受控工作区</h3>
      </div>
      <p className="panel-hint">统一检索范围随工作区切换；根目录由服务端配置决定，前端不能提交路径。</p>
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
          <div className="scan-row">
            <button type="button" className="ghost-btn" onClick={onScan} disabled={scanning}>
              <RefreshIcon />
              {scanning ? "正在扫描…" : "刷新工作区索引"}
            </button>
          </div>
          {scanStatus ? <p className="muted-small" role="status">{scanStatus}</p> : null}
        </>
      )}
    </section>
  );
}

export interface ProfileSectionProps {
  entries: ProfileEntry[];
  loading: boolean;
  canManage: boolean;
  onRefresh: () => void;
  onReview: (entryId: string, action: "confirm" | "reject") => void;
  reviewingId: string | null;
  exportScope: string;
  onExportScopeChange: (scope: string) => void;
  includeDrafts: boolean;
  onIncludeDraftsChange: (include: boolean) => void;
  onExport: (format: "json" | "markdown") => void;
  exportPreview: { format: "json" | "markdown"; text: string } | null;
  exporting: boolean;
}

const STATUS_LABEL: Record<ProfileEntry["status"], string> = {
  active: "已生效",
  draft: "待审核",
  rejected: "已驳回",
};

function statusClass(status: ProfileEntry["status"]): string {
  if (status === "draft") return "tag tag-draft";
  if (status === "rejected") return "tag tag-rejected";
  return "tag tag-jade";
}

export function ProfileSection({
  entries,
  loading,
  canManage,
  onRefresh,
  onReview,
  reviewingId,
  exportScope,
  onExportScopeChange,
  includeDrafts,
  onIncludeDraftsChange,
  onExport,
  exportPreview,
  exporting,
}: ProfileSectionProps) {
  const [copied, setCopied] = useState(false);

  const copyPreview = async (): Promise<void> => {
    if (!exportPreview) return;
    try {
      await navigator.clipboard.writeText(exportPreview.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  const counts = {
    draft: entries.filter((entry) => entry.status === "draft").length,
    active: entries.filter((entry) => entry.status === "active").length,
    rejected: entries.filter((entry) => entry.status === "rejected").length,
  };

  return (
    <section className="panel-section">
      <div className="panel-head">
        <h3 className="panel-title">局部用户画像</h3>
        <button type="button" className="ghost-btn" onClick={onRefresh} disabled={!canManage || loading}>
          <RefreshIcon />
          {loading ? "读取中…" : "刷新"}
        </button>
      </div>
      <p className="panel-hint">
        隐式偏好先进入草稿，人工确认后才成为 active；公开访客永远读不到这里。
      </p>
      {!canManage ? (
        <p className="muted-small">需要主人身份才能查看、审核或导出画像。</p>
      ) : (
        <>
          <div className="evidence-footer">
            <span className="tag tag-draft">待审核 {counts.draft}</span>
            <span className="tag tag-jade">已生效 {counts.active}</span>
            <span className="tag">已驳回 {counts.rejected}</span>
          </div>
          <div>
            {entries.length === 0 ? (
              <p className="muted-small" role="status">
                {loading ? "正在读取画像…" : "暂无画像条目。"}
              </p>
            ) : (
              entries.map((entry) => (
                <article key={entry.entry_id} className="profile-card">
                  <div className="profile-meta">
                    <span className={statusClass(entry.status)}>{STATUS_LABEL[entry.status]}</span>
                    <span className="tag">{entry.scope}</span>
                    <span className="profile-key">
                      {entry.category}/{entry.key}
                    </span>
                  </div>
                  <p className="profile-value">{entry.value}</p>
                  {entry.evidence?.excerpt ? (
                    <p className="profile-excerpt">
                      来源会话 {entry.evidence.source_session_id ?? "-"}：{entry.evidence.excerpt}
                    </p>
                  ) : null}
                  {entry.status === "draft" ? (
                    <div className="profile-actions">
                      <button
                        type="button"
                        className="primary-btn"
                        disabled={reviewingId === entry.entry_id}
                        onClick={() => onReview(entry.entry_id, "confirm")}
                      >
                        确认
                      </button>
                      <button
                        type="button"
                        className="ghost-btn"
                        disabled={reviewingId === entry.entry_id}
                        onClick={() => onReview(entry.entry_id, "reject")}
                      >
                        驳回
                      </button>
                    </div>
                  ) : null}
                </article>
              ))
            )}
          </div>

          <div className="scan-row">
            <label className="field-label" htmlFor="export-scope">
              导出作用域
            </label>
          </div>
          <input
            id="export-scope"
            className="text-input"
            type="text"
            value={exportScope}
            placeholder="global, ws:notes（留空使用全部允许范围）"
            onChange={(event) => onExportScopeChange(event.target.value)}
          />
          <div className="scan-row">
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={includeDrafts}
                onChange={(event) => onIncludeDraftsChange(event.target.checked)}
              />
              含草稿
            </label>
            <button type="button" className="ghost-btn" onClick={() => onExport("json")} disabled={exporting}>
              预览 JSON
            </button>
            <button type="button" className="ghost-btn" onClick={() => onExport("markdown")} disabled={exporting}>
              预览 Markdown
            </button>
          </div>
          {exportPreview ? (
            <>
              <pre className="export-preview">{exportPreview.text}</pre>
              <div className="scan-row">
                <button type="button" className="ghost-btn" onClick={copyPreview}>
                  {copied ? "已复制" : "复制导出内容"}
                </button>
                <span className="muted-small">{exportPreview.format === "json" ? "JSON" : "Markdown"} 预览</span>
              </div>
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
