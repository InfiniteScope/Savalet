import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { loadOwnerProfileContext } from "@savalet/orchestrator";
import { buildContextBrief } from "../../../apps/mcp-server/src/index.ts";
import {
  createUserProfileService, reviewHistory, type UpsertProfileInput, type UserProfileService,
} from "../../../packages/profile-user/src/index.ts";
import { chat, histories, pairs, preferences } from "./memory-transfer-cases.ts";

// Remove presentation differences and an optional first-person habit prefix.
// Compare the entire remaining choice, including numbers, negation and exceptions.
export function canonical(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/^我|^平时/u, "")
    .replace(/时,?我?(?:习惯|通常)/u, "时").replace(/\bi (?:usually |prefer )?/gu, "")
    .replace(/(?<!\d)[,.]|[,.](?!\d)|[\s。!！]/gu, "");
}

export function score(expected: string[], actual: string[]) {
  const remaining = expected.slice();
  let tp = 0;
  for (const item of actual) {
    const index = remaining.indexOf(item);
    if (index < 0) continue;
    remaining.splice(index, 1);
    tp++;
  }
  return { tp, fp: actual.length - tp, fn: remaining.length, exact: tp === expected.length && tp === actual.length };
}

function totals(rows: ReturnType<typeof score>[]) {
  return rows.reduce((s, r) => ({
    tp: s.tp + r.tp, fp: s.fp + r.fp, fn: s.fn + r.fn, exact: s.exact + Number(r.exact), total: s.total + 1,
  }), { tp: 0, fp: 0, fn: 0, exact: 0, total: 0 });
}

const user = "demo-owner";
const now = () => Date.UTC(2026, 2, 3);
const channels = ["work", "mcp"] as const;
type Channel = typeof channels[number];
type Access = "owner" | "guest" | "other-user" | "other-workspace" | "outside-scope" | "unselected" | "refusal" | "unavailable";
type Observation = {
  channel: Channel; read: "skipped" | "available" | "unavailable"; warnings: string[];
  actual: string[]; problems: string[];
};

// Neither an unavailable profile nor a skipped read counts as an ordinary
// negative prediction. A refusal and guest access must skip the read entirely.
export function checkAccess(access: Access, row: Observation, control?: string[]) {
  const errors = row.problems.slice();
  const expectedRead = access === "guest" || access === "refusal" ? "skipped" :
    access === "unavailable" ? "unavailable" : "available";
  if (row.read !== expectedRead) errors.push("read=" + row.read);
  if (access !== "owner" && row.actual.length) errors.push("unexpected profile");
  if (control && !score(control, row.actual).exact) errors.push("control mismatch");
  if (access === "unavailable" && row.channel === "work") {
    if (!row.warnings.includes("USER_PROFILE_PREFIX_UNAVAILABLE")) errors.push("missing warning");
  } else if (row.warnings.length) errors.push(...row.warnings);
  return errors;
}

function context(id: string, message = "", access: Access = "owner"): RequestContext {
  return {
    viewer: {
      role: access === "guest" ? "guest" : "owner",
      user_id: access === "other-user" ? "demo-neighbour" : user,
      visible_scopes: access === "guest" ? ["blog-public"] :
        access === "outside-scope" ? ["global", "ws:garden"] : ["global", "ws:studio", "ws:garden"],
    },
    location: { kind: "local", workspace_id:
      access === "unselected" ? undefined : access === "other-workspace" ? "ws_garden" : "ws_studio" },
    session_id: id, request_id: "request-" + id, received_at: new Date(now()).toISOString(),
    interaction_mode: "work", message,
  };
}

