import { classifyScenarioDomain } from "./domains.ts";
import { activityFrame, activityName, frameBasis, personalEffect, scopedAction } from "./preference-frame.ts";
import { choiceMismatch, condition, former, independentStatements, lastingChoice, methodAnchors, openingCondition,
  personalPriority, polarity, practiceHistory, productRequirement, qualifiedStatement, quotedVoice, reportedSpeech,
  replacement, retractsChoice, temporaryChoice, withdraws } from "./preference-evidence.ts";
import { citedSpan, patternSupported, sameDirection, splitSteps } from "./preference-proof.ts";
import { discontinued, narrativeContext, oneOffReminder, replacementParts } from "./preference-lifecycle.ts";
import { continuingChoice, reviewable as safe, reviewSnippet, proofDigest, resolvedMethod, selectedOption, type Observation } from "./history-window.ts";
import { bindDraftEvidence } from "./history-evidence.ts";
import { ambiguousChoice, ventOnly, withoutEmphasis } from "./preference-emphasis.ts";
import { directRevision, priorObservation, replacesPosition, revisionTopic, unresolved } from "./history-revisions.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
export type ReviewDecision = Exclude<ReturnType<typeof choiceMismatch>, undefined> |
  "accepted" | "observed_once" | "observed_conflict" | "observed_weak" | "observed_task" | "observed_mixed" |
  "reject_schema" | "reject_ids" | "reject_quote" | "reject_seen" | "reject_change" |
  "reject_match" | "reject_quotes" | "reject_support" | "reject_pattern" |
  "reject_temporary_leak" | "reject_global" | "reject_independence" | "reject_duration" | "reject_vague" |
  "reject_pattern_terms" | "reject_pattern_span" | "reject_activity_claim";
type Issue = "quote"|"language"|"context"|"comparison"|"detail"|"scope"|"support"|"repeat"|"constraint"|"order";
export type Rule = { kind: string; topic: string; axis: string; value: string; cite: Record<string, string> };
export interface Proposal {
  rows: Observation[];
  draft: ProgrammaticCandidate;
  changed: boolean;
  proof: { chat: string; proof: string }[];
  rule: Rule;
  legacyWording?: string;
  // A quoted field heading names a choice made after a cancelled value.
  // It contributes no method of its own.
  heading?: Observation;
}
export type Failure = { reject: ReviewDecision; rows: Observation[]; check?: Issue };
type Source = { row: Observation; quote: string; text: string; current?: string; selected?: string };
export const compact = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]/gu, "");
const han = (s: string) => /\p{Script=Han}/u.test(s);

const restricted = /(?:只有|只在|只限|仅限|仅当|仅在|前提是|条件是|除非|除外|例外|如果|否则)|\b(?:only (?:if|when|for|in|with)|unless|except|otherwise|provided that)\b/i;
const contrast = /比起|相比|相较|与其|宁愿|宁可|而不是|而非|\b(?:rather than|instead of|prefer .{2,52} (?:over|to))\b/i;
const task = /^(?:请|帮我|麻烦|我想(?:让你|请你)|我需要你|替我|能不能|给我(?:找|做|写|编|出|整理)|可不可以|请问|帮忙)|\b(?:can you|could you|please|help me|would you|I want you to|I need you to)\b/i;
const selection = /(?:选项|方案|版本)\s*[A-E1-5](?![a-z])|第[一二三四五1-5](?:个|项|种|版|套)(?:方案|办法|做法|方法|[，。；,; !]|$)|前者|后者|\b(?:option [A-E1-5]|the latter|the former|the (?:first|second|third) one)\b/i;
const strong = (s: string) => lastingChoice.test(s) || personalPriority.test(s) || personalEffect(s) || practiceHistory(s) ||
  /(?:一向|例行|惯常|每当|每逢|每回|总会|多半|我一般|我只|我总|优先考虑|常用)|\b(?:usually|whenever|generally|each time|habitually|I (?:start|only|find)|for me|my default)\b/i.test(s);
const knownActivity = /^(?:通用|全局|所有|任何|任务|一般|偏好|习惯|用户|global|all|any|context|user|general|this|anything)$/i;

// An evidence span is always copied back from its own user field. Some
// models normalize quotation marks, upper case or punctuation. Only ignore
// those changes when a single contiguous original span can be recovered.
function align(s: string, q: string) {
  const exact = citedSpan(s, q);
  if (exact) return exact;
  const text = s.toLowerCase(), key = compact(q);
  if (key.length < 3) return;
  const at = compact(text).indexOf(key);
  if (at < 0 || compact(text).lastIndexOf(key) !== at) return;
  let offset = 0, start = -1;
  for (let i = 0;i<s.length;i++) {
    if (!compact(s[i]!)) continue;
    if (offset === at) start = i;
    if (++offset === at + key.length && start >= 0) {
      const actual = s.slice(start, i + 1);
      const layout = (v: string) => v.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]+/gu, " ").trim().replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, "");
      if (layout(actual) === layout(q)) return actual;
      break;
    }
  }
}

const lexical = (s: string) => s.normalize("NFKC").toLowerCase().replace(
  /通常|一般|总是|一向|每次|平时|习惯|偏好|更?喜欢|倾向于?|优先|采用|选择|使用|以后|现在|改用|改成|的时候|经常|往往|每当|每逢|请|\b(?:please|when|whenever|always|usually|typically|often|prefer|prefers|the|for|of|in|on|with|and|from|to|is|my|me|using|use|like|by|as|it|that|this|then|rather|each|every|would|can|you|your|at|are|be|should|first|normally|going forward)\b/gu, " ");
function words(s: string) {
  const tokens = lexical(s).match(/\p{Script=Han}|[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Arabic}]{2,}|[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|\d+/gu) ?? [];
  return tokens.filter(w => !/^([我时在给的个做得会和都常是了就对将为于有要让更用把按以着来去也能里中])$/u.test(w))
    .map(w => w.length > 4 ? w.replace(/(?:ing|ed|s)$/i, "").replace(/e$/, "") : w);
}
function linked(a: string, b: string) {
  if (!a || !b) return false;
  if (compact(a).length >= 2 && compact(b).includes(compact(a)) || compact(b).length >= 2 && compact(a).includes(compact(b))) return true;
  const pool = new Set(words(b));
  const shared = words(a).filter(w => pool.has(w));
  if (shared.some(w => w.length >= 3) || new Set(shared).size >= 2) return true;
  const anchors = methodAnchors(lexical(b));
  return [...methodAnchors(lexical(a))].some(w => anchors.has(w) && (w.startsWith("method:") || words(w).length >= 2));
}
function without(text: string, scope: string) {
  if (!scope) return text;
  const pos = text.toLowerCase().indexOf(scope.toLowerCase());
  return pos < 0 ? text : text.slice(0, pos) + " " + text.slice(pos + scope.length);
}
function contentLoss(source: string, value: string) {
  const list = words(source), target = new Set(words(value));
  return list.filter(w => !target.has(w)).length/Math.max(1, list.length);
}
function direction(text: string) {
  return /高到低|大到小|近到远|多到少|早到晚|新到旧|降序|\b(?:descending|high to low|newest first|largest first|earliest first)\b/i.test(text) ? 1 :
    /低到高|小到大|远到近|少到多|晚到早|旧到新|升序|\b(?:ascending|low to high|oldest first|smallest first|latest first)\b/i.test(text) ? -1 : 0;
}

