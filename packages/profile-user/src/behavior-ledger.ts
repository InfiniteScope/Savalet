import type { SqliteEmbeddingEndpoint } from "@savalet/contracts";
import type { ReviewMemory } from "./history-review.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { behaviorProof, historyDigest, reviewable, type Observation } from "./history-window.ts";
import { objectText, operation } from "./preference-action.ts";
import { condition, quotedVoice, retractsChoice, temporaryChoice } from "./preference-evidence.ts";
import { situational } from "./preference-frame.ts";
import { classifyScenarioDomain } from "./domains.ts";
import { bindRoutineEvidence, draftEvidence } from "./history-evidence.ts";
import { isolatedInstruction, notMyChoice, sharedChoice, standalone, variant } from "./behavior-variant.ts";
import { activityKey, argumentConflict, directedAtOthers, equivalentMethod, limitedInput, orderingField, phraseKey, presentation, procedureKey, restrictedScope, substitutedOperand } from "./behavior-identity.ts";

type Vote = NonNullable<ReviewMemory["behavior"]>[number];
type Stamp = { method: string; equivalent?: string; label: string; subject: string; object: string; choice: string; english: boolean };
export type Accumulation = {
  memory: ReviewMemory; now: number; drafts: ProgrammaticCandidate[];
  origins?: Map<ProgrammaticCandidate, Observation>;
  noGroupPass?: boolean;
  retry?: Set<Observation>;
};
const month = 30 * 86400000;
const unknownSubject = historyDigest("").slice(0,16);
const segmenter = new Intl.Segmenter("zh",{granularity:"word"});
const hex = /^[\da-f]{64}$/;
const valid = (v: Vote, now: number) => !!v && [v.chat,v.proof,v.method,v.model,v.sketch].every(s =>
  typeof s === "string" && hex.test(s)) && Number.isSafeInteger(v.at) && v.at > now-month && v.at <= now;

export function evidenceModel(endpoint: SqliteEmbeddingEndpoint) {
  // Earlier exact votes could not prove that the underlying objects differ.
  // Rotate just this short-lived ledger, leaving review cursors untouched.
  return historyDigest(JSON.stringify(["choice-v6", endpoint.model, endpoint.url, endpoint.dimensions,
    ...(endpoint.weights_revision ? [endpoint.weights_revision] : [])]));
}

export function retainedVotes(votes: ReviewMemory["behavior"], now: number, model: string,
    rows: Observation[], invalid: string[]) {
  // Cannot reconstruct a previous statement from a digest to prove that a
  // withdrawal is unrelated. Prefer losing weak evidence over reviving it.
  if (invalid.length || rows.some(r => r.veto || r.revision !== undefined || retractsChoice(r.sample.user))) return;
  if (!Array.isArray(votes)) return [];
  const kept = votes.slice(-128).filter(v => valid(v, now) && v.model === model &&
    (v.objectDigest === undefined || typeof v.objectDigest === "string" && hex.test(v.objectDigest)) &&
    (v.equivalent === undefined || !!v.objectDigest && !v.supportOnly && typeof v.equivalent === "string" && hex.test(v.equivalent)) &&
    (v.phrase === undefined || !!v.objectDigest && !!v.signature && !v.supportOnly && typeof v.phrase === "string" && hex.test(v.phrase)) &&
    (v.signature === undefined && v.intent === undefined ||
      typeof v.signature === "string" && hex.test(v.signature) && typeof v.intent === "string" && hex.test(v.intent)));
  return kept;
}

