import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, readPdfPage } from "../lib/api.ts";
import type { AttachWorkspacePdf, ChatInteractionMode, ModelRegistrySnapshot, PdfPage, PdfParagraph, PdfSelection, PdfSource } from "../lib/types.ts";

export function pdfRecipient(registry: ModelRegistrySnapshot | null, mode: ChatInteractionMode) {
  if (!registry) return;
  const r = registry.routing;
  const id = !r.smart_routing_enabled ? r.default_model_id ?? r.main_model_id ?? r.fast_model_id
    : mode === "work" ? r.main_model_id ?? r.fast_model_id : r.fast_model_id ?? r.main_model_id;
  const target = registry.llm_models.find(model => model.id === id && model.verified && model.capabilities.vision);
  if (target) return { model: target.model_id, base_url: target.base_url, protocol: target.protocol };
}

interface Props {
  source: PdfSource;
  en: boolean;
  label: string;
  target?: PdfSelection["vision"];
  selection?: PdfSelection;
  onPick?: (selection?: PdfSelection) => void;
  onAttach?: AttachWorkspacePdf;
}

export function PdfButton(props: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="sv-pdf-open" title={props.source.file_name}
      onClick={() => setOpen(true)}>{props.label}</button>
    {open && createPortal(<PdfReader {...props} close={() => setOpen(false)}/>, document.body)}
  </>;
}

