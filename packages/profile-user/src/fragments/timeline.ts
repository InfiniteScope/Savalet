import { countedChoice, resumedOrder } from "./write-context.ts";
import { newWithOld } from "./scope.ts";
import { otherAttribute, retainRequest, scopedElsewhere } from "./revocation.ts";
import type { Row, Fact } from "./source.ts";
import {
  roleOther,
  conditional,
  localOnly,
  attention,
  changed,
  cancel,
  durable,
  overlap,
  matches,
  lexical,
} from "./source.ts";
import { productRequirement } from "../preference-evidence.ts";

const disclaimer =
  /(?:不是我|他发的|她发的|那是[他她]|[他她]说的|[↑↓]|说的$|发的$|是别人的|原话$|是转述|抄来的|复制的|复读|引用|帮[他她]|转来的|转的$)/u;
const introduce = /(?:[说讲道]|原话|转发|室友|同事|同桌|队友|朋友|我[哥姐弟妹]|[：:↓])$/u;
const explicitSelf =
  /(?:我自己|我本人|我的话|我才|我这边|换我|而我|但我|我这儿|至于我|我用的是|我的才|我呢|我可|我才是|我反正|我的是|我的用|我选的是|我就用|说回我|我倒是|说我自己|轮到我|轮到我的|到我了|我这份|我就要|我那份|我这张|我的[：:]|本人用|我个人)/iu;
const directForeign =
  /(?:说的是[他她]|[他她](?:自己|那边|的是|喜欢|要|想用|用|选|叫|爱吃|常喝|呢|习惯|平时|平常|那份)|转他|同伴|室友|原话|同事|同学|朋友|同桌|邻居|队友|转述|别人的|我[哥姐弟妹]|老.{1,2}说|转发)/u;
const stops =
  /(?:不再|别再|不要|不算|别用|改了|撤|作罢|停掉|不对|没想好|没决定|说错|不定|作废|取消|删了|忘了吧|换掉|换成|反过来|不做数|废了|换了|改用|改成|别记|删除|不固定|无默认|滚蛋|别了|扔了|说错|没定)/u;
const standalone =
  /^(?:(?:刚才|刚刚|之前|刚|上面|前面|上次|刚说的|刚说|我说的)?(?:的|这个|那条|那个|这条|那个的|那句|说的|那个先|那个啊|那一条|上一条|这句|全都|统统)?(?:算了|别用|不对|改了|撤了|撤回|不要了|别了|说错了|取消|作废|算错了|先不定|还没定|不算了?|不算数|删掉|删除|去掉|先别记|不设了|没定|没想好|换掉|不固定了?|先别|作罢|收回|别记了?)|(?:改|换)(?:为|成|用)?\S+|(?:取消|撤回|不算|收回|删掉)(?:刚才|之前|刚刚|上面|刚说|刚说的)?(?:那个|那条|这条|那句|那些|刚刚的|之前的))$/u;
const slight =
  /^(?:只是这[回次份张]|仅此一次|仅这(?:一)?[次张回份]|[只就]限?这(?:一)?[次张回份条单个段页]|仅今天|只今天|这回而已|临时的|就今天|只限今天|只限一次|一次性|仅此而已|只是举例|假设的|开玩笑的|逗你玩|一次就好|只是一回)(?:哈|哦|啊|的|而已)?$/u;
