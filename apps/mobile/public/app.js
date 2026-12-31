import { localAvailable } from "./offline.js";
import { phoneLink } from "./link.js";
import { capabilities, authorizeWorkspaces } from "./library.js";
import { t, locale } from "./i18n.js";
import { renderMarkdown, copyButton } from "./markdown.js";
import { toolEvent, toolTrace, updateMode } from "./agent.js";
import { profilePanel } from "./profile.js";
import { transferPanel } from "./transfer.js";
import { insightPanel } from "./insights.js";
import { capturePanel, revisit } from "./capture.js";
import { knowledgePanel } from "./knowledge.js";
import { applyPage, canSend, chatBody, chatThread, confirmPeer, DEFAULT_RELAY, forget, invitation, matches, readOffline,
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
let attachment, lastThinking;
let useAgent = false;
let selection, localMessages = [], inboxPeer;
const link = phoneLink({
  peer: () => state?.peer,
  changed: () => {
    connection();
    if (!state) return;
    knowledge.linkChanged();
    if (tab === "sync") renderSync();
    if (tab === "chat" && !busy && !sending) renderChat();
  },
  pending: value => { $("revoke-status").hidden = !value; },
  deliver: () => request("deliver_revocations", {}),
  async check(peer) {
    if (busy || sending || $("refresh-access").disabled) return;
    const result = await request("confirm", {}, peer);
    if (!result.ok || !result.capabilities || state.peer !== peer) return;
    const flags = capabilities(result.capabilities);
    if (JSON.stringify(flags) === JSON.stringify(peer.capabilities) && peer.transport === result.transport) return;
    await commit(s => {
      if (s.peer?.token !== peer.token || JSON.stringify(s.peer.capabilities) !== JSON.stringify(peer.capabilities)) throw Error("changed");
      s.peer = { ...s.peer, capabilities: flags };
      if (!flags.knowledge) authorizeWorkspaces(s, peer, []);
      recordTransport(s, result);
    });
    render();
  },
});
$("retry-revoke").onclick = () => link.flush();
$("open-kb").onclick = () => navigate("knowledge");
const profile = profilePanel({ state: () => state, request, native, notify,
  connect: () => !native || state.peer ? navigate("sync") : openSheet("pair") });
let profilePeer;
$("open-profile").hidden = !native;
$("open-profile").setAttribute("aria-label", locale === "en" ? "Profile" : "用户画像");
$("open-profile").onclick = () => { if (state && !busy) profile.open(); };
const transfer = transferPanel({ state: () => state, request, native, commit, render, notify });
const capture = capturePanel({
  request, native, canOpen: () => !!state && !busy && !document.querySelector("dialog[open]"),
  compose: text => { openSheet("compose"); $("text").value = text; updateLength(); },
  filter: value => { $("query").value = value; renderList(); },
});
const knowledge = knowledgePanel({
  onReader: transfer.onReader,
  isOffline: () => !navigator.onLine || link.label() === "pcOffline",
  canAttachLocal: () => !sending && !unsaved,
  attachLocal: (scope, label) => {
    if (busy || sending || unsaved) return;
    selection = "local";
    useAgent = false;
    attachment = { scope, label, local: true };
    navigate("chat");
    $("message").focus();
  },
  native, state: () => state, request, commit, render, icon, element,
  getText: (peer, item) => readOffline(db, peer, item),
  canAttach: () => !sending && !unsaved && !!state.peer?.chat && !!state.peer.capabilities?.stream,
  connect: () => !native || state.peer ? navigate("sync") : openSheet("pair"),
  attach: (scope, label) => {
    if (sending || busy || unsaved) return;
    if (!allowMovingDraft()) return;
    if (selection === "local") selection = undefined;
    attachment = { scope, label };
    navigate("chat");
    $("message").focus();
  },
});

const insights = insightPanel({
  native, state: () => state, list, commit, request, element, stamp,
  canShow: () => !!state && tab === "library" && !$("query").value.trim(),
  getText: (peer, item) => readOffline(db, peer, item),
  read: id => openSheet("reader", id),
  document: item => knowledge.openDocument(item, true),
  suggest: topic => profile.open(topic),
  compose: text => {
    openSheet("compose");
    $("text").value = text;
    updateLength();
    capture.inspect(text);
  },
});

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
  const local = native && state?.peer ? state.peer.confirmRequired ? "pendingConfirm" : link.label()
    : shellStatus === "ready" ? "ready" : "local";
  $("connection").textContent = t(!navigator.onLine ? "offline" : local);
  $("connection").classList.toggle("offline", !navigator.onLine || local === "pcOffline");
  $("offline-state").textContent = t(shellStatus);
}
window.addEventListener("online", connection);
window.addEventListener("offline", () => native ? link.resume() : connection());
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

