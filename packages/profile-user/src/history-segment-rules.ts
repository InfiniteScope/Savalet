import { compact, evaluate, type Failure, type Proposal, type Rule } from "./history-rules.ts";
import { personal, position } from "./history-segments.ts";
import { unresolved } from "./history-revisions.ts";
import { reviewable, type Observation } from "./history-window.ts";
import { former, quotedVoice, replacement, reportedSpeech, retractsChoice, temporaryChoice } from "./preference-evidence.ts";

type Choice = Proposal & { pick: Observation };
const change = /改(?:用|为|成|选|要|做|写|回)|换(?:用|成|回)|不再|作废|纠正|说错|退回|撤(?:销|回)|收回|\b(?:switch(?:ed)?|changed?|replac(?:e|ed)|instead|retract|cancel|actually|rather than|no longer)\b/i;
const empty = /^(?:我|本人|我的|这个|之前|偏好|习惯|一向|每次|都|一般|通常|喜欢|偏爱|以后|从今|默认|日常|平时|现在|改用|改成|换成|改为|选择|个人|i|me|my|prefer|usually|whenever|fromnowon|now|instead|switchto)+$/i;
const includes = (text: string, key: string) => !!compact(key) && compact(text).includes(compact(key));
const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
const literal = (text: string, key: string) => normalize(text).includes(normalize(key));

function samePart(a: Observation, b: Observation) {
  const left = position(a), right = position(b);
  return !!left && left.segment === right?.segment && left.section === right.section;
}

// A caption can join two separate quotes. Split only an exact terminal
// attribute when the object and the field are both present verbatim.
function subject(topic: string, axis: string) {
  if (compact(axis).length < 2 || !normalize(topic).endsWith(normalize(axis))) return;
  const prefix = topic.slice(0, -axis.length);
  if (!/\p{Script=Han}/u.test(axis) && !/[ ·-]$/.test(prefix)) return;
  const head = prefix.replace(/(?:的|[ ·-])+$/u, "");
  if (compact(head).length >= 2 && !empty.test(compact(head))) return head;
}

function labels(rule: Rule, quotes: string[], heading?: Observation) {
  let topic = rule.topic.trim(), axis = rule.axis.trim();
  if (heading) {
    const pair = /^(?:我的)?(.{2,20})的([^，,。！!]{1,14})$/.exec(heading.sample.user);
    const q = rule.cite[heading.sample.id]!;
    if (pair && includes(q, pair[1]!) && includes(q, pair[2]!)) {
      topic = pair[1]!;
      axis = pair[2]!;
    }
  } else if (!quotes.some(q => includes(q, topic)) && quotes.some(q => includes(q, axis))) {
    const head = subject(topic, axis);
    if (head && quotes.some(q => literal(q, head))) topic = head;
  }
  if (/^我的(?=.{2,})/u.test(topic) && quotes.some(q => q.includes(topic))) topic = topic.slice(2);
  const field = quotes.some(q => includes(q, axis)) && !includes(topic, axis) && !empty.test(compact(axis));
  return { topic, axis, field };
}

// Supply only independently cited words. A terse value may omit both
// the heading and the original predicate identifying the user's habit.
function restore(rule: Rule, rows: Observation[], pick: Observation, field: boolean, chinese: boolean) {
  const { topic, axis, cite } = rule;
  const quote = cite[pick.sample.id]!, heading = position(pick)!.scope;
  let value = rule.value;
  const residual = compact(value).replace(compact(topic), "").replace(compact(axis), "")
    .replace(/^(?:我|的|是|为|本人|以后|通常|一般|喜欢|一直|默认|习惯|改成|改用|选择|使用|选用|用|选)+/, "");
  if (chinese && (field || heading) && rows.length > 1 && (includes(quote, value) ||
      residual.length >= 2 && compact(quote).endsWith(residual) && (includes(quote, axis) || heading)) &&
      !/[，,；;。!！].+/.test(quote)) {
    const prior = rows[rows.indexOf(pick) - 1];
    const leading = prior && /^(?:我|一般|通常|总是|每次|一直|向来|习惯|喜欢|选择|偏好|默认|要|用|先|会|都|以后|改用){1,5}$/.test(prior.sample.user)
      && position(prior)!.position + 1 === position(pick)!.position ? prior.sample.user : "";
    value = leading + quote.replace(/[。.!！]+$/, "");
  }
  if (field && !includes(value, axis)) value = chinese ? axis + value : axis + ", " + value;
  if (!includes(value, topic)) value = chinese ? topic + "，" + value : "For " + topic + ", " + value;
  return value;
}

