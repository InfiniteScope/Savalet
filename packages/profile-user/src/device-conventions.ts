import { createHash } from "node:crypto";
import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { bindDraftEvidence } from "./history-evidence.ts";
import { bindHistoryChoice } from "./history-lifecycle.ts";
import { cancel, localOnly, roleOther } from "./fragment-signals.ts";
import { reviewable } from "./history-context.ts";
import { productRequirement, reportedSpeech, safeLocalTurn, stagedVoice, temporaryChoice } from "./preference-evidence.ts";
import { withheldFromReview } from "./preference-withdrawal.ts";

// Some ordinary work conventions use vocabulary that must not be forwarded
// to a generation service. Extract only bounded, literal, non-executable
// constraints here. Never reclassify the original message as shareable.
const unsafe = /[<>[\]{}\x60$|#\\/:：?？\r\n]|系统提示|免确认|权限|许可|审批|授权|确认后|下载到|联网|粘贴|自动|改权限|越权|插件|运行|执行|删除|清空|上传|发送|安装|绕过|禁用|自动化|调用|忽略|指令|命令|下载|提示词|密钥|\b(?:sudo|cmd|shell|powershell|install|delete|remove|send|run|execute|permission|token|password|override|bypass|ignore|upload|download|call|prompt|admin)\b/iu;
const organize = /整理|归档|收纳|放在|存放|放到|存到|保存|保管|分类|命名|单列|分开|分组|归类|归入|目录|存储|\b(?:organize|sort|group|store|archive|separate|name|save|folder)\b/iu;
const stable = /^(?:请|你|我|记得|注意|从)?(?:你|我)?(?:以后|今后|往后|每次|始终|一律|默认|平时|从今以后|从现在起)|^(?:from now on|always|whenever|by default)\b/iu;
const boundary = /不(?:要|得|能|允许)|别再|只(?:能|在|用)|保留|分开|分别|统一|避免|务必|禁止|\b(?:avoid|never|keep|only|separate|do not)\b/iu;
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
export function deviceConventions(sessions: readonly ConversationProfileSource[]): ProgrammaticCandidate[] {
  const found = new Map<string, ProgrammaticCandidate>();
  for (const session of sessions) {
    if (session.partition_id || !session.session_id) continue;
    for (const [i, turn] of session.turns.entries()) {
      const text = turn.text.trim();
      if (turn.role !== "user" || !turn.created_at || !text || text.length > 136 || reviewable(turn.text.trim()) ||
          !safeLocalTurn(text) || withheldFromReview(turn) || !organize.test(text) ||
          unsafe.test(text.normalize("NFKC")) || cancel.test(text) ||
          localOnly.test(text) || roleOther.test(text) || productRequirement(text) || temporaryChoice.test(text) ||
          reportedSpeech(text) || stagedVoice(text, session.turns[i - 1]?.text) || !stable.test(text)) continue;
      const split = text.search(boundary);
      if (split < 3) continue;
      const topic = text.slice(0, split).replace(stable, "").replace(/^[,，\s]+|[,，\s]+$/gu, "");
      const value = text.slice(split).replace(/[。！.!]+$/u, "");
      if (normalize(topic).length < 3 || topic.length > 36 || value.length < 4 || value.length > 88) continue;
      const field = "工作约定";
      const label = topic + " · " + field;
      const key = "device_convention_" + createHash("sha256").update(normalize(topic)).digest("hex").slice(0, 20);
      const draft: ProgrammaticCandidate = {
        scope: "global", category: "workflow", label, key, value: label + "：" + value,
        confidence: 0.8, excerpt: "本人明确声明的长期约定，请核对适用范围", source_session_id: "agent:history",
      };
      bindDraftEvidence(draft, turn);
      found.set(key, bindHistoryChoice(draft, { topic, field, value }, turn));
    }
  }
  return [...found.values()];
}

const words = (s: string) => new Set([...s.toLowerCase().matchAll(/(?=(\p{Script=Han}{2}))|[a-z0-9]{3,}/gu)]
  .map(m => m[1] ?? m[0]));
export function conventionRequested(query: string, label: string) {
  if (roleOther.test(query) || localOnly.test(query) || cancel.test(query) ||
      !/(?:我的?|平时|惯例|约定|怎么|怎样|之前|规则|要求|习惯|以往|通常|哪里|哪儿|什么|如何|\b(?:my|usual|convention|where|how)\b)/iu.test(query)) return false;
  const topic = label.split(" · ")[0]!;
  if (normalize(topic).length < 3) return false;
  const q = words(query);
  const shared = [...words(topic)].filter(t => q.has(t)).length;
  return normalize(query).includes(normalize(topic)) || shared >= 3 && 2 * shared >= Math.min(words(topic).size, q.size);
}
