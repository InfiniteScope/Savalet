// Bounded in-memory postings over an authorized snapshot. Queries never alter
// it. Only ids, labels and day counts leave the index, never URLs or excerpts.
const sensitive = /隐私|私密|保密|(?:禁止|不必|别|不要|不想|请勿)(?:再|被)?(?:记|存|学|追踪|收集|保存|分享)|身份证|银行卡|验证码|密码|口令|助记词|密钥|私钥|手机号码?|电话号码?|微信号|住址|家庭地址|家庭住址|门禁|邮件地址|敏感信息|出生日期|病历|就诊|诊断|令牌|工资单|(?:\d[ -]?){7}|@|^[ \t]*[\\/]|\b(?:[A-Za-z]:[\\/]|[A-Z0-9_-]{28,})|\b(?:confidential|private|do(?: not|n't) (?:save|remember|share|learn)|phone number|home address|diagnosis|medical record|credit card|passport|pass(?:wd|word|phrase|code)|api[ _-]?key|credentials?|bearer|secret|access[ _-]?token|session[ _-]?id|otp|sk-[\w-]{8})\b/iu;
const blocked = new Set((
  "我 你 他 她 的 是 在 和 之 有 了 把 为 又 得 看 上 下 这 那 与 也 先 想 去 来 给 就 让 对 及 要 再 会 能 用 都 好 吗 呢 吧 啊 但 还 很 不 有点 一下 " +
  "我们 他们 你们 有什么 这个 那个 自己 什么 如何 哪个 哪些 关于 越来越 特别 然后 开始 从今天开始 能够 那些 其他 朋友 重要 时间 信息 动态 这里 继续 看到 最新 首次 一起 完成 工作 通过 对于 过程 类型 以及 当时 只有 为什么 怎么 做个 常用 还要 可以 可能 能否 " +
  "今天 昨天 明天 最近 现在 以前 之后 时候 经常 这次 一个 一些 一篇 需要 这样 真的 值得 觉得 比较 喜欢 关注 希望 使用 方法 推荐 " +
  "资料 研究 内容 学习 教程 知识 记录 读书 笔记 文章 文档 论文 视频 知识库 发现 打开 总结 本文 作者 这篇 网页 转发 详细 分析 结果 参考 整理 查看 分享 来自 原文 全文 复制 收藏 " +
  "点击 链接 标题 来源 技巧 使用方式 每日 经验 讨论 介绍 进行 处理 相关 问题 知乎 哔哩 哔哩哔哩 牛客 博客园 小红书 " +
  "the and for are from were their there these those this have has with into our your that which when would will could should today about " +
  "after before more been like love really very prefer interesting want need what how using used new learn learning reading article paper research " +
  "help read study studies results review notes note data file document summary introduction abstract analysis discussion example " +
  "share shared link click save saved follow open view original source video post found find check please thank thanks " +
  "http https online personal archive topic context public guide update updates started complete author via message sent current title watch added following tips best work first last must every another related change here continue between known other model models bilibili xiaohongshu zhihu nowcoder cnblogs github twitter"
).split(" "));

// Platform share wrappers can be tokenized into unrelated single characters.
const wrapper = /小红书|哔哩哔哩|知乎|牛客网?|博客园|复制(?:这|此)条(?:消息|信息)|打开(?:应用|浏览器)|查看(?:全部|原文|全文)|(?:这|该)篇(?:文章|笔记)|图文详情|(?:点击|粘贴)链接/gu;
// Identical lead-ins can be boilerplate rather than the subject. Keep their
// terms available for an independent mention elsewhere in a different frame.
function framing(body) {
  const intro = /^(?:(?:an?|the|our|your|this)\s+)?(?:[a-z-]{3,24}\s+){2,3}(?:for|to|about|on|into|from)\s+|^(?:在|从|来自|通过|打开|点击)[\p{Script=Han}]{1,16}(?:收藏|转发|发布|看到|分享|推荐|订阅|查看)(?:一下)?/iu.exec(body);
  if (intro) return intro[0];
  const subtitle = /^([\p{Script=Han}]{3,18})[:!。]\s*\S/u.exec(body);
  if (subtitle && (subtitle[1].includes("的") || [1, 2].some(n => blocked.has(subtitle[1].slice(0, n))))) return subtitle[1];
  return "";
}
const compound = new Set("learning analysis research model models data study".split(" "));
const han = /\p{Script=Han}/u;
const splitter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh", { granularity: "word" }) : null;
const fold = s => s.toLowerCase();
const normalized = s => s.normalize("NFKC").replace(/\s+/gu, " ").trim();

// Keep neighboring content words together to recover compound names. Never
// join across punctuation, stop words, or a URL removed from the source.
function collectWords(body, emit) {
  let last, remaining = 56;
  for (const hit of body.matchAll(/[\p{Script=Han}]+|[a-zA-Z][a-zA-Z0-9]*(?:[-+][a-zA-Z0-9]+)*/gu)) {
    const run = hit[0];
    if (han.test(run)) {
      let previous = [];
      // WebViews without ICU dictionary support still recognize compounds.
      const parts = splitter && run.length > 2 ? splitter.segment(run.slice(0, 256)) : run.length > 2 ? run : [run];
      for (const part of parts) {
        if (--remaining < 0) return;
        const word = part.segment ?? part;
        if (blocked.has(word)) { previous = []; continue; }
        let phrase = word;
        for (let j = 0; j <= previous.length; j++) {
          if (j) phrase = previous[previous.length - j] + phrase;
          if (phrase.length >= 2 && phrase.length <= 9 && !blocked.has(phrase)) {
            // A single short token in prose is often incidental. Require a
            // second clue, a standalone heading or a tag, even across days.
            emit(phrase, phrase.length >= 3 ? 3 : run === phrase ? 2 : 1);
          }
        }
        previous.push(word);
        if (previous.length === 3) previous.shift();
      }
      last = undefined;
      continue;
    }
    const key = fold(run);
    const skip = blocked.has(key);
    if (run.length < 3 || run.length > 26 || (skip && !compound.has(key)) ||
        /[0-9]{4}|^[0-9a-f]{10,}$/i.test(run)) { last = undefined; continue; }
    // Spend the posting budget on searchable words rather than PDF
    // line numbers, initials, and stop words. Input is already capped.
    if (--remaining < 0) break;
    const strong = run.length >= 5 || /[A-Z]{2}|[a-z][A-Z]/.test(run);
    if (!skip) emit(run, strong ? 3 : 1);
    if (last && hit.index === last.end + 1 && body[last.end] === " " && last.text.length + run.length < 32)
      emit(last.text + " " + run, 4);
    last = { end: hit.index + run.length, text: run };
  }
}

function parse(source) {
  const text = source.slice(0, 2048);
  const links = new Set(), tags = new Set();
  let reject = false, urlCount = 0;
  const stripped = text.replace(/https?:\/\/[^\s<>"'，。；！？、（）【】]+/giu, raw => {
    if (++urlCount > 8 || reject) return " | ";
    try {
      const url = new URL(raw.replace(/[.,;!?)}\]]+$/, ""));
      if (url.username || url.password || /[?&#](?:token|secret|key|code|session|api[_-]?key|access[_-]?token|signature)=/i.test(url.href))
        reject = true;
      else links.add(url.href);
    } catch { /* Don't mine broken URLs for topics. */ }
    return " | ";
  });
  // PDF text sometimes contains isolated layout marks on multiple lines.
  // Drop each affected line and both neighbors (including split contacts).
  // Keep the whole-input veto for actual addresses, opt-outs and secrets.
  let bodyText = stripped;
  if (stripped.length >= 512 && stripped.includes("\n") && stripped.includes("@")) {
    const lines = stripped.split(/\r?\n/u);
    const isolated = lines.filter(line => line.includes("@"));
    if (isolated.length >= 2 && isolated.every(line =>
        !/\S@|@\S|@\s*[\w-]+\s*\./u.test(line)) &&
        !sensitive.test(normalized(stripped.replaceAll("@", " ")))) {
      links.clear(); // Links were parsed before the adjacent lines were withheld.
      bodyText = lines.map((line, i) => [lines[i - 1], line, lines[i + 1]].some(s => s?.includes("@")) ? " | " : line).join("\n");
    }
  }
  const clean = normalized(bodyText);
  if (reject || urlCount > 8 || sensitive.test(clean)) return;
  const body = clean.replace(/(?:^|\s)#([\p{L}\p{N}_-]{1,32})(?=\s|$|[,.!?、。])/gu, (_, label) => {
    if (tags.size < 12 && /\p{L}/u.test(label)) tags.add(label);
    return " | ";
  });
  const key = fold(clean.replace(wrapper, "").replace(/[\s.,!?、。]+/gu, " ").trim());
  return { links, tags, body: body.replace(wrapper, " | "), key: JSON.stringify([key, ...links]) };
}

