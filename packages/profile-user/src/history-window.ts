import { createHash } from "node:crypto";
import { deviceConventions } from "./device-conventions.ts";
import { collectInterests } from "./interest-observations.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { bindDraftEvidence } from "./history-evidence.ts";
import { reviewable, shortDeclarations } from "./history-context.ts";
import { markSegments, position, segmentSnippet, type LocatedTurn } from "./history-segments.ts";
import { noteSuccessor, revisionContext } from "./history-revisions.ts";
import { anchors, historyWording, lastingChoice, methodAnchors, personalPriority, practiceHistory, productRequirement,
  quotedVoice, replacement, reportedSpeech, retractsChoice, safeHistoryText, stagedVoice, temporaryChoice, withdraws } from "./preference-evidence.ts";
export { anchors, personalPriority, practiceHistory, quotedVoice, retractsChoice, reviewable, safeHistoryText, stagedVoice };
import { estimateTokens } from "@savalet/llm-gateway";
import type { ConversationProfileSource } from "./index.ts";
import { localEnding, withheldFromReview, type WithdrawalVeto } from "./preference-withdrawal.ts";
import { hasPotentialPreferenceCue } from "./conversation-analyzer.ts";
import { matchesOption, matchesSpan } from "./preference-proof.ts";
import { fragmentDeclarations, routineStatements, statedRoutines, type FragmentDeclaration } from "./preference-statements.ts";
import { activityFrame, currentConversations, personalEffect, type ActivityFrame } from "./preference-frame.ts";

export type HistoryMode = "local" | "hybrid" | "deep";
export const historyDigest = (value: string) => createHash("sha256").update(value).digest("hex");
// Preserve already reviewed positions on an extractor upgrade. A change
// to evidence admission isolates weak observations, never re-sends old
// messages or changes the identity of an existing draft.
const cursorVersion = "spans-v4";
export const reviewVersion = "grounded-rules-v1";

export type HistorySnippet = {
  id: string; chat: string; user: string; prior?: string; reply?: string;
};
export type Observation = {
  sample: HistorySnippet; fingerprint: string; session: string; time: number; signal: boolean;
  datedTurn?: boolean;
  // Local sentence boundaries only. The wire sample and cursor keep
  // their original whitespace normalization.
  multiline?: string;
  qualifier?: string;
  veto?: WithdrawalVeto;
  // Undefined means no amendment, null means another turn superseded it.
  revision?: ActivityFrame | null;
  // Bound locally only. The wire sample still cites the real speaker and turn.
  adopted?: HistorySnippet;
  fragment?: FragmentDeclaration;
};

