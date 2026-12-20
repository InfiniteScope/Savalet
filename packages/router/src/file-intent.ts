import { PARSED_DOCUMENT_NAME } from "@savalet/contracts";

// A filename is a routing hint, never evidence that the file exists or permission to write it.
const FILE = /[\p{L}\p{N}_-]\.(?:md|markdown|mdx|txt|csv|tsv|log|jsonl?|ya?ml|toml|xml|ini|cfg|[jt]sx?|[cm]js|py|go|rs|java|[ch](?:pp)?|sql|html|s?css|svg|tex|ps1|sh|bat|xlsx|pptx|docx)(?![a-z0-9_-])/iu;
const OPENING = /^(?:请你?|麻烦你?|帮我|给我|先|再|直接|在(?:当前)?工作区[里中]?|please\b|\s)+/i;
const READ = /^(?:打开|查看|看一下|看看|读一下|读下|读取|阅读|检查|核对|对比|比较|(?:read|open|inspect|compare|check)\b)/i;
const EDIT = /^(?:(?:修改|改下|改一下|编辑|更新|修订|修正|替换|重写|新建|创建|写入|保存|追加|补充|交付|导出|制作|生成)(?!了|过|前|后|时|的|方法|历史|记录|建议|方案)|(?:edit|create|write|replace|update|change|append|save|fix|patch|rewrite)\b)/i;
const REPLACEMENT = /(?:替换|换|改|修改|修订|更新|调整|设置|重写|保存)(?:一下)?(?:为|成|到)|(?:末尾|最后|开头|里面?|中|后面?|前面?)\s*(?:加上?|补上|添加|追加|插入|写入)|\b(?:replace|change|append|add)\b/i;

