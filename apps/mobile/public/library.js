// Local records use a device-generated ID. A confirmed upload permanently binds
// that record to one library, even when the server's acknowledgement is lost.
export const PAGE_SIZE = 20;
export const MAX_TEXT = 8192;
export const MAX_MESSAGE = 4000;
export const DEFAULT_RELAY = "savalet.infinitescope.site";
export const MAX_OFFLINE_DOCUMENT = 1024 * 1024;
export const MAX_OFFLINE_TOTAL = 12 * MAX_OFFLINE_DOCUMENT;
const validId = value => typeof value === "string" && /^[\w-]{1,80}$/.test(value);

export function noteFrom(text) {
  const note = { id: crypto.randomUUID(), text: text.trim(), createdAt: new Date().toISOString(), local: true };
  if (!validNote(note)) throw Error("invalidNote");
  return note;
}

function validNote(note) {
  return validId(note?.id) && typeof note.text === "string" && note.text.trim().length > 0
    && note.text.length <= MAX_TEXT && !/[\0\ud800-\udfff]/u.test(note.text)
    && typeof note.createdAt === "string" && note.createdAt.length === 24
    && Number.isFinite(Date.parse(note.createdAt)) && new Date(note.createdAt).toISOString() === note.createdAt;
}

export function paired(result, deviceName) {
  if (!validId(result?.libraryId) || !validId(result.deviceId) || result.scope !== "mobile-demo"
    || (result.access !== undefined && !["read", "append"].includes(result.access))
    || (result.confirmRequired !== undefined && typeof result.confirmRequired !== "boolean")
    || (result.transport !== undefined && !["direct", "relay"].includes(result.transport))
    || typeof result.token !== "string" || !/^[\w-]{43}$/.test(result.token)) throw Error("protocol");
  // A note grant alone must never imply permission to forward messages.
  const target = result.chatTarget;
  const chat = result.chat === true && typeof target === "string" && target.trim().length > 0
    && target.length <= 512 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(target);
  return { libraryId: result.libraryId, deviceId: result.deviceId, token: result.token, deviceName,
    capabilities: capabilities(result.capabilities),
    ...(result.canRetire === true && { canRetire: true }),
    confirmRequired: result.confirmRequired === true, transport: result.transport,
    access: result.access ?? "append", cursor: 0, chat, chatTarget: chat ? target.trim() : "" };
}

export function capabilities(value) {
  return { stream: value?.stream === true, knowledge: value?.knowledge === true,
    ...(value?.autoKnowledge === true && value.knowledge === true && { autoKnowledge: true }),
    ...(value?.remembered === true && { remembered: true }),
    ...(value?.digest === true && { digest: true }),
    ...(value?.profile === true && { profile: true }), ...(value?.upload === true && { upload: true }),
    ...(value?.agent === true && { agent: true }) };
}

export function confirmPeer(state, expected, result) {
  if (!state.peer?.confirmRequired || state.peer.token !== expected?.token || state.peer.deviceId !== expected.deviceId
    || state.peer.libraryId !== expected.libraryId) throw Error("changed");
  if (result?.ok !== true) throw Error("protocol");
  state.peer = { ...state.peer, confirmRequired: false };
  if (result.capabilities) state.peer.capabilities = capabilities(result.capabilities);
  recordTransport(state, result);
}

export function recordTransport(state, result) {
  if (["direct", "relay"].includes(result?.transport) && state.peer.transport !== result.transport)
    state.peer = { ...state.peer, transport: result.transport };
}

// A thread belongs to one grant and one destination. Recheck immediately before
// dispatch and again inside the transaction that stores the reply.
export function chatThread(state, expected, id, length) {
  const peer = state.peer;
  if (!peer?.chat || !peer.chatTarget || peer.confirmRequired) throw Error("chat_disabled");
  if (!expected?.chat || peer.token !== expected.token || peer.libraryId !== expected.libraryId
    || peer.deviceId !== expected.deviceId || peer.chatTarget !== expected.chatTarget) throw Error("changed");
  const thread = state.chats.find(item => item.id === id);
  if ((thread?.messages.length ?? 0) !== length || (thread && (thread.deviceId !== peer.deviceId
    || thread.libraryId !== peer.libraryId || thread.target !== peer.chatTarget))) throw Error("changed");
  return thread;
}