// Detect evidence, not occupations. A disagreement, a selection between
// alternatives or a natural first-person account can matter even if no
// canonical preference rule understands it yet.
const choice = /我(?:自己|平|一般|会|更|都|总|在|做|用|先|倾向|选|习惯|比较|的|每|一直|希望|喜欢|怕|偏|常|宁可|只|觉得|不)|我.{1,22}(?:都|最|一般|常|先|偏|用|总|更|每次|习惯)|每次|每回|一直|一贯|通常|平常|往后|往往|一律|记得|还是|照旧|改成|换成|别再|老是|总是|尽量|不如|更好|刚才|上次|保留|默认|一般会|就这样|按这个|\b(?:I|my|always|usually|normally|prefer|every time|tend to|default|rather|instead|please keep|again|each time|as usual|go-to|whenever|from now on|typically|stick with|keep doing|stop doing)\b/i;
const fact = /^(?:请问|能否|可以)?(?:什么是|谁是|为什么|怎么|怎样|如何|什么|帮我搜|查一下|介绍一下|解释一下|what |why |how |who |where |which |when |can you explain)/i;
// Accept short paragraphs, but never strip individual unsafe lines from a
// message: the omitted line could contain an exception or a refusal.
function prose(text: string) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length > 5 || lines.some(s => /^\s*(?:[>|#]|[-*] |(?:diff|import|export|const|function)\s)/i.test(s))) return "";
  return lines.join(" ").trim();
}
const reference = /这样|那个|这个|刚才|前面|一版|上面|第一|第二|前者|后者|改成|别再|太.{1,6}了|\b(?:that|this|either|former|latter|second|first|instead|too|keep|same)\b/i;
export function historyWindow(sessions: readonly ConversationProfileSource[], mode: Exclude<HistoryMode, "local">,
    reviewed?: ReadonlySet<string>, optionalSignal?: (row: Observation) => boolean,
    interests?: { now: number; drafts: ProgrammaticCandidate[]; conventions?: boolean }) {
  const rows: Observation[] = [];
  const hidden = new Set<Observation>();
  const timed = new WeakSet<Observation>();
  const chats = new Map<string, string>();
  const invalid = new Set<string>();
  let skipped = 0;
  const qualifiers = new Map<object, string>();
  const current = currentConversations(sessions, invalid, qualifiers);
  if (interests) {
    if (interests.conventions) interests.drafts.push(...deviceConventions(current.sessions));
    const local = collectInterests(sessions, current, qualifiers, true, interests.now, true);
    interests.drafts.push(...local.drafts);
    // Standalone interests have no model-side rule format. Resolve them on-device
    // in either consented mode and exclude them from subsequent model context.
    for (const turn of local.bound) turn.text = "";
  }
  for (const s of current.sessions) {
    if (s.partition_id) continue;
    const start = rows.length, located: LocatedTurn[] = [];
    // Prevent a delayed, explicitly disowned turn from resurfacing in
    // a fragment run or as the prior context of an otherwise safe reply.
    for (const t of s.turns) {
      if (withheldFromReview(t)) t.text = "";
      else if (t.role === "user") t.text = historyWording(t);
    }
    const session = historyDigest(s.session_id);
    const chat = chats.get(session) ?? "c" + (chats.size + 1);
    chats.set(session, chat);
    const fragments = fragmentDeclarations(s.turns, t =>
      current.revisions.has(t) || current.amended.has(t) || !prose(t.text), qualifiers);
    let last: Observation | undefined;
    for (const [index, turn] of s.turns.entries()) {
      if (turn.role !== "user") continue;
      const predecessor: Observation | undefined = last;
      last = undefined;
      // Keep a local position for a removed turn. Never reuse its citation
      // id for the next speaker or expose its words even as prior context.
      if (current.removed.has(turn)) {
        // A locally resolved withdrawal can lack a specific field. Keep
        // its veto local even when no part of this turn can go on the wire.
        const end = localEnding(turn);
        if (predecessor && s.turns[index - 1]?.role === "user" && reviewable(end, 320)) {
          noteSuccessor(predecessor, end, Date.parse(turn.created_at ?? "") || 0);
        }
        rows.push({ sample: { user: "", chat, id: "" }, fingerprint: "-" + rows.length,
          signal: true, session, time: Date.parse(turn.created_at ?? s.updated_at ?? "") || 0 });
        skipped++;
        continue;
      }
      const user = prose(turn.text);
      if (!reviewable(user)) { skipped++; continue; }
      const reply = s.turns[index - 1];
      const prior = s.turns[index - 2];
      if (stagedVoice(user, prior?.role === "user" ? prior.text : undefined)) { skipped++; continue; }
      const follow = reply?.role === "assistant" && !!reply.text.trim() && prior?.role === "user" &&
        !current.amended.has(prior);
      // Evidence selection should tolerate indirect self-descriptions and exceptions.
      // Keep this high-recall: the second pass validates duration and attribution.
      const habit = /(?:我|我们).{0,28}(?:必|爱|就|才|往|少|多|从|坚持|讲究|惯|习|从不|不太|每|会|总|宁|先|选)|偏好|每(?:当|逢|隔|周|天|月|年|晚)|照常|一向|逢.{1,10}就|一旦.{1,16}就|除非|通常|平日|凡是|向来|\b(?:habitual|routine|tends?|usually|often|rarely|always|every|i'm|i've|i’d|mine|except|unless|regularly|generally)\b/iu.test(user);
      const selfReport = /(?:^|[，,。；;])\s*(?:我(?!们|希望你|想请|想知道|想问|能否|想让|需要你)|对我|让我|每到|每遇|凡是|只要|非得|(?:一|每).{1,24}就)|\b(?:me|mine|works? (?:best|better))\b/i.test(user)
        && !/[?？]$/.test(user);
      const signal = habit || selfReport || lastingChoice.test(user) || retractsChoice(user) || practiceHistory(user) || personalPriority.test(user) || hasPotentialPreferenceCue(user, follow) || choice.test(user) ||
        /\b(?:prefiero|suelo|normalmente|siempre|me gusta|préfère|toujours|d'habitude|j'aime|bevorzuge|meistens|immer|lieber|prefiro|costumo|sempre)\b|才(?:看得懂|听得懂|记得住|学得会)|对我(?:来说)?(?:最|更)|更合(?:我|适)|一看.{2,16}就懂|用着顺手|更直观|更清楚|最省事|最管用/iu.test(user) ||
        /[0-9一两三四五六七八九十]+[ ]*(?:字|条|步|点|页|分钟|行|段|次|words?|steps?|lines?|bullets?|sentences?)|按照|照着|参照|按.{1,14}(?:写|出|来|做|算|看|处理|解释|拟)|\b(?:based on|in the style of|use the same|follow the)\b/i.test(user) ||
        /习惯|大多|宁愿|惯例|不爱|向来|总会|多半|次次|能不能别|最好|不要再|每逢|依然|照常|以前|从来|偏爱|改为|再也|平日|照例|一般都|宁肯|从不|惯用|(?:先|要).{1,40}(?:再|然后)|\b(?:whenever|consistently|regularly|tend|generally|habit|in future|each|keep|stop|usually|normally|rarely|never)\b|[\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Hangul}\p{Script=Hiragana}]/iu.test(user) ||
        (follow && user.length < 200 && !fact.test(user) && !/^(?:ok|好|继续|谢谢|thanks?|好的)[。.!！]*$/i.test(user));
      const sample: HistorySnippet = { id: "", chat, user };
      const fragment = fragments.get(turn);
      const endorsed = follow && continuingChoice(user);
      const refers = endorsed || reference.test(user) || selectionTerms(user).length === 1;
      if (!fragment && follow && (mode === "deep" || endorsed || signal && !fact.test(user) && (refers || !habit && user.length < 48 || /我|\b(?:i|my|same)\b/i.test(user) && prior.text.length <= 120)) && safeHistoryText(prose(prior.text), 240)) {
        sample.prior = prose(prior.text);
        // Do not forward long generated answers or source documents.
        if ((mode === "deep" || refers) && safeHistoryText(prose(reply.text), 240)) sample.reply = prose(reply.text);
      }
      const qualifier = qualifiers.get(turn);
      const revision = current.revisions.get(turn);
      // "The second one." / "Use that from now on." The selection and
      // commitment are both user evidence. Only a short acknowledgement
      // may intervene. Never splice assistant proposals into the quotation.
      const adopted = endorsed && predecessor && predecessor.sample.user === sample.prior &&
        sample.reply && /^(?:好的?|收到|明白了?|可以|没问题|ok(?:ay)?|sure|understood|got it)[。！!. ]*$/i.test(sample.reply) &&
        !selectionTerms(user).length && !denied.test(user) && selectedOption(predecessor.sample)
        ? predecessor.sample : undefined;
      const reinstated = current.withdrawn.get("\n" + s.session_id + "\n" + turn.text);
      if (qualifier && !reviewable(qualifier, 96) || revision && !reviewable(revision.activity, 64) ||
          adopted && !reviewable(adopted.user, 240)) { skipped++; continue; }
      const fingerprint = historyDigest(JSON.stringify([cursorVersion, user, sample.prior, sample.reply, qualifier, revision,
        adopted && predecessor?.fingerprint, reinstated, fragment?.parts,
        fragment && [index - fragment.start, qualifiers.get(s.turns[fragment.start + fragment.parts.length - 1]!)]]));
      last = { sample, fingerprint, session, fragment, veto: current.vetoes.get(turn),
        signal: !!fragment || signal || endorsed || revision !== undefined ||
          (!fact.test(user) && (!!activityFrame(user) || personalEffect(user))), qualifier, revision, adopted,
        time: Date.parse(turn.created_at ?? s.updated_at ?? "") || 0 };
      if (/\n/.test(turn.text) && !fragment && !qualifier && revision === undefined &&
          routineStatements(turn.text, statedRoutines(turn.text))) {
        last.multiline = turn.text.trim().replace(/\r?\n/g, "；");
      }
      if (predecessor && reply?.role === "user") {
        noteSuccessor(predecessor, last, last.time);
        // A short amendment can have no first-person or frequency cue.
        // Include only a fresh, directly adjacent follow-up, never an
        // assistant answer or a new reason to resend an already read chat.
        if (mode === "hybrid" && !last.signal && predecessor.signal && !reviewed?.has(predecessor.fingerprint) &&
            !fragment && !qualifier && revisionContext(user, predecessor.sample.user)) last.signal = true;
      }
      const time = Date.parse(turn.created_at ?? "") || 0;
      if (time) { timed.add(last); last.datedTurn = true; }
      located.push({ row: last, index, time });
      rows.push(bindDraftEvidence(last, turn));
    }
    // Keep every citation separate and bind the cursor to its complete declaration.
    const tail = located.at(-1);
    const finalUser = tail && tail.index === s.turns.findLastIndex(t => t.role === "user") ? tail.row : undefined;
    for (const { members, fragment } of shortDeclarations(rows.slice(start), timed, reviewed, finalUser)) {
      if (!reviewable(fragment.text, 160)) continue;
      for (const [offset, row] of members.entries()) {
        row.fingerprint = historyDigest(JSON.stringify([row.fingerprint, "qualified", fragment.parts, offset]));
        row.fragment = fragment;
        row.signal = true;
      }
    }
    markSegments(s, located, reviewed, hidden);
  }
  rows.sort((a, b) => a.time - b.time);
  // If the speaker reinstates exactly the same choice after a withdrawal,
  // keep the new position. Copies in two chats still count only once.
  const latest = new Map(rows.filter(row => !hidden.has(row)).map(row => [row.fingerprint, row]));
  const unique = rows.filter(row => !hidden.has(row) && (position(row) || latest.get(row.fingerprint) === row));
  // Repeated concrete choices may have no "I prefer" phrases. Require
  // independent sessions and multiple overlapping content words.
  if (mode === "hybrid") {
    // Separately worded procedures may share only the object. Require
    // a procedural cue in both chats before lowering the overlap threshold.
    // This adds no surrounding turns to a previously unselected request.
    const procedure = /(?:优先|先[^，,]{2,28}再|放在|排在|别用|不要|只给|等我|一次一|逐[个条项题]|按.{2,18}(?:排|列|分|整|标|算|做)|从.{1,10}到.{1,10}(?:排|列))|\b(?:sort|rank|group|order|list|one at a time|wait for|before|instead|put|give me|avoid|only|at most|at least|first|then)\b/i;
    const shared = new Map<string, Observation>();
    const index = new Map<string, Observation[]>();
    for (const row of unique) {
      if (position(row) || fact.test(row.sample.user) || /[?？]$/.test(row.sample.user)) continue;
      const hints = procedure.test(row.sample.user) && row.sample.user.length <= 300 && !row.sample.prior &&
        !row.fragment && !row.qualifier && !row.revision && !row.veto && !row.adopted && !temporaryChoice.test(row.sample.user) &&
        !productRequirement(row.sample.user) && !quotedVoice(row.sample.user, row.sample.user) && !retractsChoice(row.sample.user);
      const hits = new Map<Observation, number>();
      for (const word of anchors(row.sample.user)) {
        if (hints && !/^(?:帮我|请帮|给我|麻烦|不要|优先|再给|请用|这个|please|help|first|then|with|only|give|that|from)$/i.test(word)) {
          const earlier = shared.get(word);
          if (earlier && earlier.session !== row.session) earlier.signal = row.signal = true;
          shared.set(word, row);
        }
        const bucket = index.get(word) ?? [];
        for (const prev of bucket) {
          if (prev.session === row.session) continue;
          const count = (hits.get(prev) ?? 0) + 1;
          if (count >= 3) prev.signal = row.signal = true;
          hits.set(prev, count);
        }
        index.set(word, [...bucket.slice(-7), row]);
      }
    }
  }
  let ordinal = 0;
  const selected = unique.filter(row => {
    if (mode === "hybrid" && !row.signal && !optionalSignal?.(row)) return false;
    row.sample.id = "m" + (++ordinal);
    return !!row.sample.user;
  });
  const blocked = new Set([...invalid].map(historyDigest));
  for (const row of selected) if (retractsChoice(row.sample.user)) blocked.add(row.session);
  // Preserve independent, still-visible proof in the same chat. A changed
  // statement, an attached qualifier or an omitted turn must be rechecked.
  const unchanged = new Set<string>();
  for (const row of selected) {
    if (blocked.has(row.session) && !row.sample.prior && !row.fragment && !row.qualifier && row.revision === undefined &&
        !retractsChoice(row.sample.user)) unchanged.add(row.session + proofDigest(row.sample.user));
  }
  const retains = (entry: {chat: string; proof: string}) =>
    !blocked.has(entry.chat) || unchanged.has(entry.chat + entry.proof);
  // Additional hybrid observations have no message IDs. They may only be
  // considered by the explicitly enabled local vector pass, never by a
  // generation batch, its citations, or the generation cursor.
  const localOnly = optionalSignal && mode === "hybrid"
    ? unique.filter(row => !row.sample.id && row.datedTurn && !blocked.has(row.session))
    : [];
  return { rows: selected, localOnly, skipped, eligible: unique.filter(r => r.sample.user).length, invalidated: [...blocked], retains };
}

export const behaviorProof = (text: string) =>
  historyDigest(text.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]/gu, ""));
