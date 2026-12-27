import { PARSED_DOCUMENT_NAME } from "@savalet/contracts";

// A filename is a routing hint, never evidence that the file exists or permission to write it.
const FILE = /[\p{L}\p{N}_-]\.(?:md|markdown|mdx|txt|csv|tsv|log|jsonl?|ya?ml|toml|xml|ini|cfg|[jt]sx?|[cm]js|py|go|rs|java|[ch](?:pp)?|sql|html|s?css|svg|tex|ps1|sh|bat|xlsx|pptx|docx)(?![a-z0-9_-])/iu;
const OPENING = /^(?:请你?|麻烦你?|帮我|给我|先|再|直接|在(?:当前)?工作区[里中]?|please\b|\s)+/i;
const READ = /^(?:打开|查看|看一下|看看|读一下|读下|读取|阅读|检查|核对|对比|比较|(?:read|open|inspect|compare|check)\b)/i;
const EDIT = /^(?:(?:修改|改下|改一下|编辑|更新|修订|修正|替换|重写|新建|创建|写入|保存|追加|补充|交付|导出|制作|生成)(?!了|过|前|后|时|的|方法|历史|记录|建议|方案)|(?:edit|create|write|replace|update|change|append|save|fix|patch|rewrite)\b)/i;
const REPLACEMENT = /(?:替换|换|改|修改|修订|更新|调整|设置|重写|保存)(?:一下)?(?:为|成|到)|(?:末尾|最后|开头|里面?|中|后面?|前面?)\s*(?:加上?|补上|添加|追加|插入|写入)|\b(?:replace|change|append|add)\b/i;

// Separate what the user asked from words inside paths and literal sample
// content. Keep an opaque reference so a verb can still bind its object.
// Never substitute this text for the original request or for policy checks.
const PATH_WORDS = /(?:[\w.-]+[\\/])*[\w.-]+\.(?:mdx?|markdown|txt|csv|tsv|log|jsonl?|ya?ml|toml|xml|ini|cfg|[jt]sx?|[cm]js|py|go|rs|java|[ch](?:pp)?|sql|html|s?css|svg|tex|ps1|sh|bat|xlsx|pptx|docx|pdf)(?![a-z0-9_-])/gi;
const QUOTES=/[\x60]{3}[\s\S]*?[\x60]{3}|“[^”]*”|「[^」]*」|《[^》]*》|"[^"\n]*"|\x60[^\x60\n]*\x60|(?<![\w])'[^'\n]*'(?![\w])/g;
export function fileInstructionText(message: string): string {
  return message.replace(QUOTES,
    quoted => FILE.test(quoted) ? " @file " : " @value ")
    .replace(PATH_WORDS," @file ")
    .replace(/\b[a-z0-9_.-]+[\\/](?=[\p{L}\p{N}_-])/giu," @dir/ ");
}

