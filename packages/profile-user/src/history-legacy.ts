import { classifyScenarioDomain } from "./domains.ts";
import { projectStatement } from "./lessons.ts";
import { bindDraftEvidence } from "./history-evidence.ts";
import { ambiguousChoice, ventOnly, withoutEmphasis } from "./preference-emphasis.ts";
import { productRequirement } from "./external-feedback.ts";
import { choiceMismatch, condition, former, independentStatements, lastingChoice, openingCondition, polarity, qualifiedStatement, replacement,
  reportedSpeech, temporaryChoice } from "./preference-evidence.ts";
import { experiencedEffect, routineBody, statedRoutines } from "./preference-statements.ts";
import { activityFrame, activityName, frameBasis, lacksAgency, personalEffect, personalRelation, scopedAction, situational } from "./preference-frame.ts";
import { replacementParts } from "./preference-lifecycle.ts";
import { citedSpan, commonAction, completeChoice, genericCorrection, incompleteMethod, matchesSpan, opposingAction,
  patternSupported, sameDirection, splitSteps, supportingSpan } from "./preference-proof.ts";
import { adoptedSteps } from "./ordered-methods.ts";
import { continuingChoice, resolvedMethod, selectedOption } from "./history-window.ts";
import { anchors, proofDigest as hash, matchesEvidence, personalPriority, practiceHistory, quotedVoice, retractsChoice, reviewable as valid, reviewVersion, type Observation } from "./history-window.ts";
import type { ReviewMemory, ReviewOptions } from "./history-review.ts";
import type { Proposal, ReviewDecision } from "./history-rules.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";

// Compatibility parser for the earlier items + quotes/evidence format.
// It never dispatches a request. Weak observations are local to this
// schema and cannot turn a new rule into a corroborated claim.
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]/gu, "");
const ordinary = /^(?:通用|全局|所有|任何|本次|任务|一般|global|all|any|context|user|general|this|anything)$/i;
const week = 7 * 86400000;
// Classify a bounded statement once. An isolated request is an observation;
// neither the proposed label nor a frequency adverb elsewhere in the turn
// can give it a longer lifetime.
const request = /帮我|请你|顺便|替我|请帮|我想(?!法)|我希望|我要|我需要|能不能|麻烦|这(?:份|款|篇|场|张|轮|条|个|段|批)|\b(?:can you|could you|would you|please|I want|I need|I hope|help me|this (?:one|particular|specific))\b/i;
const standingOrder = /以后|今后|从今|往后|每次|每回|一律|下次起|别再|再也|\b(?:from now|from here on|going forward|in (?:the )?future|standing arrangement|as usual|every time|always|keep doing|no longer)\b/i;
const personal = /(?<![帮给替让问])我(?!们)|对我|\b(?:I|my|me)\b/i;
const habit = /(?:平常|每天|每周|经常|反复|惯用|常用|倾向|多半|我(?:个人|自己)?(?:都|总|常|会先|总会|必先|只|更|最))|\b(?:every|usually|each time|as a rule|my (?:default|usual|first choice)|I (?:rely on|find|avoid|start|stick|would rather|only))\b/i;
const multilingual = /\b(?:prefiero|suelo|normalmente|siempre|me gusta|préfère|toujours|d'habitude|j'aime|bevorzuge|meistens|immer|lieber|prefiro|costumo|sempre)\b|好き|いつも|普段|たいてい|苦手|좋아|항상|보통|선호|предпочитаю|обычно|всегда|أفضّل|أفضل|عادة/iu;

// An exact citation may include a request on either side of a declaration.
// Resolve the assertion once, before looking at count, direction or duration.
// An ambiguous, partial citation must never borrow cues from a second clause.
function statementAt(user: string, quote: string, method = "") {
  const body = quote.replace(/[。！!.；;]+$/, "");
  const parts = independentStatements(user);
  // An outcome may refer back to the user's own action. The relation
  // needs both sentences. Never supply the antecedent from assistant text.
  if (parts.length === 2 && personalAssertion(parts[0]!) &&
      /(?:这|那)(?:样|种|么).{0,18}我|\b(?:makes?|keeps?) (?:that|it|this) |\b(?:that|this|it) (?:helps?|means?|makes?) |get[s]? in the way/i.test(parts[1]!) &&
      !/[?？]/.test(user) && !request.test(parts[1]!) && !situational(parts[1]!)) return user;
  const containing = parts.filter(part => part.includes(body));
  if (containing.length === 1) return containing[0]!;
  if (!method || parts.length === 1) return user;
  const candidates = parts.filter(part => body.includes(part) && !temporaryChoice.test(part) && matchesSpan(part, method));
  if (candidates.length === 1) return candidates[0]!;
  const best = candidates.length > 1 && supportingSpan(user, method, "");
  return best && candidates.includes(best) ? best : user;
}

type Citation = { q: string; at?: string; ref?: string; cue?: string };
// A standing arrangement can be introduced in a separate sentence. Only
// the immediately following action may inherit it, for that named scope.
function introducesRule(user: string, span: string, activity: string) {
  const lead = user.slice(0, user.indexOf(span)).trim().split(/[。；;！!]|\.(?=\s|$)/).filter(Boolean).at(-1);
  return !!lead && /(?:约定|规矩|规则|记住|记得)|\b(?:rule|arrangement|remember)\b/i.test(lead) &&
    (standingOrder.test(lead) || /老规矩|长期|默认|\b(?:future|standing)\b/i.test(lead)) &&
    !temporaryChoice.test(lead) && !productRequirement(lead) && !reportedSpeech(lead) && sameActivity(lead, activity);
}

