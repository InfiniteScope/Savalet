import { fileInstructionText, isFileEditQuestion, namedFileTask, patchRestriction } from "@savalet/router";
import { fileLimits } from "./routes/file-limits.ts";
import { sourcePolicy } from "./routes/source-policy.ts";

// Verification is a separate capability. Limiting it to inspection leaves
// any requested edits subject to their own scope and approval checks.
function staticVerificationOnly(syntax:string) {
  return /(?:只|仅)(?:允许|能|可|需|限|做|进行|做一次|进行一次){0,3}静态(?:复核|检查|验证|审查|审阅|分析)|静态(?:复核|检查|验证|审查|审阅|分析)(?:即可|就好|为限)|(?:验证|检查|复核)(?:仅|只)?限于?静态/.test(syntax) ||
    /\b(?:static (?:code )?(?:checks?|review|inspection|analysis|validation|verification)|(?:verify|check|validate|review) statically)\s+only\b/i.test(syntax) ||
    /\b(?:only|limit(?:ed)? to|restrict(?:ed)? to)\s+(?:\w+\s+){0,3}(?:static (?:code )?(?:checks?|review|inspection|analysis|validation|verification)|(?:verify|check|validate|review) statically)\b/i.test(syntax) ||
    /\bno (?:running |executing )?(?:commands?|scripts?|test runs?|execution)\b/i.test(syntax);
}

