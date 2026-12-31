import { lexical, matches } from "./source.ts";
import type { Candidate, Row } from "./source.ts";

// Discourse cues are independent of any particular subject or selected value.
const filler = /^(?:嗯|啊|哦|靠|草|嘿|好|好的|收到|对了|喂|我靠|操|艹|卧槽|妈的|他妈的|淦|靠北|那个|这个|说真的|行|哎|额|呃|等下|对|是的|就|也|啊对|还有|诶|唉|哦对|等一下|补充一下|嗐|喔)+$/iu;
const pointer = /^(?:这|那|上|前|刚才|刚刚|刚说的|刚才说的|上面|之前|以上|前面|方才)(?:一|几|两|个|条|句|段|的|些|句话|次|项|话|则|部分|是|我|就|那|这|说过|说的|说|事){0,6}$/u;
const thirdParty = /(?:她|他(?!妈的|娘的)|同窗|队友|同学|同桌|朋友|室友|同事|亲戚|家里人|我哥|我姐|我弟|我妹|我妈|我爸|我爹|伙伴|同伴|搭档|邻居|舍友|家人|顾客|客户|队长|师傅|教练|别人|对方|其他人|同门|邻座|[老小][\u4e00-\u9fff](?:的|说|要)|[哥姐弟妹爸妈](?:说|的|自己|让我))/u;
const reported = /引用|转述|发来的|发给我|消息原文|原话|转个|照抄|抄的|代[发写打念抄]|[帮替].{1,8}(?:写|打|抄|传|发|说|选|买|念)|台词|演戏|角色|主角|小说|虚构|翻译|扮演|第一人称|[给让]我.{0,3}(?:发|转|说|念)|来信|代笔|转发|复述|示范|例句|摘录|留言|[“”「」"↑↓]|(?:^|[^我])(?:说|表示|问|讲|念|写道|发来|要求|自述)[:：]?$/u;
const attributedLater = /不是我(?:的|本人|自己|说|用|要|选|写)?|不算我|与我无关|别算我|不是本人|原话|说[他她]|是[他她]的|帮.{1,7}(?:抄|写|发|记|打字|转述)|替.{1,7}(?:写|发|抄|转|打|念|说)|转发|转述|照抄|代[写发抄打读]|发给我的|说的[呀啊吗]?$|自己说的|指[他她]|说的是|复述|[↑↓]|那句是|别人发|台词|复制来|摘录|原文|是.{1,6}(?:发的|要求|偏好|的习惯|的选择)|(?:上句|上一句|前一条|刚刚|上面|这句|那句|前面|之前|刚才).{0,9}是.{1,5}的/u;
const bareSubject = /^(?:这个|那个|事情|上次|东西|安排|上面|我|选择|颜色|习惯|物品|图案|文字|所有|话题|之前|之前的|最初|默认|原来|刚才|刚刚|前面|刚才的|以前|前一句|同一|要求|喜好|其他|偏好|先后|之前那个|规定|格式|一次|这次|那句|这句|用户|自己|本人|饮品|顺序|标签|位置|标记|提醒|内容|标识|备注|图片|样式|方法|方式|早上|一般)$/u;
const repeat = /每(?:[一]?\S{1,6})(?:都|固定|写|用|照|按|挑|装|记|标|同|照旧)|以后|往后|常[吃坐去点买写选拿挑放带]|我必|爱用|总挑|老规矩|照旧|向来|首选|惯例|一贯|固定|一概|每逢|一直|都这么|习惯|一般|统统|永远|就定|惯常|恒定|照这个|从不变|偏爱|总买/u;
const lasting = /以后|以候|之后都|次次|每(?:个|一)?.{0,4}(?:都|回|次|场|份|本|日|天|周|月|年|封|页|张|个|只|顶|样|幅|块|局|条|台|把|款|件|部|双|单|根|支|门|套|晚|批)|一直|常常|常买|常用|我常|平时|总是|我总|我都|我一般|一般都|长年|多年|历来|长期|今后|往后|往常|从今|从现在|一向|向来|一贯|惯例|老习惯|老样子|老规矩|习惯|通常|默认|常规|一律|喜欢|偏[爱好]|昵称|平常|从来|总用|惯用|规矩|固定|总要|最爱|统一|都要|都按|都用|都选|全改|都点|都穿|都吃|都是|都这么|都这样|必加|只用|always|usually|prefer|every |default/iu;
const withdraw = /撤|作废|收回|别留|别再|别记|别存|删|取消|不要了|不要默认|不要再|不再|取掉|无默认|清空|清了|别当|不设|不留|不记|忘了吧|不要保留|不沿用|别固定|没默认|没新的|停用|去掉|废了|不作数|划掉|不算数|别默认|不定了|放弃|别用|废弃|别设|不指定|不当|别保存|不用了|默认关|去默认|不要设|以后不|不[要再]用|不[用要]默认|算了.{0,3}不|看腻/u;
const stop = /取消|撤(?:了|回|销|掉)?|作废|不再|收回|别留|别设|不设|无默认|停用|废弃|别固定|不固定|不要默认|不要了|不要用|忘掉|删掉|算了|不算|别用|换掉|不作数|划掉|不留|去掉|别当|先别记|清掉|放弃|不要记|没默认|不沿用|旧的不用|不用了|看腻|丢掉|不用那个|没了默认|不定了|别再|别保存|不指定|不保留|不当默认|不记了|不记|不用原来|不默认/u;
const change = /改成|换成|换作|改为|新默认|改用|改填|换了|改了|改回|更换|换到|改到|改选|更新|换回|改默认|从(?:此|现在)|往后|今后|以后|再也不|切到|换[成用]?|切换|代替|取代/u;
const oldValue = /(?:不再|从不|从来不|拒绝|禁止|不要|不用|别用|不选|绝不|不吃|不穿|不喝|不买|不会|不爱|不喜欢|别再|不是|没用|不配|不想要|不加|别加|别买|不拿|避免|嫌弃|作废|别留|换掉|不带|不用再|不看|别说|不需|去掉|否定|取消)$/u;
const placeholder = /^(?:以前|原来|之前|默认|我|你|没新的|不再|往后|尚未|应该|照旧|未知|没设置|没有|不再设置|不再默认|取消默认|我自己|没说过|未提及|不清楚|无|没说|不要|不是|改用|以后|都|每次|设置|我说|我说的|自己|换|以后都|其他|行吗|那个|这次|其他人|不要了|不设|没定|不定|不固定|不设置|不指定|不再设|先不定|不设默认|没默认|不知道|未决定)$/u;
const neutral = /^(?:没定|不确定|未定|待定|没说|没选|不一定|那样|这个|同上|一样|随便|就|以后|以后都|一直|之前|原来|现在|同样|这样|以往|有空|我自己|我本人|本人|是的|算了|别了|不|没|行|未知|取消|作废|改|换|是|要|都签|我|她|他|每[一]?.{1,2}|以后.*这样|[填写刻放用排挑选])$/u;
const reference = /^(?:那|这|刚才|上面|前面|之前|刚刚|最后|方才|上条|上回|上次|那回|刚说|前一)(?:一|个|条|句|段|些|事|次|项|的|话|我|都|是|说|刚|那|这|才){0,9}/u;
const attributeOnly = /^(?:默认|以前|之前|原来|刚才|我说|那个|这个|我的|的|声音|响声|功能|颜色|位置|语音|格式|样子|那条|那项|旧|旧的|常用|惯常|习惯|规定|原先|提示|模式|那种|要求|偏好|选择|当前|说的|是|都|用|设|我|要|就|不|说|那句|那个事|那次|那一|一直|原本){1,5}$/u;
export const personal = /我(?:本人|自己|呢|的|那份|这份|这边|那杯|这杯|常|每|惯|通常|一般|一直|爱|平时|总|就|选|要|用|挑|都|固定|才|想|得|只|从来)|轮到我|至于我|但我|而我|我说我|我不是[他她]|咱俩|以后叫我|喊我|[给帮替]我|我的话|说回我|我来|问我|我也|换我|本人/u;
export const temporary = /这[一]?次|这[一]?回|[仅只]这|临时|今天|今儿|今晚|这周|仅此|这批|这份|下次再|例外|破例|暂时|仅限|限本|仅本|一次性|只做|只限|试一下|就这|(?:本|当)次|这场|这趟|这张|仅今天|明天先/u;
export const uncertain = /[？?]|未定|没想好|不确定|还没|待定|先别|不一定|没选|没说|再想想|再说|没提|也许|看情况|纠结|不清楚|待会|等等|要不|不急|没准|谁知道|不知道|不明白/u;
export const order = /顺序|次序|排序|先后|排列|列序/u;
export const ordinal = /先|次序|顺序|首[项列行栏格]|开头|其次|排序|第[一二12]|打头|最前|随后|前后|排头|后一个/u;

export const isFiller = (s: string) => s.length <= 32 && filler.test(s);
export const isReport = (s: string) => thirdParty.test(s) || reported.test(s);
export const isRecurring = (s: string) => lasting.test(s) || repeat.test(lexical(s));
export const isUpdate = (s: string) => change.test(s);
export const isWithdrawal = (s: string) => withdraw.test(s) || stop.test(s);
export const isPlaceholder = (value: string) => neutral.test(lexical(value)) || placeholder.test(lexical(value));
export const pointsBack = (s: string) => reference.test(s);
export const refersToField = (s: string) => attributeOnly.test(s) || pointer.test(s);
export function bareWithdrawal(s: string) {
  const prefix = s.split(withdraw, 1)[0]!;
  return !prefix || attributeOnly.test(prefix) || reference.test(prefix);
}

function title(s: string) {
  return lexical(s).replace(/^(?:我自己|我本人|本人|咱|我们|我的|自己|用户|我|默认|常用|之前|上次|关于|那条|那个|这个|说回|提到|说到|刚说的|整理|处理|制作|写|更新|给|把|的){0,4}/u, "").replaceAll("的", "");
}
function specific(t: string) {
  return t.length >= 2 && t.length <= 18 && !bareSubject.test(t) && !pointer.test(t) && !isFiller(t);
}

const attributes = [
  order, /色|配色/u, /响|声音|音效|铃|声调|提示音|语音|音量/u, /图案|图形|纹样|图标/u,
  /间隔|数量|分钟|时长|次数|秒|几个|几声/u, /署名|签名|落款|称呼|昵称/u,
  /类型|格式|后缀|扩展名/u, /材质|材料|用料/u, /位置|方向|朝向/u,
];
export function axis(field: string) {
  return attributes.findIndex(pattern => pattern.test(field));
}
export function distinctFields(a: string, b: string) {
  const left = axis(a), right = axis(b);
  return left >= 0 && right >= 0 && left !== right;
}

// Keep spelling variants local to the cited turns. They may help follow a
// later retraction but never change the wording of the selected value.
export function namesFor(candidate: Candidate, support: Row[]) {
  const name = title(candidate.subject);
  if (!specific(name)) return [];
  const names = new Set([name]);
  for (const row of support) {
    const token = title(row.t);
    if (token === name || !specific(token) || token.length > 9 || isReport(row.t) ||
        lasting.test(row.t) || isWithdrawal(row.t) || uncertain.test(row.t) ||
        candidate.values.some(v => matches(v, token)) || /[换要设填买用给列排贴点选]/u.test(token)) continue;
    if (token.includes(name) || name.endsWith(token) ||
        (name.length === token.length && name.length >= 3 && [...name].filter((c,i) => c !== token[i]).length === 1)) {
      names.add(token);
    }
  }
  return [...names];
}
export function mentions(names: string[], line: string) {
  const text = lexical(line).replaceAll("的", "");
  return names.some(k => text.includes(k));
}
export function refersTo(names: string[], text: string) {
  if (mentions(names, text)) return true;
  const t = title(text);
  if (!specific(t)) return false;
  return names.some(k => k.startsWith(t) || k.endsWith(t) ||
    (t.length >= 3 && t.length === k.length && t[0] === k[0] && t.at(-1) === k.at(-1)));
}

// A switch to first person is local to its clause. It cannot turn a
// previous speaker's value (or their habit marker) into the owner's.
export function ownerClause(text: string) {
  if (!thirdParty.test(text)) return text;
  const clauses = text.split(/[，。；,;]|(?=但我|而我|至于我|我本人|我自己)/u);
  const own = clauses.filter(c => /^(?:但|而|至于)?我/u.test(c.trim()) && !thirdParty.test(c));
  return own.length === 1 ? own[0]! : "";
}

export function affirmed(row: Row, value: string, subject: string) {
  const word = lexical(value), text = lexical(row.t), at = text.indexOf(word);
  if (!word || at < 0 || isPlaceholder(value) || (word.length === 1 && /\p{Script=Han}/u.test(word) && text.length > 5)) return false;
  if (!matches(value, ownerClause(row.t))) return false;
  // A nominal complement after the value may name a different object.
  // Without a matching subject we cannot attach it to an earlier heading.
  const tail = text.slice(at + word.length);
  if (subject && /^的(?!那种|这种|那款|这款|那个|这个)[\p{Script=Han}]{2,}/u.test(tail) &&
      !matches(subject, tail) && !matches(subject, text.slice(0, at))) return false;
  return !oldValue.test(text.slice(0, at)) &&
    !/^(?:作废|取消|换掉|不要|不用|算了|撤回|不再|的不要|不行|不合适|没定|看腻|划掉|的是他|是她的|是他的|他才|她才)/u.test(text.slice(at + word.length));
}

export function* neighbors(all: Row[], turn: Row, direction: 1 | -1) {
  for (let step = 1; step <= 8; step++) {
    const row = all[turn.id - 1 + step * direction];
    if (!row || row.chat !== turn.chat || Math.abs(row.at - turn.at) > 45_000) return;
    if (row.actor === "U" && !isFiller(lexical(row.t))) yield row;
  }
}

// First person inside a quotation is insufficient. Look both for a preceding
// speaker and for a correction that arrives a few fragments after the value.
export function notOwnersWords(all: Row[], turn: Row) {
  const text = turn.t;
  if (/[“”「」"↑↓]|(?:我|他|她)(?:只是|帮人)?(?:代发|转述|照抄)|台词|代笔|角色扮演|翻译|[给替帮](?!我(?:买|写|点|选|留|发|带|剪|做|画|设计))[^，。]{1,6}(?:买|写|点|选|留|发|带)/u.test(text)) return true;
  let tail = "";
  for (const row of neighbors(all, turn, 1)) {
    const s = lexical(row.t);
    if (!s) continue;
    if (/^(?:不是|并非)(?:帮|替|给)|不是他|不是她|不是别人的|别搞混|不[是要]我.*吗/u.test(s)) break;
    if (!tail && /^(?:演一|演个|假设|示范|例句|如果|翻译|帮我改|\S+?说[“「"])/u.test(row.t) &&
        !/这句|那句|上面|前一|刚才|刚刚|上一|刚说|这话|那话|之前|上句/u.test(s)) break;
    tail += s;
    if ((attributedLater.test(tail) && (thirdParty.test(tail) ||
        /不是我|转述|转发|代[写打发]|抄的|台词|与我无关|照抄|不是本人|别算我/u.test(tail))) ||
        /^(?:这句|那句|上面|刚才|上一句|这条|那条|刚才那句)(?:都)?是.{1,7}的$/u.test(tail)) return true;
    if (!pointer.test(tail) && !/^(?:这句|那句|上句|刚才|这条|那条|刚发的|上条|说的|那是|这|那|那句是|这句是)?(?:我|是|给|帮|代|替|转|抄|写|发|他|她|我妈|我爸|同学|同事|邻居|朋友|原话|指的|刚才){1,5}$/u.test(tail)) break;
  }
  const previous = neighbors(all, turn, -1).next().value;
  if (!previous) return false;
  const s = previous.t;
  if (/(?:没|未|别|不|不想)说[。呢呀啊]?$|(?:给|帮|替)我[写剪买选点画发做]/u.test(s) && !thirdParty.test(s)) return false;
  if ((reported.test(s) && !/[。”」]$/u.test(s)) || (isReport(s) && /(?:说|讲|问|留言|口述|本人|原话|照抄|发来|转给我|发给我|是|[:：])$/u.test(s))) {
    if (!personal.test(text) || !/^(?:我自己|但我|而我|我本人|换我)/u.test(text)) return true;
  }
  return thirdParty.test(s) && !personal.test(text) &&
    (s.length <= 4 || /(?:的|给|用|说|要|爱|喜欢|放|常用|是|那份|那杯|选择|本人|自己|平时|每次|[：:])$/u.test(s));
}
