import type { Evidence, ToolCall, ToolResult } from "@savalet/contracts";
import { checkRelativePathSafety, redactText } from "@savalet/policy-core";
import { fileClauses, fileInstructionText } from "@savalet/router";
type Plan = { change: boolean; engineering: boolean; limits?: {
  creates: ReadonlySet<string>; patches: ReadonlySet<string>; requiredInputs?:ReadonlySet<string>;
} };

// Only literal lists immediately following a user action. Never derive a goal
// from tool data, examples, summaries or prior conversation. These hints may
// narrow a write, never enable a tool, pick a workspace or construct an action.
// Input, existing-file action, creation, and object-before-action. The last
// class needs a separate affirmative verb after the literal path.
const ACTION = /(读取|读(?=\s)|查看|阅读|打开|根据|按(?=\s)|对照|对比|比较|核对|汇总|依据|按照|参照|以(?=[^，。；;\n]{1,60}为准)|\b(?:read|check|inspect|compare|review|summari[sz]e|using|from|consult|(?:named|specified|listed|identified|referenced) (?:by|in))\b)|(修改|更改|更新|修复|修好|修正|调整|改动|改(?=\s|相邻|隔壁|对应|相关|配套|现有|已有|[a-zA-Z]|[“「])|修订|编辑|重构|写回|(?:原地|就地)改动?|(?:补充|追加|增补|插入)(?:说明|内容|条目)?(?:到|至)|\b(?:edit|modify|change|update|fix|adjust|correct|revise|align|sync(?:hronize)?|patch|refactor|apply (?:[\w-]+ ){1,8}to)\b)|(写入|写到|写进|写成|创建|新建|另建|生成|制作|做成|整理成|交付物?|导出|保存|另存|存[到至入为]|输出(?:到|为)?|整理为|\b(?:create|write|save|export|deliver|output|generate)\b)|(把|将|给|向|往|在|对)/gi;
const EDIT_AFTER_OBJECT = /^\s*(?:(?:的|中|里|末尾|开头)[^，,。！？.\n;；]{0,60}?)?(?:写回|写入|写进|追加|补充|补齐|补上|补一|新增|增补|插入|添加|改为|改成|设为|替换为|更新为|(?:增加|减少|加|减|乘以|除以)\s*(?=[0-9一二两三四五六七八九十])|翻倍|调整为|原地修改|(?:同步|一并)?(?:调整|修正|修好|修复|修改|更新)(?=[，,。;；\s]|$))/;
const ROOT = /^(?:(?:当前)?工作区(?:的)?\s*)?(?:根目录|根路径)(?:中|下|里|内)?的?\s*/;
const PATH = /^["'“「《\x60]?([\p{L}\p{N}_-][\p{L}\p{N}_.\\/-]{0,238}?\.(?:mdx?|markdown|txt|jsonl?|csv|tsv|xlsx|docx|pptx|pdf|log|sql|[jt]sx?|[cm]js|py|go|rs|java|[ch](?:pp)?|ya?ml|toml|xml|css|html))["'”」》\x60]?(?=$|[\s,，、；;。?!？！:：()（）]|\.(?:\s|$)|[和与的里中内并或是为写放]|以及)/iu;
const SEPARATOR = /^(?:\s*[,，、]\s*(?:and\s+)?|\s*(?:和|与|以及|及)\s*|\s+and\s+)/i;
const NEGATIVE = /(?:不要|不许|不必|不得|禁止|无需|不需要|不用|别|先不|没有|请勿|避免|如果|假如|例如|比如|示例|\b(?:if|unless|skip|never|not|without|don['’]t|example)\b|\be\.g\.)(?:(?!\.\s)[^，,；;。!?！？\n]){0,32}$/i;

function takePaths(tail: string, input: boolean) {
  const paths: string[] = [];
  let rest=tail;
  for (let i = 0; i < 16; i++) {
    if (i && /^(?:请|再|并|然后|另|同时|同步|一并|只|仅){0,3}(?:读取|创建|生成|导出|写入|新建|另建|改|修复|修好|调整|修改|更新|输出|保存|查看|(?:在|往|向)(?:新建|创建)的)/.test(tail)) break;
    if (i && !input) tail = tail.replace(/^(?:另[一1]份|第[一二三四五六七八九十\d]+份)(?:为|是|[:：])\s*/, "");
    const found = PATH.exec(tail);
    if (!found) break;
    const path = found[1]!.replaceAll("\\", "/");
    if (!checkRelativePathSafety(path).allowed || redactText(path) !== path) break;
    paths.push(path);
    tail = tail.slice(found[0].length);
    rest=tail;
    const separator = SEPARATOR.exec(tail);
    if (separator) tail = tail.slice(separator[0].length);
    else if (/^\s+/.test(tail) && PATH.test(tail.trimStart())) tail = tail.trimStart();
    else break;
  }
  return { paths, tail, rest };
}

// A description before the output path can be arbitrarily domain-specific
// ("新的 Excel 工作簿", "a quarterly sales deck"). Look for a separated
// literal name in the same affirmative clause instead of enumerating formats.
// Do not cross a new instruction, a source cue or a sample.
function namedOutput(list: string): string | undefined {
  const head = list.slice(0,96);
  for (const boundary of head.matchAll(/[\s:：]+|(?=[\x60"'“「《])/g)) {
    const offset = boundary.index + boundary[0].length;
    const description = list.slice(0,offset).trim();
    const candidate = list.slice(offset);
    if (!description || !PATH.test(candidate)) continue;
    if (/[。！？\n;；/\\.]|(?:根据|按照|读取|打开|使用|示例|原文|正文|比如|例如|内容是|内容为|目录|文件夹)|\b(?:read|based|using|from|example|sample|content|containing|folder|directory)\b/i.test(description) ||
        /[，,]/.test(description.replace(/[，,]\s*(?:文件名|分别命名|名称|命名)(?:为|是)?\s*[:：]?$/,"")) ||
        NEGATIVE.test(description)) return;
    return candidate;
  }
}

// Keep the receiver of an edit separate from a following source. Bind a
// pronoun only to a single immediately preceding file, with no intervening
// object, condition, example or instruction. Such repairs need human review.
function editsSameFile(path:string, tail:string, commentsInFile:boolean) {
  const member=tail.trimStart().match(/^(?:中|里|内)?的?\s*(注释|说明|要求)/);
  const command=tail.trimStart().slice(member?.[0].length ?? 0).replace(/^\s*[,，]?\s*(?:然后|再|并|直接|and |then )?/i,"");
  const repair=command.match(/^(?:原地)?(?:修好|修正|修复|修改|更新|(?:fix|patch|correct|update|edit)\s+)\s*/i);
  if (!repair) return /^(?:把|将)?(?:它|该文件|这个文件|当前文件|此文件|本文件)(?:原地)?(?:修好|修正|修复|修改|更新)/.test(command);
  const object=command.slice(repair[0].length);
  if (/^(?:(?:它|该文件|这个文件|当前文件|此文件|本文件)(?=$|[，,。;；\s]|并|同时|然后)|(?:it|(?:the same|this|that) file)\b(?!\s*(?:links?|points?|references?)))/i.test(object)) return true;
  // A function immediately local to the comment-bearing source can be its
  // own repair target. No other path, source or intervening clause qualifies.
  if (!(member?.[1]==="注释" || commentsInFile) || !/\.(?:[jt]sx?|[cm]js|py|go|java|rs|[ch](?:pp)?)$/i.test(path)) return false;
  const subject=object.split(/[,，;；。！？\n]|\.(?=\s|$)|(?:并且|并|同时|然后)(?=(?:同步|一并|联动)?(?:改|修改|更新|调整|修复|修好|在))|\s+(?:and|then)\s+/,1)[0]!.trim();
  return /^(?:其中的?|本文件的?|该|这个|the |its )?(?:(?:函数|方法|function |method )\s*)?[`"']?[a-z_]\w{0,60}(?:\([^()\r\n]{0,48}\))?[`"']?\s*(?:函数|方法|function|method)?$/i.test(subject) ||
    /^(?:该|这个|其中的?)?(?:函数|方法)$/.test(subject);
}

function editObject(list: string) {
  // A named member can precede its file ("fix the parser in src/x.ts").
  // Don't cross another predicate or an input cue such as "using".
  return list.replace(/^(?:(?:相邻|隔壁|旁边|对应|相关|配套|现有|已有)的?\s*)?(?:(?:数据|代码|配置|测试|源)文件|配置|文档|表格|文件|源码|脚本|模块)?(?:[\s:：]+|(?=[\x60"'“「《]))/,"")
    .replace(/^(?:only )?(?:the )?(?:(?:adjacent|neighboring|neighbouring|corresponding|related|existing) )?(?:(?:module|source|test|config) )?(?:file )?(?:[\x60"']?[a-z_][\w-]*[\x60"']?(?: field| key)? (?:in|of) )?/i,"");
}

// The owner has to say *which* file supplies a value or rule, and which
// files receive the edit. A list can have a leading determiner and a label,
// but a trailing alternative is never a list of editing destinations.
function names(text:string) {
  const files=takePaths(text.trimStart().replace(/^(?:(?:(?:both|all|each)(?:\s+of)?|only|exactly|the|these|those|two|three|four|five|six|[2-9]|target|existing|following|local|project|source)\s+){0,6}(?:(?:files?(?:\s+in place)?|in place)(?:\s*[:：]\s*|\s+))?/i,""),false);
  return /^\s*(?:or|instead of)\b/i.test(files.tail) ? {...files,paths:[]} : files;
}

// Descriptions may precede a source ("the rates in ...") or a target
// ("only the second paragraph of ..."). Stop at another action or path.
function memberFiles(text:string, role:"source"|"target") {
  const direct=names(text);
  if (direct.paths.length) return direct;
  const prefix=text.match(/^(?:(?:[a-z0-9_-]+|[\x60"'][^\x60"']{1,48}[\x60"'])\s+){1,8}?(of|in|from|by)\s+/i);
  if (!prefix || (role==="target" && /^(?:from|by)$/i.test(prefix[1]!)) ||
      /@file|\b(?:and|or|if|unless|not|instead|except|to|using|read|edit|update|modify|replace)\b/i.test(fileInstructionText(prefix[0]))) return direct;
  return names(text.slice(prefix[0].length));
}

// A receiver can be a list of members ("the title in a, the body in b")
// as well as a list of paths. Only consume another member when a genuine
// list separator immediately follows the previous path.
function receivers(text:string, repeatTo=false) {
  let files=memberFiles(text,"target");
  const paths=[...files.paths];
  while (paths.length && files.tail!==files.rest && files.tail) {
    const next=memberFiles(repeatTo ? files.tail.replace(/^to\s+/i,"") : files.tail,"target");
    if (!next.paths.length || next.tail.length>=files.tail.length) break;
    paths.push(...next.paths);
    files=next;
  }
  return {...files,paths};
}

// "Make <files> match <basis>" and "bring <files> into line with
// <basis>" put the desired state after the destination. Retain every
// named source for review. Never choose among them for a singular pronoun.
function alignFiles(command:string, inputs:Set<string>, prior?:string) {
  const files=receivers(command.replace(/^(?:only\s+)?(?:make|bring)\s+/i,""));
  if (!files.paths.length) return;
  const state=files.rest.trim().match(/^(?:(?:in|into)\s+(?:line|sync|agreement|alignment|compliance)|consistent|agree|match|reflect|conform)(?:\s+(?:(?:with|to)\s+)?(.+))?$/i);
  if (!state) return;
  const basis=state[1] ?? "";
  const source=memberFiles(basis,"source");
  if (source.paths.length) return {targets:files.paths,sources:source.paths};
  if (!inputs.size || /@file|\b(?:instead|except|excluding|unless)\b/i.test(fileInstructionText(basis))) return;
  if (/\b(?:it|its|that|this)\b/i.test(basis) && inputs.size>1 && !prior) return;
  return {targets:files.paths,sources:[...inputs]};
}

function syncTargets(message:string, inputs:Set<string>, outputs:Set<string>) {
  let directed=false;
  for (const {text} of fileClauses(message,"steps")) {
    if (!fileInstructionText(text).includes("同步")) continue;
    const match=text.match(/(?:^|[，,]|为准|(?:依据|根据|对照|按)\s*[^，,。；;\n]{1,80}\s+)\s*(?:请|再|然后|只|仅|并|同时)*(?:(?:将|把)[^，,。；;\n]{0,40}?)?同步(?:[^，,。；;\n]{0,20}?(?:到|至)|(?=\s))\s*(.+)$/);
    if (!match || NEGATIVE.test(text.slice(0,match.index)) || /[?？]|如果|(?:示|样)例|建议|如何|怎么|不要|不许|请勿|不得|禁止|别同步/.test(text)) continue;
    const target=takePaths(match[1]!,false);
    if (!target.paths.length || /^\s*(?:或|任选|之一)/.test(target.tail)) continue;
    const source=text.slice(0,text.length-match[1]!.length).match(/同步\s+(.+?)\s*(?:到|至)\s*$/)?.[1];
    if (source) for (const path of takePaths(source,false).paths) inputs.add(path);
    for(const path of target.paths) outputs.add(path);
    directed=true;
  }
  return directed;
}

// A scoped edit may put the verb on either side of the path. Require a
// literal receiver in that clause. A condition on making the edit is for
// the owner to assess, never an invitation to edit the materials checked.
function scopedEdits(message:string, outputs:Set<string>) {
  let directed=false;
  for (const {text} of fileClauses(message,"local")) {
    const clause=text.trim().replace(/^(?:请你?|帮我|再|然后|并且?|直接)+/,"");
    if (/[?？]|(?:不要|别|不能|不得|不许|禁止|不改|不动|不应|无需|不必|不用|示例|例如|建议|是否|如何|怎么|或者|任选|之一)/.test(fileInstructionText(clause))) continue;
    const edit=clause.match(/^(?:仅|只)(?:允许|需|能)?(?:修改|更新|编辑|改)\s*(.+)$/);
    const location=clause.match(/^(?:(?:仅|只)?在|(?:(?:核对|检查|确认).{1,64}后|若[^。；，,]{1,32}?)?(?:就|再|请)?(?:把|将))\s*(.+)$/);
    if (!edit && !location) continue;
    const {paths,rest}=takePaths((edit ?? location)![1]!,false);
    if (!paths.length || /^\s*或/.test(rest)) continue;
    const detail=fileInstructionText(rest).trim();
    if (location && !/^(?:(?:里|中|内|的|需要|必须|应当)[^@。；]{0,64})?(?:改到位|修改到位|改好|修正好|调整到位)$/.test(detail) &&
        !(/^(?:仅|只)在/.test(clause) && /^(?:里|中|内|的)[^@。；]{0,40}(?:改|修改|更新|编辑|替换)/.test(detail))) continue;
    if (edit && detail && !/^(?:中|的|里|内|第)/.test(detail)) continue;
    for (const path of paths) outputs.add(path);
    directed=true;
  }
  return directed;
}

// A later instruction about how to edit a named receiver can abbreviate
// that path. A unique basename in a method description neither introduces
// a root file nor creates another permissible target. Sources, alternatives
// and independently named edit actions must still be accounted for.
function receiverMatches(before:string, path:string, inputs:Set<string>, outputs:Set<string>) {
  if (path.includes("/") || !outputs.size || !/^(?:please\s+)?use\s+.+\s+in\s*$/i.test(before)) return 0;
  const syntax=fileInstructionText(before);
  if (/@file|\b(?:instead|except|or|from|read|edit|modify|create|write|patch|replace|update|source|root)\b/i.test(syntax)) return 0;
  const matches=[...new Set([...inputs,...outputs])].filter(p=>p===path || p.endsWith("/"+path));
  return matches.some(p=>p!==path && outputs.has(p)) ? matches.length : 0;
}

// Separate the source of a rule from the receiver of an edit. An English
// imperative can put the receiver first or after the material to replace.
// Only top-level commands with exact paths qualify, always for human review.
function directedEdits(message:string, inputs:Set<string>, outputs:Set<string>) {
  let edited=message.includes("同步") && syncTargets(message,inputs,outputs);
  if (/(?:只|仅|到位|改好|修正好)/.test(message) && scopedEdits(message,outputs)) edited=true;
  let previous:string|undefined;
  let group:string[]=[];
  for(const {text} of fileClauses(message,"steps")){
    let command=text.trim().replace(/^(?:(?:please|first|then|next|and),?\s+|only\s+(?=apply\b|bring\b)|请|然后|接着|再)+/i,"");
    let prior=previous;
    const priorGroup=group;
    previous=undefined;
    group=[];
    if (/[?？]|\b(?:example|sample|if|unless|not|never|without|don['’]t|how|why|should|would|could|explain|suggest|or|either)\b/i.test(fileInstructionText(command))) continue;
    const read=command.match(/^(?:(?:read|open|inspect|consult|based on|according to|use|using|with)\s+|(?:先)?(?:读取|阅读|查阅|查找|查)\s*)(.+)$/i);
    if (read){
      const source=memberFiles(read[1]!,"source");
      if (source.paths.length===1 && receiverMatches(command.slice(0,command.lastIndexOf(source.paths[0]!)).replace(/[\x60"']$/,""),
          source.paths[0]!,inputs,outputs)) continue;
      for (const path of source.paths) inputs.add(path);
      if(source.paths.length===1 && !source.tail.trim()) previous=source.paths[0];
      if(source.paths.length>1 && !source.tail.trim()) group=source.paths;
      const then=source.rest.match(/^(?:\s+as\s+(?:the\s+)?(?:source of truth|authority)|\s+first)?(?:\s*[,，]\s*(?:then\s+)?|\s+(?:to|and)\s+)((?:apply|bring|replace|make|edit|revise|update|change|align|sync(?:hroni[sz]e)?)\s+.+)$/i);
      if (source.paths.length===1 && then) {
        prior=source.paths[0]!;
        inputs.add(prior);
        command=then[1]!;
      }
    }
    const syntax=fileInstructionText(command);
    // The rule document may be named in a preceding declaration.
    const declaring=/^(?:use|treat|read|take)\s+/i;
    const declared=names(command.replace(declaring,""));
    if (declared.paths.length===1 && /^\s+(?:as|is|contains?|defines?|provides?)\s+(?:the\s+)?(?:source of truth|authoritative\b|(?:effective\s+)?(?:rules?|instructions?|requirements?|guidelines?|policy)\b)/i.test(declared.tail))
      inputs.add(declared.paths[0]!);
    let targets:string[]=[];
    let sources:string[]=[];
    const location=command.match(/^(?:only\s+)?(?:in|inside|within)\s+(.+)$/i);
    if (location) {
      const files=memberFiles(location[1]!,"target");
      const action=fileInstructionText(files.tail).trimStart();
      if (/^(?:only\b\s*)?[,，:：]?\s*(?:(?:under|in|on|within)\s+[^,，;.@]{1,40}(?:@value[^,，;.@]{0,20})?[,，]\s*)?(?:only\s+)?(?:edit|update|revise|adjust|modify|change|align|sync(?:hroni[sz]e)?|apply|replace)\s+/i.test(action) &&
          (!/\breplace\b/i.test(action) || /\b(?:with|by)\b/i.test(action))) targets=files.paths;
    }
    const implementation = command.match(/^(?:implement|apply|follow)\s+(.+?)\s+by\s+(?:editing|updating|modifying|patching|revising)\s+(.+)$/i);
    if (implementation) {
      const basis = memberFiles(implementation[1]!, "source");
      const files = receivers(implementation[2]!);
      if (!basis.paths.length || basis.tail.trim() || files.tail.trim()) continue;
      sources = basis.paths;
      targets = files.paths;
    } else if (/^apply\s/i.test(command)) {
      const apply=command.match(/^apply\s+(.+?)\s+(?:only\s+)?to\s+(.+)$/i);
      if(!apply) continue;
      const rule=memberFiles(apply[1]!,"source");
      if (rule.paths.length && !rule.tail.trim()) sources=rule.paths;
      else if (/^[a-z][\w -]{0,96}$/i.test(apply[1]!) &&
          /\b(?:rules?|instructions?|changes?|edits?|requirements?|guidelines?|policy|it|them)\b/i.test(apply[1]!))
        sources=prior?[prior]:inputs.size===1?[...inputs]:[];
      if (sources.length) targets=receivers(apply[2]!,true).paths;
    } else if (/^(?:only\s+)?(?:make|bring)\s+/i.test(command)) {
      const edits=command.match(/^(?:only\s+)?make\s+(?:[\w-]+\s+){0,6}(?:edits?|changes?|revisions?|corrections?)\s+(?:in place\s+)?(?:only\s+)?(?:to|in|across)\s+(.+)$/i);
      if (edits) targets=receivers(edits[1]!).paths;
      else {
        const alignment=alignFiles(command,inputs,prior);
        if (alignment) ({targets,sources}=alignment);
      }
    } else if (/^(?:only\s+)?(?:edit|modify|change|revise|patch|update|align|sync(?:hroni[sz]e)?)\s+/i.test(command)) {
      const object=command.replace(/^(?:only\s+)?\w+\s+/i,"");
      const files=receivers(object);
      // Preserve the ordinary path, scalar and open project rules for a
      // simple "edit x". Fully scoped instructions are reviewable diffs.
      if (/^(?:only|both|these|all|each|the following)\b/i.test(object) || /^only\b/i.test(command) ||
          /^(?:align|sync(?:hroni[sz]e)?)\b/i.test(command) || !PATH.test(editObject(object))) {
        const from=files.rest.match(/^\s+(?:with|using|from|according to|based on)\s+(.+)$/i);
        if (from) sources=memberFiles(from[1]!,"source").paths;
        targets=files.paths;
        if (!targets.length && priorGroup.length && !syntax.includes("@file")) {
          const plural=object.match(/^(both|all|each|these|those)\s+(?:of\s+)?(?:the\s+)?(?:files?|them)\b/i);
          if (plural && (plural[1]!.toLowerCase()!=="both" || priorGroup.length===2)) targets=priorGroup;
        }
      }
    } else if (/\breplace\b.+\b(?:with|by)\b/i.test(syntax)){
      if (!targets.length && /^(?:only\s+)?replace\s/i.test(command)){
        const where=command.match(/\s+(?:only\s+)?(?:in|inside|within)\s+(.+)$/i);
        if (where && /\b(?:in|inside|within)\s+[^.;\n]{0,80}@file/i.test(syntax)) targets=memberFiles(where[1]!,"target").paths;
      }
      if (!targets.length && prior && !syntax.includes("@file") &&
          /^(?:(?:only\s+)?(?:in|on|within)\s+(?:the\s+)?(?:(?:same|that|this)\s+file|(?:(?:first|last|second|third|\d+\w*)\s+)?(?:row|line|section|paragraph|heading|header|column|introduction)(?:\s+(?:(?:called|named)\s+)?(?:\d+|@value))?)\s*(?:only)?\s*[,，:：]?\s*)?(?:only\s+)?replace\s/i.test(syntax)) {
        targets=[prior];
      }
      if(!targets.length && priorGroup.length && !syntax.includes("@file")) {
        // A plural receiver must be explicit. A singular "it" or a bare
        // replacement cannot select among several input files.
        const plural=syntax.match(/^(?:only\s+)?(?:in|within)\s+(each|both|all|these)\s+(?:of\s+)?(?:the\s+)?(?:files?|them)\s*(?:only)?\s*[,，:]?\s*(?:only\s+)?replace\s/i) ??
          syntax.match(/^(?:only\s+)?replace\b.+\b(?:in|within)\s+(each|both|all|these)\s+(?:of\s+)?(?:the\s+)?(?:files?|them)\b/i);
        if (plural && (plural[1]!.toLowerCase()!=="both" || priorGroup.length===2)) targets=priorGroup;
      }
    }
    if (!targets.length || sources.some(path=>targets.includes(path))) continue;
    for (const path of sources) inputs.add(path);
    for (const path of targets) outputs.add(path);
    edited=true;
  }
  return edited;
}

// An explicit action and destination resolve the otherwise ambiguous
// "rules in X". Both the guard and the path inventory use this same test.
export function rootPlacement(syntax:string) {
  return /(?:^|[.,;。\n]\s*|\b(?:and|then)\s+)(?:(?:please|first|then|finally|next|now|only|just)\s+){0,3}(?:put|place|store)\s+[^.;?!。\n]{1,240}\s+(?:in|into|to)\s+@file\s+(?:in|at)\s+(?:the\s+)?(?:workspace\s+)?root(?:\s+(?:directory|folder))?(?=\s*(?:[.,;!。\n]|$))/i.test(syntax);
}

// A verb-led scan alone cannot prove that it saw every file. Inventory
// standalone literal names independently. This pass can account for a
// location ("placed in the root"), a labelled continuation or an input,
// but must keep an undecidable reference out of an exclusive target list.
function accountForNames(message:string, quotes:RegExpMatchArray[], inputs:Set<string>, outputs:Set<string>,
    creations:Set<string>, relativeFolder:boolean, minimum:number) {
  const unresolved = new Set<string>();
  const transform = /(?:拆|划|分|变|转|整理)(?:分)?(?:成|为)|\b(?:split|convert|transform)\b/i;
  // Numbered labels belong to an output list only *after* a production
  // instruction. Later deliverables can't retroactively turn a starting
  // document, an input assignment or an arbitrary colon into a destination.
  const production = [...message.matchAll(ACTION),...message.matchAll(/(?:做|写|整理|拟|制作|编制|准备)(?=\s*[一二两三四五六七八九十\d]+(?:份|个|张|篇))/g)]
    .filter(m => m[3] || m.length===1).sort((a,b)=>a.index-b.index).find(m =>
    !NEGATIVE.test(message.slice(0,m.index).replace(/(?<!部)分别/g,"")) &&
    !quotes.some(q=>q.index!<m.index && m.index<q.index!+q[0].length));
  // A list label is a boundary even when Chinese text contains no spaces.
  if (production && !relativeFolder) {
    for (const match of message.matchAll(/[，,。；;\n]\s*(?:(?:目标|输出|交付|结果)?文件名(?:称)?(?:分别)?(?:为|是|叫|[:：])|分别(?:为|是|叫作?|命名为)|第[一二三四五六七八九十\d]+份(?:是|为|叫|[:：]))\s*[:：]?\s*/g)) {
      if (match.index<production.index || quotes.some(q=>q.index!<match.index && match.index<q.index!+q[0].length)) continue;
      const {paths,tail}=takePaths(message.slice(match.index+match[0].length),false);
      if (/^\s*(?:或|任选|之一|\bor\b)/i.test(tail)) continue;
      for (const path of paths) if(!inputs.has(path)) {outputs.add(path); creations.add(path);}
    }
  }
  for (const marker of message.matchAll(/(?:^|[\s=→>，、,;；。:：（(]|(?=[\x60"'“「《]))/g)) {
    const index=marker.index+marker[0].length;
    const found=PATH.exec(message.slice(index));
    if (!found || quotes.some(q=>q.index!<index && index<q.index!+q[0].length)) continue;
    const path=found[1]!.replaceAll("\\","/");
    if (outputs.has(path) || inputs.has(path) || !checkRelativePathSafety(path).allowed || redactText(path)!==path) continue;
    // Avoid reinterpreting joined Chinese verbs (创建x.md) as filenames.
    if ([...inputs,...outputs].some(known=>path.endsWith(known) && /^[\p{Script=Han}]+$/u.test(path.slice(0,-known.length)))) continue;
    const prefix=message.slice(0,index);
    const left=prefix.split(/[，,。！？!?；;\n]|\.(?=\s)/).at(-1)!.trim();
    const right=message.slice(index+found[0].length).split(/[，,。！？!?；;\n]/,1)[0]!.trim();
    const prior=prefix.split(/[。；;\n]|\.(?=\s)/).at(-1)!.trim();
    const matches=receiverMatches(prior,path,inputs,outputs);
    if (matches) {
      if (matches!==1) unresolved.add(path);
      continue;
    }
    if (NEGATIVE.test(left.replace(/(?<!部)分别/g,"")) ||
        /(?:正文|台词|示例|例如|引文|样例|示范|example|content|containing)\s*(?:为|是|写|如下|[：:]|is\b)?[^。！？\n]*$/i.test(left) ||
        /^\s*(?:或|任选|之一|\bor\b)/i.test(right)) continue;
    const parallel = (production !== undefined && production.index < index) || transform.test(prefix);
    const assignment = /(?:是|为|在|[:：=]|\bis)\s*[:：]?$/i.test(left);
    const root=/^(?:in|at)\s+/i.test(right) &&
      rootPlacement(fileInstructionText(prior)+" @file "+right.split(/\.(?=\s)/,1)[0]);
    const source = /(?:输入|来源|参考|依据|读取|已有|原始|源|原表|模板|使用|来自|根据|从|由|用|起点|入口|起始|开头|第一(?:封|条)|最早|\b(?:start(?:ing)?|entry|initial|earliest|input|source|template|existing|from|using))\s*(?:表格|文件|资料|记录|数据|文档|信|(?:point|file|record|document|letter))?\s*(?:是|为|在|位于|is|at)?\s*[:：=]?$/i.test(left) ||
      (!parallel && !root && /\b(?:requirements?|specifications?|specs?|rules?|instructions?|guidelines?)\s+in$/i.test(left));
    if (/^(?:拆分|转换|变成|作为(?:输入|原表|模板|起点)|为准)|^(?:中|里)的/.test(right) ||
        source || (!parallel && /\bfirst (?:file|letter|record|document)\b/i.test(left)) || (!parallel && assignment && production && !/(?:交付|结果|输出|产物|目标|\b(?:output|target|deliverable))/.test(left)) ||
        (/(?:把|将|从)\s*$/.test(left) && transform.test(right))) {
      inputs.add(path);
      continue;
    }
    const located = root || /(?:放|存|写|保存|输出|导出)(?:在|到|入|至|进|为)(?:工作区)?(?:根目录[里下中内]?的?)?\s*[:：]?$|\b(?:(?<!in )place|put|store|output|write|save)\b.{0,28}\b(?:root|as|to|in|into)$/i.test(left);
    const additional = /(?:^|(?:再|另|还|并|同时|最后|然后|随后|根目录)[^，。；;\n]{0,20})(?:新增|增加|添加|加|多做|补|另建|新建)(?:一[份个张篇])?(?:[\p{Script=Han}]{0,10})?\s*[:：]?$|\b(?:also|then|additionally)\s+(?:add|produce|make|include)\b[^.]{0,24}$/iu.test(left);
    const labelled = /(?:第[一二三四五六七八九十\d]+|另[一1]|每)[份个项张](?:为|是|叫|名为)?\s*[:：]?$|(?:其他|其它|余下|另外的?)(?:文件|产物|交付物|输出|报告|表格)(?:还有|为|是)?$|(?:→|=>|->)$|\b(?:first|second|third|fourth|another|next) (?:file|report|output)\b/i.test(left) ||
      /^(?:(?:最终|目标|输出|交付|结果|两份|这两份)?(?:文件名(?:称)?|文件|交付物|产物|输出)(?:分别)?(?:为|是|叫|命名为)|分别(?:为|是|命名为|叫作?)|(?:文件名|交付物|目标文件|输出文件|结果文件)\s*[:：])\s*[:：]?$/.test(left) ||
      ((minimum > 1 || creations.size > 0) && /(?:输出|结果|产物|交付物|文件名|\b(?:output|deliverable|filename))\s*[:：=]$/i.test(left));
    if ((located || additional || (parallel && labelled)) && !(relativeFolder && !path.includes("/"))) {
      for (const item of takePaths(message.slice(index),false).paths) {
        if (inputs.has(item) || (relativeFolder && !item.includes("/"))) continue;
        outputs.add(item);
        creations.add(item);
      }
    } else unresolved.add(path);
  }
  return new Set([...unresolved].filter(path=>!inputs.has(path) && !outputs.has(path)));
}

const COUNTS: Record<string,number> = {
  两:2, 二:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9, 十:10,
  both:2, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10,
};

// A production instruction can head a later list. A number alone is
// only a minimum for progress. File roles still require explicit names.
export function outputList(message:string) {
  const match=message.match(/(?:创建|新建|生成|输出|导出|交付|制作|做|拆分?成|分成|整理成|整理|(?<=^|[\s，,。请])出)\s*([二两三四五六七八九十几]|[2-9]|10)\s*(?:份|个|张)\s*(?:新(?:的)?|不同的?|独立的?)?\s*(?:(csv|tsv|json|xlsx|docx|pptx|txt|md)\b|成品|交付物|文件|文档|附件|报告)/i);
  if(!match || NEGATIVE.test(message.slice(0,match.index).replace(/(?<!部)分别/g,""))) return;
  // Require an explicit destination for 出 and reject verbs such as 列出.
  if (match[0].startsWith("出")) {
    const lead = fileInstructionText(message.slice(0,match.index)).trim();
    if (!/^(?:请|帮我)?(?:(?:根据|依据|按照|参考|参照|对照|用|基于)\s*@file(?:\s*(?:和|与|、|及|以及)\s*@file)*\s*[，,]?)?$/.test(lead) ||
        !/^\s*(?:放|存|写)?(?:到|至|在)(?:当前)?(?:工作区的?)?根目录[里中下内]?\s*(?:[，,。；;：:\n]|$)/.test(
          message.slice(match.index!+match[0].length))) return;
  }
  const exact=match[1]!=="几";
  const count=exact ? COUNTS[match[1]!] ?? Number(match[1]) : 2;
  return {index:match.index!,end:match.index!+match[0].length,count,exact,ext:match[2] && "."+match[2].toLowerCase()};
}

function listedOutputs(message:string,quotes:RegExpMatchArray[],inputs:Set<string>) {
  const list=outputList(message);
  if(!list || quotes.some(q=>q.index!<list.index && list.index<q.index!+q[0].length)) return;
  const paths=new Set<string>();
  const format=/^(?:Word|Excel|PowerPoint|pptx?|docx|xlsx|csv|tsv|json|Markdown|文本|表格|工作簿|幻灯片|演示文稿|文档)(?:\s*(?:文件|文档|表格|报告|工作簿|幻灯片|演示文稿))?(?:叫|名为|命名为|(?=$|[\s"'“「《\x60（）()]))/i;
  let labelled=false;
  let joined:string[]=[];
  for(const {text,separator} of fileClauses(message.slice(list.end),"items")){
    const item=text.trim();
    const audience=item.match(/^(?:给|供|面向|为)[\p{L}\p{N}_-]{1,24}的\s+/u)?.[0];
    if (audience && /来源|输入|参考|模板|依据|原件|已有|示例|读取|不要|禁止|只读/.test(audience)) return;
    const prefix=audience ?? item.match(/^(?:分别(?:为|是|叫|命名为|生成|制作)?|(?:第[一二三四五六七八九十\d]+|另?一)[份个张](?:是|为|叫|名为)?)\s*/)?.[0];
    const value=item.slice(prefix?.length ?? 0);
    const type=value.match(format)?.[0];
    const candidate=takePaths(value.slice(type?.length ?? 0).trim(),false);
    const declared:boolean=!!prefix || labelled || !!type;
    labelled=declared && /[，、,:：和与及]/.test(separator);
    const previous=joined;
    joined=[];
    if(!candidate.paths.length || /^\s*(?:或|任选|之一|\bor\b)/i.test(candidate.rest)) continue;
    const detail=candidate.rest.trim().replace(/^(?:是|为|作为|[（(])\s*/,"");
    if(!declared && !format.test(detail) && !/[:：]/.test(separator) &&
        !/^(?:中|里|内)?\s*(?:分别|各自|仅|只|负责|用于|用来|需要|应|要|请){0,3}\s*(?:写|放|留|存|装|收录|保存|保留|记录|列|包含|汇总|填|输出|导出)/.test(detail)) {
      if(!detail && /[和与及、]/.test(separator)) joined=[...previous,...candidate.paths];
      continue;
    }
    if (/(?:输入|依据|来源|模板|原件|原表|示例|样例|读取|不改|不动|不要|不得|仅供|只读)/.test(detail)) return;
    for(const path of [...previous,...candidate.paths]) {
      if(inputs.has(path) || (list.ext && !path.toLowerCase().endsWith(list.ext))) return;
      paths.add(path);
    }
  }
  if(list.exact ? paths.size===list.count : paths.size>=list.count) return paths;
}

// A quantity can only postpone completion. It never chooses a path, starts
// an operation or converts an approval for one file into a batch approval.
function requestedFiles(message: string) {
  // A plural noun inside a literal name (notes.md, reports/draft.md)
  // never tells us how many deliverables the owner requested.
  const plain = fileInstructionText(message.slice(0,4000)).replaceAll("@value"," ");
  const count = plain.match(/(?:创建|新建|生成|写入|导出|交付|制作|修改|更新|编辑|修订|保存|输出)(?:出|共|这|以下|下列|至少|\s){0,5}(\d{1,2}|[二两三四五六七八九十])\s*(?:个|份|张|篇)\s*(?:独立的?|分开的?|不同的?|新|文本|配置|数据|代码|源|工作区|Markdown\s*|JSON\s*|Word\s*|Excel\s*){0,3}(?:文件|文档|表格|报表|报告|摘要|清单|笔记|交付物|工作簿|演示文稿)/i) ??
    plain.match(/\b(?:create|write|make|save|export|deliver|generate|modify|update|edit|patch)\s+(?:(?:the|at least|these|following|all)\s+){0,3}(\d{1,2}|both|two|three|four|five|six|seven|eight|nine|ten)\s+(?:(?:separate|individual|distinct|new|text|configuration|config|source|markdown|json|word|excel)\s+){0,3}(?:files|documents|reports|notes|workbooks|spreadsheets|deliverables)\b/i);
  const n = count && !NEGATIVE.test(plain.slice(0,count.index).replace(/(?<!部)分别/g,"")) ? count[1]?.toLowerCase() : undefined;
  const plural = /(?:新建|创建|写入|生成|交付|导出|更新|修改|编辑)\s*(?:多份|多个|若干份?|几份|几个)(?:独立的?|分开的?|不同的?)?(?:文件|文档|报告|表格|报表|笔记|交付物)|\b(?:create|write|generate|modify|edit|update)\s+(?:(?:separate|new|multiple|several|individual|distinct|text|markdown|json)\s+){0,3}(?:files|reports|documents|notes)\b/i.test(plain);
  const split = plain.match(/(?:拆分|划分|分|变|转|整理)(?:成|为)\s*(\d{1,2}|[二两三四五六七八九十])\s*份(?:表|报告|文件|文档|清单|数据)/);
  const number = n || (split && !NEGATIVE.test(plain.slice(0,split.index)) ? split[1] : undefined);
  const minimum = number ? COUNTS[number] ?? Number(number) : outputList(plain)?.count ?? (plural ? 2 : 0);
  const open = !n && (plural ||
    /(?:分别|逐一|各自|每个|每份|每项|逐个|各一份)[^，。；;\n]{0,12}(?:新建|创建|写入|生成|交付|导出|修改|编辑|更新)|(?:再建|另建|另存)|\b(?:for each|one per|each (?:file|report|document)|then (?:create|write|edit|modify|update))\b/i.test(plain));
  const followUp = /(?:然后|之后|再|最后|并|同时)\s*(?:解释|总结|汇总|列出|再?核对|回读|汇报)|\b(?:then|and) (?:report|explain|list|summari[sz]e|read back|verify)\b/i.test(plain);
  const measured = /数量|数值|原值|旧值|总数|件数|库存|总量|金额|总额|合计|单价|价格|重量|体积|\b(?:qty|quantit(?:y|ies)|values?|counts?|stock|inventory|amounts?|totals?|units?|prices?|costs?|weight|volume)\b/i;
  const comparison = /前(?:和|与|及|、|\s*\/\s*)?后|(?:改|修改|调整|更新|变更)前.{0,48}(?:改|修改|调整|更新|变更)后|(?:原(?:始|来)?|旧)(?:数量|金额|值|库存|总数|数值|总额).{0,48}(?:新|现|调整后|修改后)|\b(?:before\b.{0,32}\bafter|(?:original|old|previous)\b.{0,48}\b(?:new|updated|current))\b/i;
  const compareEdits = measured.test(plain.replace(/[_-]/g," ")) && comparison.test(plain.replace(/[_-]/g," "));
  return {minimum, open, followUp, compareEdits};
}

// An adjacent file can inherit the root only from an immediately preceding
// creation with one literal root destination. A folder in an earlier
// reading instruction cannot relocate that pair. Any intervening object,
// alternative location or further relative destination stays unresolved.
function rootSiblings(message:string) {
  const sentences=fileClauses(message);
  const relative=/\b(?:same (?:folder|directory)|alongside|next to|beside)\b/i;
  let previous:string|undefined;
  let pair:Set<string>|undefined;
  for (const {text} of sentences) {
    const command=text.trim().replace(/^(?:(?:please|then|next|also),?\s+)+/i,"");
    const root=command.match(/^(?:in|at)\s+(?:the\s+)?(?:workspace\s+)?root(?:\s+(?:directory|folder))?\s*,?\s*(?:create|write|save|generate)\s+(.+)$/i);
    const next=command.match(/^(?:create|write|save|generate)\s+(.+)$/i);
    const {paths,rest}=takePaths((root ?? next)?.[1] ?? "",false);
    const name=paths.length===1 && !paths[0]!.includes("/") && !/@file|\b(?:or|instead|except|unless)\b/i.test(fileInstructionText(rest))
      ? paths[0] : undefined;
    if (previous && name && next && /^(?:alongside|next to|beside)\s+(?:it|that file)\s*(?:,|$)/i.test(rest.trim())) {
      if (pair || previous===name || relative.test(rest.trim().replace(/^(?:alongside|next to|beside)\s+/i,""))) return;
      pair=new Set([previous,name]);
    } else if (relative.test(command) && !/^(?:read|follow|trace|inspect)\s+/i.test(command)) return;
    previous=root ? name : undefined;
  }
  return pair;
}

// A file receipt cannot prove completion of multiple edits to that file.
// Only request another review after approval. A single diff can satisfy
// all of them; never require a second write or reuse an earlier approval.
function severalEdits(message:string) {
  const syntax=fileInstructionText(message);
  if (/(?:两|二|三|四|五|六|七|八|九|十|多|[2-9]|\d{2})\s*(?:个)?(?:处|地方|位置|字段|段落|章节|改动|修改)|\b(?:both|two|three|four|five|several|multiple|[2-9]|\d{2})\s+(?:edits|changes|replacements|places|locations|sections|fields|paragraphs)\b/i.test(syntax)) return true;
  return [...syntax.matchAll(/(?:替换|改|更新|调整|设)(?:为|成)|\b(?:replace|change|set)\s+/gi)].length>1;
}

// In a conditional review the source, not the number of destination files,
// determines how many edits may be needed. A literal single replacement
// remains complete on confirmation. This flag never authorizes another edit.
function conditionalReview(message:string, external:boolean) {
  const syntax=fileInstructionText(message);
  if (!external && !/核对|核实|查阅|检查|对照|确认|\b(?:check|verify|consult|review)\b/i.test(syntax)) return false;
  if (!/若|如果|条件|批准|签批|审批|获批|生效|\b(?:if|when|approval|approved|authorized|conditions?|effective)\b/i.test(syntax)) return false;
  return !/(?:替换|改|更新|调整|设)(?:为|成)|(?:只|仅)(?:改|修改|调整|更新)[^，。；;\n]{0,30}一(?:行|处|项|个字段)|\breplace\b[^.;\n]*\bwith\b|\b(?:change|set)\b[^.;\n]*\bto\b/i.test(syntax);
}

export function literalTargets(message: string, plan: Plan) {
  const inputs = new Set<string>();
  const outputs = new Set<string>();
  const creations = new Set<string>();
  let sameFileEdit = false;
  const {minimum,open,followUp,compareEdits} = requestedFiles(message);
  let relativeFolder = /同(?:一|级)?(?:个)?(?:目录|文件夹)|同级|旁边|\b(?:same (?:folder|directory)|alongside|next to|beside)\b/i.test(message);
  // Restrict additional files only for self-contained, unambiguous creation
  // requests. An engineering task may legitimately require other modules.
  let exclusive = plan.change && !plan.engineering &&
    !/备份|副本|另外|顺便|各一|多份|另存|追加|同时还|以外|其他|其它|\b(?:copy|backup|append|other|additional)\b/i.test(message);
  if (message.length > 4000 || /https?:\/\/|[\x60]{3}/i.test(message)) {
    return { inputs, outputs, creations, sameFileEdit, directed:false, compareEdits:false, unresolved:new Set<string>(), relativeFolder, rootedPair:false, minimum, reviewAfterApproval: true, reviewEdits:false, exclusive:false };
  }
  const siblings=plan.change && relativeFolder ? rootSiblings(message) : undefined;
  const directed=plan.change && directedEdits(message,inputs,outputs);
  const receivers=directed ? new Set(outputs) : undefined;
  if (directed) exclusive=false;
  const quotes = [...message.matchAll(/“[^”]*”|「[^」]*」|《[^》]*》|"[^"]*"|\x60[^\x60]*\x60|(?<!\w)'[^']*'(?!\w)/g)];
  const filenames = [...message.matchAll(/[\w.\\/-]+\.[a-z0-9]{1,12}(?![\w-])/gi)];
  // A direct path list can also precede a standalone "edit in place".
  // Only a whole imperative clause qualifies. Examples and indirect location
  // descriptions cannot bind additional paths.
  if (plan.change) for (const clause of message.matchAll(/(?:^|[。；;\n])([^。；;\n]+)/g)) {
    if (quotes.some(q => q.index < clause.index && clause.index < q.index + q[0].length)) continue;
    const text = clause[1]!.trim().replace(/^(?:请|帮我|把|将|对|在|\s)+/, "");
    const {paths, tail} = takePaths(text,false);
    if (/^\s*(?:都|均|分别)?(?:原地|就地)(?:改|修改|编辑|修订|更新)\s*(?=$|[，,])/.test(tail) ||
        (/^\s*(?:请|帮我)?(?:把|将|对|在)/.test(clause[1]!) && /^\s*[的中里][^，,。！？.\n]{1,70}(?:改为|改成|设为|替换为|更新为)/.test(tail))) {
      for (const path of paths) outputs.add(path);
      exclusive = false;
    }
  }
  for (const match of message.matchAll(ACTION)) {
    const input = !!match[1];
    if (!input && !plan.change) continue;
    if (filenames.some(f => f.index <= match.index && match.index < f.index + f[0].length)) continue;
    if (quotes.some(q => q.index < match.index && match.index < q.index + q[0].length)) continue;
    const before = message.slice(0, match.index);
    if (/(?:原文|正文|内容|台词|示例|例如|引文|引用|样例|示范|example|content)\s*(?:为|是|写(?!回)|如下|[：:]|is\b)[^。！？\n]*$/i.test(before)) continue;
    if (NEGATIVE.test(before.replace(/(?<!部)分别/g,""))) {
      if (!input) exclusive = false;
      continue;
    }
    if (!input && !/根目录[里中下内]?\s*$|\broot (?:directory|folder)\s*$/i.test(before) &&
        /(?:目录|文件夹|子目录|\b(?:directory|folder)\b)[里中下内]?\s*$/i.test(before)) {
      exclusive = false;
      relativeFolder = true;
      continue;
    }
    const tailAfterVerb = message.slice(match.index + match[0].length).trimStart();
    const creation = /(?:在|向|往)$/.test(before) && /^(?:新建|创建)$/.test(match[0])
      ? tailAfterVerb.replace(/^的\s*/,"") : tailAfterVerb;
    const object=match[3] ? creation.replace(ROOT,"") : tailAfterVerb;
    // A separated literal already is the object. Do not strip a leading
    // preposition or noun from a name such as 成果.md or 文件清单.md.
    const list = /^\s/.test(message.slice(match.index+match[0].length)) && PATH.test(object) ? object : object
      .replace(/^\s*(?:(?:到|为|成|至|(?:当前)?工作区[中里]?|(?:下列|以下|这)?(?:[一二两三四五六七八九十\d]+[个份])?(?:文件|交付物|结果文件|产物)|[:：])\s*|\b(?:the|these|following|both|two|three|files?|as|to|into)\b(?=\s|[:：])\s*){0,6}/i, "");
    const direct = takePaths(list,input);
    // Support "create a report named x.md" as well as a bare path.
    // A descriptive prefix must end at a real separator, never inside a path.
    let qualified = list;
    if (!direct.paths.length && match[4]) {
      qualified = list.replace(/^(?:已有|现有|原有)?(?:文件|文档|配置文件|脚本)\s*/,"");
    } else if (!direct.paths.length && match[3]) {
      qualified = namedOutput(list) ?? list;
    } else if (!direct.paths.length && match[2]) {
      qualified = editObject(list);
    } else if (!direct.paths.length && input) {
      qualified = list.replace(/^(?:the )?(?:comments?|notes?|instructions?|table|index|directory|list) in\s+/i,"");
    }
    const {paths, tail} = qualified === list ? direct : takePaths(qualified,false);
    if (match[3] && /(?:给|向|往|在)[^，。；;\n]{0,80}\.[a-z0-9]+\s*$/i.test(before) &&
        /^\s*(?:中|里|内)的/.test(tail)) {
      for (const path of paths) inputs.add(path);
      continue;
    }
    if (match[4]) {
      // The object precedes the verb in e.g. 将 a.md 补上一条 or 向 b.md 写回.
      // A generic preposition alone (在 a.md 旁边) is not a write target.
      if (!paths.length || !EDIT_AFTER_OBJECT.test(tail) ||
          /(?:不|别|勿|禁止|不要|无需|不能|禁止|不许)[^，。；;]{0,20}(?:修改|编辑|补|写|改|替换)/.test(tail)) continue;
      exclusive = false;
    }
    if (!paths.length || /^\s*(?:或|任选|之一|等文件|\bor\b)/i.test(tail)) {
      if (!input) exclusive = false;
      continue;
    }
    if (match[2]) exclusive = false;
    if (input && plan.change && paths.length === 1 && editsSameFile(paths[0]!,tail,/^(?:the )?comments? in\s+/i.test(list))) {
      sameFileEdit = true;
      exclusive = false;
      outputs.add(paths[0]!);
    }
    for (const path of paths) {
      // In "change the output in x", output is a member of an existing
      // file. A bare word match must not turn that receiver into a create.
      if (match[3] && receivers?.has(path) && /^output$/i.test(match[0])) continue;
      if (match[3] && relativeFolder && !path.includes("/") && !siblings?.has(path)) {
        exclusive = false;
        continue;
      }
      (input ? inputs : outputs).add(path);
      if (match[3]) creations.add(path);
    }
  }
  const rootedPair=!!siblings && creations.size===siblings.size && [...creations].every(path=>siblings.has(path));
  if (rootedPair) relativeFolder=false;
  if (plan.change && !relativeFolder) {
    for (const path of listedOutputs(message,quotes,inputs) ?? []) {
      outputs.add(path);
      creations.add(path);
    }
  }
  const unresolved = plan.change ? accountForNames(message,quotes,inputs,outputs,creations,relativeFolder,minimum) : new Set<string>();
  if (plan.change && plan.limits) {
    // Reuse the exact positive clauses checked by the file guard. A preceding
    // exclusion must not hide a second required file from the journal.
    outputs.clear();
    creations.clear();
    for (const path of plan.limits.patches) outputs.add(path);
    for (const path of plan.limits.creates) { outputs.add(path); creations.add(path); }
    for (const path of plan.limits.requiredInputs ?? []) { inputs.add(path); unresolved.delete(path); }
    for (const path of outputs) unresolved.delete(path);
  }
  const reviewEdits=(outputs.size===1 && !creations.size && severalEdits(message)) ||
    (outputs.size>creations.size && conditionalReview(message,[...inputs].some(path=>!outputs.has(path))));
  const reviewAfterApproval = followUp || compareEdits || !!unresolved.size || (open && outputs.size < 2) || reviewEdits;
  return { inputs, outputs, creations, sameFileEdit, directed, compareEdits, unresolved, relativeFolder, rootedPair, minimum, reviewAfterApproval, reviewEdits,
    exclusive: exclusive && !unresolved.size && !!outputs.size && outputs.size >= minimum && !(open && outputs.size < 2) };
}

export class WorkTargets {
  readonly goals: ReturnType<typeof literalTargets>;
  private readonly workspace: string | undefined;
  private readonly sources = new Set<string>();
  private readonly blocked = new Set<string>();
  private readonly notFound = new Set<string>();
  constructor(message: string, plan: Plan, workspace: string | undefined) {
    this.workspace = workspace;
    this.goals = literalTargets(message, plan);
  }

  wrongDirectory(path: unknown) {
    if (typeof path !== "string" || !this.goals.outputs.size || this.goals.outputs.has(path) || this.goals.unresolved.has(path)) return false;
    const base = path.replaceAll("\\", "/").split("/").at(-1);
    return [...this.goals.creations].some(target => target.split("/").at(-1) === base);
  }

  note(call: ToolCall, result: ToolResult) {
    if (!this.goals.inputs.size || !this.workspace || call.arguments.workspace_id !== this.workspace ||
        (call.tool_name !== "workspace.read_file" && call.tool_name !== "workspace.aggregate")) return;
    const path = call.arguments.rel_path;
    if (typeof path !== "string") return;
    if (result.status !== "success") {
      const failed = typeof result.content.rel_path === "string" && result.content.rel_path === call.arguments.join_path
        ? result.content.rel_path : path;
      if (result.status === "denied") this.sources.delete(failed);
      this.blocked.add(failed);
      if (result.content.reason_code === "PATH_NOT_FOUND") this.notFound.add(failed);
      else this.notFound.delete(failed);
      return;
    }
    if (result.content.rel_path !== path) return;
    if (call.tool_name === "workspace.read_file" && result.content.workspace_id === this.workspace &&
        typeof result.content.content === "string") this.sources.add(path);
    if (call.tool_name === "workspace.aggregate" && result.content.complete === true && !result.truncated) {
      this.sources.add(path);
      const other = result.content.join_path;
      if (typeof other === "string" && other === call.arguments.join_path) this.sources.add(other);
    }
  }

  gaps(written: ReadonlySet<string>, evidence: ReadonlyMap<string, Evidence>) {
    const missing = [...this.goals.outputs].filter(path => !written.has(path));
    const found = new Set(this.sources);
    for (const item of evidence.values()) {
      if (item.source_type !== "web" && this.workspace && item.locator?.workspace_id === this.workspace &&
          item.locator.path && typeof item.text === "string" && item.text.trim()) found.add(item.locator.path);
    }
    const unread = this.workspace ? [...this.goals.inputs].filter(path => {
      if (found.has(path)) return false;
      // Only a bare input name can be resolved to an unambiguous subdirectory
      // after the original lookup missed. Never apply this to delivery paths.
      return path.includes("/") || !this.notFound.has(path) ||
        [...found].filter(actual => actual.endsWith("/" + path)).length !== 1;
    }) : [];
    const readable = unread.filter(path => !this.blocked.has(path));
    return { missing, unread, readable };
  }
}
