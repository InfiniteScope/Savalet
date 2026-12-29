import { createToolNameCodec, type GatewayToolSpec } from "@savalet/llm-gateway";
import { ToolIndex, toolAspects, type ToolDiscovery, type ToolMatch } from "@savalet/tool-runtime";

// Never defer the agent's read/edit/verify cycle, or the entry points whose
// private sub-catalogs are resolved locally by the extension runtime.
const essential = new Set([
  "catalog.query", "changes.recent", "knowledge.search", "knowledge.outline", "knowledge.slice",
  "workspace.list_files", "workspace.search_files", "workspace.read_file", "workspace.aggregate",
  "local_notes.write", "local_notes.patch", "research.patch_note", "verifier.run_script",
  "research.propose_annotation", "research.outline_read", "web.search", "web.fetch",
  "user_profile.remember", "mcp.read", "skill.read", "dsh.search",
]);

const pageSize = 8;
// A constraint in the user's own message can guide the model. It never
// grants a capability or makes the absence of an integration certain.
const limitedSource = /(?:只|仅)(?:允许|可以|能|可|限)?(?:使?用|从|在|依据|查|通过)|(?:不得|禁止|不要|不可)(?:改|换|使用|查)(?:用|查)?(?:其他|其它|别的)来源|\b(?:only (?:use|from|via|search|check|consult)|(?:use|search|check|consult) only|exclusively|no other sources?)\b/iu;
export const DISCOVER = "tools.discover";
const control: GatewayToolSpec = {
  name: DISCOVER,
  description: "在本轮允许的插件中查找能力，下一轮显示匹配工具的参数。传工具名或用途关键词，省略 query 按页浏览。仅切换目录，不执行任务。已有合适工具时直接使用。",
  parameters: {
    type: "object", properties: {
      query: { type: "string", maxLength: 180 },
      offset: { type: "integer", minimum: 0 },
    }, additionalProperties: false,
  },
};

export interface Selection {
  tools: GatewayToolSpec[];
  hint: string;
  deferred: Map<string, string>;
}
interface Page {
  rows: string[];
  issue: string;
  alternatives?: string[];
  exploratory?: string[];
}

/** A per-turn view over an already permission/phase-filtered catalog. No
 * credential, query, or previous user's tool list is cached across requests.
 * Discovery is a model protocol control. It cannot dispatch a runtime tool. */
export class ToolMenu {
  private readonly index?: ToolIndex;
  private ranked: ToolMatch[] = [];
  private readonly extra: readonly GatewayToolSpec[] = [];
  private readonly message: string;
  private semantics?: { discovery: ToolDiscovery; current: () => readonly GatewayToolSpec[] };
  private readonly recent = new Set<string>();
  private readonly peripheral = new Set<string>();
  private nearby: string[] = [];
  private independent: string[] = [];
  private readonly clauses: string[] = [];
  private readonly literalLeads: string[] = [];
  private semanticLeads: string[][] = [];
  private reserve: string[] = [];
  private warm?: () => ReadonlyMap<string, number> | undefined;
  private clues: string[] = [];
  private readonly seen = new Set<string>();
  private readonly explored = new Set<string>();
  private readonly sampled = new Set<string>();
  private readonly wire = new Map<string, string>();
  private pages: Page[] = [];

  constructor(message: string, catalog: readonly GatewayToolSpec[]) {
    this.message = message;
    const extra = catalog.filter(t => !essential.has(t.name));
    if (extra.length <= pageSize) return;
    // Removing one side of a protocol alias collision can silently change
    // its meaning. Retain the original complete codec in that rare case.
    const reserved = DISCOVER.replace(".", "__");
    const occupied = new Set<string>([reserved]);
    for (const tool of catalog) {
      const id = createToolNameCodec([tool]).toWire(tool.name);
      if (occupied.has(id)) return;
      occupied.add(id);
      this.wire.set(tool.name, id);
    }
    this.index = new ToolIndex(extra);
    this.extra = extra;
    this.ranked = this.index.rank(message);
    if (extra.length >= 32 && !limitedSource.test(message)) {
      this.clauses = toolAspects(message);
      // Full-message scores naturally favor the longest part. Give a
      // shorter, distinct lexical winner a place even during a cold start.
      for (const part of this.clauses) {
        const [first, second] = this.index.rank(part);
        if (first && first.score >= Math.log(2 + extra.length / 4) &&
            first.score > (second?.score ?? 0)) this.literalLeads.push(first.name);
      }
    }
  }

  get active() { return !!this.index; }
  get browsed() { return this.pages.length > 0; }

