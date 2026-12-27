import { useEffect, useState } from "react";
import { ApiError, localExtensions, type ExtensionAction, type StandaloneExtension } from "../lib/api.ts";
import { BookIcon, ChevronDownIcon, ShieldIcon, WrenchIcon } from "./icons.tsx";

const errors: Record<string, [string, string]> = {
  MANUAL_ONLY: ["此技能仅允许手动调用，不能授权给模型。", "This skill does not allow model access."],
  INVALID_SKILL: ["请选择有效的 SKILL.md，开头需要 name 和 description。", "Choose a SKILL.md with name and description in its frontmatter."],
  INVALID_MCP_URL: ["请输入 http://127.0.0.1:端口/mcp，端口范围为 1024 到 65535。", "Use http://127.0.0.1:port/mcp and a port from 1024 to 65535."],
  INVALID_EXTENSION: ["请检查名称和文件。单个文件限 128 KiB，可附最多 12 份不同名的 md 或 txt 资料。", "Check names and files. Each file can be up to 128 KiB. Attach up to 12 distinct md or txt references."],
  NO_READERS: ["没有兼容的只读工具。服务需声明只读，支持无参数或单个搜索词查询。", "No compatible read-only tools. A tool must declare read-only access and accept no arguments or a single search term."],
  MCP_UNAVAILABLE: ["未能读取工具。请确认本机服务正在运行并支持免登录的 Streamable HTTP。", "Could not list tools. Check that the local service supports Streamable HTTP without authentication."],
  PREVIEW_EXPIRED: ["预览已过期，请重新预览。", "Preview expired. Please preview again."],
  EXTENSION_EXISTS: ["同名项目已存在，请先核对并移除旧授权。", "This name is in use. Review and remove the old grant first."],
  EXTENSION_STORE_INVALID: ["扩展配置文件损坏，已保留原文件。", "Invalid extensions file. The original has been preserved."],
  EXTENSION_LIMIT: ["最多可保存 32 个项目，总大小为 4 MiB。", "Up to 32 items and 4 MiB in total."],
  RATE_LIMITED: ["连接过于频繁，请稍后重试。", "Too many attempts. Please try again later."],
  LOCAL_ONLY: ["请在本机打开 Savalet 以管理扩展。", "Open Savalet on this device to manage extensions."],
};

async function importSkill(main: File, files: File[]): Promise<ExtensionAction> {
  if (main.name.toLowerCase() !== "skill.md") throw new Error("INVALID_SKILL");
  const names = files.map(file => file.name.toLowerCase());
  if (files.length > 12 || new Set(names).size !== files.length ||
      files.some(file => !/\.(md|txt)$/i.test(file.name)) || [main, ...files].some(file => file.size > 128 * 1024)) {
    throw new Error("INVALID_EXTENSION");
  }
  const references: Record<string, string> = {};
  for (const file of files) references["references/" + file.name] = await file.text();
  return { action: "preview_skill", markdown: await main.text(), references };
}

