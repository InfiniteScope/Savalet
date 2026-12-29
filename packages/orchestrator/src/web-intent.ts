import type { RequestContext } from "@savalet/contracts";
import { evaluatePolicy } from "@savalet/policy-core";
import type { OrchestratorDeps } from "./types.ts";

export function webAvailable(ctx: RequestContext, deps: OrchestratorDeps): boolean {
  return !declinesWeb(ctx.message) && !!(deps.webSearch || deps.webTools) &&
    evaluatePolicy(ctx, "web.fetch", {}).allowed;
}

function asksWebCapability(message: string): boolean {
  const question = message.replace(/[?？!！。,.，、\s]/g, "");
  return /^(?:你再?在?看看呢?|你再确认一下)?(?:你|你现在|你到底|现在)?(?:不是|难道)?(?:不能|能不能|能|可以|不可以|可以不可以|有没有|没有|有|支持|不支持)(?:用|使用|访问)?(?:外部|外网)?(?:联网|上网|网络|互联网)(?:搜索|检索|查资料|查东西)?(?:工具|功能|能力)?(?:了|吗|么|嘛|呢|吧)*$/.test(question);
}

export function webCapabilityReply(ctx: RequestContext, deps: OrchestratorDeps): string | undefined {
  if (ctx.viewer.role !== "owner") return;
  if (!asksWebCapability(ctx.message)) return;
  if (!webAvailable(ctx, deps)) return "当前会话没有可用的联网搜索。可以在设置的「安全与权限」里检查联网开关。";
  if (ctx.strict_grounding) return "联网搜索已启用。当前对话限制了回答依据，我不会自动把本地问题发到网上。";
  const previous = ctx.session_window?.recent_messages?.at(-1);
  return previous?.role === "assistant" && /(?:不能|无法|没有|没法|不具备).{0,10}(?:联网|上网|访问互联网)/.test(previous.content)
    ? "可以联网搜索。刚才我说不能联网，说错了。"
    : "可以。我能搜索公开网页，回答时会附上用到的来源。";
}

// Negative instructions can refer to a different source than the request.
// Keep the original text for the answer, but never join private clauses to
// an outbound query. A later cancellation vetoes even an explicit web request.
const CLAUSE = /[，。！？,;；\n]/;
const WEB_SOURCE = /联网|上网|网上|全网|外网|互联网|在线搜/;
const LOCAL_SOURCE = /本地|电脑|文档|笔记|文件|资料库|知识库|收藏夹|草稿|工作区|目录|备忘录|日记|台账|我.{0,8}(?:写的|存的|记的)/;
const CANCEL = /不要|不必|禁止|别(?!人|的)|无需|不用|不允许|不准|不需要|不打算|不去|先不|懒得|算了/;
const LOOKUP = /查|搜|核对|核实|翻|检索|参考|读取|打开|找|管|看/;
const WEB_REQUEST = /^(?:你|请|只|直接|再|就|帮我|麻烦|改为|去|到|在){0,5}(?:联网|上网|网上|全网)(?:帮我|给我|去)?(?:搜索|检索|查询|查查|查一下|搜搜|搜一下|查|搜|找)(.+)$/;

// Only for intent classification. Keep "这部分别查" as an explicit veto.
const intentText = (message: string) => message.replace(/(?<!部)分别(?=\s*(?:查|搜|用|去|访问|使用|调用|检索|核对|查看|读取|看|打开|翻|找|在|从|到|联网|上网|帮我))/gu,"分开");

function cancelled(clause: string, source: RegExp): boolean {
  const offset = clause.search(CANCEL);
  if (offset < 0) return false;
  const tail = clause.slice(offset);
  return source.test(tail) && (LOOKUP.test(tail) || /联网|上网|使用|调用/.test(tail));
}

