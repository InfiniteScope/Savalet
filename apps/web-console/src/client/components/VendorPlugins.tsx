import { useEffect, useRef, useState } from "react";
import { ApiError, localExtensions, type DshConnection, type ExtensionAction, type VendorPlugin, type VendorScan } from "../lib/api.ts";
import { DshBridge } from "./DshBridge.tsx";
import { checkVendorChange, checkVendorPreview, prepareRuntimePreview, prepareVendorPreview, vendorMessage } from "../lib/vendor-plugin.ts";
import { VendorSources, type ScriptFile, type VendorSelection } from "./VendorSources.tsx";
import { CopyCommand, VendorTools } from "./VendorTools.tsx";
import { ChevronDownIcon, FolderIcon, PuzzlePluginIcon, RefreshIcon, ShieldIcon } from "./icons.tsx";

type Request = Extract<ExtensionAction, { action: "grant" | "show" | "remove" | "toggle" }> | VendorSelection;
type Inspection = { plugin: VendorPlugin; installing: boolean; target?: VendorPlugin; skipped?: number };
const sources = { savalet: "Savalet", pi: "Pi", dsh: "DSH", skills: "Agent Skills" };

function PluginContents({ plugin, skipped = 0, en, canCopy }: { plugin: VendorPlugin; skipped?: number; en: boolean; canCopy: boolean }) {
  return <>
    <div className="sv-vendor-heading">
      <strong><bdi>{plugin.name}</bdi> · {plugin.version}</strong>
      <div>{en ? "Source" : "来源"} · {sources[plugin.format]}{plugin.folder !== plugin.name && <> / <bdi>{plugin.folder}</bdi></>}</div>
      <code>{en ? "Package ID" : "插件标识"} · <bdi>{plugin.package_id}</bdi></code>
      {plugin.description !== plugin.name && <p><bdi>{plugin.description}</bdi></p>}
    </div>
    {(skipped > 0 || plugin.warnings.length > 0) && <ul className="sv-vendor-notices">
      {skipped > 0 && <li>{en ? "Skipped files outside the supported paths: " + skipped : "已跳过 " + skipped + " 个不在支持范围内的文件。"}</li>}
      {plugin.warnings.map(code => <li key={code}>{vendorMessage(code, en, true)}</li>)}
    </ul>}
    {plugin.resources.length > 0 && <div className="sv-vendor-resources">
      <strong>{en ? "Review contents" : "核对原文与参考资料"} · {plugin.resources.length}</strong>
      {plugin.resources.map((resource, index) => <details key={index}>
        <summary><span>{resource.kind === "skill" ? (en ? "Skill" : "技能") : (en ? "Prompt" : "提示词")}</span>
          <bdi>{resource.name}</bdi></summary>
        <p>{resource.description}</p>
        {canCopy && <CopyCommand command={"/skill " + resource.name} en={en}/>}
        <pre dir="auto" tabIndex={0}>{resource.body}</pre>
        {Object.entries(resource.files ?? {}).map(([path, body]) => <details key={path}>
          <summary><bdi>{path}</bdi></summary><pre dir="auto" tabIndex={0}>{body}</pre>
        </details>)}
      </details>)}
    </div>}
  </>;
}

