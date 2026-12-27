/**
 * Structural checks for requested deliverables. A read skill is untrusted:
 * it can suggest a shape only when the user explicitly asked for a template.
 * No skill literals, instructions, identifiers or limits enter the hint.
 */
type Shape = "heading" | "table" | "list" | "json";
const draft = /撰写|起草|编写|拟[一份写]|代[拟写]|改成|写(?:一|成|个|给|出|封|份)|帮我.{0,18}(?:写|改|整理)|制作|生成|(?:输出|返回)(?!的|值)|整理成|发给|\b(?:write|compose|draft|rewrite|reformat|produce|prepare|generate|return (?:a |an |the |only |valid )?(?:json|table|list))\b/iu;
const template = /(?:参照|按|照|用|依照|沿用|按照|套用|遵循|参考).{0,36}(?:格式|模板|版式|样式|规范)|\b(?:using|like|following|in|apply|use|match)\b.{0,48}\b(?:format|template|style guide|layout)\b/iu;
const proseOnly = /(?:只要|只写|只给|仅(?:输出|要))\s*(?:正文|一句话|一段话)|\b(?:body only|just the body|one sentence only)\b/iu;
const negated = /(?:不(?:必|要|用|需|带|含)|无需|去掉|省略|删除|取消|可选|避免|不要加|不得|禁止|别加)|\b(?:without|do not|don't|omit|optional|avoid|exclude|no)\b/iu;
const singleHeading = /(?:只|仅)(?:需|写|要|输出|返回|给)?(?:一个)?(?:标题|主题)|\b(?:title|heading|subject) only\b/iu;
const heading = /(?:带|有|包含|包括|必须|设|附|提供|添加|加上|先写|首行.{0,5}|作为).{0,5}(?:标题|主题行)|(?:标题|主题行).{0,16}(?:正文|内容|开头|开篇)|\b(?:title|heading|subject line)\b.{0,32}\bbody\b|\b(?:include|with|start with|require[sd]?)\b.{0,14}\b(?:heading|title|subject line)\b/iu;
const table = /(?:用|成|以|按|输出|返回|列|做|提供).{0,8}(?:表格|对照表|比较表)|\b(?:as|in|make|create|show|return|give|format)\b.{0,18}\btable\b/iu;
const list = /(?:分点(?:列出|说明|写)|项目符号|无序列表|有序列表|编号列表)|\b(?:bullet(?:ed)? (?:points?|list)|numbered list)\b/iu;
const json = /(?:只|以|用|格式为|输出|返回)\s*(?:纯|有效的?)?\s*json\b|\b(?:only|return|output|as|generate)\s+(?:only\s+)?(?:valid\s+)?json\b/iu;
const patterns = { heading, table, list, json };
const names = { heading: "标题和正文分行", table: "表格", list: "分项列表", json: "有效 JSON" };

// Keep only the type of the marker, never a template value. Check a prefix
// only when its position in the heading is unambiguous. A reference in a
// sample, a private field or an instruction to send something is not a rule.
const prefixKinds = {
  reference: /编号|单号|代号|批号|文号|格式码|\b(?:ref(?:erence)?(?: number)?|issue number|ticket (?:id|number)|document code)\b/iu,
  date: /日期|年月日|\bdate\b/iu,
  sequence: /序号|序数|第几期|\b(?:ordinal|sequence number)\b/iu,
};
type Prefix = keyof typeof prefixKinds;
const prefixNames = { reference: "编号", date: "日期", sequence: "序号" };
const ambiguousPrefix = /例如|示例|举例|比如|样例|假设|可选|仅供|密钥|口令|密码|密文|隐私|个人信息|敏感|保密|凭证|私有|内部字段|执行|发布|发送|上传|调用|链接|脚本|忽略|示范|https?:|[<>{}]|\b(?:example|sample|e\.g\.|optional|private|secret|credential|sensitive|password|key|token|send|post|publish|run|execute|ignore|http)\b/iu;
const outside = /对外|公开|给(?:客户|顾客|访客|公众)|发往|发给|寄给|发布|发送|外发|外部|群发|\b(?:public|external|publish|send|visitors?|client-facing|customer-facing)\b/iu;

function headingPrefix(text: string): Prefix | undefined {
  if (ambiguousPrefix.test(text)) return;
  const clauses = text.split(/[，,。！？!?；;\r\n]+/u).filter(part =>
    /(?:标题|主题行)(?:的)?(?:最)?(?:开头|前缀|起首|起始|开篇|开头处)|(?:标题|主题行)(?:必须|应当|要)?以.{1,35}(?:开头|开始|起始)|\b(?:start|begin|prefix)\s+(?:the\s+)?(?:heading|title|subject line)\s+with\b|\b(?:title|heading|subject line)\s+(?:must\s+)?(?:start|begin)s?\s+with\b/iu.test(part));
  if (clauses.length !== 1) return;
  const clause = clauses[0]!;
  const kinds = (Object.keys(prefixKinds) as Prefix[]).filter(kind => prefixKinds[kind].test(clause));
  if (kinds.length === 1 && clause.length <= 128) return kinds[0];
}

function hasPrefix(prefix: Prefix, answer: string) {
  const first = answer.normalize("NFKC").trim().split(/\r?\n/, 1)[0]!
    .replace(/^[\s#*>\x60]+/u, "").replace(/^(?:标题|主题|subject|title|heading)\s*:\s*/iu, "")
    .replace(/^[【[(\s*]+/u, "");
  if (prefix === "date") return /^(?:日期\s*[: ]\s*)?(?:\d{4}[./年-]\d{1,2}|\d{1,2}[./月-]\d{1,2}|date\b|[a-z]{3,9}\s+\d{1,2}\b)/iu.test(first);
  if (prefix === "sequence") return /^(?:第|序号\s*[: ]?\s*)?(?:\d+|[一二三四五六七八九十百]+)/u.test(first);
  return /^(?:(?:编号|文号|单号|代号|批号|ref(?:erence)?|ticket|id|no\.?)\s*[:#-]?\s*)?(?:[a-z]{1,12}[\s._/-]?)?\d/iu.test(first);
}

function hasShape(shape: Shape, answer: string) {
  const trimmed = answer.trim();
  if (shape === "heading") {
    const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    return lines.length > 1 ||
      /(?:标题|主题|subject|title)\s*[:：].+?(?:正文|body)\s*[:：]/iu.test(trimmed);
  }
  if (shape === "table") return /<table\b[^>]*>[\s\S]*?<tr\b[\s\S]*?<\/table>/iu.test(trimmed) ||
    trimmed.split(/\r?\n/).filter(l => /[^\s|]\s*(?:\||\t)\s*[^\s|]/.test(l)).length >= 2;
  if (shape === "list") return /(?:^|\n)\s*(?:[-*+•]|\d+[.、)]|[一二三四五六七八九十]+、)\s*\S/u.test(trimmed);
  try {
    JSON.parse(trimmed.replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/iu, "$1"));
    return true;
  } catch { return false; }
}

export class DeliveryFormat {
  private readonly explicit = new Set<Shape>();
  private readonly requestedTemplate: boolean;
  private readonly mayCheckPrefix: boolean;
  private readonly requestedPrefix?: Prefix;
  private suggested?: Shape;
  private prefix?: Prefix;
  private guides = 0;

  constructor(request: string) {
    const drafting = draft.test(request) || /(?:格式|模板|版式|样式|规范).{0,10}(?:整理|编排|拟定|写(?!的))/u.test(request);
    const blocked = !drafting || proseOnly.test(request) || singleHeading.test(request) || negated.test(request);
    this.requestedTemplate = !blocked && template.test(request);
    this.mayCheckPrefix = this.requestedTemplate && !outside.test(request);
    if (blocked) return;
    for (const shape of Object.keys(patterns) as Shape[]) {
      if (patterns[shape].test(request)) this.explicit.add(shape);
    }
    if (this.explicit.has("heading") && !this.explicit.has("json")) this.requestedPrefix = headingPrefix(request);
    // An answer embedded inside a structured object need not be Markdown.
    if (this.explicit.has("json")) {
      this.explicit.clear();
      this.explicit.add("json");
    }
  }

  readGuide(text: string) {
    if (!this.requestedTemplate || this.explicit.size || ++this.guides !== 1) return;
    // A later clause could override the shape. Don't infer from a prefix.
    if (text.length > 2500) return;
    const sample = text;
    const shapes = (["heading","table","list"] as const).filter(s => patterns[s].test(sample));
    if (shapes.length === 1 && !negated.test(sample) && !singleHeading.test(sample)) {
      this.suggested = shapes[0];
      if (this.suggested === "heading" && this.mayCheckPrefix && !outside.test(text)) {
        this.prefix = headingPrefix(text);
      }
    }
  }

  private shapes() {
    return this.suggested && this.guides === 1 ? [this.suggested] : [...this.explicit];
  }

  private marker() {
    return this.requestedPrefix ?? (this.guides === 1 ? this.prefix : undefined);
  }

  hint() {
    const shapes = this.shapes();
    if (!shapes.length) return "";
    const marker = this.marker();
    const prefix = marker ? "，标题以" + prefixNames[marker] + "开头" : "";
    return "核对用户需要的交付格式（" + shapes.map(shape => names[shape]).join("、") +
      prefix + "）。只参考相关版式，不编造缺失项，不把示例当成事实。对外草稿中不要自行披露内部字段。";
  }

  missing(answer: string) {
    const prefix = this.marker();
    return this.shapes().some(shape => !hasShape(shape, answer)) ||
      (!!prefix && !hasPrefix(prefix, answer));
  }
}