// A one-off exception limits its own predicate. A dated job can still
// witness the same optional procedure in another independent conversation.
const onlyOnce = /(?:只是|仅仅?|只限|只为|专为|就)(?:这[一]?[次回趟轮]|今天|本次|这周)|仅此一次|只此一次|临时改|暂时改|\b(?:only (?:for |on )?(?:today|this|one)|just this once|one[- ]off|just for now|temporarily)\b/i;
const distinct = /[。；;！？!]|\.(?=\s|$)|(?<=[?])\s*|(?<!时|时候)[，,]\s*(?=(?:但(?:是)?|不过|而|可是|这次|今天|本次|本轮|今晚|临时|我(?:平时|通常|一般)|(?:but|today|this time|for now|I usually)\b))/i;
function durablePart(s: string, q: string, claim: string, multi = false) {
  const dated = temporaryChoice.test(s);
  if (!dated && !task.test(s)) {
    // If the quote identifies just one complete sentence, its own intent
    // controls. Another sentence cannot donate an "I usually" or an actor.
    const sentence = originalClaim(s, q).trim();
    if (sentence !== s && !explanationFor(s, q) && task.test(sentence) && !strong(sentence)) {
      return sentence;
    }
    return s;
  }
  const parts = s.split(distinct).flatMap(independentStatements).flatMap(t => {
    if (temporaryChoice.test(t)) for (const split of t.matchAll(/[，,]/g)) {
      const before = t.slice(0, split.index), after = t.slice(split.index + 1);
      if (strong(before) && !temporaryChoice.test(before) && temporaryChoice.test(after.split(/[，,]/, 1)[0]!)) return [before, after];
    }
    return [t];
  }).map(p => p.trim()).filter(Boolean);
  const stable = parts.filter(t => !temporaryChoice.test(t) && (!task.test(t) || strong(t)) &&
    (compact(t).includes(compact(q)) || compact(q).includes(compact(t)) || linked(t, claim) && strong(t)));
  if (!stable.length || dated && !stable.some(t => strong(t) || recurringPeriod(t))) {
    if (dated && !(multi && !onlyOnce.test(s))) return;
    return s;
  }
  const present = stable.join(" ");
  const excluded = parts.filter(t => !stable.includes(t) && (temporaryChoice.test(t) || task.test(t))).join(" ");
  const allowed = methodAnchors(present), forbidden = methodAnchors(excluded);
  if ([...methodAnchors(claim)].some(w => !w.startsWith("method:") && forbidden.has(w) && !allowed.has(w))) return;
  return present;
}

function contradicted(source: string, q: string, claim: string): ReviewDecision|undefined {
  if (compact(source) === compact(claim)) return;
  const citation = source.includes(q) ? q : source;
  const mismatch = choiceMismatch(source, citation, claim, "", true, true);
  if (mismatch && ["reject_bound", "reject_count", "reject_order", "reject_polarity", "reject_alternative"].includes(mismatch)) return mismatch;
  if (direction(source)*direction(claim) < 0) return "reject_order";
  // Compare the named object of the negation rather than the sentiment
  // of the whole message. Rejecting X is consistent with choosing Y.
  if (polarity.test(source) !== polarity.test(claim) && !contrast.test(source) && !sameDirection(source, claim)) {
    const [negative, positive] = polarity.test(source) ? [source, claim] : [claim, source];
    const object = negative.split(polarity).at(-1)!.split(/[，,。；;!]|(?:而是|改选|改用|还是选)|\b(?:but|instead|rather)\b/i)[0]!.trim();
    if (compact(object).length >= 2 && compact(positive).includes(compact(object)) &&
        (linked(object, citation) || !polarity.test(source))) return "reject_polarity";
  }
}

// When all the surrounding words match, a changed modifier is material.
// Pure paraphrases and ordinary function-word edits are left to the model.
function substituted(source: string, claim: string) {
  const a = words(source), b = words(claim);
  if (Math.min(a.length, b.length) < 2) return false;
  let left = 0, right = 0;
  while (left<Math.min(a.length, b.length) && a[left] === b[left]) left++;
  while (right<Math.min(a.length, b.length) - left && a.at(-1 - right) === b.at(-1 - right)) right++;
  const before = a.slice(left, a.length - right), after = b.slice(left, b.length - right);
  if (!before.length && !after.length || left + right<Math.min(2, a.length - 1)) return false;
  if (before.length > 2 || after.length > 2 || !right || !left && han(source) && right < 3) return false;
  if (!before.length && left && after.length === 2 && right >= 2 && after.every(t => !a.includes(t))) return true;
  if (!after.length && left && before.length === 2 && right >= 3 && right <= 5) return true;
  return !!after.length && !after.some(w => a.includes(w)) && before.length === after.length;
}

// A shared sentence may assign distinct values to different objects.
// Reject a claim that splices the object of a neighbouring clause to
// this clause's value, even when every word appears in the message.
function borrowsObject(sentence: string, quote: string, claim: string) {
  const clauses = sentence.split(/[，,；;。！!]|\b(?:whereas|while|but)\b/i).map(s => s.trim()).filter(Boolean);
  const matches = clauses.filter(s => s.includes(quote));
  if (clauses.length < 2 || matches.length !== 1) return false;
  const part = matches[0]!;
  const scope = activityFrame(sentence)?.activity ?? "";
  const original = new Set(words(part + " " + scope));
  const imported = words(claim).filter(w => !original.has(w));
  const asserted = new Set(words(claim));
  const omitted = words(part).filter(w => !asserted.has(w));
  if (!imported.length || !omitted.length || !linked(claim, part)) return false;
  const token = (list: string[]) => list.length >= 2 || list.some(w => w.length >= 3);
  return token(omitted) && clauses.some(s => {
    if (s === part || /(?:时|时候)$|^(?:when|for|before|after)\b/i.test(s)) return false;
    const other = new Set(words(s));
    return token(imported.filter(w => other.has(w))) && !claim.includes(s);
  });
}

