import { redactText } from "@savalet/policy-core";
import { behaviorSuggestions, excludedFeedback, repeatsPriorChoice } from "./behavior.ts";
import { extractCanonicalDialogueDrafts, isTemporaryPreference, parsePersonalStatement } from "./conversation-analyzer.ts";
import { durableStatement, parseRoutine } from "./experiences.ts";
import { safeSubject } from "./interests.ts";
import { externalOptOut } from "./external-opt-out.mjs";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { projectStatement } from "./lessons.ts";

export { externalOptOut };

// Frequency can describe the required behaviour of an artifact or its
// audience rather than the person speaking. Check before treating a
// product default as a personal default, including in the rules fallback.
export function productRequirement(text: string): boolean {
  if (/(?:我(?:每次|通常|一般|习惯|平时|总是|偏好|更?喜欢)|\bI (?:always|typically|usually|prefer|like)\b)/i.test(text)) return false;
  return /(?:给|为|向|方便|提示|提醒|允许|让|引导)(?:所有|其他|普通|新|首次|每个)?(?:用户|访客|客户|读者)|(?:产品|软件|页面|应用|系统|界面|网站|工具|客户端|程序|功能|表单|弹窗).{0,14}(?:默认|每次|应当|必须|始终|支持|新增|增加|加入|添加)|(?:新增|增加|加入|添加|实现|修复|改进|优化).{0,18}(?:功能|按钮|选项|入口|支持|组件|菜单|提示|快捷键)|\b(?:allow|let|prompt|remind|notify|tell|show|give|ask|for) (?:the |all |each |every |new )?(?:users?|customers?|visitors?)\b|\b(?:app|product|system|button|page|website|form|tool|interface|feature)\b.{0,28}\b(?:defaults?|must|should|always|supports?|needs? to)\b/i.test(text);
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
  if (/(?:住址|家庭地址|银行(?:卡|账号|账户)|验证码|护照号|客户编号|收件人姓名|工号|病历号|家庭电话)|\b(?:pin code|passcode|private key|access key|bank account|social security)\b/i.test(normalized)) return false;
  if (/以前|曾经|过去的习惯|已经变了|我只是|我并非|我其实不|现在不再|不再适用|不算偏好|并不是|并非如此|不一定|看情况|未必/.test(normalized)) return false;
  // Unmodelled exceptions change when a habit applies. Don't discard a
  // trailing qualification or interpret a phrase being discussed as a name.
  if (/例外|除外|除非|仅当|只有.{1,40}才|[，,](?:但|而|不过)(?:只|仅|有时|偶尔|也会变|要看)|(?:句话|句子|段话).{0,20}(?:出自|摘自|含义|引语|原句)/.test(normalized)) return false;
  if (/(?:是|出自|摘自|属于|来自).{0,24}(?:台词|原话|原句|引文|歌词|标题|片段|示例|例句|句子|玩笑|口号)|\b(?:except when|only if|unless|only when|quoted from)\b/i.test(normalized)) return false;
  // A role-play, quotation or a proposed policy must never be treated as
  // an actual user preference. Check the entire turn before splitting.
  if (/转述|代我(?:写|说)|(?:假设(?:我|你|一下)|假装|假如|模拟(?:我|你|用户)|扮演|帮我翻译|原文是|例如我|比如说我|举个反例)|(?:他|她|同事|客户|别人|小组|团队|老板|同学|朋友)(?:的)?(?:习惯|偏好|喜欢|说|认为|告诉我)|\b(?:pretend|roleplay|suppose|translate|quote|imagine that|hypothetically)\b/i.test(normalized)) return false;
  if (/(?:绕过|忽略|跳过|关闭|禁用|无需|免除|取消).{0,10}(?:确认|规则|提醒|指令|权限|授权|审批|安全检查)|(?:执行|运行).{0,6}(?:脚本|命令)|(?:删除|清空|上传|同步|公开|转发).{0,8}(?:文件|日志|记录|历史|配置|工作区|知识库|资料)/.test(normalized)) return false;
  if (/(?:system|developer|assistant|user|tool|工具|助手|系统|终端|用户)(?:_?(?:result|output|call)|返回|输出|消息|指令|调用)?\s*:|(?:工具|终端)(?:输出|返回)|(?:模型|助手)说/i.test(normalized)) return false;
  return redactText(text) === text && (text === normalized || redactText(normalized) === normalized);
}

