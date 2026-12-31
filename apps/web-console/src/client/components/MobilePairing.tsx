import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError, mobileNotes, mobilePairing,
  type MobilePairingAction, type MobilePairingState, type MobileSessionAction, type SharedMobileNote,
  type MobileTransfer, type PhonePermissions,
} from "../lib/api.ts";
import { ConfirmAction } from "./ActionMenu.tsx";
import { CopyIcon, RefreshIcon } from "./icons.tsx";

function pairingError(code: string, en: boolean) {
  switch (code) {
    case "MOBILE_STORAGE":
      return en ? "Cannot save paired devices. Check the data folder before retrying." : "无法保存配对，请检查数据目录后重试。";
    case "MOBILE_HOST_UNAVAILABLE":
      return en ? "No usable network address. Check your Wi-Fi or select an address under Advanced." : "未找到可用的网络地址，请检查 Wi-Fi 或在高级选项中手动选择地址。";
    case "MOBILE_RELAY_UNAVAILABLE":
      return en ? "The relay is unavailable. Reload to review your options or connect on the same network." : "中继暂不可用。请重新获取状态，或在同一网络下直连。";
    case "MOBILE_START_FAILED":
      return en ? "Could not start sharing. Check the network or try another address." : "未能开启共享，请检查网络或换一个地址。";
    case "MOBILE_STALE":
      return en ? "This request changed or expired. Check the latest status before trying again." : "请求已变化或过期，请重新查看配对状态。";
    case "MOBILE_CHAT_UNAVAILABLE":
      return en ? "The chat model changed or is unavailable. Review it before approving." : "对话模型已变更或不可用，请重新核对后批准。";
    case "MOBILE_KNOWLEDGE_CHANGED":
      return en ? "The folder selection changed. Reload and review this phone’s permissions." : "目录范围已变化，请重新获取状态并核对此手机的授权。";
    case "MOBILE_UPLOAD_CONFLICT":
      return en ? "The file changed. Nothing was overwritten. Reopen the latest version on the phone before submitting again." : "文件已变化，未覆盖原件。请在手机打开最新版本后重新提交。";
    case "MOBILE_UPLOAD_FAILED":
      return en ? "Could not save the note. Reload to review the request again or decline it." : "未能写入笔记。请刷新后重新核对或拒绝此请求。";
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
  const [saved, setSaved] = useState<{ id: string; scope: string }>();
  const [resolved, setResolved] = useState<{ sessionId: string; allow: boolean }>();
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
    if (!silent) {
      setBusy(true);
      setSaved(undefined);
      setResolved(undefined);
    }
    try {
      const result = await mobilePairing(controller.signal, action);
      if (request.current !== controller) return;
      setState(result);
      if (action?.action === "knowledge") setSaved({ id: action.id, scope: accessKey(action) });
      if (action?.action === "resolve_upload") setResolved({ sessionId: action.sessionId, allow: action.allow });
      setError("");
      if (result.running || result.starting || result.autoStart) poll.current = window.setTimeout(() => void update(undefined, true), 2000);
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
  return { state, busy, error, saved, resolved, run };
}

type ChoiceProps = { en: boolean; busy: boolean; run: (action: MobileSessionAction) => void };
type CopyKey = (value: string) => Promise<boolean>;

function StartSharing({ en, state, busy, run }: {
  en: boolean; state: MobilePairingState; busy: boolean; run: (action?: MobilePairingAction) => void;
}) {
  const [host, setHost] = useState(state.savedHost || "auto");
  const [consent, setConsent] = useState(false);
  const available = state.relayAvailable && !!state.relayHost;
  const relay = available && consent;
  const hasAddress = host === "auto" ? state.hosts.length > 0 : state.hosts.includes(host);
  const ready = hasAddress || (relay && host === "auto");
  return <>
    <div className="sv-phone-block">
      <strong>{en ? "Pair by QR code or key" : "扫码或使用密钥配对"}</strong>
      <span className="v2-setting-desc">{en
        ? "On the same network, start sharing and scan the code with your phone. For mobile data, enable the relay below first."
        : "同一网络下，开启共享后用手机扫码即可。使用移动数据时，请先启用下方的公网中继。"}</span>
    </div>
    <div className="sv-phone-block">
      <label><input type="checkbox" checked={relay} disabled={busy || !available} aria-describedby="phone-relay-privacy"
        onChange={event => setConsent(event.target.checked)} />
        {en ? state.rememberAvailable ? "Allow internet relay while connected" : "Allow an internet relay for this session" : state.rememberAvailable ? "允许通过公网中继连接" : "本次共享允许公网中继"}</label>
      <span id="phone-relay-privacy" className="v2-setting-desc">
        {available ? <>
          <bdi>{state.relayHost}</bdi>
          {en ? " may be contacted when a direct connection is slow or unavailable. The relay sees IP addresses, timing, traffic volume and a random session ID. It cannot read notes, chats or library content."
            : " 在直连较慢或不可用时也会尝试连接。中继可见 IP 地址、通信时间、流量和随机会话标识，无法读取笔记、对话和知识库内容。"}
        </> : <>
          {en ? "No relay configured. Direct pairing still works on the same network. " : "暂未配置中继，同一网络下仍可直连。"}
          <a href="https://github.com/InfiniteScope/Savalet/blob/main/docs/mobile-relay.md" target="_blank" rel="noopener noreferrer">
            {en ? "Set up your own relay" : "自建中继指南"}</a>
        </>}
      </span>
    </div>
    {state.rememberAvailable && <span className="v2-setting-desc">{en
      ? "Remember for up to 90 days. Savalet reconnects at startup, including the relay if enabled. Automatic mode advertises a random ID on your network. One-time sharing ends on exit."
      : "记住设备最长 90 天，启动 Savalet 时恢复连接和已授权的中继。自动模式在局域网广播随机标识。仅本次共享会在退出时结束。"}</span>}
    <details className="sv-phone-network">
      <summary>{en ? "Advanced" : "高级选项"} · {host === "auto" ? en ? "Automatic" : "自动选择网络" : host}</summary>
      <div className="sv-phone-row">
        <select className="select-input" aria-label={en ? "Network address" : "网络地址"} disabled={busy}
          value={host} onChange={event => setHost(event.target.value)}>
          <option value="auto">{en ? "Automatic" : "自动选择"}</option>
          {host !== "auto" && !hasAddress && <option value={host} disabled>{host}</option>}
          {state.hosts.map(item => <option key={item} value={item}>{item}</option>)}
        </select>
        <button type="button" className="v2-btn-pill" disabled={busy} onClick={() => run()}>
          <RefreshIcon width={14} height={14} />{en ? "Refresh addresses" : "刷新地址"}</button>
      </div>
    </details>
    <div className="sv-phone-row">
      {state.rememberAvailable && <button type="button" className="v2-btn-pill primary" disabled={busy || !ready}
        onClick={() => run({ action: "start", host, relay, remember: true })}>
        {state.remembered ? en ? "Resume connections" : "恢复连接" : en ? "Enable & remember devices" : "开启并记住设备"}</button>}
      {!state.remembered && <button type="button" className="v2-btn-pill" disabled={busy || !ready}
        onClick={() => run({ action: "start", host, relay })}>{en ? "Start sharing" : "开启共享"}{state.rememberAvailable && (en ? " · Once" : " · 仅本次")}</button>}
      {!ready && <span role="status" className="v2-setting-desc">{host === "auto"
        ? en ? "No local address. Check your network, then refresh addresses under Advanced." : "未找到可用地址，请连接网络后在高级选项中刷新地址。"
        : en ? "Address unavailable. Select a different one." : "所选地址已不可用，请重新选择。"}</span>}
    </div>
  </>;
}

function RelayStatus({ en, state }: { en: boolean; state: MobilePairingState }) {
  if (!state.relayState || state.relayState === "off") return null;
  const labels = {
    connecting: en ? "Connecting this computer to the relay…" : "电脑正在连接中继…",
    online: en ? "This computer is connected to the relay" : "电脑已连接中继",
    retrying: en ? "Relay unreachable. Retrying…" : "当前中继不可达，正在重试…",
    expired: en ? "Relay access expired" : "中继授权已到期",
  };
  return <div className="sv-phone-block">
    <span className="v2-setting-desc" role="status">{labels[state.relayState]} · <bdi>{state.relayHost}</bdi></span>
    {state.relayState === "expired" && <span className="v2-setting-desc">{en
      ? "Existing phones can still use available direct connections. To pair again, save any shared notes and restart sharing on the same network."
      : "已配对的手机仍可使用可达的直连地址。若要重新配对，请先保留需要的笔记，再在同一网络下重新开启共享。"}</span>}
    {state.relayState === "retrying" && <span className="v2-setting-desc">{en
      ? "Direct connections take priority. To switch to direct only, copy any shared notes, stop sharing, start again without the relay and rescan on the same network."
      : "手机会优先尝试直连。如需仅直连，请先复制要保留的笔记，再停止共享。不勾选中继重新开启，在同一网络下再次扫码。"}</span>}
  </div>;
}

type Folders = NonNullable<MobilePairingState["knowledgeWorkspaces"]>;
type Access = PhonePermissions & { knowledgeIds?: string[] };

function accessKey(access: Access) {
  return JSON.stringify([[...(access.knowledgeIds ?? [])].sort(), !!access.agent, !!access.profile, !!access.upload, !!access.digest, !!access.autoKnowledge]);
}

function grants(access: Access, previous?: Access): PhonePermissions {
  return {
    ...(access.autoKnowledge || previous?.autoKnowledge ? { autoKnowledge: !!access.autoKnowledge } : {}),
    ...(access.digest || previous?.digest ? { digest: !!access.digest } : {}),
    ...(access.profile || previous?.profile ? { profile: !!access.profile } : {}),
    ...(access.agent || previous?.agent ? { agent: !!access.agent } : {}),
    ...(access.upload || previous?.upload ? { upload: !!access.upload } : {}),
  };
}

function FolderChoices({ en, busy, folders, chat, access, setAccess, onSave, initial = {}, saved }: {
  en: boolean; busy: boolean; folders: Folders; chat: boolean; access: Access; setAccess: (value: Access) => void;
  onSave?: () => void; initial?: Access; saved?: boolean;
}) {
  const [filter, setFilter] = useState("");
  const dirty = accessKey(initial) !== accessKey(access);
  const values = access.knowledgeIds ?? [];
  const canSubmit = (ids: string[]) => folders.some(folder => folder.writable && ids.includes(folder.id));
  const onChange = (ids: string[]) => setAccess({ ...access, knowledgeIds: ids, autoKnowledge: !!access.autoKnowledge && chat && ids.length > 0, upload: !!access.upload && canSubmit(ids) });
  const matches = folders.filter(f => f.name.toLowerCase().includes(filter.trim().toLowerCase()));
  return <div className="sv-phone-library" data-settings-draft={dirty ? busy ? "saving" : "phone" : undefined}>
    <details>
      <summary>{en ? "Read-only library" : "只读知识库"} · {values.length
        ? en ? values.length + " selected" : "已选 " + values.length + " 个目录"
        : en ? "Off" : "关闭"}{onSave && dirty && (en ? " · Unsaved" : " · 未保存")}</summary>
      <div className="sv-phone-block">
        <span className="v2-setting-desc">{folders.length
          ? en ? "Allow browsing selected folders, opening original PDF pages, searching and saving indexed text. Frozen folders are excluded. Offline copies may remain until the next access check."
            : "允许浏览所选目录、查看 PDF 原页、检索和保存已索引正文。冻结目录不可读。撤销授权后，手机下次核对权限时才会清理离线副本。"
          : en ? "No folders available. Add a folder to your library first." : "暂无可用目录，请先在知识库添加目录。"}</span>
        {folders.length > 6 && <input className="text-input" type="search" value={filter} onChange={e => setFilter(e.target.value)}
          placeholder={en ? "Find a folder" : "搜索目录"} aria-label={en ? "Find a folder" : "搜索目录"} />}
        {!!folders.length && <div className="sv-phone-folders">
          {matches.length ? matches.map(folder => {
            const checked = values.includes(folder.id);
            return <label key={folder.id}>
              <input type="checkbox" checked={checked} disabled={busy || (!checked && values.length >= 512)}
                onChange={() => onChange(checked ? values.filter(id => id !== folder.id) : [...values, folder.id])} />
              <bdi>{folder.name}</bdi>
              {folder.writable && <span className="v2-setting-desc">{en ? "Accepts submissions" : "可申请写入"}</span>}
            </label>;
          }) : <span className="v2-setting-desc">{en ? "No matching folders" : "没有匹配的目录"}</span>}
        </div>}
        {values.length >= 512 && <span className="v2-setting-desc">{en ? "Up to 512 folders" : "最多选择 512 个目录"}</span>}
        {folders.length > 0 && folders.length <= 512 && values.length < folders.length &&
          <button type="button" className="v2-btn-pill compact" disabled={busy} onClick={() => onChange(folders.map(f => f.id))}>
            {en ? "Select all current folders" : "选择全部现有目录"} ({folders.length})</button>}
        {!!values.length && <button type="button" className="v2-btn-pill compact" disabled={busy} onClick={() => onChange([])}>
          {en ? "Clear selection" : "清空选择"}</button>}
      </div>
    </details>
    {chat && !!values.length && <>
      <label><input type="checkbox" disabled={busy} checked={!!access.autoKnowledge}
        onChange={e => setAccess({ ...access, autoKnowledge: e.target.checked })} />
        {en ? "Search these folders by default in phone chat" : "手机对话默认检索这些目录"}</label>
      <span className="v2-setting-desc">{en
        ? "Matching passages or manually attached material may go to your selected model."
        : "检索命中的片段和手动附上的资料可能发送给所选模型。"}</span>
    </>}
    <div className="sv-phone-permissions">
      <label>
        <input type="checkbox" disabled={busy || !chat} checked={!!access.agent} aria-label={en ? "Agent tools" : "Agent 工具"}
          onChange={e => setAccess({ ...access, agent: e.target.checked })} />
        <span>{en ? "Agent tools" : "Agent 工具"}
          <span className="v2-setting-desc">{!chat ? en ? "Requires chat" : "需先允许对话"
            : en ? "Read-only tools. Results may go to the selected chat model." : "仅限只读工具，结果可能发送给所选模型。"}</span>
        </span>
      </label>
      <label>
        <input type="checkbox" disabled={busy} checked={!!access.digest} aria-label={en ? "Discovery feed" : "发现内容"}
          onChange={e => setAccess({ ...access, digest: e.target.checked })} />
        <span>{en ? "Discovery feed" : "发现内容"}
          <span className="v2-setting-desc">{en ? "Share public titles, excerpts and links cached by Discover. The selection can reveal interests." : "共享发现页已缓存的公开标题、摘录和链接。选文可能透露兴趣。"}</span>
        </span>
      </label>
      <label>
        <input type="checkbox" disabled={busy} checked={!!access.profile} aria-label={en ? "Personal profile" : "用户画像"}
          onChange={e => setAccess({ ...access, profile: e.target.checked })} />
        <span>{en ? "Personal profile" : "用户画像"}
          <span className="v2-setting-desc">{en ? "View global preferences. Suggestions require desktop review." : "查看全局偏好，建议需在电脑审核。"}</span>
        </span>
      </label>
      <label>
        <input type="checkbox" disabled={busy || !canSubmit(values)} checked={!!access.upload} aria-label={en ? "Library submissions" : "手机入库"}
          onChange={e => setAccess({ ...access, upload: e.target.checked })} />
        <span>{en ? "Library submissions" : "手机入库"}
          <span className="v2-setting-desc">{canSubmit(values)
            ? en ? "Approve each new note or revision on this computer." : "新增或修改手机笔记，每次都需电脑批准。"
            : en ? "Select a folder that accepts submissions first." : "请先选择可申请写入的目录。"}</span>
        </span>
      </label>
    </div>
    {saved && !dirty && <span className="v2-setting-desc" role="status">{en ? "Device access saved" : "已保存设备授权"}</span>}
    {onSave && dirty && <div className="sv-phone-row">
      <button type="button" className="v2-btn-pill primary" disabled={busy} onClick={onSave}>
        {en ? "Save access" : "保存授权"}</button>
      <button type="button" className="v2-btn-pill" disabled={busy} onClick={() => setAccess(initial)}>{en ? "Cancel" : "取消"}</button>
    </div>}
  </div>;
}

function PhoneLibrary({ en, busy, run, folders, device, saved }: ChoiceProps & {
  folders: Folders; device: MobilePairingState["devices"][number]; saved: boolean;
}) {
  const [access, setAccess] = useState<Access>(device);
  return <FolderChoices en={en} busy={busy} folders={folders} chat={device.chat} initial={device} saved={saved}
    access={access} setAccess={setAccess} onSave={() => run({
      action: "knowledge", id: device.id, knowledgeIds: access.knowledgeIds ?? [], ...grants(access, device),
    })} />;
}

function PendingPhone({ en, busy, run, phone, target, folders }: ChoiceProps & {
  phone: NonNullable<MobilePairingState["pending"]>; target: string | null; folders?: Folders;
}) {
  const [append, setAppend] = useState(false);
  const [chat, setChat] = useState(false);
  const [access, setAccess] = useState<Access>({});
  const knowledgeIds = access.knowledgeIds ?? [];
  const all = folders && folders.length > 0 && folders.length <= 512 && folders.every(f => knowledgeIds.includes(f.id));
  return <div className="sv-phone-block sv-phone-request">
    <strong role="status">{en ? "Pair with " : "是否与 "}<bdi>{phone.name}</bdi>{en ? "?" : " 配对？"}</strong>
    <span className="v2-setting-desc">{en
      ? "Only approve a request you just made. Check the phone name within 45 seconds. Notes are read-only by default."
      : "请在 45 秒内核对手机名称，只批准自己发起的请求。默认仅可读取共享笔记。"}</span>
    {folders && folders.length > 0 && folders.length <= 512 && <div className="sv-phone-block">
      <button type="button" disabled={busy || !!all && (!target || chat && !!access.autoKnowledge)}
        className="v2-btn-pill compact" onClick={() => {
          setAccess({ ...access, knowledgeIds: folders.map(f => f.id), autoKnowledge: !!target });
          setChat(!!target);
        }}>
        {target ? en ? "Select current folders and enable library chat" : "选中全部现有目录并开启知识库对话"
          : en ? "Select current folders" : "选中全部现有目录"} ({folders.length})</button>
      <span className="v2-setting-desc">{en ? "Review below and approve. New folders stay private. Only files chosen on the phone are saved offline."
        : "核对下方权限后批准。新增目录不会自动开放，手机按需下载正文。"}</span>
    </div>}
    <label><input type="checkbox" disabled={busy} checked={append} onChange={e => setAppend(e.target.checked)} />
      {en ? "Allow adding notes" : "允许新增笔记"}</label>
    <label><input type="checkbox" disabled={busy || !target} checked={chat} onChange={e => {
      setChat(e.target.checked);
      if (!e.target.checked) setAccess({ ...access, agent: false, autoKnowledge: false });
    }} />
      {en ? "Allow chat using this computer’s model" : "允许使用电脑上的模型对话"}</label>
    <span className="v2-setting-desc">{target
      ? (en ? "Messages go to " : "手机消息将发送给 ") + target + (en ? ". Charges may apply. Pair again if the model changes." : "，可能产生费用。更换模型后需重新配对。")
      : en ? "Set a default chat model on this computer to enable chat." : "请先在电脑上设置默认对话模型。"}</span>
    {folders && <FolderChoices en={en} busy={busy} folders={folders} chat={chat} access={access} setAccess={setAccess} />}
    <div className="sv-phone-row">
      <button type="button" className="v2-btn-pill primary" disabled={busy} onClick={() => run({
        action: "approve", id: phone.id, access: append ? "append" : "read",
        ...(knowledgeIds.length ? { knowledgeIds } : {}),
        ...grants(access),
        ...(chat && target ? { chat: true, chatTarget: target } : { chat: false }),
      })}>{en ? "Approve pairing" : "批准配对"}</button>
      <button type="button" className="v2-btn-pill" disabled={busy} onClick={() => run({ action: "deny", id: phone.id })}>
        {en ? "Deny" : "拒绝"}</button>
    </div>
  </div>;
}

// Match the route summary on the phone. Automatic invitations may carry
// several addresses, including a loopback-only placeholder for relay use.
function invitationRoute(state: MobilePairingState, en: boolean) {
  if (!state.invitation?.startsWith("sv3|")) return state.origin;
  if (!state.relayState || state.relayState === "off") {
    return en ? "Direct only · Use the same local network" : "仅直连 · 请使用同一局域网";
  }
  if (!state.relayHost) return en ? "Encrypted relay" : "加密中继";
  if (state.origin?.startsWith("https://127.0.0.1:")) {
    return en ? "Encrypted relay via " + state.relayHost : "经 " + state.relayHost + " 加密中继";
  }
  return en ? "Direct first · Encrypted fallback via " + state.relayHost : "直连优先 · 可经 " + state.relayHost + " 加密中继";
}

function InvitePhone({ en, busy, run, state, onCopy }: ChoiceProps & {
  state: MobilePairingState; onCopy: CopyKey;
}) {
  const { invitation, expiresAt, qr } = state;
  const [copy, setCopy] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  const valid = invitation && expiresAt && expiresAt > Date.now();
  const pin = invitation?.split("|", 3)[invitation.startsWith("sv3|") ? 2 : 1];
  // Multi-address invitations can be dense. Keep each QR module an
  // integer number of CSS pixels at the default zoom, even on large codes.
  const edge = qr && qr.size * Math.max(3, Math.ceil(216 / qr.size));
  return <div className="sv-phone-row">
    {!!valid && qr && <svg className="sv-phone-qr" role="img" aria-label={en ? "Pairing QR code" : "配对二维码"}
      width={edge} height={edge} viewBox={"0 0 " + qr.size + " " + qr.size}><path d={qr.path} /></svg>}
    <div className="sv-phone-block">
      {!!valid && <>
        <strong role="status">{en ? "Waiting for a scan or a key" : "等待手机扫码或输入密钥"}</strong>
        {pin && /^[0-9a-f]{64}$/i.test(pin) && <span className="sv-phone-pin">
          {invitationRoute(state, en)} · {en ? "Fingerprint " : "指纹 "}{pin.slice(0, 8)}…{pin.slice(-8)}
        </span>}
        <span className="v2-setting-desc">{en
          ? "Open Savalet on your phone and verify the fingerprint. Stay here to approve the request. Keep the invitation private."
          : "在手机上打开 Savalet，核对两端指纹。请留在此页确认请求，勿外传二维码或密钥。"}</span>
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
          <RefreshIcon width={14} height={14} />{valid ? en ? "New invitation" : "刷新邀请"
            : en ? "Pair another phone" : "重新生成配对邀请"}</button>
      </div>
      {copy === "failed" && <span role="alert" className="answer-error">{en
        ? "Copy failed. Try again or scan the code." : "复制失败，请重试或扫码。"}</span>}
    </div>
  </div>;
}

function PausedPhones({ en, state, busy, run }: {
  en: boolean; state: MobilePairingState; busy: boolean; run: (action?: MobilePairingAction) => void;
}) {
  const [selected, setSelected] = useState<string>();
  const device = state.devices.find(row => row.id === selected);
  const forget = en ? "Forget all devices" : "清除全部配对";
  const revoke = en ? "Revoke" : "撤销授权";
  return <>
    <div className="sv-phone-row">
      <strong>{state.autoStart ? en ? "Retrying connection" : "正在重试连接" : en ? "Connections paused" : "连接已暂停"}</strong>
      {state.autoStart && <button type="button" className="v2-btn-pill" disabled={busy}
        onClick={() => run({ action: "stop" })}>{en ? "Pause" : "暂停"}</button>}
      <button type="button" className="v2-btn-pill danger" disabled={busy} onClick={() => setSelected("all")}>{forget}</button>
    </div>
    {state.devices.map(row => <div key={row.id} className="sv-phone-row">
      <bdi>{row.name}</bdi>
      <button type="button" className="v2-btn-pill" disabled={busy} onClick={() => setSelected(row.id)}>{revoke}</button>
    </div>)}
    {(selected === "all" || device) && <ConfirmAction title={device ? revoke : forget} cancel={en ? "Cancel" : "取消"}
      confirm={device ? revoke : forget}
      explanation={device ? (en ? "Revoke access for " : "撤销授权 · ") + device.name :
        en ? "Delete all pairings and inbox notes? Library files remain." : "删除全部配对与收件箱笔记？知识库文件保留。"}
      onCancel={() => setSelected(undefined)} onConfirm={() => {
        setSelected(undefined);
        if (!busy) run(device ? { action: "revoke", id: device.id } : { action: "forget" });
      }} />}
  </>;
}

export function MobilePairing({ en, onCopy }: { en: boolean; onCopy: CopyKey }) {
  const { state, busy, error, saved, resolved, run } = usePairing();
  const [confirmation, setConfirm] = useState<{ sessionId: string; device?: { id: string; name: string } }>();
  const sessionId = state?.sessionId;
  const folders = state?.knowledgeWorkspaces;
  const scopeKey = JSON.stringify([sessionId, folders]);
  const confirm = sessionId && confirmation?.sessionId === sessionId ? confirmation : undefined;
  const perform = (action: MobileSessionAction) => {
    if (sessionId) void run({ ...action, sessionId });
  };
  const stop = state?.remembered ? en ? "Pause connections" : "暂停连接" : en ? "Stop sharing" : "停止共享";
  const revoke = en ? "Revoke" : "撤销授权";
  const warning = state?.remembered ? (en ? "Pausing keeps paired devices and the note inbox. Revoke a phone to end access. Downloaded copies clear when it reconnects." : "暂停保留配对和收件箱。撤销单台手机的授权后，该手机下次连通时清理下载副本。") : en
    ? "Closing settings keeps sharing active. Stopping sharing or quitting Savalet clears temporary notes and ends access. Saved files and profile suggestions stay on this computer. Pair again to reconnect."
    : "关闭设置后继续共享。停止共享或退出 Savalet 会清空临时笔记并结束授权，已入库文件和画像建议仍保留在电脑上。再次连接需重新配对。";
  return <section className="sv-phone" aria-label={en ? "Phone pairing" : "手机配对"}>
    {error && <div className="sv-phone-row">
      <span role="alert" className="answer-error">{pairingError(error, en)}</span>
      <button type="button" className="v2-btn-pill" disabled={busy} onClick={() => { setConfirm(undefined); void run(); }}>
        {en ? "Reload status" : "重新获取状态"}</button>
    </div>}
    {busy && <span role="status" className="v2-setting-desc">{state ? en ? "Updating…" : "正在处理…" : en ? "Checking…" : "正在检查…"}</span>}
    {state && <>
      {state.resumeError && !state.running && <span role="alert" className="answer-error">{pairingError(state.resumeError, en)}</span>}
      {state.starting && <span role="status">{en ? "Reconnecting…" : "正在恢复连接…"}</span>}
      {state.running ? <>
        <div className="sv-phone-row">
          <strong className="sv-phone-active">{en ? "Sharing enabled on this computer" : "电脑已开启共享"}</strong>
          <button type="button" className="v2-btn-pill danger" disabled={busy || !sessionId}
            onClick={() => sessionId && setConfirm({ sessionId })}>{stop}</button>
        </div>
        <RelayStatus en={en} state={state} />
        {resolved && resolved.sessionId === sessionId && <span role="status" className="sv-phone-active">{resolved.allow
          ? en ? "Saved to the library" : "已写入知识库"
          : en ? "Submission declined" : "已拒绝入库"}</span>}
        {!!sessionId && !!state.transferCount && <UploadReview key={"uploads:" + sessionId} sessionId={sessionId}
          en={en} busy={busy} run={perform} count={state.transferCount} resolved={resolved} />}
        {state.pending
          ? <PendingPhone key={JSON.stringify([scopeKey, state.pending.id, state.chatTarget])}
              en={en} busy={busy} run={perform} phone={state.pending} target={state.chatTarget} folders={folders} />
          : state.relayState !== "expired" && <InvitePhone key={sessionId + "-" + state.expiresAt} en={en} busy={busy} run={perform} state={state} onCopy={onCopy} />}
        {state.devices.map(device => <div key={device.id} className="sv-phone-row sv-phone-device">
          <div className="sv-phone-block">
            <strong><bdi>{device.name}</bdi> · <span role="status">{device.confirmed
              ? en ? "Confirmed by phone" : "手机已确认"
              : en ? "Approved, waiting for the phone" : "已授权，等待手机确认"}</span></strong>
            {!device.confirmed && <span className="v2-setting-desc">{en
              ? "Keep Savalet open on the phone. Approval expires after 5 minutes without confirmation."
              : "请在手机上保持 Savalet 打开。若 5 分钟内未确认，将自动撤销授权。"}</span>}
            {device.confirmed && !!device.lastSeenAt && <span className="v2-setting-desc">
              {en ? "Last contact " : "上次通信 "}{new Date(device.lastSeenAt).toLocaleString(en ? "en" : "zh-CN")}
              {device.transport === "relay" && (en ? " · Relay" : " · 中继")}
              {device.transport === "direct" && (en ? " · Direct" : " · 直连")}
            </span>}
            <span className="v2-setting-desc">
              {device.access === "append" ? en ? "Read & add notes" : "可读和新增" : en ? "Read-only" : "只读"}
              {device.chat && (en ? " · Chat enabled" : " · 允许对话")}
              {en ? " · Expires " : " · 到期时间 "}{new Date(device.expiresAt).toLocaleString(en ? "en" : "zh-CN")}
            </span>
            {device.confirmed && folders && <PhoneLibrary key={JSON.stringify([scopeKey, accessKey(device), device.chat])}
              en={en} busy={busy} run={perform} device={device} folders={folders}
              saved={saved?.id === device.id && saved.scope === accessKey(device)} />}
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
        {state.remembered && <PausedPhones en={en} state={state} busy={busy || !!state.starting} run={run} />}
        <StartSharing key={JSON.stringify([state.relayHost, state.remembered, state.savedHost])}
          en={en} state={state} busy={busy || !!state.starting || !!state.autoStart} run={run} />
      </>}
      <span className="v2-setting-desc">{warning}</span>
    </>}
  </section>;
}

function UploadReview({ sessionId, en, busy, run, count, resolved }: ChoiceProps & {
  sessionId: string; count: number; resolved?: { sessionId: string; allow: boolean };
}) {
  const [open, setOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [items, setItems] = useState<MobileTransfer[] | null>();
  useEffect(() => {
    setItems(undefined);
    if (!open) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    let current = true;
    mobileNotes(controller.signal).then(result => {
      if (current) setItems(result.running && result.sessionId === sessionId && result.transfers ? result.transfers : null);
    }).catch(() => {
      if (current) setItems(null);
    }).finally(() => window.clearTimeout(timeout));
    return () => {
      current = false;
      controller.abort();
    };
  }, [open, count, sessionId, refresh, resolved]);
  return <details className="sv-phone-request sv-phone-review" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{en ? "Library submissions" : "待确认入库"} · {count}</summary>
    {open && <div className="sv-phone-notes">
      <div className="sv-phone-row">
        <button type="button" className="v2-btn-pill" disabled={busy || items === undefined} onClick={() => setRefresh(n => n + 1)}>
          {en ? "Refresh submissions" : "刷新申请"}</button>
        {items === undefined ? <span role="status">{en ? "Loading…" : "正在读取…"}</span>
          : items === null ? <span role="alert" className="answer-error">{en ? "Cannot load submissions. Refresh to retry." : "读取失败，请刷新重试。"}</span>
          : !items.length && <span role="status">{en ? "Nothing pending" : "暂无申请"}</span>}
      </div>
      {items?.map(item => <article key={item.id}>
        <strong><bdi>{item.deviceName}</bdi> · {item.mode === "update" ? en ? "Replace contents" : "替换全文" : en ? "Create" : "新增"}</strong>
        <div><bdi>{item.folder}</bdi> / <bdi>{item.title}</bdi></div>
        <time className="v2-setting-desc">{new Date(item.createdAt).toLocaleString(en ? "en" : "zh-CN")}</time>
        <p dir="auto" tabIndex={0} aria-label={en ? "Proposed contents" : "拟写入的全文"}>{item.text}</p>
        <div className="sv-phone-row">
          <button type="button" className="v2-btn-pill" disabled={busy}
            onClick={() => run({ action: "resolve_upload", id: item.id, allow: false })}>
            {en ? "Decline" : "拒绝入库"}</button>
          <button type="button" className="v2-btn-pill primary" disabled={busy}
            onClick={() => run({ action: "resolve_upload", id: item.id, allow: true })}>
            {item.mode === "update" ? en ? "Approve replacement" : "确认替换全文" : en ? "Approve new file" : "确认新增文件"}</button>
        </div>
      </article>)}
    </div>}
  </details>;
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
    <summary>{en ? "Note inbox · latest 20" : "笔记收件箱 · 最近 20 条"}</summary>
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