function features(parsed) {
  const terms = new Map();
  function emit(label, strength, kind = "word", frame = "") {
    const key = kind === "link" ? ">" + label : fold(label);
    if (!terms.has(key)) terms.set(key, { label: kind === "link" ? "link" : label, kind, strength, frame });
  }
  for (const url of parsed.links) emit(url, 10, "link");
  for (const tag of parsed.tags) {
    emit("#" + tag, 7, "tag");
    // Let a plain title match a hashtag too, but keep only literal tags as
    // strong evidence. Ordinary words cannot promote themselves into tags.
    if (tag.length >= (han.test(tag) ? 2 : 4) && !blocked.has(fold(tag))) emit(tag, 3);
  }
  const lead = framing(parsed.body);
  collectWords(parsed.body.slice(lead.length), emit);
  if (lead) collectWords(lead, (word, strength) => {
    // Weak framing words from two headings cannot corroborate each other.
    if (strength >= 2) emit(word, strength, "word", fold(lead));
  });
  return terms;
}

function dayKey(timestamp) {
  const date = new Date(timestamp);
  return date.getFullYear() * 512 + date.getMonth() * 32 + date.getDate();
}

export function buildSignals(notes, now = Date.now()) {
  const seen = new Set(), postings = new Map(), dates = new Map(), substantial = new Set();
  // One vote per unique note. A repeated share or an inbox rescan must not
  // look like a newly reinforced interest.
  for (const note of notes.slice(0, 200)) {
    if (!note?.local || note.libraryId || !note.id || dates.has(note.id) || typeof note.text !== "string") continue;
    const parsed = parse(note.text);
    if (!parsed || seen.has(parsed.key)) continue;
    seen.add(parsed.key);
    if (note.text.length >= 512) substantial.add(note.id);
    const time = typeof note.createdAt === "number" ? note.createdAt : Date.parse(note.createdAt);
    dates.set(note.id, Number.isFinite(time) ? dayKey(Math.min(time, now)) : null);
    for (const [key, term] of features(parsed)) {
      let entry = postings.get(key);
      if (!entry) {
        entry = { ...term, ids: [], days: 0 };
        postings.set(key, entry);
      }
      if (entry.frame !== term.frame) entry.frame = "";
      entry.ids.push(note.id);
      entry.strength = Math.max(entry.strength, term.strength);
    }
  }

  const candidates = [], byId = new Map();
  for (const [key, item] of postings) {
    const { kind, ids, strength } = item;
    const explicit = kind === "tag";
    if (item.frame || (ids.length < 2 && !explicit)) continue;
    if (kind === "word" && dates.size >= 8 && ids.length > dates.size * 0.8) {
      postings.delete(key);
      continue;
    }
    const days = new Set(ids.map(id => dates.get(id)).filter(day => day !== null)).size;
    item.days = days;
    if (kind !== "link" && (explicit || strength >= 2)) candidates.push(item);
    if (ids.length < 2) continue;
    for (const id of ids) {
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(item);
    }
  }

  // Prefer a supported phrase over several overlapping fragments.
  function rank(item) {
    return item.strength + Math.log2(item.days + 1) + Math.log2(item.ids.length + 1) / 2
      + Math.min(item.label.length, 12) / 20;
  }
  candidates.sort((a, b) => rank(b) - rank(a));
  const topics = [];
  const groups = new Set();
  for (const item of candidates) {
    const group = JSON.stringify(item.ids);
    if (item.kind === "word" && (groups.has(group) ||
        topics.some(t => fold(t.label.replace(/^#/, "")) === fold(item.label)))) continue;
    topics.push({ label: item.label, ids: [...item.ids], explicit: item.kind === "tag", days: item.days });
    groups.add(group);
    if (topics.length === 16) break;
  }

  function ranked(hits, id, passage = false) {
    const matches = new Map();
    for (const evidence of hits) {
      // In long excerpts shared terminology matters more than a single
      // frequent adjective. A link or an explicit tag still takes priority.
      const weight = passage ? evidence.strength * Math.log1p(dates.size / evidence.ids.length) : 0;
      for (const other of evidence.ids) {
        if (other === id) continue;
        const match = matches.get(other) ?? { id: other, best: evidence, count: 0, weight: 0 };
        if (evidence.strength > match.best.strength ||
            (evidence.strength === match.best.strength && evidence.label.length > match.best.label.length))
          match.best = evidence;
        match.weight += weight;
        match.count++;
        matches.set(other, match);
      }
    }
    return [...matches.values()].filter(m => passage && substantial.has(m.id)
      ? m.count >= 3 || m.best.strength >= 4
      : m.count > 1 || m.best.strength >= 2)
      .sort((a, b) => (passage && a.best.strength < 7 && b.best.strength < 7 ? b.weight - a.weight : 0) ||
        b.best.strength - a.best.strength || b.count - a.count)
      .slice(0, 3).map(m => ({ id: m.id, reason: m.best.label }));
  }
  function match(text) {
    const parsed = typeof text === "string" && parse(text);
    if (!parsed) return [];
    const hits = [];
    for (const [key, term] of features(parsed)) {
      const item = postings.get(key);
      if (item && (!term.frame || term.frame !== item.frame))
        hits.push({ ...item, strength: Math.max(item.strength, term.strength) });
    }
    return ranked(hits, undefined, text.length >= 512);
  }
  return { topics, related: id => ranked(byId.get(id) ?? [], id, substantial.has(id)), match };
}