export const proofDigest = (text: string) => behaviorProof(text).slice(0, 20);

// Resolve *one* explicit selection of an ordered, labelled alternative.
// No match on a missing, ambiguous, negated or malformed ordinal. In
// particular, "not the second" is not an endorsement of the first.
const denied = /[?？]|(?:不要|不选|不对|并不|没用|不合适|不接受|没看懂|不同意|不喜欢|算了|先别|别用)|\b(?:no|not|never|wrong|don['’]t|didn['’]t|avoid|dislike|reject)\b/i;
const selection = /第[一二三四五1-5](?:个|种|项|款|套|版|条)|[前后](?:者|一(?:个|种|项|款|套|版|条))|(?:方案|选项|版本|选择?|采用|按|用)\s*[A-E](?![a-z])|\b(?:option|version|choice|pick|choose)\s+[A-E1-5]\b|\b(?:the )?(?:first|second|third|fourth|fifth|former|latter)(?: (?:one|option|version|choice))?\b|(?:^|[，, ])(?:[A-E])(?=[，,。.!！ ]|$)/gi;
function selectionTerms(user: string) {
  return [...user.matchAll(selection)].map(m => m[0]!.trim().replace(/([前后])一./, "$1者"))
    .filter(s => !/^[a-e]$/.test(s) && !/^(?:first|second|third|fourth|fifth)$/i.test(s));
}
const label = /(?:第([一二三四五1-5])(?:个|种|项|款|套|版|条)(?:是|为)?|(?:^|[，,；;。.!? ]+)([1-5A-E])[.、):：]|(?:方案|选项|版本|\boption |\bversion )\s*([A-E1-5])(?:是|为| is)?|\b(?:the )?(first|second|third|fourth|fifth)(?: (?:one|option|version))? (?:is|was))[\s:：]*/gi;
function selectionIndex(s: string, length: number) {
  const token = s.toLowerCase().match(/[一二三四五1-5]|first|second|third|fourth|fifth|前者|后者|former|latter|[a-e]$/)?.[0] ?? "";
  if (/前者|former/.test(token)) return length === 2 ? 1 : -1;
  if (/后者|latter/.test(token)) return length === 2 ? 2 : -1;
  return Math.max("〇一二三四五".indexOf(token), Number(token) || -1, " abcde".indexOf(token),
    ["", "first", "second", "third", "fourth", "fifth"].indexOf(token));
}

