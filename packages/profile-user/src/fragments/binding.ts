import { productRequirement } from "../preference-evidence.ts";
import { keyOf, lexical, matches, unsafeTerm } from "./source.ts";
import type { Candidate, Fact, Row } from "./source.ts";
import { nearbyQualifier } from "./qualifiers.ts";
import { retainRequest, scopedElsewhere } from "./revocation.ts";
import { bound, retrospective } from "./scope.ts";
import { affirmed, axis, bareWithdrawal, distinctFields, isFiller, isPlaceholder, isRecurring, isReport,
  isUpdate, isWithdrawal, mentions, namesFor, neighbors, notOwnersWords, order, ordinal, ownerClause, personal,
  pointsBack, refersTo, refersToField, temporary, uncertain } from "./topic.ts";

// Keep the original reader suggestions and the independently reconstructed
// facts together until later statements and competing versions are resolved.
// A rejected or ambiguous candidate can veto a claim but cannot be published.
type Evidence = {
  input: Candidate;
  verified?: Fact;
  names: string[];
  support: Row[];
  anchors: Row[];
  values: Row[];
  body: string;
  position: number;
  decision: "pending" | "withdrawn" | "other" | "supported";
};

const fiction = /产品需求|验收标准|示例代码中的|测试需求|如下需求|产品默认|扮演|角色设定|角色说|用户故事|要实现|仿写|改成第三人称|翻译成|假设|例句|测试句|改个标点|转为第三人称|演台词|(?:^|是)(?:范例|引文)/u;
const condition = /(?:只有|限于|仅当|适用|的话|的时候|如果|除非|只在|仅在|仅限|仅用于|才用|当且仅当|条件是|场合|周[一二三四五六日天]|星期[一二三四五六日天])/u;
const limited = /仅限|只[在有]|偶尔|视情况|有时|看情况|(?:只|仅).{0,5}时|如果|(?:[一二三四五六七八九十\d]+)(?:号|点钟)才/u;
const hesitation = /[?!？]|举例|假如|假设|只是试|演示|这样行吗|尚未|也许|可能|等下再|还不一定|未决定|打比方/u;
const correction = /打错|错字|口误|输错|别字|输入法|更正|纠正|更正下|手滑|不是这个|打成|写错|改字|笔误|\*/u;
const first = /开头|先[列给写放排记填写讲说标查摆]|最先|首先|排在前|打头|头一[项格列]|第[一1][列格项栏]|首[栏列项格行]|先$/u;
const nickname = /昵称|怎么叫|称呼|叫我|喊我|外号|绰号/u;
const later = (r: Row) => isWithdrawal(r.t) || isUpdate(r.t);
const together = (rows: Row[]) => rows.map(r => r.t).join("");
const present = (e: Evidence) => e.input.owner === "self" &&
  (e.input.lifetime === "standing" || e.input.lifetime === "changed");

function collect(rows: Row[], raw: Candidate, verified?: Fact): Evidence {
  const support = raw.cite.map(c => rows[c.id - 1]!).filter(row => row.actor === "U");
  const identity = raw.field === "称呼" || (nickname.test(raw.field + raw.subject) && nickname.test(together(support)));
  const input = identity ? { ...raw, field: "称呼", subject: "" } : raw;
  const names = namesFor(input, support);
  const anchors = support.filter(r => identity ? nickname.test(r.t) :
    (!!input.subject && matches(input.subject, r.t)) || mentions(names, r.t));

  // Only an explicit, nearby occurrence of the same object may repair a
  // missing heading. An exclusion, another choice or a session break wins.
  if (!anchors.length && support.length && names.length) {
    for (const row of neighbors(rows, support[0]!, -1)) {
      if (input.exclude.includes(row.id)) break;
      if (mentions(names, row.t) && !isReport(row.t) && !isWithdrawal(row.t)) {
        support.unshift(row);
        anchors.push(row);
        break;
      }
      const text = lexical(row.t);
      if (isWithdrawal(text) || text.length > 14 || (isRecurring(text) && !isReport(text)) ||
          (text.length > 4 && !correction.test(row.t) && !isReport(text))) break;
    }
  }
  const found = input.values.map(value => support.findLast(row =>
    // The containing row is needed to reject negation, but it cannot
    // supply a value omitted from the reader's actual quotation.
    input.cite.some(c => c.id === row.id && matches(value, c.quote)) &&
    affirmed(row, value, input.subject) && !notOwnersWords(rows, row) && !retrospective(row, rows)
  ));
  // Keep each value paired with its own turn, even when one is missing.
  const values = found.every((row): row is Row => !!row) ? found : [];
  return { input, verified, names, anchors, support, values, body: together(support),
    position: values.length ? Math.max(...values.map(v => v.id)) : support.at(-1)?.id ?? 0,
    decision: "pending" };
}

