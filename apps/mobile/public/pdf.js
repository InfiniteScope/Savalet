import { locale, t } from "./i18n.js";

const tr = (zh, en) => locale === "en" ? en : zh;
const pageLabel = tr("页码", "Page");
const figureLabel = tr("图号", "Figure");
const issues = {
  pdf_disabled: tr("电脑未启用 PDF 原页阅读", "PDF pages are disabled on the computer"),
  pdf_too_large: tr("PDF 超出电脑的原页阅读上限", "PDF exceeds the computer’s page preview limit"),
  pdf_unavailable: tr("无法生成原页，请在电脑上检查 PDF。", "Cannot render this PDF. Check the file on your computer."),
  pdf_location: tr("未找到该页或图注。扫描件请按页码查看。", "Page or caption not found. Use a page number for scans."),
  busy: tr("电脑正在处理另一页，请稍后重试。", "The computer is rendering another page. Try again shortly."),
};

export function pdfLabel(item) {
  return item.pdf === "ready" ? tr("PDF 原页", "PDF pages")
    : item.pdf === "too_large" ? issues.pdf_too_large : issues.pdf_disabled;
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}
function button(label, action, name) {
  const control = node("button", label);
  control.type = "button";
  control.onclick = action;
  if (name) control.setAttribute("aria-label", name);
  return control;
}

// No PDF runtime or persistent page cache on the phone. Never load URLs from
// the peer or embed the PDF in a web view. Decode only the requested raster.
async function decode(pdf, item, selector) {
  const { mime, data } = pdf?.image ?? {};
  if (!pdf || pdf.workspaceId !== item.workspaceId || pdf.docId !== item.docId || pdf.version !== item.version ||
      !Number.isSafeInteger(pdf.page) || !Number.isSafeInteger(pdf.pageCount) || pdf.page < 1 || pdf.page > pdf.pageCount ||
      (selector.page && selector.page !== pdf.page) || !Array.isArray(pdf.captions) || !Array.isArray(pdf.mentions) ||
      !["image/png", "image/jpeg"].includes(mime) || typeof data !== "string" || data.length > 850000) throw Error("protocol");
  try {
    const source = atob(data);
    const buffer = new Uint8Array(source.length);
    for (let i = 0; i < source.length; i++) buffer[i] = source.charCodeAt(i);
    const image = await createImageBitmap(new Blob([buffer], { type: mime }));
    if (image.width <= 1800 && image.height <= 1800) return image;
    image.close();
  } catch { /* show a retryable error */ }
  throw Error("pdf_unavailable");
}

