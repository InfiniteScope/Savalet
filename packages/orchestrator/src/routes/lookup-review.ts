import { createHash } from "node:crypto";
import type { ToolCall, ToolResult } from "@savalet/contracts";
import type { ToolDescriptor } from "@savalet/tool-runtime";
import { receiptParts, requestedValues, typedValues } from "./lookup-receipt.ts";
import { DeliveryFormat } from "./delivery-format.ts";
import { LookupBindings } from "./lookup-bindings.ts";
import { requestsLocalEvidence } from "../web-intent.ts";

const reading = new Set(["catalog.read", "index.read", "knowledge.search", "knowledge.slice",
  "annotation.read", "dsh.search", "skill.read", "mcp.read", "mcp.discover"]);
const builtins = new Set(["catalog.query", "knowledge.search", "knowledge.slice", "knowledge.outline",
  "workspace.list_files", "workspace.search_files", "workspace.read_file", "workspace.aggregate",
  "changes.recent", "research.outline_read"]);
const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const bare = /^(?:好(?:的)?|已?(?:全部)?(?:完成|处理|查完|核对|查询完毕|执行完毕)|(?:all )?done|ok(?:ay)?|completed|checked)[\s.!。！]*$/iu;
const qualified = /未能|没有|未验证|待核实|不清楚|无法确认|提供一下|缺乏|暂未|尚未|查无|没拿到|未得到|没(?:有)?(?:查|搜|读|检索|找到|拿到|获取|取得)|未(?:查|搜|读|核|找到|获取|取得|返回|匹配|命中|确定|完成|提供|授权|执行)|查不到|找不到|缺少|缺失|不确定|无法|不能|不可用|失败|受限|无权限|不足以|请确认|请提供|暂无|无结果|\b(?:cannot|can't|couldn't|unable|missing|not (?:found|available|confirmed|verified|provided)|no (?:data|results?|match(?:es)?|records?|access)|not enough|could not|did not|no way|can you clarify|failed|unavailable|insufficient|which one)\b/iu;
const ask = /查|找|搜|核[实对]|检索|读取|查询|确认|告诉|给出|分别|列出|对比|多少|几[时点号月日]|哪些|哪[天里个辆年]|谁|何[时处]|[？?]|\b(?:find|check|verify|confirm|tell|list|look up|from|using|what|when|where|who|how many)\b/iu;
const inventory = /(?:有哪些|列出|支持|可用|能用).{0,12}(?:工具|技能|插件|扩展)|(?:工具|技能|插件|扩展).{0,10}(?:清单|列表|有哪些|能做什么|怎么用)|\b(?:list|which|what)\b.{0,26}\b(?:tools|skills|extensions|plugins)\b/iu;
const avoids = /(?:禁止|不要|(?<!分)别(?:查|用|去|搜)|不用|无需|不必|不可|仅使用|只用)|\b(?:do not|don't|without|avoid|skip|never|no tools)\b/iu;
const affirmative = /已(?:经)?(?:查|读|核对|确认|检索)|查到|找到了|显示|工具返回|根据.{1,50}结果|\b(?:i (?:read|checked|found|verified)|confirmed|according to|tool returned)\b/iu;
// Conditions, exclusions and formatting-only requests are not a checklist
// of independent reads. Never initiate a correction from a quoted example.
const conditional = /如果|若|只要|仅|只查|停止|结束|中止|终止|停下|就停|即停|别再|不再|才(?:用|查|读)|(?:否则|或者|二选一|排除|除外|无需查询|不查|忽略|举例|示例|改写|翻译|原样)|\b(?:if|unless|only|stop|halt|abort|until|then|either|or|exclude|except|instead|ignore|example|translate|rewrite|reformat|sort)\b/iu;
const lookupVerb = /查|检索|搜|读取|核[对实]|找出|对比|\b(?:lookup|look up|check|search|retrieve|verify|fetch|find|compare)\b/iu;
const key = (...items: unknown[]) => createHash("sha256").update(JSON.stringify(items)).digest("hex");

const codeRequest = /编号|编码|代码|单据号|序列号|标识(?:符)?|识别码|代号|凭单号|单号|批号|\b(?:identifiers?|serial(?: numbers?)?|ids?|reference numbers?|codes?)\b/iu;
const codes = /(?<![a-z0-9_-])(?=[a-z0-9_-]{3,36}(?![a-z0-9_-]))(?=[a-z0-9_-]*[a-z])(?=[a-z0-9_-]*\d)[a-z0-9]+(?:[-_][a-z0-9]+)*(?![a-z0-9_-])/giu;
function identifiers(text: string) {
  return new Set(normalize(text).match(codes) ?? []);
}

export type LookupGap = "library" | "items" | "source" | "empty" | "description" | "fields" | "answer" | "format" | "citations" | "omitted";

export function answerReviewOnly(gap: LookupGap) {
  return gap === "fields" || gap === "answer" || gap === "format" || gap === "citations" || gap === "omitted";
}

export function correctionHint(gap: LookupGap) {
  if (gap === "citations") return "上一稿中有数值或直接引语与所引片段不符。用已有正文逐项核对原问题，保留有依据的结论及对应 [ev_xxx]，无法确认的说明缺口。不要调用工具。";
  if (gap === "omitted") return "逐项核对已有资料，保留每个已核实的答案，说明各项缺失的依据。不要调用工具。";
  if (gap === "library") return "上一份草稿没有取得所需的本机资料。请用本轮提供的原生工具调用查证，正文中的调用示例不会执行。";
  if (gap === "format") return "刚才的草稿可能缺少用户要求的格式。沿用已核实的内容，只调整答复，不执行操作。";
  if (gap === "fields") return "按用户指定的字段逐项对照已有回执，刚才的答复可能遗漏或写错了原始编号、数值或时间。只写相关且可核实的值，冲突或缺失要说明。";
  if (gap === "answer") return "请直接回答用户点名的事项，逐项核对已有工具结果。不要只说已完成。";
  const reason = gap === "items" ? "用户列出的对象还有未查项。先核对哪些已有证据、哪些只翻过目录。" :
    gap === "description" ? "刚才只浏览了工具目录，尚未取到实际结果。" :
    gap === "empty" ? "所查工具尚未返回可核实的正文。" : "用户点名的来源还没有实际读取回执。";
  return reason + "核对原任务，如有合适的已授权读取工具，只补缺项，勿重复失败参数。无匹配、存在歧义或受限时如实说明，禁止猜测。";
}

/** Per-request outcome journal. Descriptions, call IDs, aliases, refusals,
 * empty results and duplicates are never counted as new facts. Decisions can
 * prompt a review, but cannot select a tool, supply arguments or authorize it. */
export class LookupReview {
  private readonly readers = new Set<string>();
  private readonly extensions = new Set<string>();
  private readonly required = new Set<string>();
  readonly library: boolean;
  private libraryAttempted = false;
  private libraryFailed = false;
  private readonly attempted = new Set<string>();
  private readonly read = new Set<string>();
  private readonly responses = new Set<string>();
  private readonly identifiers = new Set<string>();
  private readonly values = new Map<string, string | undefined>();
  private readonly bindings: LookupBindings;
  private readonly positions = new WeakMap<ToolCall, number>();
  private readonly repeatRequested: boolean;
  private readonly request: string;
  private readonly format: DeliveryFormat;
  private readonly provided: Set<string>;
  private readonly requestedCodes: boolean;
  private readonly enumerate: boolean;
  private readonly factual: boolean;
  private readonly independent: boolean;
  private readonly handles = new Set<string>();
  private readonly summaries = new Set<string>();
  private readonly unavailable = new Set<string>();
  // All state is local to this turn. Only a wire name from an actual offer
  // and a controller-assigned status may cross into the assistant summary.
  private readonly executions: Array<{ tool: string; outcome: string }> = [];
  private readonly failedReads = new Set<string>();
  private skipped = 0;
  private catalog = 0;
  private repeats = 0;
  private checked = 0;
  private data = 0;
  private lastWasPage = false;
  private retriedRead = false;
  private retriedAnswer = false;
  private answerHint = "";
  private omissions:number[] = [];

  constructor(message: string, tools: readonly ToolDescriptor[], allowLibrary = true) {
    this.library = allowLibrary && tools.some(t => t.name === "knowledge.search" && t.action === "knowledge.search") &&
      requestsLocalEvidence(message);
    const request = this.request = normalize(message);
    this.bindings = new LookupBindings(message);
    this.repeatRequested = /再查|复查|重新|刷新|多次|[两二三四五\d]次|每隔|轮询|实时|连续|跟踪|监测|监控|变化|重试|反复|\b(?:twice|repeat\w*|refresh\w*|again|recheck\w*|monitor\w*|poll\w*|live|changes?|retry|times)\b/iu.test(request);
    this.format = new DeliveryFormat(request);
    this.factual = (ask.test(request) || lookupVerb.test(request) || codeRequest.test(request)) && !inventory.test(request);
    this.requestedCodes = this.factual && codeRequest.test(request);
    this.enumerate = /逐(?:项|条|个|一)|全部|分别|依次|各自|所有|每(?:件|个|项|条)|\b(?:all|each|both|every)\b/iu.test(request);
    this.independent = !avoids.test(request) && !conditional.test(request) && !inventory.test(request) &&
      this.factual && this.bindings.size > 1 &&
      (this.enumerate || (lookupVerb.test(request) && /[、，,；;。\n]|和|与|以及|同时|\b(?:and|also)\b/iu.test(request)));
    this.provided = this.requestedCodes ? identifiers(request) : new Set();
    for (const { name, action } of tools) {
      if (!reading.has(action)) continue;
      this.readers.add(name);
      if (!builtins.has(name)) this.extensions.add(name);
    }
    if (this.factual && !avoids.test(request)) {
      // Explicit registered names in a multi-source request have stronger
      // provenance than a guessed association inferred from a tool label.
      if (this.enumerate && lookupVerb.test(request) && !conditional.test(request)) {
        const literal = new Set(request.match(/[a-z0-9]+(?:[-_.]+[a-z0-9]+)+/g));
        for (const name of this.extensions) if (literal.has(name)) this.required.add(name);
      }
      const direct = /(?:请|要|麻烦|帮我|务必)?(?:用|使用|从|通过|在|调用|查询|核对|读取|查一下)\s*(?:我的|本地|这个|已授权的)?\s*(dsh|mcp|技能)|\b(?:via|use|using|in|from|through|query|check)\s+(?:the |my )?(dsh|mcp|skill)\b/giu;
      for (const m of request.matchAll(direct)) {
        const next = request.slice(m.index + m[0].length).match(/^(?:\s*(?:和|及|与|、|以及|\band\b|&)\s*(?:dsh|mcp|技能|skill\b))+/iu)?.[0];
        for (const source of [m[1] ?? m[2], ...(next?.match(/dsh|mcp|技能|skill/giu) ?? [])]) {
          const name = source === "dsh" ? "dsh.search" : source === "mcp" ? "mcp.read" : "skill.read";
          if (this.extensions.has(name)) this.required.add(name);
        }
      }
    }
  }

  get engaged() { return !!(this.library || this.required.size || this.checked || this.catalog); }
  get count() { return this.responses.size; }
  get candidates() { return this.handles.size; }
  get verifying() { return this.retriedRead || this.retriedAnswer; }
  get summaryOnly() { return this.retriedAnswer; }
  missingSubjects(answer:string, passages:Iterable<string>) {
    if (!this.independent || !this.enumerate || /[?？]$/.test(answer)) return false;
    this.omissions = this.bindings.omitted(answer, passages);
    return this.omissions.length > 0;
  }
  canRead(name: string) { return this.readers.has(name); }
  extension(name: string) { return this.extensions.has(name); }
  position(call: ToolCall) { return this.positions.get(call); }

  /** Some gateways cannot replay native tool messages without a provider
   * signature or private reasoning. Use the same minimal state for all three
   * protocols. Never turn arguments, return text or external IDs into an
   * assistant message. Full observations stay in the untrusted data block. */
  transcript() {
    if (!this.executions.length) return "";
    return this.bindings.hint() + "本轮我已实际执行以下读取（按顺序，工具名只作标识）。" +
      JSON.stringify({ executed: this.executions.length, calls: this.executions.slice(-16),
        ...(this.skipped ? { skipped_retries: this.skipped } : {}) }) +
      " 下方是这些调用的返回值。核对已有结果，能回答的直接交付，只查尚缺的内容。";
  }

  private fingerprint(call: ToolCall) {
    return key(call.tool_name, Object.keys(call.arguments).sort().map(k => [k, call.arguments[k]]));
  }

  /** Equality only, never used to replay a returned value. Short-lived
   * handles are re-authorized on each actual read, including a refresh. */
  echoKey(call: ToolCall) {
    if (!this.factual || this.repeatRequested || call.arguments_parse_error || !this.extension(call.tool_name)) return;
    return this.fingerprint(call);
  }

  failureKey(call: ToolCall, result: ToolResult) {
    return key(this.fingerprint(call), result.content.reason_code);
  }

  hasSibling(call: ToolCall, batch: readonly ToolCall[]) {
    const failed = this.fingerprint(call);
    return batch.slice(batch.indexOf(call) + 1).some(c => !c.arguments_parse_error &&
      this.readers.has(c.tool_name) && this.fingerprint(c) !== failed);
  }

  // A second source can be requested explicitly but not yet proposed by
  // the model. Leave it a normal turn, never synthesize a follow-up call.
  hasPendingSource(call: ToolCall, result: ToolResult, eligible: readonly {name: string}[]) {
    if (!this.enumerate || this.required.size < 2 || !this.required.has(call.tool_name) ||
        call.arguments_parse_error || this.directory(call, result) || result.status !== "failed" ||
        !["IPC_TIMEOUT", "IPC_NETWORK_ERROR", "DSH_UNAVAILABLE", "DSH_BUSY", "MCP_UNAVAILABLE"].includes(String(result.content.reason_code))) return false;
    if (conditional.test(this.request)) return false;
    return eligible.some(({name}) => this.required.has(name) && !this.attempted.has(name));
  }

  // A failing page cannot prevent a sibling lookup or its answer. Only
  // suppress the exact arguments that failed twice, until new progress.
  stopRetry(call: ToolCall) {
    if (this.extensions.has(call.tool_name)) this.failedReads.add(this.fingerprint(call));
  }

  skipRetry(call: ToolCall) {
    if (!this.failedReads.size || !this.extensions.has(call.tool_name) ||
        !this.failedReads.has(this.fingerprint(call))) return false;
    this.skipped++;
    return true;
  }

  invalidate() { this.failedReads.clear(); }

  browse(advanced: boolean) {
    if (this.extensions.size === 0) return;
    this.catalog++;
    this.lastWasPage = true;
    this.repeats = advanced ? 0 : this.repeats + 1;
  }

  directory(call: ToolCall, result: ToolResult) {
    const {tool_name: name, arguments: args} = call;
    return (name === "skill.read" || name === "mcp.read") && (args.discover === true || args.summary === true ||
      (name === "mcp.read" && !args.tool) || Array.isArray(result.content.candidates) || Array.isArray(result.content.tools));
  }

  /** Return a stable digest only when substantive content was received.
   * The caller may use it for progress and observation retention, never ACL. */
  note(call: ToolCall, result: ToolResult, wire?: string) {
    const name = call.tool_name;
    if (this.library && (name === "knowledge.search" || name === "knowledge.slice")) {
      this.libraryAttempted = true;
      if (result.status !== "success") this.libraryFailed = true;
    }
    if (!this.extensions.has(name)) return;
    const args = call.arguments;
    if (this.directory(call, result)) {
      const before = this.candidates;
      const rows = result.content.candidates ?? result.content.tools;
      if (result.status === "success" && Array.isArray(rows)) for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        const id = row.tool ?? row.name;
        if (typeof id === "string" && id) this.handles.add(key(name,row.service ?? args.service,id));
      }
      const summaries = this.summaries.size;
      if (args.summary === true && result.status === "success" && typeof result.content.text === "string" &&
          result.content.text.trim()) {
        this.summaries.add(key(name, result.content.alias ?? args.name, result.content.text));
      }
      this.browse(this.candidates > before || this.summaries.size > summaries);
      return;
    }
    this.lastWasPage = false;
    this.checked++;
    this.attempted.add(name);
    const pos = name !== "skill.read" && !call.arguments_parse_error ? this.bindings.position(args) : undefined;
    if (pos) this.positions.set(call, pos);
    this.answerHint = "";
    const passages = result.status === "success" ? receiptParts(result.content) : [];
    if (this.independent && name !== "skill.read" && !call.arguments_parse_error &&
        (result.status === "success" || (result.status === "failed" && result.content.reason_code !== "INVALID_ARGUMENTS"))) {
      this.bindings.record(args, passages);
    }
    const record = (outcome: string) => {
      if (wire && /^[A-Za-z0-9_-]{1,64}$/.test(wire)) this.executions.push({ tool: wire, outcome });
    };
    if (result.status !== "success") {
      record(result.status === "failed" ? "failed" : "not_completed");
      if (result.status !== "failed" || result.content.reason_code !== "INVALID_ARGUMENTS") this.unavailable.add(name);
      return;
    }
    this.unavailable.delete(name);
    if (!passages.length) {
      record("no_verified_data");
      return;
    }
    this.read.add(name);
    const target = name === "mcp.read" ? [args.service,args.tool] :
      name === "skill.read" ? result.content.alias ?? args.name : undefined;
    const digest = key(name, target, pos, passages);
    if (this.responses.has(digest)) {
      record("same_result");
      this.repeats++;
      return digest;
    }
    record(result.truncated || result.content.truncated ? "partial" : name === "skill.read" ? "guide" : "returned_data");
    this.invalidate();
    this.repeats = 0;
    this.responses.add(digest);
    if (name === "skill.read") {
      this.format.readGuide(passages.length === 1 && !result.truncated && !result.content.truncated ? passages[0]! : "");
    }
    if (name !== "skill.read") this.data++;
    if (this.factual && name !== "skill.read" && passages.length === 1 && !result.truncated && !result.content.truncated) {
      const passage = passages[0]!;
      const fields = requestedValues(this.request, passage);
      if (pos && this.enumerate) this.bindings.note(pos, passage, fields);
      for (const [label,value] of fields) {
        // More than one distinct value for the same field may be a revision,
        // conflict or separate subject. Do not force stale fields back in.
        const k = key(label), v = key(value);
        this.values.set(k, this.values.has(k) && this.values.get(k) !== v ? undefined : v);
      }
      // A single short receipt for an explicitly requested code is a
      // conservative signal. Never carry raw fields into a corrective prompt.
      if (this.requestedCodes && passage.length <= 320 && (codeRequest.test(passage) || passage.split(/\s+/).length <= 2)) {
        const values = [...identifiers(passage)].filter(v => !this.provided.has(v));
        if (values.length === 1) {
          this.identifiers.add(key(values[0]));
          if (pos && this.enumerate) this.bindings.noteCode(pos, passage, values[0]!);
        }
      }
    }
    return digest;
  }

  /** This goes after the actual observations. The menu is an offer for the
   * next action. It is never a checklist of actions to replay. Retain no
   * arguments or untrusted return strings in the controller message. */
  hint(includeChecklist = true) {
    const items = includeChecklist && this.independent && this.extensions.size &&
      (this.bindings.started || this.catalog || lookupVerb.test(this.request))
      ? this.bindings.coverage() : "";
    return items + this.guidance();
  }

  private guidance() {
    if (this.answerHint) return this.answerHint;
    if (this.failedReads.size) return "已暂停连续失败的相同读取。保留已有成果，优先交付能核实的部分。仅补查其他目标或使用不同依据，仍有缺项请说明。";
    if (this.repeats) return "刚才的查询没有带来新内容。对照已有回执逐项答复，只补未核实的部分，不重复同一页或同一结果。";
    if (this.lastWasPage && !this.responses.size) return "上一步是工具目录。取事实需实际调用相符的读取工具。若目录无合适项或用户仅问清单，直接说明。";
    if (this.read.has("skill.read") && !this.data && this.factual && (this.requestedCodes || this.required.size > 1)) return "已读的是技能说明。需要核实的事实仍应从获准的实际资料取得，不要把范例当作个人记录。";
    if ([...this.values.values()].includes(undefined)) return "同名字段出现不同值，请核对对象、来源和时序。无法判定时列出差异，不要自行取舍。";
    const format = this.responses.size ? this.format.hint() : "";
    if (format) return format;
    if (!this.data) return "";
    return [
      "已列出本轮已经执行的读取。若结果齐全，请直接回答。",
      this.lastWasPage && "新展开的目录只用来找尚缺的能力，注意结合先前的回执。",
      this.unavailable.size && "有来源不可用。若获准的替代来源已足够，不重试故障来源。",
    ].filter(Boolean).join("");
  }

  gap(answer: string, otherSource: boolean, localEvidence = otherSource): LookupGap | undefined {
    if (!this.engaged) return;
    const text = normalize(answer);
    const limited = qualified.test(text);
    const unsupportedCode = !this.data && !otherSource && this.requestedCodes &&
      text.split(/[。.！!?？;\n]/u).some(sentence => !qualified.test(sentence) &&
        [...identifiers(sentence)].some(id => !this.provided.has(id)));
    const clarification = /[?？]$/.test(text) || /请(?:先)?(?:指明|选择|指定|澄清)|\b(?:please specify|clarify|which one)\b/iu.test(text);
    // A catalog, a web hit, or an unsupported claim of "nothing found"
    // cannot stand in for a local read. Accept an honest empty result.
    if (this.library && !localEvidence && !clarification && (!this.libraryAttempted || !limited)) return "library";
    // A disclaimer about one source cannot close a separate, unattempted
    // request. Never insist on a retry of a refusal or a failed target.
    if (!otherSource && !clarification && !this.unavailable.size) {
      const browsedOnly = this.catalog && !this.checked && this.enumerate && lookupVerb.test(this.request) &&
        (this.candidates > 0 || !limited);
      if (this.independent && (this.bindings.started || browsedOnly) && this.bindings.pending.length) return "items";
      if (this.enumerate && this.required.size > 1 && this.attempted.size && !conditional.test(this.request) &&
          [...this.required].some(name => !this.attempted.has(name))) return "source";
    }
    // A caveat on a third subject cannot excuse a demonstrably wrong
    // assignment between two verified ones.
    if (!otherSource && !clarification && this.bindings.check(answer) === "swapped") return "fields";
    if ((limited || clarification) && !unsupportedCode) return;
    const missingFormat = this.responses.size > 0 && this.format.missing(answer);
    if (!this.factual) return missingFormat ? "format" : undefined;
    if ([...this.required].some(name => !this.read.has(name))) return "source";
    if (!this.data && !otherSource &&
        (unsupportedCode || bare.test(text) || (!this.read.has("skill.read") && affirmative.test(text)))) {
      if (this.checked) return "empty";
      if (this.catalog) return "description";
    }
    if (bare.test(text)) return "answer";
    if (!otherSource && this.bindings.check(answer)) return "fields";
    if (this.values.size) {
      const included = new Set([...typedValues(text)].map(v => key(v)));
      if ([...this.values.values()].some(v => v && !included.has(v))) return "fields";
    }
    if (this.identifiers.size && !otherSource) {
      const included = new Set([...identifiers(text)].map(id => key(id)));
      // A multi-hop answer may legitimately omit intermediary IDs.
      const missing = [...this.identifiers].filter(id => !included.has(id));
      if (missing.length && (this.enumerate || missing.length === this.identifiers.size)) return "fields";
    }
    if (missingFormat) return "format";
    return;
  }

  /** An answer-only retry can fail for network reasons. Only retain a
   * partial draft if it includes a checked value and no contradictory ID. */
  partial(answer: string, english: boolean) {
    if (this.bindings.check(answer) === "swapped") return "";
    let verified = false;
    if (this.requestedCodes) {
      for (const code of identifiers(answer)) {
        if (this.provided.has(code)) continue;
        if (!this.identifiers.has(key(code))) return "";
        verified = true;
      }
    }
    const fields = new Set(this.values.values());
    for (const v of typedValues(answer)) if (fields.has(key(v))) verified = true;
    return verified ? this.finish("fields", answer, english, false) : "";
  }

  retry(gap: LookupGap, hasAction: boolean) {
    if (gap === "library" && this.libraryFailed) return false;
    const summarize = answerReviewOnly(gap);
    if (summarize ? this.retriedAnswer : (this.verifying || this.unavailable.size || !hasAction)) return false;
    this.retriedAnswer = summarize;
    this.retriedRead = !summarize;
    this.answerHint = correctionHint(gap) + (gap === "format" ? this.format.hint() : "");
    if (gap === "omitted") this.answerHint += "按问题中对象首次出现的顺序，上一稿未逐项说明的序号为 " + this.omissions.join("、") + "。";
    return true;
  }

  finish(gap: LookupGap, text: string, english: boolean, otherSource: boolean) {
    if (gap === "library") {
      const note = english ? "I couldn't verify this against the requested local sources." :
        "这次未能从指定的本机资料中核实答案。";
      return otherSource || this.data ? text + "\n\n" + note : note;
    }
    // Preserve a usable draft. WORK_INCOMPLETE is reported outside it.
    if (gap === "format") return text;
    if (gap === "citations") return text + "\n\n" + (english
      ? "Some figures or quotations could not be verified against their cited passages."
      : "部分数值或引语与所引片段未能核对，请查看原文。");
    if (gap === "omitted") return text + "\n\n" + (english
      ? "I couldn't verify a separate answer for items " + this.omissions.join(", ") + "."
      : "按问题中的对象顺序，第 " + this.omissions.join("、") + " 项尚未逐一核对。");
    if ((gap === "items" || gap === "fields") && !otherSource && this.bindings.check(text) === "swapped") {
      return english ? "I couldn't reliably match the results to the requested items." : "本轮未能可靠核对各项与结果的对应关系。";
    }
    // Do not let a conclusion grounded only in a catalog escape. Preserve
    // other useful, independently verified work on partial completion.
    const unsupported = (gap === "description" || gap === "empty" || gap === "source" || gap === "items") && !this.data && !otherSource;
    const mismatch = gap === "fields" && !otherSource && this.identifiers.size > 0 &&
      [...identifiers(text)].some(id => !this.provided.has(id) && !this.identifiers.has(key(id)));
    if (unsupported || mismatch || gap === "answer") return english
      ? "I couldn't verify the requested details from the available results. The lookup is incomplete."
      : "本轮没有取得足以核对所问内容的结果，查询尚未完成。";
    const note = gap === "fields" ? (english ? "Some requested fields could not be verified." : "部分所需字段未能核对。")
      : (english ? "I couldn't confirm all the requested sources." : "本轮未能核对全部指定来源。");
    if (gap === "items") {
      const positions = this.bindings.pending.join(english ? ", " : "、");
      return text + "\n\n" + (english ? "No read was verified for request items " + positions + "." :
        "按原问题中的对象顺序，第 " + positions + " 项尚无可核对的读取记录。");
    }
    return text + "\n\n" + note;
  }
}