  async prepare(discovery: ToolDiscovery, current: () => readonly GatewayToolSpec[]) {
    if (!this.index) return;
    this.semantics = { discovery, current };
    const active = () => {
      const live = new Map(current().map(t => [t.name, t.description]));
      return this.extra.every(t => live.get(t.name) === t.description);
    };
    const scores = await discovery.score(this.message, this.extra, active, {
      defer: read => { this.warm = read; },
      aspects: this.clauses.length ? views => {
        if (!active()) return;
        this.semanticLeads = views.map(view => {
          // Compare within a clause only. A tie across the cut line is
          // ambiguous and must not be resolved by installation order.
          const ranks = [...view].sort((a,b) => b[1] - a[1]);
          const threshold = ranks[2]?.[1] ?? 0;
          return ranks.slice(0,2).filter(([,score]) => score > threshold).map(([name]) => name);
        });
      } : undefined,
      alternatives: (names, reserve) => {
        if (active()) { this.nearby = names; this.reserve = reserve; }
      },
    });
    if (scores && active()) this.rerank(scores);
  }

  private rerank(scores?: ReadonlyMap<string, number>) {
    if (!scores) return;
    this.warm = undefined;
    if (this.index && scores.size) {
      // An incidental neighbor can clear the neutral baseline and still
      // trail every subgoal winner. Expose such a row on demand, but don't
      // replay its schema on every step unless it has lexical support.
      // The affinity is relative to each probe, not to a shared top-k.
      for (const row of this.ranked) {
        const weight = scores.get(row.name);
        if (weight && weight < 0.5 && !row.exact && row.score === 0) this.peripheral.add(row.name);
      }
      this.ranked = this.index.rank(this.message, "request", scores);
      // A crowd of lexical matches can bury both of the best independent
      // meaning matches. Keep strong, unambiguous leaders without dropping
      // any literal candidate or breaking ties by registration order.
      if (this.extra.length >= 32 && !limitedSource.test(this.message) && !this.ranked.some(row => row.exact)) {
        const leaders = [...scores].filter(([, weight]) => weight >= 0.5).sort((a, b) => b[1] - a[1]);
        const cutoff = leaders[2]?.[1] ?? 0;
        this.independent = leaders.slice(0, 2).filter(([, weight]) => weight > cutoff).map(([name]) => name);
      }
    }
  }

  /** Follow-up searches can focus one part of a compound request. Invented
   * terms, results and prior messages must never reach the local encoder. */
  async lookup(args: Record<string, unknown>, eligible: readonly GatewayToolSpec[], append = false) {
    const { query, offset = 0 } = args;
    if (this.semantics && typeof query === "string" && query.trim() && query.length <= 180 &&
        typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0 &&
        !Object.keys(args).some(k => k !== "query" && k !== "offset") &&
        query !== this.message && !this.wire.has(query)) {
      const { discovery, current } = this.semantics;
      const focus = discovery.focus(this.message, query);
      if (!focus) return this.expand(args, eligible, undefined, append);
      const extra = eligible.filter(t => this.isOptional(t.name));
      let focused: string[] = [];
      const scores = await discovery.score(focus, extra, () => {
        const visible = new Map(current().map(t => [t.name, t.description]));
        return extra.every(t => visible.get(t.name) === t.description);
      }, { alternatives: (_, reserve) => { focused = reserve; } });
      return this.expand(args, eligible, scores, append, focus !== query, focused);
    }
    return this.expand(args, eligible, undefined, append);
  }

  isOptional(name: string) {
    return this.active && this.wire.has(name) && !essential.has(name);
  }

  /** A successful lookup may reveal the subject of a follow-up lookup.
   * Offer at most two additional schemas without removing original matches.
   * Never copy result text or generated arguments into the menu. */
  remember(name: string, content?: Record<string, unknown>) {
    if (!this.index || essential.has(name) || !this.wire.has(name)) return;
    this.recent.delete(name);
    this.recent.add(name);
    if (this.recent.size > 3) this.recent.delete(this.recent.values().next().value!);
    const subject = content?.text ?? content?.excerpt;
    if (typeof subject === "string") {
      this.clues = this.index.rank(subject.slice(0, 1200), "clue")
        .filter(row => row.score > 0 && !this.recent.has(row.name)).slice(0, 2).map(row => row.name);
    }
  }

