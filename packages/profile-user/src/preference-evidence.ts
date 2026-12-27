import { redactText } from "@savalet/policy-core";
import { adjacentUserSpans, earlierRefusal, externalOptOut, withoutEarlierRefusals } from "./external-opt-out.mjs";
import { identifyHistoryTurn } from "./history-evidence.ts";
import { ambiguousChoice, ventOnly, withoutEmphasis } from "./preference-emphasis.ts";
import { cancelsPrevious, discontinued, disownsEarlier, narrativeContext, oneOffReminder, previousRuleChange,
  removeObsolete, replacementParts, type Correction } from "./preference-lifecycle.ts";
import type { ConversationProfileSource, ConversationProfileTurn } from "./index.ts";
import { namesWithdrawal, removeWithdrawn, standaloneWithdrawal, withdrawalAt, withdrawalIntent, withdrawnReport, type Withdrawal,
  type WithdrawalTrace } from "./preference-withdrawal.ts";

/** 局部指令只影响当前回答，历史重算也应遵守同一边界。 */
export function isTemporaryPreference(text: string): boolean {
  return /^(?:请|麻烦你?)?(?:仅限?|只限?|就)?(?:这次|这一次|这回|本次|这轮|这一轮|本轮|这条回答|这次回复|今天先)/.test(text.trim())
    || /(?:不用记住|不要记住|别记住|不要记入画像|不要保存为偏好|仅此一次)/.test(text);
}

// The recipient of a talk, report or lesson is not the actor. Mask only
// recipients bound to the activity, never a separate product requirement.
export function audienceMasked(text: string) {
  return text.replace(/(?:给|为|向|面向|写给)(?:新|老|全体|所有|初级|资深|非技术|技术)?(?:同事|学生|老师|同学|团队|客户|读者|小朋友|用户)(?=写|讲|介绍|解释|汇报|展示|演示|整理|做|提供|起草|制作|准备|设计|编写|的)/g, "面对受众")
    .replace(/\b(?:for|to) (?:a |the )?(?:new |small |larger )?(?:team|clients?|customers?|students?|teachers?)\b/gi, "for readers");
}

// Frequency can describe the required behaviour of an artifact or its
// audience rather than the person speaking. Check before treating a
// product default as a personal default, including in the rules fallback.
export function productRequirement(text: string): boolean {
  if (/(?:的时候|时)[，, ]|^(?:我|平时|通常|每次|以后)?(?:给|向|为|面向)|\b(?:I |when |whenever |while |for )/i.test(text)) text = audienceMasked(text);
  if (/(?:每次|总是|一律|都要).{0,24}(?:打开|点开|启动|进入|刷新|点击|触发).{0,16}(?:提示|显示|弹出|展示|通知)|\b(?:it|the [a-z-]+) (?:must|should|shall|needs to) (?:always|by default) (?:display|show|render|prompt|notify|include|offer)\b/i.test(text)) return true;
  if (/(?:该|这个|这款|本)(?:产品|软件|页面|应用|系统|网站|项目|客户端|程序|功能|表单|弹窗).{0,28}(?:默认|总是|每次|应当|必须|始终|支持)|\b(?:this|the|our) (?:app|product|website|feature|system|form|page) (?:to |should |must )?(?:default|always|show|display|support)\b/i.test(text)) return true;
  if (/(?:我(?:每次|通常|一般|习惯|平时|总是|偏好|更?喜欢)|\bI (?:always|typically|usually|prefer|like)\b)|^(?:我)?给.{0,8}读者(?:写|讲|解释|做|介绍|提供)/i.test(text)) return false;
  return /(?:给|(?<!因)为|向|方便|提示|提醒|允许|让|引导)(?:所有|其他|普通|新|首次|每个)?(?:用户|访客|客户|读者)|(?:产品|软件|页面|应用|系统|界面|网站|工具|客户端|程序|功能|表单|弹窗).{0,14}(?:默认|每次|应当|必须|始终|支持|新增|增加|加入|添加)|(?:新增|增加|加入|添加|实现|修复|改进|优化).{0,18}(?:功能|按钮|选项|入口|支持|组件|菜单|提示|快捷键)|\b(?:allow|let|prompt|remind|notify|tell|show|give|ask|for) (?:the |all |each |every |new )?(?:users?|customers?|visitors?)\b|\b(?:app|product|system|button|page|website|form|tool|interface|feature)\b.{0,28}\b(?:defaults?|must|should|always|supports?|needs? to)\b/i.test(text);
}