export function VendorPlugins({ en }: { en: boolean }) {
  const t = (zh: string, english: string) => en ? english : zh;
  const [plugins, setPlugins] = useState<VendorPlugin[] | null>(null);
  const [dsh, setDsh] = useState<DshConnection>();
  const [bridgeOpen, setBridgeOpen] = useState(false);
  const bridgeButton = useRef<HTMLButtonElement>(null);
  const [inspection, setInspection] = useState<Inspection>();
  const [confirmed, setConfirmed] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [pending, setPending] = useState("");
  const [success, setSuccess] = useState("");
  const [failure, setFailure] = useState<{ code: string; retry: () => void }>();
  const request = useRef<AbortController | null>(null);
  const [scan, setScan] = useState<VendorScan>();
  const [script, setScript] = useState<ScriptFile>();
  const [updating, setUpdating] = useState(false);
  const [tools, setTools] = useState<string[]>([]);
  const feedback = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef<HTMLButtonElement | null>(null);
  const cancelRemoval = useRef<HTMLButtonElement>(null);
  const plugin = inspection?.plugin;
  const busy = !!pending;

  useEffect(() => {
    void run();
    return () => { request.current?.abort(); request.current = null; };
  }, []);

  useEffect(() => {
    if (removing) cancelRemoval.current?.focus();
    else if (inspection || updating) heading.current?.focus();
  }, [inspection, removing, updating]);

  useEffect(() => {
    if (failure || success) feedback.current?.scrollIntoView({ block: "nearest" });
  }, [failure, success]);

  function resetSource() {
    setScan(undefined);
    setScript(undefined);
    setFailure(undefined);
    setSuccess("");
  }

  function close() {
    setInspection(undefined);
    setConfirmed(false);
    setRemoving(false);
    setUpdating(false);
    setTools([]);
    resetSource();
    requestAnimationFrame(() => {
      const target = previous.current;
      if (target?.isConnected) target.focus();
      else heading.current?.focus();
    });
  }

  function cancel() {
    if (removing || updating) {
      setRemoving(false);
      setUpdating(false);
      resetSource();
    } else if (inspection) close();
    else resetSource();
  }

  async function run(input?: Request) {
    if (request.current) return;
    const target = updating ? plugin : undefined;
    const controller = new AbortController();
    request.current = controller;
    setFailure(undefined);
    setSuccess("");
    setPending(input?.action ?? "load");
    if (input?.action === "scan_plugins") setScan(undefined);
    try {
      let payload: ExtensionAction | undefined;
      let skipped = 0;
      if (input?.action === "select") {
        const selection = await prepareVendorPreview(input.files, target?.id);
        payload = selection.action;
        skipped = selection.skipped;
      } else if (input?.action === "script") {
        payload = await prepareRuntimePreview(input.script.file, input.script.format, input.script.name, target?.id);
      } else if (input?.action === "preview_candidate" || input?.action === "preview_runtime") {
        payload = { ...input, ...(target && { replace: target.id }) };
      } else payload = input;
      if (controller.signal.aborted) return;
      const data = await localExtensions(payload, controller.signal);
      if (controller.signal.aborted) return;
      const entries = data.entries.filter(item => item.kind === "vendor");
      setDsh(data.entries.find(item => item.kind === "dsh"));
      if (payload && "id" in payload) checkVendorChange(entries, payload, plugin);
      setPlugins(entries);
      if (payload?.action === "scan_plugins") {
        if (!data.scan || !Array.isArray(data.scan.candidates)) throw new Error("FAILED");
        setScript(undefined);
        setScan(data.scan);
      } else if (payload?.action === "show" || payload?.action === "preview_candidate" ||
        payload?.action === "preview_runtime" || payload?.action === "preview_vendor") {
        const preview = data.preview;
        if (preview?.kind !== "vendor") throw new Error("INVALID_VENDOR");
        checkVendorPreview(preview, target);
        if (payload.action === "show") {
          if (preview.id !== payload.id) throw new Error("VENDOR_CHANGED");
          setInspection({ plugin: preview, installing: false });
        } else {
          if (!!preview.runtime !== (payload.action === "preview_runtime")) throw new Error("INVALID_VENDOR");
          setInspection({ plugin: preview, installing: true, target, skipped });
        }
        setConfirmed(false);
        setTools([]);
        setUpdating(false);
        setRemoving(false);
        resetSource();
      } else if (input?.action === "toggle") {
        setSuccess(input.enabled ? t("插件已启用", "Plugin enabled") : t("插件已停用", "Plugin disabled"));
      } else {
        if (inspection || scan || script) close();
        if (input) setSuccess(input.action === "remove" ? t("已移除插件和授权", "Plugin and access removed") :
          inspection?.target ? t("插件已更新，启停状态已保留", "Plugin updated. Its enabled state was preserved.") :
            t("已导入并启用插件", "Plugin imported and enabled"));
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const code = error instanceof ApiError ? error.code : error instanceof Error ? error.message : "FAILED";
      if (code === "PREVIEW_EXPIRED" || code === "VENDOR_CHANGED" || code === "EXTENSION_EXISTS") {
        setConfirmed(false);
        setFailure({ code, retry: () => void run() });
      } else if (code === "CANDIDATE_CHANGED") {
        setScan(undefined);
        setFailure({ code, retry: () => void run({ action: "scan_plugins" }) });
      } else {
        setFailure({ code, retry: () => void run(input) });
      }
    } finally {
      if (request.current === controller) { request.current = null; setPending(""); }
    }
  }

  const saving = ["toggle", "grant", "remove"].includes(pending);
  const reviewInvalid = !!failure && ["PREVIEW_EXPIRED", "VENDOR_CHANGED", "EXTENSION_EXISTS"].includes(failure.code);
  const status = <div ref={feedback} hidden={!busy && !success && !failure}>
    <div role="status">
      {!busy ? success : saving ? t("正在保存…", "Saving…") :
        pending === "scan_plugins" ? t("正在扫描本机…", "Scanning this device…") :
        pending === "script" || pending === "preview_runtime" ? t("正在隔离检测…", "Checking in isolation…") :
          t("正在读取…", "Reading…")}
    </div>
    {failure && <div role="alert" className="v2-plug-feedback">
      {vendorMessage(failure.code, en)}
      <button type="button" className="v2-ghost-pill" onClick={failure.retry}>
        {reviewInvalid ? t("刷新列表", "Refresh list") : t("重试", "Retry")}
      </button>
    </div>}
  </div>;
  const needsSelection = !!plugin?.runtime && !tools.length;
  if (bridgeOpen) return <DshBridge en={en} connection={dsh} onChange={setDsh} onClose={() => {
    setBridgeOpen(false);
    requestAnimationFrame(() => bridgeButton.current?.focus());
  }}/>;
  return <section className="sv-vendor v2-ext" data-setting="vendor"
    data-settings-draft={saving ? "saving" : inspection?.installing || script ? "vendor" : undefined}
    onKeyDown={event => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing || busy || !(inspection || scan || script)) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }}>
    <div className="v2-plug-group-head">
      <h3 ref={heading} tabIndex={-1}>{updating ? t("选择更新来源", "Select an update source") :
        inspection?.installing ? inspection.target ? t("预览更新", "Review update") :
          t("预览插件", "Review plugin") : inspection ? t("插件详情", "Plugin details") : t("我的插件", "My plugins")}
        {plugins?.length && !inspection ? <span>{plugins.filter(item => item.enabled).length} / {plugins.length} {t("已启用", "enabled")}</span> : null}
      </h3>
      {!inspection && plugins && <div className="v2-plug-actions">
        <button type="button" ref={bridgeButton} className="v2-ghost-pill" disabled={busy || !!script}
          onClick={() => { setFailure(undefined); setSuccess(""); setBridgeOpen(true); }}>
          {dsh ? t("DSH 知识库", "DSH knowledge") + " · " + (dsh.enabled ? t("已启用", "Enabled") : t("已停用", "Disabled"))
            : t("连接 DSH", "Connect DSH")}
        </button>
        <button type="button" className="v2-ghost-pill" disabled={busy || !!script} onClick={() => void run()}>
          <RefreshIcon/>{t("刷新", "Refresh")}
        </button>
      </div>}
      {updating && <button type="button" className="v2-ghost-pill" disabled={busy} onClick={cancel}>
        {t("取消更新", "Cancel update")}
      </button>}
    </div>
    {inspection && plugin && !updating ? <div className="v2-plug-list v2-ext-config">
      {inspection.target && <p>{t("将替换", "Replacing")} <bdi>{inspection.target.name}</bdi> · {inspection.target.version} · {
        plugin.enabled ? t("保持启用", "Stays enabled") : t("保持停用", "Stays disabled")}</p>}
      <PluginContents key={plugin.id} plugin={plugin} skipped={inspection.skipped} en={en}
        canCopy={!inspection.installing && plugin.enabled && !removing}/>
      <VendorTools plugin={plugin} en={en} installing={inspection.installing} selected={tools}
        disabled={busy || removing || reviewInvalid} setSelected={selected => {
          setTools(selected);
          setConfirmed(false);
          setFailure(undefined);
        }}/>
      {plugin.resources.length > 0 && <p className="v2-plug-boundary"><ShieldIcon width={16} height={16}/>{t(
        "本机 Work 可按需将文本资源发给你选择的模型。仅知识库或自动写入时暂停。",
        "Local Work can send these text resources to your selected model on demand. Paused in knowledge-only and auto-write modes.")}</p>}
      {inspection.installing && <>
        {inspection.target?.runtime && <p>{t("更新会撤销旧版的工具授权。", "Updating revokes the previous tool grants.")}</p>}
        <label className="v2-ext-reader">
          <input type="checkbox" checked={confirmed} disabled={busy || reviewInvalid || needsSelection}
            onChange={event => { setConfirmed(event.target.checked); setFailure(undefined); }}/>
          {plugin.runtime ? plugin.resources.length
            ? t("我信任此来源，允许使用所选工具和全部文本资源。", "I trust this source and allow the selected tools and all listed text resources.")
            : t("我信任此来源，允许使用所选工具。", "I trust this source and allow the selected tools.")
            : t("我信任此来源，允许使用以上全部文本资源。", "I trust this source and allow all text resources listed above.")}
        </label>
      </>}
      {removing && <p>{t("确认撤销授权并移除本机副本？原文件会保留。", "Revoke access and remove the local copy? Your source files will be kept.")}</p>}
      {status}
      <div className="v2-plug-actions">
        {inspection.installing ? <button type="button" className="v2-mc-primary-sm" disabled={!confirmed || needsSelection || busy || reviewInvalid}
          onClick={() => void run({ action: "grant", id: plugin.id, confirm: true, ...(plugin.runtime && { tools }) })}>
          {inspection.target ? t("授权并更新", "Allow and update") : t("授权并启用", "Allow and enable")}
        </button> : <>
          {!removing && <button type="button" className="v2-ghost-pill" disabled={busy}
            onClick={() => { resetSource(); setUpdating(true); }}><FolderIcon/>{t("更新", "Update")}</button>}
          <button type="button" className="v2-ghost-pill v2-plug-stop" disabled={busy}
            onClick={() => { setFailure(undefined); if (removing) void run({ action: "remove", id: plugin.id }); else setRemoving(true); }}>
            {removing ? t("确认移除", "Confirm removal") : t("移除", "Remove")}
          </button>
        </>}
        <button type="button" className="v2-ghost-pill" ref={cancelRemoval} disabled={busy} onClick={cancel}>
          {removing || inspection.installing ? t("取消", "Cancel") : t("返回列表", "Back to list")}
        </button>
      </div>
    </div> : <>
      {updating && plugin && <p>{t("请选择同一插件的新版本", "Select a new version of the same plugin")} · <bdi>{plugin.name}</bdi> · {plugin.version}</p>}
      {plugins && <VendorSources en={en} busy={busy} scan={scan} script={script} target={updating ? plugin : undefined} reset={resetSource}
        chooseScript={file => { resetSource(); setScript(file); }} select={input => void run(input)}/>}
      {status}
      {plugins && !scan && !script && <>
        {!updating && (plugins.length === 0 ? <div className="sv-vendor-intro">
          <strong><PuzzlePluginIcon width={18} height={18}/>{t("添加自己的插件", "Add your own plugins")}</strong>
          <p>{t("扫描本机只列出候选插件。也可选择单文件工具，或导入含技能与提示词的目录。确认授权后才保存本机副本。",
            "Scan to list local plugins, choose a single tool file, or import a folder of skills and prompts. A copy is saved only after approval.")}</p>
        </div> : <div className="v2-plug-list">
          {plugins.map(item => <article className="v2-plug-row v2-plug-head" key={item.id}>
            <button type="button" className="v2-plug-toggle" aria-disabled={busy}
              onClick={event => { if (!busy) { previous.current = event.currentTarget; void run({ action: "show", id: item.id }); } }}>
              <span className="v2-plug-icon"><PuzzlePluginIcon width={20} height={20}/></span>
              <span className="v2-plug-label">
                <strong><bdi>{item.name}</bdi><ChevronDownIcon width={14} height={14}/></strong>
                <span>{sources[item.format]} · {item.version} · {item.resources.length} {t("项文本", item.resources.length === 1 ? "text resource" : "text resources")}
                  {item.runtime && " · " + item.runtime.tools.length + t(" 个工具", item.runtime.tools.length === 1 ? " tool" : " tools")}</span>
              </span>
            </button>
            <button type="button" className={item.enabled ? "v2-switch on" : "v2-switch"} role="switch"
              aria-label={item.name} aria-checked={item.enabled} aria-disabled={busy}
              onClick={() => void run({ action: "toggle", id: item.id, enabled: !item.enabled })}>
              <span className="v2-switch-thumb"/>
            </button>
          </article>)}
        </div>)}
        <p>{t("扫描和导入目录不会运行脚本。单文件工具需要单独检测与授权。",
          "Scanning and folder imports do not run scripts. Single-file tools need a separate check and approval.")}</p>
        <details className="sv-vendor-info">
          <summary>{t("如何开发和更新自己的插件？", "How do I create or update a plugin?")}</summary>
          <p>{t("在独立目录里添加以下任一文件，无需提交到官方仓库。", "Add any of these files to a separate folder. No repository changes are needed.")}</p>
          <ul><li><code>SKILL.md</code> {t("或", "or")} <code>skills/hello/SKILL.md</code> · {t("文件头包含 name 和 description", "include name and description in the frontmatter")}</li>
            <li><code>prompts/hello.md</code> · {t("可重复使用的提示词", "a reusable prompt")}</li></ul>
          <p>{t("也可使用 savalet.plugin.json 声明版本和资源，或导入 DSH 的技能与 Pi 的技能、提示词。",
            "Use savalet.plugin.json to declare a version and resources, or import DSH skills and Pi skills or prompts.")}</p>
          <p>{t("每个插件最多 12 项技能和提示词。仅向本机提交支持的清单与文本，最多 64 个文件、单个 128 KiB、共 300 KiB。请勿选择含私人资料的目录。",
            "Up to 12 skills and prompts per plugin. Only supported manifests and text go to this device, up to 64 files, 128 KiB each, 300 KiB total. Avoid folders containing private data.")}</p>
          <p>{t("支持部分 DSH、Pi 单文件工具（.ts、.js、.mjs、.cjs，最多 128 KiB）。参数可以为空、单个文本或仅含数字的 JSON 对象。不安装依赖。",
            "A subset of DSH and Pi single-file tools is supported (.ts, .js, .mjs, .cjs up to 128 KiB). Tools accept no input, a text field, or a JSON object of numbers. No dependencies are installed.")}</p>
          <p>{t("源文件修改后，在插件详情里选择「更新」，重新扫描或选取同一插件并授权。不会自动同步。",
            "After editing, open the plugin and choose Update. Scan or select the same plugin again to review and approve changes. No automatic syncing.")}</p>
        </details>
      </>}
    </>}
  </section>;
}