export function selectedOption({ user, prior, reply }: HistorySnippet) {
  if (!prior || denied.test(user)) return;
  const references = selectionTerms(user);
  if (references.length !== 1) return;
  for (const source of [reply, prior]) {
    if (!source) continue;
    const markers = [...source.matchAll(label)];
    if (markers.length < 2) continue;
    if (markers.some((m, i) => selectionIndex(m.slice(1).find(Boolean)!, markers.length) !== i + 1)) return;
    const index = selectionIndex(references[0]!, markers.length) - 1;
    const marker = markers[index];
    if (marker) return source.slice(marker.index + marker[0].length, markers[index + 1]?.index).trim();
    return;
  }
}

// The speaker can put a standing commitment after the choice. It must
// refer to that action, not merely announce a plan for a different job.
export function continuingChoice(text: string) {
  if (temporaryChoice.test(text) || productRequirement(text) || reportedSpeech(text) || /[?？]|可能|也许|或许|暂且|不确定|\b(?:might|maybe|perhaps)\b/i.test(text)) return false;
  const intent = /(?:从今|从现在|今后|以后|往后|下次起|每(?:次|回)|一直|照例|一律|固定|默认|老规矩)|\b(?:from now on|going forward|in (?:the )?future|every time|always|by default|make .{0,14} (?:a habit|the rule|my default))\b/i;
  const backward = /(?:这样|那样|这么|那么|如此|这种|这个|这套|那套|这一|那一|这顺序|这种顺序|个办法|按此|照着|沿用|照办|照做|不变|照旧)|\b(?:it|this|that|the same|like (?:that|this)|that way|keep doing|stick with)\b/i;
  return text.split(/[。；;！!]|\.(?=\s|$)/).some(s => intent.test(s) && (backward.test(s) || selectionTerms(s).length === 1));
}

