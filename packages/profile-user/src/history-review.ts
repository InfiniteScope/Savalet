import { compactReview } from "./compact-review.ts";
import type { LlmGateway } from "@savalet/llm-gateway";
import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { externalPreference, productRequirement } from "./external-feedback.ts";
import { externalHistorySuggestions } from "./external-history.ts";
import { standingReply } from "./conversation-analyzer.ts";
import { bindDraftEvidence, bindRoutineEvidence, draftEvidence } from "./history-evidence.ts";
import { withoutEmphasis } from "./preference-emphasis.ts";
import { readItems } from "./history-legacy.ts";
import { checkedActivity } from "./interest-review.ts";
import { reviewRevisions } from "./history-revisions.ts";
import { position } from "./history-segments.ts";
import { reviewSegment, visibleField } from "./history-segment-rules.ts";
import { byLanguage, retryTargets, reviewPrompt } from "./history-prompts.ts";
import { compact, evaluate, reconcile, type Proposal, type ReviewDecision } from "./history-rules.ts";
import { behaviorProof, proofDigest as hash, historyDigest, historyWindow, matchesEvidence, quotedVoice, retractsChoice, reviewable,
  reviewBatches, reviewVersion, type HistoryMode, type Observation } from "./history-window.ts";
import { condition, former, independentStatements, lastingChoice, replacement, temporaryChoice } from "./preference-evidence.ts";
import { pairedRoutine, routineStatements, statedRoutines } from "./preference-statements.ts";
import { behaviorGroups, behaviorPrompt, behaviorProposal, captureViews, collectVotes, commonProcedure, corroborated, exactRoutines,
  independent, provisionalTask, reviewParaphrase, sameBehaviorModel, type BehaviorModel, type BehaviorViews } from "./behavior-clusters.ts";
import { decision, evidenceModel, retainedVotes, type Accumulation } from "./behavior-ledger.ts";
import { notMyChoice, variant } from "./behavior-variant.ts";
import { localEmbeddingUrl } from "./semantic.ts";

export interface ReviewMemory {
  // No transcripts, excerpts, model responses or source paths.
  pendingBehavior?: Array<{ id: string; at: number }>;
  behavior?: Array<{ chat: string; proof: string; method: string; model: string; sketch: string; at: number;
    signature?: string; intent?: string; objectDigest?: string; equivalent?: string; phrase?: string; turn?: string; generation?: string; supportOnly?: true }>;
  seen: string[];
  observations: { slot: string; value: string; chat: string; proof: string; at: number }[];
}
export interface ReviewStats { requests: number; input_tokens: number; output_tokens: number; analyzed: number }
export interface ReviewOptions {
  mode: HistoryMode;
  /** Explicit consent for the compact extractor. Existing grants retain their original window. */
  preferenceMode?: "light" | "hybrid" | "deep";
  model?: LlmGateway;
  /** Only supplied for a consented local reviewer with semantic matching enabled. */
  behaviorEmbedding?: BehaviorModel;
  memory?: ReviewMemory;
  now?: number;
  maxBatches?: number;
  signal?: AbortSignal;
  authorized?: () => boolean;
  onUsage?: (stats: ReviewStats) => void;
  /** Optional test diagnostics. One fixed code per model item, no inputs, IDs or model fields. */
  onDecision?: (code: ReviewDecision, detail?: string) => void;
}

const week = 7 * 86400000;
type Payload = { kind: "rules" | "items"; items: unknown[]; interests?: unknown[] };
function decoded(text: string): Payload | undefined {
  try {
    const data = JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ""));
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    if (Object.hasOwn(data, "rules") === Object.hasOwn(data, "items")) return;
    const kind = Object.hasOwn(data, "rules") ? "rules" : "items";
    const items = data[kind];
    if (Array.isArray(items) && items.length <= (kind === "rules" ? 32 : 12)) return { kind, items,
      ...(kind === "rules" && Array.isArray(data.interests) && data.interests.length <= 8 && { interests: data.interests }) };
  } catch { return; }
}

