// Only a refusal about the speaker's conversation, memory or its disclosure
// can veto adjacent turns. "Don't save the report" belongs to the task itself.
const conversation = /^(?:(?:我|我们|咱们)(?:的|说的)?)?(?:刚才|刚刚|上面|之前|前面|刚说的)?(?:这|那|上|本)?(?:一?[个条句段次轮场些])?(?:的|我说的)?(?:话|内容|聊天|对话|消息|记录|偏好|习惯|喜好|画像|记忆|隐私|信息|聊天记录|对话记录|个人信息|用户画像|个人偏好|聊天内容|对话内容|说的话|件事(?:情)?|任何东西|任何信息)?$/;
const refusal = /(?:不要|不许|不准|不想|不希望|不允许|禁止|拒绝|别|无需|不用|不必|请勿|停止)(?:你|让你|被|再|主动|自动|继续|尝试|savalet){0,3}(.+)$/i;
const memoryAction = /记住|记下(?:来)?|记录(?:下来)?|记入|记到|记|留存|保留|保存(?:下来)?|存入|存(?:起来|下来)?|收集|收录|采集|学习|学|训练|提取|归纳|提炼|写入|写进|加入|同步|上传|回传|发送|发给|传给|转发|分享|添加|加[到进]|纳入|作为|当作|(?:做|建立|生成|完善)(?=(?:用户|个人)?画像)/g;
const destination = /(?:到|至|给|进|入|在|为)?(?:我的|你的)?(?:(?<memory>savalet|长期记忆|记忆|偏好|画像|用户画像|个人资料|个人档案|我的资料)|外部模型|模型|云端|其他人|别人|第三方|本地|知识库)(?:中|里)?$/i;
const prelude = /^(?:请你?|麻烦你?)?(?:不要|请勿|别|不得)(?:记录|保存|学习|记住|收集|提取)(?:以下|接下来|后面)(?:的)?(?:内容|对话|偏好|聊天|消息|信息)(?:$|:)/;
export function externalOptOut(text) {
  if (typeof text !== "string" || text.length < 2) return false;
  for (const [raw] of text.matchAll(/[^，,.。;；！!?？\r\n]+/gu)) {
    // Long prompts are never learned. Inspect their final request as well as
    // separate clauses without applying the full grammar to a pasted file.
    if (raw.length > 600 && prelude.test(raw.slice(0, 100).normalize("NFKC").replace(/[\s\p{Cf}]/gu, ""))) return true;
    const clause = raw.slice(-600).normalize("NFKC").replace(/\p{Cf}/gu, "");
    if (!/不|禁|拒|别|无|勿|停|忘|保密|don|do |never|stop|leave|keep/i.test(clause)) continue;
    if (/(?:同事|朋友|他|她|用户|原文|文档|客户)(?:对我)?(?:说|要求)|转述|翻译|引文|^\s*[>“「"']/.test(clause)) continue;
    if (/\b(?:do not|don['’]t|never|stop) (?:learn(?: from)?|remember|memorize|save|store|keep|record|send|share|upload)(?: (?:anything about me|anything from this (?:conversation|chat)|(?:this|that|my|our|the)(?: (?:conversation|chat|messages?|preferences?|information|data|details))?))?(?: (?:(?:to|with) (?:savalet|anyone|others)|in (?:your )?memory))?[. ]*$/i.test(clause)) return true;
    if (/\b(?:do not|don['’]t|never) use (?:this|that|my (?:messages|data)|this (?:chat|conversation)) (?:for (?:training|learning|profiling)|to (?:train|learn|profile me))[. ]*$/i.test(clause)) return true;
    if (/\b(?:leave|keep) (?:this|that|it|this (?:chat|conversation|message)) out of (?:(?:my|your) )?(?:profile|memory|history|records?)[. ]*$/i.test(clause)) return true;
    const compact = clause.replace(/\s+/g, "").replace(/[啊吧了哦哈]+$/, "");
    if (prelude.test(compact)) return true;
    if (/^(?:我|请你?|麻烦你)?(?:希望|要求)?(?:这些话|这段(?:话|聊天|对话|内容|记录|信息)|本次对话|刚才说的|这(?:个|条)偏好)(?:请)?(?:不要|别|不许|不用|不需要|不想|不)(?:再|被|让你|拿来|用来|用于|拿去|用作|作为){0,3}(?:训练|学习|提取|总结|归纳|保存|记录|记住|记忆|提炼|写进|计入|进入)(?:我的?|的|用户|个人|长期|偏好|画像|记忆|里|中){0,6}$/.test(compact)) return true;
    const forget = /^(?:请|麻烦你)?(?:保密|忘记|忘掉)(.*)$/.exec(compact);
    if (forget && conversation.test(forget[1])) return true;
    const request = refusal.exec(compact)?.[1];
    if (!request) continue;
    // "记录" can be the object ("这条记录") or the action ("记录偏好").
    for (const verb of request.matchAll(memoryAction)) {
      const before = request.slice(0, verb.index).replace(/(?:用来|用于|拿去|拿来|进行|去做)$/, "");
      if (before && !/^(?:把|将|拿)/.test(before)) continue;
      const rest = request.slice(verb.index + verb[0].length);
      const target = destination.exec(rest);
      // Ordinary editing verbs need a memory destination. "Don't add this
      // sentence to the report" should not opt an entire conversation out.
      if (/^(?:添加|加[到进]|纳入|作为|当作)$/.test(verb[0]) && !target?.groups?.memory) continue;
      const after = target ? rest.slice(0, target.index) : rest;
      if (conversation.test(before.slice(1)) && conversation.test(after)) return true;
    }
  }
  return false;
}
