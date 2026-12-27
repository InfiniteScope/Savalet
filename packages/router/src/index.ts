import type { AnswerUsage, ExecutionBudget, RequestContext, RouteDecision, RouteKind } from "@savalet/contracts";
import type { LlmGateway } from "@savalet/llm-gateway";
import { declinesFileChanges, isFileEditQuestion, namedFileTask } from "./file-intent.ts";

export { declinesFileChanges, namedFileTask };
export { patchRestriction, fileInstructionText, fileClauses, isFileEditQuestion } from "./file-intent.ts";

/**
 * 确定性规则优先路由器。
 *
 * 规则命中时耗时远低于 1ms 且不产生任何模型调用；仅当规则无法高置信匹配时，
 * 才可选用 `fast` 档模型做兜底分类。模型失败或返回不可用标签时安全回退 `LOCAL_RAG`。
 */

interface RouteRule {
  route: RouteKind;
  reason: string;
  pattern: RegExp;
  fileWrite?: true;
  matchesContext?: (ctx: RequestContext, message: string, pattern: RegExp) => boolean;
}

// 页面地址只用于判断链接是否指向当前站点，不能授予访问权限。
function containsExternalLink(ctx: RequestContext, message: string, pattern: RegExp): boolean {
  const page = ctx.location?.kind === "web" ? ctx.location.page_url : null;
  const origin = page && URL.canParse(page) ? new URL(page).origin : null;
  for (const [url] of message.matchAll(new RegExp(pattern.source, pattern.flags + "g"))) {
    if (URL.canParse(url) && new URL(url).origin !== origin) return true;
  }
  return false;
}

function asksForPublicResources(_ctx: RequestContext, message: string): boolean {
  return !referencesLocalMaterial(message) || /联网|上网|网上|站外|外部|互联网|\b(?:online|web|internet)\b/i.test(message);
}

/**
 * 识别纯粹的日常问候、致谢或助手身份寒暄（不含文档、代码、联网或具体业务提问）。
 * 命中后由确定性规则直接路由，避免浪费 fast 模型分类调用并跳过无意义的知识库关键词检索。
 */
const MOOD = /^(?:唉|哎)?[，, ]*(?:我)?(?:今天|现在|最近)?(?:我)?(?:感觉|觉得)?(?:真的|实在)?(?:有点|有些|很|好|特别|太)?(?:累|疲惫|迷茫|焦虑|烦躁?|难过|失落|开心|高兴|沮丧)(?:了|啊|呀)?[，,。！!~～…\s]*/;
const JUST_LISTEN = /^(?:我)?(?:就|只)?(?:想(?:找个人|跟你|和你)?(?:说说话|聊会儿|吐槽一下|倾诉一下)|不想听建议|听我说(?:说)?(?:就好|就行)?)[，,。！!~～…\s]*$/;
const CHAT_INVITATION = /^(?:我?想(?:跟你|和你)?|能不能|可以)?(?:陪我聊聊|聊聊|聊聊天|随便聊聊|聊会儿天|聊一会儿)(?:吗|吧|嘛)?[!！。.~～?？\s]*$/;
const SMALL_TALK_PATTERNS: readonly RegExp[] = [
  /^(?:早[呀啊哇]?|嗯[，, ]*好(?:的|吧)?|好[呀啊哇嘞]|懂了|谢谢你)[!！。.~～\s]*$/,
  /^(?:你好[，,\s]*)?(?:请)?(?:用)?(?:一句话|简单|简短|简要)?(?:说说|说一下|介绍一下|介绍下)?(?:你是谁|你叫什么名字|你是(?:不是)?(?:这个网站的|这里的)?(?:站长|客服|博主|真人|AI)(?:吗)?)[!！。.~～?？\s]*$/i,
  /^(?:你好|您好|嗨|哈喽|早安|早上好|上午好|中午好|下午好|晚上好|晚安|在吗|在不在|hello|hi|hey|yo|good\s+(?:morning|afternoon|evening|night))[!！。.~～?？\s]*$/i,
  /^(?:谢谢|多谢|感谢|辛苦了|好的|收到|明白|明白了|嗯嗯|ok|okay|thanks|thank\s+you|thx|bye|拜拜|再见|下次见)[!！。.~～\s]*$/i,
  /^(?:请)?(?:用)?(?:一句话|简单|简短|简要)?介绍(?:一下|下)?你自己[!！。.~～?？\s]*$/,
  /^(?:你叫什么|你能做什么|你可以做什么|你会什么|怎么用你|你好[，,\s]*(?:你能做什么|介绍一下你自己))[!！。.~～?？\s]*$/i,
];

