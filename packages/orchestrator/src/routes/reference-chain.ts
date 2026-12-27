import type { RequestContext, ToolCall, ToolResult } from "@savalet/contracts";
import { checkRelativePathSafety, redactText } from "@savalet/policy-core";

// Only an explicit instruction to follow a sequence. A mention of a
// dependency, a list of files or a request for a review isn't sufficient.
const FOLLOW = /(?:沿着?|顺着?|跟随|依次|逐[一份个级条]|循着?)[^，。；\n]{0,36}(?:引用|链接|指向|指针|下一|后继|链条|链路|\bnext\b)|\b(?:follow|traverse|trace)\b[^.;\n]{0,48}\b(?:links?|references?|chain|pointers?|next)\b/i;
const CONDITIONAL = /如果|假如|若|除非|条件|遇到|遇见|碰到|仅当|仅在|否则|一旦|最多|至多|仅限|止于|停止|中止|终止|为止|前\s*[\d一二三四五六七八九十]+[个份页]|(?:不要|不得|别|仅|只|勿|禁止|不能|无需|不许|不用|不准)(?:再|继续|自动)?(?:读|看|打开|跟|沿|访问|查)|\b(?:if|unless|except|when|condition(?:al)?|otherwise|provided that|stop|only|never|skip|avoid|limit|first \d+|up to|not|don['’]t)\b/i;
const OUT_OF_SCOPE = /\\|:\/\/|(?:^|[\s"'=(])(?:[./~]\/|[a-z]:|www\.)|\b(?:https?|file|data|ws):|workspace[_ -]?id|\bws_[\w-]+|工作区编号|分区编号|(?:^|\/)\.\.(?:\/|$)/im;
const PRIVATE = /(?:private|secret|token|password|credentials?|passwd|api[_-]?key|system32|appdata|windows|user_profile|savalet\.local|隐私|私密|私人|密码|密钥|凭据)/i;
const NAME = /^(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.(?:md|markdown|txt|json)$/iu;
const POINTER = /^(?:next(?:[ _-]?(?:file|path|link|ref|reference|node|document))?|下一(?:份|个|篇|条|步|站|节)(?:文件|资料|文档|节点|路径)?|后继(?:文件|节点|路径)?)$/i;

function safeName(path: string) {
  return path.length <= 240 && NAME.test(path) && !PRIVATE.test(path) &&
    checkRelativePathSafety(path).allowed && redactText(path) === path;
}

// A prose citation can inform a stalled model, never schedule a tool.
// Anchor the path at a reference marker so adjacent Han text cannot
// become part of the filename. Every file mention must agree.
function citedPath(body: string) {
  if (CONDITIONAL.test(body) || OUT_OF_SCOPE.test(body) || /[{}]|(?:不要|禁止|请勿|不可|不必|无需|勿|别)(?:参|见|引用)/.test(body)) return;
  const files=body.match(/[\p{L}\p{N}_-]\.[a-z][a-z\d]{0,12}\b/giu);
  if (!files) return;
  const marker=/(?:\]\(|(?:参考|参阅|参见|详见|另见|引用|指向|链接(?:至|到)?|\b(?:see(?: also)?|refer to|references?)\b)[ \t]*[:：]?[ \t]*["'“「《（(\x60]?)([\p{L}\p{N}_.\/-]+?\.[a-z][a-z\d]{0,12})(?=$|[\s,;，。；、！？)）"'”」》\x60]|\.(?:\s|$))/giu;
  const links=[...body.matchAll(marker)];
  const path=links[0]?.[1];
  if (path && links.length===files.length && links.every(match=>match[1]===path) && safeName(path)) return path;
}

// A single labelled field, not a filename found anywhere in prose. Ambiguous
// documents, conditions, other references and non-local links go to the model.
function successor(body: string) {
  if (CONDITIONAL.test(body) || OUT_OF_SCOPE.test(body) ||
      [...body.matchAll(/[\p{L}\p{N}_-]\.[a-z][a-z\d]{0,12}\b/giu)].length !== 1) return;
  if (/[{}]/.test(body)) {
    try {
      // JSON.parse silently keeps the last occurrence of a duplicate key.
      // The raw text has already been checked for backslash escapes.
      if ([...body.matchAll(/"([^"]+)"\s*:/g)].filter(field=>POINTER.test(field[1]!)).length!==1) return;
      const parsed: unknown = JSON.parse(body);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const pointers = Object.entries(parsed).filter(([name]) => POINTER.test(name));
      const value: unknown = pointers[0]?.[1];
      return pointers.length === 1 && typeof value === "string" && safeName(value) ? value : undefined;
    } catch { return; }
  }
  let next: string | undefined;
  for (const field of body.split(/[\n;；,，。|]/)) {
    const match = /^(?:[-*]\s+)?["'\x60]?([^:：="'\x60]{1,24}?)["'\x60]?\s*[:：=]\s*["'\x60]?([^"'\x60\s]+)["'\x60]?$/.exec(field.trim()) ??
      /^\[([^\]]+)\]\(([^)]+)\)$/.exec(field.trim());
    if (!match || !POINTER.test(match[1]!)) continue;
    if (next || !safeName(match[2]!)) return;
    next = match[2];
  }
  return next;
}

// Derived only from a direct read. Keep the edge with its observation so
// eviction, denial and invalidation also retire the edge.
export interface ReferencePage {
  path: string;
  next?: string;
}

export function referenceChain(ctx: RequestContext, inputs: ReadonlySet<string>, outputs: ReadonlySet<string>) {
  const workspace_id = ctx.location?.workspace_id;
  if (!workspace_id || ctx.viewer.role !== "owner" || ctx.interaction_mode !== "work" || ctx.strict_grounding ||
      ctx.session_window?.attachments_context || inputs.size > 1 || !FOLLOW.test(ctx.message) ||
      CONDITIONAL.test(ctx.message) || OUT_OF_SCOPE.test(ctx.message)) return;
  const key = (path:string) => process.platform === "win32" ? path.toLowerCase() : path;
  const excluded = new Set([...outputs].map(key));
  const visited = new Set<string>();
  const reads = new Map<string, ReferencePage | undefined>();
  const trail:string[] = [];
  let expected: string | undefined;
  function inspect(call: ToolCall, result: ToolResult, visible = true): ReferencePage | undefined {
    if (call.tool_name !== "workspace.read_file" || call.arguments.workspace_id !== workspace_id ||
        typeof call.arguments.rel_path !== "string") return;
    // Keep no bodies. An incomplete, conflicting or evicted read of the
    // next file calls for a model decision, not an implicit refresh.
    const name = key(call.arguments.rel_path);
    const duplicate = reads.has(name);
    reads.set(name, undefined);
    const {rel_path, content, start_line, start_column, end_line, total_lines} = result.content;
    if (duplicate || !visible || call.arguments_parse_error || result.status !== "success" || result.truncated ||
        result.content.truncated || result.content.source !== undefined || result.next_cursor || result.content.next_cursor || result.evidence_ids.length ||
        result.content.workspace_id !== workspace_id ||
        typeof rel_path !== "string" || call.arguments.rel_path !== rel_path || !safeName(rel_path) ||
        typeof content !== "string" || start_line !== 1 || (start_column ?? 1) !== 1 ||
        typeof total_lines !== "number" || end_line !== total_lines || total_lines !== content.split("\n").length) return;
    const page = {path:rel_path,next:successor(content)};
    reads.set(name,page);
    return page;
  }
  function isEntry({path}:ReferencePage) {
    const literal = new RegExp("(?<![\\w./-])" + path.replaceAll(".", "\\.") + "(?![\\w/-]|\\.[a-z])", "u");
    return literal.test(ctx.message) && (!inputs.size || inputs.has(path)) && !excluded.has(key(path));
  }
  // A batch can include listings and reads in any order. Start from one
  // requested entry (or the exact pending edge), never from discovery.
  // Reuse a visible successor only when its own direct read is unambiguous.
  function advance(fresh:readonly ReferencePage[], visible:readonly ReferencePage[]):ToolCall | undefined {
    if (!fresh.length || (visited.size && !expected) || !fresh.every(page=>visible.includes(page))) return;
    const entries = fresh.filter(page=>expected ? page.path===expected : isEntry(page));
    if (entries.length!==1) return;
    let page = entries[0]!;
    while (true) {
      const {path,next} = page;
      expected = undefined;
      if (visited.has(key(path)) || reads.get(key(path))!==page || !visible.includes(page)) return;
      visited.add(key(path));
      trail.push(path);
      if (!next || visited.has(key(next)) || excluded.has(key(next)) ||
          next.slice(0,next.lastIndexOf("/")+1) !== path.slice(0,path.lastIndexOf("/")+1)) return;
      if (!reads.has(key(next))) {
        expected = next;
        // A candidate read only. The normal loop still owns step and tool
        // limits, cancellation, authorization, auditing, trace and observations.
        return {call_id:"follow_reference_"+visited.size,tool_name:"workspace.read_file",arguments:{workspace_id,rel_path:next}};
      }
      const prior = reads.get(key(next));
      if (!prior || prior.path!==next) return;
      page = prior;
    }
  }
  function follow(call: ToolCall, result: ToolResult) {
    const page = inspect(call,result);
    if (page) return advance([page],[page]);
  }
  // Reconstruct only the visible chain from the user's entry. A listing,
  // an unrelated page or an evicted/invalidated read cannot supply an edge.
  function suggest(calls:readonly ToolCall[], visible:readonly ReferencePage[], read:(path:string)=>string|undefined) {
    const entry=trail[0];
    if (!entry) return;
    let path=entry;
    const root=path.slice(0,path.lastIndexOf("/")+1);
    const seen=new Set<string>();
    while (!seen.has(path)) {
      const page=reads.get(key(path));
      if (!page || page.path!==path || !visible.includes(page)) return;
      seen.add(path);
      const next=page.next ?? citedPath(read(path) ?? "");
      if (!next || !next.startsWith(root) || excluded.has(key(next))) return;
      if (!reads.has(key(next))) {
        if (calls.some(c=>c.tool_name==="workspace.read_file" && c.arguments.workspace_id===workspace_id &&
            typeof c.arguments.rel_path==="string" && seen.has(c.arguments.rel_path))) return {source:path,path:next};
        return;
      }
      path=next;
    }
  }
  return Object.assign(follow,{inspect,advance,trail,suggest});
}
