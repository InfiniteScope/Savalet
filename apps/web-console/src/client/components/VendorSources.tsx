import { useRef, useState } from "react";
import type { VendorPlugin, VendorScan } from "../lib/api.ts";
import { defaultScriptName, validScriptName, vendorMessage } from "../lib/vendor-plugin.ts";
import { FolderIcon, ShieldIcon } from "./icons.tsx";

export type ScriptFile = { file: File; format: "dsh" | "pi"; name: string };
export type VendorSelection =
  | { action: "select"; files: File[] }
  | { action: "script"; script: ScriptFile }
  | { action: "scan_plugins" }
  | { action: "preview_candidate" | "preview_runtime"; id: string };

interface VendorSourcesProps {
  en: boolean;
  busy: boolean;
  scan?: VendorScan;
  script?: ScriptFile;
  target?: VendorPlugin;
  select: (selection: VendorSelection) => void;
  chooseScript: (script: ScriptFile) => void;
  reset: () => void;
}

function Candidates({ scan, en, busy, select }: Pick<VendorSourcesProps, "en" | "busy" | "select"> & { scan: VendorScan }) {
  const t = (zh: string, english: string) => en ? english : zh;
  const [filter, setFilter] = useState("");
  const [all, setAll] = useState(false);
  const count = scan.candidates.length;
  const matches = scan.candidates.filter(item =>
    [item.name, item.format, item.location, item.entry].join(" ").toLowerCase().includes(filter.trim().toLowerCase()));
  return <>
    <div className="v2-plug-group-head">
      <strong role="status">{count ? t("本机找到 " + count + " 个插件", count === 1 ? "1 plugin found" : count + " plugins found")
        : t("未找到插件，可手动选择文件。", "No plugins found. Select a file manually.")}</strong>
      {count > 6 && <input type="search" className="sv-vendor-field"
        aria-label={t("筛选本机插件", "Filter local plugins")} placeholder={t("按名称、来源或位置筛选", "Name, source or location")}
        value={filter} onChange={event => { setFilter(event.target.value); setAll(false); }}/>}
    </div>
    {!!scan.skipped && <p>{t("跳过 " + scan.skipped + " 项", scan.skipped + " skipped")}</p>}
    {scan.truncated && <p>{t("已达扫描上限，其他插件可手动选择。", "Scan limit reached. Choose other files manually.")}</p>}
    {!!count && !matches.length && <p>{t("没有匹配项", "No matches")}</p>}
    {matches.slice(0, all ? undefined : 6).map(item => <article key={item.id} className="sv-vendor-candidate">
      <div className="sv-vendor-location">
        <strong><bdi>{item.name}</bdi></strong>
        <span>{item.format === "pi" ? "Pi" : "DSH"} · {item.skills && item.entry ? t("文本和待检测工具", "Text and unchecked tools") :
          item.entry ? t("工具待检测", "Tools not checked") : item.skills ? t("静态文本", "Static text") : t("暂不支持", "Unsupported")}</span>
        <bdi>{item.location}</bdi>
        {item.entry && <code><bdi>{item.entry}</bdi></code>}
        {item.reason && <span>{vendorMessage(item.reason, en, true)}</span>}
        {item.reason === "MULTIPLE_ENTRIES" && item.format === "dsh" && <span>{t(
          "只需检索 DSH 知识库？可在上方单独连接 DSH。", "For knowledge search, connect to DSH separately above.")}</span>}
      </div>
      <div className="v2-plug-actions">
        {item.skills && <button type="button" className="v2-ghost-pill" disabled={busy}
          onClick={() => select({ action: "preview_candidate", id: item.id })}>{t("仅预览文本", "Preview text only")}</button>}
        {item.entry && <button type="button" className="v2-ghost-pill" disabled={busy}
          onClick={() => select({ action: "preview_runtime", id: item.id })}>{t("隔离检测工具", "Check tools in isolation")}</button>}
      </div>
    </article>)}
    {matches.length > 6 && <button type="button" className="v2-ghost-pill" aria-expanded={all} onClick={() => setAll(!all)}>
      {all ? t("收起", "Show fewer") : t("查看全部", "Show all")} · {matches.length}
    </button>}
  </>;
}

