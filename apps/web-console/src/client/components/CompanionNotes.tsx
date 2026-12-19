import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError, confirmNote, fetchAdminPlugins, fetchWorkspaces, previewDesktopFile, scanWorkspace, updateDefaultNotesWorkspace,
} from "../lib/api.ts";
import { allowedNoteTitle, captureError, captureTargets, noteTitle, signalWorkbench } from "../lib/companion.ts";
import type { WorkspaceInfo } from "../lib/types.ts";
import { CheckIcon, FolderIcon, PlusIcon, RefreshIcon } from "./icons.tsx";

interface Draft {
  file?: File;
  title: string;
  text: string;
  warning?: boolean;
}
interface Receipt {
  workspace: string;
  name: string;
  needsScan: boolean;
}
interface Props {
  en: boolean;
  active: boolean;
  files: File[];
  next: () => void;
  pick: () => void;
  plugins: () => void;
}

function code(error: unknown) { return error instanceof ApiError ? error.code : ""; }

export function CompanionNotes({ en, active, files, next, pick, plugins }: Props) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [preview, setPreview] = useState<"idle" | "loading" | "failed">("idle");
  const [previewError, setPreviewError] = useState("");
  const [retry, setRetry] = useState(0);
  const [targets, setTargets] = useState<WorkspaceInfo[]>([]);
  const [targetId, setTargetId] = useState("");
  const [ready, setReady] = useState<"idle" | "loading" | "failed" | "ok" | "disabled">("idle");
  const [canCreate, setCanCreate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const seq = useRef(0);
  const file = files[0];

  const refresh = useCallback(async () => {
    const id = ++seq.current;
    setReady("loading");
    setError("");
    try {
      const [rows, status] = await Promise.all([fetchWorkspaces(), fetchAdminPlugins()]);
      if (id !== seq.current) return;
      const writable = captureTargets(rows);
      setTargets(writable);
      setCanCreate(!rows.some(row => row.is_default_notes || row.id === "ws_local_notes"));
      setTargetId(old => writable.some(row => row.id === old) ? old : writable[0]?.id ?? "");
      setReady(status.plugins.some(p => p.id === "local-notes" && p.enabled) ? "ok" : "disabled");
    } catch {
      if (id === seq.current) setReady("failed");
    }
  }, []);
  useEffect(() => {
    if (active) {
      void refresh();
      if (!file) editor.current?.focus();
    }
  }, [active, refresh]);

  useEffect(() => {
    if (!file || draft || ready !== "ok") return;
    const controller = new AbortController();
    setReceipt(null);
    setPreview("loading");
    setPreviewError("");
    void previewDesktopFile(file, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setDraft({ file, title: noteTitle(result.file_name), text: result.text, warning: !!result.warnings.length });
      setPreview("idle");
    }).catch(err => {
      if (controller.signal.aborted) return;
      setPreviewError(code(err));
      setPreview("failed");
    });
    return () => controller.abort();
  }, [file, ready, draft, retry]);

  async function createDefault() {
    if (busy || !canCreate) return;
    setBusy(true);
    setError("");
    try {
      const result = await updateDefaultNotesWorkspace({ reset: true, create_only: true });
      await refresh();
      setTargetId(result.workspace_id);
      signalWorkbench("knowledge");
    } catch (err) {
      setError(captureError(code(err), en));
    } finally { setBusy(false); }
  }

  function advance() {
    if (draft?.file || !draft && file) next();
    setDraft(null);
    setPreview("idle");
    setError("");
  }

  async function index(item: Receipt) {
    setBusy(true);
    try {
      const scan = await scanWorkspace(item.workspace);
      if (!scan.results.some(row => row.workspace_id === item.workspace)) throw new Error();
      setReceipt({ ...item, needsScan: false });
      signalWorkbench("knowledge");
    } catch {
      setReceipt({ ...item, needsScan: true });
    } finally { setBusy(false); }
  }

  const target = targets.find(row => row.id === targetId);
  const title = draft?.title.trim() ?? "";
  const valid = allowedNoteTitle(title);
  const tooLong = !!draft && new TextEncoder().encode(draft.text).length > 256 * 1024;
  const savable = !!draft?.text.trim() && !!target && valid && !tooLong && !busy && ready === "ok";
  async function save() {
    if (!draft || !savable || !target) return;
    setBusy(true);
    setError("");
    setReceipt(null);
    const path = title + ".md";
    try {
      await confirmNote({
        source: "companion", workspace_id: target.id, mode: "create", rel_path: path, content: draft.text,
      });
    } catch (err) {
      setError(captureError(code(err), en));
      setBusy(false);
      return;
    }
    advance();
    await index({ workspace: target.id, name: target.name + " / " + path, needsScan: true });
  }

  const resolving = !!file && !draft;
  const fallback = ready === "disabled" || ready === "failed" || resolving && preview === "failed";
  return (
    <div className="sv-note" hidden={!active} onKeyDown={e => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
        e.preventDefault();
        void save();
      }
    }}>
      <div className="sv-mini-row sv-note-target">
        <FolderIcon width={15} height={15} />
        {targets.length ? <select aria-label={en ? "Destination" : "保存位置"} value={targetId}
          onChange={e => { setTargetId(e.target.value); setError(""); }} disabled={busy}>
          {targets.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select> : <span>{ready === "ok" ? en ? "No writable library" : "暂无可写知识库" : en ? "Library" : "知识库"}</span>}
        <button type="button" className="sv-mini-tool" disabled={busy || ready === "loading"}
          title={en ? "Refresh destinations" : "刷新目录"} onClick={() => void refresh()}><RefreshIcon width={14} height={14} /></button>
        <button type="button" className="sv-mini-soft" disabled={busy} onClick={pick}><PlusIcon width={14} height={14} />
          {en ? "Files" : "选文件"}</button>
      </div>
      {receipt && <div className="sv-mini-feedback" role="status">
        <span>{receipt.needsScan ? en ? "Saved, indexing failed" : "已保存，索引未完成" : en ? "Indexed" : "已入库"} · {receipt.name}</span>
        {receipt.needsScan && <button type="button" disabled={busy} onClick={() => void index(receipt)}>
          {en ? "Retry indexing" : "重试索引"}</button>}
      </div>}
      {ready === "ok" && !targets.length && (
        <div className="sv-mini-feedback">
          {canCreate ? <button type="button" disabled={busy} onClick={() => void createDefault()}>
            {en ? "Create a local notes library" : "创建本地笔记库"}</button> :
            (en ? "Enable writing on a private, indexed folder in Savalet." : "请在知识库中为已索引的私人目录开启写入。")}
        </div>
      )}
      {fallback ? <div className="sv-mini-empty" role="alert">
        <strong>{file?.name}</strong>
        <p>{ready === "disabled" ? captureError("NOTES_DISABLED", en) : ready === "failed"
          ? en ? "Unable to load the library." : "无法读取知识库。" : captureError(previewError, en)}</p>
        <button className="sv-mini-soft" type="button" onClick={() => {
          if (ready === "disabled") plugins();
          else if (ready === "failed") void refresh();
          else setRetry(x => x + 1);
        }}>{ready === "disabled" ? en ? "Plugins" : "打开插件" : en ? "Retry" : "重试"}</button>
      </div> : resolving ? <div className="sv-mini-empty" role="status">
        <strong>{file.name}</strong><p>{en ? "Reading locally…" : "正在本机提取正文…"}</p>
      </div> : (
        <div className="sv-note-paper">
          <input type="text" placeholder={en ? "Note title" : "笔记标题"} aria-label={en ? "Note title" : "笔记标题"}
            disabled={busy} maxLength={100} value={draft?.title ?? ""} onChange={e => {
              setDraft({ text: draft?.text ?? "", ...draft, title: e.target.value }); setError(""); setReceipt(null);
            }} />
          <textarea ref={editor} disabled={busy} spellCheck={false}
            placeholder={en ? "Type here, or drop a document to review its text." : "写点什么，或把文件拖到这里预览正文。"}
            aria-label={en ? "Note text" : "笔记正文"} value={draft?.text ?? ""} onChange={e => {
              setDraft({ title: draft?.title ?? "", ...draft, text: e.target.value }); setError(""); setReceipt(null);
            }}/>
        </div>
      )}
      {(error || title && !valid || tooLong) && <p role="alert" className="sv-mini-error">
        {error || (tooLong ? captureError("CAPTURE_TEXT_TOO_LARGE", en) : en ? "Choose a valid filename." : "请使用有效的文件名。")}
      </p>}
      <div className="sv-note-tail sv-mini-row">
        <div className="sv-note-info">
          {draft?.file && <span title={draft.file.name}>{draft.warning ? en ? "Check extracted text" : "正文可能不完整，请核对" : en ? "Original kept" : "原文件保留"} · {draft.file.name}</span>}
          <span title={title + ".md"}>{title ? title + ".md" : en ? "New Markdown note" : "新建 Markdown 笔记"}</span>
        </div>
        {(file || draft) && <button type="button" className="sv-mini-soft" onClick={advance} disabled={busy}>
          {draft && !draft.file ? en ? "Clear" : "清空" : en ? "Skip" : "跳过"}</button>}
        <button type="button" className="sv-mini-primary" disabled={!savable} onClick={() => void save()}>
          <CheckIcon width={14} height={14} />{busy ? en ? "Saving…" : "处理中…" : en ? "Save & index" : "确认入库"}
        </button>
      </div>
    </div>
  );
}