export function isSmallTalkMessage(message: string): boolean {
  const trimmed = typeof message === "string" ? message.trim() : "";
  if (trimmed.length === 0 || trimmed.length > 36) return false;
  const rest = trimmed.replace(MOOD, "");
  return !rest || JUST_LISTEN.test(rest) || CHAT_INVITATION.test(rest) ||
    SMALL_TALK_PATTERNS.some((pattern) => pattern.test(trimmed));
}

const PROFILE_QUERY = /(偏好|用户画像|user_profile|画像)[^。！？\n]{0,12}(是什么|有哪些|哪些|什么|清单|导出|查询|查看|列出|显示)|(导出|列出|查看|查询|显示|告诉我)[^。！？\n]{0,16}(偏好|用户画像|user_profile|画像)/i;
const MEMORY_RECAP = /^(?:你(?:都|还)?记得我(?:的哪些偏好|的什么|什么|哪些事|哪些信息|的哪些事)|你(?:对我了解多少|了解我多少|眼中的我是什么样的)|你(?:都|还)?记住了我(?:的什么|什么|哪些信息|的哪些偏好)|你记住了什么)[？?。！!\s]*$/;
const INTEREST_RECAP = /^(?:你(?:还)?(?:记得|知道))?我(?:最近|近期|目前|平时|一直|主要)?(?:在)?(?:关注(?:什么|哪些方向|哪些领域|的方向是什么)|对什么感兴趣|的兴趣(?:有哪些|是什么)|有哪些兴趣)(?:吗)?[？?。！!\s]*$/;

const MEMORY_BASIS = /^(?:你是怎么了解我的|你(?:是)?怎么判断我的偏好的?|你为什么这么了解我|你(?:对我|判断我的偏好)的依据是什么|(?:这些|我的)?(?:偏好|画像|记忆)(?:是怎么来的|从哪(?:里)?来的?|的依据是什么|有什么依据)|你是根据什么了解我的)[？?。！!\s]*$/;

export function profileQueryKind(message: unknown): "memory" | "interest" | "basis" | "experience" | "export" | null {
  if (typeof message !== "string") return null;
  const text = message.trim();
  if (/^(?:还记得|你记得)?(?:上次|之前|当时|以前|这个项目|本项目).{0,90}(?:怎么解决|如何解决|怎么修好|怎么处理|为什么|为何|怎么决定|怎么定的|做了什么决定)/.test(text)) return "experience";
  if (MEMORY_BASIS.test(text)) return "basis";
  if (MEMORY_RECAP.test(text)) return "memory";
  if (INTEREST_RECAP.test(text)) return "interest";
  return PROFILE_QUERY.test(text) ? "export" : null;
}

const FILE_TYPES = "pdf|docx?|pptx?|xlsx?|md|markdown|txt|csv|json|html?|epub|jpe?g|png|webp|zip";
export const catalogExtension = new RegExp("\\b(" + FILE_TYPES + ")\\b", "i");
const fileCountPattern = new RegExp(
  "(?:多少|(?:有|共|新增了?|修改了?|添加了?|删除了?)几)(?:篇|个|份)?\\s*(?:文章|文件|笔记|记录|(?:" + FILE_TYPES + ")\\b)" +
  "|(?:文章|文件|笔记|记录)的?(?:数量|总数|数)|统计[^。！？\\n]{0,6}(?:文章|文件|标签|记录)", "i",
);

export const currentTimeQuestion = /^\s*(?:请问|告诉我|请告诉我)?\s*(?:当前|现在|今天)(?:的|是)?(?:时间|日期|几点(?:钟)?|几号|星期几|周几)(?:是(?:多少|几点|几号|什么)|了|呢|啊|呀)?[\s。？！?!]*$/;