export function chatBody(state, expected, id, length, text) {
  const thread = chatThread(state, expected, id, length);
  const message = text.trim();
  if (!message || message.length > MAX_MESSAGE || /[\0\ud800-\udfff]/u.test(message)) throw Error("invalidMessage");
  const history = (thread?.messages ?? []).slice(-8).map(({ role, content }) => ({
    role, content: content.slice(0, MAX_MESSAGE).replace(/[\ud800-\udbff]$/, ""),
  }));
  return { message, history };
}

// Keep only labels from the mobile tool allowlist. No arguments, results,
// provider identifiers or other model-supplied strings enter local history.
export function toolStep(event) {
  if (!Number.isInteger(event?.index) || event.index < 1 || event.index > 32 ||
      !["search_notes", "list_files", "read_source", "calculate", "days_between", "unavailable"].includes(event.name) ||
      !["running", "success", "denied", "failed"].includes(event.state)) return;
  return { index: event.index, name: event.name, state: event.state };
}

export function saveReply(state, expected, id, length, message, reply, sources, tools) {
  const thread = chatThread(state, expected, id, length);
  if (typeof reply !== "string" || !reply.trim()) throw Error("protocol");
  const assistant = { role: "assistant", content: reply.trim() };
  if (Array.isArray(tools) && tools.length) assistant.tools = tools.slice(0, 32).map(toolStep)
    .filter((step, i) => step?.index === i + 1 && step.state !== "running");
  // Only keep a source locator, never evidence excerpts, generated reasoning or raw provider frames.
  if (Array.isArray(sources) && sources.length) assistant.sources = sources.filter(validDocument)
    .filter(item => !state.peer.workspaces || state.peer.workspaces.includes(item.workspaceId))
    .map(item => item.partial === true ? { ...documentMeta(item), partial: true } : documentMeta(item));
  const messages = [...(thread?.messages ?? []), { role: "user", content: message }, assistant];
  const next = { id, deviceId: expected.deviceId, libraryId: expected.libraryId, target: expected.chatTarget, messages };
  state.chats = [next, ...state.chats.filter(item => item.id !== id)];
}

function checkOrigin(origin, explicitPort) {
  let url;
  try { url = new URL(origin); } catch { throw Error("invalidInvitation"); }
  // URL normalizes an explicit default port away. Reject all other aliases.
  const canonical = explicitPort && !url.port ? url.origin + ":443" : url.origin;
  if (canonical !== origin || url.protocol !== "https:" || url.port === "0" ||
    !/^(?:127\.0\.0\.1|(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d+\.\d+)$/.test(url.hostname))
    throw Error("invalidInvitation");
}

function relayHostname(host) {
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || !/^[a-z]/i.test(labels.at(-1))
    || labels.at(-1).toLowerCase() === "localhost"
    || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)))
    throw Error("invalidInvitation");
  return host.toLowerCase();
}

// Parse offline. Never open a URL or contact a relay merely because a QR was scanned.
export function invitation(text) {
  if (typeof text !== "string" || text.length > 1024) throw Error("invalidInvitation");
  const parts = text.trim().split("|");
  const automatic = parts[0] === "sv3";
  if (automatic) parts.shift();
  const [addresses, pin, code, relayId, host] = parts;
  if (!/^[0-9a-f]{64}$/.test(pin ?? "") || !/^[\w-]{24}$/.test(code ?? "")) throw Error("invalidInvitation");
  if (!automatic) {
    if (parts.length !== 3) throw Error("invalidInvitation");
    checkOrigin(addresses, false);
    return { origin: addresses, pin, code };
  }
  const origins = addresses.split(",");
  if (![4, 5].includes(parts.length) || origins.length > 4 || new Set(origins).size !== origins.length
    || (relayId !== "" && !/^[\w-]{24}$/.test(relayId)) || (host !== undefined && !relayId))
    throw Error("invalidInvitation");
  for (const origin of origins) checkOrigin(origin, true);
  return { origin: origins[0], origins, pin, code, relayId, ...(relayId && { relayHost: relayHostname(host ?? DEFAULT_RELAY) }) };
}

export function matches(note, query) {
  const text = note.text.normalize("NFKC").toLowerCase();
  return query.trim().normalize("NFKC").toLowerCase().split(/\s+/).every(word => text.includes(word));
}

export function canSend(note, peer) {
  return !!peer && !peer.confirmRequired && peer.access !== "read" && !!note?.local && !note.sent && (!note.libraryId || note.libraryId === peer.libraryId);
}

