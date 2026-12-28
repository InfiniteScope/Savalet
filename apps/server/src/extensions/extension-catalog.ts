import { randomBytes } from "node:crypto";
import type { ToolResult } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";
import { ToolIndex, type ToolDiscovery } from "@savalet/tool-runtime";
import type { Reader } from "./mcp.ts";
import type { Connection, ExtensionStore, Skill, Vendor } from "./store.ts";
import type { TextResource } from "./text-resources.ts";

type Text = TextResource & { kind: "skill" | "prompt"; grant: Skill | Vendor; alias: string };
type Endpoint = { grant: Connection; reader: Reader; service: string; tool: string };
type Item = Text | Endpoint;
type Row<T> = { item: T; score: number; exact: number; relevant: boolean };
const batch = 6;

export function textItems(grants: (Skill | Vendor)[]): Text[] {
  const items: Text[] = [];
  for (const grant of grants) {
    for (const resource of grant.kind === "skill" ? [grant] : grant.resources) {
      items.push({ ...resource, grant, alias: "@" + (items.length + 1) });
    }
  }
  return items;
}

export function readerItems(servers: Connection[]): Endpoint[] {
  const items: Endpoint[] = [];
  // A handle copied from an earlier message must never resolve to a new service.
  const suffix = servers.length ? "-" + randomBytes(6).toString("hex") : "";
  servers.forEach((grant, i) => {
    for (const reader of grant.readers) {
      items.push({ grant, reader, service: "@s" + (i + 1) + suffix, tool: "@t" + (items.length + 1) + suffix });
    }
  });
  return items;
}

function label(item: Item) {
  return "reader" in item ? { name: item.grant.name + ":" + item.reader.name, description: item.reader.description }
    : { name: item.name, description: item.grant.kind === "vendor" ? item.grant.name + " " + item.description : item.description };
}

// Even a short description can be an instruction. Only release the label and
// snippet inside an audited, untrusted observation. Never use the server URL.
export function snippet(value: string) {
  return redactText(value).replace(/(?:https?|file):\/\/\S+|[\w.+-]+@[\w.-]+\.\w+/gi, "<redacted>")
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 120).replace(/[\uD800-\uDBFF]$/, "");
}

function candidate({ item, exact, relevant }: Row<Item>) {
  const match = !relevant ? "none" : exact ? "exact" : "related";
  const { name, description } = label(item);
  const info = { label: snippet(name), description: snippet(description), match };
  return "reader" in item
    ? { service: item.service, tool: item.tool, needs_query: !!item.reader.field, ...info }
    : { name: item.alias, kind: item.kind, ...info };
}

export function ambiguous(rows: Row<Item>[]) {
  const [first, next] = rows;
  return !!first && !!next?.relevant && first.exact === next.exact && next.score >= first.score * 0.85;
}