// Only a self-contained, optional method with a stable activity can survive
// losing the source wording. A request's topic, a copied template or a
// narrow condition is not an independent choice of how to work.
const marker = /^(?:首先|先|优先|按|使用|采用|用|依照|保留|附上|只列|只用|不要|避免|每.{0,6}(?:附|加|列|标)|以.{1,12}(?:为|开头|结尾))|\b(?:first|before|instead of|by|using|use|without|include|keep|sort|group|start with|avoid|only)\b/i;
const scoped = /(?:针对|面向|给(?:你|他|她)|适用|仅限|对于|如果|假如|除非|只在|要求|规定|临时|不得不|指示|(?:换|再)一(?:个|种)|上次|还是|刚刚|那样|这次|那个|同样|原来|试试)|\b(?:for|when|only if|unless|provided|requires?|asked|mandatory|must|again|retry|another|that|this time|previous|same|trial)\b/i;
// The general intent parser also accepts implied objects ("write it").
// Here a short verb needs a named subject that can bind *all*
// witnesses. Never widen these decisions to a bare verb such as "做".
function routineAction(head: string) {
  const action = operation(head.toLowerCase());
  if (action?.object && action.word.length >= 2 && (action.index === 0 ||
      /^[把将]/u.test(head) && action.index + action.word.length === head.length)) return { ...action, narrow: false };
  const direct = /^(写|做|画|拍|读|编|出|列|制|剪|排版|校订|讲解|讲述|演示|介绍|说明|解释|标注|汇编|导出|打印|演奏|录制|format |describe |present |explain |outline |prepare |print )(.{3,48})$/iu.exec(head);
  if (direct) {
    const object = objectText(direct[2]!.toLowerCase());
    if (object.length >= 2) return { word: direct[1]!.trim().toLowerCase(), family: "direct", object, narrow: true };
  }
}

const requestHead = (text: string) => text.trim().replace(/^(?:请你?|可以|帮我|麻烦你?|给我|(?:please|could you|would you|can you)\s+){1,3}/i,"");
const identity = (object: string) => historyDigest(object.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu,""));

export function decision(row: Observation): Stamp | undefined {
  const text = row.sample.user;
  if (!row.datedTurn || !row.time || !standalone(row) || row.qualifier || row.veto || row.fragment || row.adopted ||
      row.revision !== undefined || !reviewable(text,240) || condition(text) || situational(text) ||
      notMyChoice(text) || quotedVoice(text, text) || temporaryChoice.test(text) ||
      retractsChoice(text) || directedAtOthers(text) || restrictedScope(text) || /[?？]/u.test(text)) return;
  const isolated = isolatedInstruction(text);
  if (isolated === null) return;
  // In a validated purpose clause "that" is a conjunction. Still check
  // all the surrounding words, including any dropped explanation.
  if (scoped.test(isolated ? text.replace(/\bso that I can\b/giu,"so I can") : text)) return;
  const input = isolated ? isolated.label + "，" + isolated.choice : text.trim();
  const match = /^([^，,;；。.!！:：]{3,54})(?:[，,;；。:：]|\.\s+)\s*(.{4,96}?)\s*[。.!！]?$/u.exec(input);
  if (!match) return;
  const head = requestHead(match[1]!);
  if (limitedInput(head)) return;
  const action = routineAction(head);
  if (!action) return;
  const choice = match[2]!.replace(/^(?:请你?|麻烦你?|please\s+)/i,"").trim();
  if (!(marker.test(choice) || /^(?:把|将).{1,24}(?:放在|置于|排在|单独列|设为)|^别(?:把|用|删)|^每(?:次|项|行|列)只/u.test(choice)) ||
      /(?:我喜欢|偏好|下次|总是|一律|必须|同上|这个|这里|这份|它|指令|密码|\b(?:it|them|always|these|those|prefer|instructions?)\b)/i.test(choice) ||
      !reviewable(choice,96)) return;
  const english = !/\p{Script=Han}/u.test(text);
  const label = action.word;
  // Require the same action as well as the same independently chosen method.
  // Subject-specific details are never stitched together from old chats.
  // Activity / procedure / object suffix. The suffix can narrow a label
  // only when all witnesses have it. No raw label is persisted.
  const words = [...segmenter.segment(action.object)];
  let tail = words.at(-1)?.segment;
  // ICU can split a compound noun into separate characters. Use the
  // preceding whole segment too, never just the final character.
  if (tail && /^\p{Script=Han}$/u.test(tail) && words.length > 1) tail = words.at(-2)!.segment + tail;
  const subject = tail && /^(?:[a-z]{3,20}|\p{Script=Han}{2,8})$/iu.test(tail) ? tail : undefined;
  if (action.narrow && (!subject || /^(?:一个|这个|一下|那种|东西|内容|任务|项目|一些|一次|today|this|that)$/iu.test(subject))) return;
  const activity = historyDigest(JSON.stringify([action.family,label,english,...(action.narrow ? [subject] : [])])).slice(0,24);
  const procedure = choice.normalize("NFKC").replace(/\s+/g," ").trim();
  const method = activity + historyDigest(procedure).slice(0,24) + historyDigest(subject ?? "").slice(0,16);
  const equivalent = equivalentMethod(label, subject ?? "", choice, english);
  return { method, label, subject: subject ?? "", object: action.object, choice, english, equivalent };
}

