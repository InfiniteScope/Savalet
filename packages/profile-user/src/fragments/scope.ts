import { resumedOrder } from "./write-context.ts";
import { revokedAfter, otherAttribute, retainRequest, scopedElsewhere } from "./revocation.ts";
import type { Fact, Row } from "./source.ts";
import { durable, lexical, matches, terms, localOnly, conditional, roleOther } from "./source.ts";

const thirdPerson =
  /(?:他|她|别人|别人的|对方|同伴|队友|亲戚|隔壁|朋友|同桌|同事|室友|同学|伙伴|老板|邻居|舍友|同屋|搭档|老师|组员|同组|同寝|同门|同居人|房东|前台|客户|用户|同僚|同办公室|室长|同窗|学长|师姐|同胞|远亲|亲友|哥|姐|弟|妹|同伙|老\p{L}|小\p{L})/u;
const attribution =
  /(?:^|这|那|是|刚|前|上|原|上一).*(?:说的|讲的|发的|写的|打的|要的|发过来的|原话|留言|发来|让我说|帮忙传|口述|提的|转的|口吻|消息|回复|要求|台词|喜欢的|转给我的|点的|说过的|习惯的)(?:[哈哦啊呢啦哎的吧呀]+)?[。!！]*$/u;
const deictic =
  /^(?:上边|前边|以上|上面|刚才|刚刚|刚那|刚发的|前一句|上一句|上句|那是|这是|那条|这条|那句|这句|是他|是她|其实是|转的|我替|我帮|复制的|复制过来|转过来|转发的|代发|引用|照抄|帮他|帮她|替人|代人|别当成我|与我无关|不是我的|↑)/u;
const reset = /^(?:但我|我自己|换我|我本人的?|我的话|我的才|我反而|说回我|我呢|轮到我|我这边)/u;
export function retrospective(row: Row, all: Row[]) {
  if (row.actor !== "U") return false;
  for (let id = row.id + 1; id <= row.id + 4; id++) {
    const x = all[id - 1];
    if (!x || x.chat !== row.chat || x.at - row.at > 40000) break;
    if (x.actor !== "U") continue;
    const t = x.t.trim();
    if (reset.test(t)) break;
    if (
      x.speechContext === "owner" &&
      /是我(?:本人|自己)?的(?:习惯|偏好|选择|做法|要求|决定|想法|东西)$/u.test(lexical(t))
    )
      continue;
    if (
      /(?:代发|不是我(?:本人|的|说的|写的|要的)|别算我|不是本人|是别人的|我替人|我只是转|代人发|我复制来的|我转述|我(?:仅|只)(?:是|负责|是负责)?(?:转述|代写|转达|传话|照抄|转发|代发|复读)|只是转发|仅转发)/u.test(
        t,
      )
    )
      return true;
    if ((thirdPerson.test(t) || deictic.test(t)) && attribution.test(t)) return true;
    if (deictic.test(t) && (thirdPerson.test(t) || /复制|引用|转发|照抄|台词|代发/u.test(t))) return true;
    if (durable.test(t) || roleOther.test(t) || t.length >= 11) break;
  }
  return false;
}
export const newWithOld = (s: string) =>
  /(?:以后|默认|往后|今后|改为|换成|改用|统一|现在|一律).{0,50}[，,。；; ]\s*(?:以前的?|原先的?|原来的?|之前的?|旧的?|老的?|上次的?).{0,12}(?:作废|撤销|撤回|不算|废弃|取消|弃用|不用|不要|停用)/u.test(
    s,
  );
const preface =
  /^(?:我(?:的|在|做|发|写|画|给|整理|导出|制作|打|存|标|选|一般)*|请|给我|帮我|画|做|写|导出|整理|制作|关于|只给|新的|创建|打开|输出|归档|保存)+/u;
const strip = (x: string) =>
  lexical(x)
    .replace(preface, "")
    .replace(/(?:这件事|那个|的?时候|时|的话|这边)$/u, "");
