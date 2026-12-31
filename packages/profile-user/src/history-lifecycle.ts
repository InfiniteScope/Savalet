import type { UserProfileEntry } from "@savalet/contracts";
import type { ConversationProfileSource, UpsertProfileInput } from "./index.ts";
import { chatDigest, digest, draftEvidence } from "./history-evidence.ts";
import { productRequirement, safeLocalTurn, temporaryChoice } from "./preference-evidence.ts";
import { replacementValue } from "./history-replacement.ts";
import { localOnly, roleOther } from "./fragment-signals.ts";
import { withdrawalIntent } from "./preference-withdrawal.ts";

// A generated slot, an MCP key or an unsigned assistant reply cannot
// independently establish a change of mind. Bind to a source user turn,
// then verify it against the reader's authorized slice again at ingestion.
type Choice = { topic: string; field: string; value: string };
type Source = { chat: string; turn: string; generation?: string };
type Witness = Choice & Source & { at: number };
const bound = new WeakMap<object, Witness>();
const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const forms = (s: string) => {
  const term = fold(s);
  // Ignore grammatical wrappers, never names, numbers or qualifiers.
  const short = term.replace(/(?:的?(?:偏好|选择|习惯|设定|设置)|\s+(?:preferences?|choice|settings?))$/i, "").trim();
  return short.length >= 2 && short !== term ? [term, short] : [term];
};
function includes(text: string, term: string) {
  if (!term) return false;
  // Avoid matching "art" inside "cartography".
  for (let pos = text.indexOf(term); pos >= 0; pos = text.indexOf(term, pos + 1)) {
    if (!(/[a-z0-9]/.test(text[pos - 1] ?? "") && /^[a-z0-9]/.test(term)) &&
        !(/[a-z0-9]/.test(text[pos + term.length] ?? "") && /[a-z0-9]$/.test(term))) return true;
  }
  return false;
}

export function bindHistoryChoice<T extends object>(item: T, choice: Choice, turn: object): T {
  const proof = draftEvidence(turn);
  if (proof && choice.topic && choice.field && choice.value) {
    bound.set(item, { topic: choice.topic, field: choice.field, value: choice.value, ...proof });
  }
  return item;
}

// Private sidecar inside the same revision as the profile. Preserve a
// high-water mark, never the original text or session identifier. The
// content proof survives ordinary approval but not an owner edit or pin.
type Anchor = { id: string; proof: string };
export type HistoryState = { slot: string; at: number; source?: Source; pending?: string; live?: Anchor; held?: Anchor };
const anchor = (e: UserProfileEntry): Anchor => ({
  id: e.entry_id, proof: digest([e.user_id, e.scope, e.key.replace(/_evolve_history$/, ""), e.category,
    e.label, e.value, e.evidence.source_session_id, e.evidence.excerpt, e.created_at,
    Object.entries(e.meta ?? {}).sort(([a], [b]) => a.localeCompare(b))]),
});
const slot = (owner: string, source: string, scope: string, topic: string, field: string) =>
  digest([owner, source, scope, fold(topic), fold(field)]);

export function historyStates(raw: unknown, entries: readonly UserProfileEntry[]): HistoryState[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const byId = new Map(entries.map(e => [e.entry_id, e]));
  function find(a?: Anchor) {
    const e = a && byId.get(a.id);
    return e && e.origin === "inferred" && !e.pinned && e.status !== "rejected" &&
      a.proof === anchor(e).proof ? e : undefined;
  }
  return raw.flatMap(r => {
    if (!r || typeof r.slot !== "string" || !/^[a-f0-9]{64}$/.test(r.slot) || !Number.isSafeInteger(r.at) || r.at <= 0) return [];
    const previous = find(r.held);
    const current = previous?.status === "active" ? previous : find(r.live);
    const { chat, turn, generation } = r.source ?? {};
    const hash = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
    const source = hash(chat) && hash(turn) ? { chat, turn, ...(hash(generation) && { generation }) } : undefined;
    return [{ slot: r.slot, at: r.at, ...((current || previous) && source && { source }), ...(current && { live: anchor(current) }),
      ...(!current && typeof r.pending === "string" && /^[a-f0-9]{64}$/.test(r.pending) && { pending: r.pending }),
      ...(previous?.status === "draft" && { held: anchor(previous) }) }];
  });
}

