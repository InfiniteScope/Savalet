import type { ConversationProfileSource } from "./index.ts";

// A report about a past routine is distinct from a current replacement.
// Keep the two sides separate when validating generated summaries. A phrase
// from the historical side cannot establish today's selection.
const transition = /[，,。；;.!]\s*(?:但(?:是)?|可(?:是)?|不过|而|but\s+)?\s*(?=(?:我)?(?:如今|现在|后来|今后|以后|往后|从此|改为|改用|换成|改成)|(?:I )?(?:now|these days|from now on|instead|switched to)\b)/i;
const aged = /(?:那|这)(?:都|个|只是|些|条|已经|是){0,3}(?:以前|过去|旧习惯|老习惯|从前|当年|之前|很久前)|(?:原先|旧|原来|之前|以前|那|这)(?:的|个|种|条|项|段)*(?:做法|习惯|偏好|方式|规矩|惯例|选择|要求).{0,12}(?:过时|过期|不再|变了|不适用|不用|改了|取消|算了|失效|停用)|(?:已经|现在|早就|如今|目前)(?:我|都|也|早|已经)?(?:不再|不这么|不这样|不用了|不适用|没这个习惯|没有这个习惯|不固定|过时|过期|失效)|(?:习惯|做法|偏好|规矩|要求)(?:早就|已经|现在)?(?:过时|过期|失效|变了|不适用|取消|不存在了)|\b(?:that (?:was|used to be) (?:then|before|in the past|my (?:old|previous) (?:rule|habit|preference))|outdated|no longer (?:applies|true|relevant|current)|not any ?more|not (?:my |a )?preference any ?more|I (?:do not|don['’]t) .{0,30}any ?more)\b/i;
const discretionary = /(?:改(?:为|成|用)|现在|如今|以后|不再|不必|不用|往后|每次|不想|开始|直接|只|都).{0,10}(?:随机(?:来|选|决定|挑|安排)?|看情况(?:定|决定)?|随(?:机|便|缘|意)|都可以|都行|视情况而定|没定数|没有固定)|\b(?:at random|randomly|no set (?:way|choice|pattern)|no particular (?:way|method)|depends on (?:the|my) (?:day|situation|occasion|mood)|either (?:is|one is) fine|anything goes)\b/i;
const alternative = /(?:改用|换用|改为|改成|换成|改成了|更偏好|更喜欢|只用|都用|习惯|一律|总是|通常|先|只选|都选)|\b(?:prefer|always|only|use|choose|switched to|usually|stick with)\b/i;

// Determine speaker and time interval before cutting a message into
// sentences. An attribution at the end may qualify an earlier "I".
export function narrativeContext(text: string) {
  const framed = /(?:这(?:段|句|些|条)|那(?:段|句|些|条)|只是|摘自|出自|来自|节选自|属于|其实是|原来是|是一(?:段|句)|是我.{0,8}(?:写|读|念|编)的).{0,36}(?:台词|对白|独白|原话|引文|引语|引用|原文|剧本里|小说里|歌词|例句|旁白)|(?:台词|对白|例句|原话|引文|引语|旁白)(?:如下|里|中|出自|摘自|来自|写着|说的|而已|罢了)/;
  const quoted = /\b(?:line|quote|dialogue|sentence|excerpt|passage|monologue|lyrics?) (?:from|in|of|spoken by|said by)\b|\b(?:that|this|it|what I (?:said|wrote)) (?:was|is|comes from) .{0,48}\b(?:quote|line|dialogue|lyrics?|script|role|character|example|fiction|story|play|novel|excerpt)\b/i;
  const narrator = /(?:对象|说话的人|说话者|主语|主人公|当事人|这里的我|文中的我|句中的我|刚才的我|说的|讲的|提到的|指的)(?:其实|一直|本来)?(?:是|指|换成|改为)(?!我(?:本人|自己|个人|的习惯|的偏好)|我[。！!])[^，,。；;]{1,24}(?:[，,。;；]|$)|\b(?:the speaker|the subject|the narrator|the person speaking|the person I meant|the character) (?:is|was|refers to)\b/i;
  return framed.test(text) || quoted.test(text) || narrator.test(text);
}

export function oneOffReminder(text: string) {
  const reminder = /提醒我|记得提醒|设置提醒|设个提醒|叫醒我|通知我|到时[候间]?(?:告诉我|提醒|叫我)|\b(?:remind me|set (?:a |an )?(?:reminder|alarm)|notify me|wake me)\b/i;
  const repeats = /每(?:次|逢|当|周|天|日|个月|年|晚|早)|每隔|总是|一律|每回|惯例|一直|通常|习惯|\b(?:whenever|always|usually|each (?:time|day|week)|every|regularly|daily|weekly|monthly)\b/i;
  return reminder.test(text) && !repeats.test(text);
}

function hasEnded(text: string) {
  const close = /(?:只|仅|曾经|一度|过去|当时|那时|以前|那段时间).{0,20}(?:持续|维持|沿用|这样|才用|才会|这么做|采用|坚持|保留)(?:到|了|过|的|一阵|一段)|(?:当年|那时|当时|以前|过去|那会儿|曾经)(?:才|用过|做过|限定|有效|的事|的做法)|(?:只|仅)(?:适用|用|维持|持续|坚持|存在|限于|实行)(?:在|于|到|过|了)?.{0,8}(?:当时|那时|当年|那段|那阵|以前|过去|去年)/;
  const past = /\b(?:only (?:did|used|kept|held|applied|lasted)|back (?:then|when I)|was (?:just |only )?(?:true|valid|my habit|my preference) (?:when|until|back|last|before|during)|(?:lasted|kept that up|kept doing that) (?:only |just )?(?:until|for|during))\b/i;
  return (close.test(text) || past.test(text)) && !/(?:至今|到现在|没变|仍然|依然|一直沿用|还在用|现在也|仍在|still|ever since|to this day)/i.test(text);
}

export function replacementParts(text: string) {
  if (!/(?:以前|过去|当年|原先|之前|从前|曾经|不再|原来(?!的))|\b(?:used to|previously|formerly|no longer|in the past)\b/i.test(text)) return;
  const split = transition.exec(text);
  if (!split) return;
  const current = text.slice(split.index + split[0].length).trim();
  if (discretionary.test(current) || !alternative.test(current) || /不再|不用了|没(?:有)?了|撤销|取消|先别|no longer/i.test(current)) return;
  return { past: text.slice(0, split.index), current };
}

// A reference to "the old rule" has no subject of its own. Keep this
// distinct from both a named object and a temporary change of plan.
// The caller must still resolve it in the speaker's conversation.
function endsPreviousRule(text: string) {
  const body = text.trim().replace(/[。.!！\s]+$/, "");
  const ref = /(?:(?:这|那|上|前)一?[条项个种套]?|以前|之前|过去|先前|原先|刚才|原来|原有|旧|老)的?(?:规则|规矩|惯例|约定|做法|要求|习惯|偏好|默认设置)/;
  const match = ref.exec(body);
  if (!match) return false;
  const side = (s: string) => s.replace(/^(?:我)?(?:现在|如今|已经|以后|今后|往后|从现在起)?[，, ]*我?/, "");
  const before = side(body.slice(0, match.index));
  const after = side(body.slice(match.index + match[0].length));
  const ended = /^(?:不再|不)(?:用|沿用|遵循|采用|适用|照做)了?$/;
  return !before && ended.test(after) || ended.test(before) && /^了?$/.test(after);
}

// Record the two sides of a rule ending without splicing any surviving
// words. A same-turn restatement names the previous choice explicitly.
export function previousRuleChange(text: string) {
  if (text.length > 600 || !/不(?:再|用|沿用|遵循|采用|适用|照做)/.test(text)) return;
  const parts = text.split(/(?<=[。；;！!])/);
  for (let i = 0; i < parts.length; ++i) {
    const part = parts[i]!;
    const comma = part.search(/[，,]/);
    const head = comma < 0 ? part : part.slice(0, comma);
    const tail = comma < 0 ? "" : part.slice(comma + 1);
    const whole = endsPreviousRule(part);
    const lead = !whole && endsPreviousRule(head);
    const inline = !whole && !lead && !!tail && endsPreviousRule(tail);
    if (!whole && !lead && !inline) continue;
    const index = inline ? i : i - 1;
    const previous = inline ? head : parts[index];
    const start = parts.slice(0, Math.max(0, index)).join("");
    const end = (lead ? tail : "") + parts.slice(i + 1).join("");
    const gap = start && end ? " ".repeat(text.length - start.length - end.length) : "";
    return { previous, remainder: (start + gap + end).trim() };
  }
}

export function discontinued(text: string) {
  if (/[?？]/.test(text) || /仅这次|这次先|今天先|暂时|this time|just for today/i.test(text)) return false;
  const retrospective = /(?:这|那|刚才|上次|之前).{0,8}(?:我|本人)?(?:以前|从前|当时|之前|原来|过去|曾经|早年)(?:的|用的|才有的)(?:习惯|偏好|想法|做法|要求|选择|规矩)|(?:那|这|刚才).{0,8}只(?:是|代表).{0,8}(?:过去|当时|以前)|\b(?:that was (?:my )?(?:old|past|former|previous)|I used to .{0,36} but (?:not|no longer))\b/i;
  const ended = /(?:不再|已经不|现在不|现已不|没|取消|不设|不想|不需要|不一定|今后不|不用|再也不)(?:有|想要|再|用|那么|设|任何|什么)?固定(?:的|了|偏好|习惯|选择|规定|规则|方式|要求|[，,。]|$)|(?:那|这|我).{0,10}(?:只在|仅限|只是|算是|已经是)(?:以前|当时|过去|曾经|那时|过去式|从前)|(?:是|属于)(?:以前|过去|当年|那时|当时|曾经)(?:的事|的习惯|的做法|的偏好|才|啦|了)|\b(?:that|this|it) (?:was|used to be) (?:only |just )?(?:true|valid|relevant|applicable|the case|how I|what I).{0,35}\b(?:before|formerly|years? ago|then|back then|in the past|once)|\b(?:not|no longer) (?:a )?(?:fixed|standing|current|permanent|valid) (?:rule|choice|habit|preference)\b/i;
  return (aged.test(text) || discretionary.test(text) || retrospective.test(text) || ended.test(text) || hasEnded(text)) &&
    !replacementParts(text);
}

export function disownsEarlier(text: string) {
  const reference = /(?:上(?:次|回|一[句条次段轮]|面)|前(?:一[条句段轮]|面)|刚才|刚刚|之前|前面|方才|那(?:句|条|段|是|些)|我说的|说的是|更正|补充说明|澄清|其实)|\b(?:that|previous|earlier|last (?:time|message)|I was|I meant|correction)\b/i;
  const correction = /(?:并?不是我|并非我|不代表我|不是本人|不算我|不是说我|不是我自己|他人的?|别人的?|第三人|照搬|复述|转述|引用|原话|代问|代写|代发|代为|代替.{1,12}说|帮.{1,10}问的|(?:他|她|别人|同事|朋友|客户|室友|家人|上司|老师|同学|亲戚|家长|队友|搭档|另一位|对方)(?:说的|讲的|要求的|写的|的(?:话|要求|做法|选择|爱好|习惯|偏好)))|\b(?:not (?:me|mine|my (?:own|preference|habit|words))|someone else|(?:quoting|speaking for|paraphrasing|on behalf of)|(?:his|her|their) (?:words|choice|preference|habit))\b/i;
  const attributed = /(?:并非|不属于|不是|说的不是|指的不是)(?:我的|我本人|我自己的|我|本人)|(?:转达|转引|引述|照抄|代人|复读|复述|引用|转述)|(?:那(?:个|句|条|段)?是|是说|说的(?:其实)?是|提的(?:其实)?是|讲的(?:其实)?是|其实是)(?:我(?:的|家)?)?[\p{Script=Han}]{1,8}(?:的(?:选择|说法|习惯|原话|要求|观点|偏好|意见|话|喜好|想法)|说的|讲的|的[，、,。]|的$)|\b(?:what (?:she|he|they) (?:said|wanted|preferred)|not my own|was (?:his|hers|theirs)|(?:my|a) \w+['’]s (?:statement|habit|preference|request|choice))\b/iu;
  return text.length <= 600 && !/[?？]/.test(text) &&
    (reference.test(text) || /^(?:那|这|我(?:刚才|只是|在|刚刚)|上句话|前一句)/.test(text)) &&
    (correction.test(text) || attributed.test(text));
}

// Remove an existing inference from consideration only. This classification
// never deletes a stored entry or changes the user's authorization.
export function cancelsPrevious(text: string) {
  if (text.length > 200 || /[?？]|同事说|他(?:说|要求)|她(?:说|要求)|(?:翻译|引用|如果|假如)|\b(?:said|translate|if|suppose)\b/i.test(text)) return false;
  const pointer = /上(?:次|面|个偏好|一(?:个|段|条|句|次|轮|项))|前(?:一|面)|刚才|那(?:个|句|条|项|段|次)|刚刚|之前的?偏好|\b(?:last|previous|earlier|that (?:one|rule|choice|request|preference)|what I (?:said|told))\b/i;
  const cancel = /从.{0,8}(?:画像|记忆|偏好|资料|档案).{0,12}(?:去掉|拿掉|删|移除|除去|清除|撤掉|划掉|抹掉)|(?:去掉|拿掉|删掉|删除|移除|清除|撤回|作废|取消|收回|不算|别当|不应该算|我说错|无效|撤销|算了|不作数|别再用)|\b(?:forget|retract|withdraw|remove|drop|delete|erase|strike|scratch|cancel|take back|disregard)\b/i;
  return pointer.test(text) && cancel.test(text);
}

function unqualified(text: string) {
  if (disownsEarlier(text) || narrativeContext(text)) return true;
  if (cancelsPrevious(text)) {
    // Keep the object of a targeted withdrawal for per-aspect matching.
    const plain = text.replace(/(?:请|帮我|我的|我|把|将|从|里|上一个|上次|上面|前面|之前|刚才|刚刚|那条|那句|上一条|上条|前一条|上一句|前一句|那项|那个|说的|表达的|偏好|习惯|画像|记忆|资料|规定|要求|选择|说法|条目|记录|去掉|拿掉|删掉|删除|移除|清除|撤回|作废|取消|收回|不算|撤销|了|吧|的|[，。！! ])/g, "");
    return !plain || /(?:我说错|不应该算|别当|作废|不作数)|\b(?:last|previous|earlier|that) (?:one|item|preference|rule|habit|statement|request|choice|message|entry)|what I (?:said|told)/i.test(text);
  }
  return discontinued(text) &&
    /^(?:其实|不过|但是|但|更正一下[，, ]*|后来|抱歉[，, ]*)?(?:我)?(?:那|这|上|刚|之前|以前|现在|如今|其实|前面|不再|不固定|没固定|没有固定|已经|改为|改成|从现在|今后|往后|以后)|^(?:that|this|it|actually|no longer|I no longer|not anymore|now|these days|previous|last|I (?:pick|choose|decide|go|want) (?:at random|randomly))\b/i.test(text.trim());
}

// A replacement sometimes restates the former method with a different
// tense or frequency. Index the whole assertion, including its audience,
// polarity and activity. A matching noun alone cannot supersede anything.
function assertion(text: string) {
  const normalized = text.normalize("NFKC").toLowerCase().trim().replace(/[。.!！]+$/, "");
  if (!normalized || normalized.length > 240 || /[?？。;；]|[.]\s/.test(normalized)) return "";
  const plain = normalized
    .replace(/^(?:以前|原先|过去|先前|之前|当年|原来|从前|曾经|如今|现在|今后|往后|以后)?我?(?:以前|原先|过去|先前|之前|当年|原来|从前|曾经|如今|现在|今后|往后|以后)?我?/, "")
    .replace(/(?:的时候|时(?=[,]))[,]?我?|(?:每次|习惯于?|一般|通常|总是|喜欢|偏好|平时|经常|往往|一向|一直|始终)(?:都会|会|都)?/g, "")
    .replace(/\b(?:i used to|i|used to|usually|always|previously|formerly|in the past|normally|typically|prefer|like|often)\b/g, "")
    .replace(/[\s\p{P}]/gu, "");
  return plain.length >= (/\p{Script=Han}/u.test(plain) ? 5 : 12) ? plain : "";
}

export type Correction = string | {
  named: boolean;
  matches: (statement: string) => boolean;
};

// Invalidate before any local rule or model can reuse the old evidence.
// Only an explicit correction of the previous statement may point across
// adjacent chats from the same reader. Never combine partitions or treat a
// later reaffirmation as earlier evidence. Preserve turn boundaries.
export function removeObsolete(sessions: ConversationProfileSource[], corrections: ReadonlyMap<object, Correction>,
    invalidated: Set<string>, onReplaced?: (turn: ConversationProfileSource["turns"][number],
      test: (activity: string, attribute: string, method: string) => boolean) => void,
    narrowed?: ReadonlyMap<object, string>, withdrawn?: Map<string, number>) {
  const timeline = sessions.flatMap(s => s.turns.filter(t => t.role === "user").map(t => ({
    s, t, at: Date.parse(t.created_at ?? s.updated_at ?? "") || 0,
  }))).sort((a, b) => a.at - b.at);
  const previous = new Map<string, typeof timeline[number]>();
  const recent = new Map<string, typeof timeline[number]>();
  const byAssertion = new Map<string, typeof timeline>();
  const clear = (row: typeof timeline[number] | undefined) => {
    if (!row) return;
    row.t.text = "";
    invalidated.add(row.s.session_id);
  };
  // A reattribution can disqualify a statement, never retire a receipt.
  // Without a complete subject there is exactly one candidate. A new chat
  // must start with the correction and have a strictly later timestamp.
  function reported(index: number, correction: Exclude<Correction, string>) {
    const { s, t, at } = timeline[index]!;
    const position = s.turns.indexOf(t);
    const preceding = s.turns[position - 1];
    let found: typeof timeline[number] | undefined;
    for (let i = index - 1; i >= 0; i--) {
      const old = timeline[i]!;
      if (old.s.partition_id !== s.partition_id) continue;
      if (found && old.at < found.at) break;
      if (!correction.named && preceding && old.s !== s) continue;
      if (old.s === s) {
        if (!correction.named && (old.t !== preceding || old.at && at - old.at > 45_000)) return;
      } else if (!old.at || old.at >= at) return;
      if (correction.matches(old.t.text)) {
        if (found) return; // Two simultaneous possible sources.
        if (old.s === s) return s.turns.indexOf(old.t) < position ? old : undefined;
        found = old;
      } else if (!correction.named) return found;
    }
    return found;
  }
  for (const [index, row] of timeline.entries()) {
    const { s, t } = row;
    const correction = corrections.get(t);
    const partition = s.partition_id ?? "";
    const chat = partition + "\n" + s.session_id;
    // A restatement followed by a restriction supersedes earlier copies
    // in this conversation. Keep the qualified statement as the sole
    // witness. Never retire another activity, or the new guarded draft.
    const restricted = narrowed?.get(t);
    const prior = restricted && assertion(restricted);
    if (prior) {
      const unbounded = (activity: string, _field: string, method: string) =>
        [method, activity + "时，" + method, activity + "时" + method, "When I " + activity + ", " + method,
          "For " + activity + ", " + method].some(text =>
            assertion(text) === prior || prior.startsWith("在" + activity) && assertion("在" + text) === prior);
      onReplaced?.(t, unbounded);
      for (const copy of byAssertion.get(partition + "\n" + prior) ?? []) {
        if (copy.s.session_id !== s.session_id) continue;
        onReplaced?.(copy.t, unbounded);
        clear(copy);
      }
    }
    if (typeof correction === "object") {
      const old = reported(index, correction);
      if (old && withdrawn) {
        const key = partition + "\n" + old.s.session_id + "\n" + old.t.text;
        withdrawn.set(key, (withdrawn.get(key) ?? 0) + 1);
      }
      clear(old);
      invalidated.add(s.session_id);
    } else if (correction) {
      const cross = /上次|上回|上一段对话|之前(?:那次|的对话)|上个会话|\b(?:last time|last chat|previous (?:conversation|chat|session))\b/i.test(correction);
      const antecedent = cross ? recent.get(partition) : previous.get(chat) ?? recent.get(partition);
      // A named cancellation is handled at the activity/field level. Do
      // not erase the previous unrelated turn merely because it is nearby.
      if (unqualified(correction)) {
        clear(antecedent);
        clear(row);
      }
      invalidated.add(s.session_id);
    }
    const change = replacementParts(t.text);
    if (change) {
      const old = assertion(change.past);
      if (old && !/[?？]|这次|本次|今天|暂时|\b(?:today|this time|for now)\b/i.test(change.current)) {
        const key = partition + "\n" + old;
        for (const candidate of byAssertion.get(key) ?? []) {
          if (candidate.s === s) onReplaced?.(candidate.t, () => true);
          clear(candidate);
        }
        byAssertion.delete(key);
      }
    } else if (t.text) {
      const signature = assertion(t.text);
      if (signature) {
        const key = partition + "\n" + signature;
        const existing = byAssertion.get(key) ?? [];
        existing.push(row);
        byAssertion.set(key, existing);
      }
    }
    previous.set(chat, row);
    if (t.text) recent.set(partition, row);
  }
  return sessions;
}