export function VendorSources({ en, busy, scan, script, target, chooseScript, select, reset }: VendorSourcesProps) {
  const t = (zh: string, english: string) => en ? english : zh;
  const folder = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [canPick] = useState(() => typeof document !== "undefined" && "webkitdirectory" in document.createElement("input"));
  return <>
    <input type="file" hidden multiple {...{ webkitdirectory: "" }} ref={folder} disabled={busy}
      onChange={event => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        if (files.length) select({ action: "select", files });
      }}/>
    <input type="file" hidden accept=".ts,.js,.mjs,.cjs" ref={picker} disabled={busy}
      onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        const format = script?.format ?? (target?.format === "pi" ? "pi" : "dsh");
        if (file) chooseScript({ file, format, name: target?.package_id ?? defaultScriptName(file, format) });
      }}/>
    <div className="v2-plug-actions">
      <button type="button" className="v2-mc-primary-sm" disabled={busy} onClick={() => select({ action: "scan_plugins" })}>
        {scan ? t("重新扫描", "Scan again") : t("扫描 DSH / Pi", "Scan DSH / Pi")}
      </button>
      <button type="button" className="v2-ghost-pill" disabled={busy} onClick={() => picker.current?.click()}>
        {t("选择脚本", "Choose script")}
      </button>
      <button type="button" className="v2-ghost-pill" disabled={busy || !canPick} onClick={() => folder.current?.click()}>
        <FolderIcon/>{t("导入目录", "Import folder")}
      </button>
      {(scan || script) && <button type="button" className="v2-ghost-pill" disabled={busy} onClick={reset}>
        {t("取消", "Cancel")}
      </button>}
    </div>
    {!canPick && <p>{t("此浏览器不支持目录选择，可在「技能与 MCP」单独导入技能。",
      "Folder selection is unavailable here. Import individual skills under Skills and MCP.")}</p>}
    {(scan || script) && <section className="v2-plug-list v2-ext-config">
      {(script || scan?.candidates.some(item => item.entry)) && <p className="v2-plug-boundary"><ShieldIcon width={16} height={16}/>{t(
        "检测会在本机隔离运行入口脚本。只选择可信来源，工具需另行授权。",
        "Checking runs the entry script in isolation on this device. Choose trusted sources only. Tools require separate approval.")}</p>}
      {script && <>
        <strong><bdi>{script.file.name}</bdi> · {Math.ceil(script.file.size / 1024)} KiB</strong>
        <label>{target ? t("原插件标识", "Existing package ID") : t("插件名称", "Plugin name")}
          <input className="sv-vendor-field" type="text" value={script.name} maxLength={128} readOnly={!!target} disabled={busy}
            aria-invalid={!validScriptName(script.name)} onChange={event => chooseScript({ ...script, name: event.target.value })}/>
          {!validScriptName(script.name) && <span role="alert">{t("请填写名称，不含路径或冒号。", "Enter a name without paths or colons.")}</span>}
        </label>
        <div className="v2-plug-actions">
          <span>{t("脚本来源", "Source")}</span>
          <div className="sv-plugin-pages" role="group" aria-label={t("脚本来源", "Source")}>
            {(["dsh", "pi"] as const).map(format => <button key={format} type="button" disabled={busy}
              aria-pressed={script.format === format} onClick={() => chooseScript({ ...script, format,
                name: !target && script.name === defaultScriptName(script.file, script.format) ? defaultScriptName(script.file, format) : script.name,
              })}>{format === "pi" ? "Pi" : "DSH"}</button>)}
          </div>
          <button type="button" className="v2-ghost-pill" disabled={busy || !validScriptName(script.name)} onClick={() => select({ action: "script", script })}>
            {t("隔离检测工具", "Check tools in isolation")}
          </button>
        </div>
      </>}
      {scan && <Candidates scan={scan} en={en} busy={busy} select={select}/>}
    </section>}
  </>;
}