export function heldHistoryIds(states: readonly HistoryState[]) {
  return new Set(states.flatMap(s => s.held ? [s.held.id] : []));
}

// An owner can decide either half of a suspended pair first. Reinstating
// the previous choice cancels only its untouched replacement. Dismissing
// or deleting that choice leaves the replacement independently reviewable.
export function resolveHistoryReviews(states: readonly HistoryState[], entries: UserProfileEntry[]) {
  const pairs = states.filter(state => state.held && state.live);
  if (!pairs.length) return entries;
  const byId = new Map(entries.map(e => [e.entry_id, e]));
  const changed = new Map<string, UserProfileEntry | null>();
  for (const pair of pairs) {
    const previous = byId.get(pair.held!.id);
    const next = byId.get(pair.live!.id);
    if (!next || next.status !== "draft" || next.pinned || next.origin !== "inferred" ||
        next.supersedes_entry_id !== pair.held!.id || pair.live!.proof !== anchor(next).proof) continue;
    if (previous?.status === "active") changed.set(next.entry_id, null);
    if (!previous || previous.status === "rejected") {
      const detached = { ...next };
      delete detached.supersedes_entry_id;
      changed.set(next.entry_id, detached);
    }
  }
  return changed.size ? entries.flatMap(e => changed.has(e.entry_id) ? changed.get(e.entry_id) ?? [] : e) : entries;
}

function oldValue(e: UserProfileEntry) {
  const value = fold(e.value);
  const prefix = fold(e.label ?? "") + ":";
  if (value.startsWith(prefix)) return value.slice(prefix.length).trim();
  const field = e.label?.split(" · ")[1];
  if (field && e.key.startsWith("routine_choice_")) {
    const pos = value.indexOf(fold(field));
    if (pos >= 0) return value.slice(pos + field.length).replace(/^(?:偏好|偏爱|喜欢|习惯于?|常用)/, "").replace(/[。.]+$/u, "");
  }
  return "";
}