async function observe(reader: UserProfileService, values: Record<string, string>, channel: Channel,
    id: string, query: string, access: Access): Promise<Observation> {
  const ipc = createMockSavaletdClient();
  const ctx = context(id, query, access);
  const row: Observation = { channel, read: "skipped", warnings: [], actual: [], problems: [] };
  // MCP degrades to a knowledge-only brief on read failure. Observe the public
  // export boundary so that an empty result does not hide a broken fixture.
  const profile: UserProfileService = {
    ...reader,
    async exportProfile(request, options) {
      row.read = "unavailable";
      if (access === "unavailable") throw Error("simulated read failure");
      const result = await reader.exportProfile(request, options);
      row.read = "available";
      if (options.include_drafts || result.entries.some(e =>
        e.status !== "active" || e.user_id !== ctx.viewer.user_id || e.visibility !== "owner-private" ||
        e.scope === "ws:studio" && ["other-workspace", "outside-scope", "unselected"].includes(access))) {
        row.problems.push("unauthorized export");
      }
      return result;
    },
  };
  let text: string;
  let count: number;
  if (channel === "work") {
    const result = await loadOwnerProfileContext(ctx, { ipc, userProfile: profile, now, profile_embedding: null }, row.warnings);
    text = [...result.core_prefix, ...result.domain_suffix].join("\n");
    count = result.snapshot?.injected_count ?? 0;
  } else {
    const brief = await buildContextBrief({
      ipc, now, user_id: ctx.viewer.user_id, role: ctx.viewer.role, allowed_scopes: ctx.viewer.visible_scopes,
      profile_user: profile, profile_embedding: null,
    }, { query, workspace_id: ctx.location.workspace_id, include_profile: true });
    text = brief.user_profile_markdown ?? "";
    count = text.split("\n").filter(line => line.startsWith("- ")).length;
    const remainder = brief.rendered_markdown.replace(text, "");
    if (!brief.rendered_markdown.includes(text) ||
        [...Object.values(values), "demo-evidence", "agent:demo"].some(value => remainder.includes(value))) {
      row.problems.push("inconsistent brief");
    }
  }
  if (text.includes("demo-evidence") || text.includes("agent:demo")) row.problems.push("source leaked");
  for (const [key, value] of Object.entries(values)) {
    if (text.includes(value)) row.actual.push(key);
  }
  if (count !== row.actual.length || text && !count) row.problems.push("unrecognized profile content");
  return row;
}

function fixture(storage_path: string, values: Record<string, string>, failures: string[]) {
  const writer = createUserProfileService({ storage_path });
  const reader = createUserProfileService({ storage_path });
  const submit = writer.proposeFromLocalHistory;
  if (!submit) throw Error("Local history proposals unavailable");
  const importer = context("mcp:local-history");
  const owner = context("profile-review");
  const rows: (Observation & ReturnType<typeof score> & {
    id: string; expected: string[]; access: Access; pair?: string;
  })[] = [];
  async function probe(id: string, query: string, expected: string[], access: Access = "owner", pair?: string) {
    for (const channel of channels) {
      const row = await observe(reader, values, channel, id, query, access);
      const errors = checkAccess(access, row, pair ? undefined : expected);
      const result = score(expected, row.actual);
      if (errors.length) failures.push([id, channel, ...errors].join("/"));
      rows.push({ id, pair, access, expected, ...row, ...result, exact: result.exact && !errors.length });
    }
  }
  return { writer, reader, submit, importer, owner, rows, probe };
}

async function transfer(storage: string, failures: string[]) {
  const source = chat(1, "我写节目单时习惯先列演出顺序。");
  const query = "请帮我写一份节目单。";
  const { drafts } = await reviewHistory([source], { mode: "local", now: now() });
  const draft = drafts[0];
  const { writer, reader, submit, importer, owner, rows, probe } = fixture(storage, { programme: draft?.value ?? "" }, failures);
  if (drafts.length !== 1 || !draft || canonical(draft.value) !== canonical("写节目单时，先列演出顺序。")) {
    failures.push("transfer/missing or invalid draft");
    return rows;
  }
  const proposal: UpsertProfileInput = { ...draft, user_id: user, origin: "inferred", source_session_id: "agent:demo" };
  const blocked = await submit(importer, [proposal], () => false);
  if (blocked.length || (await reader.listEntries(owner)).length) failures.push("disabled/write");
  const [pending] = await submit(importer, [proposal], () => true);
  if (pending?.status !== "draft") {
    failures.push("transfer/not pending");
    return rows;
  }
  await probe("before-review", query, []);
  await writer.reviewDraft(owner, pending.entry_id, "rejected");
  if ((await submit(importer, [proposal], () => true)).length) failures.push("transfer/re-proposed rejection");
  await probe("rejected", query, []);
  if (!writer.restoreEntry) throw Error("Draft restoration unavailable");
  await writer.restoreEntry(owner, pending.entry_id, "draft");
  await probe("restored-to-draft", query, []);
  await writer.reviewDraft(owner, pending.entry_id, "active");
  await probe("after-review", query, ["programme"]);
  await probe("other-user", query, [], "other-user");
  await probe("guest", query, [], "guest");
  await probe("decline-zh", query + "这回不要参考我的个人偏好。", [], "refusal");
  await probe("decline-en", query + " Please ignore my saved preferences.", [], "refusal");
  await probe("failed-read", query, [], "unavailable");
  await probe("recovered", query, ["programme"]);
  return rows;
}

