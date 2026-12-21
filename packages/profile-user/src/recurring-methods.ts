import { safeExternalStatement } from "./external-feedback.ts";
import { parseRoutine } from "./experiences.ts";
import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";

// A repeated request can reveal how to carry out a task even if it never says
// "I prefer". Bind both the action and the requested check to the same task.
// These rules only emit fixed actions, never the prompt or the subject's name.
const methods = [
  {
    task: "修改代码", action: "实际运行测试", additional: "比较改动前后的效果",
    activity: /代码|程序|软件|重构|功能|修复.{0,8}(?:错误|故障|问题|漏洞|bug)|\b(?:refactor|code|bug|patch)\b/i,
    request: /(?:(?:改完|修改|实现|修好|修复|完成|重构)(?:之后|以后|后|了)|随后|然后|记得|再|请)[^。；！？]{0,64}?(?:实际(?:操作|运行|跑)?(?:测试|验证|验收)|实测|跑(?:一遍|一下|下|个)?(?:回归|单元)?测试|运行(?:回归|单元)?测试)|\b(?:run|execute) (?:the )?(?:regression |unit )?tests\b/i,
    extra: /对比|比较.{0,16}(?:结果|差异|前后|效果)|\bcompare\b/i,
    veto: /(?:别|不用|不要|无需|不必|跳过|不需要|禁止|省略|没必要).{0,10}(?:测|验证|运行|验收|对比|比较)|\b(?:skip|don't|avoid|no|not|never|without|stop|shouldn't)\b.{0,32}\btests?\b/i,
  },
  {
    task: "查资料", action: "附上可核对的原始出处", additional: "标出对应页码",
    activity: /查找?资料|搜集资料|检索文献|调研|查阅资料/,
    request: /(?:标出|提供|给出|附上|列出|注明|保留|附带|带上).{0,10}?(?:原始出处|原文链接|资料来源|原始来源|出处)/,
    extra: /页码/,
    veto: /(?:别|不用|不要|无需|不必|跳过|不需要|省略).{0,8}(?:链接|出处|引文|来源|页码)/,
  },
  {
    task: "润色文字", action: "保留原来的语气", additional: "尽量保留原文措辞",
    activity: /润色|校对|改稿|修改(?:文章|稿子|文案)/,
    request: /(?:保留|保持|沿用|维持).{0,10}?(?:原有|原来|我的|作者|原文|本来).{0,6}?(?:语气|风格|文风|口吻)/,
    extra: /(?:保留|保持|沿用).{0,12}(?:用词|措辞)/,
    veto: /(?:别|不用|不要|无需|不必|不需要).{0,10}(?:保留|保持|沿用|维持)|(?:换|改变).{0,6}(?:语气|风格|文风|口吻)/,
  },
];

export function recurringMethods(sessions: readonly ConversationProfileSource[]): ProgrammaticCandidate[] {
  const observations = methods.map(() => new Map<string, { id: string; extra: boolean }>());
  const conflicts = new Set<number>();
  for (const session of sessions) for (const turn of session.turns) {
    if (turn.role !== "user" || !turn.text || turn.text.length > 600) continue;
    const text = turn.text.trim().replace(/[\r\n]+/g, "。");
    // An explicit exception for just this edit is neither a vote for nor
    // against the user's usual workflow.
    if (/(?:这|本)(?:个|份|篇|项|一)?(?:修改|改动|任务|调整|需求|项目|稿子|报告)(?:完成|完|后|中|里|就|先|只|请|不用|无需|别|不要)/.test(text)) continue;
    // A cost metric can occur in an evaluation request. This normalization
    // is confined to fixed phrases and never used for free-form extraction.
    if (!safeExternalStatement(text.replace(/\btokens?(?=开销|消耗|用量|成本)/ig, "字数")) ||
        /举例|原话|如果|假设|假如|例如我|这句话|请问|是否应该|据说|有人说|别人|听说|仅在|只在|前提|同事|朋友|老板|任务描述|不一定|不代表|未必|提到|曾要求|[‘’]/.test(text)) continue;
    methods.forEach((method, i) => {
      if (!method.activity.test(text)) return;
      if (method.veto.test(text)) { conflicts.add(i); return; }
      const sentences = text.split(/[。；;！!\n]|\.\s/);
      for (const [index, sentence] of sentences.entries()) {
        const previous = sentences[index - 1] ?? "";
        // A request like "重构编辑器。改完后…" continues the preceding
        // change. A mere mention such as "有代码示例。…" is insufficient.
        if (!method.activity.test(sentence) && !(method.activity.test(previous) &&
            /重构|修复|修改|实现|完善|优化/.test(previous) && !/[?？]/.test(previous) &&
            /^\s*(?:改完|修改|实现|修好|修复|完成|重构)(?:之后|以后|后)/.test(sentence))) continue;
        if (/[?？]|(?:吗|呢)$|可能|也许|(?:从来|没有|并非|并不|不是|不想|不应该|没让|不用|不要|别|不必).{0,18}(?:测|核对|保留|附上|验证|运行|验收|对比|比较)/.test(sentence)) continue;
        const match = method.request.exec(sentence);
        if (!match) continue;
        const signature = sentence.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
        const seen = observations[i]!;
        if (!seen.has(signature)) seen.set(signature, { id: session.session_id, extra: method.extra.test(sentence) });
        break;
      }
    });
  }
  const drafts: ProgrammaticCandidate[] = [];
  methods.forEach((m, i) => {
    const evidence = [...observations[i]!.values()];
    const conversations = new Set(evidence.map(o => o.id)).size;
    if (conflicts.has(i) || conversations < 2) return;
    const extra = new Set(evidence.filter(o => o.extra).map(o => o.id)).size >= 2;
    const candidate = parseRoutine("平时" + m.task + "时，" + m.action + (extra ? "，" + m.additional : ""));
    if (candidate) drafts.push({ ...candidate, key: candidate.key + "_method", observation_count: evidence.length,
      confidence: 0.65, source_session_id: "conversation_synthesis",
      excerpt: conversations + " 段对话中有 " + evidence.length + " 条不同的同类要求" });
  });
  return drafts;
}