function verify(raw: unknown, batch: Observation[], all: Observation[], seen: Set<string>): Choice | Failure {
  const rule = raw as Rule & { pick?: string };
  const cite = rule?.cite;
  const rows = cite && typeof cite === "object" && !Array.isArray(cite)
    ? batch.filter(r => Object.hasOwn(cite, r.sample.id)) : [];
  const fail = (reject: Failure["reject"]): Failure => ({ reject, rows });
  const first = rows[0], last = rows.at(-1);
  if (!first || !last || rows.length > 10 || Object.keys(cite).length !== rows.length ||
      rows.some(r => !samePart(first, r))) return fail("reject_ids");
  const start = position(first)!.position, end = position(last)!.position;
  if (end - start > 18) return fail("reject_independence");
  if (!reviewable(rule.topic, 72) || !reviewable(rule.axis, 48) || !reviewable(rule.value, 240) ||
      !["habit", "criterion", "standing", "effect", "change"].includes(rule.kind)) return fail("reject_schema");
  for (const { sample: { id, user } } of rows) {
    const quote = cite[id];
    if (!reviewable(quote, 72) || !compact(quote) || !user.includes(quote)) return fail("reject_quote");
    if (temporaryChoice.test(user) || reportedSpeech(user) || quotedVoice(user, quote) ||
        retractsChoice(user) || unresolved(user)) return fail("reject_change");
  }
  const pick = rule.pick === undefined ? last : rows.find(r => r.sample.id === rule.pick);
  if (!pick) return fail("reject_ids");
  if (seen.has(pick.fingerprint) && !rows.some(r => !seen.has(r.fingerprint) &&
      personal(r.sample.user) && position(r)!.position >= position(pick)!.position)) return fail("reject_seen");
  const quoted = rows.map(r => cite[r.sample.id]!);
  const heading = position(pick)!.scope;
  if (heading && !rows.includes(heading)) return fail("reject_quotes");
  const { topic, axis, field } = labels(rule, quoted, heading);
  const choice = cite[pick.sample.id]!;
  const chosen = compact(choice).replace(/^(?:我|的|现在|已经|以后|默认|就|还是|一般|通常|喜欢|偏爱|选择|改成|改用|改为|换成|用|选|要|请|是|i|my|prefer|usually|always|now|fromnowon|switchto|instead)+/i, "");
  const activity = rows.some(r => r.revision?.activity && includes(r.revision.activity, topic));
  if (empty.test(compact(topic)) || empty.test(compact(choice)) || former.test(choice) && !replacement.test(choice) ||
      compact(topic) === compact(choice) || !activity && (chosen === compact(topic) ||
      rows.length === 1 && !personal(choice))) return fail("reject_vague");
  if (!activity && !quoted.some(q => includes(q, topic))) return fail("reject_activity_claim");
  if (!activity && !batch.some(r => samePart(first, r) && position(r)!.position >= start - 8 &&
      position(r)!.position <= end && personal(r.sample.user))) return fail("reject_duration");
  const material = rows.map(r => r.sample.user).join(" ");
  if (!reviewable(material, 520)) return fail("reject_support");
  const changed = rows.some(r => change.test(r.sample.user) || r.revision);
  if (!activity && (changed || rule.kind === "change") && !includes(choice.split(change)[0]!, topic) &&
      !rows.some(r => r !== pick && includes(cite[r.sample.id]!, topic))) return fail("reject_change");
  const chinese = /\p{Script=Han}/u.test(material);
  const value = restore({ ...rule, topic, axis }, rows, pick, field, chinese);
  if (!chosen || !includes(value, chosen) && !includes(choice, value) && compact(choice).length < 5) return fail("reject_match");

  // One-character components need the ordinary bounded-fragment check.
  // Use only whole user turns, never a model-supplied reconstruction.
  let proof = rows;
  if (rows.length > 1 && quoted.some(q => compact(q).length === 1)) {
    const parts = rows.map(r => r.sample.user);
    const fragment = { start, parts, text: parts.join(chinese ? "" : " ") };
    if (parts.some((part, i) => part !== quoted[i]) || !reviewable(fragment.text, 160)) return fail("reject_quotes");
    proof = rows.map(r => ({ ...r, fragment }));
  }
  const context = proof === rows ? all : all.map(r => proof[rows.indexOf(r)] ?? r);
  const checked = evaluate({ ...rule, kind: heading ? "change" : rule.kind, topic, axis, value }, proof, context, seen);
  if ("reject" in checked) return { ...checked, rows };
  if (!includes(checked.draft.value, topic) || field && !includes(checked.draft.value, axis)) return fail("reject_activity_claim");
  if (heading) {
    const body = compact(checked.draft.value).replace(compact(topic), "").replace(compact(axis), "")
      .replace(/^(?:我|的|是|为|本人|对于|关于)+/, "");
    if (!field || !change.test(choice) || !body || !compact(choice).includes(body) ||
        !includes(checked.draft.value, chosen)) return fail("reject_change");
    checked.heading = heading;
  }
  checked.rows = rows;
  return Object.assign(checked, { pick });
}