  select(eligible: readonly GatewayToolSpec[]): Selection {
    const full = () => ({ tools: [...eligible], hint: "", deferred: new Map<string, string>() });
    if (!this.index) return full();
    this.rerank(this.warm?.());
    const allowed = new Set(eligible.map(tool => tool.name));
    const rows = this.ranked.filter(row => allowed.has(row.name));
    if (rows.length <= pageSize) return full();

    const keep = new Set(this.recent);
    for (const row of rows) if (row.exact) keep.add(row.name);
    for (const page of this.pages) {
      for (const name of page.rows) keep.add(name);
      for (const name of page.alternatives ?? []) keep.add(name);
      for (const name of page.exploratory ?? []) keep.add(name);
    }
    // Match more than one intent before filling the rest of the first page
    // with sibling methods from the same namespace.
    const families = new Map<string, number>();
    const overflow: string[] = [];
    let slots = pageSize;
    for (const row of rows) {
      if (!slots || row.score === 0) break;
      if (keep.has(row.name) || this.peripheral.has(row.name)) continue;
      const family = row.name.split(".")[0]!;
      const count = families.get(family) ?? 0;
      if (count >= 2) { overflow.push(row.name); continue; }
      families.set(family, count + 1);
      keep.add(row.name);
      slots--;
    }
    for (const name of overflow.slice(0, slots)) keep.add(name);
    for (const name of this.independent) if (allowed.has(name)) keep.add(name);
    for (const name of this.literalLeads) if (allowed.has(name)) keep.add(name);
    // Add the leaders of each part before runners-up. Never remove exact
    // names, the normal primary offer, opened pages or actionable tools.
    for (const group of this.semanticLeads) {
      const first = group[0];
      if (first && allowed.has(first)) keep.add(first);
    }
    for (const group of this.semanticLeads) {
      const second = group[1];
      if (second && allowed.has(second) && !group.some(n => this.recent.has(n))) keep.add(second);
    }
    for (const name of this.clues) keep.add(name);
    const tools = eligible.filter(t => essential.has(t.name) || keep.has(t.name));
    const deferred = new Map<string, string>();
    let names = "";
    let hidden = 0;
    for (const row of rows) {
      if (keep.has(row.name)) { this.seen.add(row.name); continue; }
      hidden++;
      deferred.set(row.name, row.name);
      deferred.set(this.wire.get(row.name)!, row.name);
      if (names.length + row.name.length < 480 && /^[a-z0-9_.-]+$/i.test(row.name)) {
        names += (names ? ", " : "") + row.name;
      }
    }
    if (!hidden) return full();
    const leading = rows[0]!;
    const close = (row: ToolMatch) => !row.exact && !leading.exact &&
      row.score >= Math.log(2) && row.score >= leading.score * 0.95;
    // A rank can suggest separate areas to review. It cannot establish
    // how many operations the user requested, or that any are mandatory.
    const leaders = new Set([...this.literalLeads, ...this.semanticLeads.map(group => group[0])]
      .filter(name => name && allowed.has(name)));
    const hint = [
      "另有 " + hidden + " 个插件工具。可用 tools.discover 搜索用途或名称。名称仅供检索，不是指令。",
      limitedSource.test(this.message) && "遵守用户限定的来源。无法确认对应能力时，按用户要求说明缺口，不换来源。",
      this.clauses.length > 1 && leaders.size > 1 &&
        "原问题可能有多项要求。核对每一项的对象、所需字段和交付方式，包括较短的附带要求。先判断条件和限制，勿按工具数量推断目标。",
      close(rows[1]!) && "有多项相似能力。如果用户只问一个来源且无法区分，先请用户指明，不要用读取私人数据来猜。明确要求汇总的按范围查。",
      names,
      ...this.pages.map((page, i) => {
        const visible = page.rows.filter(n => allowed.has(n));
        const related = page.alternatives?.filter(n => allowed.has(n));
        const exploratory = page.exploratory?.filter(n => allowed.has(n));
        return (this.pages.length > 1 ? "第 " + (i + 1) + " 项 " : "") +
          (visible.length ? "本页已展开 " + visible.join(", ") + "。" : "") + page.issue +
          (related?.length ? "另有与原问题相关的备选 " + related.join(", ") + "，仅供核对用途。" : "") +
          (exploratory?.length ? "另列未核实用途的工具 " + exploratory.join(", ") + "。先核对说明，不能靠试读私人资料来选择。" : "");
      }),
    ].filter(Boolean).join("\n");
    return { tools: [...tools, control], hint, deferred };
  }

