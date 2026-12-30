// Treat shared text as an untrusted draft. Never dereference URLs, invoke a
// model, or follow redirects (including the platforms' short links).
const platforms = [
  ["牛客", "Nowcoder", "nowcoder.com"],
  ["小红书", "Xiaohongshu", "xiaohongshu.com", "xhslink.com", "rednote.com"],
  ["哔哩哔哩", "Bilibili", "bilibili.com", "b23.tv"],
  ["知乎", "Zhihu", "zhihu.com"],
  ["博客园", "CNBlogs", "cnblogs.com"],
  ["X", "X", "x.com", "twitter.com", "t.co"],
];

export function sharedLink(text, en = false) {
  for (const match of text.slice(0, 16000).matchAll(/https?:\/\/[^\s<>"'，。；！？、（）【】]+/giu)) {
    try {
      const url = new URL(match[0].replace(/[.,;!?)}\]]+$/, ""));
      if (url.username || url.password || !url.hostname) continue;
      const host = url.hostname.toLowerCase();
      const platform = platforms.find(([, , ...domains]) =>
        domains.some(domain => host === domain || host.endsWith("." + domain)));
      return { source: platform?.[en ? 1 : 0] || host, url: url.href };
    } catch { /* A malformed link remains ordinary text. */ }
  }
}

function topicSet(text) {
  const tags = text.slice(0, 2048).matchAll(/(?:^|\s)(#[\p{L}\p{N}_-]{1,32})(?=\s|$|[，。！、,.!?])/gu);
  return new Set(Array.from(tags, m => m[1]));
}

// Evaluate only on disclosure. Use explicit user signals and never follow a URL.
// A shared host, a common word or a copy of the current note is not evidence.
export function revisit(notes, current) {
  if (!current?.local || current.libraryId) return [];
  const text = current.text.slice(0, 2048);
  const link = sharedLink(text)?.url;
  const wanted = topicSet(text);
  if (!link && !wanted.size) return [];
  const seen = new Set([current.text.trim()]);
  const matches = [];
  for (const note of notes.slice(0, 200)) {
    if (!note.local || note.libraryId || note.id === current.id || seen.has(note.text.trim())) continue;
    const part = note.text.slice(0, 2048);
    const sameLink = Boolean(link && sharedLink(part)?.url === link);
    const tags = wanted.size ? [...topicSet(part)].filter(tag => wanted.has(tag)) : [];
    if (sameLink || tags.length) {
      seen.add(note.text.trim());
      matches.push({ note, sameLink, tags });
    }
  }
  return matches.sort((a, b) => Number(b.sameLink) - Number(a.sameLink)
    || b.tags.length - a.tags.length).slice(0, 3);
}

export function topics(notes) {
  const counts = new Map();
  for (const note of notes.slice(0, 200)) {
    for (const tag of topicSet(note.text)) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 6);
}

export function capturePanel({ native, request, canOpen, compose, filter }) {
  const $ = id => document.getElementById(id);
  const en = !navigator.language.startsWith("zh");
  let pending, reading = false, previous, tags;
  function inspect(text, truncated = false) {
    const link = sharedLink(text, en);
    const hint = $("share-source");
    hint.hidden = !pending && !link;
    hint.textContent = [link?.source, truncated ? (en ? "Long share shortened. Check the text." : "分享内容过长，已截取，请检查。") : "",
      en ? "Add a #topic to group notes. Check links before saving." : "添加 #话题 方便归类，保存前请核对链接。"].filter(Boolean).join(" · ");
  }
  async function check() {
    if (!native || pending || reading || !canOpen()) return;
    reading = true;
    try {
      const item = await request("share", {});
      if (!item?.id || !item.text || !canOpen()) return;
      pending = item.id;
      const title = item.subject && !item.text.includes(item.subject) ? item.subject.trim() + "\n\n" : "";
      const full = title + item.text;
      compose(full.slice(0, 8192).replace(/[\ud800-\udbff]$/, ""));
      inspect(full, item.truncated || full.length > 8192);
    } catch { /* Older shells have no share receiver. Manual paste is always available. */ }
    finally { reading = false; }
  }
  async function close() {
    $("share-source").hidden = true;
    if (!pending) return;
    try { await request("share_ack", { id: pending }); }
    catch { /* Never acknowledge unseen shares. */ }
    finally { pending = null; setTimeout(check, 100); }
  }
  if (native) {
    window.addEventListener("message", event => { if (event.data === "savalet-share") void check(); });
    window.addEventListener("focus", check);
    document.addEventListener("close", () => setTimeout(check, 50), true);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) void check(); });
  }
  function interests(notes, query, library) {
    const node = $("interests");
    if (previous !== notes) {
      previous = notes;
      tags = topics(notes);
    }
    node.hidden = !library || !tags.length;
    if (node.hidden) return;
    node.replaceChildren(...tags.map(([tag, count]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = tag + " · " + count;
      button.setAttribute("aria-pressed", String(query === tag));
      button.onclick = () => filter(query === tag ? "" : tag);
      return button;
    }));
  }
  return { check, inspect, close, interests };
}