// Never borrow a rejected proposal's other witnesses during the optional
// review. An omission may be repaired from one conversation or the same
// group of witnesses that was challenged in the first response.
function sameWitnesses(a: Observation[], b: Observation[]) {
  return a.length === b.length && a.every((r, i) => r === b[i]);
}

// The formation of a recurring observation must not force an explicit
// choice to wait for two more sessions. If the model missed a complete
// declaration, require the local parser and the regular rule verifier
// to independently accept the same single, verbatim user statement.
function omittedDeclaration(row: Observation, rows: Observation[], initial: Set<string>) {
  const { user, id } = row.sample;
  if (!id || row.sample.prior || row.veto || row.adopted || row.qualifier || row.fragment ||
      row.revision !== undefined || position(row) || !lastingChoice.test(user) ||
      !/(?:我(?!们)|本人|\b(?:I|my)\b)/iu.test(user) || independentStatements(user).length !== 1 ||
      temporaryChoice.test(user) || notMyChoice(user) || retractsChoice(user) || !reviewable(user,148)) return;
  const items = statedRoutines(user);
  const label = items[0]?.label;
  if (items.length !== 1 || !label || !matchesEvidence(items[0]!.value, [row], rows, label)) return;
  // A missing earlier claim may be a deliberate omission after a change
  // of mind. Only fill gaps at the current end of an unambiguous thread.
  // Undated chats have no reliable ordering for competing declarations.
  const index = rows.indexOf(row);
  if (former.test(user) || replacement.test(user) || rows.some((other,i) => {
    if (other.session === row.session) return i > index;
    if (row.datedTurn && other.datedTurn && other.time < row.time) return false;
    return lastingChoice.test(other.sample.user) || compact(other.sample.user).includes(compact(label));
  })) return;
  const p = evaluate({ kind:"habit", topic:label, axis:label, value:user, cite:{[id]:user} },
    [row], rows, initial);
  if ("draft" in p && !provisionalTask(p)) return p;
}

