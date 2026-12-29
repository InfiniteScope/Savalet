import { useEffect, useRef, useState } from "react";
import type { DiscoveryPaper } from "@savalet/contracts";
import { discoveryFeedOnly, discoveryGroup } from "@savalet/contracts/discovery";
import type { WorkspaceInfo } from "../lib/types.ts";
import { ApiError, confirmNote, fetchCatalog, scanWorkspace, summarizeArticle } from "../lib/api.ts";
import { Markdown } from "./Markdown.tsx";
import { ArrowOutIcon, CloseIcon } from "./icons.tsx";

export function articleUrl(item: DiscoveryPaper) {
  return item.blog?.url ?? "https://arxiv.org/abs/" + encodeURIComponent(item.id);
}

function draft(item: DiscoveryPaper, body?: string) {
  const quote = (s: string) => s.replace(/\s+/g, " ").replace(/[\\`*_{}[\]()<>#!|]/g, c => "\\" + c);
  return ["# " + quote(item.title), [item.blog?.name ?? "arXiv", ...item.authors, item.published]
    .filter(Boolean).map(quote).join(" · "), articleUrl(item), item.blog?.discussion_url,
    item.translation && item.translation.title !== item.title && "> " + quote(item.translation.title), body ?? (item.summary && "> " + quote(item.summary))]
    .filter(Boolean).join("\n\n") + "\n";
}

export function DiscoveryNote({ item, en, workspaces, onClose, onIndexed }: {
  item: DiscoveryPaper; en: boolean; workspaces: WorkspaceInfo[];
  onClose: () => void; onIndexed: (path: string) => void;
}) {
  const t = (zh: string, english: string) => en ? english : zh;
  const dialog = useRef<HTMLDialogElement>(null);
  const [workspace, setWorkspace] = useState((workspaces.find(w => w.is_default_notes) ?? workspaces[0])?.id ?? "");
  const journal = item.blog && discoveryGroup(item.blog.source) === "zh-journals";
  const [path, setPath] = useState((journal ? "papers/" : item.blog ? "articles/" : "arxiv/") + item.id + ".md");
  const summary = item.blog && !discoveryFeedOnly(item.blog.source);
  const [content, setContent] = useState<string | null>(summary ? null : draft(item));
  const [preview, setPreview] = useState(false);
  const [partial, setPartial] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState("");
  const target = workspaces.find(w => w.id === workspace);
  const relative = path.trim().replace(/\\/g, "/");
  const valid = /[^/]+\.md$/i.test(relative) && !relative.split("/").some(s => !s || s === "." || s === ".." || /[:*?"<>|]/.test(s));

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    if (!summary) return;
    const controller = new AbortController();
    setError("");
    void summarizeArticle(item.id, en, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setPartial(result.partial);
      const notice = en ? "AI-generated summary" : "AI 生成的总结";
      const warning = en ? "Some content was truncated." : "部分内容已截断。";
      setContent(draft(item, "> " + notice + (result.partial ? " · " + warning : "") + "\n\n" + result.body));
    }).catch(err => {
      if (controller.signal.aborted) return;
      const code = err instanceof ApiError ? err.code : "";
      setError(code === "LLM_GATEWAY_NOT_CONFIGURED" ? t("请检查「模型与 RAG」中的摘要模型。", "Check the summary model in Models & RAG.")
        : code === "SUMMARY_BUSY" || code === "RATE_LIMITED" ? t("模型繁忙，请稍后重试。", "Busy. Try again shortly.")
        : t("无法生成总结，请检查原文访问和模型配置。", "Check article access and model settings.") + " " + code);
    });
    return () => controller.abort();
  }, [item, en, attempt, summary]);

  async function save() {
    if (busy || !target || !valid || !content?.trim()) return;
    setBusy(true);
    setError("");
    let file = saved;
    try {
      if (!file) {
        const result = await confirmNote({ workspace_id: workspace, rel_path: relative, mode: "create", content });
        file = result.rel_path || relative;
        setSaved(file);
      }
      if (target.frozen) return;
      await scanWorkspace(workspace);
      const { files } = await fetchCatalog({ workspace_id: workspace, path: file, limit: 10 });
      const record = files.find(f => f.workspace_id === workspace && f.rel_path === file);
      if (record?.index_state === "indexed") onIndexed(target.name + " / " + file);
      else setError(t("文件已保存，尚未确认入库。请检查工作区索引设置或重试。", "Saved. Check indexing settings or retry.") +
        (record ? " (" + record.index_state + ")" : ""));
    } catch (err) {
      setError(file && err instanceof ApiError && err.code === "WORKSPACE_FROZEN"
        ? t("文件已保存，目录已冻结，未索引。", "File saved. Folder frozen, indexing paused.")
        : file ? t("文件已保存，索引检查失败。重试不会重复写入。", "Saved. Retry indexing without rewriting.")
        : err instanceof ApiError && err.code === "TARGET_EXISTS" ? t("同名文件已存在，请更改文件名。", "File exists. Choose a new name.")
        : t("保存失败，请检查路径和写入权限。", "Check the path and write permissions.") + " " + String(err));
    } finally { setBusy(false); }
  }

  return <dialog className="discovery-note" ref={dialog} aria-labelledby="note-title"
    onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
    <div className="discover-bar">
      <h2 id="note-title">{summary ? t("AI 总结", "AI summary") : item.blog && !journal ? t("链接笔记", "Link note") : t("论文笔记", "Paper note")}</h2>
      <button className="v2-ghost-pill" disabled={busy} aria-label={t("关闭", "Close")} onClick={onClose}><CloseIcon width={16} height={16}/></button>
    </div>
    <a href={articleUrl(item)} target="_blank" rel="noopener noreferrer">{item.title} <ArrowOutIcon width={16} height={16}/></a>
    {content === null && !error && item.blog && <p role="status">{t("正在用已配置的模型总结公开正文…", "Summarizing the public article with your configured model…")}</p>}
    {content !== null && <div className="note-fields">
      {summary && <small>{partial ? t("部分内容已截断，请结合原文核对。", "Summary covers only part of the article.")
        : t("由模型生成，请核对原文。可直接编辑下方 Markdown。", "Verify against the original. Markdown is editable.")}</small>}
      <div className="discover-options">
        <button aria-pressed={!preview} onClick={() => setPreview(false)}>{t("编辑", "Edit")}</button>
        <button aria-pressed={preview} onClick={() => setPreview(true)}>{t("预览", "Preview")}</button>
      </div>
      {preview ? <div className="note-preview"><Markdown source={content}/></div>
        : <textarea aria-label="Markdown" spellCheck={false} value={content} readOnly={!!saved || busy} onChange={e => setContent(e.target.value)} />}
      {workspaces.length ? <div className="note-destination">
        <label>{t("工作区", "Workspace")}
          <select value={workspace} disabled={busy || !!saved} onChange={e => setWorkspace(e.target.value)}>
            {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}{w.frozen && t(" · 已冻结", " · Frozen")}</option>)}
          </select>
        </label>
        <label>{t("相对路径（含文件名）", "Relative path and filename")}
          <input value={path} maxLength={512} disabled={busy || !!saved} onChange={e => setPath(e.target.value)} />
        </label>
      </div> : <small>{t("如需入库，请启用本地笔记插件，并设置允许写入和索引的私人工作区。", "Enable Local Notes and a writable, indexed private workspace to save.")}</small>}
      {target?.frozen && <small role="status">{saved ? t("已保存文件，目录冻结中，未索引。", "File saved. Indexing paused while frozen.")
        : t("目录已冻结，只保存文件，暂不索引。", "Folder frozen. Saving the file will not index it.")}</small>}
      {!valid && <small>{t("请使用工作区内的相对路径，例如 阅读/笔记.md", "Use a relative path like reading/note.md")}</small>}
    </div>}
    {error && <p role="alert">{error}</p>}
    <footer className="discover-bar">
      <button className="v2-btn-pill" disabled={busy} onClick={onClose}>{saved ? t("关闭", "Close") : t("取消", "Cancel")}</button>
      {error && content === null && item.blog && <button className="v2-btn-pill primary" onClick={() => setAttempt(attempt + 1)}>{t("重新总结", "Retry")}</button>}
      {content !== null && target && !(saved && target.frozen) && <button className="v2-btn-pill primary" disabled={busy || !valid || !content?.trim()} onClick={() => void save()}>
        {busy ? t("处理中…", "Working…") : target.frozen ? t("仅保存文件", "Save only") : saved ? t("重试入库", "Retry indexing") : t("确认保存并入库", "Save and index")}
      </button>}
    </footer>
  </dialog>;
}