export function checkPeer(state, expected) {
  if (!state.peer || state.peer.confirmRequired || state.peer.deviceId !== expected?.deviceId || state.peer.libraryId !== expected.libraryId
    || state.peer.token !== expected.token || state.peer.cursor !== expected.cursor) throw Error("changed");
}

export function forget(state) {
  for (const [id, note] of state.notes) if (!note.local) state.notes.delete(id);
  state.peer = null;
  state.chats = [];
  state.offline = [];
}

export const docKey = item => JSON.stringify([item.workspaceId, item.docId]);
export function validDocument(item) {
  return item && [item.workspaceId, item.docId, item.title, item.version].every(value =>
    typeof value === "string" && !!value && value.length <= 4096) &&
    typeof item.path === "string" && typeof item.readable === "boolean";
}
function documentMeta({ workspaceId, docId, title, path, version, readable, editable }) {
  return { workspaceId, docId, title, path, version, readable, ...(editable === true && { editable: true }) };
}

export function checkGrant(peer, expected, workspaceId) {
  if (!peer || peer.confirmRequired || peer.token !== expected?.token || peer.deviceId !== expected.deviceId
    || peer.libraryId !== expected.libraryId) throw Error("changed");
  if (workspaceId && peer.workspaces && !peer.workspaces.includes(workspaceId)) throw Error("knowledge_changed");
}

export function authorizeWorkspaces(state, expected, ids) {
  checkGrant(state.peer, expected);
  const allowed = new Set(ids);
  state.peer = { ...state.peer, workspaces: [...allowed] };
  state.offline = state.offline.filter(item => allowed.has(item.workspaceId));
  state.chats = state.chats.map(thread => {
    let changed = false;
    const messages = thread.messages.map(message => {
      if (!message.sources?.some(item => !allowed.has(item.workspaceId))) return message;
      changed = true;
      return { ...message, sources: message.sources.filter(item => allowed.has(item.workspaceId)) };
    });
    return changed ? { ...thread, messages } : thread;
  });
}

// Keep only a small directory in memory. Text is read on demand and updated in
// the same transaction as the directory, so a failed refresh preserves old text.
export function keepOffline(state, expected, item, text, previousVersion) {
  if (!validDocument(item) || !item.readable || typeof text !== "string" || !text.trim()) throw Error("protocol");
  checkGrant(state.peer, expected, item.workspaceId);
  const key = docKey(item);
  const bytes = new TextEncoder().encode(text).length;
  const old = state.offline.find(file => docKey(file) === key);
  if (old?.version !== previousVersion) throw Error("changed");
  const rest = state.offline.filter(file => docKey(file) !== key);
  if (bytes > MAX_OFFLINE_DOCUMENT) throw Error("docLarge");
  if (rest.reduce((total, file) => total + file.bytes, bytes) > MAX_OFFLINE_TOTAL) throw Error("offlineFull");
  state.offline = [{ ...documentMeta(item), savedAt: new Date().toISOString(), bytes }, ...rest];
  state.pendingText = { key, text };
}

export async function readOffline(db, expected, item) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("settings");
    const store = tx.objectStore("settings");
    const peer = store.get("peer");
    const index = store.get("offline");
    const key = docKey(item);
    const record = store.get("doc:" + key);
    tx.onabort = () => reject(Error("storage"));
    tx.oncomplete = () => {
      try {
        checkGrant(peer.result, expected, item.workspaceId);
        if (!index.result?.some(entry => docKey(entry) === key && entry.version === item.version)
          || typeof record.result !== "string") throw Error("changed");
        resolve(record.result);
      } catch (error) { reject(error); }
    };
  });
}

export function prepare(state, expected, ids) {
  checkPeer(state, expected);
  if (ids.length > PAGE_SIZE || new Set(ids).size !== ids.length) throw Error("changed");
  return ids.map(id => {
    const note = state.notes.get(id);
    if (!canSend(note, expected)) throw Error("changed");
    state.notes.set(id, { ...note, libraryId: expected.libraryId });
    return { id, text: note.text, createdAt: note.createdAt };
  });
}