type Event = Source & {
  raw: string; at: number; previous: string | null; change: boolean;
  subject: string; words: string[]; pointer: boolean; nearby: boolean;
};
const revoke = /撤回|撤销|撤掉|撤了|作废|收回|划掉|去掉|删掉|删除|删了|取消|忘掉|忘记|忘了|没(?:有)?(?:什么)?(?:固定|特别偏好|特定偏好|偏好)|不再(?:有|是)?(?:固定|偏好|喜欢|默认|习惯|用|使用|要|选)|不(?:固定|作数|算数|设默认)|\b(?:scratch that|retract|withdraw|cancel|forget|no longer (?:have|prefer))\b/i;
const revise = /改(?:用|成|为|选|回)|换(?:用|成|为)|更正(?:为|成)?|(?:现在|以后|往后|今后|从现在起)(?:我|都|要|更|只|会|优先)*(?:喜欢|偏好|选用|选)|\b(?:switch(?:ed)? to|change[ds]? (?:it )?to|now prefer|instead of|from now on)\b/i;
const explicit = /默认|偏好|习惯|惯例|之前|上次|以前|先前|刚才|原来|上回|曾经|从今|以后|今后|现在|往后|一律|不再|不固定|没(?:有)?固定|这(?:个|条|项)|[上前那这]一?[条句项]|撤销|撤回|收回|作废|忘掉|忘记|忘了|撤掉|更正|\b(?:preferences?|defaults?|habit|previous|earlier|old|that|withdraw|forget|retract|no longer|now)\b/i;
const immediate = /刚(?:才|刚)|刚(?:说|提|选|定)|[上前]面|[上前那这]一?[条句项]|这[个种]偏好|\b(?:that|this|last|previous|just mentioned)\b/i;
const reconsider = /(?:改(?:变)?主意|想了想|重新想|想好|想清楚|说错|改口|还是(?:改|换)|\b(?:changed my mind|on second thought|actually|i meant)\b)/i;
const qualifier = /(?:打个比方|举例|比如|例子|据说|转告|听说|忘了(?:哪|什么)|我忘(?:了|记)|好像|似乎|也许|不确定|试试|还没|保持原样|不变|照旧|没(?:有)?(?:想|要)?(?:改|换|撤)|(?:别|不想|不要|不用|无需|并非|并未|不会|不必|别再)(?:再|去|给我|把.{1,28})?(?:改|换|忘|取消|撤|收回|删|去掉|作废)|能否|难道|是否|怎么|如何)|\b(?:example|perhaps|intend|plan to|consider|unchanged|keep|without|might|trial)\b/i;
// Segment the grammatical object, never the replacement. Keeping all
// substantive terms lets an attribute name or a reordered subject resolve
// uniquely, without approximate similarity becoming permission to mutate.
let segmenter: Intl.Segmenter | undefined;
function subjectOf(text: string) {
  let prefix = fold(text).split(revise)[0]!;
  const firstAction = prefix.search(revoke);
  if (firstAction >= 0) prefix = prefix.slice(0, firstAction) + prefix.slice(firstAction).split(/[,;。!]/u)[0]!;
  const subject = prefix.replace(new RegExp(revoke, "giu"), " ")
    .replace(/^(?:(?:算了|等等|等一下|稍等|不好意思|对了|其实|抱歉|我?(?:又|现在)?改(?:变)?主意了?)[，,\s]*)+/u, "")
    .replace(/(?:请你?|麻烦你?|帮我|我自己|本人|把|将|关于|有关|上次|上回|之前|先前|以前|原来|刚才|刚刚|原先|最初|过去|上面|前面|此前|现在|从今(?:以后)?|以后|今后|往后|说过|提过|(?:[前上这那]一?[次回个条项句种])|定下|说的|选的|设置的|写的|习惯|规则|约定|要求|设置|选择|默认|偏好|惯例|做法|记录|固定|已经|不再|统一|一律|还是|(?:那|这)件事|这方面|这方面的|那方面|[我的吧了啦呀啊哈都])/gu, " ")
    .replace(/\b(?:i|my|the|a|an|for|when|please|during|on|in|about|of|that|this|it|last|previous|earlier|old|prior|rules?|choices?|defaults?|preferences?|habits?|statements?|settings?|one)\b/gu, " ")
    .replace(/[\p{P}\s]+/gu, " ").trim();
  const splitter = segmenter ??= new Intl.Segmenter("zh", { granularity: "word" });
  const words = [...splitter.segment(subject)].filter(w => w.isWordLike).map(w => w.segment);
  return { subject, words };
}

function interpret(raw: string, at: number, source: Source, previous: string | null): Event | undefined {
  const change = revise.test(raw) || (reconsider.test(raw) &&
    /(?:从今|从此|以后|今后|往后|现在|还是).{0,10}(?:就|用|选|改|换|只|要|默认)|\b(?:prefer|instead|always)\b/i.test(raw));
  if (raw.length > 500 || (!revoke.test(raw) && !change) ||
      temporaryChoice.test(raw) || localOnly.test(raw) || roleOther.test(raw) || qualifier.test(raw) ||
      !withdrawalIntent(raw.replace(/(?:请你|麻烦你|你帮我)/gu, "请")) || productRequirement(raw) || !safeLocalTurn(raw)) return;
  const { subject, words } = subjectOf(raw);
  const pointer = !subject && (revoke.test(raw) || revise.test(raw));
  const nearby = immediate.test(raw) || reconsider.test(raw);
  if (!pointer && !explicit.test(raw) && !nearby) return;
  return { ...source, previous, at, raw, subject, words, pointer, nearby, change };
}

