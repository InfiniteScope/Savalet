import { anchors, condition, former, independentStatements, methodAnchors, polarity, replacement, retractsChoice, temporaryChoice } from "./preference-evidence.ts";
import { coupledChoice, statedRoutines } from "./preference-statements.ts";
import { conflictingChoices, responseChoices } from "./preference-conflicts.ts";

// Recover the actual user span, never the model's spelling. Only accept
// punctuation changes and layout spaces. Keep word boundaries and offsets
// so the result is always one contiguous slice of the original message.
export function citedSpan(source: string, quote: string): string | undefined {
  if (source.includes(quote)) return quote;
  const punctuation = (s: string) => s.replace(/[，、]/g, ",").replace(/；/g, ";").replace(/？/g, "?")
    .replace(/。/g, ".").replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/：/g, ":").replace(/！/g, "!");
  const layout = /(?<=[\p{Script=Han}.,:;!?]) +| +(?=[\p{Script=Han}.,:;!?])/gu;
  const body = punctuation(quote.trim()).replace(layout, "").replace(/[.;!]+$/, "");
  if (body.length < 2) return;
  const offsets: number[] = [];
  const normalized = punctuation(source).replace(layout, (gap: string, start: number) => {
    for (let i = start; i < start + gap.length; i++) offsets.push(i);
    return "";
  });
  const offset = normalized.indexOf(body);
  if (offset < 0 || offset !== normalized.lastIndexOf(body)) return;
  const position = (pos: number) => offsets.reduce((n, gap) => n + Number(gap <= n), pos);
  return source.slice(position(offset), position(offset + body.length - 1) + 1);
}

const plainText = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
const scaffolding = /^(?:please|always|want|need|would|could|prefer|usually|only|keep|give|instead|that|this|your|from|when|with|first|then|rather|help|should|using|make|without|before|after|喜欢|偏好|习惯|希望|优先|通常|更喜|我喜|以后|每次|首先|然后|先用|一般|不要|别再|请用|帮我|给我|默认|一个|可以|最好|方式|方法|采用|使用|保留|选择|改成|改为|换成|尽量|直接|还是|需要|先给|一点|再给|再用)$/;

// An activity tells us where a method applies. Matching the activity, a
// pronoun or a frequency adverb does not corroborate the method itself.
function contentTerms(s: string, scope?: Set<string>) {
  const words = methodAnchors(s);
  // Compare an established communication dimension as well as vocabulary.
  // Matching the opposite pole never contributes a vote.
  for (const [axis, pole] of responseChoices(s)) words.add(axis + ":" + pole);
  for (const m of s.toLowerCase().matchAll(/\b[a-z]{3,}\b/g)) {
    const term = m[0];
    if (term.length === 3 && !/^(?:the|for|and|you|but|not|can|use|one|any|all|get|put|let|add)$/.test(term)) words.add(term);
    if (term.length >= 5 && /s$/.test(term)) words.add(term.slice(0, -1));
  }
  for (const word of words) if (scope?.has(word) || scaffolding.test(word)) words.delete(word);
  return words;
}

function overlap(first: Set<string>, other: Set<string>) {
  let count = 0;
  for (const term of first) if (other.has(term)) count++;
  return count;
}

export function matchesSpan(source: string, method: string) {
  return plainText(source).includes(plainText(method)) || overlap(contentTerms(source), contentTerms(method)) > 0;
}

// Matching "label" doesn't justify a different colour, nor does a
// supported opening verb prove the rest of a proposed action. When the
// wording is incomplete, use a bounded original declaration if available.
export function incompleteMethod(source: string, method: string, activity: string) {
  const text = plainText(source);
  if (text.includes(plainText(method))) return false;
  const scope = contentTerms(activity);
  const available = contentTerms(source, scope);
  const phrases = method.split(transition).flatMap(s => s.split(/[，,；;。]|\b(?:and also|and then)\b/i));
  return phrases.some(phrase => {
    if (text.includes(plainText(phrase))) return false;
    const words = contentTerms(phrase, scope);
    if (!words.size) return false;
    const shared = overlap(words, available);
    if (!shared) return true;
    // The method groups also identify equivalent wording across languages.
    // A bare overlap with the topic itself never counts as an action.
    if ([...words].some(w => w.startsWith("method:") && available.has(w))) return false;
    return shared * 2 <= words.size || !/\p{Script=Han}/u.test(phrase) &&
      [...words].some(w => !available.has(w) && !available.has(w.replace(/s$/, "")));
  });
}

