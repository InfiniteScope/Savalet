import { t, locale } from "./i18n.js";
import { applyPage, canSend, chatBody, chatThread, confirmPeer, DEFAULT_RELAY, forget, invitation, matches,
  MAX_MESSAGE, MAX_TEXT, noteFrom, openLibrary, PAGE_SIZE, paired, prepare, recordTransport, saveReply, transact } from "./library.js";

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
let chatPeer, threadId, sending, lastShown, unsaved, chatError = "";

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

function connectionLabel(peer) {
  if (!peer?.fingerprint) return peer?.origin ?? (native ? "" : location.origin);
  const transport = peer.transport === "relay" ? t("viaRelay", peer.relayHost ?? DEFAULT_RELAY)
    : peer.transport === "direct" ? t("viaDirect")
    : peer.relayHost ? t("autoRoute", peer.relayHost) : t("directOnly");
  return transport + " · " + peer.fingerprint;
}

function renderSync() {
  const peer = state.peer;
  $("pair-status").textContent = t(peer?.confirmRequired ? "pendingConfirm" : peer ? "connected" : "disconnected");
  $("peer-address").textContent = connectionLabel(peer);
  $("device").textContent = peer ? peer.deviceName + " · " + peer.libraryId.slice(0, 8) : "";
  $("sync-time").textContent = !peer || peer.confirmRequired ? "" : peer.lastSync ? t("syncTime", stamp(peer.lastSync)) : t("never");
  $("connect").hidden = !!peer;
  $("pair-actions").hidden = !peer;
  $("pending-confirmation").hidden = !peer?.confirmRequired;
  $("paired").hidden = !peer || !!peer.confirmRequired;
  $("chat-access").textContent = peer?.chat ? t("chatTo", peer.chatTarget) : t("noChat");
  $("receive").textContent = t(peer?.hasMore ? "resume" : "receive");
  const count = list().filter(note => canSend(note, peer)).length;
  $("choose").textContent = peer?.access === "read" ? t("readOnly") : t("choose", count);
  $("choose").disabled = count === 0;
}

function alignChat() {
  const peer = state.peer;
  const changed = chatPeer?.token !== peer?.token || chatPeer?.chatTarget !== peer?.chatTarget
    || chatPeer?.deviceId !== peer?.deviceId || chatPeer?.libraryId !== peer?.libraryId;
  if (!changed && (!threadId || state.chats.some(item => item.id === threadId))) return;
  chatPeer = peer;
  sending = lastShown = unsaved = undefined;
  threadId = changed ? state.chats[0]?.id : undefined;
  $("message").value = chatError = "";
  $("history").replaceChildren();
  $("messages").replaceChildren();
  $("chat-target").textContent = $("chat-status").textContent = "";
}

function updateComposer() {
  const message = $("message").value;
  $("chat-send").disabled = !!sending || !message.trim() || message.length > MAX_MESSAGE;
  $("chat-send").textContent = t(unsaved ? "saveReply" : chatError ? "retry" : "ask");
  $("message").readOnly = !!sending;
  const status = $("chat-status");
  const long = message.length > MAX_MESSAGE;
  status.hidden = !sending && !chatError && !long;
  status.classList.toggle("error", !!chatError || long);
  status.textContent = sending ? t(unsaved ? "saving" : "waiting") : long ? t("invalidMessage") : chatError;
}

function renderChat() {
  const peer = state.peer;
  const allowed = !!peer?.chat && !peer.confirmRequired;
  $("chat-locked").hidden = allowed;
  $("chat-ready").hidden = !allowed;
  if (!allowed) {
    $("chat-help").textContent = t(!native ? "browserChat" : peer?.confirmRequired ? "confirmHelp" : peer ? "chat_disabled" : "needPair");
    $("chat-connect").textContent = t(!native || peer ? "sync" : "connect");
    return;
  }
  $("chat-target").textContent = t("chatTo", peer.chatTarget);
  const thread = state.chats.find(item => item.id === threadId);
  const choices = state.chats.map(item =>
    new Option(Array.from(item.messages[0].content).slice(0, 36).join(""), item.id));
  $("history").replaceChildren(new Option(t("newChat"), ""), ...choices);
  $("history").value = threadId ?? "";
  $("history").disabled = !!sending || !choices.length;
  $("new-chat").disabled = $("delete-chat").disabled = !!sending || !thread;
  const log = $("messages");
  if (lastShown !== thread?.messages || !log.childElementCount) {
    lastShown = thread?.messages;
    if (!thread) log.replaceChildren(element("p", t("chatEmpty"), "chat-empty"));
    else log.replaceChildren(...thread.messages.map(({ role, content }) => {
      const line = element("div", "", role);
      line.append(element("small", role === "user" ? t("you") : "Savalet"), element("div", content));
      line.lastChild.dir = "auto";
      return line;
    }));
    if (thread) log.lastElementChild.scrollIntoView({ block: "nearest" });
  }
  updateComposer();
}

