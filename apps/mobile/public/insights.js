import { buildSignals } from "./signals.js";
import { sharedLink } from "./capture.js";
import { locale } from "./i18n.js";

const tr = (zh, en) => locale === "en" ? en : zh;
const $ = id => document.getElementById(id);
const fold = text => text.normalize("NFKC").toLowerCase().replace(/^#/, "").trim();
const recentLocal = notes => notes.slice(0, 200).filter(n => n.local && !n.libraryId);
const idle = fn => window.requestIdleCallback ? window.requestIdleCallback(fn, { timeout: 900 }) : setTimeout(fn, 60);
const linkLabel = reason => reason === "link" ? tr("相同链接", "Same link") : reason;

// A muted subject vetoes the whole suggestion even if the index picked a
// different phrase as its strongest match. Honor word boundaries for acronyms.
function mentioned(text, terms) {
  if (!terms.length) return;
  const normalized = fold(text);
  let padded;
  return terms.find(name => {
    if (/\p{Script=Han}/u.test(name)) return normalized.includes(name);
    padded ??= " " + normalized.replace(/[^\p{L}\p{N}+#-]+/gu, " ") + " ";
    const word = name.replace(/[^\p{L}\p{N}+#-]+/gu, " ").trim();
    return word && padded.includes(" " + word + " ");
  });
}

// Feed entries are candidates, never evidence of someone's interests. Use
// committed local notes and optionally confirmed topics to rank them on device.
export function suggestions(index, notes, items, muted, topics = []) {
  const known = new Set(notes.map(n => sharedLink(n.text.slice(0, 2048))?.url).filter(Boolean));
  const hidden = new Set(muted.map(fold));
  const confirmed = topics.map(fold).filter(t => t.length >= 2 && t.length <= 64 && !hidden.has(t));
  const ranked = [];
  for (const item of items.slice(0, 64)) {
    if (!item || typeof item.title !== "string" || !item.title.trim() || typeof item.excerpt !== "string"
      || typeof item.url !== "string" || !item.url.startsWith("https://") || item.url.length > 768) continue;
    const link = sharedLink(item.url);
    if (!link || link.url !== item.url || known.has(link.url)) continue;
    known.add(link.url);
    const text = item.title.slice(0, 180) + "\n" + item.excerpt.slice(0, 280);
    if (mentioned(text, muted)) continue;
    const topic = mentioned(text, confirmed);
    const hits = index.match(text).filter(hit => hit.reason !== "link");
    if (hits.some(hit => hidden.has(fold(hit.reason)))) continue;
    if (!hits.length && !topic) continue;
    const reason = topic || hits[0].reason;
    ranked.push({ item, source: link.source, reason, confirmed: !!topic,
      score: hits.length + (topic ? 3 : 0) + Number(fold(item.title).includes(fold(reason))) });
  }
  const result = [], counts = new Map();
  for (const entry of ranked.sort((a, b) => b.score - a.score)) {
    const key = fold(entry.reason);
    if ((counts.get(key) || 0) >= 2) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
    result.push(entry);
    if (result.length === 5) break;
  }
  return result;
}

export function insightPanel({ native, state, list, request, commit, element, stamp,
  canShow, getText, read, document: openFile, suggest, compose }) {
  const open = $("insight-open"), panel = $("insights"), tabs = $("insight-tabs");
  const feedback = $("insight-feedback"), body = $("insight-body");
  $("insight-title").textContent = tr("整理与发现", "Explore notes");
  const close = $("insight-close");
  close.textContent = tr("关闭", "Close");
  const account = () => state()?.peer;
  const settings = () => state()?.insights ?? {};
  const muted = () => settings().muted || [];
  const hidden = term => muted().includes(fold(term));
  let copyGeneration = 0, index, indexed, copyIndex, owner, epoch = 0, articles = [], copies = [], picked, section = 0;
  let last = 0, phase = "idle", confirmed = [], matches = [], loading = false, writing = false;
  const dismissed = new Set();
  let prefsEpoch = 0, pending = false, grant, docs, scheduled = 0;
  const button = (text, action, cls = "insight-action") => {
    const node = element("button", text, cls);
    node.type = "button";
    node.onclick = () => { if (!writing) action(); };
    return node;
  };
  const local = () => recentLocal(list());
  const enabled = () => !settings().paused;
  const allowed = key => native && account()?.capabilities?.[key] && !account()?.confirmRequired;
  const groups = () => index?.topics.filter(topic => !hidden(topic.label)) ?? [];
  function message(text = "") { feedback.textContent = text; }
  function label() {
    const count = matches.length + copies.length;
    open.textContent = !enabled() ? tr("整理已暂停", "Paused") : count
      ? tr("发现 ", "Explore · ") + count : tr("整理与发现", "Explore");
  }
  function update() {
    matches = index && enabled() ? suggestions(index, local(), articles, muted(), confirmed).filter(r => !dismissed.has(r.item.url)) : [];
    label();
    if (panel.open && !writing && section === 1) draw();
  }
  function prepare() {
    const set = list();
    if (!index || indexed !== set) {
      indexed = set;
      index = buildSignals(recentLocal(set));
    }
  }
  function reset() {
    epoch++;
    copyIndex = undefined;
    prefsEpoch++;
    dismissed.clear();
    last = 0;
    articles = []; copies = []; matches = []; confirmed = [];
    phase = "idle"; loading = pending = false;
    picked = undefined;
  }
  // Idle work is bounded and only runs on a visible shelf. There is no timer,
  // notification service, prompt, or upload of local terms to the desktop.
  async function refreshArticles(force = false) {
    if (!enabled() || !allowed("digest") || loading || (!force && Date.now() - last < 1800000)) return;
    const token = epoch, device = account();
    last = Date.now();
    phase = "loading"; loading = true;
    if (panel.open && section === 1) draw();
    try {
      const data = await request("digest", {}, device);
      if (token !== epoch || account()?.token !== device.token || !enabled()) return;
      if (!Array.isArray(data?.items)) throw Error("protocol");
      articles = data.items.slice(0, 64);
      phase = !data.enabled ? "disabled" : articles.length ? "ready" : "empty";
    } catch (error) {
      if (token !== epoch) return;
      articles = [];
      phase = error.message === "digest_disabled" ? "denied" : "failed";
    } finally {
      if (token === epoch) { loading = false; update(); }
    }
  }
  async function refreshCopies(token) {
    if (!allowed("knowledge") || copyIndex === index) return;
    const snapshot = copyIndex = index, generation = ++copyGeneration;
    const device = account(), results = [];
    let bytes = 0;
    for (const item of state().offline.slice(0, 16)) {
      if (token !== epoch || !enabled()) return;
      if (device.workspaces && !device.workspaces.includes(item.workspaceId)) continue;
      let text = item.title;
      // Never deserialize a large document just to display a suggestion.
      if (item.bytes + bytes <= 512 * 1024) {
        bytes += item.bytes;
        try { text += "\n" + (await getText(device, item)).slice(0, 1200); }
        catch { continue; }
      }
      if (token !== epoch || !enabled()) return;
      const hits = snapshot.match(text);
      if (hits.length && !mentioned(text, muted()) && !hits.some(hit => hidden(hit.reason))) results.push({ item, hits });
      if (results.length === 4) break;
    }
    if (token !== epoch || snapshot !== index || generation !== copyGeneration) return;
    copies = results;
    label();
    if (panel.open && section === 1 && !writing) draw();
  }
  function sync() {
    const device = account(), caps = device?.capabilities;
    const permissions = [caps?.knowledge, caps?.profile, caps?.digest, device?.confirmRequired].join("/");
    const changed = owner !== device?.token || grant !== permissions;
    if (changed || docs !== state().offline) {
      if (changed) {
        reset();
        if (panel.open) panel.close();
        body.replaceChildren();
      } else {
        // Download changes invalidate only the local ranking, not the feed.
        copyIndex = indexed = undefined;
        copies = [];
      }
      docs = state().offline;
      owner = device?.token;
      grant = permissions;
    }
    if (!enabled()) {
      if (index || articles.length || loading) reset();
      indexed = index = undefined;
    }
    open.hidden = !canShow() || (!list().length && !allowed("digest"));
    $("recent").hidden = !open.hidden;
    label();
    const ticket = ++scheduled;
    if (open.hidden || !enabled()) return;
    idle(() => {
      if (scheduled !== ticket || !canShow() || !enabled() || document.hidden) return;
      prepare();
      update();
      void refreshCopies(epoch);
      void refreshArticles();
    });
  }

  async function save(change, success) {
    if (writing) return;
    writing = true;
    message(tr("保存中…", "Saving…"));
    try {
      await commit(current => { current.insights = change(current.insights ?? {}); });
      if (!enabled()) { reset(); indexed = index = undefined; }
      else prepare(); // Resume can be followed by a tap before the first idle callback.
      copyGeneration++;
      copyIndex = undefined;
      copies = [];
      update();
      picked = undefined;
      message(success);
      draw();
      sync();
    } catch {
      feedback.replaceChildren(document.createTextNode(tr("未保存，原设置已保留。", "Not saved. Previous setting retained.")),
        button(tr("重试", "Retry"), () => save(change, success)));
    } finally { writing = false; }
  }
  function mute(term) {
    void save(prev => ({ ...prev, muted: [...new Set([...(prev.muted || []), fold(term)])].slice(-80) }),
      tr("已隐藏，可在偏好中恢复", "Hidden. Restore in Controls."));
  }
  function leave(action) {
    if (writing) return;
    panel.close();
    if (action) action();
  }
  function preview(title, reason, action) {
    const b = button("", action, "insight-preview");
    b.append(element("strong", title), element("small", reason));
    return b;
  }
  function noteRow(note, reason) {
    return preview(note.text.trim().split("\n", 1)[0], reason + " · " + stamp(note.createdAt), () => leave(() => read(note.id)));
  }
  function drawGroups() {
    const topics = groups();
    if (picked && topics.includes(picked)) {
      body.append(button(tr("‹ 全部主题", "‹ All topics"), () => { picked = undefined; draw(); }),
        element("h3", picked.label), element("p", tr("仅按本机记录归组，原文保持不变。", "Grouped locally. Your originals are unchanged.")));
      if (allowed("profile")) body.append(button(tr("起草兴趣建议", "Draft an interest"),
        () => leave(() => suggest(picked.label.replace(/^#/, "")))));
      body.append(button(tr("隐藏此主题", "Hide topic"), () => mute(picked.label)));
      for (const id of picked.ids) {
        const note = state().notes.get(id);
        if (note?.local && !note.libraryId) body.append(noteRow(note, picked.label));
      }
      return;
    }
    body.append(element("p", tr("按共同主题整理，点开可核对依据。", "Grouped by shared topics. Tap to review the notes.")));
    if (!topics.length) body.append(element("p", tr("有几篇相关笔记后会在这里归组，也可在笔记里写 #话题。", "Add related notes or use #tags to get started.")));
    for (const topic of topics) {
      const count = topic.ids.length;
      const reason = topic.explicit ? tr("手写话题", "Tagged") : topic.days > 1 ? tr("多日关注", "Recurring") : tr("内容相关", "Related");
      const b = preview(topic.label, reason + " · " + (locale === "en"
        ? count + " notes · " + topic.days + " days" : count + " 篇 · " + topic.days + " 天"), () => { picked = topic; draw(); });
      b.dataset.group = "";
      body.append(b);
    }
  }
  async function useProfile() {
    if (pending || !allowed("profile")) return;
    pending = true;
    const token = ++prefsEpoch;
    message(tr("正在读取已确认兴趣…", "Checking approved interests…"));
    try {
      const data = await request("profile", { op: "topics" }, account());
      if (token !== prefsEpoch || !panel.open || !enabled()) return;
      confirmed = data.topics.filter(t => typeof t === "string").slice(0, 24);
      message(confirmed.length ? tr("仅用于本次查看", "Used for this view only") : tr("暂无已确认的兴趣", "No approved interests yet"));
      update();
    } catch {
      if (token === prefsEpoch) message(tr("无法读取兴趣，请刷新授权后重试。", "Check profile access and try again."));
    } finally { if (token === prefsEpoch) pending = false; }
  }
  function visibleLinks(id) {
    return index.related(id).filter(hit => !hidden(hit.reason) &&
      !mentioned(state().notes.get(hit.id)?.text.slice(0, 2048) ?? "", muted()));
  }
  function drawDiscover() {
    if (copies.length) {
      body.append(element("h3", tr("关联的离线资料", "Related downloads")));
      for (const { item, hits } of copies) {
        const hit = hits.find(h => !hidden(h.reason));
        if (hit) body.append(preview(item.title, linkLabel(hit.reason), () => leave(() => openFile(item))));
      }
    }
    body.append(element("h3", tr("从电脑发现", "From Discover")));
    if (allowed("digest")) {
      const info = {
        idle: tr("等待读取", "Not checked yet"), disabled: tr("电脑的发现功能未开启", "Discover is disabled on the desktop"),
        loading: tr("正在检查…", "Checking…"), empty: tr("电脑还没有新内容，请先刷新发现页。", "Refresh Discover on the desktop first."),
        ready: matches.length ? tr("按兴趣匹配公开内容", "Public articles for your interests")
          : tr("这批文章与笔记关联较少，暂不推荐。", "No close matches in this batch."),
        denied: tr("电脑已收回授权", "Access revoked"), failed: tr("读取失败，请检查连接后重试。", "Check your connection and retry."),
      };
      body.append(element("p", info[phase]));
      const refresh = button(tr("刷新", "Refresh"), () => refreshArticles(true));
      refresh.disabled = loading;
      body.append(refresh);
      if (allowed("profile")) body.append(button(tr("本次参考已确认兴趣", "Use approved interests once"), useProfile));
      for (const {item, source, reason, confirmed: used} of matches) {
        const row = element("article");
        row.append(element("small", source + " · " + (used ? tr("已确认兴趣", "Approved") : tr("相关笔记", "Notes")) + " · " + reason),
          element("strong", item.title), element("p", item.excerpt));
        row.append(button(tr("记一条", "Capture"), () => leave(() => compose([item.title, item.url, item.excerpt].join("\n\n")))),
          used ? button(tr("本次略过", "Skip this time"), () => { dismissed.add(item.url); update(); })
            : button(tr("隐藏此主题", "Hide topic"), () => mute(reason)));
        body.append(row);
      }
    } else body.append(element("p", tr("在电脑「手机配对」中允许“发现内容”，再在同步页刷新授权。", "Allow Discovery feed when pairing, then refresh access in Sync.")));
    const fresh = local().find(n => visibleLinks(n.id).length);
    if (fresh) {
      body.append(element("h3", tr("沿着旧笔记再读", "Revisit a note")));
      for (const hit of visibleLinks(fresh.id).slice(0, 2)) {
        const note = state().notes.get(hit.id);
        if (note) body.append(noteRow(note, linkLabel(hit.reason)));
      }
    }
  }
  function draw() {
    label();
    tabs.replaceChildren();
    body.replaceChildren();
    body.scrollTop = 0;
    if (enabled()) {
      prepare();
      [tr("主题", "Topics"), tr("发现", "Discover"), tr("偏好", "Controls")].forEach((title, id) => {
        const b = button(title, () => { picked = undefined; section = id; message(); draw(); });
        b.setAttribute("aria-pressed", String(section === id));
        tabs.append(b);
      });
      if (section === 0) return drawGroups();
      if (section === 1) return drawDiscover();
    }
    body.append(element("p", tr("本机检查最近 200 条记录，仅读取本机笔记和授权的离线资料。不改原文，不自动写入画像。",
      "Uses local notes among 200 recent records and authorized downloads. Leaves originals and profile untouched.")));
    const paused = !enabled();
    body.append(button(paused ? tr("恢复自动整理", "Resume") : tr("暂停自动整理与发现", "Pause organizing and discovery"),
      () => save(prev => ({ ...prev, paused: !paused }), paused ? tr("已恢复", "Resumed") : tr("已暂停", "Paused"))));
    if (muted().length) body.append(element("h3", tr("隐藏的主题", "Hidden topics")));
    for (const term of muted()) body.append(button(tr("恢复 ", "Restore ") + term, () =>
      save(prev => ({ ...prev, muted: (prev.muted ?? []).filter(t => t !== term) }), tr("已恢复", "Restored"))));
  }
  open.onclick = () => {
    if (enabled()) { prepare(); update(); void refreshCopies(epoch); }
    picked = undefined;
    section = enabled() ? Number(!!(matches.length + copies.length)) : 2;
    message();
    draw();
    panel.showModal();
    if (enabled()) void refreshArticles();
  };
  close.onclick = () => leave();
  panel.oncancel = e => { if (writing) e.preventDefault(); };
  panel.onclose = () => {
    prefsEpoch++;
    dismissed.clear();
    confirmed = []; pending = false;
    body.replaceChildren();
    update();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && panel.open && !writing) panel.close();
    if (!document.hidden && state()) sync();
  });
  function related(note, fallback) {
    if (!enabled()) return fallback();
    prepare();
    const rows = visibleLinks(note.id).map(h => ({
      note: state().notes.get(h.id), sameLink: h.reason === "link", tags: [h.reason],
    })).filter(r => r.note);
    for (const {item, hits} of copies) {
      const reason = hits.find(hit => hit.id === note.id && !hidden(hit.reason))?.reason;
      if (reason) rows.push({item, sameLink: reason === "link", tags: [reason]});
    }
    return rows.slice(0, 4);
  }
  return { sync, hasMatches: note => enabled() && !!related(note, () => []).length, related };
}