const isForeign = (s: string) =>
  roleOther.test(s) ||
  directForeign.test(s) ||
  disclaimer.test(s) ||
  /[“”「」"«»]|(?:说|写|转)[：:]/u.test(s);
const strictSelf =
  /^(?:我自己|我本人|我的话|我的$|我呢|我这边|但我|而我|至于我|我的是|换我|到我|轮到我|说回我|我才|我就|我用|我选|我的[：:]|本人|我反正|我的那份|给我|我是|我倒是|我这份|我也要|我得|那我|我还是|我用的)/u;
const seq = (r: Row, all: Row[]) =>
  all[r.id - 1]?.id === r.id ? r.id - 1 : all.findIndex((z) => z.id === r.id);
// Require both a switch out of reported speech and an explicit first-person
// subject. A standalone "我的…" following a quote introduction is ambiguous.
function backToOwner(r: Row, all: Row[]) {
  if (!/^我的[\p{L}]{2,}/u.test(r.t) || isForeign(r.t)) return false;
  const prev = all[seq(r, all) - 1];
  if (!prev || prev.actor !== "U" || prev.chat !== r.chat || r.at - prev.at > 12000) return false;
  return /^(?:(?:刚才|上面)?说的是[他她]|我不是[他她]|([他她])说\1(?:自己)?|[他她]哈|指[他她])$/u.test(
    lexical(prev.t),
  );
}
export function borrowed(r: Row, all: Row[]) {
  if (isForeign(r.t) || productRequirement(r.t)) return true;
  const i = seq(r, all);
  if (i < 0) return true;
  // Honor retrospective ownership even if the quoted line itself reads "I ...".
  for (let j = i + 1; j <= i + 3; j++) {
    const x = all[j];
    if (!x || r.chat !== x.chat || x.at - r.at > 18000) break;
    if (x.actor === "A") continue;
    if (x.speechContext === "owner" && !isForeign(x.t)) break;
    if (
      disclaimer.test(x.t) &&
      !introduce.test(x.t.replace(/说的$/u, "")) &&
      !(j > i + 1 && /[“”「」]/u.test(all[j - 1]?.t ?? ""))
    )
      return true;
    if (
      (j === i + 1 && /^(?:不是我|是[他她]|[↑]|那是|这句是).+/u.test(x.t)) ||
      /^(?:刚才|上面|这都|那都|以上).*(?:说的[。！啊呀]*$|不是我|转发|她的|他的)/u.test(x.t)
    )
      return true;
    if (isForeign(x.t) || explicitSelf.test(x.t) || durable.test(x.t)) break;
  }
  if (r.speechContext === "owner" || explicitSelf.test(r.t) || strictSelf.test(r.t) || backToOwner(r, all))
    return false;
  for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
    const x = all[j];
    if (!x || r.chat !== x.chat || r.at - x.at > 24000) break;
    if (x.actor === "A") continue;
    if (x.speechContext === "owner") break;
    if (x.speechContext === "neutral") continue;
    if (disclaimer.test(x.t) && /^(?:[↑]|不是我|那是|这句|这是|跟我无关)/u.test(x.t)) break;
    if ((strictSelf.test(x.t) || explicitSelf.test(x.t) || backToOwner(x, all)) && !isForeign(x.t)) break;
    if (
      (introduce.test(x.t) && !/(?:没说|以后再说|没提|还没说过)$/u.test(x.t)) ||
      isForeign(x.t) ||
      /^(?:他|她|别人|转述|原话|同学|邻居|我朋友|室友)(?:说|的|原话)?/u.test(x.t)
    )
      return true;
  }
  return false;
}
export const exception = (s: string) => slight.test(lexical(s));
const cancelSignal = (s: string) => cancel.test(s) || stops.test(s);
const adjective = (s: string) => /(?:颜色|配色|底色|主题|背景色)/u.test(s);
const ordered = (s: string) => /(?:顺序|排序|列名|栏目|第一|先后|排在)/u.test(s);
const fileForm = (s: string) => /(?:导出|格式|后缀名|附件|类型|\b[a-z][a-z0-9+#]{1,6}\b)/iu.test(s);
function relates(f: Fact, text: string) {
  if (otherAttribute(f, text)) return false;
  if (f.field === "称呼") return attention.test(text);
  if (!f.subject) return false;
  const item = f.subject + f.field;
  if (ordered(item) && fileForm(text) && !ordered(text)) return false;
  if (fileForm(f.field) && ordered(text) && !fileForm(text)) return false;
  if (adjective(item) && fileForm(text) && !adjective(text)) return false;
  return (
    matches(f.subject, text) ||
    overlap(f.subject, text) >= Math.min(2, Math.max(f.subject.length - 1, 1)) ||
    (lexical(f.field).length >= 2 &&
      lexical(text)
        .replace(/^(?:我|以后|默认|这个|那个|刚才|之前|现在|换|改|别|不|撤回|取消|原先)+/gu, "")
        .startsWith(lexical(f.field)) &&
      lexical(text).length <= lexical(f.field).length + 8 &&
      !/^(?:格式|内容|默认值|顺序|称呼|颜色)$/u.test(f.field))
  );
}
export function constrained(src: Row[], all: Row[]) {
  // Also inspect adjacent qualifiers that were not quoted by the extractor.
  for (const row of src) {
    const i = seq(row, all);
    if (i < 0) return true;
    for (const dir of [-1, 1]) {
      for (let k = 1; k <= 2; k++) {
        const a = all[i + k * dir];
        if (!a || a.chat !== row.chat || Math.abs(a.at - row.at) > 15000) break;
        if (a.actor !== "U") continue;
        if (src.includes(a)) break;
        if (a.id > row.id && countedChoice(a, all, (id) => src.some((z) => z.id === id))) continue;
        const t = a.t.trim();
        if (
          exception(t) ||
          (/^(?:只限|仅限|仅用于|只用在|只在|仅在|只对|只给|除非|如果|假设|万一|要是|仅当|有条件|条件是|这是举例)/u.test(
            t,
          ) &&
            t.length <= 20 &&
            !/[。，,]|改用|换成|用[一-龥A-Za-z]{3,}$/u.test(t))
        )
          return true;
        if (!/^[!?？…嗯诶哦啊]+$/u.test(t)) break;
      }
    }
  }
  return false;
}
export function isDead(f: Fact, all: Row[], elsewhere = scopedElsewhere(f, all)) {
  // Re-evaluate every cited value against the full stream, including any
  // withdrawal the model incorrectly included as part of its own evidence.
  for (const value of f.values) {
    const initial = f.cite.find((c) => matches(value, c.quote));
    if (!initial) return true;
    const at = all.find((r) => r.id === initial.id);
    if (!at) return true;
    const from = seq(at, all);
    for (let k = from; k < all.length; k++) {
      const later = all[k]!,
        s = later.t;
      if (later.actor !== "U" || elsewhere.has(later.id)) continue;
      const close = later.chat === at.chat && later.at - at.at < 30000 && k - from <= 4;
      if (countedChoice(later, all, (id) => f.cite.some((c) => c.id === id)))
        continue;
      if (
        close &&
        k > from &&
        exception(s) &&
        !all.slice(from + 1, k).some((t) => t.actor === "U" && t.t.length >= 5 && !durable.test(t.t))
      )
        return true;
      if (localOnly.test(s) || conditional.test(s) || isForeign(s)) continue;
      // An unchanged heading beginning with a verb is not a replacement.
      // A complete negated cancellation keeps the existing choice.
      if (
        k > from &&
        (retainRequest(s) || (!cancelSignal(s) && lexical(s) === lexical(f.subject)))
      )
        continue;
      const revoke = cancelSignal(s),
        replace =
          changed.test(s) ||
          /(?:改|换)(?:为|成|用)?[\p{L}\d]{1,12}$/u.test(s) ||
          /^(?:改|换)(?:成|为|用)?\S+/u.test(s);
      if (
        k > from &&
        f.subject &&
        matches(f.subject, s) &&
        matches(f.field, s) &&
        durable.test(s) &&
        !matches(value, s) &&
        /(?:都用|总用|固定|改为|写成|选用|换成|换用|一律用|以后用|默认用|默认是)/u.test(s)
      )
        return true;
      if (!revoke && !replace && !standalone.test(lexical(s))) continue;
      const direct = matches(value, s);
      if (
        direct &&
        newWithOld(s) &&
        s.split(/[，,。；;]/u).some((c) => matches(value, c) && !/(?:旧|撤回|不要|作废|取消)/u.test(c))
      )
        continue;
      const preceding = all
        .slice(Math.max(from + 1, k - 2), k)
        .filter((t) => t.chat === later.chat && t.actor === "U" && later.at - t.at <= 22000);
      const pointed = standalone.test(lexical(s));
      const ref = preceding.filter((t) => matches(value, t.t) || relates(f, t.t));
      const negativeValue =
        direct &&
        /(?:不要|别用|不是|不再|不喜欢|不用|撤|算了|取消|没定|作废|不算|滚蛋|删了|别了|换掉)/u.test(s);
      if (negativeValue) return true;
      if (direct && replace && !negativeValue) continue;
      if (
        replace &&
        !revoke &&
        !direct &&
        f.trail?.support.includes(later.id) &&
        (lexical(s).replace(/(?:哈|啊|呢|呀)$/u, "") === lexical(f.subject) ||
          (matches(f.subject, s) &&
            /^(?:每一?.{1,2}|一直|回回|次次|通常|一向|一贯|都|照旧|就|按|这么|这个|这样|顺序|排|填|记|写|是|的)+$/u.test(
              lexical(s).replace(lexical(f.subject), ""),
            )))
      )
        continue;
      if (
        !direct &&
        replace &&
        !revoke &&
        !relates(f, s) &&
        /^(?:换|改).{2,5}(?:呢|去了)$/u.test(lexical(s)) &&
        f.cite.at(-1)!.id > later.id &&
        resumedOrder(
          f,
          f.cite.map((c) => all[c.id - 1]!),
          all,
        )
      )
        continue;
      if (k === from) {
        if (revoke && direct) return true;
        continue;
      }
      if (
        relates(f, s) ||
        (pointed && ref.length) ||
        (direct && revoke) ||
        (close &&
          replace &&
          lexical(f.field).length >= 2 &&
          lexical(s)
            .replace(/^(?:以后|这个|旧的|之前|默认|我)+/gu, "")
            .startsWith(lexical(f.field)))
      )
        return true;
      if (
        close &&
        pointed &&
        k - from <= 3 &&
        !preceding.some(
          (t) => t.t.length >= 3 && !durable.test(t.t) && !/^(?:刚|那个|说错|诶|等等|不是|哦|额)/u.test(t.t),
        )
      )
        return true;
    }
  }
  return false;
}