function icon(name) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  node.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(node.namespaceURI, "use");
  use.setAttribute("href", "#i-" + name);
  node.append(use);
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
  mark.append(icon("save"));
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
  capture.interests(list(), query, tab === "library");
  insights.sync();
  $("notes").replaceChildren(...found.slice(0, limit).map(row));
  $("count").textContent = found.length === 1 ? t("singleNote") : t("count", found.length);
  $("load-more").hidden = found.length <= limit;
  $("add").hidden = !found.length;
  $("list-head").hidden = !found.length && $("insight-open").hidden;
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
  $("pair-status").textContent = t(peer?.confirmRequired ? "pendingConfirm" : peer ? link.label() : "disconnected");
  $("peer-address").textContent = connectionLabel(peer && link.route() ? { ...peer, transport: link.route() } : peer);
  $("open-kb").hidden = !native || !peer?.capabilities?.knowledge;
  $("revoke-status").hidden = !native || !link.pending();
  if (peer?.token !== inboxPeer) {
    inboxPeer = peer?.token;
    $("inbox").open = !peer?.canRetire;
  }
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
  localMessages = [];
  selection = undefined;
  sending = lastShown = unsaved = attachment = lastThinking = undefined;
  useAgent = false;
  threadId = changed ? state.chats[0]?.id : undefined;
  $("message").value = chatError = "";
  $("history").replaceChildren();
  $("messages").replaceChildren();
  $("chat-target").textContent = $("chat-status").textContent = "";
}

