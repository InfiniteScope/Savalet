import type { Observation } from "./history-window.ts";
import type { Proposal } from "./history-rules.ts";
import { condition, independentStatements, productRequirement, quotedVoice, reportedSpeech, replacement, temporaryChoice } from "./preference-evidence.ts";
import { activityFrame } from "./preference-frame.ts";
import { discontinued, narrativeContext } from "./preference-lifecycle.ts";
import { withdrawalIntent } from "./preference-withdrawal.ts";

// Negative evidence is local to the review. It can veto a pending proposal,
// never grant a new permission, establish a preference or edit a profile.
const compact = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
const undecided = /(?:没(?:有)?|还没|尚未|没有再|不再|不)(?:想好|选定|决定|定好|定了|确定|固定|设定|指定)|没(?:想法|定数|偏好)|还在(?:想|考虑)|\b(?:undecided|unsettled|unsure|don't know yet|not sure yet|haven['’]t decided|have not decided|no (?:fixed |set )?(?:preference|rule|choice))\b/i;
const cessation = /(?:不再|已(?:经)?不|不用|不需要|不想|不固定|没(?:有)?了|撤回|收回|作废|取消|不.{1,38}了)|\b(?:no longer|not any ?more|not true|not still|not current|stopped|withdraw|retract|obsolete|changed my mind)\b/i;
const revision = /^(?:我)?(?:改|换)|最近|刚才|原先|原来|之前|现在|新(?:的)?(?:习惯|做法|规则|选择)|不过|后来|但是|改(?:了|成|为|用|选)|换成|\b(?:however|but|recently|these days|instead|changed|formerly|previously|actually|old (?:way|habit))\b/i;
const indirect = /(?:这一?|那一?|刚才|以前|之前|原(?:来|先))(?:[个条种项套句]|说的|提到的|的|我|一){0,5}(?:习惯|偏好|规则|默认|方式|做法|方法|选择|要求|条|句话)|这样|那样|这么|那么|\b(?:this|that|previous|earlier|old) (?:rule|habit|choice|preference|way)\b/i;
const hypothetical = /[?“”？「」"]|如果|假如|假设|要是|可能|也许|我没说|我没有说|并不是说|不是说|不代表|不意味|并非|\b(?:maybe|perhaps|might|imagine|suppose|hypothetical|would|what if|never said|not saying)\b/i;
const assertion = /我(?:通常|经常|一直|已经|喜欢|偏爱|习惯|偏好|更|都|一般|要求|最)|以后|今后|往后|改(?:用|为|选|成)|换(?:成|用)|每次|一律|\b(?:I (?:prefer|always|usually|choose|like)|from now on|instead I|switched to)\b/i;
const negated = /已经不|不再|不用|不(?:喜欢|需要|考虑|会|想|打算|要求|选|用|是)|不.{1,36}了|收回|作废|撤销|取消|\b(?:no longer|stopped|withdraw|retract|cancel|not|never|dislike|without)\b|n['’]t\b/i;
const leading = /^(?:(?:但是|不过|但|然而|其实|那|我(?=最近|现在|如今|以后|往后|今后)|最近|现在|如今|以后|往后|今后|从现在起|之前|原来|以前|已经)[，, ]*|(?:now|but|however|these days|from now on|going forward|previously|formerly)[ ,]+){1,6}/i;

function ended(s: string) {
  return cessation.test(s) && (indirect.test(s) || /(?:这|那)(?:个|一项|一点|一条)[了啦吧。.!]*$/.test(s)) ||
    /不(?:想|用|选|喜欢|需要|想要|固定|照做|定|要|这样|这么做|偏好)了|(?:之前|刚才|原来).{0,22}(?:改掉|撤回|取消|作废)了?|\b(?:(?:not|isn't|isn’t|wasn't) (?:any ?more|true|valid)|I don't do that anymore|scratch that|no longer (?:applies|true|valid))\b/i.test(s);
}

const changing = (s: string) => replacement.test(s) || revision.test(s) || undecided.test(s) || cessation.test(s) || ended(s);
const other = /我的(?!偏好|选择|做法|习惯|要求|规则|第一|默认|方式).{1,18}(?:都|已经|不|喜欢|偏好|认为|说)|(?:朋友|同事|家人|别人|她|他们|我的同伴|我们)(?:说|不|喜欢|想|都|通常|已经|现在)|\b(?:they|we|he|she|applies to (?:others|other people|someone else)|my (?:colleague|friend|family))\b/i;
export function directRevision(s: string) {
  // “I take that back, I haven't decided yet” ends the old choice even
  // if the uncertainty about a replacement is only temporary.
  const declaration = ended(s) ? s.replace(/[，,。；;!. ]+我?(?:暂时|目前|还|现在|尚|依然|我|仍然)*(?:没|未|不定了|不确定|不想定|I['’]m undecided|I haven['’]t|I have not).{0,38}$/i, "") : s;
  return !temporaryChoice.test(declaration) && !hypothetical.test(s) && !other.test(s) && !reportedSpeech(s) &&
    !productRequirement(s) && !quotedVoice(s, s) && !narrativeContext(s);
}

// Temporal adverbs and discourse markers can introduce unrelated facts.
// They may influence batching of eligible turns, never select a new one.
export function revisionContext(s: string, prior?: string) {
  if (s.length > 180 || !changing(s) || !directRevision(s) ||
      /帮我|请你|麻烦|告诉我|同事|朋友|别人|他说|她说|\b(?:help|could you|please|friend|my colleague)\b/i.test(s)) return false;
  if (prior === undefined) return true;
  const before = revisionFrame(prior), now = revisionFrame(s);
  if (now && (!before || compact(before.activity) !== compact(now.activity))) return false;
  const method = now?.method ?? s.replace(leading, "");
  if (replacesPosition(prior, s)) return true;
  if ((ended(s) || unresolved(s)) && (indirect.test(s) ||
      /^(?:我|还没|尚未|没|不|未|收回|取消|撤回|I\b|not\b|no longer\b|undecided\b|scratch that\b)/i.test(method))) return true;
  if (/^(?:我)?(?:就|都)?(?:改|换)(?:为|成|用|按|选)|^(?:switch(?:ed)? to|replace (?:it|that) with)\b/i.test(method)) return true;
  if (!cessation.test(s) && !negated.test(s)) return false;
  const previous = before?.method ?? prior;
  return matches(previous, method) || names(previous, method);
}

export function unresolved(s: string) {
  return !condition(s) && (undecided.test(s) || ended(s) || discontinued(s)) && directRevision(s) &&
    !s.split(/[，,。;；!！]|\.(?: |$)/).some(t => t.length >= 6 && !undecided.test(t) &&
      !ended(t) && !cessation.test(t) && assertion.test(t));
}

// Bind contiguous observations only, before sorting and content deduplication.
// A hidden cancellation is never attached to a wire sample or prior prompt.
const previous = new WeakMap<Observation, Observation>();
const cancelled = new WeakMap<Observation, string>();
export const priorObservation = (row: Observation) => previous.get(row);
export function noteSuccessor(row: Observation, next: Observation | string, time: number) {
  if (time && row.time && time < row.time) return;
  if (typeof next !== "string") previous.set(next, row);
  else if ((!time || !row.time || time - row.time <= 45000) && changing(next) && directRevision(next) &&
      withdrawalIntent(next) && (negated.test(next) || cessation.test(next))) cancelled.set(row, next);
}

function revisionFrame(text: string) {
  const clean = text.replace(leading, "").replace(/^I now /i, "I ");
  const direct = activityFrame(clean);
  if (direct || clean === text) return direct;
  const future = /^(?:我|在)?([^，,；;。]{2,36}?)(?:时)?(?:我)?都([^，,；;。]{2,64})[。.！!]*$/.exec(clean);
  if (future && !/我|他|她|它|你|的|如果/.test(future[1]!)) return { activity: future[1]!, method: future[2]! };
}
export const revisionTopic = (text: string) => compact(revisionFrame(text)?.activity ?? "");

// Replacing the first step or ordering criterion does not replace other
// choices made in the same activity. Keep multi-step instructions intact.
function slot(s: string, contextual = false) {
  if (/[,，、；;]|然后|接着|\b(?:and|then)\b/i.test(s)) return;
  if (/按(?:照)?.{1,32}(?:排列|排序|排|列出)|\b(?:rank|order|sort)(?:ed|ing)? by\b/i.test(s)) return "order";
  if (/最(?:看重|重视|在意|关心|要紧|重要)|(?:优先|首先)(?:考虑|看重|看)|第一(?:考虑|要素|标准)|\b(?:most important|top priority|care most|prioriti[sz]e)\b/i.test(s)) return "priority";
  if (/^(?:我|都|会|习惯于?|总是|通常|要|一般|经常){0,5}先|\bfirst[.! ]*$/i.test(s)) return "first";
  if (contextual && /(?:先|首先).{2,44}$|\bfirst\b/i.test(s)) return "first";
  const field = /^([\p{Script=Han}]{2,10}?)(?:我)?(?:偏好|偏爱|喜欢|习惯用|选用).{2,40}$/u.exec(s)?.[1];
  return field && !/我|你|他|她|不|只|最|上次|现在|以后/.test(field) ? "field:" + field : undefined;
}

export function replacesPosition(old: string, next: string) {
  const earlier = slot(activityFrame(old)?.method ?? old, true);
  return !!earlier && earlier === slot(next, true) && !condition(next) && !cessation.test(next) &&
    /改|换|以后|今后|往后|现在|\b(?:now|instead|switch|rather)\b/i.test(next);
}

// Compare only the object of a decision. Prefixes expressing speaker,
// frequency or opinion alone must never connect two unrelated choices.
function units(text: string) {
  const body = text.normalize("NFKC").toLowerCase()
    .replace(/(?:我|每次|通常|一般|以后|改用|习惯于?|经常|喜欢|偏爱|偏好|选择|已经|不再|需要|总是|之前|现在|优先|这样|直接|只要|都会|我的|刚才|每种|(?:都)?不|最近|的)/g, " ");
  const terms = new Set<string>();
  for (const token of body.match(/[a-z]{3,}|\p{Script=Han}{2,}|\d+/gu) ?? []) {
    if (/[a-z]/.test(token)) {
      if (!/^(?:not|don|from|when|with|this|that|the|for|now|longer|usually|always|used|have|prefer|like|choose|anymore|first|only|these|days)$/.test(token)) terms.add(token.replace(/s$/, ""));
    } else if (/\d/.test(token)) terms.add(token);
    else for (let i = 1; i < token.length; ++i) terms.add(token.slice(i - 1, i + 1));
  }
  return terms;
}
function matches(a: string, b: string) {
  const x = units(a), y = units(b);
  if (!x.size || !y.size) return false;
  let count = 0;
  for (const t of x) if (y.has(t)) count++;
  return count >= 2 && count / Math.min(x.size, y.size) >= .4 ||
    count === x.size && (count > 1 || [...x][0]!.length >= 2) ||
    count === 1 && y.size === 1 && [...y][0]!.length >= 4;
}
function names(method: string, body: string) {
  const target = /(?:不(?:再)?(?:需要|使用|保留|用|要|选|留)|取消|撤回)([^，,。；;]{2,36}?)了?(?:[，,。；;]|$)/.exec(body)?.[1];
  return !!target && compact(method).includes(compact(target));
}
function narrowed(s: string) {
  return /只在|仅在|只有在|只限|仅限|仅当|仅适用|\bonly (?:when|if|in|for)\b/i.test(s);
}

// Store the order of relevant user decisions, not concatenated messages.
// Only explicit subjects and strictly later timestamps can connect chats.
type Edit = {
  text: string; row?: Observation; method: string; close: boolean;
  same: boolean; adjacent: boolean; uncertain: boolean;
};
function targets(row: Observation, text: string, next?: Observation): Edit | undefined {
  if (row.fragment || next?.fragment || row.qualifier) return;
  const old = row.sample.user;
  // “收回这个习惯” refers to the preceding activity. The word 习惯
  // here is the object of a cancellation, not an activity delimiter.
  const before = revisionTopic(old), after = !next && indirect.test(text) ? "" : revisionTopic(text);
  if (before && after && before !== after || after && !before && !compact(old).includes(after)) return;
  const same = !!before && (before === after || compact(text).includes(before));
  const adjacent = !next || previous.get(next) === row;
  if (!same && !adjacent) return;
  const close = ended(text) || negated.test(text) || /(?:我|都|一律|以后)不(?!过|止|只|如|管|一定)/.test(text);
  const method = revisionFrame(text)?.method ?? text.replace(leading, "");
  return { text, row: next, method, close, same, adjacent, uncertain: unresolved(text) };
}

// A broad link is sufficient to abstain from speculative local completion.
// Rejecting an actual proposal requires evidence for the same decision.
function stale(row: Observation, value: string, edit: Edit) {
  const old = row.sample.user;
  const { text, method, same, adjacent } = edit;
  const original = revisionFrame(old)?.method ?? old;
  const claim = revisionFrame(value)?.method ?? value;
  const one = independentStatements(old).length === 1 &&
    !/[，,；;、]|以及|还要|另外|同时|然后|接着|再|\b(?:also|and|then|besides)\b/i.test(original);
  if (condition(old) || condition(text) && !(replacement.test(text) && narrowed(text))) return false;
  if (one && adjacent) {
    if (replacesPosition(old, text)) return true;
    if (edit.close && indirect.test(text) || edit.uncertain && (ended(text) ||
        /不定了|不再|没定了|没(?:有)?固定|not any ?more|no (?:set |fixed )?preference/i.test(text))) return true;
  }
  if (negated.test(claim)) return false;
  if (edit.close || same && narrowed(text)) {
    return matches(claim, method) || names(claim, method) || one && matches(original, method);
  }
  const key = slot(claim) ?? (one && slot(original));
  return !!key && same && replacement.test(text) && key === slot(method) && !condition(claim);
}

function replaced(p: Proposal, row: Observation, edit: Edit, proposals: Proposal[]) {
  if (!edit.row || edit.uncertain || !edit.same) return false;
  const scope = revisionTopic(p.draft.value) || compact(p.rule.topic);
  if (!scope) return false;
  return proposals.some(next => {
    if (next === p || !next.changed || next.rows.at(-1) !== edit.row ||
        (revisionTopic(next.draft.value) || compact(next.rule.topic)) !== scope) return false;
    if (compact(p.rule.axis) === compact(next.rule.axis)) return true;
    const old = row.sample.user;
    return independentStatements(old).length === 1 && !condition(old) && !condition(edit.text) &&
      !/[，,;；、][^，,;；、]+[，,;；、]|以及|另外|而且|\b(?:and|also)\b/i.test(old) &&
      /换成|改为|改成|改用|不再|原先|以前|之前|而是|取代|\binstead\b|no longer|switched|replaced/i.test(edit.text);
  });
}

export function reviewRevisions(rows: Observation[]) {
  const chats = new Map<string, Observation[]>(), activities = new Map<string, Observation[]>();
  const edits = new Map<Observation, Edit[]>(), revised = new Set<Observation>(), open = new Set<Observation>();
  function remember(old: Observation, text: string, row?: Observation) {
    const edit = targets(old, text, row);
    if (!edit) return;
    const list = edits.get(old) ?? [];
    list.push(edit);
    edits.set(old, list);
  }
  for (const row of rows) {
    const text = row.sample.user, topic = revisionTopic(text);
    const recent = chats.get(row.session) ?? [];
    const peers = activities.get(topic) ?? [];
    if ((recent.length || peers.length) && changing(text) && directRevision(text)) {
      if (recent.length) {
        revised.add(row);
        if (unresolved(text)) open.add(row);
        for (const old of recent) remember(old, text, row);
      }
      if (row.time && !indirect.test(text)) {
        for (const old of peers) if (old.session !== row.session && old.time < row.time) remember(old, text, row);
      }
    }
    const end = cancelled.get(row);
    if (end) remember(row, end);
    chats.set(row.session, [...recent.slice(-7), row]);
    if (topic && row.time) activities.set(topic, [...peers.slice(-15), row]);
  }
  function current(proposals: Proposal[]) {
    return proposals.filter(p => {
      const latest = p.rows.at(-1)!;
      if (open.has(latest) || revised.has(latest) && !latest.qualifier && unresolved(p.draft.value)) return false;
      // Only the intervening local cancellation applies to the old value.
      // A later edit with its own row still vetoes the corresponding field.
      return !p.rows.some(r => edits.get(r)?.some(e => !(e.row && p.rows.includes(e.row)) &&
        (r !== p.heading || e.row !== undefined) &&
        (stale(r, p.draft.value, e) || latest === r && replaced(p, r, e, proposals))));
    });
  }
  return {
    current,
    stale: (row: Observation, value: string) => edits.get(row)?.some(e => stale(row, value, e)),
    guarded: (row: Observation) => open.has(row) || edits.has(row),
  };
}