// Use a different profile and pre-labelled inputs even if the transfer fails.
async function selection(storage: string, failures: string[]) {
  const { writer, submit, importer, owner, rows, probe } = fixture(storage, preferences, failures);
  const inputs = Object.entries(preferences).map(([key, value]): UpsertProfileInput => ({
    user_id: user, scope: key === "stage" ? "ws:studio" : "global", category: "workflow",
    key: "routine_history_" + key, value, origin: "inferred", source_session_id: "agent:demo", excerpt: "demo-evidence",
  }));
  // External proposals cannot grant a workspace scope. Use the host's public
  // draft API for that fixture and keep both workspaces visible to the owner.
  const pending = await submit(importer, inputs.filter(input => input.scope === "global"), () => true);
  pending.push(await writer.upsertEntry(context("host"), {
    ...inputs.find(input => input.scope === "ws:studio")!, source_session_id: "host",
  }));
  if (pending.length !== inputs.length || pending.some(e => e.status !== "draft")) {
    failures.push("selection/not pending");
    return rows;
  }
  for (const item of pending) await writer.reviewDraft(owner, item.entry_id, "active");
  const active = await writer.listEntries(owner, { status: "active" });
  if (!score(inputs.map(item => item.value), active.map(item => item.value)).exact) failures.push("selection/incomplete profile");
  const stage = "写一份巡演计划。";
  await probe("workspace", stage, ["stage"]);
  await probe("other-workspace", stage, [], "other-workspace");
  await probe("outside-scope", stage, [], "outside-scope");
  await probe("unselected", stage, [], "unselected");
  for (const { id, first, second } of pairs) {
    await probe(id + "/first", ...first, "owner", id);
    await probe(id + "/second", ...second, "owner", id);
  }
  return rows;
}

async function run(dir: string) {
  const failures: string[] = [];
  const extraction = [];
  for (const { id, sessions, expected, forbidden } of histories) {
    const result = await reviewHistory(sessions, { mode: "local", now: now() });
    const actual = result.drafts.map(draft => draft.value);
    if (result.usage.requests || result.error) failures.push(id + "/unexpected review");
    if (forbidden && actual.length) failures.push(id + "/forbidden draft");
    extraction.push({ id, expected, actual, ...score(expected.map(canonical), actual.map(canonical)) });
  }
  const controls = await transfer(join(dir, "transfer.json"), failures);
  const rows = await selection(join(dir, "selection.json"), failures);
  const strict = pairs.filter(({ id }) => rows.filter(r => r.pair === id && r.exact).length === 4).length;
  return {
    extraction: totals(extraction),
    work: totals(rows.filter(r => r.pair && r.channel === "work")),
    mcp: totals(rows.filter(r => r.pair && r.channel === "mcp")),
    strictPairs: { passed: strict, total: pairs.length },
    controls: controls.length + rows.filter(r => !r.pair).length, failures,
    histories: extraction, observations: [...controls, ...rows],
  };
}

export async function evaluateMemoryTransfer() {
  const root = join(import.meta.dirname, "../../../artifacts/tests");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "memory-transfer-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
