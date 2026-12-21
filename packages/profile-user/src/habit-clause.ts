// A durable first-person statement may be embedded in a task. Locate the
// statement, not a "likely profession". Keep the topic, polarity and method
// together. Never let a neighbouring instruction complete a missing field.
const cue = /(?:我(?:平时|平常|日常|经常|一般|通常|一向|总是|一直|每回|每次|习惯|更?喜欢|偏好)|我[^，。？！,]{1,30}(?:一般|一向|一直|每次都|总是|通常|习惯|喜欢|偏爱|偏好)|(?:以后|今后|往后).{2,24}时|\bI (?:always|prefer|usually|normally|routinely|generally|typically|tend to|like my|avoid|dislike)|\bmy (?:usual|preferred|default|normal|typical|regular|standard)\b|\bevery time\b)/i;
const disqualify = /(?:现在|刚才|暂且|今天|那次|当前|曾经|曾是|最近才|这周|例子是|条件是|算了|错了|改口|撤回|作废|更正|随便说|打个比方|举例|示范(?:句|如何|一下|表达|的|稿|对话|案例)|参考例|原话|原句|原文|别人|扮演|假设|如果|要是|除非|只是|其实|才会|仅|只[有在适限]|例外|放弃|撤销|不|没有|没说|可是|不过|但|转述|[：:“”‘「」]|(?:同事|朋友|客户|同学|家人|老师|老板|同伴|团队|有人|父母|他|她).{0,8}(?:说|想|希望|表示|习惯|喜欢|偏爱|偏好|要求)|\b(?:if|except|unless|only|just|never|no longer|doesn['’]t|don['’]t|not|but|instead|may|might|maybe|used to|formerly|before now|sometimes|once|occasionally|pretend|say|says|said|wrote|asked|rather than|ignore|temporary|today|yesterday|wrong|cancel|disregard|retract|joking|forget|sample|fictional|translate|quote|colleague|coworker|friend|client|boss|originally|actually)\b)/i;