// A first-person predicate can describe a routine in the simple present
// or a condition for understanding without a preference verb. Require a
// relation, not just a pronoun, a past event or a rating of the last reply.
function personalAssertion(span: string) {
  if (situational(span) || request.test(span) || singleEvent(span) || former.test(span) ||
      /[?？]|^(?:我觉得|我以为)|\b(?:this|that) (?:one|answer|reply)\b/i.test(span)) return false;
  return personalRelation(span) || personal.test(span) && (habit.test(span) ||
    /我[^，,。]{0,18}(?:不惯|不了|没兴趣|没法|才|得一|只会)|(?:这样|那样|否则|才|就)我.{0,10}(?:能|容易|才|不|更)|[，, ]必定/.test(span) ||
    /^I (?!am |was |will |would |think |have |had |did |made |got |saw |took |bought |found |need |want |plan |can |might |should |could |[a-z-]+ed\b)[a-z-]+ .+ (?:against|by|before|after|with|into|according to|rather than) /i.test(span));
}

function choiceSupport(row: Observation, quote: string, method: string, activity: string, pattern: boolean,
    citation?: Citation, basis?: unknown) {
  const { user, prior } = row.sample;
  if (!user.includes(quote)) return "missing_quote";
  if (reportedSpeech(user) || quotedVoice(user, quote)) return "speaker";
  const span = statementAt(user, quote, method);
  if (lacksAgency(span)) return "circumstance";
  if (productRequirement(span) || projectStatement(span)) return "product";
  if (pattern) return "weak";
  const reference = resolvedMethod(row.adopted ?? row.sample, method);
  const rest = user.replace(span, " ");
  if (citation && !singleEvent(span) && !situational(span) && matchesSpan(span, method) &&
      introducesRule(user, span, activity)) return "standing";
  if (request.test(rest)) {
    const outside = anchors(rest), inside = anchors(span + " " + (reference ?? ""));
    const foreign = (word: string) => outside.has(word) && !inside.has(word);
    if ([...anchors(method)].some(foreign)) return "borrowed_method";
    if (activity && !sameActivity(span, activity) && [...anchors(activity)].some(foreign)) return "borrowed_scope";
  }
  if (reference && continuingChoice(user)) return "standing";
  const after = user.slice(user.indexOf(span) + span.length).replace(/^[。！!.；;，, ]+/, "");
  const next = after.split(/[。！？!?；;]|\.(?=\s|$)/, 1)[0]!;
  if (matchesSpan(quote, method) && continuingChoice(next) &&
      (sameActivity(span, activity) || prior && sameActivity(prior, activity))) return "standing";
  if (row.revision || replacement.test(span) && (former.test(user) || retractsChoice(user)) &&
      personal.test(user) && !temporaryChoice.test(span)) return "standing";
  if (practiceHistory(next) && personal.test(next) && !request.test(span) && !request.test(next) && !productRequirement(next) &&
      /^(?:这(?:是|种|样|招|就)|那是|如此|就这么)|(?:沿用|照做|没变过)|\b(?:that|this|that way|doing so|done it)\b/i.test(next)) return "standing";

  // Asking for a particular deliverable, describing a trial or picking a
  // numbered option once cannot become a commitment via a model label.
  if (singleEvent(span)) return "task";
  const frame = activityFrame(span);
  if (frame && frameBasis(span, frame) && matchesSpan(frame.method, method)) return "standing";
  // A frequency inside an assignment can describe another actor or the
  // artifact being requested. Bind a standing order to its own predicate.
  const target = frame?.method ?? span;
  if (/\b(?:I (?:asked|need|want) (?:my|our|their|a|the) [\w -]{2,30} to|(?:must|should|shall|needs? to) always)\b/i.test(target) ||
      frame && /^[\p{Script=Han}]{2,8}(?:每次|总是|通常|一律)/u.test(target) && !personal.test(target)) return "speaker";
  const duration = standingOrder.exec(span);
  if (duration && !temporaryChoice.test(span)) {
    const lead = span.slice(0, duration.index).trim();
    if (request.test(lead) && /^(?:每次|每回|always|every time)$/i.test(duration[0]) &&
        !/^(?:请你?|麻烦你?|(?:can|could|would) you(?: please)?|please|I (?:want|need) you to)$/i.test(lead)) return "task";
    return "standing";
  }
  const owned = personal.test(span);
  const supported = reference || matchesSpan(span, method);
  const cue = citation?.cue;
  if (cue && supported && span.includes(cue) && owned && !request.test(span) && !/[?？]/.test(span)) {
    if (basis === "effect" && experiencedEffect(span, frame) || personalPriority.test(cue) ||
        lastingChoice.test(cue) || practiceHistory(cue)) return "standing";
  }
  const decision = personalPriority.test(span) || practiceHistory(span) || personalEffect(span) ||
    habit.test(span) && !request.test(span);
  if (request.test(span) && !decision) return lastingChoice.test(rest) ? "separate_task" : "task";
  if (situational(span) && !decision) return "weak";
  if (reference && !personalRelation(span, true)) return "weak";
  return personalRelation(span, !!reference) || !!citation && personalAssertion(span) || owned && (lastingChoice.test(span) || decision) ||
    multilingual.test(span) ? "standing" : "weak";
}

function singleEvent(span: string) {
  return /(?:这|那)(?:张|条|批|份|款|篇|场|个(?!方法|顺序|习惯|办法|做法)|道|段|封)|我(?:刚|打算|最近|接下来|想试)|试试看?|\b(?:for this|in this|the current|I (?:want|need) this|this (?:one|specific)|I (?:just|tried|chose|picked|bought|planned|decided)|last (?:week|night|month|year))\b/i.test(span);
}

// A repeated request may have a much narrower subject than the model's
// suggested label. Narrow only when every cited conversation explicitly names
// the same subject. Never add a subject taken from an assistant turn.
function sharedLesson(activity: string, evidence: Observation[]): string {
  const lesson = /^(?:讲解?|解释|介绍|解读)(?:技术|专业|相关|新|复杂|抽象)?(?:的)?(概念|原理|知识点|术语|方法)$/u.exec(activity);
  if (!lesson || new Set(evidence.map(row => row.session)).size < 2) return activity;
  const subjects = evidence.map(({sample}) =>
    /^(?:请|麻烦)?(?:给我|帮我|跟我)?(?:讲讲|介绍|讲解|解释|说说|解读|讲)(?:一下)?\s*([\p{Script=Han}a-zA-Z0-9]{2,12}?)(?:中的|里的|里面的)/u.exec(sample.user.trim())?.[1]);
  const subject = subjects[0];
  if (!subject || /[我你他她它这那上下面]|刚才|之前|附件|本文|图表|文章|文件|文档|项目|资料|代码中|^第|\d{4}/u.test(subject) ||
      !subjects.every(item => item === subject)) return activity;
  return "讲解" + subject + lesson[1];
}

