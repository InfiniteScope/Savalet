import { safeExternalStatement } from "./external-statement.ts";
import { behaviorSuggestions, repeatsPriorChoice } from "./behavior.ts";
import { extractCanonicalDialogueDrafts, parsePersonalStatement } from "./conversation-analyzer.ts";
import { durableStatement, parseRoutine } from "./experiences.ts";
import { safeSubject } from "./interests.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
export { safeExternalStatement };
export { externalOptOut } from "./external-opt-out.mjs";
export { productRequirement } from "./preference-evidence.ts";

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
