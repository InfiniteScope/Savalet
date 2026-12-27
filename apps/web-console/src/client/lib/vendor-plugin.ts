import type { ExtensionAction, VendorPlugin, VendorTool } from "./api.ts";

type Preview = Extract<ExtensionAction, { action: "preview_vendor" }>;

// A browser directory selection includes every file. Filter by relative path before
// opening even one file so scripts, dependencies and unrelated data stay on disk.
function allowed(path: string, packaged: boolean) {
  if (/^(?:savalet\.plugin\.json|package\.json|SKILL\.md|references\/[^/]+\.(?:md|txt))$/iu.test(path)) return true;
  const resource = packaged ? path.replace(/^resources\//iu, "") : path;
  return /^skills\/(?:[^/]+\.md|(?:[^/]+\/)+(?:SKILL\.md|references\/[^/]+\.(?:md|txt)))$/iu.test(resource)
    || /^prompts\/(?:[^/]+\/)*[^/]+\.md$/iu.test(resource);
}

export async function prepareVendorPreview(selection: readonly File[], replace?: string) {
  const selected = new Map<string, File>();
  const seen = new Set<string>();
  const packaged = selection.some(file => /^[^/]+\/package\.json$/iu.test(file.webkitRelativePath));
  let folder = "", bytes = 0;
  for (const file of selection) {
    const [root, ...parts] = file.webkitRelativePath.split("/");
    if (!root || root === "." || root === ".." || (folder && folder !== root)
      || parts.at(-1) !== file.name || /[:\\\u0000-\u001f]/u.test(file.webkitRelativePath)
      || parts.some(part => !part || part === ".." || part === ".")) throw new Error("INVALID_VENDOR");
    folder = root;
    if (parts.some(part => part.startsWith(".") || part.toLowerCase() === "node_modules")) continue;
    const path = parts.join("/");
    if (!allowed(path, packaged)) continue;
    const key = path.normalize().toLowerCase();
    if (seen.has(key)) throw new Error("INVALID_VENDOR");
    seen.add(key);
    bytes += file.size;
    if (selected.size >= 64 || file.size > 128 * 1024 || bytes > 300 * 1024) throw new Error("VENDOR_SIZE");
    selected.set(path, file);
  }
  if (![...selected.keys()].some(path => /\.md$/iu.test(path))) throw new Error("NO_VENDOR_RESOURCES");
  const files: Record<string, string> = {};
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const [path, file] of selected) {
    try {
      files[path] = decoder.decode(await file.arrayBuffer());
      if (files[path].includes("\0")) throw new Error();
    } catch { throw new Error("VENDOR_READ"); }
  }
  const action: Preview = { action: "preview_vendor", files, folder, ...(replace && { replace }) };
  if (new TextEncoder().encode(JSON.stringify(action)).length > 512 * 1024) throw new Error("VENDOR_SIZE");
  return { action, skipped: selection.length - selected.size };
}

const scriptSuffix = /\.(?:[mc]?js|ts)$/u;
export function defaultScriptName(file: File, format: "pi" | "dsh") {
  return (format + "-" + file.name.replace(scriptSuffix, "")).slice(0, 128);
}

export function validScriptName(name: string) {
  return !!name.trim() && name.length <= 128 && !/[/\\:\p{Cc}\p{Cf}]|^\.+$/u.test(name.trim());
}

// A script is read only after the user explicitly asks for an isolated check.
export async function prepareRuntimePreview(file: File, format: "pi" | "dsh", name: string, replace?: string) {
  const entry = file.name;
  const folder = name.trim();
  if (file.size > 128 * 1024) throw new Error("SCRIPT_SIZE");
  if (!scriptSuffix.test(entry) || entry.length > 240 || entry.startsWith(".") ||
    /[:\\/\p{Cc}\p{Cf}]/u.test(entry)) throw new Error("SCRIPT_NAME");
  if (!validScriptName(name)) throw new Error("INVALID_VENDOR");
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    if (!source.trim() || source.includes("\0")) throw new Error();
  } catch { throw new Error("VENDOR_READ"); }
  return { action: "preview_runtime", format, folder, entry, source, ...(replace && { replace }) } as const;
}