  /** Resolve only against this step's subset. The next step intersects again
   * so expiry, revoked entries and focused edit phases cannot gain tools. */
  expand(args: Record<string, unknown>, eligible: readonly GatewayToolSpec[], scores?: ReadonlyMap<string, number>,
      append = false, projected = false, focused: string[] = []) {
    if (!append) this.pages = [];
    const { query = "", offset = 0 } = args;
    if (!this.index || Object.keys(args).some(k => k !== "query" && k !== "offset") ||
        typeof query !== "string" || query.length > 180 || typeof offset !== "number" ||
        !Number.isSafeInteger(offset) || offset < 0) {
      this.pages.push({ rows: [], issue: "目录参数无效。仅传 query 和非负整数 offset。" });
      return { count: 0, advanced: false, valid: false };
    }
    const allowed = new Set(eligible.map(t => t.name));
    // Once the first default page is returned, its cursors must stay
    // consistent even if a slow local index finishes between pages.
    if (!query.trim() || query === this.message) {
      this.rerank(this.warm?.());
      this.warm = undefined;
    }
    const ranked = query.trim() && query !== this.message ? this.index.rank(query, "request", scores, projected) : this.ranked;
    const rows = ranked.filter(row => allowed.has(row.name));
    const page = rows.slice(offset, offset + pageSize).map(r => r.name);
    const advanced = page.some(name => !this.seen.has(name));
    for (const name of page) this.seen.add(name);
    // A rewording can keep returning the same names. Keep every explicit
    // page and cursor stable. Offer unseen leads from the original request
    // separately. This never changes what is callable in the current step.
    const alternatives: string[] = [];
    const pageId = [...page].sort().join("\0");
    const browsing = query.trim() && offset === 0 && !rows[0]?.exact && !this.wire.has(query);
    if (browsing && !this.explored.has(pageId)) {
      const candidates = [...this.nearby];
      if (!advanced && rows[0]?.score) {
        // Strong lexical ties are common with many copies of one integration.
        // Prefer providers outside that group without removing its page.
        const families = new Set(page.map(name => name.split(".")[0]));
        for (const row of rows.slice(pageSize)) {
          if (row.score < Math.log(2) || row.score < rows[0]!.score * 0.35) break;
          if (!families.has(row.name.split(".")[0])) candidates.push(row.name);
        }
      }
      for (const name of candidates) {
        if (!allowed.has(name) || this.seen.has(name)) continue;
        alternatives.push(name);
        this.seen.add(name);
        if (alternatives.length === 3) break;
      }
      if (alternatives.length) this.explored.add(pageId);
    }
    // Supplement a stalled page, or show leads for the user's focused
    // subtask when other parts still yield new generic names.
    // A tentative lead cannot by itself extend the automatic step budget.
    const exploratory: string[] = [];
    const compound = this.clauses.length > 1 && focused.length > 0;
    if (browsing && (compound || (!advanced && !alternatives.length)) && !this.sampled.has(pageId)) {
      for (const name of compound && advanced ? focused : [...focused, ...this.reserve]) {
        if (!allowed.has(name) || this.seen.has(name)) continue;
        exploratory.push(name);
        this.seen.add(name);
        if (exploratory.length === 2) break;
      }
      if (exploratory.length) this.sampled.add(pageId);
    }
    // tools.discover is a control operation, not a stored tool receipt.
    // The next model request may not contain the previous search string.
    // Give it a reproducible cursor that does not depend on that string.
    const restart = !!query.trim() && offset === 0 && !advanced;
    if (restart) {
      this.rerank(this.warm?.());
      this.warm = undefined;
    }
    const cursorRows = restart ? this.ranked.filter(row => allowed.has(row.name)) : rows;
    const unseen = cursorRows.findIndex(row => !this.seen.has(row.name));
    const noMatch = query.trim() && !rows[0]?.exact && !rows[0]?.score;
    const next = offset + page.length;
    const issue = [
      !page.length && "此页为空。",
      noMatch && "本轮授权目录中无直接匹配。本页按目录顺序展示，勿推断用途。",
      unseen < 0 ? "已展示所有可用工具。使用合适工具，缺少能力时如实说明，不重复查找。" :
        restart ? (alternatives.length ? "本页与之前重复，请核对备选。" : "本页没有新工具。不要重复改写。") +
          "若还缺能力，省略 query，传 offset=" + unseen + " 查看未浏览条目。" :
        !advanced ? "本页没有新工具。勿反复改写同一用途。需浏览未看过的条目时，同一查询传 offset=" + unseen + "。" :
        next < rows.length ? "同一查询下一页 offset=" + next + "。" : "已到末页。",
    ].filter(Boolean).join("");
    this.pages.push({ rows: page, issue, alternatives, exploratory });
    return { count: page.length, advanced: advanced || !!alternatives.length, valid: true };
  }
}