// A reply contributes only an unambiguous option or a short explicitly
// endorsed method. Thanks, an acknowledgement or a positive adjective
// alone do not bind assistant text to a choice.
export function resolvedMethod(sample: HistorySnippet, method: string, repeated = false) {
  const { user, prior, reply } = sample;
  if (!prior || denied.test(user) || temporaryChoice.test(user) || productRequirement(user) || reportedSpeech(user)) return;
  const option = selectedOption(sample);
  const adopts = /采用|照着|就(?:按|用|照|要|选|这样|这么)|都(?:按|用|照|选)|保留|用这个|选第|选[择用]?|更(?:合适|好懂|清楚)|合我|顺手|正是|才(?:听懂|看懂|明白|懂)|清楚多了|管用|有效|对我有用|我(?:更|特别|就)?喜欢|\b(?:choose|pick|prefer|stick with|go with|use (?:it|that|this|the)|keep (?:it|that|this|the)|works? for me|easier to follow|that helps me|I like|I can follow)\b/i.test(user);
  // An unqualified answer to a labelled choice can corroborate a
  // separate selection. A lone ordinal cannot establish a standing rule.
  const answer = repeated && option && /^[\s。.!！]*$/.test(user.replace(selection, ""));
  if (!answer && !adopts && !continuingChoice(user)) return;
  if (option) return matchesOption(option, method) ? option : undefined;
  if (!reference.test(user) && !continuingChoice(user)) return;
  const unambiguous = (s: string) => s.length <= 160 && !productRequirement(s) && !temporaryChoice.test(s) &&
    !reportedSpeech(s) && !/(?:第一|第二|或者|还是|方案[一二AB]|[？?])|\b(?:or|either|option|firstly|secondly)\b/i.test(s) &&
    [...s.matchAll(label)].length < 2;
  if (reply && !unambiguous(reply)) return;
  if (reply && matchesSpan(reply, method)) return reply;
  if (unambiguous(prior) && matchesSpan(prior, method)) return prior;
}