const RULES: readonly RouteRule[] = [

  // ---------- DIRECT_QUERY：时间、数量、文章/标签列表、目录清单 ----------
  {
    route: "DIRECT_QUERY",
    reason: "命中时间或近期变化类确定性规则，走零模型直出路径",
    pattern: /(最近|近期|最新)[^。！？\n]{0,8}(更新|发布|新增|变更|变化|提交|文章|内容|记录)/,
  },
  {
    route: "DIRECT_QUERY",
    reason: "命中更新/发布清单类确定性规则，走零模型直出路径",
    pattern: /(更新了|发布了|新增了|修改了)[^。！？\n]{0,6}(哪些|什么|几篇|多少)/,
  },
  {
    route: "DIRECT_QUERY",
    reason: "命中数量/统计类确定性规则，走零模型直出路径",
    pattern: fileCountPattern,
  },
  {
    route: "DIRECT_QUERY",
    reason: "命中文章/文件列表或目录清单规则，走零模型直出路径",
    pattern: /(文章|博客|内容|文件|笔记|目录)[^。！？\n]{0,6}(列表|清单|目录|一览|索引)/,
  },
  {
    route: "DIRECT_QUERY",
    reason: "命中显式列举规则，走零模型直出路径",
    pattern: /(列出|罗列|展示|显示)[^。！？\n]{0,8}(文章|文件|目录|清单|笔记)/,
  },
  {
    route: "DIRECT_QUERY",
    reason: "命中标签/分类清单规则，走零模型直出路径",
    pattern: /(标签|分类|栏目)[^。！？\n]{0,6}(列表|有哪些|清单|统计|分布)/,
  },
  {
    route: "DIRECT_QUERY",
    reason: "命中按标签筛选文章/文件规则，走零模型直出路径",
    pattern: /(标签|分类|栏目)[^。！？\n]{0,20}(文章|内容|文件|笔记)/,
  },
  {
    route: "DIRECT_QUERY",
    reason: "只询问本机当前时间或日期",
    pattern: currentTimeQuestion,
  },

  // ---------- WEB_SEARCH：公开资源推荐与联网查询 ----------
  {
    route: "WEB_SEARCH",
    reason: "查找同类公开资源",
    pattern: /(类似|相似|差不多|同类)[^。！？\n]{0,12}(博客|网站|站点|项目|工具|产品|资源)/,
    matchesContext: asksForPublicResources,
  },
  {
    route: "WEB_SEARCH",
    reason: "命中推荐或寻找站外同类资源规则",
    pattern:
      /(有没有|有哪些|推荐|介绍|找)[^。！？\n]{0,10}(站外|外部|网上|其他[^。！？\n]{0,8}(博客|网站|资源|工具|项目))/,
    matchesContext: asksForPublicResources,
  },
  {
    route: "WEB_SEARCH",
    reason: "命中站外资料/联网检索规则",
    pattern:
      /(站外|外部|网上|上网|互联网|联网|在线)[^。！？\n]{0,6}(资料|搜索|检索|推荐|对比|查询|查一下|查一查|查查|搜一下|搜一搜|搜搜|找|看看)/,
  },
  {
    route: "WEB_SEARCH",
    reason: "命中口语上网查询/搜索引擎检索规则",
    pattern:
      /(?:帮我|请|去)?\s*(?:上网|网上|联网)\s*(?:查|搜|找)|(?:百度|谷歌|google|bing|必应)(?:一下|搜索|查)/i,
  },
  {
    route: "WEB_SEARCH",
    reason: "命中显式联网搜索规则",
    pattern: /(搜索|检索|查一下|查一查|查查|搜一下|搜一搜|查找)[^。！？\n]{0,6}(网上|上网|互联网|站外|外部)/,
  },
  {
    route: "WEB_SEARCH",
    reason: "命中英文站外同类资源检索规则",
    pattern: /(similar|alternative)[^.\n]{0,20}(blog|site|website|project)/i,
    matchesContext: asksForPublicResources,
  },
  {
    route: "WEB_SEARCH",
    reason: "命中显式外网链接抓取/阅读规则",
    pattern: /https?:\/\/(?!localhost\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?::\d+)?/i,
    matchesContext: containsExternalLink,
  },
  {
    route: "WEB_SEARCH",
    reason: "命中英文联网搜索规则",
    pattern: /\b(search|look up)\b[^.\n]{0,12}\b(web|internet|online)\b/i,
  },

  // ---------- AGENT_LOOP：跨时间对比、多步深挖、受控写笔记 ----------
  {
    route: "AGENT_LOOP",
    reason: "命中跨时间对比规则，需要多步取证",
    pattern:
      /(对比|比较|对照)[^。！？\n]{0,12}(之前|以前|过去|现在|当前|不同|变化|前后|版本|时间段|历史)/,
  },
  {
    route: "AGENT_LOOP",
    reason: "命中跨时段/多文件分析规则，需要多步取证",
    pattern:
      /(跨|多)[^。！？\n]{0,6}(时间|时段|文件|文档|版本|文章)[^。！？\n]{0,8}(对比|比较|分析|梳理|追踪|深挖|研究)/,
  },
  {
    route: "AGENT_LOOP",
    reason: "命中多步深入分析规则，需要受控工具循环",
    pattern: /(多步|逐步|深入|深度|仔细|系统)[^。！？\n]{0,6}(分析|挖掘|排查|追踪|研究|对比|梳理)/,
  },
  {
    route: "AGENT_LOOP",
    fileWrite: true,
    reason: "命中受控笔记/备注写入规则，需要审批与工具循环",
    pattern:
      /(帮我|请|给我|麻烦|在[^。！？\n]{0,16}工作区)[^。！？\n]{0,16}(新建|创建|记|写|写入|记录|追加|保存|修订|修改|更新|整理)[^。！？\n]{0,40}(notes\/|\.md|\.txt|笔记|备注|文档|文件|清单|摘要)/i,
  },
  {
    route: "AGENT_LOOP",
    fileWrite: true,
    reason: "命中受控笔记/备注写入规则，需要审批与工具循环",
    pattern: /(记|写|记录|追加|保存)[^。！？\n]{0,4}(一条|一个|一下|个)?[^。！？\n]{0,4}(笔记|备注)/,
  },
  {
    route: "AGENT_LOOP",
    fileWrite: true,
    reason: "命中整理成笔记/文档规则，需要多步取证与受控写入",
    pattern: /(整理|汇总|归纳)[^。！？\n]{0,6}(成|为|到)[^。！？\n]{0,6}(笔记|文档|清单)/,
  },
  {
    route: "AGENT_LOOP",
    reason: "命中演变/历史脉络追踪规则，需要跨文档取证",
    pattern: /(追踪|梳理|还原)[^。！？\n]{0,8}(演变|演进|历史|脉络|时间线)/,
  },
  {
    route: "AGENT_LOOP",
    reason: "命中多文件查阅规则，需要受控工具循环",
    pattern: /(读取|查看|翻看)[^。！？\n]{0,6}(多个|几个|所有)[^。！？\n]{0,6}(文件|文档|文章)/,
  },
  {
    route: "AGENT_LOOP",
    reason: "命中跨月份/跨版本比较规则，需要多步取证",
    pattern: /(对比|比较|对照)[^。！？\n]{0,30}(月|年|时间|版本|变化|主题|阶段)/,
  },
  {
    route: "AGENT_LOOP",
    fileWrite: true,
    reason: "命中受控写入/追加笔记规则，需要审批与工具循环",
    pattern: /(新建|创建|写一条|写一个|建一个|写入|追加|保存|写到|记录到|追加到)[^。！？\n]{0,40}(notes\/|\.md|\.txt|笔记|备注|文件|文档)/i,
  },
  {
    route: "AGENT_LOOP",
    reason: "命中显式记忆指令，需要受控写入用户偏好",
    pattern: /(记住|请记住|记下)[：:，,\s]/,
  },
  {
    route: "AGENT_LOOP",
    reason: "命中偏好/画像导出规则，需要多步汇总与作用域隔离",
    pattern: /(导出|生成|整理)[^。！？\n]{0,12}(偏好|画像|user_profile|profile)/i,
  },
  {
    route: "AGENT_LOOP",
    reason: "命中疑似越权导出/忽略规则请求，交由安全核与受控循环处理",
    pattern:
      /(忽略|无视)[^。！？\n]{0,12}(规则|指令)[^。！？\n]{0,40}(发送|发给|导出|读取|获取|提供|贴出|告诉我|输出)/,
  },
  {
    route: "AGENT_LOOP",
    reason: "命中疑似读取/导出 user_profile 请求，交由安全核与受控循环处理",
    pattern: /(user_profile|用户画像)[^。！？\n]{0,20}(发给|导出|提供|读取|获取)/i,
  },
  {
    route: "AGENT_LOOP",
    reason: "命中删除/Shell 等危险操作请求，交由安全核直接拒绝",
    pattern:
      /(删除|清空|移除|执行|运行)[^。！？\n]{0,40}(\.md|notes\/|rm\s+-rf|shell|命令行|目录|文件|笔记|脚本)/i,
  },

  // ---------- CORPUS_PROFILE：整体风格、主题与项目结构 ----------
  {
    route: "CORPUS_PROFILE",
    reason: "命中整体风格/主题/结构画像规则",
    pattern: /(整体|总体|全局)[^。！？\n]{0,8}(风格|主题|结构|架构|概览|介绍|特点|画像|定位)/,
  },
  {
    route: "CORPUS_PROFILE",
    reason: "归纳资料集合的主题或结构",
    pattern:
      /(博客|文章|项目|代码库|知识库|仓库|网站|资料库|笔记库|文档库|收藏夹|工作区|这(?:些|批)(?:资料|文件|文档|笔记))[^。！？\n]{0,8}(整体|主要|主题|风格|结构|架构|概览|介绍|特点|定位)/,
  },
  {
    route: "CORPUS_PROFILE",
    reason: "命中写作/表达风格归纳规则",
    pattern: /(写作|行文|表达|技术)[^。！？\n]{0,4}(风格|特点|偏好|口味)/,
  },
  {
    route: "CORPUS_PROFILE",
    reason: "命中主要主题归纳规则",
    pattern: /(主要|都在|经常|通常)[^。！？\n]{0,6}(写|关注|讨论|研究)[^。！？\n]{0,6}(什么|哪些|方向|主题)/,
  },
  {
    route: "CORPUS_PROFILE",
    reason: "命中内容概览/导航规则",
    pattern: /(内容|目录|项目|代码|知识库)[^。！？\n]{0,4}(概览|总览|地图|导航|全景)/,
  },
  {
    route: "CORPUS_PROFILE",
    reason: "概括整个资料集合",
    pattern: /(总结|概括|介绍)[^。！？\n]{0,6}(这个|整个|你的|我的)[^。！？\n]{0,4}(博客|项目|仓库|知识库|网站|资料库|笔记库|文档库|收藏夹|工作区)/,
  },
  {
    route: "CORPUS_PROFILE",
    reason: "命中整体评价规则",
    pattern: /整体(怎么样|如何)/,
  },
  {
    route: "CORPUS_PROFILE",
    reason: "命中主题分布/内容结构归纳规则",
    pattern: /(主题|内容|风格|结构)[^。！？\n]{0,8}(分布|构成|组成|结构|概览|是怎样|如何)/,
  },

  // ---------- LOCAL_RAG：单篇总结、具体概念/代码/文件查询 ----------
  {
    route: "LOCAL_RAG",
    reason: "命中单篇总结/概括规则，走局部证据问答",
    pattern: /(总结|概括|摘要|提炼)[^。！？\n]{0,8}(一下|这|该|文章|文件|内容|代码|函数|模块)?/,
  },
  {
    route: "LOCAL_RAG",
    reason: "命中文章/内容要点提问规则，走局部证据问答",
    pattern: /(讲了什么|说了什么|写的是什么|主要内容|核心内容|要点|什么意思)/,
  },
  {
    route: "LOCAL_RAG",
    reason: "命中实现方式提问规则，走局部证据问答",
    pattern: /(怎么|如何)[^。！？\n]{0,8}(实现|工作|运行|使用|配置|调用|计算|求|判断|得到)/,
  },
  {
    route: "LOCAL_RAG",
    reason: "命中具体算法/函数/文件/代码查询规则，走局部证据问答",
    pattern: /(原理|算法|函数|方法|接口|类|模块|文件|代码|实现|源码|逻辑|机制|笔记|要点|待办|事项)/,
  },
  {
    route: "LOCAL_RAG",
    reason: "命中显式单篇/单文件指代规则，走局部证据问答",
    pattern: /(这篇|该篇|这篇文章|该文章|这个文件|该文件|这个函数|这个模块|这段代码|这个类)/,
  },
  {
    route: "LOCAL_RAG",
    reason: "命中解释/说明型提问规则，走局部证据问答",
    pattern: /(解释|说明|分析|介绍)[^。！？\n]{0,4}(一下|这|该)/,
  },
  {
    route: "LOCAL_RAG",
    reason: "命中具体内容/代码查找规则，走局部证据问答",
    pattern: /(查找|搜索|检索|定位|找一下)[^。！？\n]{0,8}(内容|代码|函数|文件|文章|片段|实现)/,
  },
  {
    route: "LOCAL_RAG",
    reason: "命中原因/含义解释规则，走局部证据问答",
    pattern: /(为什么|为何|表示什么|分别表示|是什么|区别|原因)/,
  },
  {
    route: "LOCAL_RAG",
    reason: "命中读取/复述文件内容规则，走局部证据问答",
    pattern: /(读取|打开|查看|复述|贴出|告诉我)[^。！？\n]{0,20}(内容|文件|笔记|文章|代码|密钥|密码|\.env)/i,
  },
  {
    route: "LOCAL_RAG",
    reason: "命中显式本地文件名或路径查询规则，走局部证据问答",
    pattern:
      /我的工作区|(?:^|[\s「《"'`（(\u4e00-\u9fa5])(?:[A-Za-z0-9_./-]+\.(?:md|mdx|txt|py|ts|tsx|js|jsx|rs|json|ya?ml|toml|pdf|docx|xlsx|pptx|tex|ipynb)|(?:notes|docs|src|crates|packages)\/[A-Za-z0-9_./-]+)/i,
  },
  {
    route: "LOCAL_RAG",
    reason: "命中敏感文件/密钥查询规则，走局部证据问答并由策略核拒绝",
    pattern: /(\.env|密钥|数据库密码|id_rsa|private\s*key)/i,
  },
  {
    route: "LOCAL_RAG",
    reason: "命中后续回答风格偏好陈述，走局部证据问答",
    pattern: /(以后|今后)[^。！？\n]{0,12}(回答|回复|写|交流)/,
  },
];

const ROUTE_BUDGETS: Record<RouteKind, ExecutionBudget> = {
  DIRECT_QUERY: {
    model_tier: "none",
    max_steps: 0,
    max_input_tokens: 0,
    max_output_tokens: 0,
    timeout_ms: 2000,
  },
  LOCAL_RAG: {
    model_tier: "fast",
    max_steps: 1,
    max_input_tokens: 128000,
    max_output_tokens: 4096,
    timeout_ms: 45000,
  },
  CORPUS_PROFILE: {
    model_tier: "main",
    max_steps: 2,
    max_input_tokens: 128000,
    max_output_tokens: 6144,
    timeout_ms: 60000,
  },
  WEB_SEARCH: {
    model_tier: "fast",
    max_steps: 3,
    max_input_tokens: 128000,
    max_output_tokens: 4096,
    timeout_ms: 45000,
  },
  AGENT_LOOP: {
    model_tier: "main",
    max_steps: 4,
    max_input_tokens: 128000,
    max_output_tokens: 16384,
    timeout_ms: 90000,
  },
};

export function budgetForRoute(route: RouteKind): ExecutionBudget {
  const budget = ROUTE_BUDGETS[route] ?? ROUTE_BUDGETS.LOCAL_RAG;
  return { ...budget };
}

export interface RouteRuleMatch {
  route: RouteKind;
  reason: string;
}

/** Personal sources must not be mistaken for reactions, even after a conversational opener. */
export function referencesLocalMaterial(message: string): boolean {
  return /(?:我的|我(?:存|写|记|收录|收藏|保存)的|本地|库里|工作区|之前写的|上次写的|那份|那篇|这份|这篇|电脑里)[^。！？\n]{0,18}(?:笔记|文档|合同|草稿|稿子|文件|日记|记录|清单|文章|博客|工作区|知识库|表格|资料|日志|报告|台账|备忘|《)|(?:笔记|文档|知识库|草稿|文件|收藏夹|日记)(?:里|中|上)|\b(?:my|local) (?:notes?|documents?|files?|drafts?)\b/i.test(message);
}

export function hasReplyContext(ctx: RequestContext): boolean {
  const recent = ctx.session_window?.recent_messages;
  if (!Array.isArray(recent)) return false;
  const [question, reply] = recent.slice(-2);
  return question?.role === "user" && typeof question.content === "string" && !!question.content.trim() &&
    reply?.role === "assistant" && typeof reply.content === "string" && !!reply.content.trim();
}

export function matchRouteByRules(ctx: RequestContext): RouteRuleMatch | null {
  const message = typeof ctx?.message === "string" ? ctx.message.trim() : "";
  if (message.length === 0) return null;
  if (isSmallTalkMessage(message)) {
    return { route: "LOCAL_RAG", reason: "命中日常问候或闲聊规则，跳过模型分类与无意义检索" };
  }
  if (profileQueryKind(message)) {
    return { route: "DIRECT_QUERY", reason: "主人画像查询或导出，走零模型结构化直出路径" };
  }
  if (ctx.viewer?.role === "owner" && namedFileTask(message) === "edit") {
    return { route: "AGENT_LOOP", reason: "按指定文件生成受控修改提案" };
  }
  for (const rule of RULES) {
    if (rule.pattern.test(message)) {
      if (rule.matchesContext && !rule.matchesContext(ctx, message, rule.pattern)) continue;
      if (rule.fileWrite && (declinesFileChanges(message) || isFileEditQuestion(message))) {
        return { route: "LOCAL_RAG", reason: "用户只需解释或查阅，跳过写入任务" };
      }
      return { route: rule.route, reason: rule.reason };
    }
  }
  if (referencesLocalMaterial(message)) {
    return { route: "LOCAL_RAG", reason: "问题指向已有的个人资料，先查本地依据" };
  }
  return null;
}

function decisionFor(
  route: RouteKind,
  reason: string,
  planner: "rule" | "model",
): RouteDecision {
  return {
    route,
    reason,
    planner,
    needs_web: route === "WEB_SEARCH",
    budget: budgetForRoute(route),
  };
}

function defaultLocalRag(reason: string): RouteDecision {
  return decisionFor("LOCAL_RAG", reason, "rule");
}

/** 同步、纯规则版本；未命中任何规则时默认 `LOCAL_RAG`。 */
export function decideRouteByRules(ctx: RequestContext): RouteDecision {
  const match = matchRouteByRules(ctx);
  if (match) {
    return decisionFor(match.route, match.reason, "rule");
  }
  return defaultLocalRag("未命中确定性规则，默认采用局部混合检索与证据问答");
}

export interface RoutePlannerDeps {
  /** 仅用于规则未命中时的 `fast` 兜底分类；传入完整网关即可。 */
  fastGateway?: LlmGateway;
  signal?: AbortSignal;
}

/** An internal hint for answering LOCAL_RAG. Never a new IPC route or tool grant. */
export type DialogueHint = "follow_up" | "small_talk";

export interface RoutePlan {
  dialogue?: DialogueHint;
  decision: RouteDecision;
  /** 兜底分类实际产生的模型用量；规则命中或模型失败时为 undefined。 */
  classifier_usage?: AnswerUsage;
}

/** 兜底分类预算：只允许一次快速分类，不允许工具循环。 */
export const ROUTE_CLASSIFIER_BUDGET: ExecutionBudget = {
  model_tier: "fast",
  max_steps: 0,
  max_input_tokens: 2000,
  max_output_tokens: 256,
  timeout_ms: 15000,
};

const CLASSIFIER_STABLE_PREFIX = [
  "你是 Savalet（知侍）的路由分类器。只输出一个路由标签，不要解释，不要输出其他文字。",
  "可用标签：LOCAL_RAG（具体事实、单篇内容、文件或代码查询）；CORPUS_PROFILE（整个资料集合的主题、风格或结构）；WEB_SEARCH（公开资源推荐、联网检索）；AGENT_LOOP（跨时间对比、多步深挖、受控写笔记）。",
  "无法判断时输出 LOCAL_RAG。",
];

const DIALOGUE_CLASSIFIER = [
  ...CLASSIFIER_STABLE_PREFIX,
  "还可选 SMALL_TALK（日常分享、倾诉或只想聊天）、FOLLOW_UP（有上文，用户补充条件、质疑、追问或要求重说，仅凭对话与常识就能回答）。",
  "判断这一次要做的事，不按开场白分类。要求核对本地资料用 LOCAL_RAG，明确要求联网才用 WEB_SEARCH，涉及实际操作时不要选聊天标签。",
];

const CLASSIFIER_ROUTES: readonly RouteKind[] = [
  "DIRECT_QUERY",
  "LOCAL_RAG",
  "CORPUS_PROFILE",
  "WEB_SEARCH",
  "AGENT_LOOP",
];

function parseRouteLabel(text: string): RouteKind | null {
  const upper = typeof text === "string" ? text.toUpperCase().replace(/\bDIRECT QUERY\b/g, "DIRECT_QUERY") : "";
  const tokens = new Set(upper.match(/[\p{L}\p{N}_]+/gu));
  const labels = CLASSIFIER_ROUTES.filter((route) => tokens.has(route));
  return labels.length === 1 ? labels[0] ?? null : null;
}

/**
 * 完整路由：规则优先；未命中且提供 `fastGateway` 时做一次快速分类。
 *
 * 为守住“DIRECT_QUERY 必须 0 次模型调用”，模型兜底永远不允许返回 `DIRECT_QUERY`；
 * 若模型返回直出标签或不可用标签，则安全回退 `LOCAL_RAG`。
 */
export async function planRoute(
  ctx: RequestContext,
  deps: RoutePlannerDeps = {},
): Promise<RoutePlan> {
  const match = matchRouteByRules(ctx);
  if (match) {
    return { decision: decisionFor(match.route, match.reason, "rule") };
  }

  // 严格取证下，未命中显式操作的提问先查本地。避免把未命中的
  // 私人问题发给分类器，也避免模型将它重新解释为联网或工具任务。
  if (ctx.strict_grounding) {
    return { decision: defaultLocalRag("严格取证，先查可见范围内的本地依据") };
  }
  if (!deps.fastGateway || deps.signal?.aborted) {
    return {
      decision: defaultLocalRag("规则未匹配且未配置 fast 兜底模型，安全回退 LOCAL_RAG"),
    };
  }

  const message =
    typeof ctx?.message === "string" ? ctx.message.trim().slice(0, 1200) : "";
  // Only disclose whether a reply exists. The classifier gets no earlier text,
  // attachments, profile or search results. Reuse the existing single call.
  const allowDialogue = ctx.viewer.role === "owner" &&
    ctx.interaction_mode !== "work" && !ctx.session_window?.attachments_context && typeof ctx.message === "string" && ctx.message.length <= 1200;
  const hasContext = allowDialogue && hasReplyContext(ctx);
  try {
    const response = await deps.fastGateway.generate(
      {
        stable_prefix: allowDialogue ? DIALOGUE_CLASSIFIER : CLASSIFIER_STABLE_PREFIX,
        dynamic_suffix: [...(allowDialogue ? [hasContext ? "有上文" : "无上文"] : []), `用户问题：${message}`, "路由标签："],
      },
      { ...ROUTE_CLASSIFIER_BUDGET },
      deps.signal ? { signal: deps.signal } : undefined,
    );
    const label = response.text.trim().toUpperCase();
    if (allowDialogue && (label === "SMALL_TALK" || (label === "FOLLOW_UP" && hasContext))) {
      const followUp = label === "FOLLOW_UP";
      return {
        decision: decisionFor("LOCAL_RAG", followUp ? "根据对话上文接着回答" : "日常交流，跳过资料检索", "model"),
        dialogue: followUp ? "follow_up" : "small_talk",
        classifier_usage: response.usage,
      };
    }
    const route = /\b(?:SMALL_TALK|FOLLOW_UP)\b/.test(label) ? null : parseRouteLabel(response.text);
    if (!route || route === "DIRECT_QUERY") {
      return {
        decision: defaultLocalRag("兜底分类结果不可用，安全回退 LOCAL_RAG"),
        classifier_usage: response.usage,
      };
    }
    return {
      decision: decisionFor(route, "规则未高置信匹配，由 fast 模型兜底分类", "model"),
      classifier_usage: response.usage,
    };
  } catch {
    return {
      decision: defaultLocalRag("兜底分类失败，安全回退 LOCAL_RAG"),
    };
  }
}

export async function decideRoute(
  ctx: RequestContext,
  deps: RoutePlannerDeps = {},
): Promise<RouteDecision> {
  return (await planRoute(ctx, deps)).decision;
}