// A short generated label can silently drop an audience or a timing
// restriction. Reuse the user's own complete frame when it refines the
// proposed label. Never transplant a frame from another cited task.
function statedFrame(user: string, quote: string, label: string, method: string, aligned: boolean):
    { activity: string; prefix?: string; method?: string; paired?: boolean; mismatch?: boolean; verbatim?: boolean } | undefined {
  const pair = completeChoice(user, quote, label, method);
  if (pair) return { ...pair, paired: true };
  const body = quote.replace(/[。.!！]+$/, "");
  const original = statementAt(user, quote, method);
  const limited = aligned && qualifiedStatement(original);
  const sentence = limited ? limited.statement : original;
  const declaration = routineBody(openingCondition(sentence)?.body ?? sentence);
  const frame = activityFrame(declaration);
  if (!frame || former.test(original) || temporaryChoice.test(original) || productRequirement(original) ||
      projectStatement(original) || singleEvent(declaration)) return;
  const { activity, method: action, english } = frame;
  if (request.test(activity) || continuingChoice(activity) || !valid(activity, 64)) return;
  const basis = frameBasis(declaration, frame) ?? (experiencedEffect(declaration, frame) ? "effect" : undefined);
  if (!matchesSpan(action, method)) return;
  if (!sameActivity(activity, label)) {
    if (basis && /(?:的时候|时)[，, ]|^(?:for|when|before|after|during|whenever|while) /i.test(declaration)) return { activity, mismatch: true };
    return;
  }
  // Keep a quoted, completed sequence apart from a resumed assignment.
  if (aligned && basis && request.test(user.replace(original, " ")) &&
      normalize(body) === normalize(method) && /先.+(?:再|然后)|\bfirst .+then\b/i.test(body) &&
      action.includes(body) && /^[，, ]+(?:然后|另外|顺便|and then\b)/i.test(action.split(body)[1] ?? "") &&
      !choiceMismatch(sentence, body, method, activity, true)) {
    return { activity, method, prefix: english, verbatim: true };
  }
  const source = action.replace(/^我(?=.{2})/, "");
  const literal = normalize(source).includes(normalize(method));
  const bound = normalize(quote).includes(normalize(action)) ||
    normalize(action).includes(normalize(body)) && matchesSpan(body, method);
  const tail = user.slice(user.indexOf(original) + original.length).replace(/^[。！!.；;，, ]+/, "");
  if (aligned && bound && literal && tail && !request.test(original) && !situational(original) &&
      !/[。！!；;].+/.test(tail) && continuingChoice(tail) && valid(source, 160) &&
      !choiceMismatch(original, original, method, activity, true)) {
    return { activity, method: source, prefix: english, verbatim: true };
  }
  // Only the source may complete a partial quotation. Keeping the entire
  // effect, condition or comparison avoids inferring its converse. Never
  // "repair" reversed steps, altered bounds or a contrary choice.
  if (aligned && basis && bound && valid(action, 160)) {
    const conflict = choiceMismatch(declaration, declaration, method, activity, true);
    const prefix = literal && normalize(source).split(normalize(method), 1)[0]!;
    const positivePart = literal && !polarity.test(method) && prefix !== false &&
      !/(?:不|别|未|没|不要|避免|不喜欢|从不|不想|不爱|绝不|而不是|而非|not|never|avoid|without|insteadof|ratherthan|dislike|hate|dont)$/.test(prefix);
    const recoverable = !conflict || conflict === "reject_condition" ||
      conflict === "reject_polarity" && (basis === "effect" || positivePart);
    if (recoverable && !(condition(method) && !condition(original))) {
      const parsed = statedRoutines(declaration);
      if (parsed.length === 1 && parsed[0]!.label && sameActivity(parsed[0]!.label!, activity)) {
        const value = limited ? source + (english ? ", " : "，") + limited.guard : source;
        return { activity, method: value, prefix: english, verbatim: true };
      }
    }
  }
  const core = source.replace(/^(?:平时|总是|一般|向来|通常|一向|都会|习惯|喜欢|偏好|更喜欢|优先|我|会)+(?=.{2})|^I (?:(?:always|usually|normally|prefer|like) )?/i, "");
  const complete = basis && literal && !condition(sentence) && !polarity.test(source) &&
    !/因为|所以|方便我|这样我|[：:]|顺便|告诉我|帮我|请你|打算|\b(?:because|so I can|so that|could you|please|would you)\b/i.test(source) &&
    (basis === "effect" || !normalize(method).includes(normalize(core)));
  return { activity, prefix: english, method: complete && valid(source, 160) ? source : undefined };
}

function supportedAction(source: string, clause: string, quote: string, activity: string, claim: string) {
  if (!activity || !valid(clause, 148) || /[?？]/.test(clause) || request.test(clause) ||
      situational(clause) || !matchesSpan(clause, claim) && !(personalAssertion(clause) && sameActivity(clause, activity)) ||
      !personalAssertion(clause) && !standingOrder.test(clause) && !introducesRule(source, clause, activity)) return;
  const part = normalize(clause), cited = normalize(quote);
  if (!part.includes(cited) && !cited.includes(part)) return;
  const mismatch = choiceMismatch(clause, clause, claim, activity, true);
  if (mismatch && mismatch !== "reject_condition" && !(mismatch === "reject_polarity" &&
      polarity.test(claim) && /不|没|难|\b(?:hard|difficult|trouble)\b/i.test(clause))) return;
  const frame = activityFrame(clause);
  if (frame && sameActivity(frame.activity, activity) && frameBasis(clause, frame) &&
      matchesSpan(frame.method, quote) && valid(frame.method, 120)) return frame.method;
  if (frame && !sameActivity(frame.activity, activity)) return;
  return clause.trim().replace(/[。.!！]+$/, "");
}