function hasLocal() {
  return native && localAvailable(state);
}
function defaultRoute() {
  const peer = state.peer;
  if (attachment) return attachment.local ? "local" : "attached";
  if (selection) return selection;
  if (hasLocal() && (!peer?.chat || peer.confirmRequired || (!useAgent && !unsaved && link.label() === "pcOffline"))) return "local";
  return peer?.capabilities?.autoKnowledge && peer.capabilities.stream ? "auto" : "pc";
}
function allowMovingDraft() {
  return defaultRoute() !== "local" || !$("message").value.trim() ||
    window.confirm(locale === "en" ? "Move this draft to computer chat?" : "将本机草稿带到电脑对话？");
}
$("chat-route").onchange = () => {
  if (sending || unsaved) return;
  const next = $("chat-route").value;
  // A question composed on the phone cannot move to a remote model on reconnect.
  if (next !== "local" && !allowMovingDraft()) {
    updateComposer();
    return;
  }
  selection = next;
  useAgent = false;
  attachment = undefined;
  lastShown = undefined;
  chatError = "";
  renderChat();
};
function updateComposer() {
  const route = defaultRoute();
  const local = route === "local";
  const select = $("chat-route");
  select.hidden = !native || !state.peer?.chat || state.peer?.confirmRequired;
  select.disabled = !!sending || !!unsaved;
  select.options[3].hidden = route !== "attached";
  select.options[0].hidden = !state.peer?.capabilities?.autoKnowledge;
  select.value = route;
  $("history").hidden = $("delete-chat").hidden = local;
  $("local-label").hidden = !local;
  $("pc-access").hidden = !local || !!state.peer?.chat && !state.peer.confirmRequired;
  $("pc-access").textContent = t(!state.peer ? "connect" : state.peer.confirmRequired ? "retryConfirm" : "sync");
  const message = $("message").value;
  $("chat-send").disabled = !!sending || !message.trim() || message.length > MAX_MESSAGE;
  const retry = unsaved || chatError;
  const send = $("chat-send");
  send.querySelector("span").textContent = retry ? t(unsaved ? "saveReply" : "retry") : "";
  send.setAttribute("aria-label", retry ? send.textContent : t("ask"));
  send.querySelector("svg").toggleAttribute("hidden", !!retry);
  send.hidden = !!sending?.streaming;
  $("chat-stop").hidden = !sending?.streaming;
  $("chat-stop").disabled = !!sending?.stopping;
  $("message").readOnly = !!sending;
  $("message").placeholder = t(sending ? "waiting" : local ? "localPrompt" : "message");
  $("message").rows = 1;
  if (message) $("message").rows = Math.min(4, Math.max(1, Math.round(($("message").scrollHeight - 16) / 24)));
  $("history").disabled = !!sending || !state.chats.length;
  $("delete-chat").disabled = !!sending || !threadId;
  $("new-chat").disabled = !!sending || (local ? !localMessages.length : !threadId);
  $("chat-attach").disabled = !!sending || !!unsaved;
  $("chat-attach").hidden = local || !state.peer?.capabilities?.stream;
  $("chat-source").hidden = !attachment;
  $("chat-source").disabled = !!sending || !!unsaved;
  $("chat-source").querySelector("span").textContent = attachment?.label ?? "";
  updateMode(state.peer, useAgent, !!sending || !!unsaved, !!attachment || route === "auto");
  if (local) {
    $("agent-toggle").hidden = true;
    $("chat-target").textContent = t("localHint");
  }
  const status = $("chat-status");
  const long = message.length > MAX_MESSAGE;
  status.hidden = (!sending || !!sending.text && !sending.stopping) && !chatError && !long;
  status.classList.toggle("error", !!chatError || long);
  status.textContent = sending ? t(unsaved ? "saving" : sending.stopping ? "stopping" : sending.status ?? "waiting")
    : long ? t("invalidMessage") : chatError;
}

function thought(text, expanded = false) {
  const section = element("details", "", "thinking");
  section.open = expanded;
  section.hidden = !text;
  section.append(element("summary", t("thinking")), element("div", text));
  return section;
}

function bubble(message) {
  const { role, content } = message;
  const line = element("div", "", role);
  if (role === "user") {
    const user = element("div", content, "question");
    user.dir = "auto";
    line.append(user);
    return line;
  }
  if (message === lastThinking?.message) line.append(thought(lastThinking.text));
  toolTrace(line, message.tools);
  const answer = element("div");
  answer.dir = "auto";
  if (message.local) {
    answer.className = "local-answer";
    answer.textContent = content;
  } else renderMarkdown(answer, content);
  line.append(answer);
  if (message.sources?.length) {
    const sources = element("div", "", "sources");
    for (const [index, item] of message.sources.entries()) {
      const source = element("button");
      source.append(element("small", String(index + 1)), element("span", item.title));
      if (item.partial) source.append(element("small", t("excerpt")));
      source.append(icon("next"));
      source.onclick = () => message.local && item.noteId ? openSheet("reader", item.noteId) : knowledge.openDocument(item, !!message.local);
      sources.append(source);
    }
    line.append(sources);
  }
  const actions = element("div", "", "answer-actions");
  const copy = copyButton(t("copy"), content, "link");
  const quote = element("button", t("quote"), "link");
  quote.onclick = () => {
    if (sending || unsaved) return;
    const box = $("message");
    const quoted = (box.value ? box.value + "\n" : "") + content.replace(/^/gm, "> ") + "\n";
    if (quoted.length > MAX_MESSAGE) { notify(t("longQuote"), true); return; }
    box.value = quoted;
    box.oninput();
    box.focus();
  };
  actions.append(copy, quote);
  line.append(actions);
  return line;
}

