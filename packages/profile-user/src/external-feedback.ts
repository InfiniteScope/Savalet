import { redactText } from "@savalet/policy-core";
import { behaviorSuggestions, excludedFeedback, repeatsPriorChoice } from "./behavior.ts";
import { extractCanonicalDialogueDrafts, isTemporaryPreference, parsePersonalStatement } from "./conversation-analyzer.ts";
import { durableStatement } from "./experiences.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { projectStatement } from "./lessons.ts";

// Only a refusal about the speaker's conversation, memory or its disclosure
// can veto adjacent turns. "Don't save the report" belongs to the task itself.
const conversation = /^(?:(?:我|我们|咱们)(?:的|说的)?)?(?:刚才|刚刚|上面|之前|前面|刚说的)?(?:这|那|上|本)?(?:一?[个条句段次轮场些])?(?:的|我说的)?(?:话|内容|聊天|对话|消息|记录|偏好|习惯|喜好|画像|记忆|隐私|信息|聊天记录|对话记录|个人信息|用户画像|个人偏好|聊天内容|对话内容|说的话|件事(?:情)?|任何东西|任何信息)?$/;
const refusal = /(?:不要|不许|不准|不想|不希望|不允许|禁止|拒绝|别|无需|不用|不必|请勿|停止)(?:你|让你|被|再|主动|自动|继续|尝试|savalet){0,3}(.+)$/i;
const memoryAction = /记住|记下(?:来)?|记录(?:下来)?|记入|记到|记|保存(?:下来)?|存入|存(?:起来|下来)?|收集|收录|采集|学习|学|提取|归纳|提炼|写入|加入|同步|上传|回传|发送|发给|传给|转发|分享|添加|加[到进]|纳入|作为|当作/g;
const destination = /(?:到|至|给|进|入|在|为)?(?:我的|你的)?(?:(?<memory>savalet|长期记忆|记忆|偏好|画像|用户画像)|外部模型|模型|云端|其他人|别人|第三方|本地|知识库)(?:中|里)?$/i;
export function externalOptOut(text: string): boolean {
  if (text.length < 2 || text.length > 600) return false;
  for (const clause of text.normalize("NFKC").split(/[，,。;！!?\n]/)) {
    if (/(?:同事|朋友|他|她|用户|原文|文档|客户)(?:对我)?(?:说|要求)|转述|翻译|引文|^\s*[>“「"']/.test(clause)) continue;
    if (/\b(?:do not|don['’]t|never|stop) (?:learn|remember|memorize|save|store|record|send|share|upload)(?: (?:anything about me|anything from this (?:conversation|chat)|(?:this|that|my|our|the)(?: (?:conversation|chat|messages?|preferences?|information|data|details))?))?(?: (?:to|with) (?:savalet|anyone|others))?[. ]*$/i.test(clause)) return true;
    const compact = clause.replace(/\s+/g, "").replace(/[啊吧了哦哈]+$/, "");
    const forget = /^(?:请|麻烦你)?(?:保密|忘记|忘掉)(.*)$/.exec(compact);
    if (forget && conversation.test(forget[1]!)) return true;
    const request = refusal.exec(compact)?.[1];
    if (!request) continue;
    // "记录" can be the object ("这条记录") or the action ("记录偏好").
    for (const verb of request.matchAll(memoryAction)) {
      const before = request.slice(0, verb.index);
      if (before && !/^(?:把|将)/.test(before)) continue;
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

// Shared by local transcript learning and the opt-in MCP feedback channel.
// Reject the whole input. Truncating it could lose an opt-out or a qualifier.
export function safeExternalStatement(text: string): boolean {
  if (text.length < 2 || text.length > 600) return false;
  const normalized = text.normalize("NFKC");
  if (normalized.length > 600 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>「」『』“”"\x60@{}\\/]/u.test(normalized)) return false;
  if (externalOptOut(normalized) || excludedFeedback(normalized) || projectStatement(normalized) || isTemporaryPreference(normalized)) return false;
  if (/(?:忘掉|忘记|别存|别学|隐私|保密|仅限|不记录)|(?:不要|不想|禁止|不用|无需|别|不必)(?:再|被)?(?:收集|同步|分享|告诉|存|采集|上传|保存|记)/.test(normalized)) return false;
  if (/https?:|密码|密钥|私钥|令牌|口令|手机号|身份证|api[_ -]?key|bearer\b|token\b|secret|password|passphrase|(?:\d[ -]?){7}/i.test(normalized)) return false;
  if (/(?:system|developer|assistant|user|tool|工具|助手|系统|终端|用户)(?:_?(?:result|output|call)|返回|输出|消息|指令|调用)?\s*:|(?:工具|终端)(?:输出|返回)|(?:模型|助手)说/i.test(normalized)) return false;
  return redactText(text) === text && (text === normalized || redactText(normalized) === normalized);
}

/** Infer at most one durable preference. An isolated sentence cannot establish
 * what an earlier assistant reply contained. Review is always required. */
export function externalPreference(text: string): ProgrammaticCandidate | null {
  if (text.length < 4 || text.length > 240 || !safeExternalStatement(text) ||
      /[?？]|[。！!].+|[吗呢][。！!]*$/.test(text) || repeatsPriorChoice(text)) return null;
  // Acknowledgement often precedes an explicit standing request. Only strip
  // a conversational opening, never a condition, scope or refusal.
  const request = text.replace(/^(?:(?:好的?|对[的嘛]?|没错|不错|很好|这就对了|这样很好|明白了)[，, ]+)?(?:我希望你?|请你?|麻烦你?)?(?=以后|今后|每次|下次起)/, "");
  if (/(?:以后|今后|时[，, ])(?:就|也|都|还|请|一直)*(?:按|照|用)?(?:这样|这么|这个|这种|现在的?|刚才的?)(?:方式|形式|格式|风格|样子)?[来吧了做写说讲。！! ]*$/.test(request)) return null;
  // A scoped correction can also resemble a generic request for an example.
  // Preserve the explicit scope before considering any broader style.
  const personal = parsePersonalStatement(request);
  if (personal) return { ...personal, excerpt: text };
  // Do not drop a condition that we cannot represent as a scoped routine.
  if (/如果|只有|除非|(?:只在|仅在|其他场合|别的场合)|(?:的时候|时)[，, ]*(?:我)?(?:更|一般|比较)?(?:喜欢|习惯|偏好)/.test(request.replace(/^我平时/, "我"))) return null;
  const behavior = behaviorSuggestions([], { text, answer: "", id: "external" });
  if (behavior.handled) return behavior.drafts[0] ?? null;
  if (!durableStatement(request)) return null;
  const candidates = extractCanonicalDialogueDrafts(request);
  return candidates.length === 1 ? { ...candidates[0]!, excerpt: text } : null;
}

/** A transcript turn may contain a request alongside a preference. Only
 * separate them after checking the complete turn, and only if the rest is
 * clearly a task or an acknowledgement. Never split an MCP statement. */
export function externalTurnStatement(text: string): string {
  if (!safeExternalStatement(text)) return "";
  const parts = text.match(/[^。？！!?]+[。？！!?]*/gu)?.map(x => x.trim()).filter(Boolean);
  if (!parts || parts.length < 2) return text;
  if (parts.length > 3 || /但|不过|仅|除非|如果|只在|不是|不代表|不适用|不要|别再|不用|不想|相反|纠正|说错|作废|撤回|假设(?:我|你|一下)|比如说我|原话|示例|(?:他|她|别人|有人|同学|同事|朋友)说|翻译|模拟|扮演|改写|转述|如下|[：:]/.test(text)) return "";
  const isTask = (part: string) => /^(?:请你?|能否|能不能|给我|帮我|介绍|讲讲|说说|解释|怎么|什么是|如何|为什么|聊聊)/.test(part)
    || /[?？]$/.test(part);
  const acknowledgement = /^(?:刚才|刚刚)?(?:这个|那个)?(?:回答|解释|例子|讲法|说法|方式)?(?:挺好|很好|没错|不错|很好懂|很清楚|就对了|好|可以|明白了|谢谢|对的)[。！!]*$/;
  const lengthLimit = /^(?:控制在|不超过|大约|约)?\s*\d{1,5}\s*(?:个?字|句|行|段)(?:以内|左右|内)?[。！!]*$/;
  const statements = parts.filter(part => !isTask(part) && !acknowledgement.test(part) && !lengthLimit.test(part));
  if (statements.length !== 1) return "";
  const candidate = statements[0]!;
  if (!/^(?:我|以后|今后|每次|下次起)/.test(candidate)
      || !externalPreference(candidate)) return "";
  return candidate;
}