export function pdfReader(dialog, initial, call, showText) {
  let item = initial, loading = false, disposed = false, page = 0, total = 0, zoom = 1, figure = false;
  const tabs = node("div", "", "pdf-tabs");
  const body = dialog.querySelector("#doc-body");
  body.before(tabs);
  const panel = node("section", "", "pdf-panel");
  panel.hidden = true;
  tabs.after(panel);
  const original = button(pdfLabel(item), () => open());
  const text = button(tr("正文", "Text"), () => {
    mode(false);
    showText();
  });
  tabs.append(original, text);
  const viewport = node("div", "", "pdf-viewport");
  viewport.tabIndex = 0;
  const canvas = node("canvas");
  canvas.hidden = true;
  canvas.setAttribute("role", "img");
  viewport.append(canvas);
  const context = node("details", "", "pdf-context");
  const summary = node("summary", tr("图注与正文提及", "Captions and references"));
  context.hidden = true;
  const notice = node("div", "", "pdf-notice");
  const status = node("span");
  status.setAttribute("role", "status");
  const retry = button(t("retry"));
  notice.append(status, retry);
  const controls = node("form", "", "pdf-controls");
  const prev = button("‹", () => load({ page: page - 1 }), tr("上一页", "Previous page"));
  const next = button("›", () => load({ page: page + 1 }), tr("下一页", "Next page"));
  const locator = node("input");
  locator.maxLength = 32;
  locator.autocomplete = "off";
  const count = node("span");
  const go = button(tr("前往", "Go"));
  go.type = "submit";
  const byFigure = button(figureLabel, () => {
    changeSelector(!figure);
    locator.focus();
    locator.select();
  });
  const smaller = button("−", () => scale(zoom - 1), tr("缩小", "Zoom out"));
  const larger = button("+", () => scale(zoom + 1), tr("放大", "Zoom in"));
  const percentage = button("100%", () => scale(1), tr("适应宽度", "Fit width"));
  tabs.append(smaller, percentage, larger);
  controls.append(prev, locator, count, go, next, byFigure);
  panel.append(viewport, context, notice, controls);
  controls.onsubmit = event => {
    event.preventDefault();
    const value = locator.value.trim();
    if (figure ? !/^[a-z]?\d+(?:[.-]\d+)*[a-z]?$/i.test(value) :
      !/^\d+$/.test(value) || !Number.isSafeInteger(+value) || +value < 1 || (total && +value > total)) {
      message(issues.pdf_location);
      return;
    }
    locator.blur();
    void load(figure ? { figure: value } : { page: +value });
  };
  function mode(isOriginal) {
    dialog.classList.toggle("pdf-open", isOriginal);
    panel.hidden = smaller.hidden = larger.hidden = percentage.hidden = !isOriginal;
    original.setAttribute("aria-pressed", String(isOriginal));
    text.setAttribute("aria-pressed", String(!isOriginal));
  }
  function update(current, busy) {
    if (current.version !== item.version) clearPage();
    item = current;
    original.textContent = pdfLabel(item);
    original.disabled = !!busy || item.pdf !== "ready";
    text.hidden = !item.readable;
  }
  function changeSelector(byNumber) {
    figure = byNumber;
    byFigure.textContent = figure ? pageLabel : figureLabel;
    locator.setAttribute("aria-label", figure ? figureLabel : pageLabel);
    locator.inputMode = figure ? "text" : "numeric";
    locator.placeholder = figure ? figureLabel : pageLabel;
    count.hidden = figure;
    count.textContent = total ? "/ " + total : "";
    locator.value = figure || !page ? "" : String(page);
  }
  function message(value = "", action) {
    notice.hidden = !value;
    status.textContent = value;
    status.classList.toggle("error", !loading);
    retry.hidden = !action;
    retry.onclick = action ?? null;
  }
  function refresh() {
    prev.disabled = loading || page <= 1;
    next.disabled = loading || !page || page >= total;
    locator.disabled = go.disabled = byFigure.disabled = loading;
    smaller.disabled = !page || zoom <= 1;
    larger.disabled = !page || zoom >= 4;
    percentage.disabled = !page;
    viewport.setAttribute("aria-busy", String(loading));
  }
  function scale(value) {
    const ratio = value / zoom;
    const { scrollLeft, scrollTop, clientWidth, clientHeight } = viewport;
    zoom = value;
    canvas.dataset.zoom = String(zoom);
    percentage.textContent = (zoom * 100) + "%";
    viewport.scrollTo((scrollLeft + clientWidth / 2) * ratio - clientWidth / 2,
      (scrollTop + clientHeight / 2) * ratio - clientHeight / 2);
    refresh();
  }
  canvas.ondblclick = () => scale(zoom === 1 ? 2 : 1);
  function clearPage() {
    canvas.width = canvas.height = page = total = 0;
    canvas.hidden = context.hidden = true;
    context.replaceChildren();
    changeSelector(false);
    scale(1);
  }
  function references(pdf) {
    // Looking up a caption also asks the desktop for matching paragraphs.
    context.replaceChildren(summary);
    for (const p of pdf.captions.slice(0, 8)) {
      if (p?.figure && typeof p.text === "string") context.append(button(p.text, () => load({ figure: p.figure })));
    }
    for (const p of pdf.mentions.slice(0, 6)) {
      if (Number.isSafeInteger(p?.page) && typeof p.text === "string") {
        context.append(button(tr("第 " + p.page + " 页", "p. " + p.page) + " · " + p.text, () => load({ page: p.page })));
      }
    }
    context.hidden = context.childElementCount === 1;
    context.scrollTop = 0;
  }
  async function load(selector) {
    if (loading || disposed) return;
    const source = item;
    loading = true;
    message(t("fetching"));
    refresh();
    try {
      const { workspaceId, docId, version } = source;
      const { pdf } = await call({ op: "pdf", workspaceId, docId, version, ...selector });
      if (disposed || version !== item.version) return;
      const bitmap = await decode(pdf, source, selector);
      try {
        if (disposed || version !== item.version) return;
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext("2d", { alpha: false }).drawImage(bitmap, 0, 0);
      } finally { bitmap.close(); }
      page = pdf.page;
      total = pdf.pageCount;
      canvas.setAttribute("aria-label", item.title + " · " + pageLabel + " " + page + " / " + total);
      canvas.hidden = false;
      references(pdf);
      context.open = !!selector.figure;
      changeSelector(false);
      viewport.scrollTo(0, 0);
      message();
    } catch (error) {
      if (disposed || source.version !== item.version) return;
      loading = false;
      if (["document_changed", "document_unavailable", "pdf_disabled", "knowledge_changed", "expired"].includes(error.message)) clearPage();
      message(issues[error.message] ?? t(error.message), () => load(selector));
    } finally {
      loading = false;
      if (!disposed) refresh();
    }
  }
  function open() {
    mode(true);
    if (!page) return load({ page: 1 });
  }
  mode(false);
  changeSelector(false);
  update(item, false);
  return { open, update, destroy() {
    disposed = true;
    clearPage();
    panel.remove();
    tabs.remove();
    dialog.classList.remove("pdf-open");
  } };
}
