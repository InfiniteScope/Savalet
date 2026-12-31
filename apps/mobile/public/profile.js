const categories = {
  communication: ["沟通表达", "Communication"],
  interest: ["兴趣", "Interests"],
  workflow: ["工作习惯", "Workflow"],
  domain_context: ["专业背景", "Background"],
  coding_style: ["代码风格", "Coding style"],
  terminology: ["术语", "Terms"],
  constraint: ["约束", "Constraints"],
};

function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function button(text, action, cls = "link") {
  const b = node("button", text, cls);
  b.type = "button";
  b.onclick = action;
  return b;
}

// Nothing in this panel is synced to the phone's note database or browser
// storage. Closing or changing peers discards the complete in-memory view.
export function profilePanel({ state, request, native, connect, notify }) {
  const tr = (zh, en) => document.documentElement.lang.startsWith("en") ? en : zh;
  const label = key => categories[key] ? tr(...categories[key]) : key;
  const dialog = node("dialog", "", "sv-profile");
  dialog.setAttribute("aria-labelledby", "sv-profile-title");
  const head = node("div", "", "sheet-head");
  const title = node("h2");
  title.id = "sv-profile-title";
  const body = node("div", "", "sv-profile-body");
  const notice = node("p", "", "sv-profile-notice");
  notice.setAttribute("role", "status");
  const close = button("", () => leave(reset));
  head.append(title, close);
  dialog.append(head, notice, body);
  document.body.append(dialog);
  let epoch = 0, saving = false, dirty = false, status, q;

  function reset() {
    epoch++;
    if (dialog.open) dialog.close();
    dirty = saving = false;
    q = "";
    status = "active";
    notice.textContent = "";
    body.replaceChildren();
  }
  function leave(action) {
    if (saving) return;
    if (dirty && !window.confirm(tr("放弃这次修改？", "Discard these changes?"))) return;
    dirty = false;
    action();
  }
  dialog.oncancel = event => {
    event.preventDefault();
    leave(reset);
  };
  dialog.onclose = () => { if (!dialog.open) reset(); };

  function message(text = "", error = false) {
    notice.classList.toggle("error", error);
    notice.textContent = text;
  }

  function blocked(code) {
    dirty = false;
    body.replaceChildren();
    const paired = native && state().peer && !state().peer.confirmRequired;
    const text = !native ? tr("请用手机版 Savalet 配对后查看画像。", "Open the mobile app to view your profile.")
      : !paired ? tr("请先配对电脑。", "Pair this phone with your computer first.")
      : code === "profile_disabled" ? tr("请在电脑的「设置 → 跨端接入 → 手机配对」为这台手机勾选「用户画像」并保存授权。",
        "On your computer, open Settings → Connections → Pair a phone. Enable Personal profile for this phone and save access.")
      : tr("无法读取画像，请检查电脑的共享状态和版本。", "Could not read your profile. Check sharing and the desktop version.");
    message(text, !!paired);
    if (paired) body.append(button(tr("重新检查", "Retry"), () => list(), "secondary"));
    else if (native && connect) body.append(button(tr("连接电脑", "Connect"), () => { reset(); connect(); }, "primary"));
  }

  async function send(input, onResult, buttons) {
    const peer = state().peer;
    if (!native || !peer || peer.confirmRequired) return blocked();
    const sequence = ++epoch;
    const current = () => dialog.open && epoch === sequence && state().peer?.token === peer.token;
    const write = input.op !== "list";
    if (write) {
      saving = close.disabled = true;
      buttons.disabled = true;
      message(tr("正在提交…", "Submitting…"));
    }
    try {
      const response = await request("profile", input, peer);
      if (!current()) return;
      if (write ? response?.ok !== true : !Array.isArray(response?.entries)) throw Error("protocol");
      if (write) {
        dirty = saving = close.disabled = false;
        notify?.(input.op === "withdraw" ? tr("已撤回建议", "Suggestion withdrawn")
          : tr("已提交，请在电脑上审核", "Submitted for desktop review"));
      }
      onResult(response);
    } catch (error) {
      if (epoch !== sequence || !dialog.open) return;
      if (error.message === "expired" || !current()) return reset();
      saving = close.disabled = false;
      if (buttons) buttons.disabled = false;
      if (error.message === "profile_disabled" || !write) return blocked(error.message);
      message(error.message === "invalid_request" ? tr("请检查内容及长度，避免填写密钥等敏感信息。", "Check the length and remove any sensitive information.")
        : error.message === "profile_changed" ? tr("建议已变化或与现有偏好重复。请返回列表刷新后核对。", "The suggestion changed or already exists. Go back and refresh.")
        : tr("未确认提交结果。请先返回列表核对，再决定是否重试。", "Could not confirm delivery. Check the list before retrying."), true);
    } finally {
      if (dialog.open && epoch === sequence && !current()) reset();
    }
  }

  function edit(entry, withdrawing = false, topic) {
    epoch++;
    const draft = entry?.status === "draft";
    const action = withdrawing ? tr("撤回建议", "Withdraw suggestion")
      : draft ? tr("修改建议", "Edit suggestion") : tr("新增建议", "New suggestion");
    title.textContent = action;
    message();
    const form = node("form");
    const fields = node("fieldset");
    const category = node("select");
    for (const key of Object.keys(categories)) category.add(new Option(label(key), key));
    category.value = topic ? "interest" : entry?.category ?? "communication";
    const caption = node("input");
    caption.maxLength = 80;
    caption.value = entry?.label ?? "";
    const text = node("textarea");
    text.maxLength = 800;
    text.rows = 5;
    text.required = true;
    text.value = topic ? tr("我对" + topic + "感兴趣。", "I am interested in " + topic + ".") : entry?.value ?? "";
    const submit = button(withdrawing ? tr("确认撤回", "Withdraw") : tr("提交建议", "Submit"), null,
      withdrawing ? "primary destructive" : "primary");
    submit.type = "submit";
    function field(name, control) {
      const wrap = node("label", name);
      wrap.append(control);
      fields.append(wrap);
    }
    const count = node("div", "", "sv-profile-count");
    const update = () => {
      dirty = text.value !== (entry?.value ?? "") || caption.value !== (entry?.label ?? "") ||
        category.value !== (entry?.category ?? "communication");
      count.textContent = text.value.length + " / 800";
      submit.disabled = !withdrawing && (!text.value.trim() || !dirty);
    };
    if (withdrawing) {
      fields.append(node("p", tr("只撤回本机的这条待审建议，不影响已生效偏好。", "Only this pending suggestion will be removed.")),
        node("div", entry.value, "sv-profile-value"));
    } else {
      fields.append(node("p", entry && !draft ? tr("将另建一条建议，不会改写原偏好。", "This creates a new suggestion. The original preference stays intact.")
        : tr("这条全局建议需在电脑「用户画像 → 待审建议」中采纳后才生效。", "Accept this global suggestion under Profile → Pending on your desktop before it takes effect.")));
      field(tr("分类", "Category"), category);
      field(tr("标题（可选）", "Title (optional)"), caption);
      field(tr("偏好内容", "Preference"), text);
      fields.append(count);
      form.oninput = update;
      update();
    }
    const controls = node("div", "", "sv-profile-controls");
    controls.append(button(tr("取消", "Cancel"), () => leave(() => list())), submit);
    fields.append(controls);
    form.append(fields);
    form.onsubmit = event => {
      event.preventDefault();
      if (saving || submit.disabled) return;
      const ref = draft ? { id: entry.id, version: entry.version } : {};
      const input = withdrawing ? { op: "withdraw", ...ref }
        : { op: "propose", ...ref, value: text.value.trim(), category: category.value, label: caption.value.trim() };
      send(input, () => {
        status = "draft";
        q = "";
        list(withdrawing ? tr("已撤回建议", "Suggestion withdrawn")
          : tr("已提交，请在电脑上审核", "Submitted for desktop review"));
      }, fields);
    };
    body.replaceChildren(form);
    body.scrollTop = 0;
    if (!withdrawing) text.focus();
  }

  function card(entry) {
    const row = node("div", "", "sv-profile-card");
    const top = node("div", "", "sv-profile-line");
    top.append(node("span", label(entry.category), "sv-profile-chip"));
    if (entry.label) top.append(node("strong", entry.label));
    if (entry.pinned) top.append(node("small", tr("已固定", "Pinned")));
    row.append(top, node("div", entry.value, "sv-profile-value"));
    const controls = node("div", "", "sv-profile-controls");
    if (entry.status === "draft") {
      controls.append(button(tr("撤回", "Withdraw"), () => edit(entry, true), "danger"),
        button(tr("修改", "Edit"), () => edit(entry)));
    } else controls.append(button(tr("据此建议", "Use as template"), () => edit(entry)));
    row.append(controls);
    return row;
  }

  function list(saved = "") {
    title.textContent = tr("用户画像", "Personal profile");
    const rows = node("div");
    const tabs = node("div", "", "sv-profile-tabs");
    const search = node("form", "", "sv-profile-search");
    const input = node("input");
    input.type = "search";
    input.maxLength = 100;
    input.placeholder = tr("搜索标题或偏好", "Search preferences");
    input.setAttribute("aria-label", input.placeholder);
    input.value = q;
    const submit = button(tr("搜索", "Search"), null, "secondary");
    submit.type = "submit";
    search.append(input, submit);
    search.onsubmit = event => {
      event.preventDefault();
      q = input.value.trim();
      list();
    };
    const bar = node("div", "", "sv-profile-line");
    bar.append(button(tr("刷新", "Refresh"), () => list()), button(tr("新增建议", "New suggestion"), () => edit(), "secondary"));
    const hint = status === "draft" ? tr("仅显示本次配对提交的待审建议。", "Pending suggestions from this pairing only.")
      : tr("仅显示全局偏好。工作区和场景偏好保留在电脑上。", "Global preferences only. Workspace and scenario preferences stay on the computer.");
    function tab(key, text) {
      const b = button(text, () => { status = key; q = ""; list(); });
      b.setAttribute("aria-pressed", String(key === status));
      return b;
    }
    function load(offset) {
      message(tr("正在读取…", "Loading…"));
      send({ op: "list", status, q, offset }, page => {
        message(saved);
        tabs.replaceChildren(tab("active", tr("已生效", "Active") + " · " + page.active),
          tab("draft", tr("本机待审", "Pending") + " · " + page.drafts));
        if (!offset) {
          body.replaceChildren(tabs, node("p", hint), search, bar, rows);
          body.scrollTop = 0;
        }
        if (!page.entries.length) rows.append(node("p", q ? tr("未找到匹配项", "No matches")
          : status === "draft" ? tr("暂无待审建议", "No suggestions yet") : tr("暂无全局偏好", "No global preferences yet")));
        for (const entry of page.entries) rows.append(card(entry));
        if (Number.isSafeInteger(page.next) && page.next > offset) {
          const more = button(tr("加载更多", "Load more"), () => { more.remove(); load(page.next); }, "secondary full");
          rows.append(more);
        }
      });
    }
    body.replaceChildren();
    load(0);
  }

  function open(topic) {
    if (dialog.open) return;
    reset();
    close.disabled = false;
    close.textContent = tr("关闭", "Close");
    dialog.showModal();
    if (topic && state().peer?.capabilities?.profile) edit(undefined, false, topic);
    else list();
  }
  return { open, reset };
}
