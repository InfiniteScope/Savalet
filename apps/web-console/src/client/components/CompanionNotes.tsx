import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ApiError, confirmNote, fetchAdminPlugins, fetchWorkspaces, previewDesktopFile, scanWorkspace, updateDefaultNotesWorkspace,
} from "../lib/api.ts";
import type { CaptureItem } from "../lib/companion.ts";
import { allowedNoteTitle, captureError, captureTargets, noteTitle, signalWorkbench, suggestedNoteTitle } from "../lib/companion.ts";
import type { WorkspaceInfo } from "../lib/types.ts";
import { fileDisplayPath } from "../lib/library-list.ts";
import { usePathActions } from "./PathActions.tsx";
import { CheckIcon, CopyIcon, FolderIcon, PlusIcon, RefreshIcon } from "./icons.tsx";

interface Draft {
  file?: CaptureItem;
  edited?: boolean;
  title: string;
  text: string;
  warning?: boolean;
}
interface Receipt {
  workspace: string;
  path: string;
  name: string;
  needsScan: boolean;
  frozen?: boolean;
}
interface Props {
  en: boolean;
  active: boolean;
  mod: string;
  files: CaptureItem[];
  next: () => void;
  pick: () => void;
  plugins: () => void;
}

function code(error: unknown) { return error instanceof ApiError ? error.code : ""; }
function accessFailure(error: unknown) {
  if (code(error) === "NOTES_DISABLED") return "disabled";
  if (!(error instanceof ApiError) || error.status === 401 || error.status === 403 || error.status >= 500) return "failed";
}