export function sameScope(f: Pick<Fact, "subject" | "field">, q: string) {
  if (f.field === "称呼")
    return /(?:称呼|昵称|怎么喊|咋喊|喊我|喊啥|叫我|怎么叫|咋叫|招呼我|我的名(?:字|儿)|我叫啥|我的绰号|打(?:个)?招呼|call me|nickname)/iu.test(
      q,
    );
  const raw = strip(f.subject);
  if (!raw) return false;
  if (matches(raw, q)) return true;
  const words = terms(raw),
    asked = terms(q);
  for (const key of words)
    if (
      asked.has(key) &&
      !/^(?:示例|常用|习惯|需要|帮我|开头|固定|默认|第一|什么|我的|结尾|通常|时候)$/u.test(key)
    )
      return true;
  return /(?:代码|程序|编程|例程)/u.test(f.subject) && /(?:函数|编程|代码|程序|例程)/u.test(q);
}
export function bound(f: Fact, proof: Row[], rows: Row[], elsewhere = scopedElsewhere(f, rows)): string {
  const subject = strip(f.subject),
    said = proof.map((r) => r.t).join(" ");
  if (proof.some((r) => retrospective(r, rows))) return "post-attribution";
  if (
    proof.some(
      (r) =>
        /(?:就这|只这|限这|临时|暂时|这次|这回|今天就|仅用一次)/u.test(r.t) &&
        !/(?:以这次为准|从这次起)/u.test(r.t) &&
        !(
          /^(?:往后|以后|今后|从今起|每次|一直)就这样(?:做|用|写|排|来)?$/u.test(lexical(r.t))
        ),
    )
  )
    return "isolated";
  if (
    /^(?:你|把|先|这|那|等|啥|靠|又|他|她|不过|但是|重新|没|有点|真|太|离|好|呃|哦|哎|今天|这次|上回)/u.test(
      subject,
    )
  )
    return "fragment-as-topic";
  if (/署名|签名|落款/u.test(f.field) && !/(?:签|署|落款|留名|具名|题名|署字|sign)/iu.test(said))
    return "attribute-unattested";
  if (f.field === "默认值" && !/(?:默认|每|惯用|用|常|总|一律|向来|固定)/u.test(said)) return "generic-field";
  if (f.field !== "称呼" && !subject) return "missing-scope";
  const anchors = proof.filter((r) => subject && matches(subject, r.t));
  for (const value of f.values) {
    if (
      f.field === "称呼" &&
      /^(?:叫|喊|称为|叫作|就叫|称呼|名字|我|你|叫我|喊我|是|就行|就好|一下)$/u.test(lexical(value))
    )
      return "verb-not-name";
    const evidence = proof.filter((r) => matches(value, r.t));
    if (!evidence.length) return "no-direct-value";
    const occurrence = evidence.at(-1)!;
    if (revokedAfter(f, rows, value, occurrence.id, elsewhere)) return "referenced-revocation";
    if (anchors.length) {
      const link = anchors.find(
        (r) =>
          r.chat === occurrence.chat &&
          Math.abs(r.at - occurrence.at) < 24000 &&
          Math.abs(r.id - occurrence.id) <= 9,
      );
      if (!link && !/(?:改用|更正|改成|换成|换为|现在|以前|常用|换用|换掉|以后)[:： ]*/u.test(occurrence.t))
        return "distant-binding";
      if (link && link.id !== occurrence.id) {
        const start = Math.min(link.id, occurrence.id),
          stop = Math.max(link.id, occurrence.id);
        const between = rows.slice(start, stop - 1);
        if (
          between.some(
            (z) =>
              z.actor === "U" &&
              /(?:没定|待定|以后再|还没|算了|不定|没说|以后说|再说|不管了|还没排|等会儿|不管|没想好|之后说|再想想)/u.test(
                z.t,
              ),
          ) &&
          !/(?:换|改|重设|以后)/u.test(occurrence.t)
        )
          return "unsettled";
        if (
          rows.slice(start, stop).some((z) => z.gap > 8000) &&
          !matches(subject, occurrence.t) &&
          !resumedOrder(f, proof, rows)
        )
          return "gap-binding";
      }
    }
    const later = rows.slice(occurrence.id);
    for (const [i, r] of later.entries()) {
      if (elsewhere.has(r.id)) continue;
      if (
        r.actor !== "U" ||
        roleOther.test(r.t) ||
        localOnly.test(r.t) ||
        conditional.test(r.t) ||
        retrospective(r, rows)
      )
        continue;
      const t = lexical(r.t);
      if (retainRequest(t) || (t && t === lexical(f.subject))) continue;
      if (
        matches(value, t) &&
        /(?:不再|不用|撤回|不算|作废|换掉|忘了|取消|不要|不记|扔掉|别再|撤掉|废了|过时|不顶用)/u.test(t) &&
        !newWithOld(r.t)
      )
        return "value-retracted";
      if (!subject) continue;
      const related = matches(subject, t) && !otherAttribute(f, t);
      if (
        related &&
        !matches(value, t) &&
        /(?:还?没(?:有)?(?:选|决定|定|想好)|不设默认|不再设|先空着|还待定|待定)/u.test(t)
      )
        return "not-settled";
      if (
        related &&
        !matches(value, t) &&
        /(?:以后|今后|现在|往后|改|换|统一|重新|一律|改版|只用|新的|新规则|取代|不再|作废)/u.test(t) &&
        /(?:只用|改|换|取代|作废|以.*为准|统一用|默认|不再|重新|一律|固定用|照新)/u.test(t)
      ) {
        if (
          /格式|后缀|文件|类型|导出|语言|画法|工具/u.test(f.field) &&
          /(?:[a-z][a-z0-9+#.]+|格式|后缀|导出|文件)/iu.test(r.t)
        )
          return "superseded";
        if (matches(f.field, t) || /(?:原来|旧的|之前|作废|以.*为准)/u.test(t)) return "superseded";
      }
      if (
        /(?:撤销|撤回|作废|没定|不算了|不要了|不设了|撤了)/u.test(t) &&
        later
          .slice(Math.max(0, i - 2), i)
          .some((z) => z.chat === r.chat && z.actor === "U" && matches(value, z.t))
      )
        return "later-dismissal";
    }
  }
  return "";
}
