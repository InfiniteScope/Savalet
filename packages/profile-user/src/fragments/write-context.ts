/** Write-only context. No source text or times are edited. */
import {
  conditional,
  localOnly,
  roleOther,
  lexical,
  matches,
  cancel,
  durable,
  unsafeTerm,
} from "./source.ts";
import type { Fact, Row, Correction } from "./source.ts";

const quoted =
  /[“”「」"：:↑↓]|(?:原话|代发|转达|转述|转发|照抄|引用|扮演|复读|帮人说|口吻|说[道的]?|写道|讲道|发来|台词|模仿)/u;
const other = /同学|同事|朋友|同伴|室友|隔壁|舍友|搭档|邻居|队友|[他她]|我(?:的)?(?:表|堂)?[哥姐弟妹爸妈]/u;
export function writeRows(all: Row[]): Row[] {
  return all.map((r, i) => {
    if (r.actor !== "U") return r;
    const word = lexical(r.t),
      prev = all[i - 1],
      prior = all[i - 2];
    if (
      /^(?:这个|那个|这|那|刚刚说的|刚才说的|上一句|上条|前面说的)(?:就)?是我(?:自己|本人)?的(?:东西|要求|偏好|习惯|选择|做法|决定|想法)$/u.test(
        word,
      )
    )
      return { ...r, speechContext: "owner" as const };
    // A discourse particle or a compound noun ending in 道 is not by itself
    // a reported-speech introducer. The search still runs past that row.
    if (
      /^(?:他妈的?|他娘的|他喵的|他奶奶的)$/u.test(word) ||
      (/^[\p{Script=Han}]{1,5}道$/u.test(word) &&
        !quoted.test(r.t) &&
        !other.test(word) &&
        !/(?:道道|问道|答道|念道|喊道|叹道|叫道|笑道|回道|读道|嚷道|唱道|吼道|提到|写道|称道|传道|报道)$/u.test(
          word,
        ))
    ) {
      return { ...r, speechContext: "neutral" as const };
    }
    if (
      !prev ||
      !prior ||
      prev.chat !== r.chat ||
      prior.chat !== r.chat ||
      prev.actor !== "U" ||
      prior.actor !== "U" ||
      r.at - prior.at > 16000 ||
      quoted.test(r.t) ||
      roleOther.test(r.t) ||
      conditional.test(r.t) ||
      localOnly.test(r.t)
    )
      return r;
    const next = all[i + 1];
    const ownChoice =
      /^(?:我(?:只|一般|通常|每次|从来|一直|平时|平常|都|就|向来|一向|一贯|惯用)|(?:一般|平常|平时|每次|一直)我)/u;
    const clearReturn =
      /^我不是[他她]$/u.test(lexical(prev.t)) &&
      other.test(prior.t) &&
      !quoted.test(prior.t) &&
      !/(?:发的|的要求|自己写的|替人)/u.test(prior.t);
    const separated =
      /^(?:他|她).{1,12}$/u.test(prev.t) &&
      !quoted.test(prev.t) &&
      /(?:喜欢|选|要|习惯|用)的$/u.test(prior.t) &&
      /^我的/u.test(word);
    // A completed retrospective attribution followed by a pause can
    // terminate the borrowed frame. A heading or a pause alone cannot.
    const closedSource =
      ((/^(?:(?:上|前)(?:一)?(?:句|条)(?:话)?|刚才|之前|刚刚|前面|上面)(?:讲的|说的|指的|那条|那句)?是(?:我|我的)?(?:同学|同事|室友|朋友|邻居|同桌|同伴|[他她])的?$/u.test(
        lexical(prior.t),
      ) &&
        /^我(?:还|也)?没(?:有)?(?:选|挑|决定|想好|定)$/u.test(lexical(prev.t))) ||
        (/^(?:前面|上面|刚刚|刚才|上|前)(?:那|一)?(?:句|条)(?:话)?$/u.test(lexical(prior.t)) &&
          /^(?:我)?只是(?:复述|转述)(?:我|我的)?(?:同学|同事|室友|朋友|邻居|同桌|同伴|[他她])的(?:偏好|选择|习惯|爱好|意思)$/u.test(
            lexical(prev.t),
          ))) &&
      r.gap >= 8000 &&
      prev.gap >= 0 &&
      prev.gap < 4000 &&
      /^[\p{Script=Han}]{2,8}$/u.test(word) &&
      !other.test(word) &&
      !cancel.test(word) &&
      next?.chat === r.chat &&
      next.actor === "U" &&
      next.gap <= 4000 &&
      /^(?:刻|印|签|导出|我先(?:填|写|列|记|看).{1,8})$/u.test(lexical(next.t));
    const boundary =
      prev.t.match(/^我(?:还|也)?没(?:有)?(?:选|决定|想好|定)$/u) &&
      /^(?:这|那|是|上|刚).+(?:发的|要的|选的|喜欢的|写的)$/u.test(prior.t) &&
      r.gap >= 5000 &&
      /^[\p{L}]{2,10}$/u.test(word) &&
      next &&
      next.chat === r.chat &&
      next.actor === "U" &&
      /^(?:改|换)/u.test(next.t);
    if (
      boundary ||
      closedSource ||
      ((separated || clearReturn) &&
        next?.chat === r.chat &&
        next.actor === "U" &&
        next.gap <= 4000 &&
        ownChoice.test(next.t) &&
        !other.test(next.t) &&
        !quoted.test(next.t) &&
        /^[\p{L}]{2,10}$/u.test(word))
    ) {
      // An open quote immediately before a third-person clause remains ambiguous.
      if (
        all
          .slice(Math.max(0, i - 5), i - 2)
          .some((z) => z.chat === r.chat && r.at - z.at < 16000 && z.actor === "U" && quoted.test(z.t))
      )
        return r;
      return { ...r, speechContext: "owner" as const };
    }
    return r;
  });
}

/** Reduce a mark to the literal action when the extractor invented a
 * location or a color. Only direct, unqualified subject/action/value
 * statements qualify. Both the old and reduced scopes must pass validation. */
export function markingField(f: Fact) {
  if (f.lifetime !== "standing" || !f.subject || f.values.length !== 1) return;
  const position = /封面|封皮|背面|正面|侧面|封底|封里|底部|顶部|内页|末页|首页|页脚|页眉/u.exec(
    f.field,
  )?.[0];
  const color = /(?:颜色|底色|配色|色调)/u.test(f.field);
  if (!position && !color) return;
  const claim = f.cite.map((c) => c.quote).join(" ");
  const missingPlace = !!position && !matches(position, claim);
  const missingColor = color && !/[色彩]/u.test(claim);
  if (!missingPlace && !missingColor) return;
  const v = lexical(f.values[0]!);
  const mark = f.cite.find(
    (c) =>
      matches(f.subject, c.quote) &&
      matches(f.values[0]!, c.quote) &&
      (lexical(c.quote).endsWith("印" + v) || lexical(c.quote).endsWith("刻" + v)),
  );
  if (!mark) return;
  return lexical(mark.quote).endsWith("印" + v) ? "印制内容" : "刻字内容";
}

/** A separate counted confirmation may follow a complete choice. Never
 * interpret a bare "just this", "this one only", or a question as recurring.
 * Require the quantified turn to be included in this very proposal. */
export function countedChoice(row: Row, all: Row[], has: (id: number) => boolean) {
  const before = all[row.id - 2];
  return (
    !!before &&
    row.actor === "U" &&
    before.actor === "U" &&
    before.chat === row.chat &&
    row.gap >= 0 &&
    row.gap <= 3000 &&
    has(before.id) &&
    /^每一?[本枚只册单箱盒件袋套张条组双幅份批台篇页副]$/u.test(before.t.trim()) &&
    /^就这个[。！!]?$/u.test(row.t.trim())
  );
}

/** A mixed citation is never an owner proof. If the model both cited and
 * excluded a comparison (or cited a direct prompt from the assistant),
 * isolate an independently sufficient, contiguous owner statement. Verify
 * the entire original proposal first, including all text that will be dropped.
 * The caller runs the ordinary verifier again on the exact owner suffix. */
export function ownerSuffix(input: Fact, all: Row[], visible: Row[]): Fact | undefined {
  if (
    input.owner !== "self" ||
    input.lifetime !== "standing" ||
    input.confidence < 0.9 ||
    input.confidence > 1 ||
    input.values.length !== 1 ||
    input.cite.length < 3 ||
    input.cite.length > 6 ||
    input.subject.length < 2 ||
    input.field === "称呼"
  )
    return;
  const allowed = new Set(visible.map((t) => t.id));
  const x = new Set(input.exclude);
  if (x.size !== input.exclude.length || input.exclude.some((id) => !allowed.has(id))) return;
  const proof: Row[] = [];
  for (const c of input.cite) {
    const r = all[c.id - 1],
      prev = proof.at(-1);
    if (
      !r ||
      !allowed.has(r.id) ||
      !c.quote ||
      r.t !== c.quote ||
      (prev && (r.id !== prev.id + 1 || r.chat !== prev.chat || r.gap < 0 || r.gap > 4200))
    )
      return;
    proof.push(r);
  }
  const pivot = proof.findIndex(
    (r) =>
      r.actor === "U" &&
      /^(?:我自己|我本人|我的话|我呢|我这边|至于我|轮到我|而我|说回我)$/u.test(lexical(r.t)),
  );
  if (pivot < 1 || pivot > 3 || proof.length - pivot < 2 || proof.length - pivot > 3) return;
  const value = input.values[0]!;
  const prior = proof.slice(0, pivot),
    mine = proof.slice(pivot);
  let witnessed = false;
  for (const r of prior) {
    const t = lexical(r.t);
    if (
      matches(value, r.t) ||
      quoted.test(r.t) ||
      conditional.test(r.t) ||
      localOnly.test(r.t) ||
      cancel.test(r.t)
    )
      return;
    if (r.actor === "A") {
      if (!/^(?:那|那么)?你(?:自己)?呢$/u.test(t)) return;
      witnessed = true;
    } else if (!/^(?:这|那)个?是[他她]的$/u.test(t)) {
      if (
        !x.has(r.id) ||
        !/^(?:他|她|同事|同学|同桌|朋友|室友|同伴|邻居|同屋|舍友|老[哥姐弟妹]|我(?:的)?(?:朋友|同学|哥|姐|弟|妹)).{0,8}(?:买|穿|点|选|戴|用|喜欢|是|爱|要).{1,10}$/u.test(
          t,
        )
      )
        return;
      witnessed = true;
    }
  }
  if (
    !witnessed ||
    mine.some(
      (r) =>
        x.has(r.id) ||
        !clean(r) ||
        quoted.test(r.t) ||
        /[他她]|别人|客户|邻居|室友|同事|同学|队友|今天|今日|这次|本次|暂时|临时|假设|模仿|代表|帮忙|给人|替人|[问?？]|转达/u.test(
          r.t,
        ),
    )
  )
    return;
  const head = mine[1]!,
    last = mine.at(-1)!;
  if (
    !matches(input.subject, head.t) ||
    !matches(value, last.t) ||
    (head !== last && lexical(head.t) !== lexical(input.subject)) ||
    !/(?:一直|一向|向来|每一?.{1,2}都|平时|通常|一般|常用|从来都|一贯|我都|都用|总是|习惯|惯用)/u.test(last.t)
  )
    return;
  return {
    ...input,
    cite: input.cite.slice(pivot),
    exclude: [...new Set([...input.exclude, ...prior.map((r) => r.id)])].sort((a, b) => a - b),
    confidence: 0.84,
  };
}

const orderField = /顺序|排序|先后|第一[栏项列]/u;
const first =
  /先(?:写|列|看|记|填|选|说|打|放|排|摆|讲)?|开头|第一|首[栏行项格列]|最前|排头|头一|排在?前面|放在?前面/u;
const more = /^(?:再|然后|后面|接着|其次|之后|第二|紧跟|往下)/u;
const uncertain =
  /(?:算了|另一个|别的|不管了|不确定|没定|没说|没排|待定|先空|没想好|之后说|暂定|算我没说|取消|再想想|转述|还没|只限|不算|没决定|别记)/u;
const clean = (r: Row) =>
  r.actor === "U" &&
  !conditional.test(r.t) &&
  !localOnly.test(r.t) &&
  !roleOther.test(r.t) &&
  !other.test(r.t) &&
  !cancel.test(r.t) &&
  !uncertain.test(r.t) &&
  !/[“”「」"？?]/u.test(r.t);
export function orderStart(f: Fact, rows: Row[], visible: Row[]) {
  if (!orderField.test(f.field) || !f.values.length || lexical(f.subject).length < 2) return;
  const value = rows.find((r) => f.cite.some((c) => c.id === r.id) && matches(f.values[0]!, r.t));
  if (!value || !first.test(value.t)) return;
  const near = rows.slice(Math.max(0, value.id - 3), value.id).reverse();
  return near.find(
    (r) =>
      r.chat === value.chat &&
      value.at - r.at <= 4800 &&
      clean(r) &&
      matches(f.subject, r.t) &&
      visible.some((t) => t.id === r.id) &&
      !f.exclude.includes(r.id) &&
      rows
        .slice(r.id, value.id - 1)
        .every((z) => z.actor === "U" && /^(?:每.{1,2}|我每次|一般|都|我|嗯|啊)$/u.test(lexical(z.t))),
  );
}
/** A gap can interrupt an order, but a delay alone cannot reconnect it.
 * Require a local anchor at the start, explicit resumption at the end,
 * independent persistence, and ordered verbs on the actual value rows. */
export function resumedOrder(f: Fact, proof: Row[], rows: Row[]) {
  if (!orderField.test(f.field) || f.values.length !== 2 || !f.subject) return false;
  const a = proof.find((r) => matches(f.values[0]!, r.t)),
    b = proof.find((r) => matches(f.values[1]!, r.t));
  if (
    !a ||
    !b ||
    a.id >= b.id ||
    b.chat !== a.chat ||
    b.id - a.id > 9 ||
    b.at - a.at > 30000 ||
    !first.test(a.t) ||
    !more.test(lexical(b.t))
  )
    return false;
  const open = proof.find(
    (r) => r.chat === a.chat && r.id <= a.id && a.at - r.at <= 4800 && matches(f.subject, r.t),
  );
  const echo = proof.find(
    (r) =>
      r.chat === a.chat &&
      r.id > a.id &&
      Math.abs(r.id - b.id) <= 2 &&
      Math.abs(r.at - b.at) <= 4800 &&
      matches(f.subject, r.t),
  );
  if (!open || !echo || !clean(open) || !clean(echo) || !clean(a) || !clean(b)) return false;
  const firstHabit = /(?:每一?.{1,2}|次次|回回|通常|一直|每次|向来|一贯)/u.test(a.t);
  const closed = proof.some(
    (r) =>
      r.chat === b.chat &&
      r.id >= Math.max(b.id, echo.id) &&
      r.id <= b.id + 2 &&
      r.at - b.at <= 5000 &&
      clean(r) &&
      (firstHabit || /(每.{1,2}|次次|回回|通常|平时|一直|一向|一贯|每次|都这么|照旧|都这样)/u.test(r.t)) &&
      /(?:这样|这[么个套]|照旧|这个顺序|一样|如此|顺序)/u.test(r.t),
  );
  if (!closed) return false;
  const explicitRestart =
    echo.id < b.id &&
    /^(?:继续|接着|说回|回到|接回|说一下|再说|咱们继续|刚才说的|接着说|说回到)$/u.test(
      lexical(echo.t).replace(lexical(f.subject), ""),
    );
  for (const r of rows.slice(a.id, b.id - 1)) {
    if (r.chat !== a.chat || r.gap < 0 || r.gap > 24000) return false;
    if (r.actor !== "U" || r.id === echo.id) continue;
    if (
      /^(?:又|真|好|很|太|有点|怎么这么|网好|网真|还是|特别|超级|巨|贼)卡(?:了|啊|呀|死了|啦)?$/u.test(
        lexical(r.t),
      )
    )
      continue;
    if (!clean(r) && !/^(?:妈的|靠|我靠|卧槽|他妈的|艹|操)$/u.test(lexical(r.t))) return false;
    if (
      explicitRestart &&
      r.id < echo.id &&
      clean(r) &&
      !quoted.test(r.t) &&
      !matches(f.subject, r.t) &&
      !durable.test(r.t) &&
      !f.values.some((v) => matches(v, r.t)) &&
      /^(?:先|然后|接着|再)(?:放|写|填|排|记|做|摆|看|装)[\p{L}]{1,6}$/u.test(lexical(r.t))
    )
      continue;
    if (
      /(?:原话|代发|转发|照抄|话是|写道|任何|不要|我说的是|上一句|刚才|说的|先(?:放|填|写|列|看|讲|排|说|记)|开头|第一|排头|顺序|后面|紧跟|接着|再(?:说|放|写|看|排|填|列|记)|[表册单簿卡录]$)/u.test(
        r.t,
      ) ||
      durable.test(r.t)
    )
      return false;
  }
  return true;
}

/** An explicit repair may replace a prefix, preserving the unchanged suffix. */
export function partialCorrection(rows: Row[], target: string): Correction | undefined {
  const word = lexical(target);
  if (!/^[\p{Script=Han}]{3,10}$/u.test(word)) return;
  for (let i = 0; i < rows.length - 1; i++) {
    const x = rows[i]!,
      y = rows[i + 1]!,
      original = lexical(x.t);
    if (
      !clean(x) ||
      !clean(y) ||
      x.chat !== y.chat ||
      y.id !== x.id + 1 ||
      y.gap < 0 ||
      y.gap > 4000 ||
      original.length !== word.length ||
      unsafeTerm(original)
    )
      continue;
    const prefix = lexical(y.t).match(
      /^(?:我说的?是?|打错了?是?|不对是?|更正为?|写错了?是?)([\p{Script=Han}]{2,6})$/u,
    )?.[1];
    if (
      !prefix ||
      prefix.length >= word.length ||
      !word.startsWith(prefix) ||
      original.slice(prefix.length) !== word.slice(prefix.length)
    )
      continue;
    if ([...original].filter((c, j) => c !== word[j]).length === 1)
      return { ids: [x.id, y.id], raw: x.t, resolved: target };
  }
}
