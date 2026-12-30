import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError, mobileNotes, mobilePairing,
  type MobilePairingAction, type MobilePairingState, type MobileSessionAction, type SharedMobileNote,
} from "../lib/api.ts";
import { ConfirmAction } from "./ActionMenu.tsx";
import { CopyIcon, RefreshIcon } from "./icons.tsx";

function pairingError(code: string, en: boolean) {
  switch (code) {
    case "MOBILE_HOST_UNAVAILABLE":
      return en ? "That address is no longer available. Check the network and reload." : "地址已不可用，请检查网络并重新获取。";
    case "MOBILE_START_FAILED":
      return en ? "Could not start sharing. Check the network or try another address." : "未能开启共享，请检查网络或换一个地址。";
    case "MOBILE_STALE":
      return en ? "This request changed or expired. Check the latest status before trying again." : "请求已变化或过期，请重新查看配对状态。";
    case "MOBILE_CHAT_UNAVAILABLE":
      return en ? "The chat model changed or is unavailable. Review it before approving." : "对话模型已变更或不可用，请重新核对后批准。";
    case "MOBILE_DISABLED":
      return en ? "Phone pairing is unavailable here. Open Savalet on the host computer." : "此处无法配对，请在本机打开 Savalet。";
    default:
      return en ? "Could not confirm sharing status. Check the desktop service and reload." : "无法确认共享状态，请检查桌面服务并重新获取。";
  }
}

// Only a mounted panel with an active listener polls. A mutation supersedes
// any in-flight read. Never replay a sensitive decision on a network retry.
function usePairing() {
  const [state, setState] = useState<MobilePairingState>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const poll = useRef<number | undefined>(undefined);
  const request = useRef<AbortController | undefined>(undefined);
  const writing = useRef(false);
  const run = useCallback(async function update(action?: MobilePairingAction, silent = false) {
    if (writing.current) return;
    writing.current = !!action;
    window.clearTimeout(poll.current);
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    if (!silent) setBusy(true);
    try {
      const result = await mobilePairing(controller.signal, action);
      if (request.current !== controller) return;
      setState(result);
      setError("");
      if (result.running) poll.current = window.setTimeout(() => void update(undefined, true), 2000);
    } catch (cause) {
      if (request.current !== controller) return;
      setError(cause instanceof ApiError ? cause.code : "offline");
      setState(undefined);
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) {
        writing.current = false;
        setBusy(false);
      }
    }
  }, []);
  useEffect(() => {
    void run();
    return () => {
      window.clearTimeout(poll.current);
      request.current?.abort();
      request.current = undefined;
    };
  }, [run]);
  return { state, busy, error, run };
}

type ChoiceProps = { en: boolean; busy: boolean; run: (action: MobileSessionAction) => void };
type CopyKey = (value: string) => Promise<boolean>;

function PendingPhone({ en, busy, run, phone, target }: ChoiceProps & {
  phone: NonNullable<MobilePairingState["pending"]>; target: string | null;
}) {
  const [append, setAppend] = useState(false);
  const [chat, setChat] = useState(false);
  return <div className="sv-phone-block sv-phone-request">
    <strong role="status">{en ? "Pair with " : "是否与 "}<bdi>{phone.name}</bdi>{en ? "?" : " 配对？"}</strong>
    <span className="v2-setting-desc">{en
      ? "Only approve a request you just made. Check the phone name within 45 seconds. Notes are read-only by default."
      : "请在 45 秒内核对手机名称，只批准自己发起的请求。默认仅可读取共享笔记。"}</span>
    <label><input type="checkbox" disabled={busy} checked={append} onChange={e => setAppend(e.target.checked)} />
      {en ? "Allow adding notes" : "允许新增笔记"}</label>
    <label><input type="checkbox" disabled={busy || !target} checked={chat} onChange={e => setChat(e.target.checked)} />
      {en ? "Allow chat using this computer’s model" : "允许使用电脑上的模型对话"}</label>
    <span className="v2-setting-desc">{target
      ? (en ? "Messages go to " : "手机消息将发送给 ") + target + (en ? ". Charges may apply. Pair again if the model changes." : "，可能产生费用。更换模型后需重新配对。")
      : en ? "Set a default chat model on this computer to enable chat." : "请先在电脑上设置默认对话模型。"}</span>
    <div className="sv-phone-row">
      <button type="button" className="v2-btn-pill primary" disabled={busy} onClick={() => run({
        action: "approve", id: phone.id, access: append ? "append" : "read",
        ...(chat && target ? { chat: true, chatTarget: target } : { chat: false }),
      })}>{en ? "Approve pairing" : "批准配对"}</button>
      <button type="button" className="v2-btn-pill" disabled={busy} onClick={() => run({ action: "deny", id: phone.id })}>
        {en ? "Deny" : "拒绝"}</button>
    </div>
  </div>;
}

