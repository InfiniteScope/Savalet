import { locale, t } from "./i18n.js";
import { capabilities, noteFrom } from "./library.js";

const $ = id => document.getElementById(id);
const tr = (zh, en) => locale === "en" ? en : zh;
const labels = {
  pending: tr("等待电脑确认", "Awaiting approval"), saved: tr("已写入", "Saved"),
  rejected: tr("电脑已拒绝", "Declined"), conflict: tr("原文已变，保留手机副本", "Source changed · local copy kept"),
};
export function transferPanel({ state, request, native, commit, render, notify }) {
  const dialog = $("transfer"), draft = $("transfer-text"), picker = $("transfer-folder");
  const submit = $("transfer-send"), feedback = $("transfer-info"), cancel = $("transfer-close");
  let reader, target, peer, sequence = 0, sending = false, initial, backup;
  const ready = () => native && state()?.peer && !state().peer.confirmRequired;
  const live = () => ready() && peer?.token === state().peer.token;
  const explain = error => ({
    upload_disabled: tr("请在电脑上为此设备允许提交，并选择可写目录。", "Allow submissions and share a writable folder on your computer."),
    document_changed: tr("电脑上的原文有变化。请重新打开原文，手机修改已保留。", "Source changed. Reopen it. Your edits remain on this phone."),
    not_found: tr("请更新桌面服务后重试。", "Update the desktop service and try again."),
    invalid_request: tr("请检查笔记内容与长度。", "Check note length and contents."),
    busy: tr("待处理请求较多，请在电脑确认后重试。", "Approve pending requests on your computer, then retry."),
  })[error.message] ?? t(error.message);
  function sync() {
    $("remote-tools").hidden = !ready();
    if (!ready()) $("receipts").replaceChildren();
    if (dialog.open && !live() && !sending) {
      sequence++;
      feedback.textContent = tr("配对已改变，请保存手机副本。", "Pairing changed. Keep a local copy.");
      submit.disabled = true;
    }
  }
  function onReader(view) {
    reader = view;
    $("doc-edit").hidden = !native || !view?.loaded || !!view.next || view.busy ||
      view.item.editable !== true || !view.text || view.text.length > 8192;
  }
  let serial = 0;
  async function refresh() {
    if (!ready()) return;
    const p = state().peer, call = ++serial;
    const node = $("receipts");
    const current = () => call === serial && p.token === state().peer?.token;
    $("refresh-access").disabled = true;
    node.textContent = tr("正在检查…", "Checking…");
    try {
      const result = await request("confirm", {}, p);
      if (!current()) return;
      if (!result.ok) throw Error("protocol");
      const flags = capabilities(result.capabilities);
      await commit(s => {
        if (p.token !== s.peer?.token) throw Error("changed");
        s.peer = { ...s.peer, capabilities: flags };
      });
      if (!current()) return;
      render();
      node.textContent = [flags.knowledge && t("knowledge"), flags.upload && tr("提交笔记", "Submit notes"),
        flags.digest && tr("发现", "Discover"), flags.profile && tr("画像", "Profile"), flags.agent && "Agent"].filter(Boolean).join(" · ") ||
        tr("电脑尚未开放扩展权限", "No extra access granted");
      if (!flags.upload) return;
      const { receipts } = await request("transfer", { op: "status" }, p);
      if (!current()) return;
      if (!receipts.length) node.append(document.createElement("br"), tr("尚未提交笔记", "No submissions"));
      for (const row of receipts) {
        const item = document.createElement("div");
        const kind = row.mode === "update" ? tr("修订", "Edit") : tr("新增", "New");
        const heading = document.createElement("strong");
        heading.textContent = kind + " · " + (row.label || row.title);
        const time = row.createdAt ? new Date(row.createdAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) : "";
        item.append(heading, document.createElement("br"), [labels[row.status] ?? "—", time].filter(Boolean).join(" · "));
        node.append(item);
      }
    } catch (e) { if (current()) node.textContent = explain(e); }
    finally { if (serial === call) $("refresh-access").disabled = false; }
  }
  function validate() {
    submit.disabled = sending || !picker.value || !draft.value.trim() || draft.value.length > 8192 ||
      (!!target && draft.value === initial) || !live();
  }
  async function open(text, item, id) {
    initial = text;
    target = item;
    backup = id ? { text, id } : null;
    peer = state().peer;
    draft.value = text;
    picker.replaceChildren();
    picker.disabled = !!item;
    $("transfer-title").textContent = item ? tr("修订手机笔记", "Edit mobile note") : tr("提交至知识库", "Submit to library");
    $("transfer-local").hidden = !item;
    if (!dialog.open) dialog.showModal();
    validate();
    if (!live()) {
      feedback.textContent = tr("先在「同步」中配对电脑。", "Pair a computer in Sync first.");
      return;
    }
    const current = ++sequence;
    feedback.textContent = tr("读取授权目录…", "Checking folders…");
    try {
      const { workspaces } = await request("knowledge", { op: "list" }, peer);
      if (!live() || current !== sequence) return;
      for (const folder of workspaces) {
        if (folder.writable && (!item || item.workspaceId === folder.id)) picker.add(new Option(folder.name, folder.id));
      }
      feedback.textContent = picker.length ? tr("保留手机副本，电脑逐条确认后写入。", "A copy stays here. Confirm each change on your computer.") :
        tr("电脑尚未分享可写目录。", "No writable folder shared.");
      validate();
    } catch (error) { if (current === sequence) feedback.textContent = explain(error); }
  }
  async function saveLocal() {
    if (!draft.value.trim() || draft.value.length > 8192) throw Error("invalidNote");
    if (!backup || backup.text !== draft.value) {
      const note = noteFrom(draft.value);
      await commit(s => s.notes.set(note.id, note));
      backup = { text: draft.value, id: note.id };
      render();
    }
    return backup.id;
  }
  function lock(value) {
    sending = value;
    draft.readOnly = cancel.disabled = $("transfer-local").disabled = value;
    picker.disabled = value || !!target;
    validate();
  }
  async function send(local) {
    if (sending || (!local && submit.disabled)) return;
    lock(true);
    const receiving = picker.value;
    try {
      const id = await saveLocal();
      let message = t("added");
      if (!local) {
        if (!live()) throw Error("changed");
        const body = { op: "submit", workspaceId: receiving, nonce: id + ":" + receiving, text: draft.value,
          ...(target && { docId: target.docId, version: target.version }) };
        const result = await request("transfer", body, peer);
        if (!live()) throw Error("changed");
        message = labels[result.receipt.status];
        if (!message) throw Error("protocol");
      }
      dialog.close();
      if (target) reader?.close();
      notify(message);
    } catch (error) { feedback.textContent = explain(error); }
    finally { lock(false); }
  }
  function dismiss() {
    if (sending) return;
    if (draft.value !== initial && backup?.text !== draft.value &&
        !confirm(tr("放弃未保存的修改？", "Discard unsaved changes?"))) return;
    dialog.close();
  }
  dialog.oncancel = event => { event.preventDefault(); dismiss(); };
  dialog.onclose = () => { sequence++; draft.value = ""; picker.replaceChildren(); peer = target = initial = backup = null; };
  draft.oninput = picker.onchange = validate;
  $("transfer-local").onclick = () => send(true);
  submit.onclick = () => send(false);
  cancel.onclick = dismiss;
  $("doc-edit").onclick = () => reader && open(reader.text, reader.item);
  $("refresh-access").onclick = refresh;
  for (const [id, label] of Object.entries({
    "doc-edit": tr("修订并提交", "Edit and submit"), "transfer-send": tr("提交确认", "Submit"),
    "transfer-close": t("cancel"), "transfer-local": tr("只存手机", "Save locally"),
    "note-upload": tr("提交至知识库", "Submit to library"), "refresh-access": tr("刷新权限与回执", "Refresh access & receipts"),
  })) $(id).textContent = label;
  picker.setAttribute("aria-label", tr("写入目录", "Destination"));
  draft.setAttribute("aria-label", tr("笔记正文", "Note text"));
  return { onReader, sync, fromNote: note => open(note.text, null, note.id) };
}
