import { closeSync, constants, fstatSync, lstatSync, mkdirSync, opendirSync, openSync, readSync, writeFileSync } from "node:fs";
import { basename, dirname, join, parse, resolve, sep } from "node:path";

// Inspect parents too. Refuse junctions, NT device/UNC paths and alternate data
// streams before attempting any filesystem lookup.
function localDirectory(input) {
  if (!input.trim() || /[\0-\x1F\x7F]/.test(input) || /^(?:[\\/]{2}|[A-Za-z]:(?![\\/]))/.test(input)) {
    throw new Error("请指定本机目录。");
  }
  const dir = resolve(input);
  if (process.platform === "win32" && (dir.startsWith("\\\\") || dir.slice(2).includes(":") ||
      dir.split(sep).some(part => /[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)))) {
    throw new Error("请指定本机普通目录。");
  }
  return dir;
}

function directory(dir) {
  const { root } = parse(dir);
  let path = root;
  for (const part of dir.slice(root.length).split(sep)) {
    path = join(path, part);
    const entry = lstatSync(path);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("目录路径不能经过符号链接或联接点。");
  }
}

// Use the same open descriptor for size/identity checks and the bounded read.
// No imports, subprocesses or package manager commands come from a plugin.
function readFile(path, limit) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("仅支持普通文件，不接受链接。");
  if (!stat.size || stat.size > limit) throw new Error("文件为空或超出插件大小限制。");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    function check() {
      const actual = fstatSync(fd);
      if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== stat.dev || actual.ino !== stat.ino ||
          actual.size !== stat.size || actual.ctimeMs !== stat.ctimeMs || actual.mtimeMs !== stat.mtimeMs) {
        throw new Error("文件在读取过程中发生变化，请重新检查。");
      }
    }
    check();
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) throw new Error("文件读取不完整。");
      offset += n;
    }
    check();
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), size: stat.size };
  } finally {
    closeSync(fd);
  }
}

const manifest = "savalet.plugin.json";
const maxBytes = 300 * 1024;
const safeDir = /^(?:prompts|skills(?:\/[a-z0-9-]{1,64}(?:\/references)?)?)$/;
const flatSkill = /^skills\/[a-z0-9-]{1,64}\.md$/;
const safeFile = /^(?:prompts\/[a-z0-9-]{1,64}\.md|skills\/[a-z0-9-]{1,64}\/(?:SKILL\.md|references\/[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,95}\.(?:md|txt)))$/u;

function load(root) {
  const files = Object.create(null);
  const paths = new Set();
  let bytes = 0, count = 0, entries = 0;
  function scan(dir, prefix) {
    directory(dir);
    const handle = opendirSync(dir);
    try {
      for (let entry; (entry = handle.readSync());) {
        // Includes directories, so even an arbitrarily large set of empty
        // directories cannot force an unbounded scan.
        if (++entries > 90) throw new Error("目录项过多。");
        const name = prefix + entry.name;
        const key = name.normalize().toLowerCase();
        if (paths.has(key)) throw new Error("目录中有同名文件，请检查大小写与 Unicode 规范化。");
        paths.add(key);
        const path = join(dir, entry.name);
        if (entry.isDirectory() && safeDir.test(name)) {
          scan(path, name + "/");
        } else if (entry.isFile() && (name === manifest || flatSkill.test(name) || safeFile.test(name))) {
          if (++count > 64) throw new Error("插件文件超过 64 个。");
          directory(dir);
          const file = readFile(path, Math.min(128 * 1024, maxBytes - bytes));
          bytes += file.size;
          files[name] = file.text;
        } else {
          throw new Error("目录含链接或不支持的文件。请只保留清单、技能、参考资料和提示模板。");
        }
      }
    } finally {
      handle.closeSync();
    }
  }
  scan(root, "");
  return files;
}

