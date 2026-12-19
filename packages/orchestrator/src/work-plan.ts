import { declinesFileChanges, namedFileTask } from "@savalet/router";

// Task hints select a budget and tools to offer. They never supply a workspace or authorize a write.
export function planWork(message: string) {
  const head = message.trim().slice(0, 2400);
  const named = namedFileTask(head);
  const review = /(?:审查|评审|审阅|review\b|audit\b).{0,60}(?:代码|源码|实现|补丁|变更|合并|仓库|code|patch|diff|implementation|changes|repo)|代码审查|(?:审查|审阅|评审|\breview|\baudit).{0,60}\.[a-z]{1,6}\b|\bcode review\b/i.test(head);
  const engineering = review || /(?:修复|实现|重构|补齐|添加|编写|修改|完善|修好|编译|测试).{0,60}(?:代码|项目|仓库|脚本|接口|缺陷|函数|模块|测试|程序|逻辑|算法|bug)|\b(?:fix|implement|refactor|debug|write tests?|add tests?|regression tests?|unit tests?)\b|\.(?:[jt]sx?|py|rs|go|java|cpp|[cm]js)\b/i.test(head);
  const explicitAction = /(?:请|帮我|直接|在|到|给|^).{0,24}(?:修复|实现|重构|补齐|修改|编写|新建|创建|写入|保存到|导出到|落盘|交付|生成|制作|导出)(?!的|了|过|方法|历史)|\b(?:fix|implement|refactor|create|write|save|patch|edit|update)\b/i.test(head);
  const explain = /^(?:请你?|帮我)?(?:如何|怎样|怎么|能否|为什么|解释|how\b|what\b|why\b)|只(?:给|要|输出).{0,8}(?:代码|示例)|\b(?:example|explain|snippet)\b/i.test(head);
  const local = /工作区|仓库|当前项目|现有代码|源码|本地文件|\b(?:workspace|repository|repo|codebase|source files?)\b/i.test(head);
  const canEdit = !declinesFileChanges(message) && !explain;
  const reviewAndEdit = review && /(?:并|然后|再|顺便|同时|[，,。])\s*(?:请|帮我|直接)?(?:修复|修好|修改|改掉|重构|补齐|实现|写入|保存|补充测试)|\b(?:and|then)\s+(?:fix|patch|update|implement|refactor|edit)\b/i.test(head);
  const artifact = /(?:创建|交付|写入|写到|导出|制作|生成|整理成|整理为|做一份|做一个|保存|\b(?:create|write|save|export)\b)(?!的|了|过|方法|历史)[^。！？\n]{0,100}(?:\.(?:xlsx|docx|pptx|csv|tsv|json|md|sql)\b|\b(?:Word|PowerPoint|Excel)\b|工作簿|演示文稿)/i.test(head);
  const change = canEdit && ((!review && artifact) || reviewAndEdit || named === "edit" || (explicitAction && !review &&
    (local || engineering || /文件|写入|保存到|落盘|\bfile\b/i.test(head))));
  const investigate = review || (engineering && local && explicitAction && !explain);
  const steps = (change || review) && engineering ? 20 : change ? 12 :
    named === "read" ? 5 : /对比|跨文档|调研|研究|综合|compare|research/i.test(head) ? 10 : 6;
  return { steps, change, investigate, review, engineering };
}