export function CompanionNotes({ en, active, mod, files, next, pick, plugins }: Props) {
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
  const paths = usePathActions(en);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const [copy, setCopy] = useState<"copied" | "manual">();
  const titleInput = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const seq = useRef(0);
  const file = files[0];
  const blocked = ready === "disabled" || ready === "failed";

  const block = useCallback((reason: "disabled" | "failed") => {
    setReady(reason);
    setTargets([]);
    setCanCreate(false);
    // Retain only the selected ID for a retry. Never silently choose another folder.
  }, []);

  const refresh = useCallback(async () => {
    const id = ++seq.current;
    setReady("loading");
    setTargets([]);
    setError("");
    try {
      const [rows, status] = await Promise.all([fetchWorkspaces(true), fetchAdminPlugins()]);
      if (id !== seq.current) return;
      if (!status.plugins.some(p => p.id === "local-notes" && p.enabled)) return block("disabled");
      const writable = captureTargets(rows);
      setTargets(writable);
      setCanCreate(!rows.some(row => row.is_default_notes || row.id === "ws_local_notes"));
      // A lost write grant must not move the draft into another library.
      setTargetId(old => old || writable[0]?.id || "");
      setReady("ok");
    } catch {
      if (id === seq.current) block("failed");
    }
  }, [block]);
  useLayoutEffect(() => {
    setDiscarding(false);
    if (active) {
      void refresh();
      if (!file) editor.current?.focus();
    } else setReady("idle");
    return () => { seq.current++; };
  }, [active, refresh]);

  useEffect(() => { setCopy(undefined); }, [active, ready, draft]);

  useEffect(() => {
    if (!active || !file || draft || ready !== "ok") return;
    setPreviewError("");
    if ("kind" in file) {
      setDraft({ file, title: file.name, text: file.content });
      setPreview("idle");
      return;
    }
    const controller = new AbortController();
    setPreview("loading");
    void previewDesktopFile(file, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setDraft({ file, title: noteTitle(result.file_name), text: result.text, warning: !!result.warnings.length });
      setPreview("idle");
    }).catch(err => {
      if (controller.signal.aborted) return;
      const failure = accessFailure(err);
      if (failure) return block(failure);
      setPreviewError(code(err));
      setPreview("failed");
    });
    return () => controller.abort();
  }, [active, file, ready, draft, retry, block]);

  async function createDefault() {
    if (!active || ready !== "ok" || busy || !canCreate) return;
    setBusy(true);
    setError("");
    try {
      const result = await updateDefaultNotesWorkspace({ reset: true, create_only: true });
      await refresh();
      setTargetId(result.workspace_id);
      signalWorkbench("knowledge");
    } catch (err) {
      const failure = accessFailure(err);
      if (failure) return block(failure);
      setError(captureError(code(err), en));
    } finally { setBusy(false); }
  }

  function advance() {
    setDiscarding(false);
    if (draft?.file || !draft && file) next();
    setDraft(null);
    setPreview("idle");
    setError("");
  }

  function edit(field: "title" | "text", value: string) {
    const nextDraft = { title: "", text: "", ...draft, [field]: value, edited: true };
    // A completely erased free-form note no longer blocks the import queue.
    // An attached file stays in the editor even when the user erases all text.
    setDraft(nextDraft.file || nextDraft.title || nextDraft.text ? nextDraft : null);
    setError("");
    setReceipt(null);
    setDiscarding(false);
  }

  async function copyDraft() {
    const field = draft?.text ? editor.current : titleInput.current;
    if (!field?.value) return;
    const content = field.value;
    try {
      await navigator.clipboard.writeText(content);
      if (field.isConnected && field.value === content && field.readOnly) setCopy("copied");
    } catch {
      if (!field.isConnected || field.value !== content || !field.readOnly) return;
      field.focus();
      field.select();
      setCopy("manual");
    }
  }

  async function index(item: Receipt) {
    setBusy(true);
    try {
      const scan = await scanWorkspace(item.workspace);
      if (!scan.results.some(row => row.workspace_id === item.workspace)) throw new Error();
      setReceipt({ ...item, needsScan: false });
      signalWorkbench("knowledge");
    } catch (err) {
      const frozen = code(err) === "WORKSPACE_FROZEN";
      setReceipt({ ...item, needsScan: !frozen, frozen });
    } finally { setBusy(false); }
  }

  const target = targets.find(row => row.id === targetId);
  const hint = draft && !draft.file && !draft.title.trim() ? suggestedNoteTitle(draft.text) : "";
  const title = draft?.title.trim().replace(/\.md$/i, "") || hint;
  const reply = draft?.file && "kind" in draft.file;
  const fileName = draft?.file && !reply ? draft.file.name : "";
  const waiting = files.length - (draft?.file ? 1 : 0);
  const valid = allowedNoteTitle(title);
  const destination = valid && target ? fileDisplayPath(target.root_path, title + ".md") : "";
  const tooLong = !!draft && new TextEncoder().encode(draft.text).length > 256 * 1024;
  const savable = active && !!draft?.text.trim() && !!target && valid && !tooLong && !busy && ready === "ok";
  async function save() {
    if (!draft || !savable || !target) return;
    setBusy(true);
    setDiscarding(false);
    setError("");
    setReceipt(null);
    let path = title + ".md";
    try {
      const saved = await confirmNote({
        source: "companion", workspace_id: target.id, mode: "create", rel_path: path, content: draft.text,
      });
      path = saved.rel_path ?? path;
    } catch (err) {
      setBusy(false);
      const failure = accessFailure(err);
      if (failure) {
        if (failure === "failed") setError(en ? "Save not confirmed. Check the folder before retrying." : "无法确认保存结果，请核对目录后再试。");
        return block(failure);
      }
      setError(captureError(code(err), en));
      if (code(err) === "TARGET_EXISTS") requestAnimationFrame(() => {
        titleInput.current?.focus();
        titleInput.current?.select();
      });
      return;
    }
    advance();
    const location = { workspace: target.id, path: fileDisplayPath(target.root_path, path), name: target.name + " / " + path };
    if (target.frozen) {
      setReceipt({ ...location, needsScan: false, frozen: true });
      setBusy(false);
      return;
    }
    await index({ ...location, needsScan: true });
  }

  const resolving = !!file && !draft;
  const fallback = blocked && !draft || resolving && preview === "failed";
  const copyLabel = draft?.text ? en ? "Copy text" : "复制正文" : en ? "Copy title" : "复制标题";
  return (
    <div className="sv-note" hidden={!active} onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" && discarding) {
        e.preventDefault();
        setDiscarding(false);
        editor.current?.focus();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !discarding) {
        e.preventDefault();
        void save();
      }
    }}>
      {active && ready === "ok" && paths.menu}
      <div className="sv-mini-row sv-note-target">
        <FolderIcon width={15} height={15} />
        {targets.length ? <select {...(target?.root_path && paths.bind(target.root_path))} aria-label={en ? "Destination" : "保存位置"} value={targetId}
          onChange={e => { setTargetId(e.target.value); setError(""); }} disabled={busy}>
          {!target && <option value={targetId} disabled>{en ? "Choose a new destination" : "原目录不可用，重新选择"}</option>}
          {targets.map(row => <option key={row.id} value={row.id}>{row.name}{row.frozen && (en ? " · Frozen" : " · 已冻结")}</option>)}
        </select> : <span>{ready === "ok" ? en ? "No writable library" : "暂无可写知识库" : en ? "Library" : "知识库"}</span>}
        <button type="button" className="sv-mini-tool" disabled={busy || ready === "loading"}
          title={en ? "Refresh destinations" : "刷新目录"} onClick={() => void refresh()}><RefreshIcon width={14} height={14} /></button>
        <button type="button" className="sv-mini-soft" title={mod + "O"} aria-keyshortcuts="Control+o Meta+o" disabled={busy} onClick={pick}><PlusIcon width={14} height={14} />
          {en ? "Files" : "选文件"}</button>
      </div>
      {draft && waiting > 0 && <div className="sv-mini-queue" role="status">
        {en ? waiting + " waiting · Finish this note first" : "另有 " + waiting + " 份待处理，先保存或跳过当前笔记"}
      </div>}
      {ready === "ok" && receipt && targets.some(row => row.id === receipt.workspace) && <div className="sv-mini-feedback" role="status" tabIndex={0} {...paths.bind(receipt.path)}>
        <span>{receipt.frozen ? (en ? "Saved only · Frozen" : "已保存，目录冻结中")
          : receipt.needsScan ? en ? "Saved, indexing failed" : "已保存，索引未完成" : en ? "Indexed" : "已入库"} · {receipt.name}</span>
        <button type="button" className="sv-mini-tool" title={en ? "Copy path" : "复制路径"}
          aria-label={en ? "Copy path" : "复制路径"} onClick={() => void paths.copy(receipt.path)}><CopyIcon width={14} height={14}/></button>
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
      {blocked && draft && <div className="sv-note-blocked">
        <span role="status">{ready === "disabled" ? (en ? "Writing is off. Draft kept in this window." : "写入插件已停用，草稿仅留在本窗口。")
          : (en ? "Library unavailable. Draft kept in this window." : "无法读取知识库，草稿仅留在本窗口。")}</span>
        {!!(draft.text || draft.title) && <button type="button" aria-label={copyLabel} title={copyLabel} onClick={() => void copyDraft()}>
          {copy === "copied" ? <CheckIcon width={15} height={15}/> : <CopyIcon width={15} height={15}/>}
        </button>}
        <button type="button" onClick={ready === "disabled" ? plugins : () => void refresh()}>
          {ready === "disabled" ? en ? "Plugins" : "打开插件" : en ? "Retry" : "重试"}
        </button>
      </div>}
      {blocked && copy && <div className="sv-mini-queue" role="status">
        {copy === "copied" ? en ? "Copied" : "已复制"
          : en ? "Selected. Press " + mod + "C to copy." : "内容已选中，按 " + mod + "C 复制。"}
      </div>}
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
          <input ref={titleInput} type="text" placeholder={hint || (en ? "Note title" : "笔记标题")} aria-label={en ? "Note title" : "笔记标题"}
            disabled={busy} readOnly={blocked} maxLength={100} value={draft?.title ?? ""} onChange={e => edit("title", e.target.value)} />
          <textarea ref={editor} disabled={busy} readOnly={blocked} spellCheck={false}
            placeholder={en ? "Type here, or drop a document to review its text." : "写点什么，或把文件拖到这里预览正文。"}
            aria-label={en ? "Note text" : "笔记正文"} value={draft?.text ?? ""} onChange={e => edit("text", e.target.value)}/>
        </div>
      )}
      {(error || title && !valid || tooLong) && <p role="alert" className="sv-mini-error">
        {error || (tooLong ? captureError("CAPTURE_TEXT_TOO_LARGE", en) : en ? "Choose a valid filename." : "请使用有效的文件名。")}
      </p>}
      {discarding ? <div className="sv-note-tail sv-mini-row" role="group" aria-label={en ? "Discard changes?" : "放弃修改？"}>
        <span>{en ? "Discard unsaved edits?" : "放弃未保存的内容？"}</span>
        <button type="button" className="sv-mini-soft" onClick={() => { setDiscarding(false); editor.current?.focus(); }}>
          {en ? "Keep editing" : "继续编辑"}</button>
        <button type="button" className="sv-mini-discard" onClick={advance}>{en ? "Discard" : "放弃"}</button>
      </div> : <div className="sv-note-tail sv-mini-row">
        <div className="sv-note-info">
          {reply && <span>{en ? "From quick chat" : "来自快问"}</span>}
          {fileName && <span title={fileName}>
            {draft?.warning ? en ? "Check extracted text" : "正文可能不完整，请核对" : en ? "Original kept" : "原文件保留"}
            {fileName !== title + ".md" && " · " + fileName}
          </span>}
          <span {...(destination && paths.bind(destination))} tabIndex={destination ? 0 : undefined}>{title ? title + ".md" : en ? "New Markdown note" : "新建 Markdown 笔记"}</span>
        </div>
        {(file || draft) && <button type="button" className="sv-mini-soft" onClick={() => {
          if (draft?.edited && (draft.text || draft.title || draft.file)) setDiscarding(true);
          else advance();
        }} disabled={busy}>
          {draft && !draft.file ? en ? "Clear" : "清空" : en ? "Skip" : "跳过"}</button>}
        <button type="button" className="sv-mini-primary" title={mod + "Enter"} aria-keyshortcuts="Control+Enter Meta+Enter" disabled={!savable} onClick={() => void save()}>
          <CheckIcon width={14} height={14} />{busy ? en ? "Saving…" : "处理中…" : target?.frozen ? (en ? "Save only" : "仅保存文件") : en ? "Save & index" : "确认入库"}
        </button>
      </div>}
    </div>
  );
}