function validTool(tool: VendorTool) {
  if (!tool.name || (tool.field !== null && !tool.field)) return false;
  const fields = tool.numeric_fields;
  const required = tool.required_fields;
  if (fields === undefined && required === undefined) return true;
  return tool.field === "json" && Array.isArray(fields) && Array.isArray(required) &&
    fields.length > 0 && fields.length <= 8 && fields.every(key => typeof key === "string" && !!key) &&
    fields.length === new Set(fields).size && required.every(key => fields.includes(key));
}

export function validNumericQuery(tool: VendorTool, query: string) {
  if (!tool.numeric_fields || !tool.required_fields || query.length > 2000 || /[\p{Cc}\p{Cf}\\/@]/u.test(query)) return false;
  try {
    const value: unknown = JSON.parse(query);
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const pairs = Object.entries(value);
    return query.split(",").length === Math.max(1, pairs.length) &&
      pairs.every(([key, number]) => tool.numeric_fields!.includes(key) &&
        typeof number === "number" && Number.isFinite(number) && Math.abs(number) <= Number.MAX_SAFE_INTEGER) &&
      tool.required_fields.every(key => Object.hasOwn(value, key));
  } catch { return false; }
}

export function checkVendorPreview(preview: VendorPlugin, target?: VendorPlugin) {
  const runtime = preview.runtime;
  if (runtime && (!runtime.entry || !runtime.hash || !runtime.tools.length ||
    new Set(runtime.tools.map(tool => tool.name)).size !== runtime.tools.length ||
    runtime.tools.some(tool => !validTool(tool)))) throw new Error("INVALID_VENDOR");
  if ((!preview.resources.length && !runtime) ||
    preview.resources.some(resource => !resource.body || resource.references.some(path => !resource.files?.[path]))) {
    throw new Error("INVALID_VENDOR");
  }
  if (preview.replaces !== target?.id || (target && target.package_id !== preview.package_id)) {
    throw new Error("VENDOR_MISMATCH");
  }
}

// Only a server snapshot containing the requested result can acknowledge a change.
export function checkVendorChange(entries: VendorPlugin[], input: Extract<ExtensionAction, { id: string }>,
  preview?: VendorPlugin) {
  const current = entries.find(item => item.id === input.id);
  if (input.action === "grant") {
    const expected = input.tools ?? [];
    const actual = current?.runtime?.tools ?? [];
    if (preview?.runtime?.hash !== current?.runtime?.hash || expected.length !== actual.length ||
        expected.length !== new Set(expected).size || (preview?.runtime && !expected.length) ||
        expected.some(name => !actual.some(tool => tool.name === name)) ||
        actual.some(tool => !preview?.runtime?.tools.some(item => item.name === tool.name && item.field === tool.field &&
          JSON.stringify(item.numeric_fields) === JSON.stringify(tool.numeric_fields) &&
          JSON.stringify(item.required_fields) === JSON.stringify(tool.required_fields)))) {
      throw new Error("VENDOR_CHANGED");
    }
  }
  if (input.action === "toggle" && current?.enabled !== input.enabled ||
      input.action === "remove" && current ||
      input.action === "grant" && (!current || !preview || preview.id !== current.id ||
        current.package_id !== preview.package_id || current.enabled !== preview.enabled ||
        entries.some(item => item.id === preview.replaces))) {
    throw new Error("VENDOR_CHANGED");
  }
}