function asFact(e: Evidence): Fact {
  if (e.verified) return e.verified;
  const { input, support } = e;
  return { ...input, owner: "self", lifetime: input.lifetime === "changed" ? "changed" : "standing",
    cite: support.map(r => ({ id: r.id, quote: r.t })) };
}

function assess(e: Evidence, rows: Row[]): Evidence["decision"] {
  const { input, body, anchors, values, support, verified } = e;
  if (!support.length) return "pending";
  if (input.owner !== "self") return isReport(body) ? "other" : "pending";
  if (input.lifetime === "revoked") return isWithdrawal(body) && !retainRequest(body) ? "withdrawn" : "pending";
  if (!present(e) || input.confidence < 0.7 || !values.length || values.length !== input.values.length ||
      !anchors.length || (!verified && !e.names.length && input.field !== "称呼") ||
      (input.field !== "称呼" && unsafeTerm(input.subject)) || unsafeTerm(input.field) ||
      input.values.some(v => unsafeTerm(v) || isPlaceholder(v)) ||
      fiction.test(body) || productRequirement(body)) return "pending";
  if (verified?.trail?.withdrawn.some(id => id > e.position && later(rows[id - 1]!))) return "withdrawn";
  const own = support.map(r => ownerClause(r.t)).join("");
  if (values.some(r => /[?？]/u.test(r.t)) ||
      (support.some(r => ownerClause(r.t) !== r.t) && !isRecurring(own))) return "pending";
  if (verified) return "supported";

  // A direct suggestion missed by reconstruction must carry its own proof.
  // Neither a high confidence score nor a nearby assistant reply is proof.
  if (input.field.length > 20 || input.values.length > 5 ||
      (input.field !== "称呼" && !anchors.some(r => matches(input.subject, r.t)))) return "pending";
  if (!isRecurring(own) || uncertain.test(body) || hesitation.test(body) ||
      support.some(r => temporary.test(r.t) || condition.test(r.t) || limited.test(r.t)) ||
      (support.some(r => isReport(r.t)) && !support.some(r => personal.test(r.t))) ||
      (input.field === "称呼" && (input.values.length !== 1 || !nickname.test(body)))) return "pending";
  if (values.some(v => !anchors.some(a => a.chat === v.chat && Math.abs(v.at - a.at) <= 45_000))) return "pending";
  if (input.values.length > 1) {
    if ((!order.test(input.field) && !ordinal.test(body)) ||
        (order.test(input.field) && !first.test(body) && !ordinal.test(body)) ||
        new Set(input.values.map(lexical)).size !== input.values.length ||
        values.some((v, i) => i > 0 && values[i - 1]!.id > v.id)) return "pending";
    // Two values can be cited in the same turn. Check their actual order.
    for (const row of new Set(values)) {
      let cursor = 0;
      for (const [i, v] of values.entries()) {
        if (v !== row) continue;
        const text = lexical(input.values[i]!);
        const offset = lexical(row.t).indexOf(text, cursor);
        if (offset < 0) return "pending";
        cursor = offset + text.length;
      }
    }
  }
  const fact = asFact(e);
  if (nearbyQualifier(fact, rows) || bound(fact, support, rows)) return "pending";
  return "supported";
}

const equalValues = (a: Evidence, b: Evidence) => a.input.values.length === b.input.values.length &&
  a.input.values.every((v, i) => lexical(v) === lexical(b.input.values[i]!));
const sharedValue = (a: Evidence, b: Evidence) => a.values.some((v,i) => b.values.some((w,j) =>
  v === w && lexical(a.input.values[i]!) === lexical(b.input.values[j]!)));

function sameSubject(a: Evidence, b: Evidence) {
  if (a.input.field === "称呼" && b.input.field === "称呼") return true;
  return a.names.some(x => b.names.some(y => x.includes(y) || y.includes(x))) ||
    (keyOf(a.input) === keyOf(b.input)) || (sharedValue(a,b) && equalValues(a,b));
}
function linked(a: Evidence, b: Evidence) {
  return sharedValue(a,b) || (sameSubject(a,b) && !distinctFields(a.input.field, b.input.field));
}