function sameActivity(scope: string, label: string) {
  if (!scope || !label) return false;
  const left = normalize(scope), right = normalize(label);
  return left.includes(right) || right.includes(left) || matchesSpan(scope, label);
}

// An independently cited scope is stronger than a generated label. Require
// agreement when the person named an activity. With no marked activity we
// still require that a scope word specific to one chat isn't carried over
// as if the whole pattern shared it.
function sharedFrame(label: string, evidence: Observation[], method: string) {
  if (!label || evidence.length < 2) return;
  const frames = evidence.map(({sample}) => activityFrame(sample.user));
  const first = frames[0];
  if (first && frames.every(f => f && normalize(f.activity) === normalize(first.activity)
      && f.english?.toLowerCase() === first.english?.toLowerCase()) && sameActivity(first.activity, label)) {
    return { activity: first.activity, prefix: first.english };
  }
  if (frames.some(f => f && !sameActivity(f.activity, label) && matchesSpan(f.method, method))) return false;
  const scope = anchors(label);
  const users = evidence.map(({sample}) => anchors(sample.user + " " + (sample.prior ?? "")));
  const hits = users.map(words => [...scope].filter(term => words.has(term)).length);
  if (hits.some(n => n === 0) && hits.some(n => n >= 2)) return false;
}

// A recurring object or verb is not itself a choice. In particular two
// requests that vary only the input to the same job do not imply a way
// of doing it. Look for a separate decision in the user's own language.
function taskOnly(row: Observation, method: string) {
  const { user, prior } = row.sample;
  if (prior || activityFrame(user) || lastingChoice.test(user) || personalPriority.test(user)) return false;
  const task = /^(?:请你?|麻烦你?|帮我|替我|给我|写(?:一|个|份)|生成|查询|查一下|查找|搜索|翻译|介绍|总结|推荐|制作|生成|计算|找一下|解释|讲讲|能否|能不能|can you |could you |please |help me |write |create |find |make |show |search |explain |summari[sz]e |translate |draft )/i;
  if (!task.test(user.trim())) return false;
  const clauses = user.split(/[，,。；;]|\.(?=\s|$)/g).filter(Boolean);
  if (clauses.slice(1).some(p => matchesSpan(p, method))) return false;
  return !/用.{2,18}(?:来|的方式|格式|形式)|按.{2,16}(?:排|分|列|写|标)|先.{1,40}(?:然后|再)|不(?:用|要|给|列)|只(?:用|要|列|写|看)|(?:\d+|[一二三四五六七八九十两]+)(?:句|行|段|条|字|页)|\b(?:using|without|before|after|instead of|only|step by step|first|then|in (?:a )?table|at most)\b/i.test(user);
}

// Align each submitted span before constructing an item. An activity
// may be named in the user's previous turn. An action in a reply needs
// an independently verified selection by the speaker in the current turn.
function alignCitations(data: unknown, batch: Observation[], repeated: boolean) {
  if (!Array.isArray(data) || !data.length || data.length > batch.length) return;
  const citations = new Map<Observation, Citation>();
  for (const entry of data) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    const { id, q, at, ref, cue } = entry as Record<string, unknown>;
    const row = batch.find(item => item.sample.id === id);
    if (!row || citations.has(row) || !valid(q, 240)) return;
    const actual = citedSpan(row.sample.user, q);
    if (!actual || normalize(actual).length < 2 && (!row.fragment || actual !== row.sample.user)) return;
    const scope = valid(at, 96) && (citedSpan(row.sample.user, at) ?? citedSpan((row.adopted ?? row.sample).prior ?? "", at));
    if (at != null && at !== "" && !scope) return;
    const referenced = valid(ref, 160) && citedSpan(resolvedMethod(row.adopted ?? row.sample, ref, repeated) ?? "", ref);
    if (ref != null && ref !== "" && !referenced) return;
    // An optional hint that cannot be located contributes no evidence.
    const marker = valid(cue, 96) && citedSpan(row.sample.user, cue);
    citations.set(row, { q: actual, at: scope || undefined, ref: referenced || undefined, cue: marker || undefined });
  }
  return citations;
}

// A conversation and a distinct wording may each cast one vote. Merely
// counting the smaller set overstates independence when several copies
// have one wording and all the alternatives came from a single chat.
function independentCount(rows: ReviewMemory["observations"]) {
  const forms = new Map<string, Set<string>>();
  for (const { chat, proof } of rows) {
    if (!forms.has(chat)) forms.set(chat, new Set());
    forms.get(chat)!.add(proof);
  }
  const byProof = new Map<string, string>();
  function assign(chat: string, used: Set<string>): boolean {
    for (const proof of forms.get(chat)!) {
      if (used.has(proof)) continue;
      used.add(proof);
      const other = byProof.get(proof);
      if (!other || assign(other, used)) { byProof.set(proof, chat); return true; }
    }
    return false;
  }
  for (const chat of forms.keys()) assign(chat, new Set());
  return byProof.size;
}

function methodIdentity(value: string) {
  return normalize(value.replace(/^(?:我|平时|通常|习惯|一般|总是|一向|每次|都会|喜欢|偏好|更喜欢)+(?=.{3})|^I (?:(?:prefer|like|always|usually|normally) )?/i, "")
    .replace(/^(?:按照|照)(?=.{3})/u, "按"));
}