// Task hints select a budget and tools to offer. They never supply a workspace or authorize a write.
export function planWork(message: string) {
  const raw = message.trim().slice(0, 4000);
  const head = fileInstructionText(raw);
  const named = namedFileTask(message);
  const file = /@file|文件|工作簿|演示文稿|\b(?:files?|word|powerpoint|excel)\b/i.test(head) ||
    /\.(?:xlsx|docx|pptx|csv|tsv|json|md|txt|sql)\b/i.test(raw);
  // A standalone verification limit must not turn a following edit
  // instruction into a request for a read-only code review.
  const reviewHead=head.replace(/\bstatic (?:code )?review only\s*[.;\n]\s*(?=(?:please\s+)?(?:apply|bring|edit|modify|revise|update|patch|replace)\s)|(?:只|仅)(?:做|进行)?静态(?:审查|审阅)\s*[。；\n]\s*(?=(?:请|只|仅)?(?:修改|更新|改|编辑|替换))/gi,"");
  const review = /(?:审查|评审|审阅|\breview\b|\baudit\b).{0,60}(?:@file|代码|源码|实现|补丁|变更|合并|仓库|code|patch|diff|implementation|changes|repo)|代码审查|\bcode review\b/i.test(reviewHead);
  const declineInPlace = /(?:不要|不用|别|禁止|不得|不许|无需|先不|不允许)\s*(?:在)?(?:原地|就地)\s*(?:改|修改|编辑|修订|更新)|\b(?:do not|don['’]t|never|without|avoid)\s+(?:mak(?:e|ing)\s+(?:\w+\s+){0,3}(?:edits?|changes?)|apply(?:ing)?\b)/i.test(message);
  const inPlace = !declineInPlace && !/^(?:should|would|could|did|if|how|what|why)\b/i.test(head) &&
    /(?:就地|原地)(?:修改|编辑|修订|更新|改(?=[\s。；;，,]|$))|\b(?:make (?:[\w-]+ ){0,4}(?:edits?|changes?) in[- ]place|apply\b[^。；;\n]{0,80}?\b(?:in[- ]place|to\s+(?:(?:the|these|following|existing|source)\s+){0,4}(?:files?\b|@file)))/i.test(head);
  const engineering = inPlace || review || /(?:修复|实现|重构|补齐|添加|编写|修改|完善|修好|编译|测试).{0,60}(?:代码|项目|仓库|脚本|接口|缺陷|函数|模块|测试|程序|逻辑|算法|bug)|\b(?:fix|implement|refactor|debug|write tests?|add tests?|regression tests?|unit tests?)\b/i.test(head) ||
    /\.(?:[jt]sx?|py|rs|go|java|cpp|[cm]js)\b/i.test(raw);
  const explicitAction = /(?:修复|修好|调整|修正|实现|重构|补齐|修改|更改|修订|编辑|更新|替换|编写|新建|另建|创建|写入|写回|写进|写到|存入|另存|存为|保存到|导出到|落盘|交付|生成|制作|导出)(?!的|了|过|方法|历史|记录|时间|建议|方案|日期|情况|了什么)|\b(?:fix|adjust|correct|revise|sync(?:hronize)?|implement|refactor|create|write|save|patch|edit|update|modify|export|deliver|generate)\b/i.test(head);
  const directCommand = /^(?:请你?|帮我|please\s+)?(?:创建|新建|生成|写入|交付|修改|替换|更新|写回|写进|另存|(?:create|edit|modify|update|patch|apply|write|save|export|generate)\b)/i.test(head);
  const explain = /^(?:请你?|帮我|please\s+)?(?:如何|怎样|怎么|能否|为什么|解释|教我|举例|如果|假如|how\b|what\b|why\b|should\b|did\b|explain\b|show me how\b)|只(?:给|要|输出).{0,8}(?:代码|示例)/i.test(head) ||
    (!directCommand && /(?:如何|怎样|怎么|能否|为什么|教我)[^，。；;\n]{0,50}(?:改|编辑|更新|写|生成|保存|创建|修复|修好|调整|修正)|\b(?:how to|proposal to|example of|sample of|snippet for)\s+(?:edit|writ|creat|apply|updat|modif|chang|fix|patch|refactor)/i.test(head));
  const local = /工作区|仓库|当前项目|现有代码|源码|本地文件|\b(?:workspace|repository|repo|codebase|source files?)\b/i.test(head);
  const {sensitive:versionSensitive,reviewEdit} = sourcePolicy(head);
  let scope = fileLimits(message,engineering,reviewEdit);
  let unclearRegion: string | undefined;
  // A protection hint is explanatory only. Use the same read-only path as
  // any other unresolved scope, never the list of permitted destinations.
  if (typeof scope==="object" && "unclearRegion" in scope) {
    unclearRegion=scope.unclearRegion;
    scope="unclear";
  }
  const limits = typeof scope==="object" ? scope : undefined;
  // The paired approval branch already ran the same question and refusal
  // checks with the factual check separated from the explicit edit.
  const discussion = file && !limits?.approvalCheck && isFileEditQuestion(head);
  const clarifyScope = scope==="unclear" && !declineInPlace && !discussion && !explain;
  const restriction = typeof scope==="string" || declineInPlace || discussion ? "read_only" : limits ? undefined : patchRestriction(message);
  const canEdit = restriction !== "read_only" && !explain;
  const reviewAndEdit = review && /(?:并|然后|再|顺便|同时|[，,。；;\n])\s*(?:请|帮我|直接)?(?:修复|修好|调整|修正|修改|改掉|重构|补齐|实现|写入|写回|写进|创建|生成|另存|保存|补充测试)|(?:\b(?:and|then)|[.;,\n])\s+(?:fix|adjust|correct|revise|patch|update|implement|refactor|edit|create|write|save|export|generate)\b/i.test(head);
  const artifact = file && (/(?:写一份|写一个|整理成|整理为|做一份|做一个|保存)(?!的|了|过|方法|历史)|(?:拆分|划分|分|变|转)(?:成|为)\s*(?:[二两三四五六七八九十\d]+份|多个文件)|\bsplit\b[^。；;\n]{0,64}\binto\b/i.test(head) ||
    /(?:^|[，,。；;\n])\s*(?:请|帮我|再|并|然后|分别){0,4}(?:(?:从|由|根据|依据|参考)[^，,。；;\n]{1,64})?(?:整理|写|做|编制)\s*[二两三四五六七八九十\d]+(?:份|个|张|篇)/.test(head) &&
    /[，,。；;\n]\s*(?:分别(?:为|是|叫|命名)|(?:目标|结果|输出)?文件名|第[一二三四五六七八九十\d]+份)/.test(head));
  const change = canEdit && (!!limits || inPlace || (!review && artifact) || reviewAndEdit || named === "edit" || (explicitAction && !review &&
    (local || engineering || file || /写入|写回|保存到|落盘/i.test(head))));
  const investigate = review || (canEdit && inPlace) || (engineering && local && explicitAction && !explain);
  const followReferences = /依赖|链路|链条|逐级|递归|追溯|沿着|顺着|指向|下一(?:份|个|项|步|条|站)|(?:按|跟随|沿|追踪|追查|逐|依次).{0,12}(?:引用|线索|节点|路径|顺序|读取|打开)|\b(?:chain|dependencies|dependency|linked (?:files?|documents?|nodes?)|next (?:file|reference|pointer|link)|(?:follow|trace|resolve|traverse)\b.{0,32}\b(?:links?|references?|pointers?|nodes?|paths?))\b/i.test(head);
  const synthesis = versionSensitive || /对比|比较|跨文档|调研|研究|综合|整合|交叉核对|逐份|多份|compare|contrast|reconcile|research|synthesi[sz]e/i.test(head);
  const steps = (change || review) && engineering ? 20 : change ? 12 :
    synthesis || followReferences ? 10 : named === "read" ? 5 : 6;
  const avoidRun = staticVerificationOnly(head) || /(?:不必|无需|不要|别|不用|禁止|不能|不得|不允许|不)\s*(?:直接|实际|真的|再|去|自动)?\s*(?:跑|执行|运行)|\b(?:do not|don['’]t|skip|never|without|avoid)\s+(?:run|execut|test|invok)/i.test(message);
  const requiresRun = !avoidRun &&
    /(?:运行|执行|跑一遍|跑一下|跑通|跑)(?:.{0,15})(?:测试|构建|编译|用例|lint|test)|\b(?:run|execute) .{0,18}(?:tests?|build|lint)\b/i.test(head);
  const addTests = engineering && !/(?:不要|别|无需|不用|禁止).{0,8}(?:补|加|写|改).{0,6}测试|\b(?:do not|don['’]t|skip) (?:add|write|update).{0,12}tests?\b/i.test(head) &&
    /(?:补|增加|添加|完善|编写|新增|更新|改)[^，,。；;运执跑]{0,12}(?:测试|用例)|\b(?:add|extend|write|update) (?![^,.]{0,8}\brun\b.{0,8}\btests?\b).{0,12}tests?\b/i.test(head);
  const inspectOnly = !change && (named === "read" || (explain && file));
  return { steps, change, investigate, review, engineering, requiresRun, addTests, synthesis, versionSensitive, followReferences, avoidRun, limits, restriction,
    clarifyScope, unclearRegion:clarifyScope ? unclearRegion : undefined, inspectOnly: inspectOnly || declineInPlace };
}