// Keep one index, the turn ranking and the most recent filter, not one per page.
// Ranks never determine handles. Grants can only disappear from this snapshot.
export function extensionCatalog<T extends Item>(items: T[], store: ExtensionStore, message: string, signal: AbortSignal) {
  let grants = new Set(items.map(item => item.grant));
  const shown = new Set<T>();
  function live() {
    if (signal.aborted) return [];
    for (const grant of grants) if (!store.active(grant)) {
      items = items.filter(item => store.active(item.grant));
      grants = new Set(items.map(item => item.grant));
      break;
    }
    return items;
  }
  let cache: {
    index: ToolIndex; byName: Map<string, T>; initial?: Row<T>[]; query?: string; filtered?: Row<T>[];
  } | undefined;
  let semantic: { snapshot: T[]; scores: ReadonlyMap<string, number> } | undefined;
  let warm: (() => ReadonlyMap<string, number> | undefined) | undefined;
  let local: ToolDiscovery | undefined;
  async function prepare(discovery: ToolDiscovery) {
    local = discovery;
    const snapshot = live();
    if (!snapshot.length) return;
    const query = message.trim().normalize("NFKC").toLowerCase();
    const labels = snapshot.map(label);
    // A shared literal without any disambiguator stays ambiguous. Don't
    // let a vector turn a request for a service into one for a specific tool.
    if (query && labels.filter(row =>
      (row.name + " " + row.description).normalize("NFKC").toLowerCase().includes(query)).length > 1) return;
    const scores = await discovery.score(message, labels, () => live() === snapshot,
      { descriptionOnly: "reader" in snapshot[0]!, defer: read => { warm = read; } });
    if (scores?.size && live() === snapshot) {
      semantic = { snapshot, scores };
      cache = undefined;
    }
  }
  function rank(query = message, refined?: ReadonlyMap<string, number>, projected = false) {
    const active = live();
    if (query === message && warm) {
      const scores = warm();
      if (scores && live() === active) {
        warm = undefined;
        if (scores.size) {
          semantic = { snapshot: active, scores };
          cache = undefined;
        }
      }
    }
    if (!cache || cache.byName.size !== active.length) {
      const labels = active.map(label);
      cache = { index: new ToolIndex(labels), byName: new Map(labels.map(({ name }, i) => [name, active[i]!])) };
    }
    const state = cache;
    if (query === message && state.initial) return state.initial;
    if (state.filtered && state.query === query) return state.filtered;
    const text = query.slice(0, 4096);
    const normalized = text.normalize("NFKC").toLowerCase();
    // A reader may have the same name at several services. Prefer the named
    // service and reader together. Match ASCII ids at boundaries, including
    // namespaced vendor--resource ids, not substrings of unrelated words.
    const ids = new Set(normalized.match(/[a-z0-9]+(?:[-_.]+[a-z0-9]+)*/g));
    const named = (name: string) => {
      const key = name.normalize("NFKC").toLowerCase();
      return /^[a-z0-9._-]+$/.test(key) ? ids.has(key) : normalized.includes(key);
    };
    const scores = semantic?.snapshot === active && query === message ? semantic.scores : refined;
    const rows = state.index.rank(text, "request", scores, projected).map(({ name, score, exact: idMatch }) => {
      const item = state.byName.get(name)!;
      const exact = "reader" in item
        ? Number(named(item.grant.name)) * 2 + Number(named(item.reader.name))
        : Number(idMatch);
      return { item, score, exact, relevant: false };
    }).sort((a, b) => b.exact - a.exact || b.score - a.score);
    // Generic words repeated across the catalog should not advertise a match.
    // Weaker rows remain available for browsing.
    const best = rows[0];
    // log(2) is the IDF for a term in half the entries. A singleton
    // catalog cannot provide this contrast, so retain its only overlap.
    const floor = rows.length === 1 ? Number.EPSILON : Math.log(2);
    if (best) for (const row of rows) {
      row.relevant = row.exact === best.exact && (row.exact > 0 || row.score >= floor) &&
        row.score >= best.score * 0.5;
    }
    if (query === message) state.initial = rows;
    else { state.query = query; state.filtered = rows; }
    return rows;
  }

  async function discover(args: Record<string, unknown>): Promise<ToolResult> {
    const query = typeof args.query === "string" ? args.query : message;
    let refined: ReadonlyMap<string, number> | undefined;
    const snapshot = live();
    const focus = local && snapshot.length && query !== message && cache?.query !== query
      ? local.focus(message, query) : undefined;
    if (local && focus) {
      refined = await local.score(focus, snapshot.map(label), () => live() === snapshot,
        { descriptionOnly: "reader" in snapshot[0]! });
      if (live() !== snapshot) refined = undefined;
    }
    const rows = rank(query, refined, !!focus && focus !== query);
    if (query === message) warm = undefined; // Freeze the order behind next_offset.
    const offset = Number(args.offset ?? 0);
    const page = rows.slice(offset, offset + batch);
    const candidates = page.map(candidate);
    const before = shown.size;
    for (const row of page) shown.add(row.item);
    // Keep explicit query pagination unchanged. When a rephrase returns
    // exactly the same handles, also give a way back to a fresh page of
    // the original user request without replaying the model's wording.
    const stalled = page.length && shown.size === before && offset === 0 && !rows[0]?.exact;
    let resume: { unseen_offset: number | null } | undefined;
    if (stalled) {
      const first = rank().findIndex(row => !shown.has(row.item));
      warm = undefined;
      resume = { unseen_offset: first < 0 ? null : first };
    }
    const next = offset + candidates.length;
    const more = next < rows.length;
    return {
      call_id: "", status: "success", evidence_ids: [], truncated: more,
      content: { source: "external", untrusted: true, total: rows.length, ambiguous: ambiguous(rows),
        matched: rows.filter(row => row.relevant).length, candidates, ...(more ? { next_offset: next } : {}), ...resume },
    };
  }
  return { live, rank, discover, prepare };
}

export type SkillCatalog = ReturnType<typeof extensionCatalog<Text>>;
export type McpCatalog = ReturnType<typeof extensionCatalog<Endpoint>>;