function interpret(raw: unknown, batch: Observation[], rows: Observation[], memory: ReviewMemory, now: number,
    report?: ReviewOptions["onDecision"]) {
  const reject = (reason: ReviewDecision, detail?: string) => { report?.(reason, detail); return undefined; };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return reject("reject_schema");
  const { kind: proposedKind, basis, topic, axis: named, choice, ids: oldIds, quote: oldQuote, quotes: extra, e } = raw as Record<string,unknown>;
  if (proposedKind !== "explicit" && proposedKind !== "pattern" && proposedKind !== "observe" &&
      proposedKind !== "change") return reject("reject_schema", "shape");
  const kind = basis === "once" ? "observe" : basis === "repeat" ? "pattern" : proposedKind;
  const citations = alignCitations(e, batch, kind === "pattern");
  if (e !== undefined && !citations) return reject("reject_quotes", "alignment");
  const ids = citations ? [...citations.keys()].map(row => row.sample.id) : oldIds;
  const cited = citations ? [...citations.values()].map(p => p.q) : oldQuote;
  // Axis is a display/grouping hint. An empty dimension doesn't weaken
  // the actual proof and must never create a global entry.
  const axis = !valid(named, 36) && typeof topic === "string" && topic ? (/\p{Script=Han}/u.test(topic) ? "做法" : "method") : named;
  // Some gateways return the aligned citations directly in "quote".
  const quotes = Array.isArray(cited) && (citations || extra === undefined) ? cited : extra;
  const citation = Array.isArray(cited) ? cited[0] : cited;
  if (!(topic === "" || valid(topic, 64)) || ordinary.test(topic.trim()) ||
      !valid(axis, 36) || !valid(choice, 160) || !valid(citation, 240) || !citations && normalize(citation).length < 2 ||
      !Array.isArray(ids) || !ids.length || ids.length > batch.length || ids.some(id => typeof id !== "string")) return reject("reject_schema",
        !(topic === "" || valid(topic, 64)) ? "topic" : ordinary.test(topic.trim()) ? "generic_topic" :
          !valid(axis, 36) ? "axis" : !valid(choice, 160) ? "method" : !valid(citation, 240) ? "citation" : "shape");
  if (new Set(ids).size !== ids.length) return reject("reject_ids");
  const citedRows = batch.filter(row => ids.includes(row.sample.id));
  if (citedRows.length !== ids.length) return reject("reject_ids");
  const latest = citedRows.at(-1)!;
  // A run is one assertion and one vote. Validate each quote against its
  // own original row first. Neither a skipped part nor an unrelated turn
  // can supply the activity, the lifetime or a missing step.
  const fragment = latest.fragment;
  if (citedRows.some(r => r.fragment) && (!fragment || !citations || kind !== "explicit" ||
      citedRows.length !== fragment.parts.length || citedRows.some((r, i) =>
        r.fragment !== fragment || r.sample.user !== fragment.parts[i] || !citations.get(r)?.q))) {
    return reject("reject_quotes", "fragment");
  }
  const supplied = citedRows.map(row => citedSpan(row.sample.user, citation)).findLast(Boolean);
  if (!supplied) return reject("reject_quote");
  // Aligned citations arrive in arbitrary order. Use the most recent
  // action-bearing turn for one declaration. A subsequent qualification
  // constrains it but is never another vote for the same method.
  const current = (fragment || kind === "change") ? latest : kind === "explicit" && citations ?
    citedRows.findLast(row => row.revision !== null &&
      (matchesSpan(citations.get(row)!.q, choice) || resolvedMethod(row.adopted ?? row.sample, choice))) ?? latest : undefined;
  const currentQuote = current && (citations?.get(current)?.q ??
    (Array.isArray(quotes) ? quotes[ids.indexOf(current.sample.id)] : supplied));
  const quote = fragment?.text ?? (current ? valid(currentQuote, 240) && citedSpan(current.sample.user, currentQuote) ||
    (kind === "change" && !citations && citedSpan(current.sample.user, choice)) : supplied);
  if (!quote) return reject("reject_quote");
  // Each transmitted citation was aligned against its own raw turn above.
  // Reuse the identical checks as a full sentence, without assistant/prior
  // context. This projection cannot become an additional vote or input.
  const evidence = fragment ? [{ ...latest, adopted: undefined, sample: {
    user: fragment.text, id: latest.sample.id, chat: latest.sample.chat,
  } }] : current ? [current] : kind === "explicit" ?
    citedRows.filter(row => row.sample.user.includes(quote)) : citedRows;
  if (!evidence.length) return reject("reject_quote");
  if (evidence.every(r => memory.seen.includes(r.fingerprint))) return reject("reject_seen");
  if (kind === "change" && (evidence.at(-1) !== citedRows.at(-1) ||
      !replacement.test(evidence.at(-1)!.sample.user) && !lastingChoice.test(evidence.at(-1)!.sample.user))) return reject("reject_change",
        evidence.at(-1) !== citedRows.at(-1) ? "old_reference" : "unmarked");
  if (evidence.some(r => quotedVoice(r.sample.user, citations?.get(r)?.q ?? quote) ||
      (kind === "pattern" && /同一(?:件|个|份)|接着刚才|上面那|\b(?:that same|the same (?:one|job)|follow-up|earlier today|this afternoon)\b/i.test(r.sample.user + " " + (r.sample.prior ?? ""))))) return reject("reject_speaker");
  const label = activityName(topic);
  const full = choice.trim().replace(/[。.]+$/, "");
  const repeated = activityFrame(full);
  const proposed = repeated && normalize(repeated.activity) === normalize(label) &&
    (/(?:的时候|时)[，, ]/.test(full) || /^(?:For|When|Before|After|During|While)\b/i.test(full)) ? repeated.method : full;
  if (genericCorrection(proposed, kind === "pattern" || kind === "observe") ||
      evidence.every(row => genericCorrection(row.sample.user) &&
        !(continuingChoice(row.sample.user) && resolvedMethod(row.adopted ?? row.sample, proposed)))) return reject("reject_vague");
  const frame = evidence.length === 1 && kind !== "pattern"
    ? statedFrame(evidence[0]!.sample.user, quote, label, proposed, !!citations && kind === "explicit") : undefined;
  const shared = kind === "pattern" ? sharedFrame(label, evidence, proposed) : undefined;
  if (shared === false || frame?.mismatch) return reject("reject_activity_claim");
  const revision = evidence[0]!.revision;
  if (revision && !sameActivity(revision.activity, label)) return reject("reject_activity_claim");
  const citedScope = citations?.get(evidence[0]!)?.at;
  const narrower = citedScope && label && normalize(citedScope).includes(normalize(label)) && !request.test(citedScope) &&
    !/[我你，,。；;?!？！]|\b(?:I|you|my)\b/i.test(citedScope) && !lastingChoice.test(citedScope) ? activityName(citedScope) : undefined;
  const activity = revision?.activity ?? frame?.activity ?? shared?.activity ??
    (kind === "pattern" ? sharedLesson(label, evidence) : narrower || label);
  if (activity && !valid(activity, 64)) return reject("reject_activity_claim");
  const dimension = axis.trim();
  if ((fragment ? citedRows : evidence).some(row => row.veto?.(activity, dimension, proposed))) return reject("reject_match", "retracted");
  const source = evidence[0]!.sample;
  const reference = evidence[0]!.adopted ?? source;
  const adopted = kind === "explicit" && evidence.length === 1 && reference.prior
    ? adoptedSteps(reference.user, reference.prior, selectedOption(reference), activity, proposed, continuingChoice(source.user)) : undefined;
  const candidate = frame?.method ?? adopted ?? proposed;
  const openings = evidence.map(row => openingCondition(row.sample.user)?.guard);
  const opening = openings.find(Boolean);
  if (opening && (!activity || openings.some(o => o !== opening) ||
      condition(candidate) && !normalize(candidate).includes(normalize(opening)))) return reject("reject_qualifier");
  let method = opening && !normalize(candidate).includes(normalize(opening))
    ? candidate + (/\p{Script=Han}/u.test(candidate) ? "，" : ", ") + opening.replace(/^[A-Z]/, c => c.toLowerCase()) : candidate;
  const addendum = evidence.find(row => row.qualifier)?.qualifier;
  if (addendum && (!activity || evidence.some(row => row.qualifier !== addendum) ||
      !valid(addendum, 96))) return reject("reject_qualifier");
  for (const row of evidence) {
    const aligned = citations?.get(row);
    if (aligned?.ref && !matchesSpan(aligned.ref, method)) return reject("reject_match", "reference");
    if (aligned?.at && !activity) return reject("reject_global", "qualified");
    if (kind !== "pattern" && aligned?.at && !sameActivity(aligned.at, activity) && !sameActivity(row.sample.user, activity))
      return reject("reject_activity_claim");
  }
  const update = replacementParts(source.user);
  if (update && !matchesSpan(update.current, method)) return reject("reject_former");
  if (method !== proposed && !valid(method, 160)) return reject("reject_schema");
  if (!normalize(dimension) || normalize(method).length < 2 || /[?？]/.test(method) ||
      productRequirement(activity + " " + method)) return reject("reject_schema", productRequirement(activity + " " + method) ? "product" : "vague");
  if (evidence.length === 1 && !adopted && !frame?.paired && !frame?.verbatim) {
    const clause = statementAt(source.user, quote, method);
    const resolved = resolvedMethod(reference, method);
    const support = [clause, resolved, opening, addendum].filter(Boolean).join(" ");
    const pieces = method.split(/[，,。；;]|\b(?:and then|and also)\b/i).filter(p => normalize(p).length >= 3);
    const extra = citations && !resolved && !opening && !addendum ? incompleteMethod(clause, method, activity) :
      pieces.length > 1 && pieces.some(p => normalize(support).includes(normalize(p))) && pieces.some(p => !matchesSpan(support, p));
    const completed = citations && !frame && !resolved && personal.test(clause) &&
      (basis === "effect" || /[，,]\s*(?:还会|同时|也会|and I\b|I also\b)/i.test(clause));
    if (extra || completed || !matchesSpan(support, method) || polarity.test(method) !== polarity.test(clause)) {
      // A paraphrase may have no common vocabulary, or contain an extra
      // clause. In either case only the bounded user expression survives.
      const bound = citations && kind === "explicit" && !resolved && !opening && !addendum &&
        supportedAction(source.user, clause, quote, activity, method);
      if (bound) method = bound;
      else if (extra && (pieces.length > 1 || !matchesSpan(support, method))) return reject("reject_wording", "extra_clause");
    }
  }
  // An event is not itself a standing rule. Its named choice can
  // corroborate a separate, unrestricted adoption of the same method.
  // Strip only the event prefix from a positive first-person selection.
  const repeat = kind === "pattern" && basis === "repeat" && !!citations;
  const corroborated = repeat && evidence.some(r => !temporaryChoice.test(r.sample.user) &&
    (continuingChoice(r.sample.user) || lastingChoice.test(r.sample.user) || habit.test(r.sample.user)));
  const verifiedRows = evidence.map(row => {
    if (!corroborated || row.adopted || condition(row.sample.user)) return row;
    const user = row.sample.user.replace(/^(?:这(?:一?次|回)|本次|this time\b)[，, ]*(?=我?选|I (?:choose|pick|chose|picked)\b)/i, "");
    return user !== row.sample.user && !temporaryChoice.test(user) && !/[?？]/.test(user) &&
      (normalize(user).includes(normalize(method)) || selectedOption({ ...row.sample, user }))
      ? { ...row, sample: { ...row.sample, user } } : row;
  });
  if (!matchesEvidence(method, verifiedRows, rows, activity, repeat)) return reject("reject_match",
    evidence.some(r => retractsChoice(r.sample.user)) ? "retracted" : evidence.some(r => r.sample.prior) ? "context" : "unmatched");
  // One relevant message and an unrelated id cannot prove recurrence.
  const proofs = new Map<Observation,string>();
  const actions = new Map<Observation,string>();
  if (kind === "pattern") {
    if (evidence.every(row => taskOnly(row, method))) return reject("reject_pattern", "repeated_job");
    if (quotes !== undefined && (!Array.isArray(quotes) || quotes.length !== ids.length)) return reject("reject_quotes");
    const excerpts: string[] = [];
    for (const [index, row] of evidence.entries()) {
      const given = quotes?.[ids.indexOf(row.sample.id)];
      const excerpt = quotes === undefined
        ? citedSpan(row.sample.user, quote) ?? supportingSpan(row.sample.user, method, activity)
        : valid(given, 240) && citedSpan(row.sample.user, given);
      if (!excerpt || normalize(excerpt).length < 2 ||
          quotedVoice(row.sample.user, excerpt) || reportedSpeech(row.sample.user) ||
          productRequirement(row.sample.user)) return reject(quotes === undefined ? "reject_pattern" : "reject_quotes");
      proofs.set(row, excerpt);
      const active = verifiedRows[index]!;
      const reference = active.adopted ?? active.sample;
      const resolved = resolvedMethod(reference, method, repeat);
      const extraProof = citations?.get(row)?.ref ?? resolved;
      if (repeat && resolved && selectedOption(reference) && !condition(row.sample.user) &&
          !/[，,；;]\s*(?:但|不过|要|别|不|只|(?:but|except)\b)/i.test(row.sample.user)) {
        actions.set(row, resolved);
        excerpts.push(resolved);
        continue;
      }
      if (active !== row) actions.set(row, active.sample.user);
      const action = commonAction(row.sample.user, excerpt, method, activity);
      if (action) actions.set(row, action);
      const statement = statementAt(row.sample.user, excerpt, method);
      const marker = citations?.get(row)?.cue;
      const linked = matchesSpan(excerpt, method) || !!marker && statement.includes(marker) && matchesSpan(marker, method);
      const expanded = action ?? (linked && !temporaryChoice.test(statement) &&
        !productRequirement(statement) ? statement : excerpt);
      excerpts.push(extraProof ? expanded + " " + extraProof : expanded);
    }
    if (!evidence.some(row => row.sample.user.includes(quote)) ||
        ![...proofs.values()].some(part => part.includes(quote) || quote.includes(part))) return reject("reject_pattern_span");
    if (excerpts.some(span => opposingAction(span, method))) return reject("reject_polarity");
    if (!patternSupported(method, activity, excerpts, repeat)) {
      // A follow-up can be elliptical. Only the user's own earlier
      // instruction may fill an omitted step, and only if the follow-up
      // keeps part of that same method or explicitly adopts its result.
      const extended = evidence.map((row, index) => {
        const excerpt = excerpts[index]!;
        const prior = row.sample.prior;
        if (!repeat || !prior || !matchesSpan(prior, method) ||
            productRequirement(prior) || reportedSpeech(prior) || temporaryChoice.test(prior) ||
            !sameActivity(prior, activity) || !matchesSpan(excerpt, prior) && !splitSteps(prior, excerpt, method) ||
            choiceMismatch(prior, prior, method, activity, true)) return excerpt;
        const combined = prior + " " + excerpt;
        return opposingAction(combined, method) || choiceMismatch(combined, combined, method, activity, true) ? excerpt : combined;
      });
      if (!patternSupported(method, activity, extended, repeat)) return reject("reject_pattern_terms",
        excerpts.every(s => matchesSpan(s, method)) ? "partial_steps" :
          evidence.every(r => matchesSpan(r.sample.user, method)) ? "missing_context" :
            evidence.some(r => r.sample.prior) ? "prior" : "paraphrase");
    }
  } else {
    if (!evidence.some(row => row.sample.user.includes(quote))) return reject("reject_pattern_span");
    if (evidence.length > 1 && evidence.some(row => !matchesEvidence(method, [row], [row], activity))) return reject("reject_pattern");
  }
  const direct = repeat && [...proofs.values()].some(span => normalize(span).includes(normalize(method)));
  const verify = (text: string, cited: string) => choiceMismatch(text, cited, method, activity, true,
    direct && sameDirection(text, method));
  // Even a real quotation can be used to justify a false claim. Preserve
  // direction and constraints independently for each supporting speaker.
  for (const row of evidence) {
    const text = row.sample.user;
    const cited = proofs.get(row) ?? quote;
    const selected = selectedOption(row.adopted ?? row.sample);
    if (selected) {
      const reason = choiceMismatch(selected, selected, method, activity, true);
      if (reason) return reject(reason);
    }
    const action = actions.get(row);
    if (action) {
      const reason = verify(action, action);
      if (reason) return reject(reason);
    } else if (temporaryChoice.test(text) && !frame?.verbatim) {
      const body = cited.replace(/[。.!！]+$/, "");
      const parts = independentStatements(text);
      const durable = parts.find(s => !temporaryChoice.test(s) && (s.includes(body) || body.includes(s)) &&
        (standingOrder.test(s) || habit.test(s) || lastingChoice.test(s) || personalPriority.test(s) ||
          activityFrame(s) && personal.test(s)));
      if (!durable || !matchesEvidence(method, [{ ...row, sample: { ...row.sample, user: durable } }], [], activity)) return reject("reject_temporary");
      // Do not let a full-message quote smuggle a choice from the exception.
      const temporary = anchors(parts.filter(s => temporaryChoice.test(s)).join(" "));
      const supported = anchors(durable);
      if ([...anchors(method)].some(w => temporary.has(w) && !supported.has(w))) return reject("reject_temporary_leak");
      const reason = choiceMismatch(durable, durable.includes(body) ? body : durable, method, activity, true);
      if (reason) return reject(reason);
      proofs.set(row, durable);
    } else if (!frame?.paired && !frame?.verbatim &&
        !(selected && continuingChoice(text) && resolvedMethod(row.adopted ?? row.sample, method))) {
      const reason = verify(text, cited);
      if (reason) return reject(reason);
    }
  }
  // A misattributed quotation or an extra instruction is not even weak
  // evidence. Storing its hash would let the next mistake corroborate it.
  // Separate conversations may give the same choice as an instruction,
  // a correction or an acceptance. Such evidence requires the per-row
  // checks above and independent sessions below, not a habit verb.
  // A locally verified pair is supported by the combined personal statement.
  // Judging one half in isolation would invert a disfavored alternative.
  const proof = evidence.map(r => frame?.paired || frame?.verbatim ? "standing" :
    choiceSupport(r, proofs.get(r) ?? quote, method, activity, kind === "pattern", citations?.get(r), basis));
  const mismatch = proof.find(p => !["standing", "weak", "task", "mixed"].includes(p));
  if (mismatch) return reject("reject_support", mismatch);
  // Model output cannot select an arbitrary profile scope or system key.
  // Unqualified global habits need explicit communication evidence.
  if (!activity && (!/语言|表达|回答|回复|沟通|反馈|称呼|用词|讲解|解释|语气|措辞|风格|长短|篇幅|详略|简洁|格式|language|tone|answer|brevity|response|verbosity|communication/i.test(dimension) ||
      !evidence.some(r => /(?:每次|所有|平时|以后|一律|通常|一直|总是|习惯|往后|更喜欢|不喜欢|喜欢|默认|always|every|prefer|usually|generally)/i.test(r.sample.user)))) return reject("reject_global");
  const identity = hash(activity + "|" + dimension);
  const slot = hash(reviewVersion + "|" + identity);
  // Ignore a shortened preposition only after the actual wording and each
  // source have passed the evidence checks. Keep the original for review.
  const guarded = withoutEmphasis(addendum && !normalize(method).includes(normalize(addendum))
    ? method + (/\p{Script=Han}/u.test(method) ? "，" : ". ") + addendum : method);
  if (ventOnly(guarded) || ambiguousChoice(guarded)) return reject("reject_vague");
  if (!valid(guarded, 160)) return reject("reject_qualifier");
  const wording = methodIdentity(guarded);
  const value = hash(wording);
  const changed = kind === "change" || !!revision;
  const prior = memory.observations.filter(p => p.slot === slot && p.at >= now - week);
  const fresh = evidence.map(row => ({slot, value, chat: row.session,
    proof: hash(fragment?.text ?? (row.sample.prior && !proof.includes("standing") ? row.sample.prior : row.sample.user)), at: now}));
  const agreed = [...prior.filter(p => p.value === value), ...fresh];
  const independent = changed ? 1 : independentCount(agreed);
  const conflict = prior.some(p => p.value !== value);
  if (kind === "pattern" && independent < 2) return reject("reject_independence");
  if (changed && !proof.includes("standing")) return reject("reject_duration");
  if (!proof.includes("standing") && evidence.every(row => taskOnly(row, method))) return reject("reject_pattern", "repeated_job");
  memory.observations = [...memory.observations.filter(p => p.slot !== slot || (!changed &&
    !fresh.some(f => f.proof === p.proof && f.chat === p.chat))), ...fresh].slice(-160);
  // A model may call a single report "observe" simply because it saw
  // only one event. An explicitly stated personal criterion or a standing
  // adoption is itself evidence, independent of the proposed kind.
  const stated = kind === "observe" && basis !== "once" && citations && evidence.length === 1 && proof.includes("standing") &&
    (personalRelation(statementAt(source.user, quote)) || continuingChoice(source.user) ||
      personalPriority.test(quote) || practiceHistory(quote) ||
      citations.get(evidence[0]!)?.cue && (basis === "habit" || basis === "criterion" || basis === "effect"));
  const weak = kind === "observe" && !stated || kind !== "pattern" && !proof.includes("standing");
  if (weak && (independent < 2 || conflict)) {
    report?.(conflict ? "observed_conflict" : kind === "observe" ? "observed_once" :
      proof.includes("task") ? "observed_task" : "observed_weak",
      situational(source.user) ? "situational" : source.prior ? (resolvedMethod(source, method) ? "adopted" :
        matchesSpan(source.user, method) ? "direct_reply" : "unresolved_reply") : activityFrame(source.user) ? "framed" :
        /我|\b(?:I|my|me)\b/i.test(source.user) ? "personal" : /[，,。;；.].+/.test(source.user) ? "multi_clause" : "plain");
    return { observed: true } as const;
  }
  const en = !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Hangul}]/u.test(method + activity);
  const fullStatement = citations && !frame && !source.prior && normalize(statementAt(source.user, quote, method)) === normalize(method);
  const statement = !activity || (fullStatement || normalize(guarded).includes(normalize(activity))) && personal.test(guarded) ?
    guarded : en ? (frame?.prefix ?? shared?.prefix ?? "For") + " " + activity + ", " + guarded :
    scopedAction(activity, guarded);
  const review = conflict || changed;
  const draft: ProgrammaticCandidate = {
    scope: activity ? classifyScenarioDomain(activity) : "global",
    key: (activity ? "routine_history_" : "response_history_") + identity,
    label: activity || dimension, meta: { dimension: activity ? activity + " · " + dimension : dimension },
    category: activity ? "workflow" : "communication",
    value: statement + (en ? "." : "。"), confidence: review ? 0.58 : independent >= 2 ? 0.78 : 0.68,
    source_session_id: "dialogue_extraction", observation_count: independent,
    excerpt: (review ? "同一场景出现新选择，请核对原有偏好" : adopted ? "本人明确选择了今后使用的步骤" : kind === "pattern" || weak
      ? "根据 " + independent + " 段独立对话推测" : "本人描述了长期做法") + " · " + dimension,
  };
  report?.("accepted");
  if (evidence.length === 1 && independent === 1) bindDraftEvidence(draft, fragment ? latest : evidence[0]!);
  const cite = Object.fromEntries(citedRows.map(row => [row.sample.id, citations?.get(row)?.q ?? quote]));
  const proposal: Proposal = {
    draft, rows: citedRows, proof: fresh, changed, legacyWording: wording,
    rule: { kind: changed ? "change" : kind === "pattern" ? "repeat" : "habit", topic: activity,
      axis: dimension, value: statement, cite },
  };
  return { observed: false, proposal } as const;
}

export function readItems(items: unknown[], batch: Observation[], rows: Observation[], memory: ReviewMemory,
    now: number, citedRows: Set<Observation>, report?: ReviewOptions["onDecision"]) {
  // Process changes in order of evidence, independent of JSON array order.
  const ordered = items.map(item => {
    const row = item as { ids?: unknown; e?: unknown } | null;
    const ids = Array.isArray(row?.e) ? row.e.map((q: { id?: unknown } | null) => q?.id) : row?.ids;
    const cited = Array.isArray(ids) ? batch.filter(r => ids.includes(r.sample.id)) : [];
    for (const member of cited) citedRows.add(member);
    return { item, at: batch.indexOf(cited.at(-1)!) };
  }).sort((a,b) => a.at - b.at);
  return ordered.map(({ item }) => interpret(item, batch, rows, memory, now, report));
}