// Changes, acknowledgements and the cursor are committed in one transaction.
// Never overwrite text for an existing ID or treat a partial response as a receipt.
export function applyPage(state, expected, sent, page) {
  checkPeer(state, expected);
  if (!Array.isArray(page?.changes) || page.changes.length > PAGE_SIZE
    || typeof page.hasMore !== "boolean" || !Number.isSafeInteger(page.cursor)
    || page.cursor !== expected.cursor + page.changes.length
    || page.hasMore && page.changes.length !== PAGE_SIZE) throw Error("protocol");
  for (const { id } of sent) {
    const note = state.notes.get(id);
    if (!note?.local || note.libraryId !== expected.libraryId) throw Error("changed");
    state.notes.set(id, { ...note, sent: true });
  }
  for (const note of page.changes) {
    if (!validNote(note)) throw Error("protocol");
    const { id, text, createdAt } = note;
    const previous = state.notes.get(id);
    if (previous) {
      if (previous.libraryId !== expected.libraryId || previous.text !== text
        || previous.createdAt !== createdAt) throw Error("id_conflict");
      if (previous.local && !previous.sent) state.notes.set(id, { ...previous, sent: true });
    } else {
      state.notes.set(id, { id, text, createdAt, libraryId: expected.libraryId });
    }
  }
  // A grant refresh can finish while a sync page is in flight.
  state.peer = { ...state.peer, cursor: page.cursor, hasMore: page.hasMore, lastSync: new Date().toISOString() };
  recordTransport(state, page);
}

export function openLibrary() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("savalet-mobile-alpha", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("notes", { keyPath: "id" });
      request.result.createObjectStore("settings");
    };
    request.onerror = request.onblocked = () => reject(Error("storage"));
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
  });
}

// Validate the cached revision inside the transaction. A series of sync pages
// need not re-read every note, but a write from another tab invalidates the cache.
// Callers replace changed objects, so a bookmark writes only one record.
export function transact(db, update, cache) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["notes", "settings"], update ? "readwrite" : "readonly");
    const notes = tx.objectStore("notes");
    const settings = tx.objectStore("settings");
    const revision = settings.get("revision");
    const interests = settings.get("insights");
    const peer = settings.get("peer");
    let state;
    tx.oncomplete = () => resolve(state);
    tx.onabort = () => reject(Error("storage"));
    peer.onsuccess = () => {
      if (revision.result && revision.result === cache?.revision) {
        run(cache.notes, cache.chats, cache.offline);
      } else {
        const records = notes.getAll();
        const chatIds = settings.get("chatIds");
        const offline = settings.get("offline");
        const chats = settings.getAll(IDBKeyRange.bound("chat:", "chat;", false, true));
        chats.onsuccess = () => {
          const byId = new Map(chats.result.map(item => [item.id, item]));
          const history = (chatIds.result ?? []).map(id => byId.get(id)).filter(Boolean);
          run(new Map(records.result.map(note => [note.id, note])), history, offline.result ?? []);
        };
      }
    };
    function run(previous, chats, offline) {
      state = { insights: interests.result ?? {}, peer: peer.result ?? null, notes: new Map(previous), revision: revision.result, chats, offline };
      if (!update) return;
      try {
        update(state);
        state.revision = crypto.randomUUID();
        settings.put(state.revision, "revision");
        if (state.insights !== interests.result) settings.put(state.insights, "insights");
        if (state.peer !== peer.result) settings.put(state.peer, "peer");
        if (state.offline !== offline) {
          const kept = new Set(state.offline.map(docKey));
          for (const item of offline) if (!kept.has(docKey(item))) settings.delete("doc:" + docKey(item));
          settings.put(state.offline, "offline");
          if (state.pendingText) {
            settings.put(state.pendingText.text, "doc:" + state.pendingText.key);
            delete state.pendingText;
          }
        }
        if (state.chats !== chats) {
          // Updating one conversation must not rewrite all previous transcripts.
          const previousById = new Map(chats.map(item => [item.id, item]));
          settings.put(state.chats.map(item => item.id), "chatIds");
          for (const item of state.chats) {
            if (item !== previousById.get(item.id)) settings.put(item, "chat:" + item.id);
            previousById.delete(item.id);
          }
          for (const id of previousById.keys()) settings.delete("chat:" + id);
        }
        for (const [id, note] of state.notes) if (previous.get(id) !== note) notes.put(note);
        for (const id of previous.keys()) if (!state.notes.has(id)) notes.delete(id);
      } catch (error) {
        tx.abort();
        reject(error instanceof DOMException ? Error("storage") : error);
      }
    }
  });
}