export function LocalExtensions({ en }: { en: boolean }) {
  const tr = (zh: string, english: string) => en ? english : zh;
  const [items, setItems] = useState<StandaloneExtension[]>([]);
  const [form, setForm] = useState<"skill" | "mcp" | "view" | "">("");
  const [preview, setPreview] = useState<StandaloneExtension>();
  const [selected, setSelected] = useState<string[]>([]);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [skill, setSkill] = useState<File>();
  const [references, setReferences] = useState<File[]>([]);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const request = new AbortController();
    setBusy(true);
    setError("");
    localExtensions(undefined, request.signal).then(data => setItems(data.entries.filter(item => item.kind === "skill" || item.kind === "mcp")), err => {
      if (!request.signal.aborted) setError(err instanceof ApiError ? err.code : "FAILED");
    }).finally(() => { if (!request.signal.aborted) setBusy(false); });
    return () => request.abort();
  }, [reload]);

  function reset(next: typeof form = "") {
    setForm(next); setPreview(undefined); setSelected([]); setConfirmRemove(false);
    setSkill(undefined); setReferences([]); setName(""); setUrl(""); setError("");
  }

  async function run(input: ExtensionAction | Promise<ExtensionAction>) {
    setBusy(true);
    setError("");
    try {
      const action = await input;
      setSaving(action.action === "toggle" || action.action === "grant" || action.action === "remove");
      const data = await localExtensions(action);
      setItems(data.entries.filter(item => item.kind === "skill" || item.kind === "mcp"));
      if (data.preview?.kind === "skill" || data.preview?.kind === "mcp") {
        setPreview(data.preview);
        if (action.action === "show") setForm("view");
      } else reset();
    } catch (err) {
      setError(err instanceof ApiError ? err.code : err instanceof Error ? err.message : "FAILED");
    } finally { setBusy(false); setSaving(false); }
  }
  const readonly = form === "view";
  const confirm = preview && !readonly && (preview.kind === "skill" || selected.length > 0);
  const close = <button type="button" className="v2-ghost-pill" disabled={busy} onClick={() => reset()}>
    {readonly ? tr("收起", "Close") : tr("取消", "Cancel")}
  </button>;

  return <section className="v2-plug-group" aria-busy={busy} data-setting="extensions"
    data-settings-draft={saving ? "saving" : skill || references.length || name || url ? "extensions" : undefined}>
    <div className="v2-plug-group-head">
      <h3>{tr("技能与 MCP", "Skills and MCP")}</h3>
      {!form && <div className="v2-plug-actions">
        <button type="button" className="v2-ghost-pill" disabled={busy} onClick={() => reset("skill")}>
          <BookIcon/>{tr("导入技能", "Import skill")}
        </button>
        <button type="button" className="v2-ghost-pill" disabled={busy} onClick={() => reset("mcp")}>
          <WrenchIcon/>{tr("连接 MCP", "Connect MCP")}
        </button>
      </div>}
    </div>
    <div className="v2-plug-list v2-ext">
      <p className="v2-ext-note">{tr("仅在本机 Work 中按需使用。仅知识库、自动写入时暂停。", "Available on demand in local Work. Paused during knowledge-only and automatic writes.")}</p>
      {form && <div className="v2-ext-config">
        {form === "skill" && !preview && <>
          <p>{tr("导入静态说明，按需附上 references 目录下的文件。不会加载插件脚本或授予新权限。", "Import text instructions and optional references. No scripts are loaded and no permissions are granted.")}</p>
          <label>SKILL.md<input type="file" accept=".md" disabled={busy} onChange={e => setSkill(e.target.files?.[0])}/></label>
          <label>{tr("参考资料（可选）", "References (optional)")}<input type="file" accept=".md,.txt" multiple disabled={busy} onChange={e => setReferences(Array.from(e.target.files ?? []))}/></label>
          <div className="v2-plug-actions">
            <button type="button" className="v2-mc-primary-sm" disabled={!skill || busy}
              onClick={() => skill && void run(importSkill(skill, references))}>{tr("预览技能", "Preview skill")}</button>
            {close}
          </div>
        </>}
        {form === "mcp" && !preview && <>
          <p>{tr("先启动你信任的本机 Streamable HTTP 服务。这里只获取工具清单，稍后选择允许查询的工具。", "Start a trusted local Streamable HTTP server. List its tools first, then select which ones to allow.")}</p>
          <label>{tr("服务名称", "Service name")}<input className="v2-mc-input" disabled={busy} maxLength={40}
            placeholder={tr("例如 文献库", "e.g. Library")} value={name} onChange={e => setName(e.target.value)}/></label>
          <label>{tr("本机地址", "Local endpoint")}<input className="v2-mc-input" disabled={busy}
            placeholder="http://127.0.0.1:8000/mcp" autoComplete="off" value={url} onChange={e => setUrl(e.target.value)}/></label>
          <div className="v2-plug-actions">
            <button type="button" className="v2-mc-primary-sm" disabled={busy || !name.trim() || !url.trim()}
              onClick={() => void run({ action: "discover", name: name.trim(), url: url.trim() })}>
              {busy ? tr("连接中…", "Connecting…") : tr("查看工具", "List tools")}
            </button>{close}
          </div>
        </>}
        {preview && <>
          <strong>{preview.name}</strong>
          {preview.kind === "skill" ? <>
            <p>{preview.description}</p>
            <pre>{preview.body}</pre>
            {Object.entries(preview.files ?? {}).map(([path, text]) =>
              <details key={path}><summary>{path}</summary><pre>{text}</pre></details>)}
          </> : <>
            <code>{preview.url}</code>
            <div className="v2-ext-readers">
              {preview.readers.map(r => <label key={r.name} className="v2-ext-reader">
                {!readonly && <input type="checkbox" checked={selected.includes(r.name)} disabled={busy}
                  onChange={e => setSelected(e.target.checked ? [...selected, r.name] : selected.filter(item => item !== r.name))}/>}
                <span><strong>{r.name}</strong> · {r.field ? tr("查询词", "Search term") : tr("无参数", "No arguments")}<br/>{r.description}</span>
              </label>)}
            </div>
          </>}
          {!readonly && <p className="v2-plug-boundary">
            <ShieldIcon width={16} height={16}/>
            {preview.kind === "skill" ? tr("技能内容可随任务发送到所选模型，请先检查隐私和来源。", "Check the source and contents. Skill text can be sent to your selected model.")
              : tr("仅授权你信任的只读工具，最多选 12 项。服务可能收到本轮消息中的查询词，查询结果可发送到所选模型。", "Trust only verified read-only tools. Select up to 12. The service can receive search phrases from the current message. Results can be sent to your model.")}
          </p>}
          <div className="v2-plug-actions">
            {readonly ? <>
              {confirmRemove && <span>{tr("移除授权和本机副本？原文件和外部服务会保留。", "Remove access and the local copy? Source files and services will be kept.")}</span>}
              <button type="button" className="v2-ghost-pill v2-plug-stop" disabled={busy}
                onClick={() => confirmRemove ? void run({ action: "remove", id: preview.id }) : setConfirmRemove(true)}>
                {confirmRemove ? tr("确认移除", "Confirm removal") : tr("移除", "Remove")}
              </button>
            </> : <button type="button" className="v2-mc-primary-sm" disabled={busy || !confirm || selected.length > 12}
              onClick={() => void run({ action: "grant", confirm: true, id: preview.id, tools: selected })}>
              {tr("授权并启用", "Allow and enable")}
            </button>}
            {close}
          </div>
        </>}
      </div>}
      {error && <div className="v2-plug-feedback" role="alert">
        {errors[error]?.[en ? 1 : 0] ?? tr("操作失败，请重试。", "Unable to complete this action.")}
        {!form && <button type="button" className="v2-ghost-pill" onClick={() => setReload(value => value + 1)}>{tr("重试", "Retry")}</button>}
      </div>}
      {!form && items.map(item => <article className="v2-plug-row v2-plug-head" key={item.id}>
        <button type="button" className="v2-plug-toggle" disabled={busy} onClick={() => void run({ action: "show", id: item.id })}>
          <span className="v2-plug-icon">{item.kind === "skill" ? <BookIcon width={20} height={20}/> : <WrenchIcon width={20} height={20}/>}</span>
          <span className="v2-plug-label">
            <strong>{item.name}<ChevronDownIcon width={14} height={14}/></strong>
            <span>{item.kind === "skill" ? item.description : item.url + " · " + tr(item.readers.length + " 个工具", item.readers.length + " tools")}</span>
          </span>
        </button>
        <button type="button" className={item.enabled ? "v2-switch on" : "v2-switch"} aria-label={item.name} role="switch"
          disabled={busy} aria-checked={item.enabled} onClick={() => void run({ action: "toggle", id: item.id, enabled: !item.enabled })}>
          <span className="v2-switch-thumb" />
        </button>
      </article>)}
    </div>
  </section>;
}
