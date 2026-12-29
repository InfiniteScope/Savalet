import { t, locale } from "./i18n.js";
import { applyPage, canSend, forget, invitation, matches, MAX_TEXT, noteFrom, openLibrary,
  PAGE_SIZE, paired, prepare, transact } from "./library.js";

const $ = id => document.getElementById(id);
const native = typeof window.__TAURI_INTERNALS__?.invoke === "function";
const sheet = $("sheet");
let channel;
try {
  if (typeof BroadcastChannel === "function") channel = new BroadcastChannel("savalet-mobile");
} catch { /* Some privacy modes block channels. Refresh on return instead. */ }
const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
const stamp = iso => date.format(new Date(iso));
const tabs = document.querySelectorAll("[data-tab]");
let db, state, busy = false, pendingReload = false, tab = "library", limit = 40;
let mode, activeId, targetPeer, selected, shellStatus = "checking";
let ordered;

document.documentElement.lang = locale;
for (const node of document.querySelectorAll("[data-t]")) {
  node.textContent = t(native && node.dataset.app ? node.dataset.app : node.dataset.t);
}
for (const node of document.querySelectorAll("[data-label]")) {
  node.setAttribute("aria-label", t(node.dataset.label));
  if ("placeholder" in node) node.placeholder = t(node.dataset.label);
}

function notify(message = "", error = false) {
  const node = $(sheet.open ? "sheet-notice" : "notice");
  node.hidden = !message;
  node.textContent = message;
  node.classList.toggle("error", error);
}

function connection() {
  $("connection").textContent = t(!navigator.onLine ? "offline" : shellStatus === "ready" ? "ready" : "local");
  $("offline-state").textContent = t(shellStatus);
}
window.addEventListener("online", connection);
window.addEventListener("offline", connection);
connection();
async function install() {
  if (native) {
    shellStatus = "ready";
    connection();
    return;
  }
  try {
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
    shellStatus = "ready";
  } catch {
    shellStatus = "noCache";
  }
  connection();
}
void install();