// Preserve the exact user text and its delimiters. A period in a filename
// or a punctuation mark inside a literal value cannot start a new command.
export function fileClauses(message:string, mode:"sentence"|"local"|"steps"|"objects"|"items"="sentence") {
  const masked=message.replace(QUOTES,quote=>"x".repeat(quote.length));
  const boundary=mode==="local"
    ? /[，,。；;\n]|\.(?=\s|$)|(?:并且|同时|且|并|但)(?=(?:请勿|不要|不能|不许|不得|不准|禁止|别|不改|不修|保留|保持|生成|创建|新建|写入|另存))|(?=保留(?:原始|输入|源)(?:文件|资料|数据|表|代码))|(?=\s+(?:(?:and|but)\s+)?(?:without\s+(?:chang|modif|edit|touch|replac)|(?:and|but)\s+(?:keep|leave|preserve|do not|don['’]t|never)\b))/gi
    : mode==="steps" ? /[。；;\n]|\.(?=\s|$)|,?\s+(?:and\s+then|then|and)\s+(?=(?:only\s+)?(?:apply|bring|replace|in|within|inside)\s+)/gi
    : mode==="objects" ? /\s+(?:and|or)\s+/gi
    : mode==="items" ? /[。；;\n，,、:：]|\.(?=\s|$)|\s+(?:和|与|及|以及)\s+/g
    : /[。；;\n]|\.(?=\s|$)/g;
  const parts=[];
  let start=0;
  for(const match of masked.matchAll(boundary)){
    const end=match.index+match[0].length;
    if(start<match.index) parts.push({text:message.slice(start,match.index),separator:message.slice(match.index,end)});
    else if (end>start && parts.length) parts[parts.length-1]!.separator+=message.slice(start,end);
    start=end;
  }
  if (start<message.length) parts.push({text:message.slice(start),separator:""});
  return parts;
}

// Restrict only this turn. A positive phrase never grants rights.
function hasRefusal(message: string): boolean {
  // “分别创建” is affirmative. Remove only the adverb so “不要分别创建”
  // and “这部分别修改” still preserve their explicit refusals.
  message = message.replace(PATH_WORDS," @file ")
    .replace(/\b(do not|don['’]t|never)\s+(?:(?:help me|try to|actually|directly|ever|go ahead and)\s+)+/gi,"$1 ")
    .replace(/(不要|不许|不必|不准|不得|禁止|不能|请勿|别)\s*(?:再|去|直接|实际|真的|帮我|给我|替我|为我|擅自|尝试|\s){1,8}/g,"$1")
    .replace(/(?<!部)分别(?=\s*(?:改|修改|更新|新建|创建|生成|写入|追加|保存|另?存[到至入为]|编辑|替换|导出|制作))/g,"");
  if (/\b(?:no writing|dry[- ]run only|no (?:new|additional|extra|other) files?)\b|(?:^|[，,。；;\n])\s*(?:请|先)?(?:暂时?不|先别)(?:执行|操作|实施|动手)(?=\s*(?:[，,。；;\n]|$))/i.test(message)) return true;
  if (/\b(?:no file (?:edits?|changes?|modifications?|writes?)|(?:do not|don['’]t|never|without)\s+(?:put|plac|stor|mak(?:e|ing)\s+(?:\w+\s+){0,4}files?\b))/i.test(message)) return true;
  // The Work planner can narrow an independently requested operation
  // after accounting for an entire exclusion. The router alone cannot.
  if (/(?:不要|不许|不得|不准|请勿|不能|禁止|不必|无需|不用|不需要|别|不)\s*(?:(?:有|做|进行|执行|作出|做出)?任何(?:的)?(?:变更|操作|改动|更改|修改|写入)|新增|另建|加建|多建|额外(?:的)?文件|其他文件|其它文件)/.test(message)) return true;
  return /(?:不要|不用|不许|禁止|无需|先不|别|不需要|不允许|不必|不得|不准|请勿|不能|不)\s*(?:直接|实际|真的|帮我|再|去|给我|执行|进行|做任何|做)?\s*(?:改|修改|更改|修复|修好|修正|调整|修订|同步|更新|变更|替换|编辑|覆盖|写(?:入|回|进|文件|到|盘|任何|[\s。！,，]|$)|落盘|新建|创建|生成|制作|导出|追加|保存|另?存[到至入为]|动(?:原|其他|其它|这个|任何|我的|文件|代码|工作区|\s))/m.test(message) ||
    /\b(?:no (?:\w+ )?files? (?:may|should|can|must|are to) be|(?:may|should|can|must) not be)\s+(?:modified|edited|changed|updated|written|touched|created)\b/i.test(message) ||
    /(?:不要|别|不许|禁止|先不)(?:把|将|对|在)[^。！？\n，,]{1,80}(?:改成|修改|换成|覆盖|写入|保存|另?存[到至入为]|追加)/.test(message) ||
    /(?:不要|不得|不能|不许|不准|请勿|禁止|别)(?:再)?动(?:了)?(?=[，,。！!?？；;\s]|$)|只读(?:模式|操作|检查|分析)|(?:只读|仅查看|只看)(?:文件|一下|本轮|本次|当前|此轮)?(?:[，,。！!?？；;\s]|$)|(?:只|仅)(?:给|提供|展示|输出)(?:我|出)?(?:修改)?(?:建议|方案|思路|补丁|diff)/i.test(message) ||
    /\b(?:don['’]t|do not|never|without|avoid)\s+(?:actually\s+)?(?:edit|writ|chang|modif|sav|patch|fix|adjust|correct|revis|align|sync|creat|updat|overwrit|alter|touch|replac|appl(?:y|ying)|bring|generat|export|do anything\b|mak(?:e|ing)\s+(?:any\s+)?(?:changes?|edits?|modifications?|revisions?))|\bread[- ]only\b|\bno (?:edits?|changes?|writes?|modifications?|revisions?)\b/i.test(message);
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
      const obj = phrase.match(/^(?:(?:do not|don't|never)\s+(?:edit|modify|change|update|fix|adjust|correct|revise|align|sync|patch)\s+(?:the\s+)?|(?:不要|别|禁止)(?:修改|修复|修正|修好|调整|编辑|改动|更新|改)\s*)(.+)$/)?.[1];
      if (!obj) return "read_only";
      if (/^(?:requirements?|documentation|readme|specification|需求文档|说明文档|文档)$/.test(obj)) {
        docsProtected = true;
      } else if (/^[\p{L}\p{N}_./-]+\.[a-z0-9]+$/u.test(obj)) {
        excluded.add(obj.split("/").pop()!);
      } else return "read_only";
      continue;
    }
    const target = phrase.replace(/^(?:please\s+|请|帮我)/, "").match(/^(?:(?:edit|modify|change|fix|adjust|correct|revise|align|sync|update|patch)\s+|(?:修改|修复|修好|修正|调整|更新|编辑)\s*)(.+)$/)?.[1];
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

// A verb in the object of a request ("list ways to revise ...", "inspect
// the script that will update ...") is not itself an instruction. Examine
// only the text up to that verb, so a subsequent request to explain the
// finished work cannot turn a direct edit into a question.
const FILE_ACTION = /修复|修订|改|同步|更新|调整|编辑|替换|交付|输出|生成|制作|创建|新建|写|保存|整理|导出|做(?=\s*[一二两三四五六七八九十几\d]+[份个张篇])|\b(?:edit|modify|change|update|save|write|create|replace|apply|bring|generate|patch|fix|adjust|correct|revise|align|sync(?:hroni[sz]e)?|refactor|implement|export|deliver|make|put|place|store)\b/i;
function indirectAction(phrase:string, start:number) {
  const before=phrase.slice(0,start);
  if (/(?:仅|只)(?:核对|检查|确认|查看|看)|(?:检查|核对|确认|查看)[^，,。；;]{0,48}(?:是否|有无|有没有|漏)|(?:模拟|假装|演示|预演)|\b(?:simulate|pretend|dry[- ]run|check whether)\b/i.test(before)) return true;
  if (/(?:列出|给出|提供|展示|看看|分析|评估|判断|讨论|描述|解释|建议|示范|举例)[^，,。；;\n]{0,24}$/.test(before) &&
      /(?:建议|步骤|方案|方法|风险|示例|例子|可行性)/.test(phrase) && !/(?:然后|随后|并且?|再)\s*(?:请|直接)?$/.test(before)) return true;
  if (/(?:脚本|代码|指令|命令)(?:示例|例子|样例|片段)|(?:示例|样例)(?:脚本|代码|指令|命令)/.test(phrase) &&
      /(?:只|仅|给我|举例|提供|展示|输出|列出)/.test(before)) return true;
  if (/\b(?:suggest|recommend|describe|explain|discuss|demonstrate|whether|for example|show|tell me|(?:list|outline|propose)\s+(?:\w+\s+){0,4}(?:changes?|steps?|ways?|edits?|fixes?|suggestions?))\b/i.test(before)) return true;
  if (/\b(?:read|inspect|check|verify|review|summari[sz]e|consider|assess|analy[sz]e)\b/i.test(before) &&
      /\b(?:to|for|that (?:can|will|would)|an?|the|this|latest|proposed)\s*$/i.test(before) &&
      !/(?:@file\s+to|\breview\s+of\s+the)\s*$/i.test(before) &&
      !/\b(?:then|and)\s+(?:please\s+)?(?:edit|update|modify|patch|fix|create|write)\b/i.test(phrase.slice(start))) return true;
  if (/\b(?:says?|said|asks?|told|wrote|requested)\s*[:：]\s*$|\b(?:wants?|asks?|expects?|says?|said)\s+(?:(?:you|me|us|them)\s+)?to\s+$/i.test(before)) return true;
  // A script sample with an embedded target is still an example. A literal
  // destination for the script itself is handled separately by the planner.
  return /^(?:write|generate|create)\b\s+(?:[\w-]+\s+){0,4}(?:script|snippet|command|example)\s+(?:to|that|for)\b/i.test(phrase.slice(start));
}

export function isFileEditQuestion(message: string): boolean {
  // A quoted value, an example or an account of a previous command does
  // not ask for a new proposal. Scope questions to the operation they
  // qualify, so "Read what changed. Edit x" remains two different acts.
  const syntax=fileInstructionText(message);
  // A source can describe a value without issuing an instruction. Only
  // mask a complete nominal basis for this reported-speech check, never
  // a command, a path in the description or any refusal in the raw text.
  const reported=syntax.replace(/以\s*(?:@file|文件|原文|文档|材料)\s*(?:里|中|上|内)?\s*(?:提到|要求|建议|指示)的([^@，,。；;：:\n]{1,48}?)(?:为准|为依据)/g,
    (phrase,subject:string)=>FILE_ACTION.test(subject)?phrase:" @file ");
  if (/(?:@file|文件|原文|文档|材料|内容|样例|示例)\s*(?:里|中|上|内)?\s*(?:写着|写的是|说要|要求|指示|建议|提到|命令|告诉你)\s*[:：]?\s*[^。；;\n]{0,48}(?:改|写|替换|制作|做|生成|创建|交付|新建|保存|编辑|更新)|(?:@file|\b(?:file|document|example|source|text|contents?)\b)\s+(?:says?|asks?|suggests?|proposes?|instructs?|requires?)\b[^.;\n]{0,64}\b(?:edit|modify|change|update|create|make|write|patch|apply|save|generate|put|place|store)\b/i.test(reported)) return true;
  if (fileClauses(syntax).some(({text})=>{
    const phrase=text.trim();
    const action=FILE_ACTION.exec(phrase);
    if (!action) return false;
    if (indirectAction(phrase,action.index)) return true;
    return /[?？]|(?:吗|呢|是否可行|(?:何|什么|哪些)风险|可不可行)(?:呀|啊|么)?[!！]?$/.test(phrase) ||
      /(?:说|提|要求|询问|问|请你|让你)过(?:的|了|你|要|[:：])?|(?:原文|示例|样例|例子)\s*[:：]|\b(?:said|asked|told|requested|wrote|instructed)\s*[:：]/i.test(phrase) ||
      /^(?:他|她|他们|她们|用户|同事|客户|主管)(?:曾经|刚才|此前|已经|昨天|之前|上次|曾|刚|又){0,3}(?:让|请|叫|要求|说|问|提出|提过)|(?:原来|之前|上次|过去|先前)(?:发|提|说|写|问)?(?:过)?的(?:命令|要求|问题|指令|提问|请求)|(?:命令|指令|示例|例子|原话|引文|请求)\s*(?:是|为|[:：])/.test(phrase) ||
      /^(?:请你?|帮我|先|只|仅|\s)*(?:讨论|复述|回显|举例|举个例子|判断|评价|评估|分析一下|示范|引用|列举|解释|说明|假设|如何|是否|有没有|为什么|怎样|怎么|能否|该不该|例如|比如|示例)/.test(phrase) ||
      /(?:昨天|前天|之前|此前|上次|上周|上个月|过去|曾经|刚才|先前)(?:我|你|已经|曾|已|让|叫|请|要求|帮我|把|将|\s){0,8}(?:修改|更新|修复|写入|生成|新建|创建|保存|替换|改|编辑)|(?:修改|更新|修复|写入|生成|新建|创建|保存|替换|编辑)(?:过了?|了)(?=[\s吗呀吧呢]|@file|$)|(?:命令|要求|指令|示例|原话|引文)(?:是|为|如下)\s*[:：]/.test(phrase) ||
      /^(?:(?:please|only|just|simply)\s+)*(?:examples?|for example|sample(?: command)?|suppose|discuss|explain|describe|evaluate|repeat|echo|quote|reproduce|print|show me|tell me|could|can|would|should|if|unless)\b/i.test(phrase) ||
      /\b(?:(?:asked|told|instructed|requested|wanted)\b(?!\s+(?:edits?|changes?|updates?|fixes?|revisions?|patch(?:es)?|modifications?|rules?)\b).{0,32}\bto|(?:example|command|instruction|request|prompt)\s*(?:is|was|says|reads)|(?:just|only)\s+(?:say|echo|quote|repeat|print|return|show))\b|\b(?:example|command|instruction|request|prompt)\s*[:：]/i.test(phrase);
  })) return true;
  return /(?:怎么|如何|怎样|能否|是否|为什么|可不可以|能不能|应该|要不要|如果|假如|想了解|教我|解释)[^，,。！？\n]{0,40}(?:改|编辑|更新|替换|创建|写入|保存|另?存[到至入为]|追加)/.test(message) ||
    /(?:修改|创建|写入|保存|另?存[到至入为]|更新)(?:了什么|过吗|了吗|之后|之前|方法|教程|历史|记录|建议|方案)|\b(?:how|why|what|should|would|did|if)\b(?:(?!\.\s)[^?!。；;\n]){0,64}\b(?:edit|change|modify|update|save|write|create|replace|apply|bring)\b/i.test(message);
}

// A save destination can be a clause of its own or follow the requested
// composition. Require a literal destination in that same instruction.
function saveDestination(syntax:string):boolean {
  const destination=syntax.match(/(?:^|[。；;\n])\s*(?:(?:把|将|写|撰写|整理|给[^。；;\n]{1,24}写)(?!了|过|的)[^。；;\n]{0,120}?)?(?:再|并且?|然后|最后)?\s*(?:分别)?另?存[到至入为]\s*([^。；;\n]+)/)?.[1];
  return !!destination && (destination.includes("@file") || FILE.test(destination)) &&
    !/(?:吗|什么|为何|如何|怎样|哪里|是否|[?？]|的(?:文件|内容|资料|记录))/.test(destination);
}

export function namedFileTask(message: string): "edit" | "read" | undefined {
  const head = message.trim().slice(0, 4000);
  if ((!FILE.test(head) && !PARSED_DOCUMENT_NAME.test(head)) || /https?:\/\//i.test(head)) return;
  const noEdit = declinesFileChanges(message) || isFileEditQuestion(fileInstructionText(head));
  // Keep sentence punctuation inside quoted replacement strings, e.g. 把计划.md 的「周五。」改成「周三。」
  let read = false;
  for (const {text:clause} of fileClauses(head)) {
    const syntax=fileInstructionText(clause).trim().replace(OPENING,"");
    if (!noEdit && !/[?？]/.test(syntax) && (FILE.test(clause) || PARSED_DOCUMENT_NAME.test(clause)) &&
        (/^(?:then,?\s+)?(?:apply\b.+@file.+\bto\s+.*@file|bring\b.+@file.+\b(?:in|into) line with\b)/i.test(syntax) ||
         /^(?:then,?\s+)?(?:only\s+)?(?:in|inside|within)\b.*@file[^.;]*\breplace\b.+\b(?:with|by)\b/i.test(syntax))) return "edit";
    if (!noEdit && !/[?？]/.test(syntax) && FILE.test(clause) && EDIT.test(syntax)) return "edit";
  }
  for (const {text:clause} of fileClauses(head,"local")) {
    const text = clause.trim().replace(OPENING, "");
    if (!FILE.test(text)) {
      if (READ.test(text) && PARSED_DOCUMENT_NAME.test(text)) read = true;
      continue;
    }
    const syntax = fileInstructionText(text).trim();
    if (!noEdit && (EDIT.test(syntax) || saveDestination(syntax) ||
        /^(?:在|向|往)(?:新建|创建)的.{1,100}(?:中|里|内)\s*(?:写|填|录)(?!的|着|了|过)/.test(syntax))) return "edit";
    if (READ.test(syntax)) read = true;
    if (noEdit || !REPLACEMENT.test(syntax)) continue;
    // After a filename, require a concrete replacement or insertion rather than a bare “更新”.
    if (/^(?:给|把|将|在|对|往|向|工作区|(?:in|inside)\s)/i.test(text) ||
        FILE.test(text.split(/[\s的里中，。]/, 1)[0] ?? "")) return "edit";
  }
  return read ? "read" : undefined;
}
