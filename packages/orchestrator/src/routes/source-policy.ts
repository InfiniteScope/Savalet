import { fileInstructionText } from "@savalet/router";

// Only an explicit exclusion of a content item. A destination, operation,
// blanket ban or second instruction is never a name for such an item.
export function excludedContent(clause:string) {
  const item=clause.trim().match(/^(?:请|并|且|但|文中|正文中|报告中|内容中|(?:please|and|but)\s+)*(?:(?:不要|请勿|不得|不必|不要再|无需|别|不)(?:写入|包括|包含|提及|列出|写上|收录|展示)|排除|省略|(?:(?:do not|don['’]t|never)\s+(?:include|mention|list)|omit|exclude)\s+)\s*(.+)$/i)?.[1]?.trim();
  if (!item || item.length<2 || item.length>80 ||
      /@file|[.。;；，,!?！？:：/\\\n]|任何|全部|所有|其他|其它|其余|一切|文件|工作区|目录|磁盘|原件|原文|内容|操作|保存|修改|创建|写入|不要|禁止|不得|不许|[到至进]|^(?:东西|数据|材料|资料|报告|文档)$|\b(?:any|every|all|anything|everything|file|files|project|workspace|folder|directory|write|save|create|replace|edit|update|never|not)\b/i.test(fileInstructionText(item))) return;
  return item;
}

// Source selection is a reasoning constraint, never a grant of permission.
// Comparisons involving effective versions need more care than ordinary
// synthesis. Keep a new report possible while reviewing changes to originals.
export function sourcePolicy(syntax:string) {
  const authority = /以[^，。；;\n]{1,60}为准|生效|现行|权威版本|优先采用|\b(?:authoritative|effective|takes? precedence|source of truth|current version)\b/i.test(syntax);
  const conflict = /过时|[旧老]版|旧稿|历史版本|归档版本|废弃|冲突|\b(?:superseded|outdated|obsolete|conflicting|deprecated|archived version|previous version)\b/i.test(syntax);
  const comparison = /对照|对比|比较|比对|冲突|差异|\b(?:compare|contrast|reconcile|differences?)\b/i.test(syntax);
  const preserve = /(?:仅|只)(?:能|可|允许)?(?:修改|改|更新|写回|变更)|保持|维持|保留|不变|别动|不可变|不要改|不改|\b(?:leave|keep|preserve|only change|unchanged)\b/i.test(syntax);
  return {
    sensitive:authority || conflict || /保持现状|保留现状/.test(syntax),
    reviewEdit:(authority || conflict) && (preserve || comparison || (authority && conflict)),
  };
}

// A number is not a field identity. This only prompts a second look before
// a human review. It cannot choose a value, synthesize a patch, authorize an
// operation, or prevent a justified change from being proposed again.
export function checkSourceValues(args: Record<string,unknown>, edits:readonly string[], references:readonly string[],
    read:(path:string)=>string|undefined):boolean {
  const {rel_path,target_text,replacement_text}=args;
  if (edits.length<2 || references.length<2 || typeof rel_path!=="string" || !edits.includes(rel_path) ||
      typeof target_text!=="string" || !target_text || typeof replacement_text!=="string") return false;
  const before=read(rel_path);
  const anchor=target_text.replace(/\r\n?/g,"\n");
  const at=before?.indexOf(anchor) ?? -1;
  if (!before || at<0 || before.indexOf(anchor,at+1)!==-1) return false;
  const after=before.slice(0,at)+replacement_text.replace(/\r\n?/g,"\n")+before.slice(at+anchor.length);
  const values=(text:string)=>new Set(text.match(/(?<![a-z0-9_])[-+]?[0-9]+(?:\.[0-9]+)?(?![a-z0-9_])/gi));
  const old=values(before), next=values(after);
  const removed=[...old].filter(v=>!next.has(v));
  const introduced=[...next].filter(v=>!old.has(v));
  if (!removed.length || !introduced.length) return false;
  const sources=references.map(path=>read(path));
  if (sources.some(source=>!source?.trim())) return false;
  const inputs=sources.map(source=>values(source!));
  if (!introduced.some(v=>inputs.some(set=>set.has(v)) && !inputs.every(set=>set.has(v)))) return false;
  return edits.some(path=>{
    if (path===rel_path) return false;
    const current=values(read(path) ?? "");
    return removed.some(v=>current.has(v));
  });
}

export function protection(clause: string) {
  const phrase = clause.trim().replace(/^(?:但|并且|同时|且|请|并|也|\b(?:and|but|please)\s+)+/i,"").trim();
  // A ban on *additional* files is a closed set, not a prohibition on
  // writing the explicitly requested output. Match the complete object.
  // "No new files", "do not create files" and lists with more bans must
  // remain in the original instruction for the refusal check.
  if (/^(?:(?:不要|请勿|禁止|不得|不能|不允许|不准|别|不必|无需|不用|不需要|不)\s*(?:再|另外|另行)?(?:创建|新建|新增|另建|生成|输出|写入|保存|增加|添加|制作|导出|交付)?\s*(?:任何|一个|一份)?(?:其他|其它|其余|额外|多余|别的)的?(?:新)?文件|(?:(?:do not|don['’]t|never)\s+(?:create|make|write|generate|add|save|export)\s+(?:any\s+)?|no\s+)(?:other|extra|additional)\s+(?:new\s+)?files?)$/i.test(phrase)) return "paths";
  // Do not backtrack from 改动 to 改 and misread 动 as a protected field.
  if (/^(?:(?:尚未|未|没|没有)(?:批准|获批|审批通过)(?:就|则)?)?(?:先|暂时?|目前|本轮|这次)?(?:不要|不得|不能|不许|不准|请勿|禁止|别|不)(?:再|直接|实际)?(?:改动|修改|更改|改变|更新|编辑|替换|调整|覆盖|写回|变更|动|改)(?:了|任何东西)?$/.test(phrase)) return "global";
  const match = phrase.match(/^(?:(?:不要|不得|不能|不许|不准|请勿|禁止|别|不)\s*(?:改动|修改|更改|改变|更新|编辑|替换|调整|覆盖|写回|变更|动|改)|保留|保持|(?:do not|don['’]t|never|without)\s+(?:chang(?:e|ing)|modify(?:ing)?|edit(?:ing)?|touch(?:ing)?|replac(?:e|ing)|alter(?:ing)?|writ(?:e|ing) to)\b|preserve\b|keep\b|leave\b|leaving\b)\s*(.+?)(?:不变|不动|原样|原封不动| unchanged| untouched| intact| as is| alone)?$/i) ??
    phrase.match(/^(.+?)(?:保持不变|保持原样|保留原样|保持现状|维持现状|维持原样|不动|不变|不可变|(?:别|不要|不得|不能|不许|不可|请勿|禁止|不)(?:动|变动|修改|改动|变更|更改|改)| (?:must |should )?(?:remain|stay) unchanged)$/i);
  if (!match) return;
  const object=match[1]!.trim().replace(/\s+(?:in|of)\s+(?:either|both|these|each) files?$/i,"");
  if (/^(?:(?:any|every|each|all|the entire|the whole)\s+(?:file|field|line|row|word|byte|character|key|paragraph|section|value|document)s?|(?:任何|所有|全部|每一?)(?:一|个|条)?(?:字段|行|字节|字符|键|值|文件|文档|段落))$/i.test(object)) return "global";
  const obj = object.replace(/^(?:the|any)\s+/i,"").replace(/都$/,"");
  if (/^(?:(?:所有|任何|全部)?(?:文件|源码|代码|字段|内容|工作区|东西|地方|改动|变更|一切)|(?:all )?(?:files?|fields?|content|code|workspace|changes?)|all|everything|anything)$/i.test(obj)) return "global";
  if (/^(?:(?:所有|任何|全部)?(?:原(?:始|有)?|输入|来源|源)(?:的)?(?:文件|资料|材料|数据|表格|表|数据文件|数据源|工作簿|代码)|来源|依据|(?:original|input|source) (?:files?|data|tables?|workbooks?|code))(?:\s+[\x60"']?[\w.\\/-]+\.\w+[\x60"']?)?$/i.test(obj)) return "source";
  if (/^(?:(?:其他|其它|其余|别的)(?:的)?文件|(?:all )?other files?)$/i.test(obj)) return "paths";
  if (/^(?:anything else|everything else|其余部分|其他部分)$/i.test(obj)) return "review";
  // A quantifier can cover just a span within a file. Accept only a
  // structural or lexical unit here, never an arbitrary location. Its
  // boundaries are for the owner to verify on an independently named diff.
  const inside=/^(?:anything|everything|all (?:text|content|code|characters?|words?)) (?:in|inside|within|between|under)\s+(.+)$/i.exec(obj);
  if (inside) {
    const region=fileInstructionText(inside[1]!).trim();
    const unit=/\b(?:lines?|rows?|fields?|columns?|paragraphs?|sections?|headings?|headers?|footers?|comments?|blocks?|identifiers?|strings?|literals?|quot(?:es?|ation marks?)|parentheses|brackets?|braces?|delimiters?|tags?|backticks?)(?:\s+(?:(?:called|named)\s+)?(?:\d+|@value))?$/i;
    const words=/^(?:(?:[\w-]+|@value)\s+){0,5}(?:[\w-]+|@value)$/;
    if (!words.test(region) ||
        /\b(?:all|every|each|any|not|except|and|or|files?|documents?|folders?|workspaces?|repository|repo|project|(?:code|content|text)$)\b/i.test(region)) return "global";
    return unit.test(region) ? "region" : { unclearRegion:region };
  }
  // A complement can narrow a proposal but cannot introduce a target.
  const relative=/^(?:(?:anything|everything) else (?:in|within)|(?:anything|everything|all (?:text|content|code|files?)) (?:outside(?: of)?|beyond|except|other than|apart from))\s+(.+)$/i.exec(obj);
  if (relative) {
    const range=fileInstructionText(relative[1]!);
    if (!/^[\w -]{1,120}$/.test(range) ||
        /\b(?:no|not|do|never|without|if|unless|or|and|except|directory|folder|path|drive)\b/i.test(range)) return "global";
    return "region";
  }
  if (/^rest of the files$/i.test(obj)) return "paths";
  const parts = obj.split(/\s*(?:和|以及|及|与|或|、|\/|\b(?:and|or)\b)\s*/i);
  if (parts.length>1 && parts.every(p=>/^(?:原有|原来|其他|其它|其余|别的)?(?:行序|顺序|格式|章节|行|段落|内容|列|字段)$|^(?:其他|其它|其余|别的)文件$/.test(p))) return "review";
  if (parts.every(p => /^(?:(?:其余|其他|其它|别的|所有其他)(?:的)?(?:内容|部分|行|字段|键|属性|配置项|段落|数值|值|条目|项)|(?:原有|任何|全部|其余|其他)?(?:注释|格式|缩进|空行|换行|空格)|(?:all )?other (?:fields?|keys?|properties|lines?|sections?|paragraphs?|entries|values?|content)|(?:existing |all )?(?:comments?|formatting|indentation|whitespace))$/i.test(p))) return "local";
  const key = obj.match(/^[\x60"']?([a-z_][\w-]{0,63})[\x60"']?\s*(?:字段|键|属性|field|key|的?(?:现有值|当前值|原值|现状))$/i);
  if (key) return { key:key[1]! };
  const named = obj.match(/^[\x60"']?([a-z_][\w-]{0,63})[\x60"']?$/i);
  if (named && /(?:保持|保留|维持|不变|不动|unchanged|intact|as is)/i.test(phrase)) return {key:named[1]!};
  // Relative objects ("the other section", "其中另一项") are local, but
  // interpreting their scope needs a person. Never drop an embedded refusal,
  // an explicit excluded path or a blanket prohibition as a local condition.
  const syntax = fileInstructionText(obj);
  if (syntax.includes("@file")) return;
  if (/\b(?:nothing|anything|everything|all files|any files?|workspace|project|repo|repository|this file|these files)\b|只读|全局|整[个份]|全部|一切|任[何一]|(?:这些|该|这个|本|所有|现有)(?:的)?(?:文件|文档|源码|代码|项目|仓库|工作区|目录|内容)|不得|不许|禁止|不要|不能|请勿|\b(?:do not|never|without)\b/i.test(syntax)) return "global";
  // Local details are open-ended: a heading, a literal, a list, etc. An
  // unfamiliar object is never eligible for an automatic edit. To even
  // propose one, require a separate affirmative edit and bounded destination.
  if (obj.length <= 120 && !/(?:文件|文档|源码|仓库|目录|工作区|项目|\bfiles?\b)/i.test(obj)) return "review";
  if (/^(?:(?:其他|其余|其它|别的)|(?:all )?other files?\b)/i.test(obj)) return "review";
}
