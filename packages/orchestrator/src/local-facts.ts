import type { Evidence, IndexSliceResult, RequestContext, SavaletdClient } from "@savalet/contracts";

// A short lookup is only a routing hint. It never changes access, search cutoffs or a Work budget.
export function localFactQuestion(ctx: RequestContext): boolean {
  if (ctx.interaction_mode === "work" || ctx.session_window?.attachments_context ||
      !(ctx.location?.workspace_id || ctx.strict_grounding)) return false;
  const q = ctx.message.trim();
  if (q.length > 100 || /对比|比较|分析|核实|逐[项条份]|分别|所有|每个|汇总|汇报|跨文件|哪些|哪几|是否符合|有多少[处项]|差异|推断|证明|列举|统计|整合|检查|验证|评估|测试|改写|重写|重构|修复|调研|编写|部署|编译|整理|推导|实现|排查|修改|创建|生成|写入|导出|执行|联网|上网|网页|为什么|如何|怎么做|然后|并且|再帮|https?:/i.test(q)) return false;
  const [question, ...rest] = q.split(/[？?。！!；;\n]+/);
  if (rest.some(part => part.trim() && !/^(?:请|只|不|附|标|给出|引用|说明).*(?:原文|引用|行号|出处|来源|回答|符号|名称|地点名|格式|摘录)/u.test(part.trim()))) return false;
  return /(?:哪[一里儿天年月日个位些时]?|几[号点天月年个时]?|多少|是否|是谁|什么|多久|吗|何时|何处|有无)/u.test(question ?? "");
}

// Only retry a short field query after an empty search. A value must be present
// under the exact label, so stripping a name suffix cannot turn arbitrary prose into evidence.
export function baseFieldLabel(query: string): string | undefined {
  const raw = query.trim().replace(/^(?:笔记|文档|记录|资料)(?:里|中)的?/, "");
  const key = raw.replace(/(?:名字|名称|名)$/, "");
  if (key !== query && /^[\p{L}\d_-]{2,20}$/u.test(key)) return key;
  return undefined;
}

// Treat a matching labelled value as a local fact, even for ambiguous "X 是什么" questions.
export function labelledFact(query: string, hits: readonly Evidence[]): boolean {
  const raw = query.trim().replace(/^(?:笔记|文档|记录|资料)(?:里|中)的?/, "");
  const key = baseFieldLabel(query) ?? raw;
  if (key.length < 2 || key.length > 32) return false;
  return hits.some(hit => hit.text.split(/[\n。；，|]/u).some(part => {
    const [label, value] = part.split(/[：:=]/, 2);
    return (label?.trim() === raw || label?.trim() === key) && Boolean(value?.trim());
  }));
}

export function asksForContactValue(message: string): boolean {
  if (/(?:电话|手机|邮箱|地址).{0,4}(?:和|及|与|、)|还有|同时|以及|谁|几点|\band\b/i.test(message)) return false;
  const field = /(?:电话(?:号码)?|手机号(?:码)?|邮箱|邮件地址|phone number|e-?mail address)/i;
  if (!field.test(message)) return false;
  // A format, requirement or privacy question does not request the missing value.
  if (/填写|提交|必填|选填|需要|必须|注册|验证|绑定|格式|用途|隐私|是否|有无|需要吗|可以|允许|为什么|mandatory|required|optional|format|provide (?:a|an|my)\b/i.test(message)) return false;
  return /(?:是多少|是什么|是哪个|几号|多少|给我|查[找一]|告诉我|列出|提供|显示|what(?:'s| is)|give me)/i.test(message) ||
    /^(?:.{0,30}的)?(?:联系电话|电话号码?|手机号(?:码)?|电子邮箱|邮箱|邮件地址|电话)[？?。呢\s]*$/.test(message.trim());
}

/** In a tiny scope we can sometimes prove all text is already present.
 * An incomplete read, change of version or other document keeps Work available. */
export async function inspectSmallScope(
  ipc: SavaletdClient, workspace: string, scopes: string[], hits: Evidence[],
  read?: (docId: string) => Promise<IndexSliceResult>,
): Promise<{ complete: boolean; hits: Evidence[] } | undefined> {
  if (!hits.length || hits.length > 6 || hits.some(hit => Buffer.byteLength(hit.text, "utf8") > 1200)) return;
  try {
    const { files, total } = await ipc.listCatalog({
      workspace_id: workspace, visible_scopes: scopes, limit: hits.length, offset: 0,
    });
    if (total !== files.length || total === 0) return;
    for (const file of files) {
      if (file.workspace_id !== workspace || file.index_state !== "indexed" ||
          !scopes.includes(file.visibility) || !file.content_hash || !(file.size_bytes > 0 && file.size_bytes <= 1200)) return;
      const current = (hit: Evidence) => hit.doc_id === file.doc_id && hit.visibility === file.visibility &&
        hit.locator.workspace_id === workspace && hit.locator.path === file.rel_path &&
        hit.content_version === file.content_hash && hit.source_type !== "web";
      const full = (hit: Evidence) => current(hit) && hit.locator.start_line === 1 &&
        Buffer.byteLength(hit.text, "utf8") === file.size_bytes;
      if (hits.some(full)) continue;
      // Only finish an already matched document, never open an unrelated file.
      if (!read || total !== 1 || !hits.some(current)) return;
      const result = await read(file.doc_id);
      if (result.truncated || result.next_cursor || !current(result.evidence) ||
          result.evidence.locator.start_line !== 1 || !result.evidence.text.trim()) return;
      // The offline adapter can reconstruct every available line from chunks
      // while still lacking some bytes. Keep the Work handoff in that case.
      if (full(result.evidence)) return { complete: true, hits: [result.evidence] };
      if (hits.every(hit => current(hit) && result.evidence.text.includes(hit.text))) {
        return { complete: false, hits: [result.evidence] };
      }
      return;
    }
    return { complete: true, hits };
  } catch {
    return;
  }
}

/** Short local aliases exist for exactly one prompt. Never guess an ID from a
 * partial match in the answer. Final review still checks the full ID and scope. */
export function promptCitations<T extends Evidence>(hits: readonly T[]) {
  const ids = new Set(hits.map(h => h.evidence_id));
  const mapped = new Map<string, string>();
  const records = hits.map((hit, index) => {
    if (!/^ev_(?:\d+_[a-f0-9]{8}|[a-f0-9]{16}|slice_[a-f0-9]+)$/.test(hit.evidence_id)) return hit;
    const alias = "ev_ref" + (index + 1);
    if (ids.has(alias)) return hit;
    mapped.set(alias, hit.evidence_id);
    return { ...hit, evidence_id: alias };
  });
  return {
    records,
    restore: (text: string) => text.replace(/\bev_ref\d+\b/g, id => mapped.get(id) ?? id),
  };
}