function switchChat(next) {
  if (busy || sending || ($("message").value && !window.confirm(t("discard")))) {
    $("history").value = threadId ?? "";
    return;
  }
  notify();
  threadId = next;
  unsaved = undefined;
  $("message").value = chatError = "";
  renderChat();
  $("message").focus();
}

$("history").onchange = () => switchChat($("history").value || undefined);
$("new-chat").onclick = () => switchChat();
$("chat-connect").onclick = () => !native || state.peer ? navigate("sync") : openSheet("pair");
$("delete-chat").onclick = () => openSheet("deleteChat", threadId);
$("message").oninput = () => { unsaved = undefined; chatError = ""; updateComposer(); };
$("message").onkeydown = event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    $("chat-form").requestSubmit();
  }
};
$("chat-form").onsubmit = async event => {
  event.preventDefault();
  if (sending || busy || tab !== "chat" || !state.peer?.chat || !$("message").value.trim()) return;
  const peer = state.peer;
  const id = unsaved?.id ?? threadId ?? crypto.randomUUID();
  const length = unsaved?.length ?? lastShown?.length ?? 0;
  const turn = sending = { id };
  chatError = "";
  notify();
  updateComposer();
  try {
    // Check for revocation, deletion or a new turn in another tab, including
    // browsers without BroadcastChannel. A slow model need not block notes.
    const current = await transact(db, undefined, state);
    if (turn !== sending) return;
    const body = chatBody(current, peer, id, length, $("message").value);
    const reply = unsaved?.reply ?? await request("chat", body, peer);
    if (turn !== sending) return;
    unsaved = { id, length, reply };
    await commit(latest => {
      saveReply(latest, peer, id, length, body.message, reply?.text);
      recordTransport(latest, reply);
    });
    if (turn !== sending) return;
    unsaved = undefined;
    threadId = id;
    $("message").value = "";
  } catch (error) {
    if (turn !== sending) return;
    if (error.message !== "storage") unsaved = undefined;
    if (error.message === "expired") notify(t("expired"), true);
    else if (error.message === "changed" || error.message === "chat_disabled") {
      chatError = t(error.message);
      void refresh();
    } else chatError = t(unsaved ? "replyNotSaved" : error.message);
  } finally {
    if (turn === sending) {
      sending = undefined;
      if (tab === "chat" || tab === "sync" || !state.peer) render();
    }
  }
};

function render() {
  ordered = undefined;
  alignChat();
  $("title").textContent = t(tab);
  for (const button of tabs) button.setAttribute("aria-current", button.dataset.tab === tab ? "page" : "false");
  $("sync").hidden = tab !== "sync";
  $("chat").hidden = tab !== "chat";
  $("shelf").hidden = tab === "sync" || tab === "chat";
  if (tab === "sync") renderSync();
  else if (tab === "chat") renderChat();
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
    const firstOpen = !state;
    state = await transact(db, undefined, state);
    if (firstOpen && state.peer?.confirmRequired) tab = "sync";
    if (sheet.open && ((mode === "reader" && !state.notes.has(activeId))
      || (targetPeer && targetPeer.token !== state.peer?.token) || (mode === "pair" && state.peer)
      || (mode === "deleteChat" && !state.chats.some(item => item.id === activeId)))) {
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
  if (dirty() || $("message").value) { event.preventDefault(); event.returnValue = true; }
});
function closeSheet() {
  sheet.close();
  $("text").value = $("code").value = $("content").textContent = "";
  $("trust-relay").checked = false;
  $("relay-details").hidden = true;
  $("relay-host").textContent = $("target").textContent = "";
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
  const protectedAction = ["send", "forget", "disconnect", "deleteChat"].includes(mode);
  targetPeer = protectedAction ? state.peer : null;
  $("target").textContent = protectedAction ? connectionLabel(targetPeer) + " · " + targetPeer.libraryId.slice(0, 8)
    : mode === "pair" && !native ? location.origin : "";
  $("warning").textContent = mode === "pair" && native ? t("nativeWarning")
    : protectedAction || mode === "pair" ? t(mode + "Warning") : "";
  $("confirm").classList.toggle("destructive", ["forget", "disconnect", "deleteChat"].includes(mode));
  $("confirm").disabled = false;
  $("confirm").textContent = t(mode === "compose" ? "save" : title);
  $("cancel").textContent = t(mode === "reader" ? "close" : "cancel");
  if (mode === "compose") updateLength();
  if (mode === "pair") {
    $("name").value = t("phone");
    $("scan").hidden = !native;
    $("confirm").disabled = true;
  }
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
  if (mode === "pair") $(native ? "scan" : "code").focus();
}