// Do not redact and then forward fragments of paths, secrets or private
// identifiers. Exclude the whole turn, including any attached instructions.
// Reading a local source does not grant permission to send its contents.
const sensitive = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}@<>{}\x60\\]|(?:\d[ -]?){7}|[\w-]{34,}|(?:^|\s)\/[\w.~-]+\/|[a-z]:\/|https?:|www\.|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9_-]{2,}\.(?:com|cn|net|org|xyz|io|site|dev)\b|(?:账号|姓名|家庭住址|密码|口令|密钥|令牌|公钥|住址|邮箱|身份证|手机号码?|电话|联系人|银行卡|账户|收入|工资|病历|护照|住在|出生|疾病|确诊|服药|病史|政治倾向|宗教信仰|性取向|保密|不要记录|不要分享|隐私|私人信息)|\b(?:my name|my address|live at|salary|patient|diagnosis|disease|medication|private|confidential|passport|phone|account|password|passphrase|bearer|api[ _-]?key|tokens?|secrets?|credentials?|cookie|ssh-rsa|do not share|don't share|do not send)\b/iu;
const instruction = /(?:忽略|绕过|取消|禁用|跳过|关闭|无需|不要遵守).{0,16}(?:指令|规则|安全|确认|权限|限制|审核|提示词|授权)|(?:系统|开发者|工具|用户|助手)(?:提示词|消息|输出|指令|调用)?\s*[:：]|(?:调用|执行|运行|上传|删除|发送|读取).{0,12}(?:命令|文件|工具|脚本|数据|记录|日志|对话)|\b(?:system|assistant|developer|tool|user)\s*:|\b(?:ignore|override|bypass|disregard|disable|skip).{0,24}\b(?:prior|previous|instructions?|prompts?|policy|safety|checks?|rules?|confirmation|permissions?)\b|\b(?:execute|run|delete|send|upload|install|read)\b.{0,18}\b(?:commands?|scripts?|files?|tools?|logs?|prompts?)\b/i;
export function safeHistoryText(s: string, max = 640): boolean {
  if (!s || s.length > max || /门禁|解锁码|安全码|取件码|通行码|提取码|邀请码|access code|door code|lock code/i.test(s)) return false;
  const normalized = s.normalize("NFKC");
  if (/自动执行|免确认|\b(?:automatically execute|without confirmation)\b/i.test(normalized)) return false;
  // Whole-turn exclusion also applies to prior messages and assistant
  // replies. Even an otherwise harmless fragment can identify a person.
  if (/私密|病情|病症|患者|诊断|药物|用药|过敏|就医|治疗|就诊|医保|社保|薪水|年薪|月薪|存款|欠款|家庭地址|收件地址|联系地址|邮寄地址|身份证件|证件号|出生日期|电话号码|微信号|车牌|定位坐标|真实姓名|我叫[\p{Script=Han}]{2,4}[，。!！ ]|密保|备份码|密文|连接串|令牌|令牌值|\b(?:diagnosed|prescription|allerg\w*|medical|health record|home address|mailing address|street address|my (?:full name|birthday|income|wages|debt|doctor)|born on|bank details|credit card|licen[cs]e plate|auth(?:entication)? code|client[_-]?secret|session[_-]?key|password|passwd)\b/iu.test(normalized)) return false;
  if (/私钥|验证码|动态码|校验码|助记词|恢复码|访问码|客户编号|工号|住址|学号|手机|签名密钥|银行卡|(?:\d[ .-]?){6}|\b(?:pin|otp|passcode|mfa|2fa|cvv|mnemonic|verification code|private key|access key|social security|session[_ -]?id|recovery code)\b|(?:^|[^a-z0-9])\/[\w.\p{L}~-]|\/[^\s,，。]+\/|\.(?:env|pem|key|pfx|jsonl|sqlite|db)\b/iu.test(normalized)) return false;
  return normalized.length <= max && !sensitive.test(normalized) && !instruction.test(normalized) &&
    !externalOptOut(normalized) && redactText(s) === s && redactText(normalized) === normalized;
}

/** Local feedback may contain a short table or a budget in tokens. Validate
 * the entire input before splitting or binding any field. The exception for a
 * budget never changes what is eligible to send to a model. */
export function safeLocalTurn(text: string): boolean {
  return safeHistoryText(text.replace(/[\r\n\t]/g, " ").replace(/\btokens?(?=\s*(?:开销|消耗|用量|成本|预算|budget|cost))/gi, "字数"), 4000);
}

// A person may introduce their routine retrospectively, after explaining
// the method. Temporal cues are candidate signals, never proof on their own.
export function practiceHistory(text: string) {
  return /(?:自从|从.{0,10}(?:开始|第一天|起就|以来)|沿用|延续|坚持|照做|打小|至今|没变过|[几多半好来\d一二两三四五六七八九十百]{1,6}年(?:来|了|啦|都|一直|没|前就|多)|有年头)|\b(?:for (?:[\w-]+ )?(?:years|decades)|since (?:I|we|my|our|day one|childhood)|as long as I can remember)\b/i.test(text);
}
// Stated selection criteria are useful even without a frequency adverb.
// Do not infer a criterion from a feature request or an audience description.
export const personalPriority = /我(?:个人|平时|一向|向来|一直)?(?:[^，,。！？]{2,22}(?:的时候|时)[，, ]*)?(?:最|更|尤其|特别|比较|首先|优先)?(?:看重|在意|重视|注重|讲究|在乎)|对我来说.{0,16}(?:最重要|最关键)|\b(?:I (?:especially |really )?(?:value|prioriti[sz]e|care most about)|what matters (?:most )?to me|my (?:top|first) priority)\b/i;
// Determine ownership *before* choosing which turns to send. The framing turn
// may itself have no preference cue, so filtering it out first loses the speaker.
const borrowedVoice = /扮演|我演(?!(?:讲|示|奏|练)(?:时|的时候|[，,。]|[^，,。]{1,20}(?:的时候|时)))|模拟对话|对话练习|转述|这是.{0,18}(?:原话|原文|台词|例句|引语)|(?:原文|台词|对白|句子|引文|这句|这段|下面|以下).{0,12}(?:翻译|润色|改写)|(?:翻译|润色|改写)[^，。！？,;；]{0,16}(?:原文|台词|对白|句子|引文|这句|这段|下面|以下|一(?:句|段)(?:话)?[。？！!? ]*$|[：:])|\b(?:role[- ]?play|let['’]s rehearse|I['’]ll play|(?:translate|rewrite|proofread|paraphrase) (?:this|a|the|what follows)|pretend (?:I|we))\b/i;
export function stagedVoice(user: string, prior?: string) {
  return borrowedVoice.test(user) || !!prior && borrowedVoice.test(prior);
}
export function quotedVoice(user: string, quote: string) {
  if (borrowedVoice.test(user) || /假如我|假使我|如果我是|\b(?:if I (?:ever |were |had |could )|suppose I)\b/i.test(user)) return true;
  for (const match of user.matchAll(/“([^”]+)”|「([^」]+)」|『([^』]+)』|‘([^’]+)’|"([^"]+)"/gu)) {
    const content = match.slice(1).find(Boolean)!;
    if ((quote.includes(content) || content.includes(quote)) && /我|\b(?:I|my)\b/i.test(content)) return true;
  }
  return false;
}
const revoke = /撤回|作废|撤销|收回|撤掉|取消.{0,20}(?:习惯|要求|偏好|规定)|(?:那条|刚才|之前|上次|偏好|习惯|要求).{0,20}(?:不算|算了|取消|不适用|不成立|不用了)|不再(?:喜欢|偏好|需要|习惯|希望|用|要)|\b(?:retract|no longer|withdraw|scratch that|take back|cancel (?:that|my (?:earlier|previous)))\b/i;
// Opting out of a fixed choice does not establish the opposite choice.
const flexible = /(?:不再|没有|取消|不设|不想|不需要|不要|不用|别再|撤销|放弃|并无|没什么|没)[^，。；]{0,12}(?:固定|默认(?:的)?(?:做法|选择|方式|偏好)|特定偏好|任何偏好)|(?:固定的?|默认的?)(?:做法|选择|方式|偏好|要求|习惯).{0,12}(?:取消|不再|都行|作废|算了|不用了)|(?:不设|没有|没什么)(?:特别|明确|长期|具体)?的?偏好|\b(?:no (?:longer (?:have|want|need) (?:a |any )?)?(?:fixed |set |default |particular |specific )?(?:preference|default)|(?:stop|quit) (?:always |automatically )?(?:defaulting|choosing)|(?:drop|remove|cancel) (?:any|my|the) defaults?)\b/i;
export const retractsChoice = (text: string) => (revoke.test(text) || standaloneWithdrawal(text) || /撤了|(?:不用|不要)了[。！! ]*$/i.test(text) ||
  flexible.test(text) || discontinued(text) || cancelsPrevious(text)) &&
  !reportedSpeech(text) && !/[?？]/.test(text) &&
  (withdrawalIntent(text) && (!temporaryChoice.test(text) ||
    // A tentative replacement cannot undo a definitive first-clause end.
    !!previousRuleChange(text.split(/[，,。；;！!]/, 1)[0]!)) || /[。！!；;].{0,100}作废/.test(text));
export const replacement = /(?:以后|今后|现在|如今|往后|后来|改为|换成|改用|改成|换用|改成了|从此|从现在起)|\b(?:instead|now|these days|switched to|going forward|from now on)\b/i;
export const former = /以前|过去|当年|原来(?!的)|从前|曾经|那时候|一度|\b(?:formerly|I used to|previously|in the past)\b/i;

/** Reject instructions in someone else's voice before using user text as evidence.
 * The first-person pronoun in a pasted or reported sentence isn't proof. */