export async function reviewHistory(sessions: readonly ConversationProfileSource[], options: ReviewOptions) {
  const now = options.now ?? Date.now();
  const memory: ReviewMemory = {
    seen: options.memory?.seen.slice(-4096) ?? [],
    observations: options.memory?.observations.filter(row => row.at >= now - week).slice(-160) ?? [],
  };
  const usage: ReviewStats = { requests: 0, input_tokens: 0, output_tokens: 0, analyzed: 0 };
  let error: "unavailable" | "invalid" | "limited" | "rejected" | undefined;
  let pending = 0, selected = 0, eligible = 0, observed = 0, skipped = 0;
  const finish = (drafts: ProgrammaticCandidate[]) => ({drafts, memory, usage, error, pending, selected, eligible, observed, skipped});
  const live = () => !options.signal?.aborted && (options.authorized?.() ?? true);
  if (!live()) return finish([]);
  if (options.mode === "local") {
    if (memory.observations.length) memory.observations = memory.observations.filter(historyWindow(sessions, "deep").retains);
    return finish(externalHistorySuggestions(sessions));
  }
  const seen = new Set(memory.seen);
  const get = options.behaviorEmbedding;
  const endpoint = (() => {
    try {
      const candidate = options.model && get?.();
      if (candidate && localEmbeddingUrl(candidate)) return { ...candidate };
    } catch { /* unavailable on this pass */ }
  })();
  const interests: ProgrammaticCandidate[] = [];
  const window = historyWindow(sessions, options.mode, seen, endpoint ? row => !!decision(row) : undefined,
    { now, drafts: interests, conventions: !!options.preferenceMode });
  const localInterests = interests.filter(item => {
    const fingerprint = historyDigest(JSON.stringify(["interest", item.key, item.value, item.observation_count]));
    if (seen.has(fingerprint)) return false;
    seen.add(fingerprint);
    return true;
  });
  if (localInterests.length) memory.seen = [...seen].slice(-4096);
  eligible = window.eligible;
  skipped = window.skipped;
  const rows = window.rows;
  if (options.preferenceMode) {
    const result = await compactReview(rows, options, memory, usage, live);
    ({ error, pending, selected } = result);
    return finish(live() ? [...result.drafts, ...localInterests] : []);
  }
  if (endpoint) memory.behavior = retainedVotes(options.memory?.behavior, now, evidenceModel(endpoint),
    rows, window.invalidated);
  const waiting = new Map(((memory.behavior && options.memory?.pendingBehavior) ?? [])
    .slice(-128).filter(p => p.at > now-week && p.at <= now).map(p => [p.id, p]));
  if (waiting.size) memory.pendingBehavior = [...waiting.values()];
  const edits = reviewRevisions(rows);
  memory.observations = memory.observations.filter(window.retains);
  // A local shortcut can finish the generation path. It must not shadow
  // independent witnesses in other chats which only have vector consent.
  let shortcut: ProgrammaticCandidate[] | undefined;
  // A fully specified conditional or a set of independent routines does
  // not benefit from summarization. Keep exact conditions on the device.
  if (options.mode === "hybrid" && rows.length === 1 && !rows[0]!.sample.prior && !rows[0]!.qualifier) {
    const row = rows[0]!;
    const user = withoutEmphasis(row.multiline ?? row.sample.user);
    const reply = !row.fragment && row.revision === undefined && !row.veto && !quotedVoice(user, user) && standingReply(user);
    const statements = reply ? [reply] : statedRoutines(user);
    const complete = statements.length === independentStatements(user).length;
    const changed = statements.length === 1 && former.test(user) && replacement.test(user);
    if ((reply || changed || pairedRoutine(user, statements) || complete && (statements.length > 1 || condition(user))) &&
        new Set(statements.map(s => s.key)).size === statements.length) {
      shortcut = statements.filter(item => !edits.stale(row, item.value) && !row.veto?.(item.label ?? "", "", item.value))
        .map(item => bindDraftEvidence(item, row));
    }
  }
  // A single unambiguous standing communication preference is already
  // understood locally. Mixed or competing instructions need full context.
  if (!shortcut && options.mode === "hybrid" && rows.length === 1 && !rows[0]!.sample.prior && !rows[0]!.qualifier &&
      /^(?:以后|今后|每次|平时|一直|我习惯|我通常|I always|I usually|From now on)/i.test(withoutEmphasis(rows[0]!.sample.user))) {
    const user = withoutEmphasis(rows[0]!.sample.user);
    const item = quotedVoice(user, user) ? undefined : externalPreference(user);
    if (item?.category === "communication" && !productRequirement(rows[0]!.sample.user) &&
        ["language_preference", "response_structure", "answer_structure"].includes(item.key)) {
      shortcut = edits.stale(rows[0]!, item.value) ? [] : [bindDraftEvidence(item, rows[0]!)];
    }
  }
  const run = rows[0]?.fragment;
  if (!shortcut && options.mode === "hybrid" && run?.item && rows.length === run.parts.length &&
      rows.every((row, i) => row.fragment === run && row.sample.user === run.parts[i])) {
    shortcut = [bindDraftEvidence(run.item, rows.at(-1)!)];
  }
  if (shortcut) {
    if (rows.every(row => seen.has(row.fingerprint))) shortcut = [];
    for (const row of rows) seen.add(row.fingerprint);
    memory.seen = [...seen].slice(-4096);
    if (!window.localOnly.length) return finish([...shortcut, ...localInterests]);
  }
  const limit = Math.max(0, Math.floor(options.maxBatches ?? 4));
  const signals = reviewBatches(rows, seen, limit);
  selected = signals.fresh;
  const groups = byLanguage(signals.batches, limit, seen);
  // A full, resumable scan would otherwise mark every row seen without
  // letting the last batch corroborate earlier ones. Keep one normal batch
  // for the existing continuation. One-off long reads must finish in place.
  if (limit === 4 && groups.length === limit && get && new Set(rows.map(r => r.session)).size > 1) {
    try { if (live() && get()) groups.pop(); } catch { /* no local vectors */ }
  }
  const candidates: Proposal[] = [];
  const cited = new Set<Observation>();
  const fresh = new Set<Observation>();
  const legacy = new Set<Observation>();
  const initial = new Set(memory.seen);
  const currentEndpoint = () => {
    try { return !!get && !!endpoint && live() && sameBehaviorModel(get, endpoint); }
    catch { return false; }
  };
  // Evidence is a separate, local transaction. Plan only the turns in
  // this scan (not pending batches) plus local-only hybrid observations.
  // No model response gets to decide whether a choice was observed.
  let prepared: BehaviorViews | undefined;
  let staged: Accumulation | undefined;
  const scheduled = new Set(groups.flat().filter(row => !initial.has(row.fingerprint)));
  const retry = new Set<Observation>();
  const tickets = new Map<Observation, string>();
  if (endpoint && memory.behavior && limit && currentEndpoint()) {
    const known = new Set(memory.behavior.map(v => v.proof));
    const recent = (r: Observation) => r.datedTurn && r.time > now - 30 * 86400000 && r.time <= now;
    const local = window.localOnly.filter(r => recent(r) && !initial.has(r.fingerprint) &&
      !known.has(behaviorProof(r.sample.user)) && (decision(r) || variant(r)));
    // A completed generation and a failed or deferred vector lookup have
    // different cursors. A ticket cannot cause a history read or a model
    // call. It can only match the identical turn on another authorized scan.
    const binding = evidenceModel(endpoint);
    for (const r of [...rows, ...local]) {
      if (!recent(r) || r.time <= now-week || edits.guarded(r) ||
          known.has(behaviorProof(r.sample.user)) || !independent(r) || !(decision(r) || variant(r))) continue;
      const proof = draftEvidence(r);
      const id = historyDigest(JSON.stringify([binding,r.session,r.time,r.fingerprint,proof?.turn,proof?.generation]));
      if (waiting.has(id) && initial.has(r.fingerprint)) retry.add(r);
      if (scheduled.has(r) || retry.has(r) || !r.sample.id) tickets.set(r, id);
    }
    const inspecting = new Set([...scheduled, ...local, ...retry]);
    // An undated batch can be compared in memory, but it cannot vote
    // across windows. Skip that work if there is no possible group pass.
    if (retry.size || local.length || [...scheduled].some(recent) || scheduled.size && limit > 1) {
      const available = [...rows.filter(r => initial.has(r.fingerprint) || scheduled.has(r)), ...local]
        .filter(r => !edits.guarded(r)).sort((a,b) => a.time - b.time);
      // An empty map after failure prevents a second network attempt.
      prepared = new Map();
      try {
        prepared = await captureViews(available, inspecting, endpoint, options.signal, currentEndpoint, true);
        if (currentEndpoint() && prepared.size) {
          staged = { memory: { ...memory }, now, drafts: [], noGroupPass: groups.length >= limit || !scheduled.size, retry };
          collectVotes(prepared, staged, endpoint, inspecting);
        }
      } catch { staged = undefined; }
      if (!live()) return finish([]);
    }
  }

  // A verbatim whole-turn proposal can contain unrelated habits. Only
  // separate them if every clause passes the same evidence checks again.
  function accept(p: Proposal, batch: Observation[], reviewed = false) {
    const row = p.rows[0]!;
    if (p.rows.length === 1 && !p.changed && !row.adopted && !row.fragment && !row.veto && !row.qualifier &&
        row.revision === undefined && !position(row) && !row.sample.prior &&
        compact(p.rule.value) === compact(row.sample.user) && compact(p.rule.cite[row.sample.id]!) === compact(row.sample.user)) {
      const text = row.multiline ?? row.sample.user;
      const items = statedRoutines(text);
      const parts = routineStatements(text, items);
      if (parts) {
        const split = parts.map((value, i) => evaluate({ ...p.rule, topic: items[i]!.label, value,
          cite: { [row.sample.id]: value } }, batch, rows, seen, reviewed));
        if (split.every(part => "draft" in part)) {
          candidates.push(...split);
          return;
        }
      }
    }
    candidates.push(p);
  }

  // One accounting and consent boundary for both response schemas.
  // A failed initial request leaves its cursor untouched. An optional
  // review is metered, but never consumes another group's reserved call.
  async function send(batch: Observation[], recheck?: Proposal[]) {
    if (!live()) return;
    if (!options.model) { error = "unavailable"; return; }
    const cost = { requests: 1, input_tokens: 0, output_tokens: 0, analyzed: 0 };
    usage.requests++;
    try {
      const answer = await options.model.generate(reviewPrompt(batch, recheck), {
        model_tier: "fast", max_steps: 0, max_input_tokens: 7800, max_output_tokens: 2400, timeout_ms: 45000,
      }, { temperature: 0, disable_thinking: true, local_qwen_output: "json_object", ...(options.signal ? { signal: options.signal } : {}) });
      usage.input_tokens += cost.input_tokens = answer.usage.input_tokens;
      usage.output_tokens += cost.output_tokens = answer.usage.output_tokens;
      if (!live()) return;
      const response = !answer.output_truncated && decoded(answer.text);
      if (!response) { if (!recheck) error = "invalid"; return; }
      if (!recheck) {
        cost.analyzed = batch.filter(r => !seen.has(r.fingerprint)).length;
        usage.analyzed += cost.analyzed;
      }
      return response;
    } catch {
      if (!recheck) error = "unavailable";
    } finally { options.onUsage?.(cost); }
  }

  for (const [index, batch] of groups.entries()) {
    const first = await send(batch);
    if (!live()) return finish([]);
    if (!first) break;
    const segmented = !!batch[0] && !!position(batch[0]);
    if (first.kind === "items" && !segmented) {
      for (const row of batch) legacy.add(row);
      for (const item of readItems(first.items, batch, rows, memory, now, cited, options.onDecision)) {
        if (!item) error = "rejected";
        else if (item.observed) observed++;
        else candidates.push(item.proposal);
      }
    } else {
      // A legacy model can provide exact quotes, but may not retain
      // secondary evidence or turn these short lines into global habits.
      const rules = first.kind === "rules" ? first.items :
        readItems(first.items, batch, rows, { ...memory, observations: memory.observations.slice() }, now, cited)
          .map(item => item && !item.observed ? item.proposal.rule : undefined);
      const pass = segmented ? reviewSegment(rules, batch, rows, seen) :
        rules.map(item => evaluate(item, batch, rows, seen));
      if (segmented) for (const row of batch) cited.add(row);
      const approved = pass.filter((p): p is Proposal => "draft" in p);
      const failed = pass.filter(p => "reject" in p);
      for (const p of pass) for (const row of p.rows) cited.add(row);
      for (const p of approved) {
        accept(p, batch);
        options.onDecision?.("accepted");
      }
      const fixed: Proposal[] = [];
      if (!segmented && usage.requests + groups.length - index - 1 < limit) {
        const target = retryTargets(pass, batch, seen);
        if (target.length) {
          for (const row of target) cited.add(row);
          const response = await send(target, approved);
          if (!live()) return finish([]);
          if (response?.kind === "rules") for (const item of response.items) {
            const p = evaluate(item, target, rows, seen, true);
            if ("reject" in p) { options.onDecision?.(p.reject, p.check); continue; }
            if (new Set(p.rows.map(r => r.session)).size > 1 &&
                !failed.some(f => f.check && sameWitnesses(f.rows, p.rows))) continue;
            if (approved.some(x => x.draft.key === p.draft.key || x.draft.value === p.draft.value)) continue;
            fixed.push(p);
            accept(p, target, true);
            options.onDecision?.("accepted", "verified");
          }
        }
      }
      for (const p of failed) {
        if (p.check && fixed.some(x => sameWitnesses(p.rows, x.rows))) continue;
        options.onDecision?.(p.reject, p.check);
        error = "rejected";
      }
    }
    if (!segmented && first.interests?.length) {
      for (const item of first.interests) {
        const verified = checkedActivity(item, batch, sessions, now, row =>
          !seen.has(row.fingerprint) && !cited.has(row) && !edits.guarded(row));
        if (!verified || localInterests.some(d => d.key === verified.draft.key)) continue;
        cited.add(verified.row);
        localInterests.push(verified.draft);
      }
    }
    for (const row of batch) if (!seen.has(row.fingerprint)) {
      seen.add(row.fingerprint);
      fresh.add(row);
    }
    memory.seen = [...seen].slice(-4096);
  }

  pending = selected - usage.analyzed;
  if (pending && (!error || error === "rejected")) error = "limited";
  if (!live()) return finish([]);
  // Use the remaining calls without revisiting pending material. Optional
  // failures do not change the ordinary pass's cursor.
  const recurring: ProgrammaticCandidate[] = [];
  if (endpoint) {
    // Publish only observations whose authorized generation batch really
    // finished. A failed batch stays retryable without counting twice.
    if (!currentEndpoint()) delete memory.behavior;
    else if (staged && prepared) {
      if (![...scheduled].every(row => fresh.has(row)) || !staged.noGroupPass && usage.requests >= limit) {
        // A later batch can fail after the first cursor already advanced.
        // Rebuild locally from the committed prefix without a second POST.
        const done = new Map([...prepared].filter(([r]) => !scheduled.has(r) || fresh.has(r)));
        staged = { memory: { ...memory }, now, drafts: [], noGroupPass: true };
        collectVotes(done, staged, endpoint, new Set([...done.keys()].filter(r => !initial.has(r.fingerprint) || retry.has(r))));
      }
      memory.behavior = staged.memory.behavior;
      recurring.push(...staged.drafts);
    }
    if (!memory.behavior) delete memory.pendingBehavior;
    else if (limit) {
      for (const [row,id] of tickets) {
        if (prepared?.has(row)) waiting.delete(id);
        else if (fresh.has(row) || !row.sample.id) waiting.set(id,{id,at:row.time});
      }
      if (waiting.size) memory.pendingBehavior = [...waiting.values()].slice(-128);
      else delete memory.pendingBehavior;
    }
    for (let i = candidates.length - 1; i >= 0; i--) {
      if (provisionalTask(candidates[i]!)) candidates.splice(i,1);
    }
    if (currentEndpoint() && (!error || error === "rejected" || error === "limited")) {
      for (const row of fresh) {
        if (legacy.has(row) || cited.has(row) || edits.guarded(row)) continue;
        const declaration = omittedDeclaration(row, rows, initial);
        if (declaration) candidates.push(declaration);
      }
    }
  }
  if (get && endpoint && options.model && (!error || error === "rejected" || error === "limited") && fresh.size && usage.requests < limit) {
    // A first pass can propose two incompatible versions of one idea and
    // later discard both. Only surviving decisions own their witnesses.
    const accepted = edits.current(reconcile(edits.current(candidates).map(p => ({...p,draft:{...p.draft}})), rows));
    const claimed = new Set(accepted.flatMap(p => p.rows));
    const available = rows.filter(r => (initial.has(r.fingerprint) || fresh.has(r)) &&
      !claimed.has(r) && !edits.guarded(r));
    const recovered: Proposal[] = [];
    try {
      if (live() && sameBehaviorModel(get, endpoint)) {
        const provenRows = new Set<Observation>();
        if (prepared?.size && memory.behavior) {
          for (const p of exactRoutines(available.filter(row => !cited.has(row)), rows, fresh, initial, prepared, now)) {
            recovered.push(p);
            for (const row of p.rows) provenRows.add(row);
          }
        }
        const groups = await behaviorGroups(available.filter(row => !provenRows.has(row)), fresh, endpoint, Math.min(2, limit - usage.requests), options.signal,
          currentEndpoint, prepared);
        const keep = (proposal?: Proposal) => {
          if (proposal && !provisionalTask(proposal) && ![...candidates, ...recovered].some(p => p.draft.key === proposal.draft.key ||
              compact(p.draft.value) === compact(proposal.draft.value))) recovered.push(proposal);
        };
        const ask = async (prompt: ReturnType<typeof behaviorPrompt>) => {
          if (!live() || !sameBehaviorModel(get, endpoint) || usage.requests >= limit) return;
          const cost = { requests: 1, input_tokens: 0, output_tokens: 0, analyzed: 0 };
          usage.requests++;
          try {
            const answer = await options.model!.generate(prompt, {
              model_tier: "fast", max_steps: 0, max_input_tokens: 2400, max_output_tokens: 196, timeout_ms: 15000,
            }, { temperature: 0, disable_thinking: true, local_qwen_output: "json_object", ...(options.signal ? { signal: options.signal } : {}) });
            usage.input_tokens += cost.input_tokens = answer.usage.input_tokens;
            usage.output_tokens += cost.output_tokens = answer.usage.output_tokens;
            if (!answer.output_truncated && live() && sameBehaviorModel(get, endpoint)) return answer.text;
          } finally { options.onUsage?.(cost); }
        };
        for (const group of groups) {
          if (!live() || !sameBehaviorModel(get, endpoint)) break;
          // With independent, unambiguous proof a second generation cannot
          // improve the wording and should not consume the user's budget.
          const proven = corroborated(group, rows, initial);
          if (proven) { keep(proven); continue; }
          const response = await ask(behaviorPrompt(group));
          if (response === undefined) break;
          const direct = behaviorProposal(response, group, rows, initial) ?? commonProcedure(group, rows, initial);
          if (direct) { keep(direct); continue; }
          // Never take a reserved call away from a different group.
          if (groups.length === 1 && usage.requests < limit) {
            const verify = reviewParaphrase(response,group,rows);
            if (verify) {
              const answer = await ask(verify.prompt);
              if (answer !== undefined) keep(verify.check(answer));
            }
          }
        }
        if (live() && sameBehaviorModel(get, endpoint)) {
          candidates.push(...recovered);
        } else delete memory.behavior;
      }
    } catch {
      // Local vector and generation services may stop during an incremental scan.
      // Do not send private history to another provider or discard earlier work.
    }
    if (!live()) return finish([]);
  }
  const kept = edits.current(reconcile(edits.current(candidates), rows));
  for (const p of kept) {
    if (p.legacyWording) continue;
    visibleField(p);
    // A model can name a message, never a receipt. Bind multi-chat
    // proposals only after reconciliation, with one reader-attested
    // user turn per independent proof. Composite or borrowed quotes
    // cannot identify a unique source for later withdrawal.
    if (p.proof.length >= 2 && p.rows.length === p.proof.length && p.draft.observation_count === p.proof.length) {
      const witnesses = p.rows.flatMap(row => {
        const source = draftEvidence(row);
        return source?.generation && source.chat === row.session && source.at === row.time &&
          p.proof.some(v => v.chat === source.chat && v.proof === hash(row.sample.user)) ? [source] : [];
      });
      if (new Set(witnesses.map(w => w.chat)).size === p.proof.length) bindRoutineEvidence(p.draft, witnesses);
    }
    const slot = hash(reviewVersion + "|rules|" + p.draft.key);
    const value = hash(p.draft.value);
    const proofs = p.proof.map(v => ({ ...v, slot, value, at: now }));
    memory.observations = [...memory.observations.filter(v => v.slot !== slot ||
      !p.changed && !proofs.some(f => f.chat === v.chat && f.proof === v.proof)), ...proofs].slice(-160);
  }
  const drafts = shortcut ?? kept.map(p => p.draft);
  // A local declaration can fill an omission only for a fresh, unclaimed
  // witness. Never resurrect a rejected / superseded proposal or reach
  // into another batch, a pending turn, or a previously reviewed thread.
  if (options.mode === "hybrid" && (!error || error === "rejected")) {
    const covered = (item: ProgrammaticCandidate) => drafts.some(x => x.key === item.key ||
      compact(x.value) === compact(item.value) || x.label === item.label || x.label && item.label?.startsWith(x.label + " · "));
    for (const row of fresh) {
      const user = withoutEmphasis(row.multiline ?? row.sample.user);
      if (cited.has(row) || edits.guarded(row) || row.qualifier || row.revision === null || row.veto || retractsChoice(user)) continue;
      if (row.fragment) {
        const { fragment } = row;
        const group = rows.filter(r => r.fragment === fragment);
        if (fragment.item && group[0] === row && group.length === fragment.parts.length && !covered(fragment.item) &&
            group.every(r => fresh.has(r) && !cited.has(r) && !r.veto && legacy.has(r)) &&
            matchesEvidence(fragment.item.value, group, rows, fragment.item.label)) {
          drafts.push(bindDraftEvidence(fragment.item, group.at(-1)!));
        }
        continue;
      }
      if (!legacy.has(row) && (!lastingChoice.test(user) || temporaryChoice.test(user) || quotedVoice(user, user))) continue;
      for (const item of statedRoutines(user, row.revision)) {
        if (!item.label || covered(item) || !reviewable(item.value, 220) || !matchesEvidence(item.value, [row], rows, item.label)) continue;
        drafts.push(bindDraftEvidence(item, row));
      }
    }
    // Older empty responses may omit corroborated procedural choices.
    // Project only the actual witnesses, with no adjacent messages. This
    // cannot import an unselected task or its assistant from a source chat.
    if (!error && fresh.size === rows.length && legacy.size === fresh.size && !cited.size && !drafts.length) {
      const direct = rows.filter(r => !edits.guarded(r) && !r.veto && !r.fragment && !r.sample.prior && !r.qualifier &&
        r.revision === undefined && !retractsChoice(r.sample.user) && !temporaryChoice.test(r.sample.user));
      const witnesses = direct.map(r => ({ session_id: r.session, title: "",
        turns: [{ role: "user" as const, text: r.sample.user }] }));
      if (new Set(direct.map(r => r.session)).size > 1) {
        for (const item of externalHistorySuggestions(witnesses, "review-fallback")) {
          if ((item.observation_count ?? 0) >= 2 && /^(?:routine_|behavior_)/.test(item.key) && !covered(item)) drafts.push(item);
        }
      }
    }
  }
  if (endpoint && !currentEndpoint()) {
    delete memory.behavior;
    delete memory.pendingBehavior;
    recurring.length = 0;
  }
  for (const entry of recurring) {
    const witness = staged?.origins?.get(entry);
    if (witness && (retry.has(witness) || kept.some(p => p.rows.includes(witness)))) continue;
    if (!drafts.some(d => d.key === entry.key || d.label === entry.label ||
        compact(d.value) === compact(entry.value))) drafts.push(entry);
  }
  return finish([...drafts, ...localInterests.filter(i => !drafts.some(d => d.key === i.key))]);
}
