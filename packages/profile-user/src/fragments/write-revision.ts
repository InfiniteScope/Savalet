/** A change needs an affirmative, re-anchored new value. A denial may only
 * retire a previously demonstrated, named value in the same attribute. */
import type { Row, Fact } from "./source.ts";
import { matches, lexical, conditional, localOnly, roleOther, cancel } from "./source.ts";
import { otherAttribute } from "./revocation.ts";
import { borrowed, exception } from "./timeline.ts";
import { retrospective } from "./scope.ts";

const priorName =
  /^(?:(?:以前|过去|原先|原来|之前|旧|上次|刚才)(?:用)?的?|那个|那款)?([\p{L}\d+#]{2,14}?)(?:那(?:个|款|项|种|条))?(?:就|我就|也)?(?:作废|不要了?|不用了?|停用|不算|撤回|取消|废了|删掉|别(?:再)?(?:用|写|印|签|选)了?|不再用)了?$/u;
const change = /^(?:我|现在|这次起|往后|今后|以后|都|统一|全|从现在起)*(?:改|换)(?:用|成|为|到)?/u;
const permanent =
  /(?:一向|一贯|一直|惯用|常用|默认|向来|习惯|老规矩|以前|每|平时|通常|一律|今后|以后|往后|总是|统一)/u;
const unsafe = (r: Row, all: Row[]) =>
  r.actor !== "U" ||
  roleOther.test(r.t) ||
  localOnly.test(r.t) ||
  conditional.test(r.t) ||
  exception(r.t) ||
  borrowed(r, all) ||
  retrospective(r, all) ||
  /[?？“”「」]|不确定|没定|先试|没想好|先别|临时|^别人的|^他|^她/u.test(r.t);
export function earlierChoice(f: Fact, selected: Row, rows: Row[], visible: Row[]) {
  // A later confirmation may repeat the new value. Bind the change
  // to the affirmative operation, never to an isolated qualifier.
  if (!change.test(lexical(selected.t)) && f.values.length === 1 && permanent.test(selected.t)) {
    const operation = rows[selected.id - 2];
    if (
      operation &&
      operation.chat === selected.chat &&
      selected.gap >= 0 &&
      selected.gap <= 4200 &&
      change.test(lexical(operation.t)) &&
      f.cite.some((c) => c.id === operation.id && matches(f.values[0]!, c.quote)) &&
      !unsafe(selected, rows) &&
      !cancel.test(selected.t)
    )
      selected = operation;
  }
  if (
    f.lifetime !== "changed" ||
    f.values.length !== 1 ||
    !f.subject ||
    f.field === "称呼" ||
    !change.test(lexical(selected.t)) ||
    unsafe(selected, rows)
  )
    return;
  const within = (r: Row) => visible.some((z) => z.id === r.id);
  const tail = rows
    .slice(selected.id, selected.id + 3)
    .find((r) => r.chat === selected.chat && r.at - selected.at <= 8000 && priorName.test(lexical(r.t)));
  if (!tail || !within(tail) || unsafe(tail, rows) || otherAttribute(f, tail.t)) return;
  const value = priorName.exec(lexical(tail.t))![1]!;
  if (
    matches(f.values[0]!, value) ||
    matches(value, f.values[0]!) ||
    /^(?:那个|这个|之前|原来|新的|旧的|前面|刚才|上次|默认|设定|以上|规则|做法|选择|设置|约定|旧值)$/u.test(
      value,
    )
  )
    return;
  let recent = rows
    .slice(Math.max(0, selected.id - 4), selected.id - 1)
    .reverse()
    .find((r) => r.actor === "U");
  if (
    !recent ||
    !within(recent) ||
    recent.chat !== selected.chat ||
    selected.at - recent.at > 5500 ||
    unsafe(recent, rows) ||
    otherAttribute(f, recent.t) ||
    cancel.test(recent.t)
  )
    return;
  const attribute = lexical(recent.t);
  if (attribute === lexical(f.field) && attribute !== lexical(f.subject) && attribute.length >= 2) {
    const head = rows[recent.id - 2];
    if (
      !head ||
      !within(head) ||
      head.chat !== recent.chat ||
      recent.gap < 0 ||
      recent.gap > 4000 ||
      unsafe(head, rows) ||
      cancel.test(head.t) ||
      otherAttribute(f, head.t) ||
      !f.cite.some((c) => c.id === recent!.id) ||
      !matches(f.subject, head.t)
    )
      return;
    recent = head;
  }
  const topic = lexical(f.subject);
  let base = lexical(recent.t)
    .replace(/^(?:说回|关于|我的|我|那个)/u, "")
    .replace(/(?:那个|的话|呢|啊|哈|吧)$/u, "");
  const field = topic.slice(base.length);
  const exact = matches(topic, base);
  if (
    !exact &&
    !(
      base.length >= 2 &&
      topic.startsWith(base) &&
      /^(?:底色|颜色|配色|图案|格式|字号|字体|方向|材质|型号)$/u.test(field)
    )
  )
    return;
  if (exact) base = topic;
  const earlier = rows
    .slice(0, recent.id - 1)
    .filter(
      (r) =>
        within(r) &&
        matches(value, r.t) &&
        !unsafe(r, rows) &&
        !cancel.test(r.t) &&
        permanent.test(r.t) &&
        !otherAttribute(f, r.t) &&
        !/(?:不爱|不要|否定|拒绝|不用|没有|不是|不想|不使用)/u.test(r.t),
    );
  for (const old of earlier.reverse()) {
    const header = rows[old.id - 2];
    const direct = matches(topic, old.t);
    if (
      !direct &&
      (!header ||
        !within(header) ||
        header.chat !== old.chat ||
        old.gap < 0 ||
        old.gap > 4200 ||
        unsafe(header, rows) ||
        !matches(topic, header.t) ||
        otherAttribute(f, header.t) ||
        cancel.test(header.t))
    )
      continue;
    const ids = direct ? [old.id] : [header!.id, old.id];
    if (
      old.id >= recent.id ||
      rows
        .slice(selected.id, tail.id - 1)
        .some(
          (z) =>
            z.actor === "U" &&
            (unsafe(z, rows) || cancel.test(z.t) || !/(?:这个|都|今后|以后|往后|一直|每次|新的)/u.test(z.t)),
        )
    )
      continue;
    return { old: ids, topic: base, field: exact ? f.field : field, anchor: recent.id, negative: tail.id };
  }
}

/** Demote a clearly superseded prefix even when it was written in the
 * same chat. This function only removes support. It never adds evidence. */
export function olderProof(f: Fact, proof: Row[], all: Row[]) {
  if (f.lifetime !== "changed" || f.values.length !== 1 || !f.subject) return [];
  const value = f.values[0]!;
  const operation = proof.find(
    (r) =>
      matches(value, r.t) &&
      /^(?:我|现在|往后|以后|今后|从今|都|统一)*(?:改|换|签|写|选|用|印)/u.test(lexical(r.t)),
  );
  if (!operation || unsafe(operation, all)) return [];
  const anchor = proof.findLast(
    (r) =>
      r.chat === operation.chat &&
      r.id < operation.id &&
      operation.at - r.at <= 7000 &&
      matches(f.subject, r.t) &&
      !matches(value, r.t) &&
      !otherAttribute(f, r.t) &&
      !unsafe(r, all) &&
      !cancel.test(r.t),
  );
  if (!anchor || operation.id - anchor.id > 4) return [];
  const old = proof.filter((r) => r.id < anchor.id);
  if (
    !old.length ||
    old.some((r) => unsafe(r, all) || matches(value, r.t) || otherAttribute(f, r.t) || cancel.test(r.t))
  )
    return [];
  if (!matches(f.subject, old[0]!.t) || old.length > 2) return [];
  const previous = old.at(-1)!;
  if (previous.chat !== old[0]!.chat || previous.at - old[0]!.at > 4500) return [];
  const utterance = lexical(previous.t).replace(lexical(f.subject), "").replace(lexical(f.field), "");
  const earlier = utterance.match(
    /^(?:我|每一?.{1,2}|习惯|一直|一向|固定|一律|总是|平时|通常|原来|以前|都|默认|常常|惯用){1,4}(?:写|签|印|用|放|选|挑|贴|穿|画)?([\p{L}\d+#]{2,10})$/u,
  )?.[1];
  if (!earlier || earlier.includes(lexical(value)) || lexical(value).includes(earlier)) return [];
  const oldIds = old.map((r) => r.id);
  for (const r of proof) {
    if (
      r.id <= operation.id ||
      r.chat !== operation.chat ||
      r.at - operation.at > 9500 ||
      unsafe(r, all) ||
      matches(value, r.t)
    )
      continue;
    const t = lexical(r.t);
    if (
      /^(?:原来|以前|过去|先前|之前|旧的|原先)(?:的|那种|那款|那个|的那种|那一项|那条|那套)(?:我|我就|都|就)?(?:不要|作废|弃|放弃|弃用|不用|算了|取消|停用)了?$/u.test(
        t,
      ) ||
      priorName.exec(t)?.[1] === earlier
    )
      oldIds.push(r.id);
  }
  return oldIds;
}