type Referent = Choice & { at: number; source?: Source; original?: string };
function adjacent(change: Event, ref: Referent) {
  const proof = ref.source;
  return !!proof && change.chat === proof.chat && change.generation === proof.generation &&
    (change.previous === proof.turn ||
      change.previous === null && !!proof.generation && change.at - ref.at <= 15 * 60_000);
}
function addresses(change: Event, ref: Referent, original = false) {
  if (change.pointer) return adjacent(change, ref);
  const { subject, words } = change;
  if (subject.replace(/\s+/gu, "").length < 2 || !words.length) return false;
  const labels = [...forms(ref.topic), ...forms(ref.field)].filter(s => s.length >= 2);
  const value = fold(ref.value);
  const parts = [...labels, value];
  const phrase = subject.replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "");
  if (parts.some(s => includes(s, phrase))) return true;
  const named = labels.some(s => includes(phrase, s));
  if (named && (labels.some(s => forms(ref.field).includes(s) && includes(phrase, s)) &&
      forms(ref.topic).some(s => includes(phrase, s)) || value.length >= 2 && includes(phrase, value))) return true;
  if (words.length < 2 || !words.some(w => w.length >= 2)) return false;
  const attested = original && ref.original ? [...parts, ref.original] : parts;
  return words.some(w => w.length >= 2 && parts.some(s => includes(s, w))) &&
    words.every(word => attested.some(s => includes(s, word)));
}

type Approval = (scope: string, action?: "withdraw_local_suggestion" | "local_suggestion") => boolean;
function proofOf(w: Source): Source {
  return { turn: w.turn, chat: w.chat, ...(w.generation && { generation: w.generation }) };
}

