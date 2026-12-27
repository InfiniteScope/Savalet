import type { LlmGateway } from "@savalet/llm-gateway";
import type { ConversationProfileSource } from "./index.ts";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";
import { externalPreference, productRequirement } from "./external-feedback.ts";
import { externalHistorySuggestions } from "./external-history.ts";
import { standingReply } from "./conversation-analyzer.ts";
import { bindDraftEvidence } from "./history-evidence.ts";
import { withoutEmphasis } from "./preference-emphasis.ts";
import { readItems } from "./history-legacy.ts";
import { reviewRevisions } from "./history-revisions.ts";
import { position } from "./history-segments.ts";
import { reviewSegment, visibleField } from "./history-segment-rules.ts";
import { byLanguage, retryTargets, reviewPrompt } from "./history-prompts.ts";
import { compact, evaluate, reconcile, type Proposal, type ReviewDecision } from "./history-rules.ts";
import { proofDigest as hash, historyWindow, matchesEvidence, quotedVoice, retractsChoice, reviewable,
  reviewBatches, reviewVersion, type HistoryMode, type Observation } from "./history-window.ts";
import { condition, former, independentStatements, lastingChoice, replacement, temporaryChoice } from "./preference-evidence.ts";
import { pairedRoutine, routineStatements, statedRoutines } from "./preference-statements.ts";

export interface ReviewMemory {
  // Hashes only. No transcripts, excerpts, model responses or source paths.
  seen: string[];
  observations: { slot: string; value: string; chat: string; proof: string; at: number }[];
}
export interface ReviewStats { requests: number; input_tokens: number; output_tokens: number; analyzed: number }
export interface ReviewOptions {
  mode: HistoryMode;
  model?: LlmGateway;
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
type Payload = { kind: "rules" | "items"; items: unknown[] };
function decoded(text: string): Payload | undefined {
  try {
    const data = JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ""));
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    if (Object.hasOwn(data, "rules") === Object.hasOwn(data, "items")) return;
    const kind = Object.hasOwn(data, "rules") ? "rules" : "items";
    const items = data[kind];
    if (Array.isArray(items) && items.length <= (kind === "rules" ? 32 : 12)) return { kind, items };
  } catch { return; }
}

// Never borrow a rejected proposal's other witnesses during the optional
// review. An omission may be repaired from one conversation or the same
// group of witnesses that was challenged in the first response.
function sameWitnesses(a: Observation[], b: Observation[]) {
  return a.length === b.length && a.every((r, i) => r === b[i]);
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
  const window = historyWindow(sessions, options.mode, seen);
  eligible = window.eligible;
  skipped = window.skipped;
  const rows = window.rows;
  const edits = reviewRevisions(rows);
  memory.observations = memory.observations.filter(window.retains);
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
      if (seen.has(row.fingerprint)) return finish([]);
      memory.seen = [...seen, row.fingerprint].slice(-4096);
      return finish(statements.filter(item => !edits.stale(row, item.value) && !row.veto?.(item.label ?? "", "", item.value))
        .map(item => bindDraftEvidence(item, row)));
    }
  }
  // A single unambiguous standing communication preference is already
  // understood locally. Mixed or competing instructions need full context.
  if (options.mode === "hybrid" && rows.length === 1 && !rows[0]!.sample.prior && !rows[0]!.qualifier &&
      /^(?:以后|今后|每次|平时|一直|我习惯|我通常|I always|I usually|From now on)/i.test(withoutEmphasis(rows[0]!.sample.user))) {
    const user = withoutEmphasis(rows[0]!.sample.user);
    const item = quotedVoice(user, user) ? undefined : externalPreference(user);
    if (item?.category === "communication" && !productRequirement(rows[0]!.sample.user) &&
        ["language_preference", "response_structure", "answer_structure"].includes(item.key)) {
      if (seen.has(rows[0]!.fingerprint)) return finish([]);
      memory.seen = [...seen, rows[0]!.fingerprint].slice(-4096);
      return finish(edits.stale(rows[0]!, item.value) ? [] : [bindDraftEvidence(item, rows[0]!)]);
    }
  }
  const run = rows[0]?.fragment;
  if (options.mode === "hybrid" && run?.item && rows.length === run.parts.length &&
      rows.every((row, i) => row.fragment === run && row.sample.user === run.parts[i])) {
    if (rows.every(row => seen.has(row.fingerprint))) return finish([]);
    memory.seen = [...new Set([...seen, ...rows.map(r => r.fingerprint)])].slice(-4096);
    return finish([bindDraftEvidence(run.item, rows.at(-1)!)]);
  }
  const limit = Math.max(0, Math.floor(options.maxBatches ?? 4));
  const signals = reviewBatches(rows, seen, limit);
  selected = signals.fresh;
  const groups = byLanguage(signals.batches, limit, seen);
  const candidates: Proposal[] = [];
  const cited = new Set<Observation>();
  const fresh = new Set<Observation>();
  const legacy = new Set<Observation>();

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
      }, { temperature: 0, disable_thinking: true, ...(options.signal ? { signal: options.signal } : {}) });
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
    for (const row of batch) if (!seen.has(row.fingerprint)) {
      seen.add(row.fingerprint);
      fresh.add(row);
    }
    memory.seen = [...seen].slice(-4096);
  }

  pending = selected - usage.analyzed;
  if (pending && (!error || error === "rejected")) error = "limited";
  if (!live()) return finish([]);
  const kept = edits.current(reconcile(edits.current(candidates), rows));
  for (const p of kept) {
    if (p.legacyWording) continue;
    visibleField(p);
    const slot = hash(reviewVersion + "|rules|" + p.draft.key);
    const value = hash(p.draft.value);
    const proofs = p.proof.map(v => ({ ...v, slot, value, at: now }));
    memory.observations = [...memory.observations.filter(v => v.slot !== slot ||
      !p.changed && !proofs.some(f => f.chat === v.chat && f.proof === v.proof)), ...proofs].slice(-160);
  }
  const drafts = kept.map(p => p.draft);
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
  return finish(drafts);
}
