import { parseMarkdown } from "./markdown-parser.js";

// Build native nodes only. Links and code can be copied without navigating the
// privileged WebView, loading remote images or sending the reader's location.
function element(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
export function copyButton(label, value, cls) {
  const button = element("button", cls, label);
  const en = document.documentElement.lang.startsWith("en");
  button.type = "button";
  button.onclick = async () => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      try { await navigator.clipboard.writeText(value); }
      catch {
        const box = element("textarea", "md-clipboard");
        box.value = value;
        document.body.append(box);
        try {
          box.select();
          if (!document.execCommand("copy")) throw Error();
        } finally { box.remove(); }
      }
      button.textContent = en ? "Copied" : "已复制";
    } catch { button.textContent = en ? "Select to copy" : "请长按选择"; }
    finally { setTimeout(() => { button.textContent = label; button.disabled = false; }, 1300); }
  };
  return button;
}
function inline(parent, tokens) {
  for (const token of tokens) {
    switch (token.kind) {
      case "text": parent.append(token.text); break;
      case "citation": parent.append("[" + token.evidenceId + "]"); break;
      case "code": parent.append(element("code", "", token.text)); break;
      case "link": {
        if (!/^https?:\/\//i.test(token.href)) { parent.append(token.text); break; }
        const link = copyButton(token.text + " ↗", token.href, "md-link");
        link.title = token.href;
        link.setAttribute("aria-label", (document.documentElement.lang.startsWith("en") ? "Copy link " : "复制链接 ") + token.text);
        parent.append(link);
        break;
      }
      default: {
        const span = element(token.kind === "strike" ? "del" : token.kind === "strong" ? "strong" : "em");
        parent.append(inline(span, token.tokens));
      }
    }
  }
  return parent;
}
function block(item) {
  switch (item.kind) {
    case "divider": return element("hr");
    case "heading": return inline(element("h" + Math.min(6, item.level + 1)), item.tokens);
    case "paragraph": return inline(element("p"), item.tokens);
    case "quote": return inline(element("blockquote"), item.tokens);
    case "list": {
      const list = element(item.ordered ? "ol" : "ul");
      for (const row of item.items) {
        const li = inline(element("li"), row.tokens);
        for (const nested of row.children ?? []) li.append(block(nested));
        list.append(li);
      }
      return list;
    }
    case "code": {
      const section = element("div", "md-code");
      const bar = element("div", "md-toolbar");
      bar.append(element("span", "", item.lang || "text"), copyButton(
        document.documentElement.lang.startsWith("en") ? "Copy code" : "复制代码", item.code, "md-copy"));
      const pre = element("pre");
      pre.append(element("code", "", item.code));
      section.append(bar, pre);
      return section;
    }
    case "table": {
      const box = element("div", "md-scroll");
      const table = element("table");
      function row(tag, cells) {
        const tr = element("tr");
        cells.forEach((tokens, i) => tr.append(inline(element(tag, "md-" + (item.align[i] || "left")), tokens)));
        return tr;
      }
      const head = element("thead"), body = element("tbody");
      head.append(row("th", item.header));
      for (const cells of item.rows) body.append(row("td", cells));
      table.append(head, body);
      box.append(table);
      return box;
    }
  }
}
export function renderMarkdown(container, text) {
  container.classList.add("sv-md");
  const nodes = document.createDocumentFragment();
  try {
    for (const entry of parseMarkdown(text)) nodes.append(block(entry));
    container.replaceChildren(nodes);
  } catch {
    container.textContent = text;
  }
}
