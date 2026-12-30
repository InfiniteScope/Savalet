import type { SqliteEmbeddingEndpoint, UserProfileEntry } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";
import { operation, sameOperation, singular } from "./preference-action.ts";
import { preferenceCondition, requestSituation, type PreferenceCondition } from "./preference-condition.ts";
import { localEmbeddingUrl, scorePreferenceQuestion } from "./semantic.ts";
import { matchingQuery } from "./preference-query.ts";

type Choice = { subject: string; field: string };
type Answer = { entry: UserProfileEntry; choices: Map<string, string>; match: "direct"; property: string };
type Reading = Choice & { prompt: string; action: string; answer: Answer };

// Bound extra parsing separately from ordinary selection. A reading needs at
// most three descriptors and one private probe in the 32-row local batch.
// Abstain on overflow rather than choosing among a prefix of the profile.
const MAX_INSPECTED = 128;
const MAX_READINGS = 8;

const norm = (s: string) => s.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ").replace(/[。.!?]$/u, "");
const canonical = (s: string) => norm(s).replace(/[a-z]+/gu, w => w.endsWith("ys") ? w : singular(w));
const han = (s: string) => /\p{Script=Han}/u.test(s);

function mark(text: string, name: string) {
  if (!/^[\p{L}\p{N} -]{2,52}$/u.test(name)) return text;
  if (han(name)) return text.replaceAll(name, "@");
  const word = name.endsWith("y") ? name.slice(0, -1) + "(?:y|ies)" : name + "(?:es|s)?";
  return text.replace(new RegExp("(?<![a-z0-9_])" + word + "(?![a-z0-9_])", "gu"), w => canonical(w) === name ? "@" : w);
}
const has = (text: string, name: string) => mark(text, name) !== text;