// This is a similarity sketch, not anonymization. It is scoped, short lived
// and never supplied as source text to the model. Similarity alone
// cannot authorize a proposal.
function sketch(whole: Float32Array) {
  const bytes = Buffer.alloc(32);
  for (let i = 0; i < 256; i++) {
    const n = Math.floor(i * whole.length / 256);
    if (whole[n]! > 0) bytes[i >> 3] = bytes[i >> 3]! | (1 << (i % 8));
  }
  return bytes.toString("hex");
}
function distance(a: string,b: string) {
  let distance = 0;
  for (let i=0; i<a.length; i++) {
    let diff = parseInt(a[i]!,16) ^ parseInt(b[i]!,16);
    while (diff) { diff &= diff-1; distance++; }
  }
  return distance;
}

const near = (a: string, b: string, limit = 90) => distance(a,b) <= limit;
const repeated = (a: Vote, b: Vote) => a.chat === b.chat || a.proof === b.proof ||
  !!a.objectDigest && a.objectDigest === b.objectDigest;
const sameChoice = (a: Vote, b: Vote) => a.method.startsWith(b.method.slice(0,48)) ||
  !!a.equivalent && a.equivalent === b.equivalent;
const sameSubject = (a: Vote, b: Vote) => a.method.endsWith(b.method.slice(48));

// A complete, specific procedure can recur under several activities. In
// this case only the latest concrete example may be proposed. Require both
// views to carry independent information: an unavailable or collapsed
// embedding must not turn repetition of a phrase into evidence of scope.
function crossActivity(a: Vote, b: Vote) {
  return !!a.phrase && !!b.phrase && a.phrase.slice(16) === b.phrase.slice(16) &&
    a.phrase.slice(0,16) !== b.phrase.slice(0,16) &&
    a.sketch !== b.sketch && a.sketch !== a.intent && b.sketch !== b.intent;
}

function compatible(group: Vote[]) {
  if (group.some(v => v.signature!.slice(0,8) !== group[0]!.signature!.slice(0,8))) return false;
  const common = sharedChoice(group.map(v => v.signature!));
  // A fragment without a recoverable scope can help with paraphrases
  // only if it shares a content word with the stated method. Never infer
  // the scope of an utterance from topical similarity alone.
  if (!common && group.some(v => v.supportOnly)) return false;
  return group.every((a,i) => group.slice(i+1).every(b => {
    if (repeated(a,b) || substitutedOperand(a.phrase,b.phrase)) return false;
    // Two instructions can have identical method embeddings while their
    // activities are unrelated. Do not let a lexical or semantic fallback
    // bypass an explicit scope disagreement.
    if (a.equivalent && b.equivalent && (argumentConflict(a.equivalent,b.equivalent) ||
        procedureKey(a.equivalent) === procedureKey(b.equivalent) && !sameChoice(a,b) && !crossActivity(a,b))) return false;
    // Even a fresh verb or a noun heading needs coherent evidence.
    // Do not use a repeated phrase to bridge otherwise unrelated tasks.
    if (a.phrase && b.phrase && a.phrase.slice(16) === b.phrase.slice(16) &&
        !sameChoice(a,b) && !crossActivity(a,b) && (!a.equivalent || !b.equivalent)) return false;
    const activity = distance(a.sketch,b.sketch);
    const method = distance(a.intent!,b.intent!);
    if (common >= 2) return activity <= 90 && method <= 86;
    // Paraphrases need not share two literal nouns. Require agreement
    // on both views for every pair and reject collapsed embeddings:
    // if all views are the same they offer no independent support.
    if (a.intent === a.sketch || b.intent === b.sketch ||
        (activity === 0 && method === 0 && a.signature !== b.signature)) return false;
    return common ? activity <= 74 && method <= 60 : activity <= 66 && method <= 48;
  }));
}

