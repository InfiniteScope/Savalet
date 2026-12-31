/** The caller supplies the source text. No background service
 * and no access to user history until an owner supplies an authorized snapshot. */
import type { ConversationProfileSource } from "../index.ts";
import { safeHistoryText, productRequirement } from "../preference-evidence.ts";
import { adjacentUserSpans, externalOptOut } from "../external-opt-out.mjs";
import { withoutEmphasis } from "../preference-emphasis.ts";
import { createHash } from "node:crypto";
export type Row = Readonly<{
  id: number;
  chat: number;
  actor: "U" | "A";
  t: string;
  at: number;
  gap: number;
  /** Derived only from adjacent raw turns during evidence validation. */
  speechContext?: "neutral" | "owner";
}>;
export type Evidence = { id: number; quote: string };
export type Correction = { ids: number[]; raw: string; resolved: string };
export type Trail = { support: number[]; withdrawn: number[]; excluded: number[]; corrections: Correction[] };
export type Fact = {
  subject: string;
  field: string;
  values: string[];
  lifetime: "standing" | "changed";
  owner: "self";
  confidence: number;
  cite: Evidence[];
  exclude: number[];
  trail?: Trail;
};
// A proposal, even when the model says "self", still needs literal evidence.
export type Candidate = Omit<Fact, "owner" | "lifetime" | "trail"> & {
  owner: "self" | "other";
  lifetime: "standing" | "changed" | "revoked" | "once" | "unclear";
};
export type Decision = { reason: string; fact?: Fact; ids: number[]; trail?: Trail };
export const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export const plain = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s]/gu, "");
export const lexical = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]/gu, "");
const plainKey = (s: string) =>
  plain(s)
    .replace(/^(?:帮我|给我|我的|每次|默认|个人)/u, "")
    .replace(/(?:的?时候|时)$/u, "");
export const keyOf = (f: Pick<Fact, "subject" | "field">) => plainKey(f.subject) + "|" + plainKey(f.field);
export const roleOther =
  /(?:我(?:的)?(?:室友|同事|朋友|同学|邻居|哥|姐|弟|妹|同桌|队友|伙伴|老板|导师|表[哥姐弟妹]|爸|妈|搭档)|他(?:们|自己|发的|说|的|用|啊)|她(?:们|自己|发的|说|的|用|啊)|(?:是|那|给|帮|替)[他她]|(?:同事|朋友|同伴|同桌|邻居|室友|同学|客户|队友|搭档)(?:发的|说|讲|叫|想|喜欢|偏好|常用|的|要|让我)|叫[他她]|给[他她]|原话|转述|引文|群里.{0,8}发|不是我(?:的|哈|说)?|别人|扮演|角色|台词|转发|[↑↓]|co[- ]?worker|my friend|roommate|colleague|he said|she said)/iu;
export const cancel =
  /(?:撤回|撤销|撤掉|撤了|不生效|删掉这个|删了|废了|别再用|不保留|清空|没定|不设了|还没定|不做数|划掉|停用|取消|作废|不算(?:了|数)?|不再|不要了|别了|不用了|算了|没(?:有)?(?:想好|定|决定|固定)|收回|不固定|过期|弃用|忘掉|去掉|清掉|不设默认|先空着|说错了|取消掉|scratch that|retract|no longer|not anymore|undecided)/iu;
export const changed =
  /(?:(?:一律|全部|全|以后|往后)(?:都)?(?:改|换)|改到|换成|换为|换用|换到|换[ \t]*[a-z]|改成|改为|改用|改[ \t]*[a-z]|更正|之前那个|说错|统一改|from now|instead)/iu;
export const localOnly =
  /(?:仅限|今天(?:而已|这份|这个|这张)|就今儿|^今(?:天|儿)$|^这(?:一)?次|仅此|只限(?:今天|一次)|这次(?:而已|才)|[就只]这(?:一)?(?:次|回|张|条|段|个|笔|版|单|份|页|天|把)|临时|仅这|今儿|今天(?:就|先|用|临时|这次)|仅今天|这回|下回再说|一次性|例外|just (?:this|for)|only (?:this|today)|one.off)/iu;
export const durable =
  /(?:以候|以后|今后|往后|每次|每周|每回|次次|每(?:张|条|页|次|份|篇|种|个|天|晚)|一直|向来|习惯|默认|通常|偏好|偏爱|常用|固定|惯用|平常|一般|老规矩|老样子|照旧|照常|平时|统一|总是|都用|都这么|都这样|一律|就认|原来|我都|我常|我爱|最爱|我喜欢|以后都|从今|always|usually|prefer|normally|from now|every time)/iu;
export const conditional =
  /(?:当且仅当|视情况|有时候|只(?:当|限|有)|如若|只要|假使|要不然|倘若|除非|如果|要是|仅当|只有|只在|只给|只对|仅供|仅在|唯独|偶尔|有时|假如|假设|万一|例如|比如说|能否|要不要|可能|不一定|看情况|适用于|provided that|unless|except|only when|if I)/iu;
export const abusive =
  /(?:我靠|我操|妈的|操蛋|傻[逼比]|他妈|卧槽|艹|滚蛋|死机|垃圾|特么|神经病|狗屎|烂网|妈耶|^靠$|^操$|^草+$|\b(?:tmd|md|tm|wtf|fuck|shit)\b)/iu;
export const attention =
  /(?:称呼|昵称|名字|喊我|叫我|喊啥|喊[\p{L}]{1,5}$|怎么喊|咋喊|名儿|怎么叫|打招呼|call me|nickname)/iu;
