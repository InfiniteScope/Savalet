import { cancel, localOnly, roleOther } from "./fragment-signals.ts";
import { reviewable } from "./history-context.ts";
import { safeHistoryText, stagedVoice, temporaryChoice } from "./preference-evidence.ts";

// Only after a unique, independently verified change event. A replacement
// is still a draft. Ambiguous or unsafe text cannot supply a new value.
export function replacementValue(text: string): string | undefined {
  if (!safeHistoryText(text, 256) || !reviewable(text) || stagedVoice(text) || localOnly.test(text) ||
      temporaryChoice.test(text) || roleOther.test(text) ||
      /[？?<>「」“”"{}]|假如|如果|考虑|暂时|可能|或许|能否|好像|试试|是否|别改|别换|不想|不要|不用(?:改|换)|没(?:有)?(?:改|换)|\b(?:maybe|might|if|not|don['’]t|could|should|trial)\b/iu.test(text)) return;
  const choices = [...text.matchAll(/(?:改(?:为|用|成|选)|换(?:成|用|为)|(?:现在|以后|往后|今后|从现在起)[^，。！；,;!\n]{0,18}?(?:优先选|更喜欢|选用|只选|都选)|\b(?:switch(?:ed)? to|now prefer|change(?:d)? (?:it )?to)\s+)\s*([^，。；！,;!\n]+)/giu)];
  if (choices.length !== 1) return;
  const value = choices[0]![1]!.trim().replace(/(?:吧|了|啦|哦|哈|呀|呢|[.])$/u, "").trim();
  if (value.length < 1 || value.length > 56 || cancel.test(value) ||
      /(?:之前|以前|原来|照旧|这个|那个|上次|刚才|一样|其他|别的|或者|还是|可以|同时|再把|不再|不要|不想|别再|暂定|按此|^\d+个$|\b(?:or|same|previous|instead of|this|that|then|and)\b)/iu.test(value)) return;
  return value;
}