function InvitePhone({ en, busy, run, state, onCopy }: ChoiceProps & {
  state: MobilePairingState; onCopy: CopyKey;
}) {
  const { invitation, expiresAt, qr } = state;
  const [copy, setCopy] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  const valid = invitation && expiresAt && expiresAt > Date.now();
  return <div className="sv-phone-row">
    {!!valid && qr && <svg className="sv-phone-qr" role="img" aria-label={en ? "Pairing QR code" : "配对二维码"}
      viewBox={"0 0 " + qr.size + " " + qr.size}><path d={qr.path} /></svg>}
    <div className="sv-phone-block">
      <strong>{valid
        ? en ? "Open Savalet on your phone" : "打开手机上的 Savalet"
        : en ? "Generate a new invitation to pair a phone" : "配对新手机时，请重新生成邀请"}</strong>
      {!!valid && <>
        <span className="v2-setting-desc">{en
          ? "Scan the code or paste the key. Check that the address and fingerprint match. Keep this panel open to approve the request. Keep the invitation private."
          : "扫码或粘贴密钥，核对两端的地址和指纹。请留在此页确认请求，勿外传二维码或密钥。"}</span>
        <span className="v2-setting-desc">{(en ? "Expires at " : "邀请到期时间 ") + new Date(expiresAt).toLocaleTimeString(en ? "en" : "zh-CN")}</span>
      </>}
      <div className="sv-phone-row">
        {!!valid && <button type="button" className="v2-btn-pill primary" disabled={busy || copy === "copying"}
          onClick={async () => {
            setCopy("copying");
            setCopy(await onCopy(invitation) ? "copied" : "failed");
          }}>
          <CopyIcon width={14} height={14} />{copy === "copied" ? en ? "Key copied" : "已复制密钥" : en ? "Copy key" : "复制密钥"}
        </button>}
        <button type="button" className="v2-btn-pill" disabled={busy || copy === "copying"} onClick={() => run({ action: "refresh" })}>
          <RefreshIcon width={14} height={14} />{en ? "New invitation" : "刷新邀请"}</button>
      </div>
      {copy === "failed" && <span role="alert" className="answer-error">{en
        ? "Copy failed. Try again or scan the code." : "复制失败，请重试或扫码。"}</span>}
    </div>
  </div>;
}

export function MobilePairing({ en, onCopy }: { en: boolean; onCopy: CopyKey }) {
  const { state, busy, error, run } = usePairing();
  const [address, setAddress] = useState("");
  const [confirmation, setConfirm] = useState<{ sessionId: string; device?: { id: string; name: string } }>();
  const sessionId = state?.sessionId;
  const pin = state?.invitation?.split("|", 2)[1];
  const confirm = sessionId && confirmation?.sessionId === sessionId ? confirmation : undefined;
  const perform = (action: MobileSessionAction) => {
    if (sessionId) void run({ ...action, sessionId });
  };
  const host = state?.hosts.includes(address) ? address : state?.hosts[0];
  const stop = en ? "Stop sharing" : "停止共享";
  const revoke = en ? "Revoke" : "撤销授权";
  const warning = en
    ? "Only notes in the temporary shared space sync. Closing settings keeps it running. Stopping sharing or quitting Savalet clears this space and requires pairing again."
    : "仅同步临时共享区的笔记。关闭设置后继续共享。停止共享或退出 Savalet 将清空临时区，之后需重新配对。";
  return <section className="sv-phone" aria-label={en ? "Phone pairing" : "手机配对"}>
    {error && <div className="sv-phone-row">
      <span role="alert" className="answer-error">{pairingError(error, en)}</span>
      <button type="button" className="v2-btn-pill" disabled={busy} onClick={() => { setConfirm(undefined); void run(); }}>
        {en ? "Reload status" : "重新获取状态"}</button>
    </div>}
    {busy && <span role="status" className="v2-setting-desc">{state ? en ? "Updating…" : "正在处理…" : en ? "Checking…" : "正在检查…"}</span>}
    {state && <>
      {state.running ? <>
        <div className="sv-phone-row">
          <strong className="sv-phone-active">
            {en ? "Sharing on " : "正在共享 · "}{state.origin}
            {pin && /^[0-9a-f]{64}$/i.test(pin) && " · " + pin.slice(0, 8) + "…" + pin.slice(-8)}
          </strong>
          <button type="button" className="v2-btn-pill danger" disabled={busy || !sessionId}
            onClick={() => sessionId && setConfirm({ sessionId })}>{stop}</button>
        </div>
        {state.pending
          ? <PendingPhone key={JSON.stringify([sessionId, state.pending.id, state.chatTarget])}
              en={en} busy={busy} run={perform} phone={state.pending} target={state.chatTarget} />
          : <InvitePhone key={sessionId + "-" + state.expiresAt} en={en} busy={busy} run={perform} state={state} onCopy={onCopy} />}
        {state.devices.map(device => <div key={device.id} className="sv-phone-row sv-phone-device">
          <div className="sv-phone-block">
            <strong><bdi>{device.name}</bdi></strong>
            <span className="v2-setting-desc">
              {device.access === "append" ? en ? "Read & add notes" : "可读和新增" : en ? "Read-only" : "只读"}
              {device.chat && (en ? " · Chat enabled" : " · 允许对话")}
              {en ? " · Expires " : " · 到期时间 "}{new Date(device.expiresAt).toLocaleString(en ? "en" : "zh-CN")}
            </span>
          </div>
          <button type="button" className="v2-btn-pill" disabled={busy}
            onClick={() => sessionId && setConfirm({ sessionId, device })}>{revoke}</button>
        </div>)}
        {state.sessionId && <SharedNotes key={state.sessionId} sessionId={state.sessionId} en={en} onCopy={onCopy} />}
        {confirm && <ConfirmAction title={confirm.device ? revoke : stop} cancel={en ? "Cancel" : "取消"}
          confirm={confirm.device ? revoke : stop}
          explanation={confirm.device ? (en ? "Disconnect " : "断开 ") + confirm.device.name + (en ? "? Pair again to reconnect." : " 的连接？下次使用需重新配对。") : warning}
          onCancel={() => setConfirm(undefined)} onConfirm={() => {
            setConfirm(undefined);
            perform(confirm.device ? { action: "revoke", id: confirm.device.id } : { action: "stop" });
          }} />}
      </> : <>
        <div className="sv-phone-block">
          <strong>{en ? "Connect over a trusted network" : "在可信网络中连接"}</strong>
          <span className="v2-setting-desc">{en
            ? "Connect both devices to the same network. Choose the computer’s address and start sharing to get a QR code and key."
            : "让手机和电脑连上同一网络。选择电脑的网络地址，开启共享后即可获取二维码和密钥。"}</span>
        </div>
        <div className="sv-phone-row">
          {host ? <>
            <select className="select-input" aria-label={en ? "Network address" : "网络地址"} disabled={busy}
              value={host} onChange={e => setAddress(e.target.value)}>
              {state.hosts.map(item => <option key={item} value={item}>{item}</option>)}
            </select>
            <button type="button" className="v2-btn-pill primary" disabled={busy} onClick={() => void run({ action: "start", host })}>
              {en ? "Start sharing" : "开启共享"}</button>
          </> : <span role="status" className="v2-setting-desc">{en ? "No usable address. Check your connection." : "未找到可用地址，请检查网络。"}</span>}
          <button type="button" className="v2-btn-pill" disabled={busy} onClick={() => void run()}>
            <RefreshIcon width={14} height={14} />{en ? "Refresh addresses" : "刷新地址"}</button>
        </div>
      </>}
      <span className="v2-setting-desc">{warning}</span>
    </>}
  </section>;
}