// Restrict only this turn. A positive phrase never grants rights.
function hasRefusal(message: string): boolean {
  return /(?:不要|不用|不许|禁止|无需|先不|别|不需要|不允许|不必)\s*(?:直接|实际|真的|帮我|再|去|给我|执行|进行|做任何|做)?\s*(?:改|修改|变更|替换|编辑|覆盖|写(?:入|回|文件|到|盘|任何|[\s。！,，]|$)|落盘|新建|创建|生成|制作|导出|追加|保存|动(?:原|其他|其它|这个|任何|我的|文件|代码|工作区|\s))/m.test(message) ||
    /(?:不要|别|不许|禁止|先不)(?:把|将|对|在)[^。！？\n，,]{1,80}(?:改成|修改|换成|覆盖|写入|保存|追加)/.test(message) ||
    /(?:只读|仅查看|只看)(?:模式|操作|检查|分析|文件|一下)?(?:[，,。！!?？；;\s]|$)|(?:只|仅)(?:给|提供|展示|输出)(?:我|出)?(?:修改)?(?:建议|方案|思路|补丁|diff)/i.test(message) ||
    /\b(?:don['’]t|do not|never|without)\s+(?:actually\s+)?(?:edit|writ|chang|modif|sav|patch|creat|updat)|\bread[- ]only\b|\bno (?:edits?|changes?|writes?)\b/i.test(message);
}

// A mixed instruction can narrow an already authorized patch to explicitly
// named source types or paths. Unresolved or global refusals stay read-only.
const SOURCE_TYPES = new Map([
  ["typescript", ["ts", "tsx"]], ["javascript", ["js", "jsx", "mjs", "cjs"]],
  ["python", ["py"]], ["rust", ["rs"]], ["java", ["java"]], ["go", ["go"]],
]);

export function patchRestriction(message: string): ((path: string) => boolean) | "read_only" | undefined {
  const preserveDocs = /(?:^|[，,。；;\n])\s*(?:需求文档|说明文档|文档)保持(?:原样|不变)\s*(?=[，,。；;\n]|$)/.test(message);
  if (!hasRefusal(message) && !preserveDocs) return;
  if (message.length > 4000) return "read_only";
  const parts = message.split(/[，,。！？；;!\n]|\.(?=\s|$)/).map(p => p.trim()).filter(Boolean);
  const names = new Set<string>();
  const extensions = new Set<string>();
  const excluded = new Set<string>();
  let docsProtected = preserveDocs;
  for (const part of parts) {
    const phrase = part.replace(/[\x60“”"]/g, "").toLowerCase().replace(/\\/g, "/");
    if (hasRefusal(phrase)) {
      const obj = phrase.match(/^(?:(?:do not|don't|never)\s+(?:edit|modify|change|update|patch)\s+(?:the\s+)?|(?:不要|别|禁止)(?:修改|编辑|改动|更新|改)\s*)(.+)$/)?.[1];
      if (!obj) return "read_only";
      if (/^(?:requirements?|documentation|readme|specification|需求文档|说明文档|文档)$/.test(obj)) {
        docsProtected = true;
      } else if (/^[\p{L}\p{N}_./-]+\.[a-z0-9]+$/u.test(obj)) {
        excluded.add(obj.split("/").pop()!);
      } else return "read_only";
      continue;
    }
    const target = phrase.replace(/^(?:please\s+|请|帮我)/, "").match(/^(?:(?:edit|modify|change|fix|update|patch)\s+|(?:修改|修复|更新|编辑)\s*)(.+)$/)?.[1];
    if (!target) continue;
    const type = target.match(/^(?:(?:the )?(?:existing )?([a-z]+) (?:source )?files?(?: in place)?|(?:现有的?)?\s*([a-z]+)\s*(?:源码|源文件|文件))$/);
    if (type) {
      for (const ext of SOURCE_TYPES.get(type[1] ?? type[2]!) ?? []) extensions.add(ext);
    } else if (/^[\p{L}\p{N}_./-]+\.[a-z0-9]+$/u.test(target)) names.add(target);
  }
  // "改代码并补测试，不要改文档" narrows patches to the stated project's source types.
  // Never infer targets from a bare exemption, a question, or an unrecognized negative.
  if (docsProtected && !extensions.size && !names.size && !isFileEditQuestion(message) &&
      /(?:直接|请|再|并|然后|^)(?:修改|改|编辑|重构|修复)(?:项目)?(?:源码|代码)/.test(message)) {
    const languages = [...SOURCE_TYPES].filter(([language]) =>
      new RegExp("\\b" + language + "\\s*(?:项目|工程|代码|源码)", "i").test(message));
    if (languages.length === 1) for (const ext of languages[0]![1]) extensions.add(ext);
  }
  if ((!docsProtected && !excluded.size) || (!extensions.size && !names.size)) return "read_only";
  return (path) => {
    const normalized = path.toLowerCase().replace(/\\/g, "/");
    const file = normalized.split("/").pop()!;
    if (!file || excluded.has(file) || /(?:^|\/)\.\.?(?:\/|$)/.test(normalized)) return false;
    if (docsProtected && /(?:^|\/)(?:docs?|readme|requirements?|specification)(?:[./_-]|$)|\.(?:mdx?|txt|rst|pdf|docx?)$/i.test(normalized)) return false;
    return names.has(normalized) || (file.includes(".") && extensions.has(file.split(".").pop()!));
  };
}

export function declinesFileChanges(message: string): boolean {
  return patchRestriction(message) === "read_only";
}

export function isFileEditQuestion(message: string): boolean {
  return /(?:怎么|如何|怎样|能否|是否|为什么|可不可以|能不能|应该|要不要|如果|假如|想了解|教我|解释)[^，,。！？\n]{0,40}(?:改|编辑|更新|替换|创建|写入|保存|追加)/.test(message) ||
    /(?:修改|创建|写入|保存|更新)(?:了什么|过吗|了吗|之后|之前|方法|教程|历史|记录|建议|方案)|\b(?:how|why|what|should|would|did|if)\b[^?!\n]{0,48}\b(?:edit|change|update|save|write|create)\b/i.test(message);
}

export function namedFileTask(message: string): "edit" | "read" | undefined {
  const head = message.trim().slice(0, 1200);
  if ((!FILE.test(head) && !PARSED_DOCUMENT_NAME.test(head)) || /https?:\/\//i.test(head)) return;
  const noEdit = declinesFileChanges(message) || isFileEditQuestion(head);
  // Keep sentence punctuation inside quoted replacement strings, e.g. 把计划.md 的「周五。」改成「周三。」
  let read = false;
  for (const clause of head.split(/[，,；;\n]/)) {
    const text = clause.trim().replace(OPENING, "");
    if (!FILE.test(text)) {
      if (READ.test(text) && PARSED_DOCUMENT_NAME.test(text)) read = true;
      continue;
    }
    if (!noEdit && EDIT.test(text)) return "edit";
    if (READ.test(text)) read = true;
    if (noEdit || !REPLACEMENT.test(text)) continue;
    // After a filename, require a concrete replacement or insertion rather than a bare “更新”.
    if (/^(?:给|把|将|在|对|往|向|工作区|(?:in|inside)\s)/i.test(text) ||
        FILE.test(text.split(/[\s的里中，。]/, 1)[0] ?? "")) return "edit";
  }
  return read ? "read" : undefined;
}