function streamEvent(detail) {
  const turn = sending;
  if (!turn?.streaming || turn.stopping || turn.requestId !== detail?.requestId) return;
  const event = detail.event;
  if (typeof event?.text !== "string") return;
  if (event.type === "text") turn.text += event.text;
  else if (event.type === "thinking") turn.thinking += event.text;
  else if (event.type === "status" && ["retrieving", "generating", "retrying_tools"].includes(event.text)) {
    turn.status = event.text;
    if (event.text === "retrying_tools") turn.reset = true;
  }
  else if (event.type === "tool" && turn.agent) toolEvent(turn, event.text);
  else return;
  if (turn.reset) {
    turn.text = "";
    turn.drawn = 0;
    turn.delta?.replaceChildren();
    turn.reset = false;
  }
  if (turn.frame) return;
  // Coalesce bursts before parsing Markdown; the completed reply is authoritative.
  turn.frame = setTimeout(() => {
    turn.frame = undefined;
    if (turn !== sending || !turn.streaming || tab !== "chat") return;
    showProgress(turn);
  }, turn.drawn || turn.thoughtLength ? 140 : 0);
}
if (native) {
  window.addEventListener("savalet:mobile-stream", event => streamEvent(event.detail));
  window.addEventListener("message", event => {
    if (typeof event.data !== "string" || !sending?.streaming) return;
    try {
      const frame = JSON.parse(event.data);
      if (frame?.channel === "savalet:mobile-stream") streamEvent(frame.detail);
    } catch { /* Other WebView messages are unrelated. */ }
  });
}

function nearBottom(log) {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 64;
}

function showProgress(turn) {
  const log = $("messages");
  // Sending a question starts at the new turn, even if the previous reply was
  // taller than the viewport. Subsequent frames respect scrolling back to read.
  const pinned = !turn.live || nearBottom(log);
  if (!log.contains(turn.live)) {
    log.querySelector(".chat-empty")?.remove();
    const section = turn.live = element("div", "", "live");
    const reasoning = turn.reasoning = thought("", turn.expanded ?? true);
    reasoning.ontoggle = () => { turn.expanded = reasoning.open; };
    const delta = turn.delta = element("div", "", "stream");
    turn.drawn = turn.thoughtLength = 0;
    section.append(bubble({ role: "user", content: turn.message }), reasoning, delta);
    log.append(section);
  }
  toolTrace(turn.live, turn.tools, turn.delta);
  if (turn.thinking) {
    const box = turn.reasoning.lastChild;
    const follow = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    turn.reasoning.hidden = false;
    box.append(turn.thinking.slice(turn.thoughtLength ?? 0));
    turn.thoughtLength = turn.thinking.length;
    if (follow) box.scrollTop = box.scrollHeight;
  }
  if (turn.text && turn.drawn !== turn.text.length) {
    if (turn.text.length < 12000) renderMarkdown(turn.delta, turn.text);
    else if (!turn.drawn || turn.drawn < 12000) {
      turn.delta.classList.remove("sv-md");
      turn.delta.textContent = turn.text;
    } else turn.delta.append(turn.text.slice(turn.drawn));
    turn.drawn = turn.text.length;
  }
  $("chat-status").hidden = !!turn.text && !turn.stopping;
  $("chat-status").textContent = t(turn.stopping ? "stopping" : turn.status ?? "waiting");
  if (pinned) log.scrollTop = log.scrollHeight;
}

