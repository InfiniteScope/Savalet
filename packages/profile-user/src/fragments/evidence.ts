import { earlierChoice, olderProof } from "./write-revision.ts";
import { markingField, partialCorrection, orderStart } from "./write-context.ts";
/** The raw log is immutable. A repair can supply a topic spelling, never
 * the chosen value, a speaker, persistence or a grant of permission. */
import type { Correction, Decision, Fact, Row, Trail } from "./source.ts";
import {
  lexical,
  matches,
  conditional,
  roleOther,
  cancel,
  changed,
  localOnly,
  durable,
  unsafeTerm,
  cite,
  abusive,
} from "./source.ts";
import { borrowed, exception, constrained } from "./timeline.ts";
import { retrospective } from "./scope.ts";
import { otherAttribute } from "./revocation.ts";
import { productRequirement } from "../preference-evidence.ts";
const nouns = /^[\p{Script=Han}]{2,8}$/u;
const particles =
  /^(?:啧|咳|噢|咦|嘶|诶|噗|哇|嘿|嗐|哟|呵|啊|呃|嗯|哈|吧|哦|呀|我|你|他|她|是|行|就|用|往|上|好|做|再|先|打|给|留|签|存|写|印|放|都|别|诶|算|不|也|有|才|呢|的|哎|它|要|看|来|改|换|这|那|啊呀|以后|每次|一律|等等|这个|那个|一直|对了|呸|卧槽|我靠|不对|刚才|都是|今天|先别|算了|这次|再说|称呼|本人|我的|我自己|自己的|自己|我的话|我这边|对方|那边|刚刚|轮到我|每一|我吗|我们|服了|无语|真烦|笑死|好累|傻了)$/u;
export const recurring = (s: string) =>
  durable.test(s) ||
  /(?:每一?[本枚只册单箱盒件袋包盆串门张缕段根排条个班格篇封站局种节场版辆座次月年台卷组回季期批遍份行章周天块款页把套笔届幅首口双部瓶课盘]|一向|每晚|平日|平常|惯例|老习惯|老样子|照例|照着这个|次次|回回|向来|从来都|每逢|历来|照以往|总这么|每\p{L}{1,3}都|每\p{L}{1,2}照|就按这套|一直这么|通常都|一贯|经常|往常|总是|从今往后)/iu.test(
    s,
  );
const wrong =
  /^(?:(?:不对|写错了?|打错了?|是|我说的?是?|改错|更正(?:一下)?|输错了?|那个字是|纠正|应该是)[，,。:： ]*)/u;
