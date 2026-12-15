import { common, createLowlight } from "lowlight";
import powershell from "highlight.js/lib/languages/powershell";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import vue from "highlight.js/lib/languages/xml";

const syntax = createLowlight({ ...common, powershell, dockerfile, vue });
const aliases: Record<string, string> = {
  node: "javascript", nodejs: "javascript", python3: "python",
  cjs: "javascript", mjs: "javascript", jsx: "javascript", tsx: "typescript", mts: "typescript",
  "c++": "cpp", "c#": "csharp", hpp: "cpp", h: "c", ps1: "powershell", pwsh: "powershell",
  htm: "xml", html: "xml", svg: "xml", sh: "bash", shell: "bash", zsh: "bash", toml: "ini",
  jsonc: "json", rs: "rust", md: "markdown", yml: "yaml", py: "python", patch: "diff",
};

export function highlight(lang: string, code: string) {
  const name = lang.toLowerCase();
  const key = Object.hasOwn(aliases, name) ? aliases[name] : name;
  if (!key || code.length > 60000 || !syntax.registered(key)) return;
  try { return syntax.highlight(key, code).children; } catch { return; }
}
