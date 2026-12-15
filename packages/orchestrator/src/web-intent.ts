import type { RequestContext } from "@savalet/contracts";
import { evaluatePolicy } from "@savalet/policy-core";
import type { OrchestratorDeps } from "./types.ts";

export function webAvailable(ctx: RequestContext, deps: OrchestratorDeps): boolean {
  return !!(deps.webSearch || deps.webTools) && evaluatePolicy(ctx, "web.fetch", {}).allowed;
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

export function declinesWeb(text: string): boolean {
  return /(?:不要|不必|禁止|别|无需|不用|不允许|不准)(?:再|去|使用)?(?:上网|联网|网上|外网|互联网|在线搜)/.test(text);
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
  if (/小模型|小语言模型|轻量模型|小参数模型/i.test(subject) &&
      /本地部署|推荐|选型|有哪些|选择|最近|最新/.test(subject)) {
    const size = subject.match(/(?:^|[^0-9.])([1-9](?:\.\d)?)\s*[bB](?![a-zA-Z0-9])/);
    if (!size && /\d\s*b\b/i.test(subject)) return;
    return ["small language models", ...(size ? [size[1] + "B"] : []), "local inference", "recent releases"];
  }
  if (/(?:agent|智能体)(?:工程|开发|框架|领域)?/i.test(subject) &&
      /(?:最近|最新|近期|本周|这周)/.test(subject) && /动态|进展|值得关注|新消息|新鲜事|有什么新闻/.test(subject))
    return ["AI agent engineering", "recent news"];
}