export function historyLifecycle(source: string, sessions: readonly ConversationProfileSource[], authorize: Approval) {
  const started = Date.now();
  const events: Event[] = [];
  const turns = new Map<string, string>();
  const witnesses = new Map<UpsertProfileInput, Witness>();
  for (const session of sessions) {
    if (!session.session_id || session.partition_id) continue;
    const chat = chatDigest(session.session_id);
    const generation = session.history_identity;
    let previous: string | null = null;
    for (const t of session.turns) {
      // A brief acknowledgement may intervene. A question, long reply,
      // redacted message or undated user turn is a hard reference boundary.
      if (t.role !== "user") {
        if (!t.text || t.text.length > 150 || /[?？]/u.test(t.text) || !safeLocalTurn(t.text)) previous = "";
        continue;
      }
      const at = Date.parse(t.created_at ?? "");
      if (!(at > 0) || at > started + 300_000 || !t.text || t.text.length > 4000) {
        previous = "";
        continue;
      }
      const turn = digest([chat, generation, at, t.text]);
      turns.set(turn, t.text);
      const change = interpret(t.text, at, { chat, generation, turn }, previous);
      if (change) events.push(change);
      previous = turn;
    }
  }
  events.sort((a, b) => b.at - a.at);
  return Object.freeze({
    hasEvents: events.length > 0,
    bound: (item: object) => bound.has(item),
    proof(input: UpsertProfileInput) {
      const witness = witnesses.get(input);
      return witness && { ...proofOf(witness), at: witness.at };
    },
    track(input: UpsertProfileInput, item: object) {
      const choice = bound.get(item);
      if (!choice) return;
      const text = turns.get(choice.turn);
      if (text && safeLocalTurn(text) && includes(fold(text), fold(choice.value)) && !temporaryChoice.test(text) &&
          input.label === choice.topic + " · " + choice.field && includes(fold(input.value), fold(choice.value)))
        witnesses.set(input, choice);
    },
    start(owner: string, initial: readonly UserProfileEntry[], states: HistoryState[], check: (scope: string) => void) {
      const records = new Map(states.map(state => [state.slot, state]));
      const rendition = (scope: string, turn: string, value: string) =>
        digest(["withdrawn", owner, source, scope, turn, fold(value)]);
      const byId = new Map(initial.map(e => [e.entry_id, e]));
      const retired = new Map<string, UserProfileEntry | null>();
      const suggestions: UpsertProfileInput[] = [];
      const aliases = new Map<UpsertProfileInput, string>();
      const changes = new Map<string, Event>();
      const subjects = new Map<string, { current: UserProfileEntry; ref: Referent }>();
      if (events.length) for (const record of states) {
        const current = byId.get(record.live?.id ?? "") ?? byId.get(record.held?.id ?? "");
        if (!current || current.user_id !== owner || current.evidence.source_session_id !== source) continue;
        const [topic, field] = current.label?.split(" · ") ?? [];
        if (!topic || !field || slot(owner, source, current.scope, topic, field) !== record.slot) continue;
        subjects.set(record.slot, { current, ref: {
          topic, field, value: oldValue(current), source: record.source, at: record.at,
          original: record.source && fold(turns.get(record.source.turn) ?? ""),
        } });
      }
      // Resolve against the whole visible set before changing any item.
      // A later timestamp cannot make a shared subject unambiguous.
      for (const change of events) {
        const eligible = [...subjects].filter(([, s]) => s.ref.at <= change.at);
        // "That requirement I just gave" may use a different noun
        // than the model. An exact preceding turn establishes identity
        // only if it actually supplied a single surviving choice.
        const recent = change.nearby ? eligible.filter(([, s]) => adjacent(change, s.ref)) : [];
        const pool = recent.length ? recent : eligible;
        let matches = recent.length === 1 ? recent : pool.filter(([, s]) => addresses(change, s.ref));
        if (!matches.length) matches = pool.filter(([, s]) => addresses(change, s.ref, true));
        if (matches.length !== 1) continue;
        const key = matches[0]![0];
        if (!changes.has(key)) changes.set(key, change);
      }
      for (const [key, change] of changes) {
        const record = records.get(key)!;
        if (change.at === record.at && record.pending !== change.turn) continue;
        const { current, ref } = subjects.get(key)!;
        if (current.status === "active" && Date.parse(current.updated_at) > started) continue;
        if (!authorize(current.scope)) continue;
        check(current.scope);
        const value = change.change ? replacementValue(change.raw) : undefined;
        if ((value && fold(value) === ref.value) || (change.change && !revoke.test(change.raw) &&
            ref.value && includes(fold(change.raw).split(revise).at(-1)!, ref.value))) {
          records.set(key, { ...record, at: change.at, source: proofOf(change) });
          continue;
        }
        const next: HistoryState = { slot: key, at: change.at, source: proofOf(change),
          ...(change.change && { pending: change.turn }), ...(record.held && { held: record.held }) };
        // An older turn can be reclassified under a different display key
        // after an extractor upgrade. Keep an opaque source/value veto
        // only if that value unambiguously came from this one decision.
        if (record.live && record.source && ref.value && ![...subjects].some(([other, s]) =>
            other !== key && s.ref.source?.turn === record.source?.turn && s.ref.value === ref.value)) {
          const veto = rendition(current.scope, record.source.turn, ref.value);
          records.set(veto, { slot: veto, at: change.at });
        }
        if (current.status === "active") {
          next.held = anchor(current);
          // A supersession link was consumed on approval. Restoring this
          // choice must not require a deleted predecessor a second time.
          const paused: UserProfileEntry = { ...current, status: "draft", updated_at: new Date().toISOString() };
          delete paused.supersedes_entry_id;
          retired.set(current.entry_id, paused);
        } else if (current.entry_id === record.live?.id) retired.set(current.entry_id, null);
        records.set(key, next);
        if (!change.change) continue;
        // A drifting model label does not split a uniquely referenced slot.
        // Match on the original user turn and the new literal value.
        const replacements = [...witnesses].filter(([input, w]) =>
          input.scope === current.scope && w.turn === change.turn && fold(w.value) !== ref.value &&
          (value ? includes(fold(value), fold(w.value)) || includes(fold(w.value), fold(value)) :
            includes(fold(change.raw).split(revise).at(-1)!, fold(w.value))));
        if (replacements.length === 1) {
          aliases.set(replacements[0]![0], key);
          continue;
        }
        if (replacements.length || !value || !authorize(current.scope, "local_suggestion")) continue;
        const input: UpsertProfileInput = {
          user_id: owner, scope: current.scope, category: current.category, origin: "inferred",
          key: current.key.replace(/_evolve_history$/, ""), label: current.label,
          value: current.label + "：" + value, confidence: 0.85, source_session_id: source,
          excerpt: "本机对话 · 已核对本人更正",
        };
        witnesses.set(input, { ...proofOf(change), at: change.at, topic: ref.topic, field: ref.field, value });
        suggestions.push(input);
      }
      return {
        entries: retired.size ? initial.flatMap(e => retired.has(e.entry_id) ? retired.get(e.entry_id) ?? [] : e) : undefined,
        suggestions,
        prepare(original: UpsertProfileInput, input: UpsertProfileInput) {
          const witness = witnesses.get(original);
          if (!witness) return /^(?:compact_|device_convention_)/.test(original.key ?? "") ? undefined : { input, inserted: undefined };
          if (records.has(rendition(input.scope, witness.turn, witness.value))) return;
          const proposed = slot(owner, source, input.scope, witness.topic, witness.field);
          const key = aliases.get(original) ?? proposed;
          // The same user turn may reach a model after an offline parser
          // already produced or the owner already accepted its revision.
          // A different display key must not create a second decision.
          if (events.some(e => e.change && e.turn === witness.turn) && [...subjects.values()].some(({ ref, current }) =>
            current.scope === input.scope && ref.source?.turn === witness.turn &&
            ref.value === fold(witness.value) && ref.at === witness.at)) return;
          const target = subjects.get(key);
          if (target && target.current.scope !== input.scope) return;
          if (target && key !== proposed) {
            input = { ...input, label: target.current.label, key: target.current.key.replace(/_evolve_history$/, ""),
              value: target.current.label + "：" + witness.value };
          }
          const state = records.get(key);
          const change = changes.get(key) ?? events.find(e => addresses(e, { ...witness, source: witness }));
          const sameCorrection = change?.change && change.turn === witness.turn &&
            (!state || state.at < witness.at || state.pending === witness.turn);
          if (change && witness.at < change.at) {
            if (!state && authorize(input.scope)) {
              check(input.scope);
              records.set(key, { slot: key, at: change.at, ...(change.change && { pending: change.turn }) });
            }
            return;
          }
          if (change && witness.at === change.at && !sameCorrection ||
              state && (witness.at < state.at || witness.at === state.at && !sameCorrection)) return;
          const live = state?.live && byId.get(state.live.id);
          if (state && live && oldValue(live) === fold(witness.value) && witness.at > state.at) {
            records.set(key, { ...state, at: witness.at, source: proofOf(witness) });
            return;
          }
          const previous = state?.held && byId.get(state.held.id);
          if (previous && sameCorrection && oldValue(previous) === fold(witness.value)) return;
          return {
            input: previous ? { ...input, key: previous.key + "_evolve_history", supersedes_entry_id: previous.entry_id } : input,
            inserted(e: UserProfileEntry) {
              records.set(key, { slot: key, at: witness.at, source: proofOf(witness), live: anchor(e),
                ...(state?.held && { held: state.held }) });
              if (proposed !== key) records.set(proposed, { slot: proposed, at: witness.at });
            },
          };
        },
        states: () => [...records.values()],
      };
    },
  });
}
