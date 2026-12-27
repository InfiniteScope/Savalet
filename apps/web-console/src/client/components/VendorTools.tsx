import { useEffect, useRef, useState } from "react";
import { ApiError, localExtensions, type VendorPlugin, type VendorTool } from "../lib/api.ts";
import { validNumericQuery, vendorMessage } from "../lib/vendor-plugin.ts";
import { ShieldIcon } from "./icons.tsx";

export function CopyCommand({ command, en, addText = true }: { command: string; en: boolean; addText?: boolean }) {
  const [status, setStatus] = useState<"ready" | "copying" | "copied" | "failed">("ready");
  async function copy() {
    setStatus("copying");
    try { await navigator.clipboard.writeText(command + (addText ? " " : "")); setStatus("copied"); }
    catch { setStatus("failed"); }
  }
  return <div className="v2-plug-actions">
    <button type="button" className="v2-ghost-pill" disabled={status === "copying"} onClick={() => void copy()}>
      {en ? "Copy Work command" : "复制 Work 指令"}
    </button>
    <span role="status">{status === "failed" ? <>
      {en ? "Copy manually or retry" : "复制失败，可重试或手动复制"} <code>{command}</code>
    </> : status === "copied" ? addText ? (en ? "Copied. Paste into Work and add your text after the space." : "已复制，粘贴到 Work 后在空格后补上文本。")
      : (en ? "Copied. Paste into Work to run." : "已复制，粘贴到 Work 即可运行。")
      : status === "copying" ? (en ? "Copying…" : "复制中…") : null}</span>
  </div>;
}

function TestTool({ plugin, tool, en }: { plugin: VendorPlugin; tool: VendorTool; en: boolean }) {
  const t = (zh: string, english: string) => en ? english : zh;
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<string>();
  const [failure, setFailure] = useState("");
  const request = useRef<AbortController | null>(null);
  const feedback = useRef<HTMLDivElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (failure || result !== undefined) feedback.current?.scrollIntoView({ block: "nearest" });
  }, [result, failure]);
  async function testTool() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setFailure("");
    setResult(undefined);
    try {
      const data = await localExtensions({ action: "test_runtime", id: plugin.id, tool: tool.name,
        ...(tool.field !== null && { query: query.trim() }) }, controller.signal);
      if (controller.signal.aborted) return;
      if (!data.test || !("text" in data.test) || typeof data.test.text !== "string") throw new Error();
      setResult(data.test.text);
    } catch (error) {
      if (!controller.signal.aborted) setFailure(error instanceof ApiError ? error.code : "COMPAT_FAILED");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }
  const command = "/plugin " + plugin.package_id + "/" + tool.name;
  const invalid = !!tool.numeric_fields && !!query.trim() && !validNumericQuery(tool, query);
  return <>
    <code dir="ltr">{command}</code>
    <CopyCommand command={command} en={en} addText={tool.field !== null}/>
    <details className="sv-vendor-trial">
      <summary>{t("本机试运行", "Test locally")}</summary>
      {tool.field !== null && <label>
        {tool.numeric_fields ? <span>{t("单行 JSON 数字对象", "Single-line JSON object with numeric values")}</span> :
          <span>{t("输入文本", "Text")} · <bdi>{tool.field}</bdi> · {t("请勿输入密钥或本地路径", "No secrets or local paths")}</span>}
        <textarea className="sv-vendor-field" rows={2} maxLength={2000} disabled={pending} aria-invalid={invalid}
          value={query} onChange={event => { setQuery(event.target.value); setResult(undefined); setFailure(""); }}/>
        {invalid && <span role="alert">{t("请检查 JSON 格式、必填字段和数值范围，每个字段只能填写一次。",
          "Check JSON syntax, required fields and numeric range. Use each field only once.")}</span>}
      </label>}
      <button type="button" className="v2-ghost-pill" disabled={pending || invalid || (tool.field !== null && !query.trim())}
        onClick={() => void testTool()}>
        {pending ? t("运行中…", "Running…") : failure ? t("重试", "Retry") : t("运行", "Run")}
      </button>
      <div ref={feedback}>
        {failure && <p role="alert">{vendorMessage(failure, en)}</p>}
        {result !== undefined && <pre dir="auto" tabIndex={0} role="status">{result || t("执行完毕，无输出。", "Finished without output.")}</pre>}
      </div>
    </details>
  </>;
}

interface VendorToolsProps {
  en: boolean;
  plugin: VendorPlugin;
  installing: boolean;
  selected: string[];
  disabled: boolean;
  setSelected: (tools: string[]) => void;
}

export function VendorTools({ en, plugin, installing, selected, disabled, setSelected }: VendorToolsProps) {
  const t = (zh: string, english: string) => en ? english : zh;
  const runtime = plugin.runtime;
  if (!runtime) return null;
  return <div className="sv-vendor-resources">
    <strong>{installing ? t("选择要授权的工具", "Choose tools to allow") : t("已授权工具", "Authorized tools")}
      {" · "}{installing && selected.length + " / "}{runtime.tools.length}</strong>
    <p className="v2-plug-boundary"><ShieldIcon width={16} height={16}/>{t(
      "工具仅处理你主动提供的文本，无法访问文件、网络、系统或模型。只在本机试运行，或在 Work 用 /plugin 调用。",
      "Tools receive only the text you supply. No file, network, system or model access. Test locally or use /plugin in Work.")}</p>
    {!installing && plugin.enabled && <p>{t("在 Work 中调用时，请关闭「仅知识库」和「自动写入」，不要添加附件。",
      "In Work, turn off knowledge-only and auto-write and remove attachments.")}</p>}
    <details>
      <summary>{t("入口文件", "Entry file")} · <bdi>{runtime.entry}</bdi></summary>
      <code dir="ltr">{runtime.hash}</code>
    </details>
    {runtime.tools.map(tool => <div key={tool.name} className="sv-vendor-tool">
      {installing ? <label className="v2-ext-reader">
        <input type="checkbox" disabled={disabled} checked={selected.includes(tool.name)} onChange={event => {
          setSelected(event.target.checked ? [...selected, tool.name] : selected.filter(name => name !== tool.name));
        }}/>
        <strong><bdi>{tool.name}</bdi></strong>
      </label> : <strong><bdi>{tool.name}</bdi></strong>}
      <p><bdi>{tool.description}</bdi></p>
      {tool.numeric_fields ? <>
        <span>{t("数值字段", "Numeric fields")} · {tool.numeric_fields.join(", ")}</span>
        <span>{t("必填", "Required")} · {tool.required_fields?.join(", ") || t("无", "None")}</span>
        <span>{t("JSON 示例", "Example JSON")} · <code dir="ltr">{JSON.stringify(Object.fromEntries(
          tool.numeric_fields.map((field, index) => [field, index + 1])))}</code></span>
      </> : <span>{tool.field === null ? t("无参数", "No input") : <>{t("文本参数", "Text input")} · <bdi>{tool.field}</bdi></>}</span>}
      {!installing && !disabled && plugin.enabled && <TestTool plugin={plugin} tool={tool} en={en}/>}
    </div>)}
    {!installing && !plugin.enabled && <p>{t("启用插件后即可试运行或复制指令。", "Enable this plugin to test it or copy commands.")}</p>}
  </div>;
}