function template(id) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 48) {
    throw new Error("请用 --id 指定 1–48 位小写英文、数字或单连字符分隔的插件标识。");
  }
  return {
    [manifest]: JSON.stringify({
      schema: 1,
      id,
      name: "阅读笔记",
      version: "1.0.0",
      description: "从阅读材料中摘出结论、依据和待核对的问题。",
      skills: ["skills/notes"],
    }, null, 2) + "\n",
    "skills/notes/SKILL.md": [
      "---",
      "name: notes",
      "description: 把用户提供的阅读材料整理成有出处、可核对的笔记。",
      "---",
      "",
      "只根据用户提供的材料整理笔记，保留关键结论的适用条件。",
      "参考 references/outline.md 组织内容。找不到原文依据时标明待核对，不要猜测页码或出处。",
      "",
    ].join("\n"),
    "skills/notes/references/outline.md": "# 阅读笔记\n\n- 结论\n- 原文依据与出处\n- 待核对的问题\n",
  };
}

// Import only the fixed parser from this Savalet checkout. Never resolve code
// relative to the input folder. A clean source tree has no YAML dependency yet.
async function validate(files, folder) {
  if (!files[manifest]) throw new Error("缺少 savalet.plugin.json。");
  if (!folder || folder.length > 128 || /[\p{Cc}\p{Cf}/\\:]|^\.+$/u.test(folder)) {
    throw new Error("请使用不超过 128 个字符的普通插件目录名。");
  }
  if (Buffer.byteLength(JSON.stringify({ action: "preview_vendor", files, folder })) > 512 * 1024) {
    throw new Error("导入预览数据超出 512 KiB，请精简内容。");
  }
  let parseVendor;
  try {
    ({ parseVendor } = await import("../apps/server/src/extensions/vendor.ts"));
  } catch (error) {
    if (!["ERR_MODULE_NOT_FOUND", "ERR_UNKNOWN_FILE_EXTENSION"].includes(error.code)) throw error;
    checkTemplate(files);
    console.log("基础检查模式（缺少仓库依赖或 TypeScript 支持）。仅检查简写格式，完整检查以导入预览为准。");
    return;
  }
  try {
    const parsed = parseVendor(files, folder);
    if (parsed.warnings.some(code => !["STATIC_ONLY", "PROMPT_LITERAL"].includes(code))) throw new Error();
  } catch {
    throw new Error("导入校验失败。请检查清单、技能文件头、模板和参考资料是否一致，移除未使用的文件。");
  }
}