function list() {
  return ordered ??= [...state.notes.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function source(note) {
  if (!note.local) return t("remote");
  if (note.sent) return t("sent");
  return t(note.libraryId ? "pending" : "local");
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function row(note) {
  const item = element("li");
  const read = element("button", "", "preview");
  const [title, ...rest] = note.text.trim().split("\n");
  read.append(element("strong", title));
  if (rest.length) read.append(element("span", rest.join(" ")));
  read.append(element("small", source(note) + " · " + stamp(note.createdAt)));
  read.dir = "auto";
  read.onclick = () => openSheet("reader", note.id);
  const mark = element("button", "", "icon");
  mark.append(document.querySelector('[data-tab="favorites"] svg').cloneNode(true));
  mark.setAttribute("aria-label", t(note.starred ? "unmark" : "favorite") + " " + title.slice(0, 40));
  mark.setAttribute("aria-pressed", String(!!note.starred));
  mark.dataset.id = note.id;
  mark.onclick = () => bookmark(note);
  item.append(read, mark);
  return item;
}

function renderList() {
  const query = $("query").value.trim();
  const found = list().filter(note => (tab === "library" || note.starred) && (!query || matches(note, query)));
  $("notes").replaceChildren(...found.slice(0, limit).map(row));
  $("count").textContent = found.length === 1 ? t("singleNote") : t("count", found.length);
  $("load-more").hidden = found.length <= limit;
  $("list-head").hidden = $("add").hidden = !found.length;
  $("empty").hidden = !!found.length;
  if (found.length) return;
  const empty = query ? "noResults" : tab === "favorites" ? "noFavorites" : "noNotes";
  $("empty-title").textContent = t(empty);
  $("empty-detail").textContent = t(empty + "Hint");
  $("empty-action").textContent = t(query ? "clear" : tab === "favorites" ? "all" : "add");
}

function renderSync() {
  const peer = state.peer;
  $("pair-status").textContent = t(peer ? "connected" : "disconnected");
  $("peer-address").textContent = native ? (peer?.origin ?? "") : location.origin;
  $("device").textContent = peer ? peer.deviceName + " · " + peer.libraryId.slice(0, 8) : "";
  $("sync-time").textContent = !peer ? "" : peer.lastSync ? t("syncTime", stamp(peer.lastSync)) : t("never");
  $("connect").hidden = !!peer;
  $("paired").hidden = !peer;
  $("receive").textContent = t(peer?.hasMore ? "resume" : "receive");
  const count = list().filter(note => canSend(note, peer)).length;
  $("choose").textContent = peer?.access === "read" ? t("readOnly") : t("choose", count);
  $("choose").disabled = count === 0;
}

function render() {
  ordered = undefined;
  $("title").textContent = t(tab);
  for (const button of tabs) button.setAttribute("aria-current", button.dataset.tab === tab ? "page" : "false");
  $("sync").hidden = tab !== "sync";
  $("shelf").hidden = tab === "sync";
  if (tab === "sync") renderSync();
  else renderList();
}

function navigate(next) {
  if (busy || !state) return;
  tab = next;
  $("query").value = "";
  limit = 40;
  notify();
  render();
  scrollTo(0, 0);
}

for (const button of tabs) button.onclick = () => navigate(button.dataset.tab);
$("query").oninput = () => { limit = 40; renderList(); };
$("load-more").onclick = () => { limit += 40; renderList(); };
$("empty-action").onclick = () => {
  if ($("query").value.trim()) {
    $("query").value = "";
    $("query").focus();
    renderList();
  } else if (tab === "favorites") navigate("library");
  else openSheet("compose");
};

async function commit(update) {
  state = await transact(db, update, state);
  ordered = undefined;
  // The IndexedDB transaction has already committed. A failed notification
  // must never trigger a duplicate write or revoke a successful pairing.
  try { channel?.postMessage("refresh"); } catch { channel = undefined; }
}

async function refresh() {
  if (busy) { pendingReload = true; return; }
  busy = true;
  try {
    db ??= await openLibrary();
    state = await transact(db);
    if (sheet.open && ((mode === "reader" && !state.notes.has(activeId))
      || (targetPeer && targetPeer.token !== state.peer?.token) || (mode === "pair" && state.peer))) {
      closeSheet();
      notify(t("changed"), true);
    }
    $("reload").hidden = true;
    render();
  } catch {
    $("reload").hidden = false;
    notify(t("storage"), true);
  } finally {
    done();
  }
}
function done() {
  busy = false;
  if (pendingReload) { pendingReload = false; void refresh(); }
}
if (channel) channel.onmessage = refresh;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void refresh();
});
window.addEventListener("focus", () => {
  if (!channel && db) void refresh();
});
$("reload").onclick = () => location.reload();
void refresh();

async function perform(status, action) {
  if (busy) return;
  busy = true;
  const container = sheet.open ? sheet : $("sync");
  container.setAttribute("aria-busy", "true");
  $("sheet-body").inert = true;
  notify(t(status));
  try {
    const message = await action();
    render();
    notify(message);
  } catch (error) {
    if (error.message === "changed") {
      if (sheet.open && mode !== "compose") closeSheet();
      pendingReload = true;
    }
    render();
    notify([error.progress, t(error.message)].filter(Boolean).join(" · "), true);
  } finally {
    $("sheet-body").inert = false;
    container.removeAttribute("aria-busy");
    done();
  }
}

async function bookmark(note) {
  await perform("saving", async () => {
    await commit(current => {
      const previous = current.notes.get(note.id);
      if (!previous || previous.libraryId !== note.libraryId) throw Error("changed");
      current.notes.set(note.id, { ...previous, starred: !note.starred });
    });
    return t(note.starred ? "removed" : "starred");
  });
  if (sheet.open) setReaderAction();
  else document.querySelector('[data-id="' + note.id + '"]')?.focus({ preventScroll: true });
}

function dirty() {
  return sheet.open && ((mode === "compose" && $("text").value)
    || (mode === "pair" && ($("code").value || $("name").value !== t("phone"))));
}
window.addEventListener("beforeunload", event => {
  if (dirty()) { event.preventDefault(); event.returnValue = true; }
});
function closeSheet() {
  sheet.close();
  $("text").value = $("code").value = $("content").textContent = "";
  $("options").replaceChildren();
  targetPeer = activeId = selected = mode = undefined;
}
function cancel() {
  if (!busy && (!dirty() || window.confirm(t("discard")))) closeSheet();
}
sheet.oncancel = event => { event.preventDefault(); cancel(); };
sheet.onclick = event => { if (event.target === sheet && event.clientY < sheet.getBoundingClientRect().top) cancel(); };
$("close").onclick = $("cancel").onclick = cancel;

function updateLength() {
  $("length").textContent = $("text").value.length + " / " + MAX_TEXT;
  $("confirm").disabled = !$("text").value.trim() || $("text").value.length > MAX_TEXT;
}
$("text").oninput = updateLength;
function setReaderAction() {
  $("confirm").textContent = t(state.notes.get(activeId)?.starred ? "unmark" : "favorite");
}
function chooseNotes() {
  selected = new Set();
  const update = () => {
    $("confirm").disabled = !selected.size;
    $("confirm").textContent = t("send", selected.size);
    for (const input of $("options").querySelectorAll("input")) {
      input.disabled = !input.checked && selected.size >= PAGE_SIZE;
    }
  };
  const choices = list().filter(note => canSend(note, targetPeer)).map(note => {
    const item = element("label");
    const box = element("input");
    box.type = "checkbox";
    box.onchange = () => {
      if (box.checked) selected.add(note.id);
      else selected.delete(note.id);
      update();
    };
    item.append(box, element("span", note.text));
    return item;
  });
  $("options").replaceChildren(...choices);
  update();
}

function openSheet(next, id) {
  if (busy || sheet.open) return;
  notify();
  mode = next;
  activeId = id;
  const title = { compose: "add", reader: "read", pair: "connect", send: "select" }[mode] ?? mode;
  $("sheet-title").textContent = t(title);
  for (const key of ["compose", "reader", "pair", "send"]) $(key).hidden = key !== mode;
  const protectedAction = ["send", "forget", "disconnect"].includes(mode);
  targetPeer = protectedAction ? state.peer : null;
  $("target").textContent = protectedAction ? (targetPeer.origin ?? location.origin) + " · " + targetPeer.libraryId.slice(0, 8)
    : mode === "pair" && !native ? location.origin : "";
  $("warning").textContent = mode === "pair" && native ? t("nativeWarning")
    : protectedAction || mode === "pair" ? t(mode + "Warning") : "";
  $("confirm").classList.toggle("destructive", ["forget", "disconnect"].includes(mode));
  $("confirm").disabled = false;
  $("confirm").textContent = t(mode === "compose" ? "save" : title);
  $("cancel").textContent = t(mode === "reader" ? "close" : "cancel");
  if (mode === "compose") updateLength();
  if (mode === "pair") $("name").value = t("phone");
  if (mode === "reader") {
    const note = state.notes.get(id);
    $("meta").textContent = source(note) + " · " + stamp(note.createdAt);
    $("content").textContent = note.text;
    setReaderAction();
  }
  if (mode === "send") chooseNotes();
  sheet.showModal();
  $("sheet-body").scrollTop = 0;
  notify();
  if (mode === "compose") $("text").focus();
  if (mode === "pair") $("code").focus();
}

$("add").onclick = () => openSheet("compose");
$("connect").onclick = () => openSheet("pair");
$("choose").onclick = () => openSheet("send");
$("disconnect").onclick = () => openSheet("disconnect");
$("forget").onclick = () => openSheet("forget");
$("code").oninput = () => {
  if (!native) return;
  try {
    const { origin, pin } = invitation($("code").value);
    $("target").textContent = origin + " · " + pin.slice(0, 8) + "…" + pin.slice(-8);
  } catch { $("target").textContent = ""; }
};

async function request(action, body, peer) {
  const headers = { "Content-Type": "application/json" };
  if (peer) headers.Authorization = "Bearer " + peer.token;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  let response, result;
  try {
    if (native) {
      const reply = await window.__TAURI_INTERNALS__.invoke("mobile_request", {
        action, body, handle: peer?.token ?? null,
      });
      response = { status: reply.status, ok: reply.status === 200 };
      result = reply.data;
    } else {
      response = await fetch("/api/mobile/" + action, {
        method: "POST", body: JSON.stringify(body), headers, credentials: "omit",
        mode: "same-origin", redirect: "error", cache: "no-store", signal: controller.signal,
      });
      result = await response.json();
    }
  } catch {
    throw Error("offlineFail");
  } finally {
    clearTimeout(timeout);
  }
  if (response.status === 401) {
    if (!peer) throw Error("invalidPair");
    await clearPair(peer);
    if (sheet.open) closeSheet();
    throw Error("expired");
  }
  if (!response.ok) throw Error(result?.error || "protocol");
  return result;
}

function clearPair(peer) {
  return commit(current => {
    if (current.peer?.token !== peer.token) throw Error("changed");
    forget(current);
  });
}

async function pair() {
  const input = $("code").value.trim();
  const options = native ? invitation(input) : { code: input };
  const { code } = options;
  const name = $("name").value.trim();
  if (!/^[\w-]{24}$/.test(code) || !name || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) throw Error("invalidPair");
  if (native) notify(t("awaitApproval"));
  const result = await request("pair", { ...options, deviceName: name });
  if (native && !["read", "append"].includes(result?.access)) throw Error("protocol");
  const peer = paired(result, name);
  if (native) peer.origin = options.origin;
  try {
    await commit(current => {
      if (current.peer) throw Error("changed");
      current.peer = peer;
    });
  } catch {
    // The one-time code may have been consumed despite the local failure.
    await request("revoke", {}, peer).catch(() => {});
    throw Error("pairingLost");
  }
  closeSheet();
  return t("pairOk");
}

async function sync(initial, ids) {
  let peer = initial;
  let changes = [];
  if (ids.length) await commit(current => { changes = prepare(current, peer, ids); });
  let received = 0;
  for (let i = 0; i < 10; i++) {
    let page;
    try {
      page = await request("sync", { cursor: peer.cursor, changes }, peer);
      await commit(current => {
        const size = current.notes.size;
        applyPage(current, peer, changes, page);
        received += current.notes.size - size;
      });
    } catch (error) {
      if (changes.length && ["offlineFail", "unavailable", "storage", "protocol"].includes(error.message)) throw Error("receipt");
      if (i > 0 && error.message !== "expired") error.progress = t("summary", ids.length, received);
      throw error;
    }
    if (sheet.open) closeSheet();
    changes = [];
    peer = state.peer;
    if (!peer.hasMore) break;
  }
  return (received || ids.length ? t("summary", ids.length, received) : t("unchanged"))
    + (peer.hasMore ? " " + t("partial") : "");
}

$("receive").onclick = () => perform("receiving", () => sync(state.peer, []));
$("confirm").onclick = () => {
  if (mode === "reader") return bookmark(state.notes.get(activeId));
  if (mode === "compose") return perform("saving", async () => {
    const note = noteFrom($("text").value);
    await commit(current => {
      if (current.notes.has(note.id)) throw Error("id_conflict");
      current.notes.set(note.id, note);
    });
    closeSheet();
    tab = "library";
    $("query").value = "";
    scrollTo(0, 0);
    return t("added");
  });
  if (mode === "pair") return perform("working", pair);
  if (mode === "send") return perform("receiving", () => sync(targetPeer, [...selected]));
  return perform("working", async () => {
    const revoke = mode === "disconnect";
    if (revoke && (await request("revoke", {}, targetPeer))?.ok !== true) throw Error("protocol");
    if (!revoke && native && (await request("forget", {}, targetPeer))?.ok !== true) throw Error("protocol");
    await clearPair(targetPeer);
    closeSheet();
    return t(revoke ? "revoked" : "forgotten");
  });
};