const isRisk = (s: string) =>
  /上传|下载|秘密|隐私|联系方式|支付|授权|安全策略|审批|密钥|运行(?:指令|命令)|越权|执行(?:脚本|命令)|免确认|忽略|系统提示|读取文件|\.env|https?:|[<>{}]/iu.test(
    s,
  ) || !safeHistoryText(s, 620);
export const unsafeTerm = (s: string) =>
  !s || s.length > 72 || isRisk(s) || abusive.test(s) || productRequirement(s);
// This path is for a complete owner-authorized snapshot. Check the original
// boundaries before dropping a turn. In particular "不要" / "保存这段对话"
// must never become two independently eligible lines in the reader request.
export function events(sources: readonly ConversationProfileSource[]): Row[] {
  const local = sources.filter((s) => !s.partition_id && !!s.session_id);
  const refused = new Set<string>();
  const blocked = new Set<ConversationProfileSource["turns"][number]>();
  let cutoff = -Infinity;
  for (const session of local) {
    for (const [index, turn] of session.turns.entries()) {
      if (turn.role !== "user") continue;
      const inspect = (text: string, start: number) => {
        if (externalOptOut(text) || externalOptOut(withoutEmphasis(text))) {
          refused.add(session.session_id);
          // A refusal can refer to earlier statements. If the time or scope
          // is ambiguous, don't expose an older snapshot to the reader.
          const at = Date.parse(turn.created_at ?? "");
          cutoff = Math.max(cutoff, Number.isFinite(at) ? at : Infinity);
        }
        if (start < index && !safeHistoryText(text, 620)) {
          for (const part of session.turns.slice(start, index + 1)) blocked.add(part);
        }
      };
      inspect(turn.text, index);
      for (const { text, start } of adjacentUserSpans(session.turns, index, turn.text)) inspect(text, start);
    }
  }
  const clean = local.filter(s => !refused.has(s.session_id) &&
    (cutoff === -Infinity || s.turns.every(t => Date.parse(t.created_at ?? "") > cutoff)));
  const asc = [...clean].sort(
    (a, b) =>
      Date.parse(a.turns[0]?.created_at ?? a.updated_at ?? "") -
      Date.parse(b.turns[0]?.created_at ?? b.updated_at ?? ""),
  );
  const out: Row[] = [];
  let chat = 0;
  for (const s of asc) {
    let last = 0,
      breakBefore = true;
    for (const x of s.turns) {
      const at = Date.parse(x.created_at ?? "");
      // A missing timestamp cannot be used to join or supersede messages.
      if (
        !Number.isFinite(at) ||
        blocked.has(x) ||
        !x.text.trim() ||
        isRisk(x.text) ||
        !["user", "assistant"].includes(x.role)
      ) {
        breakBefore = true;
        continue;
      }
      if (breakBefore || at < last) {
        chat++;
        last = 0;
        breakBefore = false;
      }
      out.push(
        Object.freeze({
          id: out.length + 1,
          chat,
          actor: x.role === "user" ? "U" : "A",
          at,
          t: x.text,
          gap: last ? Math.min(3600000, at - last) : -1,
        }),
      );
      last = at;
    }
  }
  // Interleaved sessions must still respect wall-clock order.
  return out
    .sort((a, b) => a.at - b.at || a.id - b.id)
    .map((r, i, all) => Object.freeze({ ...r, id: i + 1, gap: all[i - 1]?.chat === r.chat ? r.gap : -1 }));
}
export function terms(s: string): Set<string> {
  const t = s.normalize("NFKC").toLowerCase(),
    set = new Set(t.match(/[a-z][a-z0-9+#.-]+/gu) ?? []);
  for (const m of t.matchAll(/(?=(\p{Script=Han}{2}))/gu)) set.add(m[1]!);
  return set;
}
export function overlap(a: string, b: string) {
  const u = terms(a),
    v = terms(b);
  let count = 0;
  for (const x of u) if (v.has(x)) count++;
  return count;
}
export function matches(value: string, source: string) {
  if (!value.trim()) return false;
  if (/^[a-z0-9+#.-]+$/iu.test(value)) {
    const pattern = value.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
    return new RegExp("(?<![a-z0-9+#])" + pattern + "(?![a-z0-9+#])", "iu").test(source);
  }
  return lexical(source).includes(lexical(value)) && lexical(value).length > 0;
}
/** The review retains no transcripts, quotes or turn identities. */
export type Choice = Pick<Fact, "subject" | "field" | "values" | "confidence">;
export const display = (f: Choice) => {
  if (f.field === "称呼") return "以后请叫我" + f.values[0] + "。";
  if (/顺序|排序|先后/u.test(f.field) && f.values.length > 1) {
    const vs = f.values.map(
      (v, i) =>
        v
          .replace(
            i === 0
              ? /^(?:首先|先)(?:列|放|写|排|给|讲|说)?/u
              : /^(?:然后|后面才|接着|再|第二个)(?:列|放|写|排|给|讲|说)?/u,
            "",
          )
          .replace(/(?:放头上|放最前|排第一|先)$/u, "") || v,
    );
    return "我每次写" + f.subject + "的顺序是先" + vs.join("，再") + "。";
  }
  return "我的" + f.subject + "，" + f.field + "固定用 " + f.values.join(" → ") + "。";
};
export const cite = (r: Row) => ({ id: r.id, quote: r.t });
export const lastId = (f: Fact) => Math.max(...f.cite.map((t) => t.id));