export function matchesEvidence(method: string, evidence: Observation[], all: Observation[], activity = "", repeated = false) {
  if (evidence.some(row => row.revision === null)) return false;
  const texts = evidence.map(r => r.sample.user);
  const context = evidence.map(r => resolvedMethod(r.adopted ?? r.sample, method, repeated)).filter(Boolean).join(" ");
  const words = methodAnchors(method);
  const source = texts.join(" ");
  const shared = (s: string) => [...methodAnchors(s)].some(w => words.has(w));
  if (!shared(source) && !matchesSpan(source, method) && !matchesSpan(context, method)) return false;
  for (const row of evidence) {
    const source = row.adopted ?? row.sample;
    if (selectedOption(source) && !resolvedMethod(source, method, repeated)) return false;
  }
  const negation = /不要|不再|不用|不想|不喜欢|不使用|避免|拒绝|禁止|别用|\b(?:not|never|avoid|without|instead of|don't|no longer)\b/i;
  if (negation.test(method) && !negation.test(source + " " + context) &&
      !/不要|别|不|没|只|尽量|除|排除|讨厌|反感|\b(?:no|only|rather|stop|skip|prefer|instead|avoid|dislike|hate|rarely)\b/i.test(source)) return false;
  const last = evidence.at(-1)!;
  // An omitted retraction is a veto even when the model cites a valid old
  // excerpt. Never let a short "scratch that" suppress another chat.
  return !all.some(r => {
    if (!retractsChoice(r.sample.user) || (r.time && last.time && r.time < last.time)) return false;
    if (r === last) return !replacement.test(r.sample.user) || !/(?:改(?:成|用|为)|换成|换用|取代|instead|now prefer|switched to)/i.test(r.sample.user);
    if (r.time === last.time && Number(r.sample.id.slice(1)) < Number(last.sample.id.slice(1))) return false;
    return withdraws(r.sample.user, activity, method);
  });
}

// This is the complete wire projection. A session digest, timestamp,
// local receipt, or a discarded prior cannot appear in a model request.
export function reviewSnippet(row: Observation) {
  const {id,chat,user} = row.sample;
  const sample = row.adopted ?? row.sample;
  const prior = reviewable(sample.prior,240) ? sample.prior : undefined;
  const points = /刚才|这样|这个|那个|这套|这种|上面|第二|一个|那样|前者|后者|沿用|就按|就是|听懂|合适|顺手|以后|今后|\b(?:that|this|the same|it|option|former|latter|instead|like|use|keep)\b/i.test(user);
  const selected = selectedOption(sample);
  const reply = prior && (selected || points) && reviewable(sample.reply,240) ? sample.reply : undefined;
  return { id,chat,user,prior,reply,selection:row.adopted?.user,limits:row.qualifier,
    activity:row.revision?.activity, fragment:row.fragment ? true : undefined };
}

// Pull in related earlier observations, including prior withdrawals. History
// keys and full conversation IDs never leave the device. An old observation
// alone cannot count as new evidence.
// Do not scatter short properties across routine batches. Each window
// fits the normal token budget. Older lines give context to new evidence
// only and never become a new observation on their own.
export function reviewBatches(rows: Observation[], seen: ReadonlySet<string>, limit: number) {
  const regular = rows.filter(r => !position(r));
  if (regular.length === rows.length) return ordinaryBatches(rows, seen, limit);
  const batches = ordinaryBatches(regular, seen, limit).batches;
  const segments = new Set(rows.flatMap(r => position(r)?.segment ?? []));
  const cost = (r: Observation) => estimateTokens(JSON.stringify(segmentSnippet(r))) + 8;
  const windows: Observation[][] = [];
  for (const { rows: chain } of segments) {
    let cursor = 0;
    while (cursor < chain.length) {
      while (cursor < chain.length && seen.has(chain[cursor]!.fingerprint)) cursor++;
      if (cursor === chain.length) break;
      const first = cursor, section = position(chain[first]!)!.section;
      const group = chain.slice(Math.max(0, first - 8), first)
        .filter(r => position(r)!.section === section && seen.has(r.fingerprint));
      let units = group.reduce((n, r) => n + cost(r), 0);
      while (cursor < chain.length && group.length < 34) {
        const row = chain[cursor]!;
        if (cursor > first && units + cost(row) > 4400) break;
        units += cost(row);
        group.push(row);
        cursor++;
      }
      const previous = windows.at(-1);
      if (previous && !previous.some(r => r.session === chain[0]!.session) && previous.length + group.length <= 36 &&
          previous.reduce((n, r) => n + cost(r), 0) + units <= 4550) previous.push(...group);
      else windows.push(group);
    }
  }
  const at = new Map(rows.map((r, i) => [r, i]));
  const index = (b: Observation[]) => Math.min(...b.filter(r => !seen.has(r.fingerprint)).map(r => at.get(r)!));
  const ordered = [...batches, ...windows].sort((a, b) => index(a) - index(b)).slice(0, limit);
  const fresh = rows.filter(r => !seen.has(r.fingerprint)).length;
  const planned = new Set(ordered.flat().filter(r => !seen.has(r.fingerprint)));
  return { batches: ordered, pending: fresh - planned.size, fresh };
}

function ordinaryBatches(rows: Observation[], seen: ReadonlySet<string>, limit: number) {
  const fresh = rows.filter(r => !seen.has(r.fingerprint));
  const remaining = new Set(fresh);
  const batches: Observation[][] = [];
  const tokenCounts = new Map<Observation, number>();
  const fragments = new Map<FragmentDeclaration, Observation[]>();
  const labels = new Map<Observation, Set<string>>();
  const revisited = new Set<string>();
  for (const row of rows) {
    tokenCounts.set(row, estimateTokens(JSON.stringify(reviewSnippet(row))) + 10);
    labels.set(row, anchors(row.sample.user + " " + (row.sample.prior ?? "")));
    if (row.fragment) {
      const group = fragments.get(row.fragment) ?? [];
      group.push(row);
      fragments.set(row.fragment, group);
    }
  }
  while (remaining.size && batches.length < limit) {
    const seed = remaining.values().next().value!;
    const picked: Observation[] = [];
    let tokens = 0;
    const add = (row: Observation) => {
      if (picked.includes(row)) return;
      const group = row.fragment ? fragments.get(row.fragment)! : [row];
      const cost = group.reduce((sum, item) => sum + tokenCounts.get(item)!, 0);
      if (tokens + cost > 5000 || picked.length + group.length > 20) return;
      picked.push(...group);
      for (const part of group) remaining.delete(part);
      tokens += cost;
    };
    add(seed);
    const cohort = rows.filter(r => r.session === seed.session && remaining.has(r));
    if (cohort.length && [seed, ...cohort].some(r => revisionContext(r.sample.user))) {
      for (const row of cohort.slice(0, 7)) add(row);
    }
    const keys = labels.get(seed)!;
    // Prefer independent corroboration to repeated context from the same chat.
    // An already reviewed message may provide missing context once per pass.
    const nearby = rows.slice(-256).map(row => {
      const words = labels.get(row)!;
      let common = 0;
      for (const w of keys) if (words.has(w)) common++;
      const overlap = common / Math.max(1, Math.min(words.size, keys.size));
      const correction = retractsChoice(row.sample.user) && (common > 0 || row.session === seed.session);
      const historical = seen.has(row.fingerprint);
      const related = correction || (common >= 2 && overlap >= 0.45);
      const score = overlap + Number(correction) + (row.session !== seed.session && common >= 2 ? 0.12 : 0);
      return { row, score: historical && (!related || revisited.has(row.fingerprint)) ? 0 : score };
    }).filter(r => r.score >= 0.22 && (remaining.has(r.row) || seen.has(r.row.fingerprint)))
      .sort((a,b) => b.score - a.score);
    let prior = 0;
    for (const hit of nearby.slice(0, 5)) {
      if (seen.has(hit.row.fingerprint)) {
        if (prior >= 2) continue;
        prior++;
        revisited.add(hit.row.fingerprint);
      }
      add(hit.row);
    }
    for (const row of remaining) {
      if (picked.length >= 20) break;
      add(row);
    }
    batches.push(picked.sort((a, b) => a.time - b.time || Number(a.sample.id.slice(1)) - Number(b.sample.id.slice(1))));
  }
  return { batches, pending: remaining.size, fresh: fresh.length };
}
