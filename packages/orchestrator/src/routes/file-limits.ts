import { fileClauses, fileInstructionText, isFileEditQuestion, patchRestriction } from "@savalet/router";
import { checkRelativePathSafety } from "@savalet/policy-core";
import { literalTargets, outputList, rootPlacement } from "./work-targets.ts";
import { protection } from "./source-policy.ts";

// An unscoped refusal always wins. A bounded proposal still goes through
// normal policy and approval, even if an input document names its target.
export interface FileLimits {
  kind: "create" | "paths" | "scalar" | "review" | "reference" | "source_review" | "propose_creation";
  creates: ReadonlySet<string>;
  patches: ReadonlySet<string>;
  requiredInputs?: ReadonlySet<string>;
  approvalCheck?: boolean;
  approvalFolder?: string;
  references?: ReadonlySet<string>;
  sourceFilter?: (path:string) => boolean;
  proposedFormat?: "xlsx" | "docx" | "pptx";
  scalar?: { key:string; value:string };
  manual: boolean;
}

function scalarRequest(message:string) {
  // Only an explicit identifier and literal scalar. No model-selected values,
  // key paths, formula evaluation or inferred replacements.
  if (/示例|例如|比如|举例|假如|如果|参考值|原值为|旧值为|\b(?:example|sample|unless|if|previously)\b/i.test(message)) return;
  const command = message.replace(/\s+(?:in|of)\s+[\x60"']?[\w.\\/-]+\.json[\x60"']?\s+(?=to\b)/gi," ");
  const matches = [...command.matchAll(/(?:^|[\s的中里]|(?:修改|改|更新|调整|设置|把|将)|\b(?:set|update|change)\s+)[\x60"']?([a-z_][\w-]{0,63})[\x60"']?\s*(?:字段|键|属性|field|key)?\s*(?:修改为|改为|改成|设置为|设为|更新为|调整为|为|\bto\s+)\s*[\x60"']?(-?[0-9]+(?:\.[0-9]+)?|true|false|null|[a-z_][\w-]{0,62})[\x60"']?(?=$|[，。；;\s,.])/gi)];
  if (matches.length !== 1) return;
  return { key:matches[0]![1]!, value:matches[0]![2]! };
}

// The destination of "in its second paragraph" may be the result of a
// lookup. Require a separate selector and an affirmative local replacement.
// Never patch the index itself or turn a generic search into an edit.
function lookupEdit(syntax:string) {
  // A named index points to a different document. Require both a
  // local section in that document and a separate affirmative replacement.
  if (/(?:查阅|查看|读取|阅读|根据)\s*(?:@file|[\p{L}\p{N}_.\/-]+\.\w{1,12})\s*(?:中|里)?指向的/iu.test(syntax) &&
      !/任选|任一|两份|多份|或者|(?:若|如果|假如)|示例|建议|不要|禁止|不改/.test(syntax) &&
      /(?:^|[，,。；;\n])\s*(?:只|仅)(?:改|修改|编辑|更新)(?:该|那份|这份|那个|这个)(?:文档|文件|清单|表格|记录)[^，,。；;\n]{1,60}(?:节|段|条|项|行|列|字段)[^，,。；;\n]{0,20}[，,。；;\n]\s*(?:把|将)[^，,。；;\n]{1,64}(?:替换[为成]|改[为成]|换[为成]?)[^，,。；;\n]{1,64}/.test(syntax)) return true;
  const lookup=/(?:找到|查找|定位|确定|查出)|\b(?:find|locate|resolve|look up|identify|determine|maps?|points? to|names?|references?|lists?|specifies?)\b/i;
  if (!lookup.test(syntax)) return false;
  const pathLookup=fileClauses(syntax).some(({text})=>lookup.test(text) &&
    /(?:文件|路径)|(?<!@)\b(?:path|file|document|note)\b/i.test(text));
  return fileClauses(syntax,"steps").some(({text})=>{
    if (/(?:如果|假如|建议|示例|如何|怎么|不要|请勿|禁止)|\b(?:if|unless|whether|suggest|example|not|never|without|or|either)\b/i.test(text)) return false;
    if (/(?:^|[，,])\s*(?:再|然后|只|仅)*在(?:该|这(?:个|份)?|那(?:个|份)?|目标)文件[^，,。；;\n]{0,60}替换(?:为|成)/.test(text)) return true;
    const clause=text.trim().replace(/^(?:(?:please|then|next|only),?\s+)+/i,"");
    if (!/^(?:(?:in|inside|within|under|on)\s+[^.;\n]{1,100})?replace\b.+\b(?:with|by)\b/i.test(clause)) return false;
    return /\b(?:that|this|the (?:target|identified|selected|mapped))\s+(?:file|document|note)\b/i.test(clause) ||
      (pathLookup && /\b(?:in|inside|within|under|on)\s+[^.;\n]{0,60}\b(?:paragraph|heading|section|row|column|line|field)\b/i.test(clause));
  });
}

// A factual check followed by two explicit branches is distinct from a
// question about changing a file. Remove only the paired condition words
// for the ordinary refusal checks. Retain the original request everywhere
// else and require exactly the destinations of the affirmative branch.
function approvalBranches(message: string, engineering: boolean) {
  if (!/批准|获批|审批通过|approved/i.test(message)) return;
  const parts = fileClauses(message, "local");
  const [check, condition, edit] = parts.map(part => part.text.trim());
  if (!check || !condition || !edit ||
      /[?？]|(?:示例|例如|举例|转述|模拟|只读|不要|禁止|别|仅|只|是否应改)|\b(?:example|simulate|only|never|not)\b/i.test(fileInstructionText(check)) ||
      !/是否|签批|审批|生效|批准|获批|\b(?:approved|approval|effective|whether)\b/i.test(fileInstructionText(check)) ||
      !/^(?:(?:请|帮我|先){0,2}(?:核对|核实|检查|确认)|(?:please )?(?:check|verify)\b)/i.test(check) ||
      !/^(?:(?:如果|若|如)(?:已|已经)?(?:批准|获批|审批通过)|if (?:already )?approved)$/i.test(condition) ||
      !/^(?:(?:请|再|则|就|同时|分别|只){0,3}(?:修改|更新|修订|编辑|改动?)\s*|(?:please )?(?:edit|modify|update|patch|revise)\s+)/i.test(edit)) return;
  const inverse = parts.findIndex(({text},i) => i > 2 &&
    /^(?:(?:如果|若|如)?(?:尚未|未|没|没有)(?:批准|获批|审批通过)(?:就|则)?(?:先|暂时)?(?:不|别|不要|请勿)(?:修改|更新|修订|编辑|改动?)|(?:otherwise|if not approved) (?:do not|don['’]t) (?:edit|modify|update|change)(?: anything)?)$/i.test(text.trim()));
  if (inverse < 0) return;
  const branch = literalTargets(edit, {change:true, engineering});
  const rest = parts.map(({text,separator},i) => i === 1 || i === inverse ? "。" : text + separator).join("");
  const parents = new Set([...branch.outputs].map(path => path.slice(0,path.lastIndexOf("/")+1)));
  const parent = parents.size === 1 ? [...parents][0]!.slice(0,-1) : "";
  const subject = check.replace(/^(?:(?:请|帮我|先){0,2}(?:核对|核实|检查|确认)|(?:please )?(?:check|verify)\b)\s*/i, "");
  const folder = parent && subject.startsWith(parent) && /^(?:[\s的里下中]|目录|文件夹)/.test(subject.slice(parent.length))
    ? parent : undefined;
  return { rest, paths: branch.outputs, folder };
}

// This checks for relevant material, not permission or business validity.
// Neither a filename nor a negative or hypothetical statement suffices.
export function approvalMention(text: string) {
  return text.split(/[。\n；;]/).some(line => {
    if (!/批准|获批|核准|同意|审批通过|\bapproved\b/i.test(line)) return false;
    if (/[?？]|取消|撤销|拒绝|作废|\b(?:not|never|pending|unless|if|whether|unapproved|revoked|example|rejected)\b/i.test(line)) return false;
    if (/(?:(?:未|不|没|待|若|如果|是否|假设|示例).{0,10}|请|拟|需)(?:批准|获批|核准|同意|审批通过)/.test(line)) return false;
    return !/(?:批准|审批通过|approved)\s*(?:后|条件|[：:=]\s*(?:否|no\b|false\b))/i.test(line);
  });
}

interface UnclearProtection { unclearRegion:string }

export function fileLimits(message:string, engineering:boolean, reviewVersion=false): FileLimits | "read_only" | "unclear" | UnclearProtection | undefined {
  const conditional = /(?:若|如果|如|假如)(?:已|已经|未|尚未|没|没有)?(?:批准|获批|审批通过)|\bif (?:not )?approved\b/i;
  if (message.length > 4000 || /https?:\/\/|[\x60]{3}/i.test(message)) return conditional.test(message) ? "read_only" : undefined;
  // A shared "do not" can span a comma-separated list of actions and
  // objects. Never lose a trailing blanket ban when removing local clauses.
  if (/\b(?:do not|don['’]t|never)\b[^.;。；\n]*,\s*[^.;。；\n]*\b(?:any|all|every|each) (?:files?|documents?|lines?|text|content)\b/i.test(fileInstructionText(message))) return "read_only";
  // Distribute a shared prohibition over each object before classifying
  // it. Never drop "any files" in a list or split a quoted value.
  const approval = approvalBranches(message,engineering);
  if (!approval && conditional.test(fileInstructionText(message))) {
    return "read_only";
  }
  const parts = fileClauses(approval?.rest ?? message,"local").flatMap(part=>{
    const list=part.text.trim().match(/^((?:(?:please|and|but)\s+)*(?:do not|don['’]t|never)\s+)((?:edit|change|touch|alter|modify|replace|update|run|execute)\s+)(.+)$/i);
    if (!list) return [part];
    const items=fileClauses(list[3]!,"objects");
    if (items.length<2) return [part];
    const predicate=/^(?:edit|change|modify|create|alter|write|replace|touch|update|save|read|apply|bring|run|execute)\b/i;
    // "Do not run scripts or change files" has two predicates. Repeat
    // the negation before each, including when only one is a write.
    if (items.slice(1).every(({text})=>predicate.test(fileInstructionText(text)))) {
      return items.map(({text},i)=>({text:" "+list[1]!+(i?"":list[2]!)+text, separator:i+1===items.length?part.separator:". "}));
    }
    if (!/@file|\bfiles?\b/i.test(fileInstructionText(list[3]!)) ||
        items.some(({text})=>predicate.test(fileInstructionText(text)) || /\b(?:not|do)\b/i.test(text))) return [part];
    const shared=/^(?:(?:any|all) )?other (?:lines?|sections?|fields?|rows?|keys?|paragraphs?)$/i.test(items[0]!.text);
    return items.map(({text},index)=>({text:" "+list[1]!+list[2]!+(shared && /^files$/i.test(text)?"other ":"")+text,
      separator:index+1===items.length?part.separator:" "}));
  });
  let local = false, source = false, paths = false, review = false, blocked = false;
  let region = false, noCreation = false;
  let unknownRegion: UnclearProtection | undefined;
  const protectedKeys = new Set<string>();
  const excluded = new Set<string>();
  const protectedDetails=new Set<string>();
  const positive = parts.map(({text:part,separator}) => {
    // Bind a whole-file exclusion before interpreting a local region.
    // "Everything in input.md" protects that file, "everything in the
    // header" protects only a member of an independent edit target.
    const phrase=part.trim().replace(/^(?:(?:and|but|please)\s+|请|但|也)*/i,"");
    // A standalone ban on creating files is compatible only with a closed
    // list of edits to named, existing files. A combined ban stays intact.
    if (/^(?:(?:no|(?:do not|don['’]t|never) create(?: any)?) new files|(?:不要|不得|不许|禁止|不)(?:新建|创建)(?:任何)?(?:新)?文件)$/i.test(phrase)) {
      noCreation = true;
      return " " + separator;
    }
    const named=phrase.replace(/^(?:keep|leave|preserve)\s+(?:(?:everything|all (?:content|text|code))\s+(?:in|inside|within)\s+)?/i,"keep ")
      .replace(/^(?:保留|保持)\s*/,"").replace(/\s*(?:的)?(?:全文|全部内容|所有内容)(?=不变|不动|原样)/,"");
    const omit=named.match(/^(?:(?:do not|don['’]t|never)\s+(?:touch|edit|change|alter|modify)|keep|(?:不要|别|不得|请勿|不准)(?:修改|改动|编辑|改|动))\s*[\x60"'“]?([\p{L}\p{N}_./\\-]+\.[a-z0-9]{1,12})[\x60"'”]?(?:\s+(?:unchanged|alone|untouched|intact|as is))?$/iu) ??
      named.match(/^[\x60"'“]?([\p{L}\p{N}_./\\-]+\.[a-z0-9]{1,12})[\x60"'”]?\s*(?:保持原样|原样|保持不变|不变|不动|(?:别|不得|不要|请勿|禁止|不许|不可|不能|不)(?:改动?|修改|动|编辑)|(?:must |should )?(?:remain|stay) (?:unchanged|untouched|intact|as is))$/iu);
    if (omit) {
      excluded.add(omit[1]!.replaceAll("\\","/"));
      return " "+separator;
    }
    const kind = protection(part);
    // "Do not change line 2 of x" protects a detail *inside* x. It
    // neither nominates x for editing nor authorizes an automatic patch.
    const detail=part.trim().match(/^(?:(?:and|but|please)\s+)*(?:do not|don['’]t|never)\s+(?:change|touch|edit|alter|modify|replace)\s+(?:the\s+)?(.+?)\s+(?:of|in|on)\s+[\x60"']?([\p{L}\p{N}_./\\-]+\.[a-z0-9]{1,12})[\x60"']?$/iu);
    if (detail && !kind && /^(?:(?:(?!(?:each|every|any|all|whole|entire|single)\b)[a-z0-9_-]+|(?:any|all) other)\s+(?:lines?|rows?|fields?|keys?|paragraphs?|sections?)|(?:line|row|field|key|paragraph|section)\s+(?:\d+|[\x60"'][\w-]+[\x60"']))$/i.test(detail[1]!)) {
      protectedDetails.add(detail[2]!.replaceAll("\\","/"));
      review=true;
      return " "+separator;
    }
    if (!kind) return part+separator;
    if (kind === "global") blocked = true;
    if (typeof kind === "object" && kind.unclearRegion !== undefined) {
      unknownRegion ??= kind;
    } else if (typeof kind === "object") {
      local = true;
      protectedKeys.add(kind.key);
    }
    if (kind === "local") local = true;
    if (kind === "review" || kind === "region") review = true;
    if (kind === "region") region = true;
    if (kind === "source") source = true;
    if (kind === "paths") paths = true;
    // Preserve a boundary between adjacent sentences (x.ts. Keep ... .
    // Edit y.ts.). Concatenating their periods obscures the preceding path.
    return " "+separator;
  }).join("");
  if (blocked) return "read_only";
  const protectedTask=local || source || paths || review || reviewVersion || noCreation || !!excluded.size || !!approval;
  const instruction = fileInstructionText(positive);
  const list=outputList(instruction);
  const placement=rootPlacement(instruction);
  const scoped=/(?:只|仅)(?:允许|需|能)?(?:修改|更新|编辑|改|在[^，,。；;\n]{1,68}(?:改|编辑|更新|替换))|(?:修改|调整|改)到位|改好|修正好/.test(instruction);
  const alternative=/(?:@file|\.[a-z0-9]{1,12})\s*(?:或(?:者)?|\bor\b)\s*(?:@file|[\p{L}\p{N}_-]+\.\w+)/iu.test(instruction);
  if (!list && !placement && !protectedTask && !unknownRegion && !scoped && !alternative &&
      !/(?:注释|它|文件|同步|\b(?:it|files?|comments?|apply|bring|replace|make|align|sync(?:hroni[sz]e)?|revise|edit|update|patch|modify)\b)/i.test(instruction)) return;
  const {outputs,creations,inputs,unresolved,sameFileEdit,directed,rootedPair} = literalTargets(positive,{change:true,engineering});
  if (noCreation && (!outputs.size || creations.size || unresolved.size || source)) return "read_only";
  if (approval && (!outputs.size || creations.size || unresolved.size || source ||
      outputs.size !== approval.paths.size || [...outputs].some(path => !approval.paths.has(path)))) return "read_only";
  const refusal = patchRestriction(positive) || isFileEditQuestion(positive) ||
      /(?:只读|禁止|不得|请勿|不准|不许|不要|别)\s*(?:改|编辑|写|创建|保存|修改|生成)|\bdo not (?:make|apply)\b/i.test(positive.replace(/(?<!部)分别/g,""));
  // This distinction is explanatory only. Neither case enables a write.
  // Demand a separate affirmative command, not a discussion, a refusal
  // or a filename that merely contains an action word.
  const commands=fileClauses(instruction,"steps").map(({text})=>text.trim().replace(/^(?:(?:please|then|next|only),?\s+)+/i,""));
  const editCommand=/^(?:(?:apply|bring|edit|patch|modify|update|replace|revise|align|sync(?:hroni[sz]e)?|create|generate|write)\s+|make\b.+\b(?:edits?|changes?|revisions?)\b|(?:in|on|within)\b.+\breplace\s+|(?:请|再|然后)?(?:修改|编辑|更新|同步|替换|新建|创建|生成))/i;
  const uncertain = !refusal && (scoped || list || placement || ((inputs.size || outputs.size || unresolved.size) && commands.some(text=>editCommand.test(text))))
    ? "unclear" : "read_only";
  if ([...excluded].some(path=>[...outputs].some(output=>path.toLowerCase()===output.toLowerCase()))) return "read_only";
  if ([...creations].some(path=>[...inputs].some(input=>path.toLowerCase()===input.toLowerCase()))) return "read_only";
  if (list) {
    // Never constrain a mixed list to just the last recognized filename.
    // A sample, contradictory directory or partial inventory cannot be
    // repaired by guessing what other files the model might produce.
    if (/示例|举例|例如|比如|样例|假如|如果|\b(?:example|sample|if|unless)\b/i.test(instruction)) return "read_only";
    if (!outputs.size && !unresolved.size && !protectedTask && !unknownRegion && !scoped) return;
    const root=/(?:放|存|写|导出|成品|文件|文档|报告|交付物)(?:到|在|至)(?:当前)?(?:工作区的?)?根目录|根目录[里中下内]?(?:创建|新建|交付|生成|输出|制作|做)/.test(instruction);
    if (creations.size<list.count || unresolved.size || (root && [...creations].some(path=>path.includes("/")))) return uncertain;
  }
  if (placement && (creations.size!==1 || outputs.size!==1 || unresolved.size || [...creations].some(path=>path.includes("/")))) return uncertain;
  if (rootedPair && (outputs.size!==2 || unresolved.size)) return uncertain;
  if (alternative || (directed && unresolved.size)) return uncertain;
  if (unknownRegion) return directed && !refusal ? unknownRegion : "read_only";
  if (region && (!directed || !outputs.size || creations.size || unresolved.size)) return uncertain;
  if ([...excluded].some(path=>!inputs.has(path))) {
    if (local || review || reviewVersion || directed || source || paths || sameFileEdit || typeof patchRestriction(message)!=="function") return uncertain;
    return;
  }
  if (!directed && /(?:^|[。；;\n]|\.\s)\s*(?:(?:please|then|only)\s+)*(?:apply\s+(?:.*?@file.*?\bto\b|(?:it|its|these|those|them)\b.*?\bto\b.*?@file)|bring\s+.*?@file.*?\b(?:in|into) line with\b)/im.test(instruction)) return uncertain;
  if ([...protectedDetails].some(path=>!outputs.has(path) || creations.has(path))) return uncertain;
  // In a lookup instruction "that file" is the referenced target, not
  // the lookup table. Only an exact path actually present in that table
  // can reach the human review barrier below.
  const resolvedByInput=lookupEdit(instruction);
  if (scoped && !outputs.size && !resolvedByInput) return uncertain;
  if (!directed && !resolvedByInput && !outputs.size && inputs.size + unresolved.size > 1 &&
      commands.some(text=>editCommand.test(text) && /\b(?:it|its|them|those|these|both|that file|this file|replace|either|or)\b/i.test(text))) return uncertain;
  if (!list && !placement && !rootedPair && !protectedTask && !sameFileEdit && !directed && !resolvedByInput) return;
  if (refusal) return "read_only";
  const patches = new Set([...outputs].filter(path=>!creations.has(path)));
  // The router can constrain existing source files by language while the
  // user also protects specific details of those files. Intersect both
  // constraints, using the *original* request including every exclusion.
  // Never turn a local preservation condition into an automatic patch.
  if (engineering && !outputs.size && !unresolved.size && !source && inputs.size === 1 && (local || review) &&
      [...inputs].every(path=>/\.(?:md|mdx|rst|txt)$/i.test(path)) &&
      !/(?:如果|假如|示例|例如|除了?|排除|\b(?:example|sample|unless|if|except|exclud(?:e|ing)|avoid|no)\b)/i.test(instruction) &&
      /(?:^|[.。；;\n])\s*(?:(?:please\s+)?(?:edit|modify|update|patch|change)\s+(?:the\s+)?existing\s+[a-z]+\s+(?:source\s+)?files?(?:\s+in place)?|(?:请)?(?:修改|更新|编辑)现有的?\s*[a-z]+\s*(?:源码|源文件|文件))\s*(?=[.。；;\n]|$)/i.test(instruction)) {
    const sourceFilter = patchRestriction(message);
    // A preservation clause about the actual source set can contradict
    // the language selector. Separate it from preserving local details.
    const protectSources = /(?:保留|保持|维持)[^，。；;\n]{0,80}(?:文件|源码|代码|模块|目录)|\b(?:keep|preserve|leave)\b[^.,;\n]{0,80}\b(?:files?|source|code|modules?|directory|implementation|untouched)\b/i;
    if (typeof sourceFilter === "function" && !protectSources.test(fileInstructionText(message))) {
      return {kind:"source_review",creates:creations,patches,references:inputs,sourceFilter,manual:true};
    }
  }
  // An explicitly requested, unnamed Office document can be proposed for
  // per-file approval. A missing destination is never an automatic write.
  if (!outputs.size && !paths && !excluded.size && !unresolved.size && !engineering && !/修改|编辑|替换|更改|写回|\b(?:edit|update|modify|replace)\b/i.test(instruction)) {
    const requested = instruction.match(/(?:新建|创建|生成|制作|导出|整理为|整理成|\b(?:create|generate|export)\b)([^，,。；;\n]{1,60})/i)?.[1];
    if (requested && !requested.includes("@file")) {
      const formats = ([
        ["xlsx", /工作簿|电子表格|\b(?:Excel|xlsx|workbook|spreadsheet)\b/i],
        ["docx", /\b(?:Word|docx)\b/i],
        ["pptx", /演示文稿|幻灯片|\b(?:PowerPoint|pptx)\b/i],
      ] as const).filter(([,pattern])=>pattern.test(requested));
      if (formats.length === 1) return {kind:"propose_creation",creates:creations,patches,
        proposedFormat:formats[0]![0],manual:true};
    }
  }
  if (resolvedByInput && (inputs.size!==1 || unresolved.size || outputs.size)) return uncertain;
  if (!outputs.size && inputs.size===1 && !unresolved.size && !source && (resolvedByInput || ((local || review || reviewVersion) &&
      /指向|引用|定位|链接|@file.{0,12}(?:指定|列出|记录|标示)|根据.{0,32}主文件|\b(?:points? to|links? to|referenced|linked|listed|it (?:references|names|identifies|specifies|lists)|(?:named|specified|identified) (?:by|in))\b/i.test(instruction) &&
      /修改|更改|更新|替换|编辑|修订|补充|追加|写回|\b(?:edit|patch|update|change|modify|replace|rename)\b/i.test(instruction)))) {
    return { kind:"reference", creates:creations, patches, references:inputs, manual:true };
  }
  if (reviewVersion && !local && !source && !paths && !review && !outputs.size &&
      !/修改|更改|更新|替换|编辑|写回|原地改|\b(?:edit|patch|update|change|modify|replace)\b/i.test(instruction)) return;
  if (source && patches.size) return "read_only";
  if (!outputs.size) return uncertain;
  const bounded = directed || excluded.size>0 || noCreation || !!approval;
  const scalar = !bounded && !reviewVersion && !review && local && patches.size && [...patches].every(path=>/\.json$/i.test(path)) ? scalarRequest(positive) : undefined;
  if (scalar && protectedKeys.has(scalar.key)) return "read_only";
  const manual = !!patches.size && (bounded || sameFileEdit || reviewVersion || review || (local && !scalar));
  return {kind:manual?"review":scalar?"scalar":patches.size?"paths":"create",creates:creations,patches,scalar,manual,
    ...(approval ? {approvalCheck:true, ...(!inputs.size && approval.folder ? { approvalFolder:approval.folder } : {})} : {}),
    ...((bounded || paths || list || placement || rootedPair) && inputs.size ? {requiredInputs:inputs} : {})};
}

export function matchesFileLimit(limit:FileLimits, workspace:unknown, tool:string, args:Record<string,unknown>) {
  if (typeof workspace !== "string" || workspace !== args.workspace_id || typeof args.rel_path !== "string") return false;
  if (limit.kind === "propose_creation") return limit.manual && tool === "local_notes.write" && args.mode === "create" &&
    /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,180}\.(?:xlsx|docx|pptx)$/iu.test(args.rel_path) &&
    args.rel_path.toLowerCase().endsWith("." + limit.proposedFormat);
  if (tool === "local_notes.write") return (args.mode === undefined || args.mode === "create") && limit.creates.has(args.rel_path);
  return (tool === "research.patch_note" || tool === "local_notes.patch") && limit.patches.has(args.rel_path);
}

// This is a filter for human-reviewed proposals ONLY. A link can narrow the
// candidate set but never choose, invoke or authorize a tool. Require exact
// matching literals in scoped reads and a unique anchor in the current file.
export function reviewLinkedPatch(limit:FileLimits, workspace:unknown, args:Record<string,unknown>,
    read:(path:string)=>string | undefined):boolean {
  const {rel_path,target_text} = args;
  if (!limit.manual || !limit.references || typeof workspace !== "string" || args.workspace_id !== workspace ||
      typeof rel_path !== "string" || !rel_path || !checkRelativePathSafety(rel_path).allowed ||
      [...limit.references].some(path=>path.toLowerCase()===rel_path.toLowerCase()) ||
      typeof target_text !== "string" || !target_text || typeof args.replacement_text!=="string") return false;
  const actual = read(rel_path);
  if (!actual) return false;
  const anchor = target_text.replace(/\r\n/g,"\n");
  const at = actual.indexOf(anchor);
  if (at < 0 || actual.indexOf(anchor,at+1) !== -1 || args.replacement_text.replace(/\r\n/g,"\n")===anchor) return false;
  if (limit.kind==="source_review") {
    if (!limit.sourceFilter?.(rel_path) || rel_path.includes("\\")) return false;
    const folder = (path:string)=>path.slice(0,path.lastIndexOf("/")+1);
    return [...limit.references].some(path=>folder(path)===folder(rel_path) && !!read(path)?.trim());
  }
  return limit.kind==="reference" && limit.references.size===1 &&
    [...limit.references].some(path => read(path)?.split(/[^\p{L}\p{N}_.\\/-]+/u).includes(rel_path));
}

// Validate the plugin's actual before/after images at its authorized write
// barrier. No other byte, field, punctuation or whitespace may change.
export function exactScalarPatch(scalar: NonNullable<FileLimits["scalar"]>, before:string, after:string): boolean {
  if (!/^[a-z_][\w-]{0,63}$/i.test(scalar.key)) return false;
  const prefix = new RegExp('"' + scalar.key + '"\\s*:\\s*',"g");
  const anchors = [...before.matchAll(prefix)];
  if (anchors.length !== 1 || before === after) return false;
  // JSON.parse alone keeps only the last duplicate. Also reject alternate
  // escaped spellings of the requested key in either order.
  if (before.includes("\\u")) {
    for (const token of before.matchAll(/("(?:[^"\\]|\\.)*")\s*:/g)) {
      if (!token[1]!.includes("\\u")) continue;
      try { if (JSON.parse(token[1]!) === scalar.key) return false; } catch { return false; }
    }
  }
  const start = anchors[0]!.index! + anchors[0]![0].length;
  const original = before.slice(start).match(/^(?:"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=\s*[,}])/);
  if (!original) return false;
  try {
    const object = JSON.parse(before);
    if (!object || Array.isArray(object) || !Object.hasOwn(object,scalar.key) ||
        JSON.stringify(object[scalar.key]) !== JSON.stringify(JSON.parse(original[0]))) return false;
    const value = typeof object[scalar.key] === "string" ? JSON.stringify(scalar.value) : scalar.value;
    const expected = before.slice(0,start) + value + before.slice(start+original[0].length);
    return expected === after && String(JSON.parse(after)[scalar.key]) === scalar.value;
  } catch { return false; }
}

export function matchesScalarProposal(scalar: NonNullable<FileLimits["scalar"]>, before:string | undefined,
    args:Record<string,unknown>):boolean {
  if (before === undefined || typeof args.target_text !== "string" || !args.target_text ||
      typeof args.replacement_text !== "string") return false;
  const target = args.target_text.replace(/\r\n/g,"\n");
  const at = before.indexOf(target);
  if (at < 0 || before.indexOf(target,at+1) !== -1) return false;
  return exactScalarPatch(scalar,before,before.slice(0,at)+args.replacement_text.replace(/\r\n/g,"\n")+before.slice(at+target.length));
}