// Track a deictic cancellation only while its topic is in focus. The
// author can return to a topic by naming it again, including in another
// session. Bare references never travel across that boundary.
function withdrawn(e: Evidence, rows: Row[], pool: Evidence[]) {
  const chosen = rows[e.position - 1]!;
  const { input, names } = e;
  let anchor: Row | undefined = chosen;
  let changedTopic = false;
  let qualifiers = "";
  const elsewhere = scopedElsewhere(asFact(e), rows);
  for (const row of rows.slice(e.position)) {
    if (row.actor !== "U") continue;
    const t = lexical(row.t);
    if (!t || isFiller(t) || elsewhere.has(row.id)) continue;
    if (anchor && (anchor.chat !== row.chat || row.at - anchor.at > 45_000 || row.id - anchor.id > 8)) {
      anchor = undefined;
      qualifiers = "";
    }
    const named = refersTo(names, t);
    const repeated = input.values.some(v => matches(v, row.t) && (lexical(v).length > 1 || t.startsWith(v)));
    // Even if the reader missed a replacement, do not use the obsolete
    // default. A temporary variant or another field leaves it intact.
    if (named && /改用|改成|改为|改选|换成|换为|换用|换到/u.test(t) &&
        !temporary.test(t) && !uncertain.test(t) && !condition.test(t) &&
        !distinctFields(input.field, t) && !isReport(t) && !repeated &&
        !/别改|没改|不改|不要改|别换|没换|不换|不要换/u.test(t)) return true;
    const stop = isWithdrawal(t);
    if (!stop && !named && !repeated && e.support.includes(row)) {
      anchor = row;
      qualifiers = "";
      changedTopic = false;
      continue;
    }
    if (!named && !repeated && pool.some(peer => peer !== e && peer.names.length &&
        peer.anchors.includes(row) && !sameSubject(e, peer))) {
      changedTopic ||= !!anchor;
      anchor = undefined;
      qualifiers = "";
      continue;
    }
    if (named || repeated) {
      anchor = row;
      qualifiers = t;
      changedTopic = false;
    }
    if (stop) {
      if (distinctFields(input.field, t) || (temporary.test(t) && !/以后|默认|从此|不再/u.test(t)) ||
          retainRequest(t) || /不撤|没撤|不要撤|别撤|没取消|别取消|别忘|不是不|不要删|不要取消|不要忘|别删/u.test(t) ||
          (isReport(t) && !personal.test(t) && !repeated)) continue;
      if (named || repeated || (anchor && bareWithdrawal(t) && !distinctFields(input.field, qualifiers))) return true;
      if (pointsBack(t) && changedTopic && row.chat === chosen.chat) return true;
      anchor = undefined;
      qualifiers = "";
    } else if (!named && !repeated && anchor) {
      if (t === lexical(input.field) || refersToField(t) || /^(?:我|说|是)$/u.test(t) || (isRecurring(t) && t.length < 8)) {
        qualifiers += t;
      } else {
        changedTopic = true;
        anchor = undefined;
        qualifiers = "";
      }
    }
  }
  return false;
}

function superseded(e: Evidence, peer: Evidence) {
  if (peer === e || !linked(e, peer)) return false;
  if (peer.decision === "other" && sharedValue(e, peer)) return true;
  if (peer.decision === "withdrawn" && peer.input.lifetime === "revoked") {
    return peer.support.some(r => r.id >= e.position && isWithdrawal(r.t) && !retainRequest(r.t));
  }
  if (peer.decision !== "supported" || peer.position <= e.position || equalValues(e,peer) ||
      sharedValue(e,peer)) return false;
  return peer.input.lifetime === "changed" || peer.support.some(r => r.id > e.position && isUpdate(r.t));
}

function comparable(a: Evidence, b: Evidence) {
  if (keyOf(a.input) === keyOf(b.input)) return true;
  if (!linked(a,b)) return false;
  if (sharedValue(a,b) || equalValues(a,b)) return true;
  const x = a.input.field, y = b.input.field;
  if (axis(x) >= 0 && axis(y) >= 0) return axis(x) === axis(y);
  return x.includes(y) || y.includes(x) || (ordinal.test(x) && ordinal.test(y)) || /选择|偏好|默认|常用/u.test(x + y);
}
function partOfSequence(a: Evidence, b: Evidence) {
  return a.values.length < b.values.length && sharedValue(a,b) &&
    (order.test(b.input.field) || (b.values.length === 2 && ordinal.test(b.body))) &&
    a.input.values.every(v => b.input.values.some(w => lexical(v) === lexical(w)));
}

export function bindPreferences(rows: Row[], reconstructed: Fact[], proposals: Candidate[]) {
  const pool = [...reconstructed.map(f => collect(rows, f, f)), ...proposals.map(c => collect(rows, c))];
  for (const e of pool) e.decision = assess(e, rows);
  for (const e of pool) {
    if (e.decision === "supported" && withdrawn(e, rows, pool)) e.decision = "withdrawn";
  }
  const survivors = pool.filter(e => e.decision === "supported" && !pool.some(p => superseded(e,p)));
  // Prefer a reconstructed source over its direct duplicate. Check *all*
  // competing versions before choosing a winner, including a third duplicate
  // after two inconsistent choices. An unresolved conflict blocks the slot.
  const ranked = survivors.sort((a,b) => Number(!!b.verified) - Number(!!a.verified) ||
    b.values.length - a.values.length || b.input.confidence - a.input.confidence || b.support.length - a.support.length);
  const selected: Evidence[] = [];
  for (const e of ranked) {
    if (selected.some(p => comparable(e,p) && equalValues(e,p))) continue;
    if (survivors.some(p => p !== e && comparable(e,p) && !equalValues(e,p) && !partOfSequence(p,e))) continue;
    selected.push(e);
  }
  return selected.map(asFact);
}