// "给我介绍几种常见花卉" and "How do I ...?" are ordinary tasks. Require
// the speaker, the standing choice and the question independently.
export function personalQuestion(query: string) {
  if (query.length > 160 || /[\r\n]/u.test(query)) return false;
  const s = norm(query);
  if (!/(?<![给帮替对向让])我(?!们)|\b(?:i|my)\b/u.test(s) ||
      !/什么|哪|几|多少|怎么|怎样|如何|啥|多.|谁|\b(?:which|what|how|where|when|who)\b/u.test(s)) return false;
  if (/^(?:请|麻烦|帮我|给我)*(?:介绍|列举|推荐|生成|改写)|^(?:please )?(?:list|write|recommend|describe|show me)\b/u.test(s)) return false;
  if (!/通常|平常|经常|常用|常选|常常|习惯|偏[好爱]|平时|一般|一贯|一向|一直|喜欢|每次|我的?默认|总是|惯例|来着|惯用|往往|以往|\b(?:prefer(?:ence|red)?|like|favou?r(?:ite)?|tend|usual(?:ly)?|typical(?:ly)?|regularly|normally|always|often|generally|my default)\b/u.test(s)) return false;
  if (/[?;。!"“”‘’「」@#]|\.(?: |$)|为什么|假设|举例|解释|翻译|转述|引用|改写|假如|如果|别人|同事|朋友|同学|他[的们]|她|不要|不用|临时|本次|这次|改用|改成|不再|\b(?:why|should|can i|about|if|rewrite|translate|quote|explain|example|template|someone|other|he|she|his|her|them|their|they|friend|colleague|not|without|ignore|don't|skip|switch|instead|except|never|(?:does|do|did|has|have|will|would) my|my [a-z -]+['’]s)\b/u.test(s)) return false;
  return redactText(query) === query;
}

// The visible label can omit qualifications in the approved sentence.
function missingQualifier(trigger: string, subject: string, query: string) {
  if (!has(trigger, subject) || has(query, trigger)) return false;
  const [prefix, suffix] = mark(trigger, subject).split("@").map(s => s.trim());
  if (suffix && /^(?:in|for|at|before|during|on|with|from|to) |期间|之[前后]|以[前后]|时/u.test(suffix) && !query.includes(suffix)) return true;
  const before = prefix?.replace(/ (?:my|the|an?)$/u, "");
  if (!before || query.includes(before)) return false;
  if (!han(before)) return before.includes(" ") && !/^[a-z]+ (?:to|on|at|for|in)$/u.test(before);
  return /[年月日周季晨夜晚]|临时|仅限|只在/u.test(before) || before.length > 2 && !/^(?:给自己|我的|我)[买选做用]$/u.test(before);
}

function identify(entry: UserProfileEntry, query: string, prop?: Choice, condition?: PreferenceCondition): Choice | undefined {
  const text = canonical(entry.value);
  const [topic = "", detail = ""] = canonical(entry.label ?? "").split(/\s*·\s*| (?=\p{Script=Han})/u);
  const title = canonical(prop?.subject ?? topic).replace(/^(?:我的|my )/u, "");
  const field = canonical(prop?.field ?? detail);
  const trigger = condition?.described ? canonical(condition.trigger) : "";
  if (has(query, title) && (prop || has(text, title))) {
    if (missingQualifier(trigger, title, query)) return;
    // In "专栏主题我一直用…", a title of "主题" still requires "专栏".
    const prefix = text.slice(0, text.indexOf(title));
    if (!field && han(title) && /^[\p{Script=Han}]{2,12}$/u.test(prefix) &&
        !/我|在|当|用|给|常|会/u.test(prefix) && text.startsWith(prefix + title + "我")) {
      return has(query, prefix) ? { subject: prefix, field: title } : undefined;
    }
    return { subject: title, field };
  }
  if (trigger && has(text, trigger) && has(query, trigger)) return { subject: trigger, field };
  const shared = (s: string) => has(text, s) && has(query, s) && !missingQualifier(trigger, s, query);
  if (han(title)) {
    // Preserve the entire compound around an optional possessive particle.
    const name = title.replaceAll("的", "");
    if (name.length >= 2 && name.length <= 20 && has(text, title) && !missingQualifier(trigger, title, query)) {
      if (query.includes(name)) return { subject: name, field };
      for (let i = 1; i < name.length; i++) {
        for (const particle of ["的", "常用的", "常用"]) {
          const phrase = name.slice(0, i) + particle + name.slice(i);
          if (query.includes(phrase)) return { subject: phrase, field };
        }
      }
    }
    if (/^(?:做|制作)/u.test(trigger) && has(query, title) && has(text, trigger) && !condition?.audience) {
      const requested = operation(title);
      if (requested && sameOperation(requested.family, "produce") &&
          requested.object === trigger.replace(/^(?:制作|做)/u, "")) return { subject: title, field };
    }
    const object = /^(?:制作|做)(.+?)(?:时|的时候)$/u.exec(title)?.[1] ?? /^选购(.+)$/u.exec(title)?.[1];
    if (object && shared(object)) return { subject: object, field };
  } else {
    // An explicit gerund can name a compound object. Never match an
    // arbitrary suffix, for example "bag" in place of "travel bag".
    const gerund = /^[a-z-]+ing (.+)$/u.exec(title)?.[1];
    const noun = gerund?.split(/\b(?:of|for|on|in|to|at) /u).at(-1)?.replace(/^(?:my |the |an? )/u, "").trim()
      ?? trigger.replace(/^(?:for |on |during |each |every |at |a |an |the |my |[a-z]+ to )+/u, "");
    if (noun.length >= 3 && shared(noun)) {
      const head = /^(?:an? |the |my )?([a-z-]+) for /u.exec(gerund ?? "")?.[1];
      return { subject: noun, field: field || (head && has(text, head) ? head : "") };
    }
    const reverse = /^([a-z-]+) ([a-z-]+ing)$/u.exec(title);
    if (reverse && has(text, title) && has(query, reverse[2] + " " + reverse[1])) return { subject: reverse[2] + " " + reverse[1], field };
  }
  const activity = trigger || title;
  if (!activity || !has(text, activity)) return;
  const op = condition?.operation ?? requestSituation(activity).operation;
  if (!op?.object || !has(query, op.object)) return;
  const from = activity.indexOf(op.word), requested = operation(query);
  if (from >= 0 && requested && sameOperation(op.family, requested.family)) {
    const swapped = activity.slice(0, from) + requested.word + activity.slice(from + op.word.length);
    if (has(query, swapped)) return { subject: swapped, field };
  }
  if (!from && sameOperation(op.family, "produce") && has(query, "做" + op.object)) return { subject: "做" + op.object, field };
}

function stage(s: string) {
  if (/先|开场|开头|开篇|开始|第一|\b(?:first|open|start|begin)\b/u.test(s)) return "first";
  if (/最后|末尾|收尾|结尾|\b(?:last|close|end|finish)\b/u.test(s)) return "last";
}

function conflicts(prompt: string, action: string, field: string) {
  if (/谁|\bwho\b/u.test(prompt)) return true;
  if (stage(prompt) && stage(action) && stage(prompt) !== stage(action)) return true;
  if (/几点|哪里|哪儿|\b(?:where|what time)\b/u.test(prompt) && /时长|\bduration\b/u.test(field)) return true;
  if (/多少|几(?!点)|\bhow (?:many|much)\b/u.test(prompt) &&
      !/[零一二三四五六七八九十百千两多半\d]|\b(?:number|count|quantity|one|two|three|four|five|several|few)\b/u.test(field + action)) return true;
  const object = /[把将]([\p{Script=Han}]{2})/u.exec(prompt);
  return !!object && /[把将]/u.test(action) && !action.includes(object[1]!);
}

function reading(entry: UserProfileEntry, choices: Map<string, string>, query: string, positive: string,
    condition?: PreferenceCondition, prop?: Choice): Reading | undefined {
  const { value, label } = entry;
  if (value.length > 220 || (label?.length ?? 0) > 64 || redactText(value) !== value || label && redactText(label) !== label) return;
  const c = condition ?? (prop ? preferenceCondition(entry) : undefined);
  if (c?.source || c?.teaching || c?.audience && !has(query, canonical(c.audience)) ||
      c?.purpose && (c.described || !c.audience || !has(canonical(value), canonical(c.audience)))) return;
  const text = norm(value);
  if (/只在|只有|仅在|仅限|除非|除了|否则|如果|他人的|同事|朋友|不再|不喜欢|不是|\b(?:unless|except|only|if|but|not|without|never|friend|colleague|other|someone|their|his|her|don't)\b/u.test(text)) return;
  const pair = identify(entry, query, prop, c);
  if (!pair || !has(positive, pair.subject)) return;
  const { subject, field } = pair;
  const prompt = mark(query, subject).replace(/\b(?:for|on|at|in|of|to)?\s*(?:my|an?|the)?\s*@/gu, " ")
    .replace(/我的?|平时|平常|一般|通常|习惯|喜欢|总是|每次|偏[好爱]|一直|的时候|的|总会|都|[@,]|\b(?:do i|i|my|the|a|an|like|generally|prefer|normally|typically|always|usually|tend to|favou?r|for)\b/gu, "")
    .replace(/\s+/gu, " ").trim();
  const body = mark(c?.described && !/^不/u.test(c.action) ? norm(c.action) : text, subject);
  const action = body.replace(/^[^,]{0,12}@(?:的时候|时|的)?,?(?=.{3})/u, "")
    .replace(/\b(?:on|at|in|for|to|with|of|by|during|when|before|after) (?:an? |the |my |every )?@$/u, "")
    .replace(/^(?:i )?(?:usually |normally |typically |always |prefer |tend to )*/u, "")
    .replace(/^(?:我|一向|一般|习惯|平时|的|通常|总是|喜欢|偏好|每次|都){1,4}/u, "").replaceAll("@", "").trim();
  if (!prompt || !action || field === subject || conflicts(prompt, action, field)) return;
  const answer: Answer = { entry, choices, match: "direct", property: subject + " · " + (field || action) };
  return { subject, field, prompt, action, answer };
}

// Calibrated on bilingual synthetic contrasts for Qwen3-Embedding. The
// whole question must beat neutral baselines. Then require corroboration
// of the requested aspect, even when only one entry names this object.
const MIN_MARGIN = 0.12;
const MIN_LEAD = 0.035;
const SAME_LANGUAGE = { whole: 0.62, combined: 0.56 };
const CROSS_LANGUAGE = { whole: 0.56, combined: 0.50 };
// A named field must match the detail probe or have a stronger match
// on the actual method. A shared literal step can lower the combined
// threshold, but cannot bypass the field or whole-question checks.
const FIELD_SUPPORT = 0.36;
const METHOD_SUPPORT = 0.50;

async function resolve(candidates: Reading[], query: string, userId: string, endpoint: SqliteEmbeddingEndpoint, fetchImpl: typeof fetch) {
  // Compare only the bounded set. Prefer the longer explicit subject over a
  // general activity whose value never mentions the more specific item.
  const rows = candidates.filter(r => !candidates.some(x => x.subject.length > r.subject.length &&
    has(x.subject, r.subject) && !has(canonical(r.answer.entry.value), x.subject)));
  const exact = rows.filter(r => r.field && has(r.prompt, r.field));
  if (!rows.length || exact.length) return exact.map(r => r.answer);

  const labels = [...new Set(rows.flatMap(r => [r.field, r.action, r.answer.entry.value].filter(Boolean)))];
  const probes = [...new Set(rows.map(r => r.prompt))];
  const scores = await scorePreferenceQuestion(labels, query, probes, userId, endpoint, fetchImpl);
  if (scores.length !== probes.length + 1) return [];
  const score = (i: number, s: string) => scores[i]?.[labels.indexOf(s)]?.similarity ?? 0;
  const ranked = rows.flatMap(({ answer, action, field, prompt }) => {
    const limits = field && han(field) !== han(prompt) ? CROSS_LANGUAGE : SAME_LANGUAGE;
    const { value } = answer.entry;
    const whole = scores[0]![labels.indexOf(value)]!;
    if (whole.margin < MIN_MARGIN || whole.similarity < limits.whole) return [];
    const i = probes.indexOf(prompt) + 1;
    const attribute = score(i, field), method = score(i, action);
    if (field && attribute < FIELD_SUPPORT && method < METHOD_SUPPORT) return [];
    // Half the weight is for the complete statement. Give the two
    // independent question-to-detail checks equal weight. Context may
    // strengthen a short answer only up to one neutral-reference margin.
    const detail = Math.max(score(0, field), score(0, action));
    const specific = Math.max(attribute, method, Math.min(method + MIN_MARGIN, score(i, value)));
    const confidence = (2 * whole.similarity + detail + specific) / 4;
    const verb = /^what ([a-z]{3,})$/u.exec(prompt)?.[1];
    const literal = verb && !/^(?:use|buy|get|have|pick|choose)$/u.test(verb) && has(canonical(action), verb);
    const aligned = literal || stage(prompt) && stage(prompt) === stage(action);
    if (confidence < (aligned ? METHOD_SUPPORT : limits.combined)) return [];
    return [{ answer, confidence }];
  }).sort((a, b) => b.confidence - a.confidence);
  const top = ranked[0];
  if (!top || ranked.some(r => r.answer.property !== top.answer.property && top.confidence - r.confidence < MIN_LEAD)) return [];
  return ranked.filter(r => r.answer.property === top.answer.property).map(r => r.answer);
}

export function preferenceRecall(query: string, userId: string, endpoint?: SqliteEmbeddingEndpoint | null) {
  if (!userId || !endpoint || !/qwen3[-_ ]embedding/iu.test(endpoint.model) || !localEmbeddingUrl(endpoint) ||
      query.length > 160 || /[\r\n]/u.test(query) || redactText(query) !== query) return;
  query = matchingQuery(query).replace(/([?!？！])[?!？！]+$/u, "$1");
  if (!personalQuestion(query)) return;
  const normalized = canonical(query);
  const candidates: Reading[] = [];
  let inspected = 0;
  return {
    // The caller has already checked owner, scope, visibility, supersession,
    // opt-outs and current overrides. Ordinary tasks never enter this path.
    defer(entry: UserProfileEntry, choices: Map<string, string>, positive: string, condition?: PreferenceCondition, prop?: Choice) {
      if (!prop && (entry.category !== "workflow" || !condition?.described && !entry.label)) return false;
      if (++inspected <= MAX_INSPECTED && candidates.length <= MAX_READINGS) {
        const candidate = reading(entry, choices, normalized, canonical(positive), condition, prop);
        if (candidate) candidates.push(candidate);
      }
      return true;
    },
    async select(fetchImpl = fetch) {
      if (inspected > MAX_INSPECTED || candidates.length > MAX_READINGS) return [];
      try {
        return await resolve(candidates, query, userId, endpoint, fetchImpl);
      } catch {
        // Preserve deterministic matches. A failed or busy local model is
        // never followed by another attempt or a remote request.
        return [];
      }
    },
  };
}