function outdated(p: Choice, peers: Choice[], batch: Observation[]) {
  const here = position(p.pick)!, at = here.position;
  const { topic, axis } = p.rule;
  if (peers.some(q => p !== q && (q.changed || q.rows.some(r => change.test(r.sample.user))) &&
      samePart(p.pick, q.pick) && position(q.pick)!.position > at &&
      compact(topic) === compact(q.rule.topic) && compact(axis) === compact(q.rule.axis))) return true;
  return batch.some((row, index) => {
    const where = position(row)!, text = row.sample.user;
    if (where.segment !== here.segment || where.position <= at || p.rows.includes(row) || !change.test(text)) return false;
    // A disputed field can prevent a stale draft. It cannot establish
    // a new choice across a gap or invalidate a different subject.
    const before = batch[index - 1];
    const cue = before && samePart(before, row) && position(before)!.position + 1 === where.position && before !== p.pick
      ? before.sample.user : "";
    const named = compact(axis).length >= 2 && includes(cue, axis) && p.rows.some(r => includes(r.sample.user, axis));
    if (named && where.position - at <= 8 && !peers.some(q => q !== p && q.pick.session === p.pick.session &&
        compact(q.rule.axis) === compact(axis) && compact(q.rule.topic) !== compact(topic))) return true;
    if (!samePart(p.pick, row)) return false;
    return includes(text, axis) && includes(text, topic) || where.position === at + 1 &&
      /^(?:(?:我|以后|今后|现在|换个|还是|那就|目前|都|就|这个|那个|这项|这条|偏好|选择|习惯|默认|原来|的是|，|,| )*(?:改用|改成|改为|换成|撤回|收回|取消|作废)|(?:now |actually |from now on )?(?:switch|change|cancel|retract|scratch)\b)/i.test(text);
  });
}

export function reviewSegment(items: unknown[], batch: Observation[], all: Observation[], seen: Set<string>) {
  const checked = items.map(item => verify(item, batch, all, seen));
  const active = checked.filter((p): p is Choice => "draft" in p);
  return checked.map((p): Proposal | Failure => "draft" in p && outdated(p, active, batch)
    ? { reject: "reject_change", rows: p.rows } : p);
}

function plain(s: string) {
  const n = [...s.replace(/[ -]/g, "")].length;
  return n >= 2 && n <= 26 && /^[\p{L}\p{N}]+(?:[ -]+[\p{L}\p{N}]+)*$/u.test(s);
}

// The user reviews the label and statement. Never rely on a hidden
// dimension or generated axis to authorize retrieval for another field.
export function visibleField(p: Proposal) {
  if (p.legacyWording || !p.rows.every(r => position(r))) return;
  const { topic, axis, cite } = p.rule;
  const scope = subject(topic, axis) ?? topic;
  if (!plain(scope) || !plain(axis) || compact(scope) === compact(axis)) return;
  for (const s of [scope, axis]) {
    if (!literal(p.draft.value, s) || !Object.values(cite).some(q => literal(q, s))) return;
  }
  const label = scope + " · " + axis;
  if (reviewable(label, 72)) p.draft.label = label;
}