function renderChat(readingPosition) {
  const peer = state.peer;
  const allowed = !!peer?.chat && !peer.confirmRequired || hasLocal();
  $("chat-locked").hidden = allowed;
  $("chat-ready").hidden = !allowed;
  if (!allowed) {
    $("chat-help").textContent = t(!native ? "browserChat" : peer?.confirmRequired ? "confirmHelp" : peer ? "chat_disabled" : "needPair");
    $("chat-connect").textContent = t(!native || peer ? "sync" : "connect");
    return;
  }
  const local = defaultRoute() === "local";
  const thread = local ? localMessages.length ? { messages: localMessages } : null
    : state.chats.find(item => item.id === threadId);
  const choices = state.chats.map(item =>
    new Option(Array.from(item.messages[0].content).slice(0, 36).join(""), item.id));
  $("history").replaceChildren(new Option(t("newChat"), ""), ...choices);
  $("history").value = threadId ?? "";
  const log = $("messages");
  if (lastShown !== thread?.messages || !log.childElementCount || log.dataset.route !== defaultRoute()) {
    log.dataset.route = defaultRoute();
    lastShown = thread?.messages;
    if (!thread) {
      const intro = element("div", "", "chat-empty");
      intro.append(icon("chat"), element("h2", t(local ? "localTitle" : "chatGreeting")), element("p", t(local ? "localHint" : "chatEmpty")));
      log.replaceChildren(intro);
    } else log.replaceChildren(...thread.messages.map(bubble));
    if (readingPosition !== undefined) log.scrollTop = readingPosition;
    else if (thread) log.lastElementChild.scrollIntoView({ block: "nearest" });
  }
  updateComposer();
  if (sending) showProgress(sending);
}

function switchChat(next) {
  if (busy || sending || ($("message").value && !window.confirm(t("discard")))) {
    $("history").value = threadId ?? "";
    return;
  }
  notify();
  threadId = next;
  useAgent = false;
  unsaved = attachment = lastThinking = undefined;
  $("message").value = chatError = "";
  renderChat();
  $("message").focus();
}