// Deliberately narrow subset for zero-install use. Reject YAML features we can't
// validate instead of approximating general YAML parsing with a permissive regex.
function checkTemplate(files) {
  let m;
  try { m = JSON.parse(files[manifest]); }
  catch { throw new Error("savalet.plugin.json 不是有效的 JSON。"); }
  const label = (s, max) => typeof s === "string" && s.trim() && s.length <= max && !/[\p{Cc}\p{Cf}]/u.test(s);
  const slug = (s, max) => label(s, max) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s);
  const { skills = [], prompts = [] } = m ?? {};
  if (m?.schema !== 1 || !slug(m.id, 48) || !label(m.name, 64) || !label(m.description, 512) ||
      !label(m.version, 64) || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(m.version) ||
      !Array.isArray(skills) || !Array.isArray(prompts) || !(skills.length + prompts.length) ||
      skills.length + prompts.length > 12 ||
      Object.keys(m).some(k => !["schema", "id", "version", "name", "description", "skills", "prompts"].includes(k))) {
    throw new Error("请按模板检查清单字段、版本号及技能和模板数量。");
  }
  const names = new Set();
  const rest = new Set(Object.keys(files));
  function use(name, path) {
    if (!slug(name, 64) || names.has(name) || !rest.delete(path) || !files[path].trim() || files[path].includes("\0")) {
      throw new Error("资源名称无效、重复或文件缺失。");
    }
    names.add(name);
  }
  function checkResource(file, promptName) {
    const text = files[file]?.replace(/\r\n?/g, "\n") ?? "";
    if (promptName && !/^---[ \t]*\n/.test(text)) return use(promptName, file);
    const match = /^---\n(?:name: ([a-z0-9-]+)\n)?description: ([^\n]+)\n---\n([\s\S]+)$/.exec(text);
    if (!match || !!promptName === !!match[1] || !label(match[2], 1024) || !/^[\p{L}\p{N}]/u.test(match[2]) ||
        /:(?:\s|$)|\s#/.test(match[2]) || !match[3].trim()) {
      throw new Error(promptName ? "基础检查仅支持无文件头或只含 description 的提示模板，正文不能为空。"
        : "基础检查要求使用示例中的两行技能文件头和非空正文。");
    }
    use(promptName ?? match[1], file);
  }
  rest.delete(manifest);
  for (const path of skills) {
    if (typeof path !== "string") throw new Error("技能路径无效。");
    if (flatSkill.test(path)) {
      checkResource(path);
      continue;
    }
    const dir = path.replace(/\/SKILL\.md$/, "");
    if (dir === "skills/references" || !/^skills\/[a-z0-9-]{1,64}$/.test(dir)) throw new Error("技能路径无效。");
    checkResource(dir + "/SKILL.md");
    let count = 0;
    for (const path of rest) {
      if (!path.startsWith(dir + "/references/")) continue;
      if (++count > 12 || !files[path].trim() || files[path].includes("\0")) throw new Error("请检查参考资料内容及数量。");
      rest.delete(path);
    }
  }
  for (const file of prompts) {
    const match = typeof file === "string" && /^prompts\/([a-z0-9-]+)\.md$/.exec(file);
    if (!match) throw new Error("提示模板路径无效。");
    checkResource(file, match[1]);
  }
  if (rest.size) throw new Error("目录中有清单未声明的文件。");
}

const help = [
  "node scripts/plugin.mjs init <新目录> [--id <插件标识>]",
  "node scripts/plugin.mjs check <插件目录>",
  "仅创建或检查本地插件，不安装依赖，不连接服务，也不修改 Savalet 授权。",
].join("\n");

async function main(args) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return console.log(help);
  const [command, input, option, id] = args;
  if (!["init", "check"].includes(command) || !input || input.startsWith("-") ||
      (args.length !== 2 && !(command === "init" && args.length === 4 && option === "--id" && id))) {
    console.error(help);
    process.exitCode = 2;
    return;
  }
  const dir = localDirectory(input);
  if (command === "init") {
    const files = template(id ?? basename(dir));
    await validate(files, basename(dir));
    directory(dirname(dir));
    mkdirSync(dir, { mode: 0o700 });
    for (const path of ["skills", "skills/notes", "skills/notes/references"]) {
      directory(dirname(join(dir, path)));
      mkdirSync(join(dir, path), { mode: 0o700 });
    }
    for (const [name, content] of Object.entries(files)) {
      directory(dirname(join(dir, name)));
      writeFileSync(join(dir, name), content, { flag: "wx", mode: 0o600 });
    }
    console.log("已创建插件。编辑后运行 check，确认通过再在 Savalet 中手动导入。");
  } else {
    const files = load(dir);
    await validate(files, basename(dir));
    console.log("检查通过，共 " + Object.keys(files).length + " 个文件。导入前仍需核对内容和权限。");
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  // Keep untrusted file contents, paths and stack traces out of terminal output.
  const message = {
    EEXIST: "目录或文件已存在，未覆盖。请指定新目录。",
    ENOENT: "找不到目录，请先创建父目录。",
    EACCES: "目录权限不足。",
    EPERM: "无法访问此目录。",
    ERR_ENCODING_INVALID_ENCODED_DATA: "文件不是有效的 UTF-8 文本。",
  }[error.code];
  console.error("Savalet · " + (message ?? (error.code ? "请检查本机目录及文件权限。" : error.message)));
  process.exitCode = 1;
}