const messages: Record<string, [string, string]> = {
  STATIC_ONLY: ["只导入静态文本，不执行脚本或安装依赖。", "Only static text is imported. Scripts and dependencies are skipped."],
  UNUSED_FILES: ["已忽略未在清单中声明的文件。", "Files outside the manifest were skipped."],
  SKIPPED_RESTRICTED: ["已跳过禁止模型调用的资源。", "Skipped resources that do not allow model access."],
  MANUAL_ONLY: ["此技能仅允许手动调用，不能授权给模型。", "This skill does not allow model access."],
  UNSUPPORTED_PATHS: ["部分资源路径不受支持，未导入。", "Some paths are unsupported. Those resources were skipped."],
  PROMPT_LITERAL: ["提示词按原文使用，命令和占位符不会被执行。", "Prompts are read literally. Commands and placeholders are not evaluated."],
  INVALID_VENDOR: ["请检查插件清单、文件名和目录结构，避免重名。", "Check the manifest, filenames and folder structure for conflicts."],
  NO_VENDOR_RESOURCES: ["未找到兼容的技能或提示词。单文件工具请用「选择脚本」。", "No compatible skills or prompts found. For a single tool file, use Choose script."],
  UNSUPPORTED: ["未找到可导入的文本或单文件入口。", "No supported text or single-file entry found."],
  MULTIPLE_ENTRIES: ["包含多个脚本入口，无法整体运行。可在原客户端使用，或单独选择独立工具。", "This plugin has multiple entry scripts. Use it in the original client or select a standalone tool file."],
  SCRIPT_NAME: ["请选用 .ts、.js、.mjs 或 .cjs 单文件。", "Choose a single .ts, .js, .mjs or .cjs file."],
  SCRIPT_SIZE: ["单个脚本不能超过 128 KiB。", "A single script must be 128 KiB or smaller."],
  CANDIDATE_CHANGED: ["本机插件已变化，请重新扫描。", "Local plugin files changed. Scan again."],
  COMPAT_UNSUPPORTED: ["不支持此工具的接口或依赖。若有静态资源，可单独导入。", "Unsupported tool interface or dependency. Import static resources separately if available."],
  COMPAT_TIMEOUT: ["工具超时，请检查脚本后重试。", "The tool timed out. Check the script and retry."],
  COMPAT_FAILED: ["工具未正常完成，请检查脚本和输入。", "The tool could not finish. Check the script and your input."],
  COMPAT_BUSY: ["隔离环境正忙，请稍后重试。", "The isolated runner is busy. Retry shortly."],
  COMPAT_UNAVAILABLE: ["本机暂时无法运行隔离工具，仍可导入静态资源。", "The isolated runner is unavailable. You can still import static resources."],
  INVALID_ARGUMENTS: ["请检查参数。文本限 1–2000 字符，请勿输入密钥或本地路径。", "Check the arguments. Use 1–2,000 characters without secrets or local paths."],
  PLUGIN_COMMAND_INVALID: ["用 /plugin 插件标识/工具名 调用。有参数时，空格后加上文本。", "Use /plugin package-id/tool-name. If needed, add a space followed by your text."],
  PLUGIN_UNAVAILABLE: ["请确认工具已授权、插件已启用，并在本机 Work 关闭「仅知识库」和「自动写入」。", "Check the tool grant and plugin switch. Use local Work with knowledge-only and auto-write off."],
  VENDOR_MISMATCH: ["插件标识不一致。请选择同一个插件的目录。", "The package ID differs. Choose a folder for the same plugin."],
  VENDOR_CHANGED: ["已安装的插件有变化。请刷新后重新预览。", "The installed plugin changed. Refresh and preview again."],
  PREVIEW_EXPIRED: ["预览已过期，请重新选择来源。", "Preview expired. Select the source again."],
  VENDOR_SIZE: ["最多 64 个文本文件，每个 128 KiB，总计 300 KiB。请精简后重试。", "Select up to 64 text files, 128 KiB each and 300 KiB total. Reduce the package and retry."],
  VENDOR_READ: ["未能读取文件。请检查读取权限和 UTF-8 编码。", "Could not read the files. Check their permissions and UTF-8 encoding."],
  INVALID_SKILL: ["请检查 SKILL.md 开头是否有 name 和 description。", "Check the name and description fields in SKILL.md."],
  INVALID_EXTENSION: ["插件内容无效，请检查清单与资源。", "Invalid plugin. Check the manifest and resources."],
  EXTENSION_EXISTS: ["已存在同名项目。要更新，请从已有插件选择「更新」。", "This name is in use. To replace an existing plugin, open it and choose Update."],
  EXTENSION_STORE_INVALID: ["本机扩展文件损坏，原文件已保留。", "The local extensions file is invalid. The original has been preserved."],
  EXTENSION_LIMIT: ["单个插件最多 12 项技能和提示词。全部扩展合计最多 32 项、4 MiB。请精简资源或移除不用的项目。", "Up to 12 skills and prompts per plugin, 32 resources and 4 MiB across all extensions. Trim the plugin or remove unused items."],
  RATE_LIMITED: ["请求过于频繁，请稍后重试。", "Too many requests. Please retry later."],
  LOCAL_ONLY: ["请在本机以主人身份管理个人插件。", "Manage personal plugins as the owner on this device."],
};

export function vendorMessage(code: string, en: boolean, warning = false) {
  if (Object.hasOwn(messages, code)) return messages[code][en ? 1 : 0];
  if (warning) return en ? "Review the plugin contents carefully." : "请仔细核对导入内容。";
  return en ? "Unable to confirm the result. Refresh or retry." : "未能确认操作结果，请刷新或重试。";
}