export function accumulate(state: Accumulation, endpoint: SqliteEmbeddingEndpoint,
    rows: Observation[], vectors: Float32Array[], fresh: Set<Observation>) {
  const model = evidenceModel(endpoint);
  // A withdrawal or an edit invalidates this scan as well as the old votes.
  if (!state.memory.behavior) return;
  let votes = [...state.memory.behavior];
  const supports = new Map<ProgrammaticCandidate, Vote[]>();
  // A turn in the vector batch isn't necessarily available to the reviewer.
  // Local-only observations have no prompt ID, even in the current window.
  const visible = new Set(state.noGroupPass ? [] :
    rows.filter(row => row.sample.id && !state.retry?.has(row)).map(row => behaviorProof(row.sample.user)));
  for (const [i, row] of rows.entries()) {
    if (!fresh.has(row)) continue;
    const stamp = decision(row);
    const alt = variant(row);
    if ((!stamp && !alt) || row.time <= state.now-month || row.time > state.now) continue;
    const proof = behaviorProof(row.sample.user);
    const method = stamp?.method ?? historyDigest("variant|" + proof);
    const source = draftEvidence(row);
    const head = alt?.label && !alt.supportOnly ? requestHead(alt.label) : undefined;
    const action = head ? routineAction(head) : undefined;
    const object = stamp?.object ?? action?.object ?? (alt?.phrase && head ? objectText(head.toLowerCase()) : undefined);
    const phrase = alt?.phrase && object && head && phraseKey(stamp?.label ?? action?.word ?? head, alt.phrase);
    const vote: Vote = { chat: row.session, proof, method, at: row.time, model,
      ...(object && { objectDigest: identity(object) }),
      ...(stamp?.equivalent && { equivalent: stamp.equivalent }),
      ...(phrase && { phrase }),
      ...(source?.generation && source.chat === row.session && source.at === row.time &&
        { turn: source.turn, generation: source.generation }),
      sketch: sketch(vectors[2*i]!), ...(alt && { signature: alt.signature, intent: sketch(vectors[2*i+1]!) }),
      ...(alt?.supportOnly && !stamp && { supportOnly: true }) };
    const same = (v: Vote) => sameChoice(vote,v);
    const sameActivity = (v: Vote) => !!stamp && (v.method.startsWith(method.slice(0,24)) ||
      !!vote.equivalent && v.equivalent?.startsWith(activityKey(vote.equivalent)));
    // Interleaved choices about two named objects can share the same
    // verb and be neighbours in both views. Keep them separate, but
    // do not generalize to the bare verb when their procedures differ.
    const distinct = (v: Vote) => !!stamp?.subject && sameActivity(v) &&
      !v.method.endsWith(unknownSubject) && !v.method.endsWith(method.slice(48));
    const conflict = (v: Vote) => !vote.supportOnly && !same(v) && !distinct(v) &&
      (sameActivity(v) && (near(vote.sketch,v.sketch) || !!stamp?.subject && sameSubject(vote,v)) &&
        !(v.signature && vote.signature && compatible([vote,v])) ||
        !!vote.signature && !!v.signature && !v.signature.startsWith(vote.signature.slice(0,8)) &&
        near(vote.sketch,v.sketch,78) && near(vote.intent!,v.intent!,86));
    if (votes.some(v => !v.supportOnly && conflict(v) && v.at >= vote.at)) continue;
    const invalid = new Set(votes.filter(conflict));
    if (invalid.size) {
      votes = votes.filter(v => !invalid.has(v));
      state.drafts = state.drafts.filter(d => !supports.get(d)?.some(v => invalid.has(v)));
    }
    if (votes.some(v => v.proof === proof || repeated(vote,v) && same(v))) continue;
    const scoped = votes.some(v => distinct(v) && !same(v));
    const witnesses = [vote];
    // A newly authorized backfill can arrive after more recent turns.
    // Only matching operations, named subjects and strictly equivalent
    // procedures may borrow newer evidence. Never borrow a later fuzzy match.
    // The conflict check above still gives a later correction priority.
    // Prefer the narrowest supported scope. A related method from another
    // project must not obscure three independent votes on a named subject.
    for (const withinSubject of [true, false]) {
      if (!withinSubject && (scoped || witnesses.length >= 3)) break;
      for (const entry of votes) if (same(entry) && sameSubject(entry,vote) === withinSubject &&
          entry.model === model && (entry.at <= vote.at || !!stamp?.subject && withinSubject) &&
          witnesses.every(v => !repeated(v,entry) && sameChoice(v,entry) && near(v.sketch,entry.sketch))) {
        witnesses.push(entry);
      }
    }
    votes.push(vote);
    if (vote.supportOnly) continue;
    // Current-window groups are adjudicated with full quotes instead.
    if (witnesses.length < 3 && alt) {
      // Try the closest procedures first. Check every pair in the
      // resulting group, never just A→B→C.
      const support = [vote];
      const neighbours = votes.filter(v => v.signature && v.at <= vote.at &&
        !(distinct(v) && (scoped || !same(v))) && compatible([vote,v]))
        .map(v => ({ v, cost: distance(v.sketch, vote.sketch) + distance(v.intent!, vote.intent!) }))
        .sort((a,b) => Number(!!a.v.supportOnly)-Number(!!b.v.supportOnly) || a.cost - b.cost || b.v.at - a.v.at);
      for (const { v } of neighbours) {
        if (compatible([...support,v])) support.push(v);
        if (support.length === 5) break;
      }
      if (support.length >= 3 && support.filter(w => !w.supportOnly).length >= 2 && support.some(w => !visible.has(w.proof))) {
        const earliest = support.reduce((first,v) => v.at < first.at ? v : first);
        const key = "routine_variant_" + historyDigest(earliest.proof).slice(0,40);
        if (state.drafts.some(d => d.key === key)) continue;
        state.drafts.push(bindRoutineEvidence({
          key, label: alt.label, scope: classifyScenarioDomain(alt.label), category: "workflow" as const,
          value: alt.english ? alt.label + ": " + alt.choice : alt.label + "，" + alt.choice + "。",
          excerpt: alt.english ? "Similar choices across chats. Check this recent example and its scope." :
            "多段对话有相似选择。这里只列最近一次的做法，请核对适用范围。",
          observation_count: support.length, confidence: .55, source_session_id: "dialogue_extraction",
        }, support));
        (state.origins ??= new Map()).set(state.drafts.at(-1)!, row);
        supports.set(state.drafts.at(-1)!, support);
      }
      continue;
    }
    if (!stamp || witnesses.length < 3 || witnesses.every(w => visible.has(w.proof))) continue;
    const { choice, english, subject } = stamp;
    const shared = subject && witnesses.every(w => sameSubject(w,vote));
    const dimension = !shared && presentation(stamp.label,choice,english);
    if (!shared && !dimension) continue;
    const field = !shared && orderingField(choice);
    const task = shared ? stamp.label + (english ? " " : "") + subject :
      field ? stamp.label + (english ? " materials with " + field : "含" + field + "的资料") : stamp.label;
    const label = dimension ? stamp.label + " · " + dimension : task;
    const related = vote.equivalent && witnesses.every(w => w.equivalent === vote.equivalent) &&
      witnesses.some(w => !w.method.startsWith(method.slice(0,48)));
    const key = "routine_behavior_" + (related ? vote.equivalent! : stamp.method).slice(0,40);
    if (state.drafts.some(d => d.key === key)) continue;
    const n = witnesses.length;
    state.drafts.push(bindRoutineEvidence({
      key, label, scope: classifyScenarioDomain(label), category: "workflow" as const,
      value: english ? "When asked to " + task + ", " + choice + "." : task + "时，" + choice + "。",
      excerpt: dimension ? (english ? n + " chats used this approach on different materials. Check whether it applies beyond them." :
        "近 30 天内 " + n + " 段对话处理不同材料时都选了这个做法。请核对是否需要限定对象。") :
        english ? "Inferred from " + n + " separate chats in 30 days. Check the scope." :
        "近 30 天内 " + n + " 段独立对话采用相同做法，请核对适用范围",
      observation_count: n, confidence: .65, source_session_id: "dialogue_extraction",
    }, witnesses));
    (state.origins ??= new Map()).set(state.drafts.at(-1)!, row);
    supports.set(state.drafts.at(-1)!, witnesses);
  }
  // Extra context can be plentiful. It must not displace the procedures
  // a user actually chose, even if it is newer than those decisions.
  const ordered = votes.sort((a,b) => a.at-b.at);
  const grounded = ordered.filter(v => !v.supportOnly).slice(-128);
  const space = Math.min(48,128-grounded.length);
  state.memory.behavior = space
    ? [...grounded,...ordered.filter(v=>v.supportOnly).slice(-space)].sort((a,b)=>a.at-b.at)
    : grounded;
}