export function habitClause(text: string): string | undefined {
  const habitual = (s: string) => cue.test(s) || /(?:每(?:回|次|逢).{2,22}我都|给我的.{2,32}一律|我.{2,26}(?:惯用|中意)|\bmy go-to |\bI (?:personally )?like |\bwhenever I |\b(?:for|when|in) .{2,32} (?:as a rule|by default|from now on|from here on))/i.test(s);
  if (!habitual(text) || disqualify.test(text)) return;
  const parts = text.split(/[。！!；;]+|\.\s+|(?<=[?？])\s+/).map(s => s.trim()).filter(Boolean);
  if (parts.length > 4 || parts.some(s => s.length > 128)) return;
  const marked = parts.filter(part => habitual(part));
  if (marked.length !== 1) return;
  let clause = marked[0]!;
  // In a longer turn the speaker can move from the concrete problem to a
  // standing rule. Keep only the self-contained, recurring clause. Exclude
  // reported speech even when there are no quotation marks.
  if (/说(?!明)|表示|提出|要求|给出示范|建议|举例|按照|照着|照搬|\b(?:said|told|asked|quote|copy|assume)\b/i.test(clause)) return;
  const separate = clause.split(/[，,]/).map(s => s.trim()).filter(habitual);
  if (separate.length === 1 && /^(?:每(?:回|次|逢).{2,22}我都|给我的.{2,32}一律)/.test(separate[0]!)) clause = separate[0]!;
  // Terminal questions, even when phrased in first person, have no polarity.
  // Only peel off a distinct request if its own verb starts after a comma.
  clause = clause.replace(/[，,]\s*(?:能不能|可否|可以|能否|能|请|帮我|该怎么|如何|怎么|can you |could you |would you |how do |what )[^，,]{2,52}[?？]$/i, "");
  if (/[？?]|(?:吗|呢|吧)$/.test(clause)) return;
  clause = clause.replace(/\.$/, "").trim();
  if (/(?:比如|例如|或者|大概|有时候|有时|是否|应该|以为|刚好|经常会忘|容易|困扰|自己说|我的名字|名字叫|住址|最近|这[个份段]|那[个份段]|据说|问我|[‘’']\s*$)|\b(?:maybe|think|prefer to be called|their|your|they|someone|often forget|suffer|employer|diagnosed|medicine|religion|believe|now)\b/i.test(clause)) return;
  return clause;
}

export interface HabitFields { topic: string; method: string; english?: boolean }

// Repetition alone can also describe a symptom, an accident or a
// circumstance. Without a preference verb, require a deliberate action.
export function deliberateAction(method: string): boolean {
  return /^(?:一直|一向|总是|通常|一般|都会|每次都|往往)?(?:先|再|看|拿|从|用|选择|带|记|按|把|将|使用|留|保留|比较|画|写|列|标|放|排|读|选|做|找|听|准备|穿|靠|上(?!午|周|次|班|个月)|调整|采用|优先|搭配|挑选|固定|提高|降低|重复|检查|复核|对比|分成|换成|指出|展示|提供|附|配|加|开头|结尾|直接|给)/.test(method);
}

// Identify a temporal frame and an action span. These frames are independent
// of the nouns used by any particular activity, profession or project.
export function habitFields(clause: string): HabitFields | undefined {
  if (/^[a-z0-9 ,+#'’.-]+$/i.test(clause)) {
    const en = clause.replace(/[’']/g, "'").replace(/\b(what|it|that)'s\b/gi, "$1 is");
    if (/['"]|\b(?:you|them|her|him|he|she|myself|it is my|these|those|this|that|live|reside|named|called|my (?:home|wife|husband|son|daughter|partner|mother|father|age|weight))\b/i.test(en)) return;
    const request = /^(?:for|when|in) (?:my )?([a-z -]{2,32}?) (?:as a rule|by default|from now on|from here on), (?:please )?((?:use|show|put|keep|give|include|provide|list|start|end|write|cite|add) .{2,48})$/i.exec(en);
    if (request) return { topic: request[1]!, method: request[2]!, english: true };
    if (en.includes(",")) return;
    const setup = /^my (?:usual|preferred|default|normal|typical|regular|standard|go-to) ([a-z -]{2,20}) for (.{2,32}?) is (.{2,56})$/i.exec(en);
    if (setup) return { topic: setup[2]!, method: "prefer " + setup[3]! + " as my " + setup[1], english: true };
    const sequence = /^I ((?:always|usually|generally|normally|typically) (?:start|finish|end|begin|organize|format|arrange|prepare|plan|review)) (?:my |a |the )?(.{2,32}?) (with|by|using|in|as|on) (.{2,42})$/i.exec(en);
    if (sequence) return { topic: sequence[2]!, method: en.slice(2), english: true };
    const every = /^I (?:do|make|keep|take|write|read|plan|record|draw|organize|review) (?:my |a |the )?(.{2,32}?) (?:with|using|in|on|by|as) .{2,42} every time$/i.exec(en);
    if (every) return { topic: every[1]!, method: en.slice(2), english: true };
    return;
  }
  if (/同学|老板|家人|名字|住址|收入|朋友|父母|同事|用户|过敏|身份证|住在|工资|诊断|治疗|处方|疾病|医院|患者|账号|孩子|出生|师傅|老师|亲戚|[你他她]/.test(clause)) return;
  const each = /^每(?:回|次|逢)([^，,]{2,22}?)(?:的时候|时)?我都(?:会)?([^，,]{2,48})$/.exec(clause);
  if (each && /^(?:先|按|选|用|在|把|给|将|带|拿|记录|记下|查|读|写|配|看|保留|比较|从)/.test(each[2]!))
    return { topic: each[1]!, method: each[2]! };
  const standard = /^给我的([^，,]{2,24}?)(?:里|中|上)([^，,]{2,12}?)(?:请)?一律([^，,]{2,32})$/.exec(clause);
  if (standard && /^(?:按|用|写|列|附|选|从|放|标|保留|省略)/.test(standard[3]!))
    return { topic: standard[1]!, method: standard[2]! + "一律" + standard[3]! };
  // "我平时做 X 都 Y", "做 X 我一般 Y" and "我做 X 一向 Y".
  const marked = /^(?:我(?:平时|平常|日常|一般|通常|经常|每回|每次|一直|总是)(?:在)?)([^，,]{2,26}?)(?:的时候|时|中|里)?(?:，|,)?(?:我)?(?:都会?|会)(.{2,58})$/.exec(clause);
  const spaced = /^([^，,]{2,26}?)(?:的时候|时|中|里)?[，, ]*我(?:还是|比较|一向|一直|平时|通常|一般|更|最)?(喜欢|习惯|偏爱|偏好|常用|总是|通常|一般|都会)(.{2,48})$/.exec(clause);
  const within = /^我(?:在)?([^，,]{2,26}?)(?:的时候|时)?[，, ]*(一直|一向|总是|一般|通常|往往|每次都)(?:是|会)?(.{2,48})$/.exec(clause);
  const match = spaced ?? within;
  const topic = marked?.[1] ?? match?.[1];
  const method = marked?.[2] ?? (match && match[2]! + match[3]!);
  if (!topic || !method || /(?:喜欢|习惯|觉得|知道|通常|用户|他|她|学生|亲戚|医生|同学|伙伴|要求|觉得|提醒|老板|建议|会说|跟我|说过|同事|姓名|想|团队|同伴|工作单位|今年)|^(?:小|老|阿|某).{1,2}$/.test(topic)) return;
  if (/[你我他她]|建议|提醒|忘记|说过|示例|好像|感到|发生|之后|需要|担心|发现|遇到|生病|焦虑|害怕|难受|过敏|出生|打算|希望|考虑|应该|周末才|要求|告诉|听说|因此|因为|顺便|这样|那样|上面|下面|使用者|住在|治疗|工资|来自|年龄|叫做|名叫/.test(method)) return;
  if (!/^(?:喜欢|偏爱|偏好|习惯|常用)/.test(method) && !deliberateAction(method)) return;
  return { topic, method };
}