function PdfReader({ source, en, target, onPick, onAttach, selection, close }: Props & { close: () => void }) {
  const tr = (zh: string, english: string) => en ? english : zh;
  const dialog = useRef<HTMLDialogElement>(null);
  const [request, setRequest] = useState<{ location: PdfSource; ocr?: boolean; mark?: PdfParagraph }>(
    { location: source, ocr: !!selection?.ocr });
  const [view, setView] = useState<PdfPage>();
  const [focus, setFocus] = useState<PdfParagraph>();
  const [error, setError] = useState("");
  const [attaching, setAttaching] = useState(false);
  const [attachError, setAttachError] = useState("");
  const [zoom, setZoom] = useState(false);
  const [figure, setFigure] = useState(source.figure ?? "");
  const [page, setPage] = useState(String(source.page ?? 1));
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    readPdfPage(request.location, controller.signal, !!request.ocr).then(result => {
      if (controller.signal.aborted) return;
      setView(result);
      setPage(String(result.page));
      setFocus(request.mark ?? result.caption);
    }, reason => {
      if (!controller.signal.aborted) setError(reason instanceof ApiError ? reason.code : "FAILED");
    });
    return () => controller.abort();
  }, [request]);

  const open = (next: typeof request) => {
    if (attaching) return;
    setAttachError("");
    setView(undefined);
    setError("");
    setZoom(false);
    setRequest(next);
  };
  const go = (value: number, mark?: PdfParagraph) =>
    open({ location: { ...source, page: value, line: undefined, figure: undefined }, mark });
  const find = (value: string) => {
    const number = value.trim().replace(/^(?:图|fig(?:ure)?\.?)\s*/i, "");
    if (!number) return;
    setFigure(number);
    open({ location: { ...source, page: undefined, line: undefined, figure: number } });
  };
  const pick = (vision?: PdfSelection["vision"]) => {
    if (view) onPick?.({ page: view.page, figure: view.figure, ocr: !!view.ocr, vision });
    close();
  };
  const attach = async () => {
    if (!view?.content_hash || !onAttach || attaching) return;
    setAttachError("");
    setAttaching(true);
    try {
      await onAttach(source, view.content_hash, { page: view.page, figure: view.figure, ocr: !!view.ocr });
      close();
    } catch (error) {
      setAttachError(error instanceof ApiError && error.code === "ORIGINAL_CHANGED"
        ? tr("原件或权限已变化，请重新打开核对。", "File or permissions changed. Reopen it to review.")
        : tr("未添加。请检查权限和附件数量后重试。", "Not attached. Check access and attachment count, then retry."));
    } finally { setAttaching(false); }
  };
  const box = focus?.box;
  const busy = (!view && !error) || attaching;
  const pageTitle = tr("原页", "Page");
  const figureTitle = tr("图号", "Figure");
  return <dialog ref={dialog} className="sv-pdf-reader" aria-labelledby="sv-pdf-title"
    onCancel={event => { event.preventDefault(); if (!attaching) close(); }}
    onKeyDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
    <header>
      <h2 id="sv-pdf-title">{source.file_name}</h2>
      <button type="button" disabled={attaching} onClick={close}>{tr("关闭", "Close")}</button>
    </header>
    <nav aria-label={tr("原页导航", "Page navigation")}>
      <button type="button" disabled={!view || view.page <= 1} onClick={() => view && go(view.page - 1)}
        aria-label={tr("上一页", "Previous page")}>‹</button>
      <form onSubmit={event => { event.stopPropagation(); event.preventDefault(); go(Number(page)); }}>
        <label>{pageTitle}<input value={page} type="number" min="1" required
          onChange={e => setPage(e.target.value)}/></label>
        <span>/ {view?.page_count ?? "–"}</span>
        <button disabled={busy}>{tr("前往", "Go")}</button>
      </form>
      <button type="button" disabled={!view || view.page >= view.page_count} onClick={() => view && go(view.page + 1)}
        aria-label={tr("下一页", "Next page")}>›</button>
      <form onSubmit={event => { event.stopPropagation(); event.preventDefault(); find(figure); }}>
        <label>{figureTitle}<input value={figure} maxLength={32} required
          onChange={e => setFigure(e.target.value)}/></label>
        <button disabled={busy}>{tr("定位图注", "Find caption")}</button>
      </form>
      <button type="button" disabled={!view} aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
        {zoom ? tr("整页", "Fit page") : tr("放大", "Zoom in")}</button>
    </nav>
    {busy && <p role="status">{attaching ? tr("正在核对并添加…", "Checking and attaching…") : tr("正在本机读取 PDF…", "Reading PDF locally…")}</p>}
    {error && <div className="sv-pdf-failure">
      <p role="alert">{error === "ATTACHMENT_UNAVAILABLE"
        ? tr("附件已过期或移除，请重新上传。", "Attachment expired or removed. Upload it again.")
        : error === "ORIGINAL_CHANGED" ? tr("原件或权限已变化，请重新打开核对。", "File or permissions changed. Reopen it to review.")
        : error === "PDF_LOCATION_NOT_FOUND" || error === "HTTP_422"
          ? tr("未找到此页或图注。可以输入原页页码查看。", "Page or caption not found. Try a page number.")
          : tr("无法打开原页，请检查文件和访问权限。", "Could not open the page. Check the file and access permissions.")}</p>
      <button type="button" onClick={() => open({ ...request })}>{tr("重试", "Retry")}</button>
      <button type="button" onClick={() => go(1)}>{tr("查看首页", "First page")}</button>
    </div>}
    {view && <div className="sv-pdf-body">
      <div className="sv-pdf-sheet" tabIndex={0}>
        <svg className={zoom ? "zoom" : undefined} role="img" aria-label={`${pageTitle} ${view.page}`}
          viewBox={`0 0 ${view.width} ${view.height}`}>
          <image href={`data:${view.image.mime};base64,${view.image.data}`} width={view.width} height={view.height}/>
          {box && <rect x={box.x * view.width} y={box.y * view.height}
            width={box.width * view.width} height={box.height * view.height}/>}
        </svg>
      </div>
      <section>
        {view.caption && <>
          <h3>{tr("可能的图注", "Likely caption")}</h3>
          <button type="button" className="sv-pdf-text" onClick={() => setFocus(view.caption)}>{view.caption.text}</button>
          <h3>{tr("正文提及", "References in text")}</h3>
          {!view.mentions.length && <p>{tr("未在文字层找到其他提及。", "No other mentions found in the text layer.")}</p>}
          {view.mentions.map((item, i) => <button key={i} type="button" className="sv-pdf-text"
            onClick={() => item.page === view.page ? setFocus(item) : go(item.page, item)}>
            <strong>{pageTitle} {item.page}</strong> · {item.text}
          </button>)}
        </>}
        <h3>{tr("原生文字", "Native text")}</h3>
        {!view.paragraphs.length && <p>{tr("此页无可读文字层。", "No readable text layer on this page.")}</p>}
        {view.paragraphs.map((item, i) => <div key={i}>
          <button type="button" className="sv-pdf-text" aria-pressed={focus === item}
            onClick={() => setFocus(item)}>{item.text}</button>
          {item.figure && item.figure !== view.figure && <button type="button" onClick={() => find(item.figure!)}>
            {tr("查看相关段落", "Find references")} · {figureTitle} {item.figure}</button>}
        </div>)}
        <button type="button" onClick={() => open({ ...request, ocr: true })}>{tr("本机识别此页文字", "Run local OCR on this page")}</button>
        {view.ocr !== undefined && <p>{view.ocr || tr("未识别到文字，请检查本机识别语言或查看原页。", "No text recognized. Check local OCR language support or review the page.")}</p>}
      </section>
    </div>}
    <footer>
      {onPick ? <>
        <p>{target ? tr(`附图仅在本轮发送时将整页交给 ${target.model}（${target.base_url}）。请先核对敏感内容。`,
          `Attaching sends the full page to ${target.model} (${target.base_url}) when you send this turn. Check for sensitive content.`)
          : tr("当前模型未确认支持图片。可选文字，或切换到视觉模型。", "Vision is unavailable for this model. Choose text or switch to a vision model.")}</p>
        {selection && <button type="button" onClick={() => { onPick(); close(); }}>{tr("取消选页", "Clear page selection")}</button>}
        <button type="button" disabled={!view?.paragraphs.length && !view?.ocr}
          onClick={() => pick()}>{tr("本轮仅用选页文字", "Use selected text this turn")}</button>
        <button type="button" disabled={!view || !target} onClick={() => pick(target)}>{tr("本轮附上整页图", "Attach full page this turn")}</button>
      </> : onAttach && view?.content_hash ? <>
        <p>{tr("仅将此 PDF 加入当前草稿，最多保留两小时。发送时默认使用选页文字，附图需另选。",
          "Add this PDF to this draft for up to two hours. Only selected text is sent unless you attach the page image.")}</p>
        {attachError && <p role="alert">{attachError}</p>}
        <button type="button" disabled={attaching} onClick={() => void attach()}>{tr("附到对话", "Attach to chat")}</button>
      </> : <p>{tr("原页仅供核对，查看时不会发送给模型。", "Viewing this page does not send it to a model.")}</p>}
    </footer>
  </dialog>;
}