$("history").onchange = () => switchChat($("history").value || undefined);
$("new-chat").onclick = () => {
  if (defaultRoute() !== "local") return switchChat();
  if (sending || ($("message").value && !window.confirm(t("discard")))) return;
  localMessages = [];
  attachment = undefined;
  selection = undefined;
  $("message").value = chatError = "";
  if (defaultRoute() !== "local") threadId = undefined;
  renderChat();
};
$("chat-attach").onclick = () => navigate("knowledge");
$("agent-toggle").onclick = () => {
  if (sending || unsaved) return;
  if (!useAgent && !state.peer?.capabilities?.agent) { notify(t("agent_disabled"), true); return; }
  useAgent = !useAgent;
  chatError = "";
  updateComposer();
};
$("chat-source").onclick = () => { attachment = undefined; renderChat(); };
$("chat-stop").onclick = async () => {
  const turn = sending;
  if (!turn?.streaming || turn.stopping) return;
  turn.stopping = true;
  updateComposer();
  try { await request("cancel", {}, state.peer, turn.requestId); }
  catch {
    if (turn !== sending) return;
    turn.stopping = false;
    updateComposer();
    notify(t("stopFailed"), true);
  }
};
$("pc-access").onclick = $("chat-connect").onclick = () => !native || state.peer ? navigate("sync") : openSheet("pair");
$("delete-chat").onclick = () => openSheet("deleteChat", threadId);
$("message").oninput = () => { unsaved = undefined; chatError = ""; updateComposer(); };
$("message").onkeydown = event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    $("chat-form").requestSubmit();
  }
};
async function localAnswer(turn) {
  selection = "local";
  const result = await knowledge.answer(turn.message, attachment?.scope, () => turn !== sending);
  if (turn !== sending) return;
  localMessages = [...localMessages.slice(-18), { role: "user", content: turn.message },
    { role: "assistant", local: true, content: result.text, sources: result.sources }];
  attachment = undefined;
}
$("message").addEventListener("input", () => {
  if ($("message").value && defaultRoute() === "local") selection = "local";
});
$("chat-form").onsubmit = async event => {
  event.preventDefault();
  const route = defaultRoute();
  if (sending || busy || tab !== "chat" || (route !== "local" && !state.peer?.chat) || !$("message").value.trim()) return;
  const peer = state.peer;
  const id = unsaved?.id ?? threadId ?? crypto.randomUUID();
  const length = unsaved?.length ?? lastShown?.length ?? 0;
  const turn = sending = { id, message: $("message").value, text: "", thinking: "", requestId: crypto.randomUUID() };
  chatError = "";
  $("message").value = "";
  notify();
  updateComposer();
  showProgress(turn);
  try {
    // Check for revocation, deletion or a new turn in another tab, including
    // browsers without BroadcastChannel. A slow model need not block notes.
    const current = await transact(db, undefined, state);
    if (turn !== sending) return;
    if (route === "local") {
      if (!hasLocal()) throw Error("localMissing");
      await localAnswer(turn);
      return;
    }
    const body = chatBody(current, peer, id, length, turn.message);
    turn.streaming = !!peer.capabilities?.stream && native && !unsaved;
    if (useAgent && !unsaved) {
      if (!turn.streaming || !current.peer.capabilities?.agent) throw Error("agent_disabled");
      body.agent = turn.agent = true;
    }
    if (attachment && !unsaved) {
      if (!turn.streaming || (attachment.scope.workspaceId && current.peer.workspaces &&
        !current.peer.workspaces.includes(attachment.scope.workspaceId))) throw Error("knowledge_changed");
      body.knowledge = attachment.scope;
    } else if (route === "auto" && !unsaved) {
      if (!turn.streaming || !current.peer.capabilities?.autoKnowledge) throw Error("knowledge_changed");
      body.autoKnowledge = true;
      body.knowledge = {};
    }
    updateComposer();
    const reply = unsaved?.reply ?? (turn.streaming
      ? await request("chat-stream", body, peer, turn.requestId) : await request("chat", body, peer));
    if (turn !== sending) return;
    if (turn.stopping) throw Error("cancelled");
    if (turn.streaming && reply?.type !== "done") throw Error(reply?.error || "stream_interrupted");
    turn.streaming = false;
    unsaved = { id, length, reply };
    updateComposer();
    await commit(latest => {
      saveReply(latest, peer, id, length, body.message, reply?.text, reply?.sources, reply?.tools);
      recordTransport(latest, reply);
    });
    if (turn !== sending) return;
    unsaved = attachment = undefined;
    useAgent = false;
    lastThinking = turn.thinking ? { message: state.chats[0].messages.at(-1), text: turn.thinking } : undefined;
    threadId = id;
    $("message").value = "";
  } catch (error) {
    if (turn !== sending) return;
    // Only a pre-send connection failure can use local evidence automatically.
    // Never downgrade Agent requests or substitute sources for an explicit scope.
    if (route !== "local" && !selection && !attachment && !turn.agent && !unsaved && !turn.text &&
      !turn.stopping && hasLocal() && ["directUnavailable", "relay_unavailable", "legacyUnavailable"].includes(error.message)) {
      try { await localAnswer(turn); return; }
      catch (e) { if (turn !== sending) return; error = e; }
    }
    $("message").value = turn.message;
    if (error.message !== "storage") unsaved = undefined;
    if (error.message === "cancelled") {
      notify(t("stopped"));
    } else if (error.message === "agent_disabled") {
      // Keep the requested mode for a retry. Only the user can choose to
      // switch a failed tool task to an ordinary chat message.
      chatError = t(error.message);
    } else if (error.message === "knowledge_disabled" || error.message === "knowledge_changed") {
      chatError = t(error.message);
      try { await knowledge.invalidate(error.message, attachment?.scope.workspaceId); }
      catch { chatError = t("storage"); }
    } else if (error.message === "expired") notify(t("expired"), true);
    else if (error.message === "changed" || error.message === "chat_disabled") {
      chatError = t(error.message);
      void refresh();
    } else chatError = t(unsaved ? "replyNotSaved" : error.message);
  } finally {
    if (turn === sending) {
      const log = $("messages");
      const readingPosition = tab === "chat" && log.contains(turn.live) && !nearBottom(log)
        ? log.scrollTop : undefined;
      turn.live?.remove();
      if (turn.frame) clearTimeout(turn.frame);
      sending = undefined;
      if (tab !== "library" && tab !== "favorites" || !state.peer) render(readingPosition);
    }
  }
};