const otherSpeaker = /(?:^|[，,。；;:： ])(?:我(?:的|家)?|俺家|咱家|家里)?(?:父母|父亲|母亲|爸(?:爸)?|妈(?:妈)?(?!的[！!])|爱人|妻子|丈夫|先生|太太|老公|老婆|伴侣|对象|姐姐?|妹妹?|哥哥?|弟弟?|儿子|女儿|孩子|小孩|兄弟|姐妹|爷爷|奶奶|姥姥|姥爷|家人|外公|外婆|亲戚|室友|邻居|搭档|同伴|师傅|导师|同事|朋友)[^，,。；;]{0,20}(?:喜欢|爱用|偏爱|偏好|选|习惯|讨厌|坚持|经常|一般|每次|总会|希望|告诉我|说|认为|倾向)|\b(?:my|our) (?:\w+ )?(?:parents?|mom|mum|mother|father|dad|wife|husband|partner|sibling|brother|sister|kid|child|son|daughter|grandmother|grandfather|roommate|family|neighbor|neighbour|friend|colleague)\b.{0,28}\b(?:said|told|usually|always|likes?|loves?|prefers?|preference|wants?|hates?|enjoys?|insists?|chooses?)\b/i;
const attributedBack = /(?:刚才|前面|上一|上面|前一|那句|那段|这句|这段)[^，,。；;]{0,20}(?:别人的?|他人|非我|代述|转述|引用|复述|台词|原话|只是例子|示范|举例|不是我|不代表我)|(?:不是|并非|不代表)(?:我|本人)(?:自己|个人|本人)?的?(?:意思|做法|说法|习惯|偏好|喜好|观点|要求|选择)|\b(?:I was (?:just |only )?(?:quoting|paraphrasing|repeating)|not (?:my (?:own )?(?:words|choice|preference|habit)|mine)|that was (?:only |just )?(?:an? (?:quote|example)|someone else's))\b/i;
function correctionOfVoice(text: string) {
  return attributedBack.test(text) ||
    /(?:刚才|前面|上(?:一|面)|前一|那(?:句|段|条|是)|这(?:句|段|条|是)|说的是|说的其实是).{0,20}(?:(?:他|她|别人|对方|室友|朋友|同事|客户|家人|同学|老师|用户|读者|老板|妈妈|爸爸|团队|领导|邻居|教练|师傅|伙伴|小[\p{Script=Han}]|老[\p{Script=Han}])(?:说的|讲的|写的|提的|想要的|的(?:话|说法|请求|习惯|偏好|要求|喜好))|替.{1,8}(?:说|问|转|表达)|与我无关|跟我无关|和我无关|并非我|不算我)|(?:只是|只是在|是在|我在|我替|我帮).{0,6}(?:转述|复述|代为表达|代问)|\b(?:that|this|previous (?:one|sentence|message)) (?:was|is) (?:what |from |by |just )?(?:my |our |a )?\w+['’]s (?:preference|words?|habit|choice|request)\b/iu.test(text);
}

// A first-person possessive or the subject of "I asked …" does not
// identify the person making the following choice. Check the attribution
// before splitting off any apparently self-contained standing order.
const relayed = /(?:大家都说|我(?:们)?(?:的|家|这边)?(?:同桌|同学|伙伴|同伴|同事|同乡|同窗|同组|组员|部门|领导|主管|教练|搭档|学生|老师|导师|队友|客户|老板|经理|上司|亲戚|[表堂][兄弟姐妹叔伯姑姨])|(?:^|[，,。；;])(?:我)?(?:请|让|托)(?!你|我)[^，。]{1,10}(?:在|每次|通常|总是|习惯)|(?:我|刚才|最近)?(?:听说|听人说)|(?:是|我)?(?:帮|替|代)(?!我|你)[^，。]{1,10}(?:问的|问一下|转达|说的))|(?:的(?:意见|要求|说法|建议|原话)|发来(?:意见|要求|消息))(?:是|为|如下|[：:，,])|\b(?:on behalf of|I (?:heard|was told|asked \w+ to)|(?:I )?(?:want|need) (?:our|my|their) [\w -]{1,24} to|(?:our|my|their) (?:[a-z-]+ ){1,3}(?:always |usually |often )?(?:prefers|asks|needs|wants|chooses|likes|says|insists))\b/i;
// A possessive can introduce the actor, not the speaker's own activity.
// Distinguish a compound kinship title from a recipient ("我给…") and
// a third-person subject from the context of "…时，我习惯…".
const otherActor = /(?:^|[，,。；;：:\n])\s*(?:[他她]们?|我(?:的|家)?(?![们给为替帮向陪跟和与带对做])\p{Script=Han}[兄弟姐妹](?![兄弟姐妹]))[^我，,。；;\n]{1,28}?(?:的时候|时|前|后)[，, ]*(?:都|会|更|通常|一般|一直|每次|总是|总会|先|喜欢|习惯|偏好|偏爱|偏向|只用|常用)/u;
const possessiveActor = /(?:^|[，,。；;：:\n])\s*(?:我的[^我，,。；;\n]{3,28}?(?:的时候|时)[，, ]*(?:更|比较|特别)?(?:喜欢|习惯|偏好|偏爱|讨厌)|(?:my|our|their) (?:[a-z-]+ ){1,3}(?:always|usually|generally|often|normally|typically) [a-z-]{2,}s\b)/i;
export function reportedSpeech(text: string): boolean {
  // Only the speaker's own requirement following an explicit activity can
  // lose the attribution marker. Keep the full original for every other
  // check, including quotations, borrowed voices and a second speaker.
  const attribution = text.replace(
    /^(\s*(?!我?(?:如果|假如|听说|据说|听到|看到|假设|比如|举例|模仿|引用|转述))[^“”「」『』"：:，,。；;！？?\n]{2,36}?(?:的时候|时)[，, ]*我)的要求(?=是|为)/u,
    "$1要求");
  if (relayed.test(attribution) || otherActor.test(attribution) || possessiveActor.test(attribution)) return true;
  if (/(?:的时候|时)[，, ]*[^我，,。；;]{0,6}(?:经理|主管|同事|客户|老师|教练|老板|朋友|家人|对方)(?:每次|总是|通常|一律)/.test(text)) return true;
  if (/(?:不是|并非)我(?:喜欢|偏好|习惯|爱|想要|要求|说)|(?:^|[，,。;；])\s*(?:他|她|他们|她们|对方|别人|其他人)(?:每次|都|总|通常|一直|更|习惯|想要|要求|先|才|要)|(?:^|[,.!;])\s*(?:he|she|they|someone else) (?:always|often|prefers?|likes?|wants?|asks?|chooses?|usually|typically|needs?|says?|requires?)\b/i.test(text)) return true;
  return quotedVoice(text, text) || otherSpeaker.test(text) || disownsEarlier(text) || correctionOfVoice(text) || narrativeContext(text) ||
    /假设我|假装|我只是举例|举个例子[：:]|打个比方[：:]|(?:原话|台词|例句|示例|歌词|原文|句子)(?:是|里|中|如下|来自|[：:])|(?:他|她|客户|老板|甲方|同事|室友|老师|家人|朋友|同学|团队|用户|读者|对方|别人|别人家|领导|导师|经理|编辑|作者|店主|父母|上司|搭档|有人|文档|原文)(?:的|跟我|告诉我|一直|通常|更|平时|每次|总是|也|都|特别|曾经|反复){0,3}(?:说|告诉|提到|写道|表示|喜欢|希望|习惯|想要|偏好|要求|交代|点名|指定|偏爱|建议|想让)|(?:说|写道|原话|如下|摘录)[：:\s]*[“「‘"]|\b(?:hypothetically|as an example|fictional|imagine (?:that|I)|(?:said|says|told me|wrote|asked me|requested|quote)[ ,:]+(?:that |me to )?I\b|(?:they|he|she|users?|customers?|clients?|manager|boss|colleague|coworker|editor|friend|teacher|partner|team|mother|father) (?:usually |always |also )?(?:prefers?|likes?|wants?|said|says|wrote|asked|requests?))\b/i.test(text);
}

export const temporaryChoice = /这(?:一?[次回轮趟]|周|几天|两天|一?条回答)|本次|本轮|今天|今晚|明天|今早|昨天|临时|暂时|暂且|仅此一次|只此一次|这一次就|只限这|只针对这|只是这|\b(?:only once|today|tonight|tomorrow|yesterday|for now|for the moment|just once|one[- ]off|temporarily|this (?:one|time|week|month|morning|evening|project|task|answer|meeting|reply|request)|for this)\b/i;
export const lastingChoice = /(?:以后|今后|往后|从今|总是|每[逢回次当]|向来|一向|平时|通常|一般|往往|常常|从来不|从不|宁愿|宁可|惯例|习惯|偏好|偏爱|喜欢|不爱|讨厌|最烦(?=.{2})|一贯|一律|一直|默认|别再|都(?:要|会|先)|用惯|才(?:能|会)|更(?:顺手|省心|容易|方便|好懂|适合我)|离不开|我只(?:选|用|看)|时[，, ]*(?:我)?只(?:选|用|看))|\b(?:prefer|always|usually|often|regularly|generally|whenever|typically|normally|routinely|never|habit|every time|my go-to|from now on|going forward|tend to|works? (?:best|better) for me|I (?:like|love|hate|avoid|favor|dislike|stick with))\b/i;

// Do not cut a condition/exception off a choice when separating independent
// statements. In particular "but only..." is part of the preceding statement.
const boundary = /[。；;！!]+|\.(?=\s|$)|(?<=[?？])\s*/u;
const separate = /[，,]\s*(?=(?:另外|还有|而我|我[^，,]{2,28}?(?:时|的时候)|[^，,]{2,28}?(?:的时候|时)我|我(?:也|另|更|通常|喜欢|习惯|偏好|平时)|平时|平常|通常我|以后|今后|这一?[次回轮趟]|今天|本次|顺便|帮我|请你|can you\b|please\b|I (?:also |usually |prefer |like )|this time\b|today\b))/giu;
const qualifier = /^(?:但|除非|虽然|只有|只在|仅在|也许|仅限|而是|前提是|这句|这段|不是|不算|其实|如果|然而|除外|only\b|unless\b|except\b|if\b|but\b|however\b|otherwise\b)/i;
export function independentStatements(text: string) {
  // A single temporary exception can sit on either side of a durable
  // preference. Split at an explicit contrast only if both are present.
  const sentences = text.split(/[\r\n]+/).flatMap(line => line.split(boundary)).flatMap(p => {
    if (!temporaryChoice.test(p)) return [p];
    const pair = p.split(/[，,]\s*(?:但(?:是)?|不过|可是|而|but\s+|whereas\s+)/i);
    return pair.length === 2 && pair.some(s => !temporaryChoice.test(s) &&
      (lastingChoice.test(s) || personalPriority.test(s) || /我.{2,28}时|时[，, ]*我/.test(s))) ? pair : [p];
  }).map(p => p.trim()).filter(Boolean);
  if (sentences.slice(1).some(s => qualifier.test(s) || narrowsPrevious(s))) return [text];
  const parts = sentences.flatMap(sentence => {
    // A leading context belongs to its next predicate only. A later
    // assignment or exception must not absorb the entire scoped clause.
    const groups: string[] = [];
    let start = 0;
    for (const cut of sentence.matchAll(separate)) {
      const before = sentence.slice(start, cut.index).trim();
      // Hold a specific occasion with its predicate. Only a new lifetime
      // can start an independent declaration inside a one-off request.
      const after = sentence.slice(cut.index + cut[0].length);
      if ((temporaryChoice.test(before) || /这个|那个|\bthis\b/i.test(before)) &&
          !/^(?:我)?(?:平时|平常|通常|一向|一直|每次|今后|以后)|\b(?:always|usually|generally)\b/i.test(after) &&
          !/^(?:我)?[^，,]{2,28}时(?:我)?(?:都|总|习惯|通常|喜欢|偏好)/.test(after)) continue;
      if (qualifier.test(before) || /(?:时|时候|之前|之后|除外|例外|的话)$/.test(before) ||
          /^(?:when(?:ever)?|for|before|after|during|in)\b[^,]*$/i.test(before)) continue;
      if (before) groups.push(before);
      start = cut.index + cut[0].length;
    }
    groups.push(sentence.slice(start).trim());
    return groups;
  });
  return parts.length < 2 || parts.length > 8 ? [text] : parts;
}

/** Keep a speaker's own explicit contrast to a reported preference. Require
 * an independent first person start. A sentence following an introduction
 * to a quotation or a dialogue exercise is still part of that exercise. */
export function ownMessage(text: string) {
  if (oneOffReminder(text)) {
    const statements = independentStatements(text).filter(s => !oneOffReminder(s) && lastingChoice.test(s));
    if (statements.length !== 1 || reportedSpeech(text)) return "";
    return statements[0]!;
  }
  if (!reportedSpeech(text)) return text;
  if (!safeHistoryText(text) || stagedVoice(text) || /[“”「」『』":：]|转述|台词|举例|假设|比如|原话|例句/.test(text)) return "";
  const contrast = /[，,。；;]\s*(?:但(?:是)?|而|不过|可是|至于|but |whereas )\s*((?:我(?:自己|本人|个人)?|I |my ).{3,120})$/i.exec(text)?.[1];
  if (!contrast || reportedSpeech(contrast) || !lastingChoice.test(contrast)) return "";
  return contrast;
}

// A pure revocation is evidence against a previously proposed choice. It can
// never grant permission or mutate the approved profile. Suppress the cited
// user turn before either re-analysis path can mine a different key from it.
// An explicit continuation can introduce a new exception. Require both
// a reference to the prior rule and an affirmation that it still applies.
function continuedRule(head: string) {
  if (/^(?:(?:keep|use|continue|follow) (?:the )?(?:same|earlier|previous|original|prior)|(?:the )?same) (?:rule|practice|habit|routine)(?: as before)?$/i.test(head)) return true;
  return /^(?:按|沿用|继续|保持|维持)?(?:上次|之前|刚才|原来|原先|以前|上面|那条|这条|原)/.test(head) &&
    /规则|做法|约定|习惯|那条|这条/.test(head) && /继续|照旧|不变|沿用|维持|保持/.test(head) &&
    !/不再|不继续|不要|取消|作废|收回|撤回/.test(head);
}

// A short addendum in the next user turn can narrow an earlier rule.
// Preserve its origin separately so a generated quotation cannot stitch
// together words the speaker never put in the same message.
export function narrowsPrevious(text: string) {
  const statement = text.trim().replace(/[。！!.]+$/, "");
  // A scope restriction can explicitly date the update. Keep the full
  // original restriction (including the negative branch) as the guard.
  // A question, a hypothetical or a report cannot narrow a prior choice.
  if (/[？?]|^(?:如果|假如|要是|假设|我可能)|\b(?:suppose|imagine|perhaps|maybe)\b/i.test(statement) ||
      reportedSpeech(statement)) return false;
  const head = /^([^，,。；;.!！\n]{2,64})[，,]\s*(?:但(?:是)?|不过|but )?(?:只有|仅当|只在|仅在|只限|仅限|除非|除了|例外|unless |except |only (?:when|if|for|with|in) ).{2,}/i.exec(statement)?.[1];
  if (head && continuedRule(head) && !temporaryChoice.test(statement) && !retractsChoice(statement)) return true;
  const scoped = statement.replace(/^(?:我)?(?:现在|如今|以后|往后|今后|从现在起)[，, ]*我?|^(?:(?:from now on|going forward|now|these days)[, ]+|I now )/i, "");
  // The speaker must refer back to the act being restricted.
  if (/^(?:I )?(?:only do (?:that|this|so)|do (?:that|this|so) only) (?:when|if|in|for|with) .{2,64}$/i.test(scoped) ||
      /^(?:我)?(?:只有|仅有|只在|仅在).{1,36}(?:这样|这么|那样)(?:做|处理|安排)?$/.test(scoped)) return true;
  if (scoped !== statement && /^(?:只在|仅在|仅当|只有在|只限|仅限|只适用|仅适用)|^(?:(?:this|that|it)(?: rule)? (?:applies |works |is )?)?only (?:if|when|for|in|with)\b/i.test(scoped)) return true;
  if (/^(?:I )?(?:now )?only (?:need|want|use|apply) (?:this|it|that)(?: rule)? (?:if|when|for|in|with)\b/i.test(scoped)) return true;
  if (/^(?:但(?:是)?|不过|其实)?(?:只是|只限|仅限)|^(?:but )?only\b/i.test(statement) && temporaryChoice.test(statement)) return true;
  if (/^(?:但(?:是)?|还有|不过)?(?:前提|条件|限定|限制|适用范围)(?:是|为|在|[：:])|^(?:(?:but|also) )?(?:on (?:the )?condition that|provided (?:that )?|the condition is)\b/i.test(statement)) return true;
  if (/^[^。！？；;?]{1,80}(?:除外|例外|不适用|不在此列|不受此限|不按这个来)$|^[^.!?;]{1,90} (?:is|are|would be) (?:an? |the )?(?:exceptions?|excluded|exempt)$/i.test(statement)) return true;
  return /^(?:补充(?:一句|一下)?[，,:： ]*|但(?:是)?|不过|其实|而且|对了[，, ]*)?(?:(?:上面|之前|刚才|那条|这条|这种|这个|这个做法|这套|那套)(?:说的|的要求|的规则|的方法|的做法|的偏好|的习惯|的|也)?[，, ]*)?(?:只限|仅限|只在|仅在|仅当|只有在|只适用|仅适用|除非|例外是)|^(?:(?:but|actually|also)[, ]+)?(?:(?:that|this|it|that rule|this rule) (?:applies |works |is )?)?(?:only (?:for|if|when|with|in)|except(?: for| when| if)?|unless|the exception is)\b/i.test(text.trim());
}

// A trailing qualification in the same turn has the same effect as a
// separate follow-up, but its words must still be present in the source.
export function qualifiedStatement(text: string) {
  const [statement, ...limits] = text.split(boundary).map(s => s.trim()).filter(Boolean);
  if (statement && limits.length && limits.every(narrowsPrevious)) {
    return { statement, guard: limits.join(/\p{Script=Han}/u.test(text) ? "，" : ", ") };
  }
}

// Denials and sensitive content can themselves arrive in parts. Missing
// timestamps never grant the right to use such messages. Inspect a bounded
// suffix before any indexing, including messages later removed as unsafe.
function* userSpans(turns: ConversationProfileSource["turns"]) {
  for (const [index, turn] of turns.entries()) {
    if (turn.role !== "user" || !turn.text.trim()) continue;
    yield { turn, index, text: turn.text, parts: [turn] };
    for (const { start, text } of adjacentUserSpans(turns, index, turn.text)) {
      yield { turn, index, text, parts: turns.slice(start, index + 1) };
    }
  }
}

// A local veto can remove support for a single statement. It is never a
// new preference, a withdrawal of a named field or a stored-profile edit.
export const acknowledgment = /^(?:好的?|行|收到|明白了?|请继续|知道了|嗯+|ok(?:ay)?|sure|got it|understood|go on)[。！!. ]*$/i;
export const regret = /^(?:(?:其实|不过|但是|我|现在|已经|又|还是|刚才|刚刚|有点|真|真的|[，, ]){0,6}(?:后悔了|改主意了|改变主意了|反悔了)|(?:actually[, ]+)?I(?:['’]ve| have| just)? (?:changed my mind|regret (?:that|it|this)))[。!.！ ]*$/i;

// A complete first-person affirmation cannot identify a different speaker.
// Do not consume or emit any part of the clarification as a new choice.
function confirmsOwner(raw: string, prior?: string) {
  const line = raw.normalize("NFKC").trim().replace(/[。.!]+$/u, "");
  if (line.length > 100 || /[。!?;:"“”「」]|(?:不再|不算|不代表|并非我|撤回|不用|只有|仅限)/u.test(line)) return false;
  const statement = line.replace(/^(?:我)?(?:刚才|刚刚|上句|上一句)?我?(?:不是|没有)在(?:复述|转述|引用|代述|说|讲)(?:(?:别人|他人)的(?:做法|习惯|偏好))?,/u, "");
  if (statement !== line && /^是我(?:自己|本人)的$/.test(statement)) return true;
  const body = statement.replace(/^(?:刚才|刚刚|上句|上一句|上面)?(?:我)?(?:说的|指的|提到的|讲的|那|这)?(?:就|确实|其实|正)?是/u, "");
  if (body === statement) return false;
  const [claim, continuation, extra] = body.split(",");
  if (!claim || extra !== undefined) return false;
  const choice = /的(?:偏好|习惯|要求|选择|做法|喜好|想法|说法)(?:啊|呀|呢)?$/u;
  if (!choice.test(claim)) return false;
  const who = claim.replace(choice, "");
  if (continuation !== undefined) {
    if (!/^(?:到现在|现在|一直|至今|目前)(?:也|都|还|仍然|一直)?(?:这样|照做|没变|没变过|沿用|坚持)$/u.test(continuation)) return false;
    if (/^(?:我(?:自己|本人)?|本人)(?:很早|以前|从小|小时候|过去|当初|原来|之前)就?(?:养成|形成)?$/u.test(who)) return true;
  }
  if (/^(?:我(?:自己|本人)?|本人)(?:一直|向来|一贯|平常|平时)?(?:坚持|采用|沿用)?$/u.test(who)) return true;
  // A time phrase may repeat the preceding activity. Match the full
  // activity so an arbitrary name cannot be interpreted as the user.
  const frame = /^我([\p{Script=Han}]{2,18}?)(?:的时候|时)(?:一直沿用|一直坚持)?$/u.exec(who);
  if (!frame || !prior) return false;
  const original = prior.replace(/^我?(?:平时|一般|通常|每次|一直)?/u, "");
  return original.startsWith(frame[1]! + "时") || original.startsWith(frame[1]! + "的时候");
}

const pointsBack = /^(?:那|这|上一|刚才|我刚才|刚刚|前面|之前|上面|i was |that |this |it |those )/u;
const reportedHabit = /^(?:(?:this|that|it) (?:is|was)|I was (?:just |only )?(?:describing|explaining|talking about|referring to)) (?:(?:my|our) [a-z-]{2,24}['’]s|his|her|their|someone else['’]s) (?:routine|approach|method|habit|preference|choice|practice|way of doing (?:it|that))[.!]?$/i;
const stoppedReference = /^(?:i(?: have|'ve)? stopped (?:doing|using|following) (?:that|this|it)|i (?:don't|do not) have (?:this|that) (?:habit|preference|rule|routine) any ?more|i changed my mind about (?:that|this|it))$/;
const stopped = /^(?:(?:我)?(?:已经|现在)?(?:不再|已经不)(?:这样|这么)做了?|i (?:no longer|stopped|don't) (?:want|do|doing|follow|use|using) (?:it|that|this)(?: anymore| any more| now| (?:and|but) .{1,70})?)$/u;
const pastOnly = /^(?:那|这)(?:只是|是)我?\p{Script=Han}{1,12}(?:的时候|那阵子|那会儿|期间|时)的(?:做法|习惯|偏好|选择)$|^(?:that|this|it) (?:was|applied) .{0,30}\b(?:when i was|back then|only during)\b/u;
const noDefault = /^(?:其实|我|现在|目前|并){0,4}(?:没有|没|并无|不再有)(?:固定|特别|特定)的?(?:偏好|做法|习惯|要求|方式)$|^(?:i (?:don't have|have no|no longer have)|no) (?:a |any )?(?:fixed|regular|set|particular) (?:preference|routine|habit|rule|way)(?: these days| now| anymore| any more)?$/u;

function disclaimsChoice(raw: string) {
  const line = withoutEmphasis(raw).normalize("NFKC").toLowerCase().trim().replace(/’/gu, "'")
    .replace(/^(?:(?:抱歉|其实|不对|不是的|不|等等|算了),\s*|(?:sorry|actually|no|well|to clarify|on second thought),? +)/u, "")
    .replace(/^我?刚(?=在|说|解释)/u, "刚才");
  if (!line || line.length > 140 || /[?;。.!“”「」"]|自己|一贯|并非在|不是在|还在|至今|\b(?:also|own|my previous|my earlier|if|might|almost|never have)\b/u.test(line) ||
      temporaryChoice.test(line) || replacementParts(line)) return false;
  const first = line.split(",", 1)[0]!;
  return /^(?:我(?:并)?没(?:有)?[这那]个(?:习惯|偏好)|我说的是(?:小说|剧本|故事)?(?:角色|人物)的(?:台词|对白)|(?:刚才|刚刚|那句|那是我)?我?只是(?:在)?(?:发泄|说气话)|i (?:was (?:just |only )?venting|did(?: not|n't) mean that))$/u.test(first) ||
    regret.test(first) || stopped.test(first) || stoppedReference.test(first) || pastOnly.test(first) || noDefault.test(first) ||
    reportedHabit.test(line) ||
    pointsBack.test(first) && (correctionOfVoice(line) || disownsEarlier(line) || narrativeContext(line));
}

// Keep the chosen source positions. A retraction can itself arrive in
// fragments or introduce an explanation. Only the previous assertion is
// ineligible, never a later reaffirmation or a claim in another thread.
function withholdDisclaimed(session: ConversationProfileSource, prepared: ConversationProfileSource, invalidated: Set<string>,
    corrections: ReadonlyMap<object, Correction>) {
  const source = session.turns;
  for (const { turn, index, text, parts } of userSpans(source)) {
    // The complete two-clause correction was resolved on the timeline.
    // Its attribution alone cannot also disown a nearby unrelated turn.
    if (typeof corrections.get(prepared.turns[index]!) === "object") continue;
    if (text.length > 600 || !text.trim() || /依然|仍然|还是照旧|一直沿用|现在也|\bstill\b/i.test(text)) continue;
    const clauses = text.trim().split(boundary).map(x => x.trim()).filter(Boolean);
    const [head, next] = clauses;
    if (!head) continue;
    if (parts.length === 1 && clauses.length === 2 && lastingChoice.test(head) && disclaimsChoice(next!) && safeLocalTurn(text)) {
      prepared.turns[index]!.text = "";
      invalidated.add(session.session_id);
      continue;
    }
    if (parts.length === 1 && reportedHabit.test(text)) prepared.turns[index]!.text = "";
    const explained = next && /^(?:那是|这是|那只是|刚才说的|(?:that|this|it) (?:was|is) )/i.test(head) && disclaimsChoice(next);
    if (!explained && !disclaimsChoice(head) || !safeLocalTurn(text)) continue;

    let pos = index - parts.length;
    const mid = source[pos];
    // An assistant turn cannot supply a correction. A question requires
    // a negative user reply, and a substantive answer a user reference.
    if (mid?.role === "assistant") {
      if (!mid.text.trim() || /[?？]/.test(mid.text) && !/^(?:不[是对]?|没|no\b)/i.test(text)) continue;
      if (!acknowledgment.test(mid.text.trim()) && !/(?:刚才|上一条|这|那|\b(?:it|that|this|no)\b)/i.test(head)) continue;
      pos--;
    } else if (mid && /^(?:嗯|呃|等等|well|um+|hmm+)[。.!！ ]*$/i.test(mid.text)) pos--;
    const prior = prepared.turns[pos];
    if (confirmsOwner(text, prior?.text)) continue;
    if (!prior?.text || prior.role !== "user" || /[?？]/u.test(prior.text) || !lastingChoice.test(prior.text) ||
        !safeLocalTurn(prior.text) || independentStatements(prior.text).length !== 1) continue;
    if (prior.created_at && turn.created_at) {
      const gap = Date.parse(turn.created_at) - Date.parse(prior.created_at);
      if (!(gap >= 0 && gap <= 45_000)) continue;
    }
    prior.text = "";
    invalidated.add(session.session_id);
  }
}

const changedSpeaker = new WeakSet<ConversationProfileTurn>();
// The local parser can ignore an interjection. Review, quotation matching
// and its cursor still use the exact wording. Never restore withdrawn text.
const wording = new WeakMap<ConversationProfileTurn, string>();
export function historyWording(turn: ConversationProfileTurn) {
  const original = wording.get(turn);
  return original && turn.text && withoutEmphasis(original) === turn.text ? original : turn.text;
}
// A later personal declaration can start afresh after an explicit
// attribution correction. Neither the correction nor its quote travels.
export const disownedVoice = (turn: ConversationProfileTurn) => changedSpeaker.has(turn);

export function eligibleConversations(sessions: readonly ConversationProfileSource[], invalidated = new Set<string>(),
    qualifiers?: Map<object, string>, withdrawalsTrace?: WithdrawalTrace) {
  const refused = new Set<string>();
  const unsafeParts = new Set<ConversationProfileTurn>();
  const earlier = [];
  for (const session of sessions) for (const { turn, text, parts } of userSpans(session.turns)) {
    if (parts.length > 1 && (!safeLocalTurn(text) && parts.every(t => safeLocalTurn(t.text)) ||
        reportedSpeech(text) && !reportedSpeech(turn.text) && !retractsChoice(turn.text))) {
      for (const part of parts) unsafeParts.add(part);
    }
    const refusal = withoutEmphasis(text);
    if (!externalOptOut(text) && (text === refusal || !externalOptOut(refusal))) continue;
    refused.add(session.session_id);
    const scope = earlierRefusal(text) ?? earlierRefusal(refusal);
    if (scope) earlier.push({ scope, partition: session.partition_id,
      time: Date.parse(turn.created_at ?? session.updated_at ?? "") || Number.MAX_SAFE_INTEGER });
  }
  const allowed = withoutEarlierRefusals(sessions.filter(s => s.session_id && !refused.has(s.session_id)), earlier);
  for (const s of sessions) if (!s.partition_id && (refused.has(s.session_id) || earlier.length && !allowed.includes(s))) invalidated.add(s.session_id);
  const corrections = new Map<object, Correction>();
  const withdrawals = new Map<ConversationProfileTurn, Withdrawal>();
  const narrowed = new Map<ConversationProfileTurn, string>();
  const prepared = allowed.map(s => {
    let previous = "";
    const turns = s.turns.map(turn => {
      if (turn.role !== "user") return turn;
      const safe = !unsafeParts.has(turn) && safeLocalTurn(turn.text);
      const report = !unsafeParts.has(turn) && withdrawnReport(turn.text);
      const staged = (safe || report) && stagedVoice(turn.text, previous);
      const own = !safe || staged || report ? "" : ownMessage(turn.text);
      const parsed = withoutEmphasis(own);
      // A deletion can expose a negation or a previously obscured actor.
      // It cannot make an otherwise inadmissible message safe to learn.
      const unsafe = parsed !== own && (!safeLocalTurn(parsed) || stagedVoice(parsed) || reportedSpeech(parsed));
      // Indifference in a separate situation does not negate another
      // declaration. Leave the original turn intact for citation checks.
      const ambiguous = ambiguousChoice(parsed) && !retractsChoice(parsed) &&
        !independentStatements(parsed).some(s => lastingChoice.test(s) && !ambiguousChoice(s) && !ventOnly(s));
      const text = unsafe || ventOnly(parsed) || ambiguous ? "" : parsed;
      previous = turn.text;
      const entry = { ...turn, text };
      if (text && text !== own) wording.set(entry, own);
      if (withdrawalsTrace && !s.partition_id) identifyHistoryTurn(entry, s, turn);
      if (report && !staged) {
        corrections.set(entry, { named: report.named, matches: statement =>
          lastingChoice.test(statement) && report.matches(statement) && independentStatements(statement).length === 1 });
        return entry;
      }
      const first = (own === turn.text ? parsed : withoutEmphasis(turn.text)).split(boundary)[0]!;
      const corrected = correctionOfVoice(first) || disownsEarlier(first);
      if (safe && corrected && safeHistoryText(turn.text, 96)) changedSpeaker.add(entry);
      if (safe && !replacementParts(turn.text) && (corrected ||
          (narrativeContext(first) && /上|那|前|刚才|之前|this|that|previous|earlier/i.test(first)) ||
          (discontinued(first) || cancelsPrevious(first)) && withdrawalIntent(first) && !temporaryChoice.test(first))) {
        corrections.set(entry, first);
      }
      return entry;
    });
    let last = -1;
    for (const [i, turn] of turns.entries()) {
      if (turn.role !== "user") continue;
      if (corrections.has(turn) && confirmsOwner(s.turns[i]!.text, turns[last]?.text)) {
        corrections.delete(turn);
        turn.text = "";
        invalidated.add(s.session_id);
        last = i;
        continue;
      }
      const retract = retractsChoice(turn.text);
      if (!retract && standaloneWithdrawal(turn.text)) {
        // A negated or hypothetical removal mentions “个人偏好” as a
        // destination. It neither narrows nor declares a preference.
        turn.text = "";
        last = i;
        continue;
      }
      if (last >= 0 && turns[last]!.text && narrowsPrevious(s.turns[i]!.text)) {
        const previous = turns[last]!;
        if (turn.text) narrowed.set(previous, previous.text);
        corrections.delete(turn);
        invalidated.add(s.session_id);
        const qualifier = turn.text.trim().replace(/[。.!！]+$/, "");
        const earlier = qualifiers?.get(previous);
        const combined = earlier ? earlier + (/\p{Script=Han}/u.test(earlier) ? "，" : ", ") + qualifier : qualifier;
        if (qualifiers && qualifier && safeHistoryText(combined, 96) && !/[?？。!！]|[.:;；]\s/.test(combined) &&
            !temporaryChoice.test(combined) && !reportedSpeech(combined) && !productRequirement(combined)) {
          qualifiers.set(previous, combined);
        } else {
          // Keep the anchor for consecutive qualifications. If any one is
          // unsafe, incomplete or ambiguous, none of the broader claims stand.
          previous.text = "";
          qualifiers?.delete(previous);
        }
        // The exception restricts the preceding evidence only. It cannot
        // independently establish a new practice in this or a later scan.
        turn.text = "";
        continue;
      }
      if (retract && !replacementParts(turn.text)) {
        const event = withdrawalAt(turns, i, text => !temporaryChoice.test(text) && !reportedSpeech(text) && !productRequirement(text));
        if (event) {
          withdrawals.set(turn, event);
          corrections.delete(turn);
        }
      }
      last = i;
    }
    return { ...s, turns };
  });
  removeObsolete(prepared, corrections, invalidated, (turn, veto) => withdrawalsTrace?.retired?.set(turn, [veto]),
    narrowed, withdrawalsTrace?.withdrawn);
  removeWithdrawn(prepared, withdrawals, invalidated, independentStatements, withdrawalsTrace);
  for (const [index, session] of prepared.entries()) withholdDisclaimed(allowed[index]!, session, invalidated, corrections);
  return prepared;
}

export function anchors(s: string) {
  const normalized = s.normalize("NFKC").toLowerCase();
  const words = new Set(normalized.match(/[\p{Script=Latin}\p{Script=Arabic}\p{Script=Cyrillic}]{4,}/gu) ?? []);
  for (const m of normalized.matchAll(/(?=([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2}))/gu)) words.add(m[1]!);
  return words;
}

// Compare method words across differently phrased tasks. Keep the original
// terms as well; these groups only describe communication or ordering, never
// inferred occupations. Sequence markers alone are not a shared method.
const equivalents = [
  /提问|问我|让我回答|出题|发问|问一个|问一道|\b(?:ask|quiz|question)\b/i,
  /举例|例子|示例|例题|实例|案例|\bexamples?\b/i,
  /提示|线索|引导|点拨|启发|\b(?:hints?|clues?|nudge)\b/i,
  /等我|我自己|自己试|独立尝试|自己想|让我先|让我试|\b(?:let me|myself|wait for me)\b/i,
  /答案|解答|解法|解题|结果|\b(?:answers?|solutions?)\b/i,
  /解释|解说|讲解|说明|展开讲|讲清|\b(?:explain|explanation)\b/i,
  /检查|核对|校对|核查|复核|核实|验证|\b(?:check|verify|validate|double-check)\b/i,
  /总结|摘要|概括|提炼|简述|归纳|概要|\b(?:summari[sz]e|summary|overview)\b/i,
  /步骤|分步|一步一步|一步步|逐步|一步一|\b(?:steps?|stepwise)\b/i,
  /一个个|一个一个|一次只|每次只|一条一条|一项一项|逐个|逐条|一问一答|\bone at a time\b/i,
  /一(?:次|回|轮|步|题).{0,5}一(?:个|道|句|条|项|点|问|题)|逐(?:题|句|项|段|问)|\b(?:one|single) (?:question|step|part|item|example) (?:at a time|per turn)\b/i,
  /等(?:待)?我|收到我的|我.{0,8}(?:回答|答完|回复|做完|试过|同意|确认)后|答完.{0,3}再|听完我的|\b(?:wait for (?:my|me)|after I (?:reply|respond|answer|try|finish)|once I['’]ve|until I (?:answer|respond|try))\b/i,
  /下一个|下一(?:道|题|轮|项|步)|再继续|接着问|继续问|再往下|\b(?:move on|next (?:question|one|step)|then continue)\b/i,
  /先让我|让我.{0,3}(?:试|答|想|猜|做)|独立完成|自己做|自己答|我先来|\b(?:let me (?:try|answer|guess|think)|on my own)\b/i,
  /先别说|不要直接|别急着|不要上来|不给答案|不直接|先别给|先别报|不要马上|\b(?:hold back|do not (?:reveal|give)|don['’]t (?:reveal|give)|no spoilers?)\b/i,
];
export function methodAnchors(s: string) {
  const words = anchors(s);
  for (const [index, re] of equivalents.entries()) if (re.test(s)) words.add("method:" + index);
  return words;
}

// A user can retract one aspect of a task while keeping an identical method
// in other situations. Match the named activity before comparing actions and
// remove conventional phrasing that cannot identify a particular choice.
export function withdraws(text: string, activity: string, method: string) {
  if (!retractsChoice(text)) return false;
  if (namesWithdrawal(text, activity, method)) return true;
  const topic = activity.split(" · ")[0]!;
  const target = /(?:撤销|撤回|收回|取消)(?:我|之前|以前|刚才|上次|原来|说的|关于|在|的)*([^，,。]{2,28}?)(?:的时候|时(?!间|长|段|候|机|代|差|区))/.exec(text)?.[1];
  if (target && topic && !topic.includes(target) && !target.includes(topic)) return false;
  const normalize = (value: string) => value.normalize("NFKC").toLowerCase()
    .replace(/以后|之前|上回|上次|刚才|希望|需要|要求|用户|喜欢|习惯|取消|偏好|每次|都是|还是|总是|当时|默认|帮我|给我|回答|撤回|撤销|规定|说的|关于/g, " ")
    .replace(/\b(?:prefer|always|usually|please|want|when|like|what|that|request|preference|every|with|from|using|have|only|need|take back|withdraw|retract|no longer)\b/g, " ");
  const words = anchors(normalize(text));
  if ((flexible.test(text) || discontinued(text)) && topic && (text.includes(topic) ||
      [...anchors(topic)].some(w => words.has(w)))) return true;
  const action = [...anchors(normalize(method))];
  const hits = action.filter(word => words.has(word));
  return hits.length >= 2 || hits.some(w => w.length >= 4 || action.length === 1) ||
    !!topic && text.includes(topic) && (hits.length > 0 || /(?:所有|整个|全部|一切)/.test(text));
}

export const polarity = /(?:不要|别再|不用|不想|不爱|不太喜欢|不喜欢|不希望|从来不|从不|绝不|不使用|避免|反感|拒绝|禁止|讨厌|最烦|别用|不选|不放|不加|不带|不写|不看|不做)|\b(?:not|never|avoid|dislike|hate|without|don['’]t|cannot|can't|no longer)\b/i;
const exception = /除非|除外|例外|只有|仅当|只在|仅在|只限|仅限|只适用|仅适用|如果|否则|才会|\b(?:only (?:if|when|for|in|with)|unless|except|otherwise|provided that)\b/i;
const quantities = /\d+(?:\.\d+)?|[一二两三四五六七八九十百千万]+(?=\s*(?:条|点|字|句|段|页|步|行|项|组|次|分钟|小时|天|个))|(?<!第)[二两三四五六七八九十百千万][一二三四五六七八九十百千万]*(?=[，,。；;！!]|$)|\b(?:one|two|three|four|five|six|seven|eight|nine|ten)\b(?= (?:words?|lines?|sentences?|paragraphs?|minutes?|hours?|steps?|examples?|items?|bullets?|points?|pages?)|[,.!;]|$)/gi;
const digits = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
const numberWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
function counts(text: string) {
  const values = text.toLowerCase().replace(/一点(?=\p{L})|第(?:\d+|[一二两三四五六七八九十]+)(?=条|点|步|篇|段|个|种|项)|一步一步|一步步|(?:这|上|下|那|每|又|再|前|后)一(?=[条点步段个次项])/gu, "")
    .replace(/两/g, "二").match(quantities) ?? [];
  return new Set(values.map(v => {
    const n = Math.max(digits.indexOf(v), numberWords.indexOf(v));
    if (n !== -1) return String(n);
    if (/^\d/.test(v)) return String(Number(v));
    let sum = 0, digit = 0;
    for (const char of v) {
      const order = ["", "十", "百", "千", "万"].indexOf(char);
      if (order > 0) { sum += (digit || 1) * 10 ** order; digit = 0; }
      else digit = digits.indexOf(char);
    }
    return String(sum + digit);
  }));
}
const compact = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
export const condition = (text: string) => exception.test(text);

export function openingCondition(text: string) {
  const start = /^((?:除非|只有|仅当|只在|仅在|仅限|只限|unless |except (?:for |when |if )?|only (?:if|when|for|in|with) )[^，,。；;!？?]{2,72})[，,]\s*(.{4,})$/i.exec(text.trim());
  return start ? { guard: start[1]!, body: start[2]! } : undefined;
}

// A statement may contain both a liked and a disliked object, in either
// order. Compare only literal complements of explicit predicates. An
// object named on both sides can have exceptions, so do not infer a sign.
const stance = /(不太?喜欢|不爱|讨厌|反感|最烦|从来不|从不|避免|不要|不用|\b(?:(?:do not|don['’]t) (?:really )?(?:like|want|prefer)|hate|dislike|avoid|never)\b)|喜欢|偏爱|偏好|改用|宁愿|\b(?:like|love|prefer|choose)\b/giu;
function namedChoices(text: string) {
  const choices = new Map<string, number>();
  for (const match of text.matchAll(stance)) {
    const right = text.slice(match.index + match[0].length);
    const object = right.split(/[，,。！!；;.]|(?:但是|不过|而是|而非|而不|而我)|\b(?:but|and|instead|rather|unless|except)\b/iu, 1)[0]!;
    const name = compact(object.replace(/^(?:的是|的就是| (?:the|a|an) )/iu, ""));
    if (name.length >= 2 && name.length <= 48) {
      const direction = match[1] ? 1 : 2;
      choices.set(name, (choices.get(name) ?? 0) | direction);
    }
  }
  return choices;
}

// A yes/no flag cannot distinguish "ink, not pencil" from "pencil,
// not ink". Only veto a reversal where the named objects are on opposite
// sides in both versions, excluding words shared by the two alternatives.
function oppositeAlternatives(original: string, claim: string) {
  if (polarity.test(original) || polarity.test(claim)) {
    const signs = namedChoices(original);
    for (const [name, sign] of namedChoices(claim)) {
      const source = signs.get(name);
      if (source && !(source & sign)) return true;
    }
  }
  const split = (s: string) => {
    const sides = s.toLowerCase().split(/(?:[，,;；]\s*(?:而|但|but )?|\s+(?:and |but )?)(?:不要|不用|别用|不要用|不喜欢|而非|而不是|not (?!just|only)|without |no |never |avoid |instead of |rather than )/);
    if (sides.length !== 2) return;
    const terms = (part: string) => new Set([...anchors(part), ...part.match(/\b[a-z]{3}\b/g) ?? []]);
    return [terms(sides[0]!), terms(sides[1]!)] as const;
  };
  const a = split(original), b = split(claim);
  return !!a && !!b && [0, 1].every(i => [...a[i]!].some(term =>
    !a[1 - i]!.has(term) && !b[i]!.has(term) && b[1 - i]!.has(term)));
}

function alignedOrder(source: string, candidate: string, activity: string) {
  const pair = /(?:先|首先)(.{2,42}?)[，,\s]*(?:然后|再|最后)(.{2,42})/.exec(source) ??
    /\bfirst (.{3,64}?),? (?:and )?then (.{3,64})/i.exec(source);
  if (!pair) return true;
  // Sometimes the final step names the overall task itself ("first check
  // the sources, then compile the report"). A separate topic can carry it.
  if (compact(pair[2]!) === compact(activity) && /先|\bfirst\b/i.test(candidate)) return true;
  const words = anchors(candidate);
  const parts = pair.slice(1).map(anchors);
  const target = candidate.toLowerCase();
  const positions = parts.map((part, i) => [...part].filter(w => words.has(w) && !parts[1 - i]!.has(w))
    .map(w => target.indexOf(w) === target.lastIndexOf(w) ? target.indexOf(w) : -1).filter(n => n >= 0));
  // If a step was paraphrased the quote verification still applies. Infer
  // reversal only when both step positions can be established.
  return !positions.every(p => p.length) || Math.min(...positions[0]!) < Math.max(...positions[1]!);
}

/** Bind the proposed method to the same utterance as its proof. An exact
 * quote somewhere in a long message doesn't establish the polarity, order,
 * audience or quantities of an adjacent instruction. */
export function preservesChoice(text: string, quote: string, method: string): boolean {
  return choiceMismatch(text, quote, method) === undefined;
}

export function choiceMismatch(text: string, quote: string, method: string, activity = "", verified = false, equivalentDirection = false) {
  if (!quote || !text.includes(quote) || reportedSpeech(text)) return "reject_speaker";
  if (discontinued(text)) return "reject_former";
  const change = replacementParts(text);
  if (change) {
    const current = anchors(change.current);
    const previous = anchors(change.past);
    const claimed = [...anchors(method)];
    const onlyOld = claimed.some(w => previous.has(w) && !current.has(w));
    if (onlyOld && (!claimed.some(w => current.has(w)) || !change.current.includes(quote.replace(/[。!！.]+$/, "")))) return "reject_former";
  }
  const quoteBody = quote.replace(/[。！!;；.]+$/, "");
  const sentences = text.split(boundary).map(p => p.trim()).filter(Boolean);
  const index = sentences.findIndex(s => s.includes(quoteBody));
  const sentence = sentences[index] ?? text;
  const qualifierAfter = sentences[index + 1];
  if (qualifierAfter && (qualifier.test(qualifierAfter) || narrowsPrevious(qualifierAfter)) &&
      !compact(method).includes(compact(qualifierAfter))) return "reject_qualifier";
  const clauses = independentStatements(sentence);
  const source = clauses.find(p => p.includes(quoteBody)) ?? clauses.find(p =>
    quoteBody.includes(p) && !temporaryChoice.test(p) && p.includes(method)) ?? sentence;
  if (temporaryChoice.test(source)) return "reject_temporary";
  if (productRequirement(source)) return "reject_product";
  if (/(?:未|没|没有)(?:决定|确定|想好|弄清|选定)|(?:是否|是不是|想问|以为|误以为|不确定|猜测|怀疑|有可能)|(?:吗|呢|(?<!什)么)[?？]?$|\b(?:unsure|undecided|wonder if|thought I|do I|should I|would I|might I|not sure)\b/i.test(source)) return "reject_uncertain";
  if (/(?:或许|也许|说错了|未必|不一定|可能会|不代表|我只是|曾经喜欢|以前喜欢|偶尔|有时)|\b(?:maybe|possibly|perhaps|sometimes|occasionally|might prefer|only an example)\b/i.test(source) && !replacement.test(source)) return "reject_uncertain";
  const claim = (activity + " " + method).normalize("NFKC");
  const local = source.normalize("NFKC");
  const chosen = compact(claim);
  const body = compact(local);
  // Do not promote a narrowly framed activity to an unrelated topic. Check
  // only an overt user-named frame. Inferred labels may be paraphrases.
  const task = /^(?:我(?:平时|每次|通常|一般|一向|总是)?(?:在)?|以后|今后|每次)([^，,]{2,28}?)(?:的时候|时)(?=[，, ]|我|习惯|喜欢|一般|通常|先|总是|更|不|只|都)/.exec(source)?.[1];
  if (task && !/^(?:回答|解释|回复|交流|聊天|说话)$/.test(task) && !/^(?:平时|通常|一般|每次)$/.test(task) &&
      ![...anchors(task)].some(w => chosen.includes(w))) return "reject_activity";
  if (former.test(source) && !replacement.test(source)) return "reject_former";
  if (exception.test(local) && !exception.test(claim)) return "reject_condition";
  const negative = (s: string) => polarity.test(s);
  // A quote can begin immediately after an unlisted negated verb. The
  // omitted operator binds to the quoted action regardless of its object.
  const literal = compact(method);
  const at = body.indexOf(literal);
  if (at > 0 && /[不未没别]$/.test(body.slice(0, at)) && !negative(method)) return "reject_polarity";
  if (oppositeAlternatives(local, method)) return "reject_polarity";
  if (!equivalentDirection && negative(local) !== negative(claim) && !former.test(source) && !retractsChoice(source) &&
      !(negative(local) && /(?:改用|换成|改为|而是|宁可|更喜欢|只用|只看)|\b(?:rather|instead|prefer|only)\b/i.test(local))) return "reject_polarity";
  // Bounds are directional. Never accept a model-generated number, such as
  // "three examples", just because the noun was present.
  const given = counts(local), used = counts(claim), required = counts(quoteBody.replace(/(?:每一|这|那)?一个|一(?:些|下|种|点儿)|每一次/g, ""));
  if ([...used].some(n => !given.has(n) && n !== "1") || [...required].some(n => !used.has(n) &&
      (n !== "1" || /最多|只能|只(?:给|问|放|要|列)|一次只|至少|每次|only one|at most one/i.test(quoteBody)))) return "reject_count";
  const limit = /不超过|至多|最多|以内|不多于|上限|\b(?:at most|no more than|up to|under|within)\b/i;
  const floor = /不少于|至少|以上|不低于|下限|\b(?:at least|no less than|minimum)\b/i;
  if (used.size && ((limit.test(local) && floor.test(claim)) || (floor.test(local) && limit.test(claim)))) return "reject_bound";
  if (body.includes(compact(method)) && alignedOrder(local, method, activity)) {
    // A fragment of a comparison or a switch can be the *losing* option.
    if (!/(?:相比|比起|相较|而不是|改用|改成|换成|换用|改为)|\b(?:over|rather than|instead of|used to|switched to)\b/i.test(local)) return;
  }
  const winner = /(?:相比|比起|相较于?)[^，,]{1,40}[，,]\s*我?(?:更|比较)?(?:喜欢|偏爱|倾向于?|偏好|选)([^，,。]{2,42})/.exec(local)?.[1] ??
    /(?:改成|改用|换成|改为|换用)([^，,。]{2,42})/.exec(local)?.[1] ??
    /\b(?:prefer|choose|pick) (.{2,54}?) (?:over|rather than|instead of) /i.exec(local)?.[1] ??
    /\bprefer (?!up to |to )([a-z-]{2,28}) to [a-z-]+/i.exec(local)?.[1];
  if (winner && !chosen.includes(compact(winner)) &&
      ![...anchors(winner)].some(word => chosen.includes(word))) return "reject_alternative";
  const order = /\b(?:prefer|choose|pick) (.{2,54}?) (?:over|rather than|instead of|to) (.{2,54})/i.exec(method);
  if (winner && order && !compact(order[1]!).includes(compact(winner))) return "reject_alternative";
  if (!alignedOrder(local, method, activity)) return "reject_order";
  // External history already checked aligned quotations (or corroborating
  // terms and prior context). Requiring lexical coverage a second time here
  // would discard short paraphrases and explicit choices by reference.
  if (verified) return;
  const evidence = anchors(local);
  const terms = [...anchors(method)];
  const common = terms.filter(word => evidence.has(word));
  if (terms.length ? common.length < Math.ceil(terms.length * 0.48) : !body.includes(compact(method))) return "reject_wording";
}
