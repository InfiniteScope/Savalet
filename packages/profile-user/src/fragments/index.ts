/** Optional, single-owner review of an explicitly supplied history snapshot.
 * Importing the module neither reads files nor selects a model. */
import type { RequestContext } from "@savalet/contracts";
import { isHistorySource, type HistorySource } from "@savalet/contracts/agent-clients";
import { evaluatePolicy, type AuditTrail } from "@savalet/policy-core";
import type { ConversationProfileSource, UpsertProfileInput, UserProfileService } from "../index.ts";
import { bindPreferences } from "./binding.ts";
import { rankApproved } from "./lookup.ts";
import { consolidate, decode, segments, type ChatMessage } from "./semantic.ts";
import { digest, display, events, keyOf, lastId, type Candidate, type Choice, type Decision } from "./source.ts";

export type FragmentReader = (messages: ChatMessage[]) => Promise<{ text: string; finish: string }>;
type Identity = { owner: string; source: HistorySource };
export type FragmentAccess = Identity & { read: boolean; model: boolean };
export type FragmentSnapshot = Identity & { sessions: readonly ConversationProfileSource[] };
/** Pass this exact object back. Counts alone cannot authorize an older review. */
export type FragmentReview = Readonly<{ turns: number; candidates: number }>;

const key = (choice: Choice) => "frag_" + digest(keyOf(choice)).slice(0, 20);
const header = "本人长期偏好（已确认）\n";
const localHistory = "mcp:local-history";

export class FragmentPreferenceReview {
  readonly #owner: string;
  readonly #source: HistorySource;
  readonly #access: () => FragmentAccess;
  readonly #audit: Pick<AuditTrail, "record">;
  #generation = 0;
  #review?: FragmentReview;
  #choices: Choice[] = [];

  constructor(identity: Identity, access: () => FragmentAccess, audit: Pick<AuditTrail, "record">) {
    if (!identity.owner.trim() || !isHistorySource(identity.source)) throw Error("Invalid history source");
    this.#owner = identity.owner;
    this.#source = identity.source;
    this.#access = access;
    this.#audit = audit;
  }

  /** Call immediately on consent changes, sign-out or history rotation. */
  clear() {
    this.#generation++;
    this.#review = undefined;
    this.#choices = [];
  }

  #matches(identity: Identity) {
    return this.#owner === identity.owner && this.#source === identity.source;
  }

  #allowed(ctx: RequestContext, generation: number, reading = false) {
    if (this.#generation !== generation || ctx.viewer.role !== "owner" ||
        ctx.viewer.user_id !== this.#owner || ctx.location.kind !== "local" ||
        !ctx.viewer.visible_scopes.includes("global") ||
        (ctx.session_id !== localHistory && !(reading && ctx.session_id === "mcp:" + this.#source))) return false;
    const access = this.#access();
    if (this.#generation !== generation) return false;
    if (!this.#matches(access) || access.read !== true || access.model !== true) {
      this.clear();
      return false;
    }
    return true;
  }

  #authorize(ctx: RequestContext, action: "profile.user.write" | "profile.user.read") {
    const decision = evaluatePolicy(ctx, action, { scope: "global" });
    this.#audit.record(ctx, action, { action: "fragment_review", mode: this.#source, scope: "global" }, decision);
    return decision.allowed;
  }

  /** A failed or superseded refresh must not leave a partial or old snapshot available. */
  async prepare(ctx: RequestContext, snapshot: FragmentSnapshot, reader: FragmentReader): Promise<FragmentReview> {
    this.clear();
    const generation = this.#generation;
    const check = () => {
      if (!this.#allowed(ctx, generation)) throw Error("History review unavailable");
    };
    if (!this.#matches(snapshot) || !this.#authorize(ctx, "profile.user.write")) {
      throw Error("History access denied");
    }
    check();
    const rows = events(snapshot.sessions);
    const batches = segments(rows);
    if (batches.length > 4) throw Error("History exceeds the review budget");
    const decisions: Decision[] = [];
    const candidates: Candidate[] = [];
    for (const batch of batches) {
      check();
      const result = await reader(batch.messages);
      check();
      const parsed = result.finish === "stop" && typeof result.text === "string" && result.text.length <= 32_768
        ? decode(result.text, batch.rows, rows) : undefined;
      if (!parsed) throw Error("Incomplete or invalid preference evidence");
      decisions.push(...parsed.decisions);
      candidates.push(...parsed.candidates);
    }
    check();
    this.#choices = bindPreferences(rows, consolidate(decisions), candidates)
      .sort((a, b) => lastId(b) - lastId(a))
      .map(({ subject, field, values, confidence }) => ({ subject, field, values, confidence }));
    this.#review = Object.freeze({ turns: rows.length, candidates: this.#choices.length });
    return this.#review;
  }

  async propose(ctx: RequestContext, service: UserProfileService, review: FragmentReview) {
    const generation = this.#generation;
    const current = () => !!review && review === this.#review && this.#allowed(ctx, generation);
    if (!service.proposeFromLocalHistory || !current() || !this.#choices.length ||
        !this.#authorize(ctx, "profile.user.write")) return [];
    const inputs = this.#choices.map((choice): UpsertProfileInput => ({
      user_id: this.#owner,
      scope: "global",
      category: choice.field === "称呼" ? "communication" : "workflow",
      key: key(choice),
      label: (choice.subject + " " + choice.field).trim(),
      value: display(choice),
      origin: "inferred",
      confidence: choice.confidence,
      source_session_id: "agent:" + this.#source,
      excerpt: "本机对话 · 分条偏好",
    }));
    // The service rechecks this predicate while holding its own write lock.
    const entries = await service.proposeFromLocalHistory(ctx, inputs, current);
    return current() ? entries : [];
  }

  /** No model, evidence text or fallback to drafts at query time. */
  async brief(ctx: RequestContext, service: UserProfileService, review: FragmentReview, query: string, limit = 500) {
    const generation = this.#generation;
    const current = () => !!review && review === this.#review && this.#allowed(ctx, generation, true);
    const budget = Math.min(500, Math.floor(limit)) - header.length;
    if (!Number.isFinite(budget) || budget <= 0 || !query.trim() || !current() || !this.#choices.length ||
        !this.#authorize(ctx, "profile.user.read")) return "";
    const entries = await service.listEntries(ctx, { scope: "global", status: "active" });
    if (!current()) return "";
    const approved = this.#choices.filter(choice => entries.some(entry =>
      entry.user_id === this.#owner && entry.status === "active" && entry.scope === "global" &&
      entry.evidence.source_session_id === "agent:" + this.#source && entry.key === key(choice) &&
      entry.value.normalize("NFKC") === display(choice).normalize("NFKC")));
    const hits = rankApproved(approved, query, budget);
    return hits.length ? header + hits.map(display).join("\n") : "";
  }
}