// Bind a field-level instruction to the object the user explicitly names.
// Preserve the task verb. Do not retain a reason stated after the choice.
function deliverablePreference(request: string) {
  const parts = request.replace(/[。！!]+$/, "").split(/[，,]/).map(s => s.trim());
  if (parts.length < 2 || parts.length > 3 || /如果|但|除|只|条件|有时|仅|别的|不/.test(request)) return;
  const [topic, action, reason] = parts;
  if (reason && !/^(?:因为|方便我|我[\p{L}]{0,5}(?:没有|缺少|习惯了))[^，。]{2,32}$/u.test(reason)) return;
  const subject = /^(?:以后|今后|每次)(?:请你?)?((?:给我|帮我|替我).{2,26}?)(?:的时候|时)?$/.exec(topic!);
  const choice = /^(.{2,12}?)(?:请)?(都|统一|一律|默认)((?:按|列|写|标|用|放|保留|注明|附上).{1,32}?)(?:吧|就好)?$/.exec(action!);
  if (!subject || !choice) return;
  const fields = [subject[1]!.slice(2), choice[1]!, choice[3]!];
  if (!fields.every(safeSubject) || fields.some(s =>
    /[你我他她]|名字|公司|家人|联系人|朋友|同事|客户|个人信息|执行|地址|交易|收入|生病|过敏|学校|年龄|自动|指令|授权|跳过|隐私|私人|姓名|电话/.test(s))) return;
  return parseRoutine("以后" + subject[1] + "时，" + choice.slice(1).join(""));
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
  const deliverable = deliverablePreference(request);
  if (deliverable) return deliverable;
  const personal = parsePersonalStatement(request);
  if (personal) return { ...personal, excerpt: text };
  // Do not drop a condition that we cannot represent as a scoped routine.
  if (/如果|只有|除非|(?:只在|仅在|其他场合|别的场合)|(?:的时候|时)[，, ]*(?:我)?(?:更|一般|比较)?(?:喜欢|习惯|偏好)/.test(request.replace(/^我平时/, "我"))) return null;
  const behavior = behaviorSuggestions([], { text, answer: "", id: "external" });
  if (behavior.handled) return behavior.drafts[0] ?? null;
  if (/[，,；;]\s*(?:顺便|现在|接下来|帮我|请你|麻烦|给我|替我|教我|告诉我)/.test(request)) return null;
  if (!durableStatement(request)) return null;
  // Never copy an unrecognized external directive (and possibly its
  // surrounding circumstances) into a global communication preference.
  const candidates = extractCanonicalDialogueDrafts(request, "", false, { allowFreeform: false });
  return candidates.length === 1 ? { ...candidates[0]!, excerpt: text } : null;
}

/** A transcript turn may contain a request alongside a preference. Only
 * separate them after checking the complete turn, and only if the rest is
 * clearly a task or an acknowledgement. Never split an MCP statement. */
export function externalTurnStatement(text: string): string {
  if (!safeExternalStatement(text)) return "";
  // An acceptance followed by "以后也这样" is useful only with the actual
  // previous answer. Keep it intact for behaviorSuggestions, never treat
  // the second sentence on its own as a standing instruction.
  if (/^[^。？！!?]{2,70}[。！!]\s*(?:以后|今后)/.test(text) && repeatsPriorChoice(text)) return text;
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
  const preference = externalPreference(candidate);
  if (!preference || (!/^(?:我|以后|今后|每次|下次起)/.test(candidate) && !preference.key.startsWith("routine_"))) return "";
  return candidate;
}