function render(readingPosition) {
  if (profilePeer !== state.peer?.token) {
    profile.reset();
    profilePeer = state.peer?.token;
    $("receipts").replaceChildren();
  }
  transfer.sync();
  connection();
  ordered = undefined;
  alignChat();
  // Local extracts are short-lived. Drop them when any source is removed,
  // bound to an upload, replaced or no longer authorized.
  if (localMessages.some(m => m.sources?.some(src => {
    if (src.noteId) {
      const note = state.notes.get(src.noteId);
      return !note?.local || !!note.libraryId;
    }
    return !state.offline.some(doc => doc.workspaceId === src.workspaceId &&
      doc.docId === src.docId && doc.version === src.version);
  }))) {
    localMessages = [];
    $("messages").replaceChildren();
  }
  if (selection === "auto" && !state.peer?.capabilities?.autoKnowledge) selection = undefined;
  if (attachment?.scope.workspaceId && state.peer?.workspaces && !state.peer.workspaces.includes(attachment.scope.workspaceId))
    attachment = undefined;
  $("title").textContent = t(tab);
  for (const button of tabs) {
    const current = button.dataset.tab === tab || (tab === "favorites" && button.dataset.tab === "library");
    button.setAttribute("aria-current", current ? "page" : "false");
  }
  $("sync").hidden = tab !== "sync";
  $("chat").hidden = tab !== "chat";
  $("knowledge").hidden = tab !== "knowledge";
  $("favorite-filter").hidden = $("shelf").hidden = !["library", "favorites"].includes(tab);
  $("favorite-filter").querySelector("span").textContent = t(tab === "favorites" ? "allNotes" : "favorites");
  $("kb-refresh").hidden = tab !== "knowledge";
  knowledge.show(tab === "knowledge");
  if ($("shelf").hidden) insights.sync();
  if (tab === "sync") renderSync();
  else if (tab === "chat") renderChat(readingPosition);
  else if (!$("shelf").hidden) renderList();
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
$("favorite-filter").onclick = () => navigate(tab === "favorites" ? "library" : "favorites");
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
    if (firstOpen) setTimeout(() => {
      capture.check();
      if (native) link.resume(true);
    }, 0);
    if (firstOpen && state.offline.length) void knowledge.verify();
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
  if (native && document.hidden) link.resume();
  if (document.visibilityState === "visible") {
    void refresh().then(() => {
      if (native) link.resume();
      if (state && (state.offline.length || tab === "knowledge")) void knowledge.verify();
    });
  }
});
window.addEventListener("online", () => { if (native) link.resume(); if (state?.offline.length) void knowledge.verify(); });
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
  if (dirty() || $("message").value || sending) { event.preventDefault(); event.returnValue = true; }
});
function closeSheet() {
  if (mode === "compose") capture.close();
  $("revisit").ontoggle = null;
  $("revisit").open = false;
  $("related-notes").replaceChildren();
  $("return-note").onclick = null;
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
$("text").oninput = () => { updateLength(); capture.inspect($("text").value); };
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

function attachRevisit(note, parentId) {
  const panel = $("revisit"), body = $("related-notes"), back = $("return-note");
  const en = locale === "en";
  function read(id, parent) {
    if (busy || !state.notes.has(id)) return;
    closeSheet();
    openSheet("reader", id, parent);
    $("sheet-title").focus();
  }
  back.hidden = !parentId || !state.notes.has(parentId);
  back.textContent = en ? "Back to original note" : "回到原笔记";
  back.onclick = () => read(parentId);
  panel.hidden = !note.local || !!note.libraryId || !insights.hasMatches(note);
  if (panel.hidden) return;
  panel.querySelector("summary").textContent = en ? "Find related local notes" : "回看相关的本机笔记";
  panel.ontoggle = () => {
    if (!panel.open || activeId !== note.id) return;
    const results = insights.related(note, () => revisit(list(), note));
    body.replaceChildren(...results.map(({ note: other, sameLink, tags, item }) => {
      const button = element("button", "", "preview");
      button.type = "button";
      const reason = sameLink ? (en ? "Same link" : "相同链接") : tags.slice(0, 2).join(" · ");
      button.append(element("strong", item?.title ?? other.text.trim().split("\n", 1)[0]),
        element("small", reason + " · " + (item ? t("knowledge") : stamp(other.createdAt))));
      button.onclick = () => {
        if (!item) return read(other.id, parentId || note.id);
        closeSheet();
        void knowledge.openDocument(item, true);
      };
      return button;
    }));
    if (!results.length) body.append(element("p", en
      ? "No strong matches in recent notes."
      : "近期笔记中没有找到足够相关的内容。"));
  };
}

function openSheet(next, id, parentId) {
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
    $("note-upload").hidden = !native || !note.local;
    $("note-upload").onclick = () => { closeSheet(); transfer.fromNote(note); };
    $("content").textContent = note.text;
    attachRevisit(note, parentId);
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

async function request(action, body, peer, requestId) {
  const report = native && !["cancel", "retire", "forget", "revoke"].includes(action) ? link.begin(peer) : () => {};
  const headers = { "Content-Type": "application/json" };
  if (peer) headers.Authorization = "Bearer " + peer.token;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), action === "chat" ? 90000 : 12000);
  let response, result;
  try {
    if (native) {
      const reply = await window.__TAURI_INTERNALS__.invoke("mobile_request", {
        action, body, handle: peer?.token ?? null, ...(requestId && { requestId }),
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
    report(false);
    throw Error("offlineFail");
  } finally {
    clearTimeout(timeout);
  }
  if (response.status === 401) {
    if (!peer) throw Error("invalidPair");
    // Background requests can expire the pairing outside perform(). Only
    // invalidate the UI once the transaction has matched the original peer.
    await clearPair(peer);
    if (sheet.open && (targetPeer?.token === peer.token || (mode === "reader" && !state.notes.has(activeId)))) {
      closeSheet();
    } else if (sheet.open && mode === "reader") {
      // A local note may still be showing titles from revoked downloads.
      $("revisit").open = false;
      $("related-notes").replaceChildren();
    }
    render();
    notify(t("expired"), true);
    throw Error("expired");
  }
  if (response.ok) report(true, result?.transport);
  else if (["unavailable", "relay_unavailable", "delivery_unknown"].includes(result?.error)) report(false);
  if (!response.ok) {
    const reason = result?.error;
    if (reason === "invalid_invitation") throw Error("invalidInvitation");
    if (reason === "delivery_unknown") {
      const message = { pair: "pairLost", confirm: "confirmLost", chat: "chatLost", "chat-stream": "chatLost", revoke: "revokeLost" }[action];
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
      current.offline = [];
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
      tab = peer.canRetire && state.peer?.capabilities?.knowledge ? "knowledge" : returnTo;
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
    let message = revoke ? "revoked" : "forgotten";
    if (native && revoke && targetPeer.canRetire) {
      // Never wait for a network round trip. The native vault retains only
      // a device-specific revocation credential with no read or chat access.
      if (!(await request("retire", {}, targetPeer))?.ok) throw Error("protocol");
      link.mark(true);
      message = "queued";
    } else {
      let forgetLocal = !revoke;
      if (revoke) {
        try {
          if (!navigator.onLine) throw Error("offlineFail");
          if (!(await request("revoke", {}, targetPeer))?.ok) throw Error("protocol");
        } catch (e) {
          if (e.message === "expired" || e.message === "changed") throw e;
          forgetLocal = true;
          message = "unconfirmed";
        }
      }
      if (forgetLocal && native && !(await request("forget", {}, targetPeer))?.ok) throw Error("protocol");
    }
    await clearPair(targetPeer);
    closeSheet();
    if (message === "queued") setTimeout(() => { if ($("notice").textContent === t("queued")) notify(); void link.flush(); }, 0);
    return t(message);
  });
};