const blocks = (s: string) =>
  conditional.test(s) ||
  roleOther.test(s) ||
  localOnly.test(s) ||
  abusive.test(s) ||
  cancel.test(s) ||
  /[“”「」"？?]/u.test(s);
export function aliases(rows: Row[]): Correction[] {
  const result: Correction[] = [];
  for (let i = 0; i < rows.length - 1; i++) {
    const a = rows[i]!,
      raw = lexical(a.t);
    if (
      a.actor !== "U" ||
      blocks(a.t) ||
      !nouns.test(raw) ||
      particles.test(raw) ||
      /(?:了|啊|诶|呀|哇|吧|吗|我|自己|我的|的|唉|哎|咯|真是|离谱)$/u.test(raw) ||
      recurring(raw) ||
      changed.test(raw)
    )
      continue;
    let j = i + 1,
      b = rows[j]!;
    if (
      b.actor === "U" &&
      abusive.test(b.t) &&
      rows[j + 1] &&
      /^(?:打错了?|写错了?|不对|纠正|更正|输错了?)$/u.test(lexical(rows[j + 1]!.t))
    )
      b = rows[++j]!;
    const sign = /^(?:我说|打错了?|写错了?|不对|呸|纠正|是|更正|手滑|输错了?)$/u.test(lexical(b.t));
    if (sign && b.actor === "U" && rows[j + 1]) b = rows[++j]!;
    if (b.actor !== "U" || b.chat !== a.chat || b.at - a.at > 8500 || blocks(b.t)) continue;
    const word = lexical(b.t.replace(wrong, ""));
    if (!word || particles.test(word) || recurring(word) || word === raw) continue;
    let resolved = "";
    const explicit = sign || wrong.test(b.t) || /[*＊!！。]/u.test(b.t);
    if (/^[\p{Script=Han}]$/u.test(word) && !raw.endsWith(word)) {
      resolved = raw.slice(0, -1) + word;
    } else if (nouns.test(word) && word.length === raw.length) {
      const edits = [...raw].filter((s, k) => s !== word[k]).length;
      if (edits === 1 && (explicit || word.length >= 3)) resolved = word;
    } else if (explicit && word.length > raw.length && word.startsWith(raw.slice(0, -1))) resolved = word;
    if (resolved && !unsafeTerm(resolved))
      result.push({
        ids: rows
          .slice(i, j + 1)
          .filter((x) => !abusive.test(x.t))
          .map((x) => x.id),
        raw: a.t,
        resolved,
      });
  }
  return result;
}
const denial =
  /(?:不要|别用|别再|不再|不喜欢|不爱|不用|不想|不是|作废|废了|撤[回销消了]|过时|换掉|删[掉了]|收回|取消|旧的|之前的|没定|作罢|去掉|不算|不固定|还没选|停用|不设默认)/u;
const relative = /(?:先前|以前|原先|原来|此前|曾经|之前|过去|上次|老的|旧的)/u;
const replacement =
  /(?:切[换到]|改[成用为到]|换[为用成到]|换成|统一[改换]?|以后|改版|改|换|重新|现在|往后|从今|今后|取代)/u;
const reaffirm =
  /(?:我自己|我本人|我的话|我呢|我这边|我自己的|而我|至于我|那是我|对我来说|我才|我反而|我自己用|我这份|我是说我)/u;
const uncertain =
  /(?:不肯定|没定|没[有想]*好|等会再|没说|再看看|想一想|未定|犹豫|再想想|未决定|没选|说不准|拿不准|暂定|不确定|再议|先空着|以后再[选说想定]|要不|好像|考虑|暂时|待定|回头再|不一定|还在想)/u;
const closure =
  /^(?:不设|不指定|不要默认|没默认|没选|还没想好|不再固定|未设|不定|不留|无默认|没选好|不要固定|不固定|不设默认|先空着|还没定|就它|就这个|就这样|这个|这样|哦|行|对|好|啊|都|呢|我|它|还是|你|我说|哪|要|有|以后|一直|固定|这次|这么来|不清楚|取消|先|这条|是|那个|反正|换|改|签|用|喊我|叫我|怎么|不知道|未知|不需要)$/u;
function simplify(v: string, field: string) {
  let s = v.trim();
  if (/顺序|排序|栏位|先后|先写|先列|先记|先填|第一[项列格栏位]/u.test(field)) {
    s = s
      .replace(
        /^(?:第一(?:个|项|栏|列|位)?|第二(?:个|项|栏|列|位)?|开头|首先|再|然后|接着|头一个|排头|头一格|先|最后|紧跟着|后面)(?:写|是|放|列|摆|填|看|贴|记|讲|弄|做|用|塞|打)?/u,
        "",
      )
      .replace(
        /(?:排前面|摆前面|在后头|在后面|放最前|放开头|排在前面|摆在前面|放前边|紧跟着|在最前|放第一栏|放第一列|排第一)$/u,
        "",
      );
  }
  if (s.length > 3)
    s = s.replace(
      /^(?:全改成|全换成|全改|全换|照旧|老规矩|换成|改为|改成|平常用|一直用|以后用|一律用|都用|改用)/u,
      "",
    );
  if (/颜色|配色|底色/u.test(field) && s.length >= 3) s = s.replace(/^(?:挑|选|选用|挑选)/u, "");
  return s.trim() || v.trim();
}
const close = (a: Row, b: Row) =>
  a.chat === b.chat && Math.abs(a.at - b.at) <= 22000 && Math.abs(a.id - b.id) <= 7;
const sorted = (s: Iterable<number>) => [...s].sort((x, y) => x - y);
const affirm = (r: Row) =>
  !conditional.test(r.t) &&
  !localOnly.test(r.t) &&
  !roleOther.test(r.t) &&
  !productRequirement(r.t) &&
  !exception(r.t) &&
  !uncertain.test(r.t) &&
  !/[“”「」"？?]/u.test(r.t);
function pureClaim(s: string) {
  return !denial.test(s) && !uncertain.test(s) && !/[?？“”「」]/u.test(s);
}
const frequencyOnly =
  /^(?:每一?|各|这一?|那一?|一)(?:本|枚|页|套|台|卷|组|篇|份|张|条|回|次|批|版|个|件|册|把|种|单|首|场|块|幅|瓶)(?:都)?$/u;
const fieldOnly =
  /^(?:底色|配色|颜色|封皮|背景|边框|角标|落款|图案|字体|标题|题头|形状|字号|底图|底纹|花纹|排版)$/u;
const placement = /^(?:末尾|开头|最后一行|最后一列|第一列|第一行|片尾|页尾|页首|页脚|页眉)$/u;
type Verifier = (fact: Fact, all: Row[]) => string;
/** One independent local pass on the complete stream. Model-generated text
 * cannot replace original quotes. Any newly linked turn must be visible. */
export function reconstruct(input: Fact, rows: Row[], visible: Row[], verify: Verifier): Decision {
  const initial = input.cite.map((z) => z.id),
    allowed = new Set(visible.map((r) => r.id)),
    included = new Set(initial);
  const dropped = new Set(input.exclude),
    retired = new Set<number>();
  let changes: Correction[] = [];
  const trace = (): Trail => ({
    support: sorted(included),
    withdrawn: sorted(retired),
    excluded: sorted(dropped),
    corrections: changes,
  });
  const fail = (reason: string): Decision => ({ reason, ids: initial, trail: trace() });
  if (input.owner !== "self" || !["standing", "changed"].includes(input.lifetime)) return fail("not-current");
  if (
    !input.values.length ||
    input.values.length > 5 ||
    !initial.length ||
    initial.length > 16 ||
    !Number.isFinite(input.confidence) ||
    input.confidence < 0.8 ||
    input.confidence > 1
  )
    return fail("incomplete");
  if (
    input.cite.some(
      (c, i) =>
        !allowed.has(c.id) ||
        !c.quote.trim() ||
        !rows[c.id - 1]?.t.includes(c.quote) ||
        rows[c.id - 1]?.actor !== "U" ||
        dropped.has(c.id) ||
        (i > 0 && initial[i - 1]! >= c.id),
    )
  )
    return fail("unverified-source");
  if (input.exclude.some((id) => !allowed.has(id)) || dropped.size !== input.exclude.length)
    return fail("unverified-exclusion");
  const f: Fact = {
    ...input,
    values: input.values.map((v) => {
      const cleaned = simplify(v, input.field);
      // Strip an action only in an explicit ordinal construction.
      if (
        /顺序|排序|先后/u.test(input.field) &&
        /^标[\p{Script=Han}]{2,}$/u.test(cleaned) &&
        !/^标(?:题[栏行名]|准|志|注|号|签|点|示|识|杆|价|尺|本|语|段|记)/u.test(cleaned) &&
        input.cite.some((c) => lexical(c.quote).endsWith("先" + lexical(cleaned)))
      )
        return cleaned.slice(1);
      return cleaned;
    }),
    subject: input.subject.trim().replace(/^我的(?=[\p{L}]{2})/u, ""),
  };
  if (
    (lexical(f.subject).endsWith("都") &&
      input.cite.some((c) => /每.{1,5}都/u.test(c.quote) && matches(f.subject, c.quote))) ||
    /^[\p{L}]{1,6}(?:先挂|先贴|先放|先写|暂用)$/u.test(lexical(f.subject))
  )
    return fail("broken-topic");
  if (frequencyOnly.test(lexical(f.subject))) return fail("quantifier-topic");
  // Demote an explicitly quoted location and frequency to metadata only
  // when there is exactly one independently quoted payload.
  if (f.values.some((v) => frequencyOnly.test(lexical(v)))) {
    const place = f.values.filter((v) => placement.test(lexical(v)));
    const payload = f.values.filter((v) => !frequencyOnly.test(lexical(v)) && !placement.test(lexical(v)));
    if (
      place.length !== 1 ||
      payload.length !== 1 ||
      !input.cite.some((c) => lexical(c.quote) === lexical(place[0]!)) ||
      !input.cite.some((c) => frequencyOnly.test(lexical(c.quote)))
    )
      return fail("frequency-value");
    f.field = place[0]!;
    f.values = payload;
  }
  if (f.values.some((v) => !lexical(v) || particles.test(lexical(v)))) return fail("token-only");
  if (f.values.some((v) => closure.test(lexical(v)) || unsafeTerm(v) || v.length > 30))
    return fail("incomplete-value");
  if (
    f.values.some((v) =>
      /^(?:你|我|别|帮|先|请|暂时|以为|不对|原来|之前|先前|以前|原先|快去)/u.test(lexical(v)),
    )
  )
    return fail("fragment-value");
  const cites = input.cite.map((c) => rows[c.id - 1]!);
  if (!f.values.every((v) => input.cite.some((c) => matches(v, c.quote)))) return fail("value-without-quote");
  const valueRows = cites.filter((r) => f.values.some((v) => matches(v, r.t)));
  const selected = valueRows.at(-1)!;
  if (
    f.values.length === 1 &&
    /顺序|排序|先后/u.test(f.field) &&
    /(?:排在?前面|摆在?前面|放在?前面|排在?最前|排头一|头一[栏行格项列])/u.test(lexical(selected.t))
  )
    f.field = "第一项";
  if (f.values.length === 1 && /顺序|排序|先后/u.test(f.field)) {
    const phrase = lexical(selected.t);
    const continuation = /^(?:然后|紧跟|接着|之后|后面|后一个|下一[栏项格列个]|最后|第二|第三|其次|再)/u.test(
      phrase,
    );
    if (continuation) return fail("order-without-start");
    if (/(?:放最前|摆最前|排在前|打头|先[写填说放给列记排]|最前|第一|头个|开头是)/u.test(phrase))
      f.field = "第一项";
  }
  for (const reply of rows.slice(selected.id, selected.id + 3)) {
    if (reply.chat !== selected.chat || reply.at - selected.at > 18000) break;
    if (reply.actor !== "U") continue;
    if (
      /^(?:我刚才说的|刚刚说的|刚才说的|上面这些|前一句|这|那|上面|前面|刚才|刚刚|刚那句|刚说的|我)?(?:个|些|一句|一条|说的)?(?:仅仅|仅|只|就|不过)?(?:是|当|作)?(?:举例|举个例子|例子|做示范|说着玩|假设|打比方|开玩笑|模拟|演示|练习一下)/u.test(
        lexical(reply.t),
      )
    )
      return fail("not-an-assertion");
    if (reply.t.length > 5 || recurring(reply.t)) break;
  }
  const surname = f.field === "称呼";
  if (surname) f.subject = "";
  if (!surname && (!lexical(f.subject) || particles.test(lexical(f.subject)))) return fail("empty-subject");
  if (
    surname &&
    !cites.some((r) => /(?:叫我|喊我|以后喊|称我|我的昵称|称呼我|我叫|我的称呼|call me)/iu.test(r.t))
  )
    return fail("missing-addressee");
  if (surname && cites.some((r) => /(?:我叫你|我喊你|称呼对方|叫他|叫她|喊他|喊她)/u.test(r.t)))
    return fail("wrong-addressee");
  if (valueRows.some((r) => !affirm(r) || retrospective(r, rows) || borrowed(r, rows)))
    return fail("speaker-or-condition");
  if (!surname && f.lifetime === "changed") {
    const previous = earlierChoice(f, selected, rows, visible);
    const attr = rows[selected.id - 2];
    if (
      attr &&
      attr.chat === selected.chat &&
      attr.actor === "U" &&
      selected.at - attr.at < 4600 &&
      otherAttribute(f, attr.t) &&
      !matches(f.subject, attr.t) &&
      /^(?:现在|往后|以后|都|从今|今后|我)*(?:换|改)/u.test(lexical(selected.t))
    )
      return fail("different-attribute");
    if (
      !previous &&
      cites.some(
        (r) =>
          r.id > selected.id &&
          /(?:那个|那款|那种|那项|那条)?(?:别再用了?|不要了?|作废|不用了?)$/u.test(lexical(r.t)) &&
          !matches(f.subject, r.t),
      )
    )
      return fail("unverified-retirement");
    if (previous && !dropped.has(previous.anchor)) {
      f.subject = previous.topic;
      f.field = previous.field;
      for (const id of [...previous.old, previous.negative]) {
        included.delete(id);
        dropped.delete(id);
        retired.add(id);
      }
      for (const id of [previous.anchor]) {
        included.add(id);
        if (!cites.some((r) => r.id === id)) cites.push(rows[id - 1]!);
      }
      cites.sort((a, b) => a.id - b.id);
    } else if (
      !cites.some((r) => r.chat === selected.chat && r.id <= selected.id && matches(f.subject, r.t))
    ) {
      const possible = visible.filter(
        (r) =>
          r.chat === selected.chat &&
          r.id < selected.id &&
          selected.id - r.id <= 3 &&
          selected.at - r.at <= 6200 &&
          r.actor === "U" &&
          !dropped.has(r.id) &&
          lexical(r.t).replace(/(?:那个|这项|这条|啊|呢|哈)$/u, "") === lexical(f.subject) &&
          affirm(r) &&
          !borrowed(r, rows) &&
          !retrospective(r, rows),
      );
      if (possible.length === 1 && /^(?:换|改)/u.test(lexical(selected.t))) {
        const head = possible[0]!;
        included.add(head.id);
        cites.push(head);
        cites.sort((a, b) => a.id - b.id);
      }
    }
  }
  const relevant = (r: Row) => !!f.subject && matches(f.subject, r.t);
  const eligible = (r: Row) =>
    allowed.has(r.id) &&
    !dropped.has(r.id) &&
    r.actor === "U" &&
    close(selected, r) &&
    affirm(r) &&
    !retrospective(r, rows) &&
    !borrowed(r, rows);
  const repairs = aliases(rows).filter((x) => x.ids.every((id) => eligible(rows[id - 1]!)));
  if (!surname) {
    const repair = partialCorrection(visible.filter(eligible), f.subject);
    if (repair && repair.ids.at(-1)! < selected.id && repair.ids.every((id) => initial.includes(id)))
      repairs.push(repair);
    const anchor = orderStart(f, rows, visible);
    if (anchor && !cites.some((r) => r.id === anchor.id)) {
      included.add(anchor.id);
      cites.push(anchor);
      cites.sort((a, b) => a.id - b.id);
    }
  }
  if (!surname) {
    // A proposal that still uses a superseded spelling must not coexist
    // with the correction. One-character corrections require punctuation
    // or an explicit cue before they can rename an existing subject.
    const fixed = repairs.filter(
      (c) =>
        lexical(c.raw) === lexical(f.subject) &&
        initial.includes(c.ids[0]!) &&
        c.ids.at(-1)! < selected.id &&
        (c.ids.length > 2 || /[!！。＊*]/u.test(rows[c.ids.at(-1)! - 1]!.t)),
    );
    if (fixed.length === 1) f.subject = fixed[0]!.resolved;
    if (lexical(f.subject).length === 1) {
      const suffix = repairs.filter(
        (c) =>
          c.ids.length >= 2 &&
          c.ids.at(-1)! < selected.id &&
          c.ids.every((id) => initial.includes(id)) &&
          c.resolved.endsWith(lexical(f.subject)) &&
          c.resolved.length >= 2 &&
          lexical(rows[c.ids.at(-1)! - 1]!.t) === lexical(f.subject) &&
          /[！!＊*]/u.test(rows[c.ids.at(-1)! - 1]!.t),
      );
      if (suffix.length === 1) f.subject = suffix[0]!.resolved;
    }
    if (fieldOnly.test(lexical(f.subject))) {
      const anchor = cites.find((r) => r.id <= selected.id && relevant(r));
      const links = anchor
        ? repairs.filter((c) => {
            const end = c.ids.at(-1)!;
            if (end >= anchor.id || anchor.id - end > 3 || fieldOnly.test(c.resolved)) return false;
            return rows
              .slice(end, anchor.id - 1)
              .every(
                (t) =>
                  t.actor === "U" &&
                  (abusive.test(t.t) ||
                    particles.test(lexical(t.t)) ||
                    /^(?:卡|卡了|妈耶|卡死|慢死|狗屁|破网|又卡了)$/u.test(lexical(t.t))),
              );
          })
        : [];
      if (links.length !== 1) return fail("attribute-as-object");
      f.field = matches(f.subject, f.field)
        ? f.field
        : /^(?:选择|默认值|样式|内容)$/u.test(f.field) || (/色$/u.test(f.subject) && f.field === "颜色")
          ? f.subject
          : f.subject + f.field;
      f.subject = links[0]!.resolved;
    }
    // A split repair is a topic anchor only if there is a second independent
    // match in the candidate object. It cannot stand in for an absent value.
    const c = repairs.find((x) => matches(x.resolved, f.subject) && x.ids.at(-1)! <= selected.id);
    if (c) {
      changes = [c];
      for (const id of c.ids) included.add(id);
    }
    if (!cites.some(relevant) && !changes.length) {
      const left = visible.filter((r) => eligible(r) && r.id <= selected.id);
      const anchor = left.filter(relevant).at(-1);
      if (anchor) included.add(anchor.id);
      else {
        // Exact adjacent words may jointly name an object. Keep both source IDs.
        let found = false;
        for (const a of left) {
          const b = rows[a.id];
          if (
            !b ||
            !eligible(b) ||
            b.id > selected.id ||
            b.gap > 6000 ||
            particles.test(lexical(a.t)) ||
            particles.test(lexical(b.t))
          )
            continue;
          const suffix = lexical(f.subject).slice(lexical(a.t).length);
          const qualifiedHead =
            initial.includes(a.id) &&
            initial.includes(b.id) &&
            lexical(a.t).length >= 2 &&
            lexical(f.subject).startsWith(lexical(a.t)) &&
            /^(?:片尾|片头|页脚|页眉|开头|末尾|封皮|标题|落款|首行|首句|尾句|边框|前缀|后缀|底色|背景|配色)$/u.test(
              suffix,
            ) &&
            lexical(b.t).startsWith(suffix) &&
            valueRows.includes(b) &&
            !valueRows.includes(a);
          if (lexical(a.t + b.t) === lexical(f.subject) || qualifiedHead) {
            changes = [{ ids: [a.id, b.id], raw: a.t, resolved: f.subject }];
            included.add(a.id);
            included.add(b.id);
            found = true;
            break;
          }
        }
        if (!found) return fail("unverified-object");
      }
    }
  }
  // An ordered list requires a consistent subject. A foreign heading in the
  // cited list or a duration cue bound to a different object breaks it.
  if (f.values.length >= 2 && /顺序|排序|先后/u.test(f.field)) {
    const start = valueRows[0]!.id;
    if (new Set(valueRows.map((r) => r.chat)).size > 1) {
      // A redacted turn splits a chat. An independent user-side
      // anchor is required on both sides, with no hidden text restored.
      const a = valueRows[0]!,
        b = valueRows.at(-1)!;
      if (
        valueRows.length !== 2 ||
        b.at - a.at > 15000 ||
        !/先|第一|开头/u.test(a.t) ||
        !/^(?:再|接着|然后|第二)/u.test(b.t) ||
        !cites.some((t) => t.chat === a.chat && t.id <= a.id && a.at - t.at < 4200 && relevant(t)) ||
        !cites.some((t) => t.chat === b.chat && t.id >= b.id && t.at - b.at < 4200 && relevant(t)) ||
        !cites.some((t) => t.chat === b.chat && t.id >= b.id && t.at - b.at < 4500 && recurring(t.t)) ||
        rows
          .slice(a.id, b.id - 1)
          .some((t) => t.actor === "U" && !(abusive.test(t.t) || particles.test(lexical(t.t)))) ||
        b.gap !== -1
      )
        return fail("unbound-order");
    }
    if (
      valueRows.some(
        (r) =>
          /(?:[了吗呢啊呀吧诶]|怎么回事|咋回事|真烦)$/u.test(lexical(r.t)) &&
          f.values.some((v) => lexical(r.t) === lexical(v)),
      )
    )
      return fail("order-interruption");
    const lead = valueRows[0]!;
    if (
      valueRows.length > 1 &&
      !relevant(lead) &&
      !/(?:先|开头|打头|最前|排头|头一|第一|前面|首[栏行格列项])/u.test(lead.t)
    ) {
      const heading = cites.findLast((t) => t.id < lead.id && relevant(t));
      if (!heading || heading.chat !== lead.chat || lead.at - heading.at > 4500 || lead.id - heading.id > 2)
        return fail("unbound-order");
    }
    for (const r of cites) {
      const word = lexical(r.t);
      if (r.id <= start || valueRows.includes(r) || relevant(r) || particles.test(word) || abusive.test(word))
        continue;
      const prefix = word.split(/(?:每一?.|平时|一向|一直|一直都|总是|一贯|往后|以后|都按|照旧|老规矩)/u)[0]!;
      const other =
        prefix.length >= 2 &&
        !matches(prefix, f.subject) &&
        !/^(?:我|我自己|我这边|我一般|就按|从今|后面|然后|接着|顺序|再来|另外|这个|那个|这样|回回|都要|全都|这样排|好的|上面说的|说回|之前|开头|第二|第一|这两项|上次|一样|以上|每次|都|一律|每回)/u.test(
          prefix,
        );
      if (
        other &&
        ((prefix !== word && recurring(word)) ||
          (r.id < selected.id &&
            nouns.test(word) &&
            /(?:本|单|表|册|簿|卡|页|屏|板|列|条|录|手册|提纲|清单)$/u.test(word) &&
            !fieldOnly.test(word)))
      )
        return fail("misbound-order");
    }
  }
  const explicitUpdate = changed.test(selected.t) || replacement.test(selected.t) || f.lifetime === "changed";
  for (const id of sorted(included)) {
    const r = rows[id - 1]!;
    if (valueRows.includes(r)) {
      if (
        denial.test(r.t) &&
        !r.t
          .split(/[，,。；;！!]/u)
          .some((s) => f.values.some((v) => matches(v, s)) && pureClaim(s) && replacement.test(s))
      )
        return fail("denied-selected");
      continue;
    }
    // A withdrawal of a named prior value may be stated after the
    // replacement. Require direct prior evidence of the old value for
    // this topic. A bare cancellation or an ambiguous reference wins.
    if (
      r.id > selected.id &&
      explicitUpdate &&
      denial.test(r.t) &&
      !roleOther.test(r.t) &&
      !localOnly.test(r.t) &&
      !conditional.test(r.t) &&
      !borrowed(r, rows) &&
      !otherAttribute(f, r.t) &&
      !f.values.some((v) => matches(v, r.t))
    ) {
      const old = lexical(r.t)
        .replace(/^(?:以前|过去|原先|原来|之前|旧|上次|刚才)(?:用)?的?/u, "")
        .replace(/(?:作废|不要了|不用了|停用|不算|撤回|取消|废了|删掉|别用了)了?$/u, "");
      if (
        old.length >= 2 &&
        rows
          .slice(0, selected.id - 1)
          .some(
            (t) =>
              t.actor === "U" &&
              relevant(t) &&
              matches(old, t.t) &&
              !borrowed(t, rows) &&
              !otherAttribute(f, t.t),
          )
      ) {
        included.delete(r.id);
        retired.add(r.id);
        continue;
      }
    }
    if (!affirm(r) || borrowed(r, rows) || retrospective(r, rows)) {
      if (
        r.id > selected.id &&
        !relevant(r) &&
        (roleOther.test(r.t) || /同事|同学|别人|同伴|对方|朋友/u.test(r.t)) &&
        !retrospective(selected, rows)
      ) {
        included.delete(r.id);
        dropped.add(r.id);
        continue;
      }
      const self = rows.slice(id, selected.id).some((z) => z.actor === "U" && reaffirm.test(z.t));
      if (self && r.id < selected.id && (roleOther.test(r.t) || borrowed(r, rows))) {
        included.delete(id);
        dropped.add(id);
        continue;
      }
      if (!denial.test(r.t) || !explicitUpdate || id > selected.id) return fail("qualifier");
    }
    if (
      r.id > selected.id &&
      denial.test(r.t) &&
      !relevant(r) &&
      !f.values.some((v) => matches(v, r.t)) &&
      rows
        .slice(selected.id, r.id - 1)
        .some((t) => roleOther.test(t.t) || /同事|别人|同学|邻居|伙伴/u.test(t.t))
    ) {
      included.delete(id);
      dropped.add(id);
      continue;
    }
    if ((denial.test(r.t) || (relative.test(r.t) && !relevant(r) && explicitUpdate)) && r.id < selected.id) {
      if (
        !explicitUpdate ||
        otherAttribute(f, r.t) ||
        conditional.test(r.t) ||
        roleOther.test(r.t) ||
        localOnly.test(r.t)
      )
        return fail("ambiguous-revision");
      included.delete(id);
      retired.add(id);
    }
  }
  if (explicitUpdate && !surname) {
    for (const id of olderProof(
      f,
      sorted(included).map((n) => rows[n - 1]!),
      rows,
    )) {
      included.delete(id);
      retired.add(id);
    }
  }
  // An earlier statement of the old value explains a transition but
  // cannot support the new value. Keep a separate on-topic anchor.
  if (explicitUpdate && !surname) {
    const anchor = sorted(included).findLast((id) => id <= selected.id && relevant(rows[id - 1]!));
    if (anchor !== undefined) {
      for (const id of sorted(included)) {
        const r = rows[id - 1]!;
        if (
          id >= anchor ||
          r.chat === selected.chat ||
          !relevant(r) ||
          !recurring(r.t) ||
          otherAttribute(f, r.t) ||
          valueRows.includes(r) ||
          !/(?:每|默认|惯用|一律|向来|原来|一般|一直|平时|以前|经常|总是|通常)/u.test(r.t)
        )
          continue;
        included.delete(id);
        retired.add(id);
      }
    }
  }
  for (const id of sorted(dropped)) {
    const r = rows[id - 1]!;
    if (
      r.actor === "U" &&
      r.id < selected.id &&
      explicitUpdate &&
      denial.test(r.t) &&
      !roleOther.test(r.t) &&
      !borrowed(r, rows) &&
      !otherAttribute(f, r.t) &&
      (relevant(r) || close(r, selected))
    ) {
      dropped.delete(id);
      retired.add(id);
    }
  }
  const hasTime = () => [...included].some((id) => recurring(rows[id - 1]!.t));
  if (!hasTime() && !retired.size) {
    // Returning to the same explicit topic can close a pending statement
    // after an interruption. Never borrow time words from a separate topic.
    if (!surname && lexical(f.subject).length >= 2) {
      const echo = visible.find(
        (r) =>
          r.id > selected.id && eligible(r) && relevant(r) && !denial.test(r.t) && !otherAttribute(f, r.t),
      );
      if (echo) {
        const next = rows[echo.id];
        const time = recurring(echo.t) ? echo : next;
        if (
          time &&
          eligible(time) &&
          recurring(time.t) &&
          !denial.test(time.t) &&
          /^(?:我|都|是|每一?.{1,2}|一直|每次|一向|总是|照旧|按|这样|如此|这么|这个|填写|写|填|做|来|记|排|就|的|呢|啊|哈|顺序)+$/u.test(
            lexical(time.t).replace(lexical(f.subject), ""),
          )
        ) {
          included.add(echo.id);
          included.add(time.id);
        }
      }
    }
    // Only a short adjoining time fragment can lend persistence, never an
    // arbitrary third person's statement or an unrelated task.
    for (const r of visible) {
      if (
        !eligible(r) ||
        Math.abs(r.id - selected.id) > 2 ||
        Math.abs(r.at - selected.at) > 5000 ||
        !recurring(r.t) ||
        denial.test(r.t)
      )
        continue;
      if (
        /^(?:今后|以后|从今起|往后|每一?.{1,2}|一直|回回|次次|一律|都这样|老规矩|向来|平常)(?:都|就|也|是)?(?:这个|这套|这样|如此|一样|照旧|这样来|按这个|用这个|这么来|这么写|这么排)?$/u.test(
          lexical(r.t),
        )
      )
        included.add(r.id);
    }
  }
  const raw = sorted(included).map((id) => rows[id - 1]!);
  if (
    raw.some((r) => !affirm(r) || borrowed(r, rows) || retrospective(r, rows)) ||
    constrained(raw, rows)
  )
    return fail("scope");
  if (!hasTime() && !(explicitUpdate && retired.size && cites.some((r) => recurring(r.t))))
    return fail("no-lasting-signal");
  const activeSubject = raw.findLast((r) => r.id <= selected.id && relevant(r));
  if (!surname && activeSubject && activeSubject.id < selected.id) {
    const between = rows.slice(activeSubject.id, selected.id - 1);
    const retracted = between.some(
      (z) =>
        z.actor === "U" &&
        (uncertain.test(z.t) || denial.test(z.t)) &&
        !retired.has(z.id) &&
        !otherAttribute(f, z.t) &&
        !conditional.test(z.t) &&
        !roleOther.test(z.t),
    );
    if (retracted) return fail("broken-reference");
  }
  if (retired.size && explicitUpdate) f.lifetime = "changed";
  f.cite = raw.map(cite);
  f.exclude = sorted([...dropped, ...retired]);
  f.trail = trace();
  // The proof object returned to callers always contains verbatim originals.
  // Use a separate, auditable matching view only for the recognized topic alias.
  const virtual = new Map<number, string>();
  for (const c of changes) virtual.set(c.ids[0]!, c.resolved);
  for (const r of valueRows) {
    if (denial.test(r.t)) {
      const clauses = r.t.split(/[，,。；;！!]/u);
      if (clauses.some((s) => denial.test(s) && f.values.some((v) => matches(v, s))))
        return fail("ambiguous-negation");
      const pos = clauses.filter(pureClaim).join(" ");
      if (!pos || !f.values.some((v) => matches(v, pos))) return fail("mixed-clauses");
      virtual.set(r.id, pos);
    }
  }
  const projection = virtual.size
    ? rows.map((r) => (virtual.has(r.id) ? { ...r, t: virtual.get(r.id)! } : r))
    : rows;
  const view = {
    ...f,
    cite: f.cite.map((c) => cite(projection[c.id - 1]!)),
  };
  const reason = verify(view, projection);
  if (reason) return fail(reason);
  const grounded = markingField(f);
  if (grounded) {
    const next = verify({ ...view, field: grounded }, projection);
    if (next) return fail(next);
    f.field = grounded;
    f.confidence = Math.min(f.confidence, 0.84);
  }
  return { reason: "accepted", ids: sorted(included), fact: f, trail: f.trail };
}