export function declinesWeb(text: string): boolean {
  text = intentText(text);
  return text.split(CLAUSE).some(part => cancelled(part, WEB_SOURCE) ||
    /(?:都别查|不要搜|不用搜|别搜|别去搜|别给我搜|不要在网上)/.test(part)) ||
    /(?:don['’]t|do not|without)\s+(?:search(?:ing)?|brows(?:e|ing))\s+(?:the\s+)?(?:web|internet)/i.test(text);
}

export function declinesLocalLookup(text: string): boolean {
  text = intentText(text);
  if (/(?:别|不要|不用|不必|无需|禁止|先不)(?:再|去)?(?:查|搜|检索|查找|搜索)(?:任何|其他|别的)?资料(?:[，,。！!？?；;\s]|$)/.test(text) ||
      /(?:只|仅)(?:根据|凭|用|看|按)(?:这轮|本轮|我|这次)(?:发的|贴的|给的|提供的)(?:材料|内容|文字|文本|附件)/.test(text)) return true;
  return text.split(CLAUSE).some(part => cancelled(part, LOCAL_SOURCE)) ||
    /都别查|(?:只|仅)(?:根据|凭|用|看|按)(?:刚才的|当前的|这段)?(?:对话|上文|聊天记录)/.test(text);
}

export function webOnlyClause(ctx: RequestContext): string | undefined {
  if (ctx.viewer.role !== "owner" || ctx.strict_grounding || declinesWeb(ctx.message)) return;
  const clauses = ctx.message.split(CLAUSE).map(s => s.trim()).filter(Boolean);
  if (clauses.length < 2) return;
  const last = clauses.at(-1) ?? "";
  const query = WEB_REQUEST.exec(last)?.[1]?.trim();
  if (!query || query.length < 2 || LOCAL_SOURCE.test(query) || /我的|[\\/@=]|https?:|token|密钥/i.test(query)) return;
  return query;
}

export function requestsLocalLookup(text: string): boolean {
  return intentText(text).split(CLAUSE).some(part => LOCAL_SOURCE.test(part) && !cancelled(part, LOCAL_SOURCE));
}

/** High precision subset for reviewing a Work answer, never an authorization
 * decision. Only an explicit request to use local material qualifies. Avoid
 * interpreting examples, optional searches or pasted instructions as tasks. */
export function requestsLocalEvidence(message: string): boolean {
  const text = message.normalize("NFKC").trim();
  if (declinesLocalLookup(text) || /(?:不要|不用|不必|无需|禁止|取消|跳过|不查|不再|不准|不允许|(?<!分)别[去查搜用]|先不|如果|假如|仅当|示例|举例|例如|翻译|改写|润色|复述|假设|提示词|演示|命令|配置|教程|怎么用|能否访问|如何使用|联网|上网|附件|下文|以下是)|\b(?:not|don['’]t|never|no|without|avoid|skip|unless|if|example|translate|rewrite|rephrase|prompt|configure|attachment|web|instead|how to)\b|https?:|[<>]|```/iu.test(text)) return false;
  const task = text.split(/[\n。!?！？]/u, 1)[0]?.trim() ?? "";
  if (/\b(?:dsh|mcp|plugin|skill)\b|插件|工具|技能|指南|(?:创建|搭建|设置|导出|管理)(?:一个|新)?知识库|知识库(?:是什么意思|是什么|如何|怎么)|或(?:者)?|二选一|\b(?:or|either)\b/iu.test(task)) return false;
  if (/^(?:please\s+)?(?:search|check|use|using|from|consult|look (?:in|through)|according to|based on)\s+(?:(?:the|my|our|local|saved|private|indexed)\s+){0,3}(?:knowledge base|(?:my|our|local|saved|private|indexed) (?:files|notes|documents|records))\b/iu.test(task)) return true;
  const lead = task.replace(/^(?:请问|请|麻烦你?|帮我|给我|能不能|能否|你能|可以|一下|仅|只|再|先|\s)+/u, "");
  const request = lead.replace(/^(?:根据|依据|参考|按照?|结合|基于|通过|使用|查阅|查看|查找|查查|查询|检索|搜索|搜搜|翻翻|查|搜|从|在|用|阅读|读取|解释|介绍)(?:一下|下)?\s*/u, "");
  const library = /^(?:我的?|本机|本地|个人|我们的)?(?:知识库|资料库)/u.test(request);
  // Describe provenance rather than building a taxonomy of subjects.
  const owned = /^(?:(?:我(?:们)?|之前)[\p{L}\d]{0,10}的|本地的?)[\p{L}\d]{0,8}(?:文档|资料|文件|笔记|记录|材料|手册|日记)/u.test(request);
  const saved = /^我(?:们)?(?:已|曾|之前|最近)?(?:收集|收藏|整理|保存|记下|写下|记录|存|留存|归档|导入)(?:过)?的[\p{L}\d]{1,10}(?:里|中|内|记载|提到|，|,|怎样|如何|怎么|什么|讲|说|解释|有没有)/u.test(request);
  return (library || owned || saved) && (request !== lead || /(?:里|中|内|包含|记载|写了|有没有|怎么|怎样|如何|什么|哪|是否)/u.test(task));
}

// A follow-up may refer to a private conversation. Only synthesize queries
// from a small public vocabulary, never concatenate prior turns into a search.
export function publicSearchTopics(ctx: RequestContext): string[] | undefined {
  if (ctx.viewer.role !== "owner" || ctx.strict_grounding || ctx.interaction_mode === "work" ||
      ctx.location?.workspace_id || declinesWeb(ctx.message)) return;
  const reply = ctx.message.trim();
  const retry = /^(?:那就|那你|那|请|帮我|你|再|你再)?(?:上网|联网)?(?:查查|搜搜|搜一下|查一下|重新搜|再查一下|查新版|查最新的|搜最新的)(?:看|吧|呢|啊)?[。？！!?]*$/;
  const stale = /^(?:这些|这几个|你说的|你给的|这批|版本)?(?:也|都|也都)?(?:太老了|太旧了|过时了|太过时了|不是最新的)(?:吧|啊|呀)?[。？！!?]*$/;
  const prior = ctx.session_window?.recent_messages ?? [];
  const subject = retry.test(reply) || stale.test(reply)
    ? prior.filter(m => m.role === "user").slice(-4).reverse().find(m =>
        !asksWebCapability(m.content) && !stale.test(m.content.trim()) && !retry.test(m.content.trim()))?.content
    : reply;
  if (!subject || subject.length > 140 || declinesWeb(subject) ||
      /我的|本项目|仓库|知识库|笔记|文件|代码|私有|内部|[\\/@=]|https?:|token|密钥/i.test(subject)) return;
  // Only use a specialized source when the user asks for it. A personal
  // observation about a model or an agent is not a request for tech news.
  if (!/推荐|选型|怎么选|有哪些|有啥|有什么|是什么|值得关注|帮我找|查一下|搜一下|[?？]/.test(subject)) return;
  if (/(?:小模型|小语言模型|轻量模型|小参数模型)/.test(subject) &&
      /本地部署|语言模型|大模型|小参数模型|[0-9]\s*b\b|\bllm\b/i.test(subject)) {
    const size = subject.match(/(?:^|[^0-9.])([1-9](?:\.\d)?)\s*[bB](?![a-zA-Z0-9])/);
    if (!size && /\d\s*b\b/i.test(subject)) return;
    return ["small language models", ...(size ? [size[1] + "B"] : []), "local inference", "recent releases"];
  }
  if (/(?:\bai\s*agents?\b|\bagent(?:工程|开发|框架|领域)|智能体)/i.test(subject) &&
      /(?:最近|最新|近期|本周|这周)/.test(subject) && /动态|进展|值得关注|新消息|新鲜事|有什么新闻/.test(subject))
    return ["AI agent engineering", "recent news"];
}