function SharedNotes({ sessionId, en, onCopy }: { sessionId: string; en: boolean; onCopy: CopyKey }) {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [notes, setNotes] = useState<SharedMobileNote[] | null>();
  const [copied, setCopied] = useState<string | null>();
  useEffect(() => {
    setNotes(undefined);
    setCopied(undefined);
    if (!open) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    let current = true;
    mobileNotes(controller.signal).then(result => {
      if (current) setNotes(result.running && result.sessionId === sessionId && result.notes ? result.notes : null);
    }).catch(() => {
      if (current) setNotes(null);
    }).finally(() => window.clearTimeout(timeout));
    return () => {
      current = false;
      controller.abort();
    };
  }, [sessionId, open, revision]);
  return <details className="sv-phone-device" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{en ? "Shared notes · latest 20" : "临时共享笔记 · 最近 20 条"}</summary>
    {open && <div className="sv-phone-notes">
      <div className="sv-phone-row">
        <button type="button" className="v2-btn-pill" disabled={notes === undefined} onClick={() => setRevision(n => n + 1)}>
          {en ? "Refresh notes" : "刷新笔记"}</button>
        {notes === undefined ? <span role="status">{en ? "Loading…" : "正在读取…"}</span>
          : notes === null ? <span role="alert" className="answer-error">{en ? "Cannot load notes. Try refreshing." : "读取失败，请重试。"}</span>
          : !notes.length && <span role="status">{en ? "No notes yet" : "暂无笔记"}</span>}
        {copied === null && <span role="alert" className="answer-error">{en ? "Copy failed. Try again." : "复制失败，请重试。"}</span>}
      </div>
      {notes?.map(note => <article key={note.id}>
        <div className="sv-phone-row">
          <time className="v2-setting-desc" dateTime={note.createdAt}>{new Date(note.createdAt).toLocaleString(en ? "en" : "zh-CN")}</time>
          <button type="button" className="v2-btn-pill compact" onClick={async () => setCopied(await onCopy(note.text) ? note.id : null)}>
            {copied === note.id ? en ? "Copied" : "已复制" : en ? "Copy note" : "复制笔记"}</button>
        </div>
        <p>{note.text}</p>
      </article>)}
    </div>}
  </details>;
}