// Similar alternatives often share every noun. Compare each ordered
// portion with its counterpart before allowing the selection to stand.
const transition = /[，,；;]?\s*(?:然后|接着|随后|最后|之后|(?<!不)再(?!次)|\b(?:then|followed by|and finally)\b)\s*/i;
export function matchesOption(option: string, method: string) {
  if (plainText(option).includes(plainText(method))) return true;
  const clauses = option.split(transition);
  if (clauses.length === 1 || !/^(?:首先|先|first\b)/i.test(method.trim())) return matchesSpan(option, method);
  const parts = method.split(transition);
  const content = (s: string) => s.trim().replace(/^(?:首先|先|first\s+)/i, "");
  return parts.every((part, i) => !!clauses[i] &&
    plainText(content(clauses[i]!)).includes(plainText(content(part))));
}

// Older models cite one quote for a whole pattern. Recover a span in each
// additional *user* turn, never the matching words in a neighbouring reply.
export function supportingSpan(user: string, method: string, activity: string) {
  const words = contentTerms(method, contentTerms(activity));
  const parts = independentStatements(user).filter(s => !temporaryChoice.test(s));
  const candidates = parts.map(part => ({ part, score: plainText(part).includes(plainText(method))
    ? words.size + 1 : overlap(words, contentTerms(part)) })).filter(p => p.score > 0);
  candidates.sort((a, b) => b.score - a.score);
  if (candidates.length === 1 || candidates[0]?.score !== candidates[1]?.score) return candidates[0]?.part;
}

