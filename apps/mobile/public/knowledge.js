import { t, locale } from "./i18n.js";
import { renderMarkdown } from "./markdown.js";
import { pdfReader, pdfLabel } from "./pdf.js";
import { localAnswer, localAvailable, lookupLocal } from "./offline.js";
import { authorizeWorkspaces, checkGrant, docKey, keepOffline, MAX_OFFLINE_DOCUMENT,
  recordTransport, validDocument } from "./library.js";

const $ = id => document.getElementById(id);
const when = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const kb = bytes => Math.ceil(bytes / 1024);
const locationOf = ({ workspaceId, docId }) => ({ workspaceId, docId });
const validCursor = next => next == null || typeof next === "string";
const accessIssue = code => code === "knowledge_disabled" || code === "knowledge_changed";
const tr = (zh, en) => locale === "en" ? en : zh;

export function knowledgePanel({ state, native, request, commit, getText, render, element, icon, attach, canAttach,
  attachLocal, canAttachLocal, isOffline = () => !navigator.onLine, connect, onReader }) {
  let token, workspaces, scope, current, rows = [], cursor, q = "", active = false, offline = false;
  let pageSequence = 0, listSequence = 0, loading = false, status = "", failure = false;
  const dialog = $("doc");
  let batch, lastBatch = "", selecting = false;
  const chosen = new Map();
  const selectFiles = element("button", "", "link");
  const downloadFiles = element("button", "", "secondary");
  selectFiles.id = "kb-select-files";
  downloadFiles.id = "kb-download-files";
  $("kb-label").after(selectFiles, downloadFiles);
  const refreshFailed = new Set();
  const updateCopies = element("button", "", "link");
  updateCopies.id = "kb-update-copies";
  updateCopies.hidden = true;
  $("kb-label").after(updateCopies);
  const progress = element("p");
  progress.id = "kb-update-progress";
  progress.setAttribute("role", "status");
  $("kb-status").before(progress);
  // An older desktop may allow chat without implementing the library endpoint.
  // In this protocol, "knowledge" is the initial grant and can change later.
  const ready = () => native && !state().peer?.confirmRequired &&
    !!(state().peer?.capabilities?.stream || state().peer?.capabilities?.knowledge);
  const saved = item => state().offline.find(entry => docKey(entry) === docKey(item));
  const authorized = item => !state().peer?.workspaces || state().peer.workspaces.includes(item.workspaceId);
  const askHere = () => !!attachLocal && canAttachLocal?.();
  function clearSelection() {
    selecting = false;
    chosen.clear();
  }

  function answer(query, scope = {}, cancelled = () => false) {
    return localAnswer({ state, getText, query, scope, cancelled, locale });
  }

  function closeDocument() {
    current?.pdf?.destroy();
    current = null;
    onReader?.(null);
    dialog.close();
    $("doc-content").classList.remove("sv-md");
    for (const id of ["doc-content", "doc-title", "doc-path", "doc-info", "doc-status"]) $(id).replaceChildren();
  }

  function paint(view, text) {
    const content = $("doc-content");
    if (/\.(md|markdown)$/i.test(view.item.path)) renderMarkdown(content, text);
    else content.textContent = text;
    view.text = text;
    const { focusStart, focusEnd } = view.item;
    if (!view.local || !Number.isInteger(focusStart) || !Number.isInteger(focusEnd)
      || focusStart < 0 || focusEnd <= focusStart || focusEnd > text.length) return;
    const span = text.slice(focusStart, focusEnd);
    // Markdown rendering changes offsets. Only anchor a unique, exact line
    // in this version of the text. Otherwise leave the reader at the top.
    const plain = content.firstChild?.nodeType === Node.TEXT_NODE && content.firstChild.data === text;
    const needle = plain ? span : span.trim().split(/\r?\n/u)[0].trim();
    if (!needle || !plain && text.indexOf(needle) !== text.lastIndexOf(needle)) return;
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const start = plain ? focusStart : node.data.indexOf(needle);
      if (start < 0) continue;
      const mark = element("mark");
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + needle.length);
      range.surroundContents(mark);
      requestAnimationFrame(() => {
        if (view === current && mark.isConnected) mark.scrollIntoView({ block: "center" });
      });
      break;
    }
  }

  function reset() {
    batch = undefined;
    clearSelection();
    lastBatch = "";
    refreshFailed.clear();
    token = state().peer?.token;
    closeDocument();
    workspaces = scope = cursor = undefined;
    rows = [];
    offline = loading = active = failure = false;
    q = status = $("kb-query").value = "";
    listSequence++;
    pageSequence++;
    $("kb-items").replaceChildren();
    $("kb-back").querySelector("span").textContent = "";
  }

  async function updateAccess(peer, spaces, response) {
    const ids = spaces.map(item => item.id);
    checkGrant(state().peer, peer);
    if (JSON.stringify(ids) !== JSON.stringify(state().peer.workspaces) ||
      (response?.transport && state().peer.transport !== response.transport)) {
      await commit(latest => {
        authorizeWorkspaces(latest, peer, ids);
        recordTransport(latest, response);
      });
    }
    workspaces = spaces;
    rows = rows.filter(authorized);
    for (const [key, item] of chosen) if (!authorized(item)) chosen.delete(key);
    if (scope && !ids.includes(scope.id)) {
      scope = cursor = undefined;
      q = $("kb-query").value = "";
      rows = [];
      pageSequence++;
      loading = false;
    }
    if (current && !authorized(current.item)) closeDocument();
  }

  async function invalidate(code, workspaceId) {
    if (!accessIssue(code) || !ready()) return;
    const retained = code === "knowledge_changed" && workspaceId
      ? (workspaces ?? state().peer.workspaces?.map(id => ({ id, name: "" })) ?? []).filter(item => item.id !== workspaceId)
      : [];
    listSequence++;
    pageSequence++;
    loading = false;
    await updateAccess(state().peer, retained);
    status = t(code);
    failure = true;
    render();
  }

  async function call(body) {
    const peer = state().peer;
    if (!ready() || peer.token !== token) throw Error("changed");
    checkGrant(peer, peer, body.workspaceId);
    try {
      const result = await request("knowledge", body, peer);
      checkGrant(state().peer, peer, body.workspaceId);
      return result;
    } catch (error) {
      if (error.message === "expired") render();
      else if (state().peer?.token === peer.token) await invalidate(error.message, body.workspaceId);
      throw error;
    }
  }

  function action(item, folder = false) {
    const li = element("li");
    const button = element("button", "", "file-row");
    const text = element("span");
    text.append(element("strong", folder ? item.name : item.title));
    if (!folder) {
      const location = item.path !== item.title ? item.path : "";
      const hint = !offline && item.pdf ? pdfLabel(item) : !item.readable ? t("notIndexed") : offline ? t("savedDate", when.format(new Date(item.savedAt)))
        : saved(item) ? t("kept") : "";
      if (offline && refreshFailed.has(docKey(item))) {
        text.append(element("small", tr("更新失败，已保留原副本", "Update failed. Previous copy kept."), "error"));
      }
      if (hint || location) text.append(element("small", [hint, location].filter(Boolean).join(" · ")));
      if (item.excerpt) text.append(element("span", item.excerpt, "excerpt"));
    }
    const picking = selecting && !folder && !offline;
    const key = !folder && docKey(item);
    button.append(icon(folder ? "folder" : "doc"), text);
    if (picking) {
      button.setAttribute("role", "checkbox");
      button.setAttribute("aria-checked", String(chosen.has(key)));
      button.disabled = !item.readable || !!batch;
      button.append(element("i", chosen.has(key) ? "✓" : "", "kb-mark"));
    } else button.append(icon("next"));
    button.onclick = () => {
      if (picking) {
        if (chosen.has(key)) chosen.delete(key);
        else chosen.set(key, item);
        button.setAttribute("aria-checked", String(chosen.has(key)));
        button.lastChild.textContent = chosen.has(key) ? "✓" : "";
        drawUpdate();
      } else if (folder) {
        scope = item;
        $("kb-query").value = "";
        void load();
      } else void openDocument(item, offline);
    };
    li.append(button);
    return li;
  }

  function draw() {
    if (!active) return;
    const peer = state().peer;
    $("kb-locked").hidden = ready();
    $("kb-ready").hidden = $("kb-refresh").hidden = !ready();
    if (!ready()) {
      $("kb-help").textContent = t(!native ? "webOnly" : !peer ? "pairForLibrary"
        : peer.confirmRequired ? "confirmHelp" : "updateComputer");
      $("kb-connect").textContent = t(!native || peer ? "sync" : "connect");
      return;
    }
    $("kb-online").setAttribute("aria-pressed", String(!offline));
    $("kb-query").placeholder = offline ? tr("搜索已下载的标题和正文", "Search downloaded titles and text") : t("searchFiles");
    $("kb-query").setAttribute("aria-label", $("kb-query").placeholder);
    $("kb-local").setAttribute("aria-pressed", String(offline));
    $("kb-local").textContent = t("localCopies", state().offline.length);
    drawUpdate();
    const folders = !scope && !q && !offline;
    const files = offline ? q ? rows.filter(item => saved(item)?.version === item.version && authorized(item))
      : state().offline : folders ? workspaces ?? [] : rows;
    $("kb-label").textContent = scope ? "" : t(offline ? "localCount" : folders ? "spaces" : "results", files.length);
    $("kb-back").hidden = !scope;
    $("kb-back").querySelector("span").textContent = scope?.name ?? "";
    $("kb-ask").hidden = selecting || !!batch || (offline ? !attachLocal || !localAvailable(state())
      : !peer.chat || !peer.capabilities?.stream || !workspaces?.length);
    $("kb-ask").disabled = offline ? !askHere() : !canAttach();
    $("kb-ask").textContent = offline ? tr("问本机", "Ask phone") : t(scope ? "askHere" : "askAll");
    $("kb-items").replaceChildren(...files.map(item => action(item, folders)));
    $("kb-more").hidden = !cursor || offline;
    $("kb-more").disabled = loading || !!batch;
    $("kb-refresh").disabled = loading || !!batch;
    $("kb-status").hidden = !status && !loading;
    $("kb-status").classList.toggle("error", failure);
    $("kb-status").textContent = loading ? t("fetching") : status;
    const empty = offline ? "nothingSaved" : folders ? "noSpaces" : "emptyFolder";
    $("kb-foot").textContent = (!files.length && !loading && !status) ? t(q ? "noResults" : empty)
      : selecting ? t("offlineLimit")
      : offline ? t("offlineSpace", kb(state().offline.reduce((sum, file) => sum + file.bytes, 0)))
      : folders && files.length ? t("permissionHint") : "";
  }

  async function verify(show = false) {
    if (!ready()) return;
    // A background permission check must not strand an explicit refresh in its loading state.
    show ||= active && !offline && loading;
    const seq = ++listSequence;
    const peer = state().peer;
    const page = show ? ++pageSequence : pageSequence;
    if (show) {
      loading = true;
      failure = false;
      status = "";
      draw();
    }
    try {
      const result = await call({ op: "list" });
      if (seq !== listSequence) return;
      if (!Array.isArray(result.workspaces) || !result.workspaces.every(item =>
        typeof item?.id === "string" && item.id && typeof item.name === "string" && item.name)) throw Error("protocol");
      await updateAccess(peer, result.workspaces, result);
      if (seq !== listSequence) return;
      if (show && page === pageSequence) {
        loading = false;
        if (!offline && (scope || q)) return load();
      }
      render();
    } catch (error) {
      if (seq !== listSequence) return;
      if (show && page === pageSequence) {
        if (state().offline.length && (isOffline() || ["offlineFail", "unavailable", "relay_unavailable",
          "directUnavailable", "legacyUnavailable"].includes(error.message))) {
          offline = true;
          scope = cursor = undefined;
          q = $("kb-query").value = "";
          clearSelection();
        }
        status = t(error.message);
        failure = true;
        loading = false;
        draw();
      }
    }
  }

  async function load(more = false) {
    if (batch || more && (!cursor || loading)) return;
    const seq = ++pageSequence;
    if (!more) {
      clearSelection();
      lastBatch = "";
      rows = [];
      cursor = undefined;
      q = $("kb-query").value.trim();
    }
    status = "";
    failure = loading = false;
    if (offline && q) {
      loading = true;
      draw();
      try {
        const result = await lookupLocal({ state, getText, query: q, search: true, cancelled: () => seq !== pageSequence });
        if (seq === pageSequence) rows = result.hits.map(({ source, excerpt }) => ({ ...source, excerpt }));
      } catch (error) {
        if (seq === pageSequence) { status = t(error.message); failure = true; }
      } finally {
        if (seq === pageSequence) { loading = false; draw(); }
      }
      return;
    }
    if (offline || (!q && !scope)) return draw();
    const body = q ? { op: "search", q } : { op: "files" };
    if (scope) body.workspaceId = scope.id;
    if (cursor) body.cursor = cursor;
    loading = true;
    draw();
    try {
      const result = await call(body);
      if (seq !== pageSequence) return;
      if (!Array.isArray(result.items) || !result.items.every(item => validDocument(item)
        && (!scope || item.workspaceId === scope.id) && authorized(item))
        || !validCursor(result.next) || (cursor && result.next === cursor)) throw Error("protocol");
      rows = rows.concat(result.items);
      cursor = result.next;
    } catch (error) {
      if (seq !== pageSequence) return;
      status = t(error.message);
      failure = true;
    } finally {
      if (seq === pageSequence) { loading = false; draw(); }
    }
  }

  function reader(message = "", error = false) {
    if (!current) return;
    const { item, busy, loaded, next } = current;
    const copy = saved(item);
    $("doc-title").textContent = item.title;
    $("doc-path").textContent = item.path === item.title ? "" : item.path;
    $("doc-more").hidden = !next && loaded || !item.readable;
    $("doc-more").textContent = t(loaded ? "continueReading" : "retry");
    $("doc-more").disabled = !!busy;
    $("doc-save").textContent = t(copy ? "updateOffline" : "saveOffline");
    $("doc-remove").hidden = !copy;
    $("doc-remove").disabled = !!busy;
    updateAsk();
    $("doc-status").hidden = !message;
    $("doc-status").classList.toggle("error", error);
    $("doc-status").textContent = message;
    $("doc-info").textContent = copy ? t("copySize", kb(copy.bytes), when.format(new Date(copy.savedAt))) : t("offlineLimit");
    current.pdf?.update(item, busy);
    onReader?.(current.pdf ? null : { item, busy, loaded, next, text: current.text, local: current.local, close: closeDocument });
  }

  function localAsk() {
    return current?.local && (isOffline() || !state().peer?.chat || !state().peer?.capabilities?.stream);
  }

  function updateAsk() {
    if (!current) return;
    const ask = $("doc-ask");
    const local = localAsk();
    $("doc-save").disabled = !!current.busy || !current.loaded || !navigator.onLine;
    ask.hidden = local ? !attachLocal : !state().peer?.chat || !state().peer?.capabilities?.stream;
    ask.disabled = !!current.busy || !current.loaded || (local ? !askHere() : !canAttach());
    ask.textContent = local ? tr("问本机", "Ask phone") : current.local ? tr("问电脑", "Ask computer") : t("askDocument");
  }

  function linkChanged() {
    // Reconnection may change the destination while the reader is open.
    // Reflect that on the action itself, without re-rendering the document.
    updateAsk();
    if (active && ready()) drawUpdate();
  }

  function pageResult(item, page, version) {
    if (!validDocument(page?.item) || docKey(page.item) !== docKey(item) || !page.item.readable
      || typeof page.text !== "string" || !validCursor(page.next)) throw Error("protocol");
    if (version && page.item.version !== version) throw Error("document_changed");
  }

  async function work(task, label) {
    const view = current;
    if (!view || view.busy) return;
    view.busy = true;
    reader(t(label));
    try {
      const message = await task(view);
      if (view === current) {
        view.busy = false;
        reader(message);
      }
    } catch (error) {
      if (view === current) {
        view.busy = false;
        reader(t(error.message), true);
      }
    }
  }

  function moreText() {
    return work(async view => {
      const { item, next } = view;
      if (view.local) {
        const text = await getText(view.peer, item);
        if (view !== current) return;
        paint(view, text);
      } else {
        const page = await call({ op: "read", ...locationOf(item), version: item.version, ...(next && { cursor: next }) });
        if (view !== current) return;
        pageResult(item, page, item.version);
        if (!view.pdf && !next) view.item = page.item;
        if (next && next === page.next) throw Error("protocol");
        // Chat citations contain stable IDs, not live reader capabilities.
        // Recover the PDF switch from the revalidated metadata on first read.
        if (!view.pdf && page.item.pdf) {
          view.item = page.item;
          installPdf(view);
        }
        paint(view, (view.text ?? "") + page.text);
        view.next = page.next;
      }
      view.loaded = true;
    }, "fetching");
  }

  function installPdf(view) {
    view.pdf = pdfReader(dialog, view.item, call, () => {
      if (current === view && !view.loaded && view.item.readable) void moreText();
    });
  }

  async function openDocument(item, local = false) {
    if (!ready() || !authorized(item) || dialog.open) return;
    // A citation is version-specific. Never silently substitute an older
    // or newer local copy, or send an offline citation to the network.
    if (!local && isOffline() && saved(item)?.version === item.version) local = true;
    current = { peer: state().peer, item, local };
    $("doc-content").replaceChildren();
    dialog.showModal();
    $("doc-body").scrollTop = 0;
    if (local && saved(item)?.version !== item.version) {
      reader(t("document_changed"), true);
      $("doc-more").hidden = $("doc-remove").hidden = true;
      $("doc-save").disabled = true;
      return;
    }
    if (!local && item.pdf) {
      installPdf(current);
      reader();
      if (item.pdf === "ready") return current.pdf.open();
    }
    if (!item.readable) return reader(t("notIndexed"), true);
    await moreText();
  }

  // Single and bulk updates share the version handshake. Commit only a whole
  // document, checking the current device grant and previous copy atomically.
  async function download(item, original, peer, guard) {
    guard();
    checkGrant(state().peer, peer, item.workspaceId);
    const base = { op: "read", ...locationOf(item), download: true };
    const first = await call({ ...base, ...(original ? { ifVersion: original.version } : { version: item.version }) });
    guard();
    pageResult(item, first, original ? undefined : item.version);
    if (first.unchanged === true) {
      if (!original || first.item.version !== original.version || first.next || first.text) throw Error("protocol");
      return;
    }
    const parts = [];
    const encoder = new TextEncoder();
    const seen = new Set();
    let page = first, size = 0;
    for (;;) {
      size += encoder.encode(page.text).length;
      if (size > MAX_OFFLINE_DOCUMENT) throw Error("docLarge");
      parts.push(page.text);
      if (!page.next) break;
      if (seen.has(page.next) || !page.text) throw Error("protocol");
      seen.add(page.next);
      page = await call({ ...base, version: first.item.version, cursor: page.next });
      guard();
      pageResult(first.item, page, first.item.version);
    }
    const text = parts.join("");
    await commit(latest => {
      guard();
      keepOffline(latest, peer, first.item, text, original?.version);
    });
    rows = rows.map(item => docKey(item) === docKey(first.item) && item.version !== first.item.version
      ? first.item : item);
    return { item: first.item, text };
  }

  $("doc-save").onclick = () => work(async view => {
    const original = saved(view.item);
    const result = await download(view.item, original, view.peer, () => {
      if (view !== current) throw Error("changed");
    });
    if (refreshFailed.delete(docKey(view.item))) lastBatch = "";
    draw();
    if (!result) return t("upToDate");
    if (view !== current) return;
    view.item = result.item;
    view.next = undefined;
    paint(view, result.text);
    return t(original ? "offlineUpdated" : "kept");
  }, "savingCopy");

  function drawUpdate() {
    selectFiles.hidden = offline || !!batch || !selecting && !rows.some(item => item.readable);
    selectFiles.disabled = loading;
    selectFiles.textContent = selecting ? t("cancel") : tr("多选下载", "Select");
    downloadFiles.hidden = !selecting || !!batch;
    downloadFiles.textContent = tr("下载", "Download") + " · " + chosen.size;
    downloadFiles.disabled = !chosen.size || loading;
    $("kb-online").disabled = $("kb-local").disabled = $("kb-back").disabled =
      $("kb-query").disabled = $("kb-more").disabled = !!batch;
    updateCopies.hidden = !batch && (!offline || !state().offline.length);
    updateCopies.textContent = batch ? t("cancel") : tr("更新已存正文", "Refresh all copies");
    updateCopies.disabled = batch ? batch.stop : loading || !navigator.onLine;
    progress.hidden = !batch && !lastBatch;
    progress.classList.toggle("error", !batch && refreshFailed.size > 0);
    progress.textContent = batch
      ? (batch.stop ? tr("正在取消", "Stopping") : batch.adding ? tr("正在下载", "Downloading")
        : tr("正在检查", "Checking")) + " · " + batch.done + " / " + batch.total
      : lastBatch;
  }

  selectFiles.onclick = () => {
    if (loading || batch || offline) return;
    if (selecting) clearSelection();
    else selecting = true;
    lastBatch = "";
    draw();
  };
  downloadFiles.onclick = () => { if (selecting && !batch && chosen.size) void bulk(true); };
  updateCopies.onclick = () => { void bulk(false); };
  async function bulk(adding) {
    if (batch) {
      batch.stop = true;
      return drawUpdate();
    }
    if (!ready() || adding === offline || loading) return;
    const copies = adding ? [...chosen.values()] : [...state().offline];
    if (!copies.length) return;
    const peer = state().peer;
    const job = batch = { adding, done: 0, total: copies.length, stop: false };
    const ensureActive = () => {
      if (job !== batch || job.stop) throw Error("changed");
      checkGrant(state().peer, peer);
    };
    let updated = 0, unchanged = 0, failed = 0, reason = "";
    refreshFailed.clear();
    draw();
    // One document at a time, one outstanding page per document. No local
    // text is read into memory when its remote version has not changed.
    for (const copy of copies) {
      if (job !== batch || job.stop || peer.token !== state().peer?.token) break;
      try {
        const original = adding ? saved(copy) : copy;
        if (!adding && saved(copy)?.version !== copy.version) throw Error("changed");
        const result = await download(copy, original, peer, ensureActive);
        if (job !== batch) return;
        if (adding) chosen.delete(docKey(copy));
        if (!result) unchanged++;
        else {
          updated++;
          if (current?.local && !current.busy && docKey(current.item) === docKey(copy) &&
              current.item.version === original?.version) {
            current.item = result.item;
            paint(current, result.text);
            reader(t("offlineUpdated"));
          }
        }
      } catch (error) {
        if (job !== batch) return;
        if (job.stop) break;
        failed++;
        if (saved(copy)) refreshFailed.add(docKey(copy));
        reason ||= t(error.message);
        // A network outage, expired grant or daemon limit affects the rest
        // of the queue. Keep remaining copies intact for an explicit retry.
        if (["offlineFail", "expired", "unavailable", "busy", "knowledge_disabled", "storage",
          "relay_unavailable", "directUnavailable", "legacyUnavailable"].includes(error.message)) {
          job.done++;
          break;
        }
      }
      job.done++;
      drawUpdate();
    }
    if (job !== batch) return;
    batch = undefined;
    if (adding && !chosen.size) clearSelection();
    const skipped = job.total - job.done;
    lastBatch = [
      job.stop && tr("已取消", "Cancelled"),
      adding ? tr("已下载 " + updated, updated + " downloaded") : tr("已更新 " + updated, updated + " updated"),
      (!adding || unchanged) && tr("无变化 " + unchanged, unchanged + " unchanged"),
      failed && tr("失败 " + failed, failed + " failed"),
      skipped && tr("未检查 " + skipped, skipped + " not checked"),
      reason,
    ].filter(Boolean).join(" · ");
    if (offline && q && updated) {
      const summary = lastBatch;
      const pending = load();
      lastBatch = summary;
      await pending;
    }
    draw();
  }

  $("doc-remove").onclick = () => {
    if (!current || current.busy || !window.confirm(t("confirmRemove"))) return;
    void work(async view => {
      await commit(latest => {
        checkGrant(latest.peer, view.peer);
        latest.offline = latest.offline.filter(item => docKey(item) !== docKey(view.item));
      });
      refreshFailed.delete(docKey(view.item));
      lastBatch = "";
      if (view === current) closeDocument();
      draw();
    }, "saving");
  };
  $("doc-close").onclick = closeDocument;
  dialog.oncancel = event => { event.preventDefault(); closeDocument(); };
  $("doc-more").onclick = moreText;
  $("doc-ask").onclick = () => {
    const local = localAsk();
    if (!current || !(local ? askHere() : canAttach())) return;
    const { item } = current;
    closeDocument();
    (local ? attachLocal : attach)({ ...locationOf(item), version: item.version }, item.title);
  };
  $("kb-ask").onclick = () => {
    if (offline && askHere()) attachLocal({}, tr("本机资料", "On this phone"));
    else if (!offline && canAttach()) attach(scope ? { workspaceId: scope.id } : {}, scope?.name ?? t("allSpaces"));
  };
  $("kb-refresh").onclick = () => verify(true);
  $("kb-connect").onclick = connect;
  $("kb-more").onclick = () => load(true);
  $("kb-online").onclick = () => {
    clearSelection();
    lastBatch = "";
    offline = false;
    scope = cursor = undefined;
    rows = [];
    pageSequence++;
    $("kb-query").value = q = "";
    void verify(true);
  };
  $("kb-local").onclick = () => { offline = true; scope = undefined; $("kb-query").value = ""; void load(); };
  $("kb-back").onclick = () => { scope = undefined; $("kb-query").value = ""; void load(); };
  $("kb-search").onsubmit = event => {
    event.preventDefault();
    $("kb-query").blur();
    void load();
  };
  $("kb-query").oninput = () => { if (!$("kb-query").value) void load(); };

  function show(onScreen) {
    if (token !== state().peer?.token) reset();
    if (current && (!authorized(current.item) || current.local && !current.busy &&
      saved(current.item)?.version !== current.item.version)) closeDocument();
    const opened = onScreen && !active;
    active = onScreen;
    updateAsk();
    if (!active) return;
    if (opened && ready() && isOffline() && state().offline.length && !offline && !batch && !selecting) {
      offline = true;
      q = $("kb-query").value = status = "";
      scope = cursor = undefined;
      rows = [];
      loading = failure = false;
      pageSequence++;
    }
    if (opened && ready() && !offline) void verify(true);
    draw();
  }
  return { show, verify, invalidate, openDocument, answer, linkChanged };
}
