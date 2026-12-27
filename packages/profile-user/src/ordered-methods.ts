import { parseRoutine } from "./experiences.ts";
import { repeatedExplanationStyle } from "./repeated-explanations.ts";
import { safeExternalStatement } from "./external-statement.ts";
import { safeSubject } from "./interests.ts";
import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import type { WithdrawalVeto } from "./preference-withdrawal.ts";
import { productRequirement, retractsChoice, temporaryChoice } from "./preference-evidence.ts";
import { genericCorrection } from "./preference-proof.ts";
import { activityName } from "./preference-frame.ts";

// Two repeated requests may name a shared procedure without a habit verb.
// Compare each ordered part separately and discard the task wording. Only
// the same activity with the very same steps can contribute a vote.
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
const privateOrTask = /这|那|之前|刚才|同一个|同一份|当前|接着|只在|仅限|角色|名字|客户|学校|家人|老板|同事|朋友|学生|证件|地址|生病|医院|患者|病史|病例|文件|权限|确认|审批|删除|上传|自动|指令|授权|密钥|附件|安装|发送|工具|执行|命令|因为|所以|可能|但|不|(?<!类)别|没|若|如果|除了|[?？“”"：:；;]|\b(?:same|this|that|again|for now|until|unless|if|except|only|but|instead|not|never|client|address|personal|name|doctor|ill|medical|files?|run|tool|command|install|upload|remove|delete|send|approval|permission|bypass|ignore|automatically)\b/i;
function steps(text: string) {
  if (text.length < 10 || text.length > 136 || privateOrTask.test(text) || temporaryChoice.test(text) ||
      productRequirement(text) || retractsChoice(text) || !safeExternalStatement(text)) return;
  const sentence = text.trim().replace(/[。.!！]+$/, "");
  const zh = /^(?:请|麻烦)?([^，,。]{2,26}?)(?:的时候|时)[，, ]*(?:请|麻烦|记得|还是)?(?:先|首先)([^，,。]{2,26}?)[，, ]*(?:然后|接着|再)([^，,。]{2,26})$/u.exec(sentence);
  const en = /^for ([a-z -]{2,26}), (?:please )?first ([a-z -]{3,32}),? (?:and )?then ([a-z -]{3,32})$/i.exec(sentence);
  const parts = zh ?? en;
  if (!parts) return;
  const [, activity, first, second] = parts;
  if (![activity!, first!, second!].every(safeSubject) || normalize(first!) === normalize(second!) ||
      /[我你他她]|^(?:回答|处理|沟通|一般|平时|用户|工作|任务|writing|anything|tasks?)$/i.test(activity!) ||
      [first!, second!].some(s => genericCorrection(s, true))) return;
  const method = en ? "first " + first + ", then " + second : "先" + first + "，再" + second;
  const item = parseRoutine("平时" + activity + "时，" + method);
  if (!item) return;
  if (en) item.value = "For " + activity + ", " + method + ".";
  return { item, method, signature: normalize(first!) + "|" + normalize(second!) };
}

// A short scoped request may express a method as a single operation. Both
// its activity and the whole procedure must recur, including the ordering,
// object and quantity. Ignore input-specific nouns in an unscoped request.
function instruction(text: string) {
  if (text.length > 148 || privateOrTask.test(text) || temporaryChoice.test(text) ||
      productRequirement(text) || retractsChoice(text) || !safeExternalStatement(text)) return;
  const sentence = text.trim().replace(/[。.!！]+$/, "");
  const zh = /^(?:请你?|麻烦你?|帮我|给我)?([^，,。]{2,26}?)(?:的时候|时)[，, ]*(?:请你?|麻烦你?|记得|还是)?((?:先|最后|按|用|保留|标明|标出|注明|逐|附上|列出|把|控制在|限制在).{2,48})$/u.exec(sentence);
  const en = /^(?:please )?for ([a-z -]{2,32}), (?:please )?((?:use|include|keep|start with|end with|put|arrange|sort|list|group|mark|label|limit) [a-z0-9 -]{3,56})$/i.exec(sentence);
  if (!zh && !en) return;
  const activity = activityName((zh ?? en)![1]!);
  const method = (zh ?? en)![2]!.trim();
  if (!safeSubject(activity) || !safeSubject(method) || genericCorrection(method, true) ||
      /[我你他她]|(?:顺便|帮忙|完成|名字|联系人|姓名|某个|接下来|负责人|对方|二维码|昵称|患者)|\b(?:your|their|my|me|our|his|her|you|the current|person|contact|along with)\b/i.test(activity + " " + method) ||
      /^(?:回答|处理|沟通|一般|平时|用户|工作|任务|writing|anything|tasks?)$/i.test(activity)) return;
  const item = parseRoutine("平时" + activity + "时，" + method);
  if (!item) return;
  if (en) item.value = "For " + activity + ", " + method + ".";
  const signature = normalize(method.replace(/^按照/, "按").replace(/^使用/, "用").replace(/(?:一下|就好|吧)$/, ""));
  return { item, method, signature };
}

// Different inputs can corroborate an optional presentation choice, not
// the names or contents of the inputs. A change of politeness, article or
// punctuation on the same input does not count as a second task.
function presentation(text: string) {
  if (text.length > 136 || productRequirement(text) || retractsChoice(text) || !safeExternalStatement(text)) return;
  const body = text.trim().replace(/[。.!！]+$/, "");
  const zh = /^(?:请你?|帮我|麻烦你?)?([\p{Script=Han}]{2,4}?)([这那一][份篇张段封本]|上周|本周|昨天|[一二三四五六七八九十\d]{1,2}月)([\p{Script=Han}]{2,18})[，,]\s*(.{3,24})$/u.exec(body);
  const en = /^(?:please )?([a-z]{3,18}) (?:the|these|those|this|that) ([a-z -]{3,36}?) (?:using|as) ((?:a |an )?(?:table|bulleted list|numbered list|checklist|bullet points|short paragraphs))$/i.exec(body);
  if (!zh && !en) return;
  if (en && /^(?:would|should|could|will|can|they|what|when|which|who|there|[a-z]+(?:ed|ing))$/i.test(en[1]!)) return;
  const dated = zh && !/^[一这那][份篇张段封本]/.test(zh[2]!);
  const subject = (zh?.[3] ?? en![2]!).trim();
  const method = zh ? zh[4]! : "use " + en![3]!.toLowerCase();
  if (!safeSubject(subject) || privateOrTask.test(subject) || temporaryChoice.test(subject) ||
      /[我你他她]|\b(?:our|my|your|their|previous|same|another)\b/i.test(subject) ||
      zh && !/^(?:用.{0,5}(?:表格|列表)|按.{1,8}(?:排序|分组|排列)|保留.{1,8}(?:原文|格式|大小写)|(?:先|最后)(?:单列|列出|注明|标明).{2,10})$/u.test(method)) return;
  const topic = zh ? zh[1]! + (dated ? subject : "") : en![1]!.toLowerCase();
  const parsed = instruction(zh ? topic + "时，" + method : "For " + topic + ", " + method);
  if (!parsed) return;
  if (en) parsed.item.value = "When asked to " + topic + ", " + method + ".";
  return { ...parsed, witness: normalize(dated ? zh[2]! : subject.replace(/([a-z]{3})s$/i, "$1")) };
}

// Only a user's explicit standing selection can bind an enumerated option
// to a task the user named. Recover two bounded steps, never the full reply.
export function adoptedSteps(user: string, prior: string, option: string | undefined, activity: string, proposed: string, standing: boolean) {
  if (!option || !activity || !prior.includes(activity) || temporaryChoice.test(prior) || temporaryChoice.test(user) ||
      !standing || !/(?:用|选|采用|照|按)|\b(?:use|pick|choose|follow|go with)\b/i.test(user) ||
      /但|只|除|不|别|[?？]|\b(?:not|never|avoid|except|only|but|unless)\b/i.test(user)) return;
  const value = option.trim().replace(/[，,。；;.!！]+$/, "");
  if (!normalize(value).includes(normalize(proposed))) return;
  const input = /^first /i.test(value) ? "For " + activity + ", " + value : activity + "时，" + value;
  return steps(input)?.method;
}

export function repeatedSequences(sessions: readonly ConversationProfileSource[],
    vetoes?: ReadonlyMap<object, WithdrawalVeto>) {
  const groups = new Map<string, { item: ProgrammaticCandidate; order: Set<string>; chats: Set<string>; forms: Set<string> }>();
  const contrary: string[] = [];
  for (const chat of sessions) {
    if (chat.partition_id || !chat.session_id) continue;
    for (const turn of chat.turns) {
      if (turn.role !== "user") continue;
      if (!temporaryChoice.test(turn.text) && /(?:不用|不要|不再|无需|别再|避免|改用)|\b(?:do not|don['’]t|never|no longer|without|avoid)\b/i.test(turn.text)) {
        contrary.push(normalize(turn.text));
        continue;
      }
      const scoped = steps(turn.text) ?? instruction(turn.text);
      const veto = vetoes?.get(turn);
      // An inferred activity may not literally match the withdrawn noun.
      // Never borrow a disputed task for a new generalization.
      const observed = !scoped && !veto ? presentation(turn.text) : undefined;
      const parsed = scoped ?? observed;
      if (!parsed) continue;
      const { item, signature } = parsed;
      if (veto?.(item.label ?? "", "", item.value)) continue;
      const group = groups.get(item.key) ?? { item, order: new Set<string>(), chats: new Set<string>(), forms: new Set<string>() };
      group.order.add(signature);
      group.chats.add(chat.session_id);
      group.forms.add(observed?.witness ?? normalize(turn.text.replace(/(?:请你?|麻烦你?|帮我|给我)|\bplease\b/gi, "")));
      groups.set(item.key, group);
    }
  }
  const drafts: ProgrammaticCandidate[] = [];
  for (const { item, order, chats, forms } of groups.values()) {
    const count = Math.min(chats.size, forms.size);
    if (order.size !== 1 || count < 2 || contrary.some(value => value.includes(normalize(item.label!)))) continue;
    drafts.push({ ...item, confidence: 0.64, observation_count: count,
      excerpt: "根据 " + count + " 段独立对话中相同的做法推测", source_session_id: "conversation_synthesis" });
  }
  const explanation = repeatedExplanationStyle(sessions, vetoes);
  if (explanation && !groups.has(explanation.key)) drafts.push(explanation);
  return drafts;
}