$("add").onclick = () => openSheet("compose");
$("connect").onclick = () => openSheet("pair");
$("choose").onclick = () => openSheet("send");
$("disconnect").onclick = () => openSheet("disconnect");
$("forget").onclick = () => openSheet("forget");
const fingerprint = pin => pin.slice(0, 8) + "…" + pin.slice(-8);
const needsConsent = options => !!options.relayHost && options.relayHost !== DEFAULT_RELAY;
$("trust-relay").onchange = () => { $("confirm").disabled = !$("trust-relay").checked; };
$("code").oninput = () => {
  notify();
  $("confirm").disabled = !$("code").value.trim();
  if (!native) return;
  $("trust-relay").checked = false;
  $("relay-details").hidden = true;
  $("warning").textContent = t("nativeWarning");
  try {
    const options = invitation($("code").value);
    let label = options.origin;
    if (options.origins) {
      const relayOnly = options.origins.every(origin => origin.startsWith("https://127.0.0.1:"));
      label = options.relayId ? t(relayOnly ? "relayOnly" : "autoRoute", options.relayHost) : t("directOnly");
      $("relay-details").hidden = !options.relayId;
      $("relay-consent").hidden = !needsConsent(options);
      $("relay-host").textContent = needsConsent(options) ? t("trustRelay", options.relayHost) : "";
      $("confirm").disabled = needsConsent(options);
    } else $("warning").textContent = t("legacyRoute") + " " + t("nativeWarning");
    $("target").textContent = label + " · " + t("fingerprint", fingerprint(options.pin));
  } catch { $("target").textContent = ""; }
};
$("scan").onclick = () => perform("scanning", async () => {
  $("code").value = "";
  $("code").oninput();
  notify(t("scanning"));
  const result = await request("scan", {});
  if (typeof result?.invitation !== "string") throw Error("invalidInvitation");
  invitation(result.invitation);
  $("code").value = result.invitation.trim();
  $("code").oninput();
  $("target").scrollIntoView({ block: "nearest" });
  return t("verify");
});

async function request(action, body, peer) {
  const headers = { "Content-Type": "application/json" };
  if (peer) headers.Authorization = "Bearer " + peer.token;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), action === "chat" ? 90000 : 12000);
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
    if (sheet.open && targetPeer?.token === peer.token) closeSheet();
    throw Error("expired");
  }
  if (!response.ok) {
    const reason = result?.error;
    if (reason === "invalid_invitation") throw Error("invalidInvitation");
    if (reason === "delivery_unknown") {
      const message = { pair: "pairLost", confirm: "confirmLost", chat: "chatLost", revoke: "revokeLost" }[action];
      throw Error(message || (body.changes?.length ? "receipt" : "unavailable"));
    }
    if (reason === "unavailable" && native && !body.changes?.length) {
      if (body.relayId || peer?.relayHost) throw Error("relay_unavailable");
      if (body.origins || peer?.fingerprint) throw Error("directUnavailable");
      if (body.origin || peer?.origin) throw Error("legacyUnavailable");
    }
    throw Error(reason || "protocol");
  }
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
  if (needsConsent(options) && (!$("trust-relay").checked || $("relay-host").textContent !== t("trustRelay", options.relayHost)))
    throw Error("consentRequired");
  if (!/^[\w-]{24}$/.test(code) || !name || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) throw Error("invalidPair");
  if (native) notify(t("awaitApproval"));
  const result = await request("pair", { ...options, deviceName: name });
  if (native && !["read", "append"].includes(result?.access)) throw Error("protocol");
  const peer = paired(result, name);
  if (options.origins) {
    peer.fingerprint = fingerprint(options.pin);
    peer.relayHost = options.relayHost;
  } else if (native) peer.origin = options.origin;
  try {
    await commit(current => {
      if (current.peer) throw Error("changed");
      current.peer = peer;
      current.chats = [];
    });
  } catch {
    // The one-time code may have been consumed despite the local failure.
    await request("revoke", {}, peer).catch(() => {});
    throw Error("pairingLost");
  }
  closeSheet();
  if (peer.confirmRequired) {
    const returnTo = tab;
    tab = "sync";
    render();
    notify(t("confirming"));
    $("sync").setAttribute("aria-busy", "true");
    try {
      const message = await confirmPair(peer);
      tab = returnTo;
      return message;
    } finally { $("sync").removeAttribute("aria-busy"); }
  }
  return t("pairOk");
}

async function confirmPair(peer) {
  if (!peer?.confirmRequired) throw Error("changed");
  const result = await request("confirm", {}, peer);
  await commit(current => confirmPeer(current, peer, result));
  return t("pairOk");
}

async function sync(initial, ids) {
  if (!initial || initial.confirmRequired) throw Error("changed");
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

$("reconfirm").onclick = () => perform("confirming", () => confirmPair(state.peer));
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
  if (mode === "deleteChat") return perform("saving", async () => {
    await commit(current => {
      chatThread(current, targetPeer, activeId, lastShown.length);
      current.chats = current.chats.filter(item => item.id !== activeId);
    });
    closeSheet();
    return t("chatDeleted");
  });
  if (mode !== "disconnect" && mode !== "forget") return;
  return perform("working", async () => {
    const revoke = mode === "disconnect";
    if (revoke && (await request("revoke", {}, targetPeer))?.ok !== true) throw Error("protocol");
    if (!revoke && native && (await request("forget", {}, targetPeer))?.ok !== true) throw Error("protocol");
    await clearPair(targetPeer);
    closeSheet();
    return t(revoke ? "revoked" : "forgotten");
  });
};