// Two different jobs can share a method. Bind the claim to the smallest
// complete run of supporting clauses. A task prefix can name an input,
// deadline or quantity. A separate condition cannot be dropped this way.
export function commonAction(text: string, quote: string, method: string, activity: string) {
  if (condition(text) || former.test(text) || retractsChoice(text) || replacement.test(text) ||
      /只限|仅此|临时|暂时|仅限|除外|例外|\b(?:only this|one.off|for now|just this|except)\b/i.test(text)) return;
  const clauses = [...text.matchAll(/[^，,；;。！!]+/g)].filter(m => m[0].trim());
  if (clauses.length < 2) return;
  const terms = contentTerms(method, contentTerms(activity));
  const supports = (clause: string) => plainText(clause).includes(plainText(method)) ||
    overlap(terms, contentTerms(clause)) > 0;
  const first = clauses.findIndex(m => supports(m[0])), last = clauses.findLastIndex(m => supports(m[0]));
  if (first < 0 || last < first) return;
  if (first === 0 && !(last === 0 && plainText(clauses[0]![0]).includes(plainText(method)) &&
      /^(?:仅|只|only\b)/i.test(method))) return;
  const preceding = text.slice(0, clauses[first]!.index);
  if (transition.test(method) && /先|\bfirst\b/i.test(preceding)) return;
  if (temporaryChoice.test(preceding) && !/请|帮我|给我|麻烦|\b(?:can you|please|help me)\b/i.test(preceding)) return;
  if (/(?:只有|如果|只在|仅在|不许|别|最多|至少|仅当|不要|不用|避免|除非|否则|不超过)|\b(?:if|unless|only|never|at most|at least|without|do not|don['’]t)\b/i.test(preceding) &&
      !plainText(text).includes(plainText(method))) return;
  const span = text.slice(clauses[first]!.index, clauses[last]!.index + clauses[last]![0].length).trim();
  if (!temporaryChoice.test(span) && (plainText(quote).includes(plainText(span)) ||
      plainText(span).includes(plainText(quote)))) return span;
}

// Compare aligned steps, not the bag of words across the two procedures.
// A shared suffix (排序) or prefix (给标题标…) cannot hide an alternative.
function substituted(left: string, right: string) {
  const simple = (s: string) => plainText(s).replace(/^(?:首先|先)/, "");
  const a = simple(left), b = simple(right);
  if (a === b || a.length !== b.length || a.length < 3 || !/^\p{Script=Han}+$/u.test(a + b)) return false;
  const common = [...contentTerms(a)].some(t => t.startsWith("method:") && contentTerms(b).has(t));
  return !common && (a.length >= 4 && a.slice(0, -1) === b.slice(0, -1) ||
    /^[用按选以从]/.test(a) && a[0] === b[0] && a.slice(-2) === b.slice(-2));
}

// Only use character overlap when both users explicitly supplied the
// same number of ordered actions. Each position still needs a word-level
// witness, and the other speaker must agree in that position.
function parallelActions(method: string, spans: string[], scope: Set<string>) {
  const steps = (s: string) => s.replace(/^.*?[，,]\s*(?=先|首先|first\b)/i, "").split(transition).filter(t => t.trim());
  const claim = steps(method);
  if (claim.length < 2) return;
  const rows = spans.map(steps);
  if (rows.some(row => row.length !== claim.length)) return;
  const glyphs = (s: string) => new Set(s.replace(/[先再后把将给我你他她它有的去和一下个请用按是了在着让要对做跟来上开完出到]/g, "")
    .match(/\p{Script=Han}/gu));
  const literal = spans.some(s => plainText(s).includes(plainText(method)));
  return claim.every((step, i) => {
    const words = contentTerms(step, scope);
    const column = rows.map(row => row[i]!);
    if (column.some(p => substituted(p, step))) return false;
    const supported = column.map(p => overlap(words, contentTerms(p, scope)) > 0 ||
      plainText(p).includes(plainText(step)));
    if (!supported.some(Boolean)) return false;
    return rows.every((row, n) => {
      const actual = row[i]!;
      const opposite = row.filter((_, j) => j !== i).join(" ");
      if (supported[n]) return overlap(words, contentTerms(actual, scope)) >= overlap(words, contentTerms(opposite, scope));
      const shared = [...glyphs(step)].filter(w => actual.includes(w) && !opposite.includes(w) &&
        !claim.some((part, j) => j !== i && part.includes(w)));
      return shared.length > 0 && (literal || shared.length > 1 ||
        column.some((p, j) => supported[j] && overlap(contentTerms(p, scope), contentTerms(actual, scope)) > 0)) ||
        literal && /(?:问|等|让|由)我/.test(step) && /(?:问|等|让|由)我/.test(actual);
    });
  });
}

// A negative choice and a positive wording can denote the same order
// or length preference. Only compare a single established dimension.
export function sameDirection(span: string, method: string) {
  if (/[，,；;]|再|然后|\bthen\b/i.test(method)) return false;
  const source = responseChoices(span), claim = responseChoices(method);
  if (claim.size !== 1 || source.size !== 1 || ![...claim].every(([axis, pole]) => source.get(axis) === pole)) return false;
  // The operator must actually invert the compared dimension. This
  // excludes adjacent negations and unsupported negative paraphrases.
  const negated = polarity.test(span) ? span : method;
  return conflictingChoices(claim, responseChoices(negated.replace(polarity, "")));
}

export function opposingAction(span: string, method: string) {
  const source = responseChoices(span), claim = responseChoices(method);
  // Counts are checked separately after normalizing number words.
  source.delete("length");
  claim.delete("length");
  return conflictingChoices(source, claim);
}

// A previous user instruction may provide the first steps of a sequence.
// Require a visible transition and an ordered cut, with a specific action
// on both sides. An acknowledgement never inherits the earlier action.
export function splitSteps(prior: string, follow: string, method: string) {
  const steps = method.split(transition).filter(s => contentTerms(s).size);
  if (steps.length < 2 || !transition.test(follow) || /[?？]|撤回|作废|\b(?:cancel|forget)\b/i.test(follow)) return false;
  return steps.slice(1).some((_, i) => steps.every((step, j) =>
    matchesSpan(j <= i ? prior : follow, step)));
}

// Check for a direct link in each quotation, or two content terms shared
// with a directly grounded paraphrase. No transitive chains.
export function patternSupported(method: string, activity: string, spans: string[], aligned = false) {
  const scope = contentTerms(activity);
  if (aligned) {
    const ordered = parallelActions(method, spans, scope);
    if (ordered !== undefined) return ordered;
  }
  const words = contentTerms(method, scope);
  const evidence = spans.map(s => contentTerms(s, scope));
  const direct = evidence.map((set, i) => plainText(spans[i]!).includes(plainText(method)) || overlap(words, set) > 0);
  if (!direct.every((hit, i) => hit || evidence.some((set, j) =>
      direct[j] && overlap(evidence[i]!, set) >= 2))) return false;
  // One occurrence of an ordered pair cannot lend its other step to a
  // conversation which confirms only the first step.
  const steps = method.split(transition).flatMap(step => step.split(/[，,；;]|\b(?:and also|and then)\b/i));
  return steps.every(step => {
    const terms = contentTerms(step, scope);
    // A paraphrase can express one step through a relation ("wait until
    // I finish" vs. "only after my answer"), so require agreement on the
    // step directly or by a common term in the matching clause.
    if (!terms.size) return true;
    const explicit = evidence.map((set, i) => {
      const hits = [...terms].filter(t => set.has(t));
      const text = plainText(step);
      if (plainText(spans[i]!).includes(text)) return true;
      // A common verb or identical ending can hide a changed argument.
      // A different modifier in the same slot cannot corroborate it.
      if (/^[用按选以从]/.test(text) && text.length >= 4 && hits.length * 2 <= terms.size &&
          plainText(spans[i]!).includes(text.slice(-2))) return false;
      return hits.length > 0;
    });
    if (steps.length === 1) return explicit.every(Boolean);
    return explicit.some(Boolean) && explicit.every((hit, i) => hit || (evidence[i]!.size &&
      evidence.some((other, j) => explicit[j] && overlap(evidence[i]!, other) >= 2 &&
        overlap(words, evidence[i]!) >= 2 && transition.test(method) &&
        /先.+(?:再|然后|后|才)|(?:等|待).+(?:再|后)|\b(?:until|then|first|after|before)\b/i.test(spans[i]!))));
  });
}

// When the proposed action is a literal subset of a complete supported
// choice, use its paired positive and negative parts together. A rewrite,
// an unrelated label or an inverted order still needs normal validation.
export function completeChoice(user: string, quote: string, label: string, proposed: string) {
  if (!coupledChoice(user)) return;
  const plain = (s: string) => s.toLowerCase().replace(/don['’]t/g, "do not").replace(/[\s\p{P}]/gu, "");
  const excerpt = plain(quote);
  const selected = plain(proposed.replace(/^(?:我(?:更|通常|喜欢|偏好)?|I (?:prefer |like )?)/i, ""));
  if (selected.length < 2) return;
  for (const item of statedRoutines(user)) {
    if (!item.label || !coupledChoice(item.value)) continue;
    const activity = item.label;
    const frame = /^([a-z ]+?) [^,]+, /i.exec(item.value);
    const i = item.value.indexOf(activity);
    if (i === -1) continue;
    const prefix = frame ? item.value.slice(0, i).trim() : undefined;
    const method = item.value.slice(i + activity.length).replace(/^(?:时，|, )|[。.]$/g, "");
    const normalized = plain(method);
    if (normalized === selected || !normalized.includes(selected) ||
        !plain(item.value).includes(excerpt) && !excerpt.includes(selected)) continue;
    const terms = anchors(activity);
    if (!plain(activity).includes(plain(label)) && !plain(label).includes(plain(activity)) &&
        ![...anchors(label)].some(w => terms.has(w))) continue;
    // Do not promote the losing side of a comparison or strip the user's
    // negation when the quote only names an object.
    if (/(?:而非|而不是|不喜欢|比起|更喜欢)|\b(?:over|instead of|rather than)\b/i.test(method) &&
        !/[，,;；]/.test(method)) continue;
    return { activity, method, prefix };
  }
}

// Retrying after a failed result is common across unrelated tasks. A bare
// retry or an unspecified alternative has no transferable action or object.
const retry = /(?:换(?:成|用)?|再试|尝试|改(?:为|用|成)|试)(?:一种|一个|新的|另一|不同|其他|其它|别的|别种|别个|一|另|个|种|条|下|的|新|更好){0,5}(?:方法|办法|方式|方案|思路|做法|说法|写法|路线|角度|策略|解法|路子|路径|工具|招|法子)|\b(?:try|use|find|switch to|choose|pick) (?:a different|another|other|alternative) (?:method|way|approach|solution|strategy|option|route|tool)s?\b/i;
const emptyRetry = /^(?:(?:我|你|请|重新|再|先|仔细|认真|需要|更|要|麻烦|一下|检查|核对|修改|修正|调整|改|纠正|重做|重来|试试|来过|换个|换|一种|个|写法|方式|做法|答案|对|错|错误|点|一遍|一次|再来|有问题|不对|不行|准确|正确|清楚|好|一点|吧|啊|了|的|就|些|[,， ])+|(?:please |always |just |carefully )*(?:try again|fix (?:it|this|that)|redo it|do better|check again|be (?:more )?(?:careful|accurate|precise)|make corrections))$/i;
export function genericCorrection(text: string, weak = false) {
  if (scaffolding.test(plainText(text))) return true;
  // "Continue that way" can endorse a cited choice, never be the choice.
  const pointer = /这样|这么|那样|那么|这个|这套|那个|照此|按此|上述|上面|照旧|\b(?:that|this|it|same|as before)\b/i;
  if (pointer.test(text)) {
    const rest = text.toLowerCase().replace(/以后|今后|往后|每次|一直|请|还是|继续|沿用|照着|按照|采用|保持|执行|办理|处理|方法|方式|做法|习惯|规矩|顺序|方案|流程|模式|格式|安排|不变|[就都照按用来走做办的吧了好]/g, "")
      .replace(/\b(?:from now on|going forward|always|please|keep|doing|do|continue|use|follow|go with|stick with|the|like|way|method|approach|one|choice|format|procedure|order|arrangement)\b/g, "");
    if (!plainText(rest.replace(pointer, "").replace(/^此/, ""))) return true;
  }
  if (weak && emptyRetry.test(text)) return true;
  const match = retry.exec(text);
  if (!match) return false;
  const rest = text.slice(match.index + match[0].length);
  return !rest || /^[。.!！ ]*$/.test(rest) || /^(?:[，,。;； ]*)(?:吧|试试|试一下|重来|解决|处理|再来|再试|重新|重做|走|看看|重试|试一试|不要|别再|避免重复|and try|instead|to (?:try|fix|solve)|rather than|without repeating)/i.test(rest);
}