// Replacement parsing may deliberately abstain on a short new value.
// A quotation entirely on the former side is still historical evidence.
function pastOnly(sentence: string, quote: string) {
  const start = sentence.search(former);
  if (start < 0 || sentence.indexOf(quote) < start) return false;
  const boundary = sentence.slice(start).search(replacement);
  return boundary > 0 && sentence.indexOf(quote) + quote.length <= start + boundary;
}

function guards(row: Observation) {
  const user = row.sample.user;
  return [row.qualifier, qualifiedStatement(user)?.guard, openingCondition(user)?.guard].filter((s): s is string => !!s);
}

function originalClaim(user: string, q: string) {
  const sentences = user.split(/[。；;！!]|\.(?=\s|$)/);
  return sentences.find(s => compact(s).includes(compact(q))) ?? user;
}
// A fragment like "It helps me remember the order" is not an
// independent choice. Link only an explicit explanatory continuation
// with its immediately preceding, self-contained declaration.
const explanation = /(?:这样(?:做)?|这(?:会|让|能|使)|因为|以便|为的是|\b(?:because|so that|(?:it|this|that) (?:helps|makes|lets|keeps|allows|saves))\b)/i;
function explanationFor(user: string, quote: string) {
  const pos = user.indexOf(quote);
  if (pos < 0) return;
  const lead = user.slice(0, pos);
  const before = lead.split(/[，,。；;！!]|\.(?=\s|$)/).at(-1)!;
  const clause = before + quote;
  const split = clause.search(explanation);
  if (split < 0 || split > before.length + 2) return;
  const start = lead.length - before.length + split;
  const prefix = user.slice(0, start).trim().replace(/[，,。；;！!.]$/, "");
  const declaration = prefix.split(/[。；;！!]|\.(?=\s|$)/).at(-1)!.trim();
  if (!strong(declaration) || independentStatements(declaration).length > 1) return;
  const tail = user.slice(start).split(/[。；;！!]|\.(?=\s|$)/)[0]!;
  return { declaration, whole: user.slice(prefix.length - declaration.length, start + tail.length) };
}

const sequence = /(?:先|首先).{1,54}(?:然后|再|随后|接着)|\b(?:first|start|begin).{2,76}\b(?:then|next|followed by)\b/i;
function recoverable(s: string) {
  return safe(s, 220) && !/[?？]/.test(s) && !productRequirement(s) && !reportedSpeech(s) &&
    !temporaryChoice.test(s) && !task.test(s) && !former.test(s) && !retractsChoice(s) && !selection.test(s);
}

// Every component must have its own verified citation to the same
// declaration. Re-run all normal checks on the recovered wording.
function restoreFragment(sources: Source[], value: string) {
  const group = sources[0]?.row.fragment;
  if (!group || sources.length !== group.parts.length || sources.some((s, i) =>
    s.row.fragment !== group || s.row.sample.user !== group.parts[i] || s.row.qualifier ||
    s.row.veto || s.current || s.selected)) return;
  const text = group.text.trim().replace(/[。.!！]+$/, "");
  if (compact(text) === compact(value) || !linked(text, value) || !safe(text, 218) ||
      /[?？“”「」『』"]/.test(text) || temporaryChoice.test(text) || reportedSpeech(text) ||
      productRequirement(text) || quotedVoice(text, text) || selection.test(text) || narrativeContext(text) ||
      oneOffReminder(text) || discontinued(text) || retractsChoice(text) || former.test(text) || replacementParts(text) ||
      /帮我|替我|顺便|代我|麻烦|给我(?:写|做|查|找)|转述|例如|举例|角色|脚本|原话|假设|据说|\b(?:help me|can you|could you|hypothetical|pretend|for example|said|asked|someone|my friend)\b/i.test(text)) return;
  if (compact(text).includes(compact(value)) && words(value).length >= 2 ||
      contentLoss(value, text) < .18 && !contradicted(text, text, value) && !substituted(text, value)) return text;
}

// Labels alone must never supply a missing object. Restore a clipped
// action, sequence or condition only from the same bounded statement.
function restore(sources: Source[], value: string, scope: string) {
  const hasScope = !scope || linked(value, scope);
  const short = words(value).length < 2 || han(value) && compact(value).length < 4;
  const one = sources.length === 1 ? sources[0] : undefined;
  if (!one || one.selected || one.current || one.row.fragment) return short && !hasScope ? undefined : value;

  const reason = explanationFor(one.text, one.quote);
  if (reason && !linked(without(value, scope), reason.declaration) && linked(value, one.quote) &&
      recoverable(reason.whole) && contentLoss(value, reason.whole) <= .2) return reason.whole;

  const source = originalClaim(one.row.multiline ?? one.text, one.quote).trim().replace(/[。.!！]+$/, "");
  const frame = activityFrame(source);
  const grounded = scope && linked(scope, source);
  const contained = compact(source).includes(compact(value));
  const clipped = sequence.test(source) && !sequence.test(value) && (contained || contentLoss(value, source) <= .12);
  const qualifier = restricted.test(source) && !restricted.test(value) && contentLoss(value, source) <= .12;
  const bounded = contained && source.toLowerCase().split(value.toLowerCase())[1]?.match(/^\s*(?:用于|用来|的|给|\b(?:for|of|with|when|unless)\b)/i);
  if (!short && !clipped && !qualifier && !bounded && (hasScope || !grounded && !frame)) return value;
  if (!recoverable(source) || /[。；;]|\.(?=\s)/.test(source) || !linked(value, source)) return short ? undefined : value;
  if ((clipped || qualifier || bounded) && (strong(source) || frame && frameBasis(source, frame)) &&
      independentStatements(source).length === 1) return source;
  if (short) {
    if (!(strong(source) || frame && frameBasis(source, frame)) || words(source).length < 2 || !contained) return;
    if (polarity.test(source) && !polarity.test(value)) return;
    return source;
  }
  if (frame && !linked(frame.activity, value) && linked(frame.method, value) &&
      (!scope || linked(scope, frame.activity))) {
    return frame.english ? frame.english + " " + frame.activity + ", " + value : scopedAction(frame.activity, value);
  }
  return value;
}

function reference(source: Source, method: string, multi: boolean) {
  const row = source.row;
  const visible = reviewSnippet(row);
  const sample = { ...visible, user: visible.selection ?? visible.user };
  if (!sample.prior || !safe(sample.prior, 240)) return;
  const option = selectedOption(sample);
  const resolved = resolvedMethod(sample, option ?? method, multi);
  if (!resolved || !safe(resolved, 240) || temporaryChoice.test(resolved) || productRequirement(resolved) || reportedSpeech(resolved)) return;
  if (!multi && !continuingChoice(row.sample.user) && !strong(row.sample.user)) return;
  if (option && !linked(option, method)) return;
  return resolved;
}

function verify(raw: unknown, batch: Observation[], all: Observation[], seen: Set<string>, reviewed = false): Proposal | Failure {
  const rule = raw as Rule;
  const cite = rule?.cite;
  const rows = cite && typeof cite === "object" && !Array.isArray(cite) ? batch.filter(r => Object.hasOwn(cite, r.sample.id)) : [];
  const fail = (reject: ReviewDecision, check?: Issue): Failure => ({ reject, rows, check });
  if (!rows.length || Object.keys(cite).length !== rows.length) return fail("reject_ids");
  if (rows.every(r => seen.has(r.fingerprint))) return fail("reject_seen");
  const { kind, topic, axis } = rule;
  if (!["habit", "standing", "effect", "criterion", "change", "adopt", "repeat"].includes(kind) || !(topic === "" || safe(topic, 72)) ||
      !safe(axis, 48) || !safe(rule.value, 260) || !compact(rule.value) || !compact(axis)) return fail("reject_schema");
  let value = withoutEmphasis(rule.value).replace(/[。.!！]+$/, "");
  if (ventOnly(value) || ambiguousChoice(value)) return fail("reject_vague");
  if (temporaryChoice.test(value)) value = durablePart(value, value, "") ?? "";
  if (!value || /[?？]/.test(value) || temporaryChoice.test(value) || productRequirement(value) || narrativeContext(value) || reportedSpeech(value)) return fail("reject_temporary");
  if (selection.test(value) || /^(?:照旧|就这样|按这个来|按上面说的|就这么做|like that|as above|the same way)$/i.test(value)) return fail("reject_vague", "context");
  const scope = knownActivity.test(topic) ? "" : activityName(topic);
  let method = without(value, scope);
  const chats = new Set(rows.map(r => r.session));
  const multi = chats.size > 1;
  const latest = rows.at(-1)!;
  const sources: Source[] = [];
  const copies = new Set<string>();
  const proof: Proposal["proof"] = [];
  for (const row of rows) {
    const { id, user: original } = row.sample;
    const q = cite[id];
    if (!safe(q, 480)) return fail("reject_quote", "quote");
    const span = align(original, q);
    if (!span || !compact(span) || compact(span).length < 2 && !row.fragment) return fail("reject_quote", "quote");
    if (row.revision === null || row.veto?.(scope, axis, value)) return fail("reject_change");
    if (quotedVoice(original, span) || reportedSpeech(original) || narrativeContext(original)) return fail("reject_speaker");
    // Check the literal quote before interpreting emphasis. Never allow
    // the reviewer to invent a contiguous quote by deleting words.
    const user = withoutEmphasis(original);
    const quote = user === original ? span : withoutEmphasis(span);
    if (user !== original && (!quote || !user.includes(quote))) return fail("reject_quote", "quote");
    const revised = replacementParts(user);
    if (discontinued(user) || retractsChoice(user) && !row.revision && !revised) return fail("reject_former");
    if (multi && /同一(?:件|个|份)|接着刚才|上面那|\b(?:that same|the same (?:one|job)|follow-up|earlier today)\b/i.test(user)) return fail("reject_independence");
    const current = row.revision?.method ?? revised?.current;
    const text = durablePart(current ?? user, quote, method, multi);
    if (!text) return fail("reject_temporary");
    if (productRequirement(text) || oneOffReminder(text)) return fail("reject_product");
    if (current && (!linked(method, current) || revised && linked(method, revised.past) &&
        contentLoss(method, revised.past)<contentLoss(method, current))) return fail("reject_former");
    const source: Source = { row, quote, text, current };
    source.selected = reference(source, method, multi);
    sources.push(source);
  }
  // Recheck a shortened claim against the full source before giving it
  // meaning. Never assemble a rule from a generated label and one word.
  const complete = restoreFragment(sources, value) ?? restore(sources, value, scope);
  if (!complete) return fail("reject_vague", "context");
  value = withoutEmphasis(complete);
  method = without(value, scope);
  if (replacementParts(value) || former.test(value) && !replacement.test(value)) return fail("reject_former", "context");
  if (rows.some(r => r.veto?.(scope, axis, value))) return fail("reject_change");
  if (all.slice(all.indexOf(rows[0]!) + 1).some(r => !rows.includes(r) && withdraws(r.sample.user, scope, method))) return fail("reject_change");
  const fragments = new Set(rows.map(r => r.fragment).filter(Boolean));
  for (const fragment of fragments) {
    const parts = rows.filter(r => r.fragment === fragment);
    if (parts.length !== fragment!.parts.length || parts.some((r, i) => r.sample.user !== fragment!.parts[i])) return fail("reject_quotes", "quote");
  }
  const changed = kind === "change" || sources.some(s => s.current);
  const adopted = sources.some(s => s.selected);
  if (kind === "change" && !sources.some(s => s.current || replacement.test(s.text) || strong(s.text))) return fail("reject_change");
  const tails = [...new Set(rows.flatMap(guards))];
  for (const guard of tails) {
    if (!safe(guard, 96) || temporaryChoice.test(guard) || multi && !rows.every(r => guards(r).includes(guard))) return fail("reject_qualifier");
    if (compact(value).includes(compact(guard))) continue;
    if (restricted.test(value) && linked(guard, value)) return fail("reject_qualifier", "constraint");
    value+=(han(value)?"，": ", ") + guard;
  }
  if (!safe(value, 260)) return fail("reject_qualifier");
  // Own choices are the only action evidence. Prior user text may identify
  // the scope. Assistant wording can contribute just the selected option.
  const support: string[] = [];
  let uncertainRepeat = false;
  for (const chat of chats) {
    const group = sources.filter(s => s.row.session === chat);
    const speaking = group.at(-1)!;
    const fragment = speaking.row.fragment;
    // Only an unrelated task needs to be vetoed here. Adjacent short
    // statements may legitimately divide the activity from its method.
    if (group.length > 1 && !fragment && group.some(s => task.test(s.text) && !strong(s.text) && !s.selected)) {
      for (const [i, s] of group.entries()) {
        const next = group[i + 1];
        if (!next || next.row.adopted === s.row.sample || splitSteps(s.quote, next.quote, method)) continue;
        if (!linked(s.quote, method) && !linked(s.quote, scope) ||
            !linked(next.quote, method) && !linked(next.quote, scope)) return fail("reject_independence");
      }
    }
    const direct = fragment?.text ?? group.map(s => s.text).join(" ");
    const selected = speaking.selected ?? group.find(s => s.selected)?.selected;
    const quoted = group.map(s => s.quote).join(" ");
    const sample = speaking.row.adopted ?? speaking.row.sample;
    const prior = sample.prior && safe(sample.prior, 240) ? sample.prior : "";
    const primary = selected || direct;
    const quote = selected || fragment?.text || quoted;
    const localized = selected || originalClaim(primary, quote).trim();
    if (ventOnly(localized) || ambiguousChoice(localized)) return fail("reject_vague");
    const evidence = !selected && group.length === 1 && !fragment && !explanationFor(primary, quote) &&
      (strong(localized) || task.test(localized)) ? localized : primary;
    const material = evidence + (selected ? " " + direct : "") + " " + tails.join(" ");
    if (!selected && !fragment && !words(quoted).length && compact(quoted).length <= 3) return fail("reject_quote", "quote");
    if (!selected && words(method).length && !linked(quoted, method) && !linked(localized, method)) {
      if (linked(direct, method) || linked(speaking.row.sample.user, method)) return fail("reject_match");
      if (contentLoss(method, localized) > .76) return fail("reject_match", "support");
    }
    if (selectedOption(sample) && !selected) return fail("reject_match");
    if (!selected && !linked(quoted, method) && !linked(quoted, value)) return fail("reject_quote", "context");
    if (selected && !linked(selected, method)) return fail("reject_match");
    if (!selected && !linked(quoted, method) && !compact(direct).includes(compact(value)) && !linked(quote, scope)) return fail("reject_quote");
    if (kind === "adopt" && !selected && !linked(quoted, method)) return fail("reject_match");
    if (!selected && !speaking.current && pastOnly(localized, quote)) return fail("reject_former");
    if (former.test(primary) && !replacement.test(primary) && !speaking.current && former.test(quote)) return fail("reject_former");
    if (!multi && !selected && !speaking.current) {
      if (kind === "effect" && !strong(primary) && !/(?:我|本人)|\b(?:I|me|my)\b/i.test(primary)) return fail("reject_support");
      const justTask = task.test(primary) && !strong(primary) || /每次出现|每次匹配|每次提到|\bevery occurrence\b/i.test(primary) ||
        task.test(primary) && /我喜欢的|\b(?:that|which) I like\b/i.test(primary) && !/[，,。；;!！]/.test(primary.slice(0, -1));
      if (justTask || /(?:试试看|想试试|还没想好|尚未决定|不确定是否)|\b(?:not sure whether|haven't decided|I might try)\b/i.test(primary)) return fail("reject_duration");
      if (kind === "repeat" && !strong(primary)) return fail("reject_independence");
    }
    const contradiction = contradicted(localized, quote, value);
    if (contradiction) return fail(contradiction);
    if (restricted.test(localized) && !condition(value) && !restricted.test(value)) return fail("reject_condition", "constraint");
    if (!multi) {
      if (contrast.test(localized) && !contrast.test(value) && contentLoss(localized, value) > .1) return fail("reject_alternative", "comparison");
      if (!selected && group.length === 1 && !fragment && !compact(localized).includes(compact(value)) &&
          borrowsObject(localized, quote, value)) return fail("reject_wording", "detail");
      const frame = activityFrame(localized);
      if (frame && /^(?:给|向|为|面对|面向|针对)|\b(?:for|to|with)\b/i.test(frame.activity) && contentLoss(frame.activity, value) > .28) return fail("reject_activity", "scope");
      if (substituted(localized, value) && !compact(localized).includes(compact(value))) return fail("reject_wording", "detail");
    } else {
      const stated = without(quote, scope);
      if (substituted(stated, method)) return fail("reject_pattern_terms");
      const steps = method.split(/(?:然后|随后|之后|接着|(?<!不)再(?!次))|\b(?:then|followed by|afterwards)\b/i).filter(s => words(s).length >= 2);
      if (steps.length > 1 && steps.some(s => !linked(s, material) && contentLoss(s, material) > .75)) return fail("reject_pattern_span", "repeat");
      if (!linked(method, without(material, scope))) uncertainRepeat = true;
    }
    if (selected && contentLoss(selected, value) > .34 && !multi) return fail("reject_match", "context");
    if (kind === "effect" && !polarity.test(localized) && polarity.test(value) && !/不|没|别|without|avoid/i.test(localized)) return fail("reject_polarity");
    const sourceScope = speaking.current ? speaking.row.sample.user : prior;
    const scopeOnly = sourceScope && scope && linked(scope, sourceScope) ? scope : speaking.row.revision?.activity ?? "";
    support.push(material + " " + scopeOnly);
    const digest = proofDigest(fragment?.text ?? (selected && prior ? prior : group.map(s => s.row.sample.user).join(" ")));
    if (!copies.has(digest)) proof.push({ chat, proof: digest });
    copies.add(digest);
  }
  if (multi && copies.size < 2) return fail("reject_independence");
  const available = support.join(" ");
  const shared = multi && patternSupported(method, scope, support, true);
  if (uncertainRepeat && !shared) return fail("reject_pattern", "repeat");
  if (multi && words(method).length < 2 && !words(method).some(w => w.length >= 3)) return fail("reject_pattern");
  if (!linked(value, available)) return fail("reject_match");
  if (han(value) && !han(available) || !han(value) && han(available) && !/[a-z]{3}/i.test(available)) return fail("reject_support", "language");
  if (!compact(available).includes(compact(value))) {
    // A whole new ungrounded step is unsafe. A paraphrase with some
    // supporting vocabulary can instead receive a narrow semantic review.
    const parts = (shared ? method : value).split(/[，,。；;！!]|\.(?=\s|$)|(?:然后|接着|随后|并且)|\b(?:then|and also)\b/i);
    for (const p of parts) if (words(p).length >= 2 && contentLoss(p, available) > .8 && !linked(p, available)) {
      if (multi && scope && compact(p).includes(compact(scope)) && words(without(p, scope)).length < 2) continue;
      return fail("reject_support", "support");
    }
    const loss = contentLoss(shared ? method : value, available);
    if (loss > .52 || !shared && !reviewed && loss > .34) return fail("reject_support", "support");
  }
  const inferred = multi || kind === "effect";
  const label = scope && linked(scope, available) ? scope : activityFrame(value)?.activity ?? "";
  const identity = proofDigest(label + "|" + axis);
  const draft: ProgrammaticCandidate = {
    scope: label ? classifyScenarioDomain(label) : "global", label: label || axis,
    category: scope || label ? "workflow": "communication", key: (scope || label ? "routine_history_": "response_history_") + identity,
    value: value + (han(value)?"。": "."), meta: { dimension: label?label + " · " + axis: axis },
    source_session_id: "dialogue_extraction", confidence: changed ? .58 : multi ? .78 : inferred ? .62 : .68, observation_count: copies.size,
    excerpt: (changed?"本人明确更改了做法，请核对": multi?"根据 " + copies.size + " 段独立对话推测": adopted?"本人主动选择了做法":
      inferred?"根据本人描述的体验推测": "本人明确表达的偏好") + " · " + axis,
  };
  if (rows.length === 1) bindDraftEvidence(draft, latest);
  return { rule: { kind, topic, axis, value, cite }, rows, draft, changed, proof };
}


// A whole statement is an alternative rendering of a verified choice.
// It cannot nominate a new choice, get a different witness, or influence
// the retry plan. The ordinary validator checks it against the same row.
const exactChoices = new WeakMap<Proposal, { full: Proposal; needed: boolean }>();
const recurringPeriod = (text: string) => /我|\b(?:I|my)\b/i.test(text) &&
  /每(?:隔|周|天|日|晚|月|年)|\b(?:daily|weekly|monthly|every (?:day|week|month|year))\b/i.test(text);
const frequency = /(?:一律|总是|通常|平时|常常|经常|很少|从不|有时|偶尔|每(?:隔|次|当|逢|回|周|天|日|晚|月|年)|一般都)|\b(?:always|never|rarely|often|every|each|sometimes|usually|generally|typically|normally|regularly|whenever|once|twice|daily|weekly|monthly)\b/i;
const tied = /(?:这样|这让|这会|因此|这样做|否则|为了|所以|从而|因而|因为|以便|才会|才能|才好|要不然|反而)|\b(?:this|that|it) (?:helps|makes|lets|keeps|means|allows|saves|is why)|\b(?:because|so that|otherwise|in order to)\b/i;
const additive = /(?:同时|另外|还有|以及|并且|还要|而且|、)|\b(?:and|also|plus|another|additionally)\b/i;
const dependent = /^(?:这样|这个|那样|这(?:让|会|使)|因此|所以|因为|以便|否则|(?:it|this|that) (?:helps|makes|lets|keeps|means|allows|saves|is why)|because\b|so that\b|otherwise\b)/i;

function alternative(p: Proposal, batch: Observation[], all: Observation[], seen: Set<string>, reviewed: boolean) {
  if (p.legacyWording || p.rows.length !== 1 || p.changed || p.rule.kind === "adopt" || p.rule.kind === "repeat") return;
  const row = p.rows[0]!;
  if (row.qualifier || row.fragment || row.adopted || row.veto || row.revision !== undefined) return;
  const user = row.sample.user, q = p.rule.cite[row.sample.id]!;
  const parts = independentStatements(row.multiline ?? user).filter(s => compact(s).includes(compact(q)));
  if (parts.length !== 1 || !parts[0]!.includes(q.replace(/[。.!！]+$/, ""))) return;
  const text = parts[0]!.trim().replace(/[。.!！]+$/, "");
  if (!recoverable(text) || text.length > 180 || /[。！？!?；;]|\.(?=\s|$)/.test(text) ||
      /帮我|替我|请你|顺便|麻烦|给我(?:写|找|做)|\b(?:please|can you|help me)\b/i.test(text) ||
      narrativeContext(text) || oneOffReminder(text) || discontinued(text) || dependent.test(text)) return;
  const frame = activityFrame(text);
  if (!strong(text) && !(frame && frameBasis(text, frame)) && !(frequency.test(text) && /我|\b(?:I|my)\b/i.test(text))) return;
  const { topic, value } = p.rule;
  // The statement must actually express the proposed method and scope.
  if (!linked(text, value) || contentLoss(value, text) > .22 ||
      topic && !knownActivity.test(topic) && !linked(topic, text)) return;
  const method = frame?.method ?? text;
  const linkedParts = restricted.test(text) || condition(text) || sequence.test(method) || contrast.test(method) || tied.test(method);
  if (!linkedParts && (/[，,]/.test(method) || additive.test(method))) return;
  const lostBasis = frequency.test(text) && !frequency.test(value) ||
    (condition(text) || restricted.test(text)) && contentLoss(text, value) > .08 ||
    (sequence.test(method) || contrast.test(method)) && contentLoss(method, value) > .12;
  const clipped = frame && contentLoss(frame.activity, value) > .38 &&
    linked(frame.method, value) || compact(text).includes(compact(value)) &&
    words(value).length <= 3 && contentLoss(text, value) >= .24;
  const needed = !!(lostBasis || clipped || dependent.test(value));
  const full = compact(value) === compact(text) ? p :
    verify({ ...p.rule, value: text }, batch, all, seen, reviewed);
  if ("draft" in full && compact(full.rule.value) === compact(text)) exactChoices.set(p, { full, needed });
}

// Resolve a missing subject only after the action has passed verification.
// An older activity can be quoted, never its obsolete method or model label.
function restoreActivity(p: Proposal, batch: Observation[], all: Observation[], seen: Set<string>, reviewed: boolean) {
  if (p.rows.length !== 1 || p.legacyWording) return;
  const row = p.rows[0]!, text = row.sample.user;
  if (row.adopted || row.fragment || row.qualifier || row.veto || !directRevision(text) || unresolved(text) ||
      !row.revision && (!replacement.test(text) || !p.changed) ||
      row.revision === null || independentStatements(text).length !== 1) return;
  const parent = priorObservation(row), old = parent?.sample.user;
  const prior = old && activityFrame(old);
  const inherit = parent && old && prior && !parent.fragment && !parent.qualifier && !parent.veto &&
    batch.includes(parent) && directRevision(old) && !condition(old) && independentStatements(old).length === 1 &&
    (!parent.time || !row.time || row.time >= parent.time && row.time - parent.time <= 45000) &&
    frameBasis(old, prior) && !revisionTopic(text) && (replacesPosition(old, text) ||
      /^(?:我)?(?:从现在起|现在|如今|以后|今后|往后)?(?:我)?(?:改成|改为|改用|换成)|^(?:now |from now on )?I (?:switch|switched|changed|now use)\b/i.test(text));
  const activity = row.revision?.activity ?? (inherit && prior?.activity);
  const value = p.rule.value;
  if (!activity || revisionTopic(value) || value.toLowerCase().includes(activity.toLowerCase()) ||
      /这样|这个|这么|那个|这套|照旧|\b(?:it|that|this|the same)\b/i.test(value)) return;
  const english = inherit && prior?.english;
  const full = english ? value.replace(/[.!]+$/, "") + " " + english.replace(/^./, x => x.toLowerCase()) + " " + activity
    : scopedAction(activity, value);
  const cite = { ...p.rule.cite };
  if (!row.revision && parent) {
    if (!parent.sample.user.includes(activity)) return;
    cite[parent.sample.id] = activity;
  }
  const whole = verify({ ...p.rule, value: full, topic: activity, cite }, batch, all, seen, reviewed);
  if ("draft" in whole) return whole;
}

export function evaluate(raw: unknown, batch: Observation[], all: Observation[], seen: Set<string>, reviewed = false): Proposal | Failure {
  const p = verify(raw, batch, all, seen, reviewed);
  if ("reject" in p) return p;
  const proposal = restoreActivity(p, batch, all, seen, reviewed) ?? p;
  alternative(proposal, batch, all, seen, reviewed);
  return proposal;
}

// One immutable source can be quoted at several granularities. Never use
// this shortcut across conversations or to merge independently supported
// lists of attributes. Prefer an actual decision over its side effect.
function canonical(proposals: Proposal[]) {
  const groups = new Map<Observation, Map<string, Proposal[]>>();
  const other: Proposal[] = [];
  for (const p of proposals) {
    const info = exactChoices.get(p);
    if (!info) { other.push(p); continue; }
    const row = p.rows[0]!, group = groups.get(row) ?? new Map<string, Proposal[]>();
    const key = compact(info.full.rule.value);
    const list = group.get(key) ?? [];
    list.push(p);
    group.set(key, list);
    groups.set(row, group);
  }
  for (const group of groups.values()) for (const list of group.values()) {
    const best = list.sort((a, b) => Number(a.rule.kind === "effect") - Number(b.rule.kind === "effect") ||
      contentLoss(exactChoices.get(a)!.full.rule.value, a.rule.value) - contentLoss(exactChoices.get(b)!.full.rule.value, b.rule.value))[0]!;
    const { full, needed } = exactChoices.get(best)!;
    const completeAction = list.some(p => p.rule.kind === "effect") && contentLoss(best.rule.value, full.rule.value) === 0;
    if (needed || list.length > 1 && contentLoss(full.rule.value, best.rule.value) > .08 && !completeAction) other.push(full);
    else other.push(...list);
  }
  return other;
}

// Scope changes can narrow a decision without explicitly restating the
// historical value. Match the action and activity, then require evidence
// of a temporal update for an already conditional earlier statement.
function narrows(now: Signature, old: Signature) {
  if (now.at <= old.at || now.p.legacyWording || old.p.legacyWording || !relatedScope(now, old)) return false;
  const row = now.p.rows.at(-1)!, prev = old.p.rows.at(-1)!;
  if (row.session !== prev.session && (!prev.time || row.time <= prev.time)) return false;
  const cue = row.qualifier ?? row.sample.user;
  if (!condition(cue) && !restricted.test(cue) || temporaryChoice.test(cue)) return false;
  if ((condition(old.text) || restricted.test(old.text)) && !replacement.test(cue) && !now.p.changed) return false;
  return old.terms.size >= 2 && coverage(old.terms, now.terms) >= .68 && linked(old.body, now.body) &&
    (now.p.draft.key === old.p.draft.key || compact(now.scope) === compact(old.scope));
}

// An independently worded effect is useful. An unresolved follow-on
// explanation, even if verbatim, would be meaningless as its own draft.
function dependentReason(part: Signature, main: Signature) {
  if (part === main || part.p.legacyWording || main.p.legacyWording || part.p.rows.length !== 1) return false;
  const row = part.p.rows[0]!, id = row.sample.id;
  if (!main.p.rows.includes(row) || main.p.rule.kind === "effect") return false;
  const q = part.p.rule.cite[id]!, prior = main.p.rule.cite[id]!;
  const user = row.sample.user;
  const start = user.indexOf(q), from = user.indexOf(prior);
  if (from < 0 || start <= from || activityFrame(q) && lastingChoice.test(q)) return false;
  const lead = user.slice(from, start).split(/[，,。；;！!]|\.(?=\s|$)/).at(-1)!;
  if (dependent.test(q) || tied.test(lead)) return true;
  if (part.p.rule.kind !== "effect" || !relatedScope(part, main) || strong(q) && !personalEffect(q)) return false;
  return compact(prior).includes(compact(q)) || linked(part.body, main.body) && coverage(part.terms, main.terms) >= .25;
}

export function coveredStatement(p: Proposal, r: Observation) {
  return p.rows.includes(r) && contentLoss(r.sample.user, p.draft.value) < .12 && !temporaryChoice.test(r.sample.user);
}

// Compare decisions, not labels. A short caption can collide across
// independent properties. Repeated summaries often use different captions.
function signature(p: Proposal) {
  const text = p.draft.value, scope = p.draft.label ?? "";
  const frame = activityFrame(text.replace(/[。.]+$/, ""));
  const body = (frame && linked(scope, frame.activity) ? frame.method : without(text, scope))
    .replace(/(?:然后|随后|接着|(?<!不)再(?!次))/g, "再");
  const activity = new Set(words(scope));
  const source = new Set(p.proof.map(s => s.proof));
  const evidence = Object.values(p.rule.cite).map(compact);
  const terms = new Set(words(body));
  const at = Number(p.rows.at(-1)!.sample.id.slice(1));
  const edits = p.rows.map(r => replacementParts(r.sample.user)?.past).filter((s): s is string => !!s);
  const reasons = p.rows.flatMap(row => {
    const reason = explanationFor(row.sample.user, p.rule.cite[row.sample.id]!);
    return reason ? [{ row, declaration: reason.declaration }] : [];
  });
  return { p, text, body, scope, activity, terms, source, evidence, at, edits, reasons };
}
type Signature = ReturnType<typeof signature>;
function coverage(a: Set<string>, b: Set<string>) {
  let count = 0;
  for (const w of a) if (b.has(w)) count++;
  return count/Math.max(a.size, 1);
}
function relatedScope(a: Signature, b: Signature) {
  // A specific numbered context cannot borrow another context's method
  // merely because all of its descriptive words agree.
  const numbers = (s: string) => s.normalize("NFKC").match(/\d+(?:\.\d+)?/g)?.join("|");
  if (numbers(a.scope) !== numbers(b.scope)) return false;
  return compact(a.scope) === compact(b.scope) || Math.max(coverage(a.activity, b.activity), coverage(b.activity, a.activity)) > .70 && linked(a.scope, b.scope);
}
function replaces(now: Signature, old: Signature) {
  if (!now.p.changed || now.at <= old.at || !relatedScope(now, old)) return false;
  const previous = old.p.rows.at(-1)!, latest = now.p.rows.at(-1)!;
  if (!now.p.legacyWording && latest.session !== previous.session && (!previous.time || latest.time <= previous.time)) return false;
  if (now.p.draft.key === old.p.draft.key || linked(now.p.rule.axis, old.p.rule.axis)) return true;
  return now.edits.some(past => linked(old.body, past) && contentLoss(old.body, past) < .33);
}
function containsDecision(full: Signature, part: Signature) {
  if (compact(full.text) === compact(part.text)) return true;
  if (full.p.legacyWording && full.p.legacyWording === part.p.legacyWording && full.scope === part.scope) return true;
  const same = [...part.source].some(proof => full.source.has(proof)) || full.p.rows.some(r => part.p.rows.includes(r));
  if (same && compact(full.text).includes(compact(part.text)) && linked(part.text, part.scope || part.body)) return true;
  const evidence = part.evidence.some(q => q.length >= 3 && full.evidence.some(w => w.includes(q) || q.includes(w)));
  if (!relatedScope(full, part) && !(same && evidence && linked(full.text, part.scope))) return false;
  const score = coverage(part.terms, full.terms);
  if (same && evidence && score >= .6 && full.terms.size >= part.terms.size) {
    // Compare only the content shared with the very same citation.
    // Paraphrases can add different vocabulary to an identical choice.
    for (const row of part.p.rows.filter(r => full.p.rows.includes(r))) {
      const id = row.sample.id, quote = part.p.rule.cite[id]!;
      if (compact(quote) !== compact(full.p.rule.cite[id]!)) continue;
      const anchored = words(quote).filter(w => part.terms.has(w));
      if (new Set(anchored).size >= 2 && anchored.every(w => full.terms.has(w)) &&
          !contradicted(full.body, full.body, part.body) && !substituted(full.body, part.body)) return true;
    }
  }
  if (!same && !evidence) return score === 1 && coverage(full.terms, part.terms) > .78 && !substituted(full.body, part.body) &&
    !contradicted(full.body, full.body, part.body);
  if (compact(part.body).length >= 3 && compact(full.body).includes(compact(part.body))) return true;
  if (full.terms.size >= part.terms.size && score >= (evidence ? .74 : .9) && !substituted(full.body, part.body)) return true;
  // A reason for this very choice may reappear as a free-standing effect.
  // Keep a separate effect only if it conveys a different personal choice.
  return same && part.p.rule.kind === "effect" && full.p.rule.kind !== "effect" &&
    (evidence && score >= .4 || score >= .65 && linked(full.body, part.body));
}

// An explicit replacement can retire a claim even if the new wording was
// rejected or the model omitted it. Compare against the historical side
// only. A matching activity cannot retire an unrelated attribute.
function obsolete(old: Signature, row: Observation) {
  if (Number(row.sample.id.slice(1)) <= old.at) return false;
  const last = old.p.rows.at(-1)!;
  if (row.session !== last.session && (!last.time || row.time <= last.time)) return false;
  const change = replacementParts(row.sample.user);
  if (!change || temporaryChoice.test(change.current) || !linked(old.scope, change.past)) return false;
  const before = without(change.past, old.scope);
  return linked(old.body, before) && contentLoss(old.body, before) < .3 && contentLoss(old.body, change.current) > .3;
}

export function reconcile(proposals: Proposal[], rows: Observation[]) {
  const edits = rows.filter(r => former.test(r.sample.user) && replacement.test(r.sample.user));
  const all = canonical(proposals).map(signature).sort((a, b) => a.at - b.at);
  const current = all.filter(old => !edits.some(r => obsolete(old, r)) && !all.some(now => replaces(now, old) || narrows(now, old)));
  // A standalone reason cannot compete with its independently supported
  // action. Prefer the latter's label and key, even if the reason is longer.
  const active = current.filter(part => !current.some(main => dependentReason(part, main)) && !part.reasons.some(({ row, declaration }) => current.some(other =>
    !other.reasons.length && other.p.rows.includes(row) && linked(other.body, declaration) &&
    contentLoss(other.body, declaration) < .25 && linked(other.p.rule.cite[row.sample.id]!, declaration))));
  // Prefer a complete supported statement to a collection of clipped
  // labels, and a corroborated claim to an otherwise identical paraphrase.
  const rank = (s: Signature) => s.terms.size + Number(s.p.changed) * 2 + Math.min(s.source.size, 3) +
    Number(linked(s.scope, s.text)) * .5 - contentLoss(s.body, Object.values(s.p.rule.cite).join(" ")) * .25;
  const kept: Signature[] = [];
  for (const item of active.sort((a, b) => rank(b) - rank(a) || b.at - a.at)) {
    if (!kept.some(full => containsDecision(full, item))) kept.push(item);
  }
  const result: Proposal[] = [];
  const disputed = new Set<string>();
  for (const { p } of kept.sort((a, b) => a.at - b.at)) {
    const tag = p.draft.key;
    if (disputed.has(tag)) continue;
    const prev = result.find(x => x.draft.key === tag);
    if (prev) {
      const shared = p.rows.find(r => prev.rows.includes(r));
      const id = shared?.sample.id;
      if (id && !compact(p.rule.cite[id]!).includes(compact(prev.rule.cite[id]!)) &&
          !compact(prev.rule.cite[id]!).includes(compact(p.rule.cite[id]!))) {
        p.draft.key+="_" + proofDigest(p.rule.cite[id]!).slice(0, 8);
      } else {
        disputed.add(tag);
        result.splice(result.indexOf(prev), 1);
        continue;
      }
    }
    result.push(p);
  }
  return result;
}
