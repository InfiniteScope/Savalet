import { countedChoice } from "./write-context.ts";
/** Evaluate detached framing turns around a complete statement. This scan is
 * independent of the extractor's support/exclusion choices. It only vetoes. */
import type { Fact, Row } from "./source.ts";
import { lexical, matches, conditional, localOnly, roleOther, cancel } from "./source.ts";
import { otherAttribute } from "./revocation.ts";

const aside =
  /^(?:先|再|我|其实|还|对了|等一下)?(?:等一下|等等|忘了说|补一句|补充一下|纠正一下|更正|还有一条|说明一下|想起来了|补充说明)$/u;
const pointerOnly =
  /^(?:刚才|上|前|之前|刚刚|先前|这|那|上边|前边|上面|前面)(?:一|面|那|这|边|的|一小)?(?:条|句|句话|几句|段|段话|几条|个|几项|说法|那句|内容|规定|偏好|事情|事|习惯|默认|约定|要求)$/u;
const limitedRemark =
  /^(?:但|不过|其实|仅仅|只是|只|就|这|是|个|上面|刚才|还|也|仅|那|前面|就是|我|拿来){0,4}(?:仅?限于|仅用于|只适用|只限|仅在|只在|临时|一次性|举例|假设|示范|做示范|打比方|比喻|模拟|试用|试验|随口说的|并不代表)/u;
const loose =
  /^(?:呃+|嗯+|哦+|啊+|唉|喂|我靠|妈的|他妈的|艹|淦|等下|慢着|等等|这条|这项|那个|这个|前面|刚才|刚刚|上面|前一句|那句话|之前说的|说的那个|上面那条|这条规则|这项习惯|之前的设置|我想想|还有|补一句|补充|对了|其实|怎么说|然后|这个默认|说错了|不对)$/u;
const quotation =
  /(?:转[发交给述来]|[帮代替].{0,5}(?:传话|传达|说的|转|问|发|写的)|代人|转达|引文|引用|照[搬抄]|复制|台词|模仿|模拟|扮演|原话|别人|并非(?:我|自己)|不代表我|与我无关|(?:他|她|他们|人家).{0,6}我转|^以下.{0,8}(?:留言|说法|要求)|^这.{0,8}的$)/u;
const retract =
  /^(?:现在|以后|今后|删除|撤回|取消|忘掉|刚才|刚刚|前面|上面|新的|那句|这句|我|这个|那个|这里|这条|那条|这项|那项|的|习惯|规则|默认|约定|前一条|上一[条句]|这句话|刚说的|原来的|偏好|设置|方法|先|之前|刚|全都|全部|都|做法|把|了|刚刚的|原先){0,7}(?:撤回|撤销|撤掉|撤了|取消|作废|删了?|收回|不用了|别用|忘了|不留|不生效|不设|没设|不固定|不算|不作数|算了|不对|改口|改主意|说错|不再有默认|不写入|不要记|忘掉|删除|不要照着做|不再照做|别保留|不再用|别记|别再用|不要了)(?:了|掉|吧|啊|哈|哦|再用|长期习惯|默认|设置|规则|那条|这个|前面那条|刚刚的规则|上面说的){0,3}$/u;
const unclear =
  /(?:还?没(?:决定|确定|选|定|想好)|下(?:次|周|回)再说|犹豫|再看看|没说好|不确定|不一定|还没|算我没说|改主意|改口了|只是说说|打个比方|开玩笑|举例|例子|示范|演示|假设|模拟|开个玩笑|不是真的|只是在说|说着玩)/u;
const temporary =
  /^(?:这里|我说|每次|刚才|上面|那个|这个|仅|只|只是|就|限|是|都|前面|也|只限|我|这条|其实|先|还是|暂时|仅仅|仅限|只在|仅在){0,4}(?:假如|如果|临时|暂时|今天|这(?:一)?[次回天张份周条版个批页]|本[次周月批页]|刚才|只有|偶尔|有时候|有时|限定|单次|仅供|只供|限用|只用于|仅用于|用于|一次性|某种情况|特殊情况)/u;
const foreign =
  /(?:[他她]|朋友|同伴|同学|同事|室友|家人|邻居|网友|搭档|队友|同桌|师[兄姐]|同门|同屋|亲戚|[哥姐弟妹]|客户|老[一-龥]|小[一-龥])(?:.{0,7})(?:发的|发来|说的|的$|的习惯|写的|喜欢的|的要求|让我|要的|打的|指定的|选的|留言|要求|习惯|意思|台词)/u;
const standaloneDelete =
  /^(?:忘掉|别记|撤回|取消|删除|删掉|不要记|去掉|清掉|忘了)(?:刚才|刚刚|之前|前面|上面|上次|这条|这个|上一条|前一条|刚说|我|的|内容|说的|那条|习惯|规则|默认|偏好|约定|设置|相关|吧|啦|了){1,6}$/u;
const followUp =
  /^(?:我|我的|现在|从今|新|以后|这条|上面|这项|之前|那个|这个|全部|全|都|统一|刚才|还是|原来|的|默认|偏好|习惯|设置|就){0,6}(?:不要再|不再|别再|不想|不用再|别照|不要照|不写入|请勿|不留|不存|不保留|不采用|不认|不算|不设|先不设|取消|作废|遗忘|忘掉|撤销|撤回|收回|改口|我撤|不对|说错了)/u;
// A postscript can change who an otherwise first-person statement is about.
// Match the whole referential clause. A fresh sentence such as "我哥买了..." is
// not an attribution. Read the original stream even for lines marked excluded.
const frame =
  /^(?:嗯|其实|刚才|刚刚|刚|前面|上面|上条|上一条|前一条|上一句|那句|这句|那条|刚说的|以上|说白了|哦|补充|不对|那个|这个|说错了|那个事|原来|之前|前一句|那句话|上一个)/u;
const person =
  /^(?:[他她](?:们|俩)?|别人|人家|[小老]\p{Script=Han}{1,3}|(?:我|俺|咱)?(?:的)?(?:那位|这个|那个)?(?:邻居|朋友|同学|同事|帮手|队友|同伴|室友|师[兄姐弟妹]|客户|搭档|同桌|亲戚|队长|同屋|伙伴|同门|舍友|网友|家人|家属|老板|导师|同僚|伙伴|老师|学生|同窗|学[长弟姐妹]|店主|对象|同组(?:那位)?|[堂表]?[哥姐弟妹]|爸|妈|爱人|室长|合伙人|组员|组长)[哥姐弟妹爸妈]?)(?:的|那边|说的|那份|发的|要的|的偏好|的习惯|的意思|的需求|的选择|啊|呀|哈|呢|啦|哦){0,3}$/u;
function pointsElsewhere(word: string) {
  // Read the discourse marker and the relation separately. Neither "我"
  // nor an arbitrary noun after "我的" identifies another speaker.
  if (
    /(?:代|帮|替).{1,7}(?:传达|转告|传话|打字|代笔|代打|打的|说的|念的|写的|捎话|回答的|转的|发的|转发|复述)(?:而已|了|哈|啊)?$/u.test(
      word,
    ) ||
    /^(?:我|我在|刚刚|上面|刚才|是|只是|这是|那是){0,4}(?:照读|借用|读|重读|念|复述|复制|念的|转述|转发|引用).{1,12}(?:的说法|的原句|的原文|的意思|的原话|的要求|的偏好|的台词)$/u.test(
      word,
    )
  )
    return true;
  const original = word;
  let rest = word.replace(/^我(?=刚|前面|上面)/u, "");
  for (let i = 0; i < 4 && frame.test(rest); i++) rest = rest.replace(frame, "");
  const attribution =
    /^(?:我)?(?:说的那个人|讲的那个人|指的那个人|说的那个|讲的那个|指的那个|指的|讲的|说的|关于|指|是说|说过的|那是|这是|是)(?:只是|其实|就|还是)?(?:是)?/u;
  if (!attribution.test(rest)) return false;
  if (original === rest && /^是(?:我)?[^他她]/u.test(rest) && !/的$/u.test(rest)) return false;
  return person.test(rest.replace(attribution, ""));
}
function redirected(f: Fact, anchor: Row, rows: Row[]) {
  let combined = "";
  for (const r of rows.slice(anchor.id, anchor.id + 8)) {
    if (r.chat !== anchor.chat || r.at - anchor.at > 23000 || r.gap > 12500) break;
    if (r.actor === "A") continue;
    const t = lexical(r.t);
    if (!t || t.length > 28) break;
    if (
      aside.test(t) ||
      pointerOnly.test(t) ||
      (r.speechContext === "owner" && /是我(?:本人|自己)?的/u.test(t))
    )
      continue;
    if (/^(?:嗯+|等下|等等|我靠|妈的|呃+|哦+|靠|补充一下|补充|纠正一下|再补一句|等会)$/u.test(t)) continue;
    if (
      f.trail?.support.includes(r.id) &&
      /^(?:每一?.{1,2}|都|一直|以后|往后|今后|就|按|这样|一样|这个|用|这么|做|来|哦|哈|吧)+$/u.test(t)
    )
      continue;
    if (countedChoice(r, rows, (id) => f.cite.some((c) => c.id === id))) continue;
    combined += t;
    if (combined.length > 36) break;
    if (pointsElsewhere(combined)) return true;
    if (
      /^(?:我|刚刚|刚才|上面|那句|上一句|前面|刚才的|只是|刚|我是|刚说的){0,5}(?:代笔|代写|代发|转述|帮人发|代人写|照着抄|替人说|照读)(?:的|的哈|而已|啊)?$/u.test(
        combined,
      )
    )
      return true;
    if (
      !/^(?:那|这|这个|那个|事|其实|前面|上面|之前|说的|指的|讲的|指|讲|刚|刚才|刚刚|那句|这句|上条|上一句|上句|前一句|那条|之前的|我|是|说|关于|的|只是|说错了|不对|以上)+$/u.test(
        t,
      )
    )
      break;
  }
  return false;
}
// A first-person marker may itself be quoted. A short, open frame
// preceding the untrusted evidence takes precedence over that marker.
// Stop at a real break, a completed quotation or an explicit close.
const introducesText =
  /(?:打比方|原话(?:如下|是)?|转述(?:一下|如下)?|举(?:个)?例(?:子)?|(?:临时|模拟|假装)(?:演戏|扮演|对话)|台词|示范一下|照读|照着念|复制如下|转发一下|代人写|代写|[说讲]道|这么说|这么讲|(?:别人|[他她]|同学|朋友|同事|室友|同桌|我[哥姐弟妹])说|(?:发|转|传)给我的|^这(?:个)?是.{1,7}要的)$/u;
function openFrame(anchor: Row, rows: Row[]) {
  for (let i = anchor.id - 2; i >= Math.max(0, anchor.id - 10); i--) {
    const r = rows[i]!,
      next = rows[i + 1]!;
    if (r.chat !== anchor.chat || next.gap < 0 || next.gap > 6500 || anchor.at - r.at > 20000) break;
    if (r.actor !== "U") continue;
    if (
      /[”」»]/u.test(r.t) ||
      /^(?:引文结束|引用完毕|原话到此为止|回到现实|转述完了|演完了|例子结束)$/u.test(lexical(r.t))
    )
      break;
    if ((r.t.length <= 28 && introducesText.test(lexical(r.t))) || /[“「«]$/u.test(r.t)) return true;
  }
  return false;
}
export function nearbyQualifier(f: Fact, rows: Row[], compact = false) {
  const valueRows = f.cite.filter((c) => f.values.some((v) => matches(v, c.quote)));
  if (!valueRows.length) return true;
  const first = rows[valueRows[0]!.id - 1]!,
    last = rows[valueRows.at(-1)!.id - 1]!;
  if (openFrame(first, rows) || redirected(f, last, rows)) return true;
  const members = new Set([...(f.trail?.support ?? []), ...(f.trail?.withdrawn ?? [])]);
  for (const dir of [-1, 1]) {
    const anchor = dir < 0 ? first : last;
    // Bound the walk to one statement. Skip only explicit supporting turns,
    // acknowledgements and unresolved pointers. A new subject stops the walk.
    for (let i = anchor.id - 1 + dir, n = 1; n <= 10 && i >= 0 && i < rows.length; i += dir, n++) {
      const r = rows[i]!,
        gap = dir === 1 ? r.gap : rows[i + 1]!.gap;
      if (
        r.chat !== anchor.chat ||
        gap < 0 ||
        gap > (dir === 1 ? 12500 : 4500) ||
        Math.abs(r.at - anchor.at) > 26000
      )
        break;
      if (r.actor === "A") continue;
      const word = lexical(r.t);
      if (word.length > 42) break;
      if (aside.test(word) || pointerOnly.test(word)) continue;
      if (
        dir === 1 &&
        r.speechContext === "owner" &&
        /是我(?:自己|本人)?的(?:习惯|偏好|选择|做法|要求|决定|想法|东西)$/u.test(word)
      )
        continue;
      if (dir === 1 && countedChoice(r, rows, (id) => f.cite.some((c) => c.id === id))) continue;
      if (members.has(r.id)) {
        if (
          f.trail?.support.includes(r.id) &&
          /(?:不代表我|转给你|我只是转|这是示范|临时模仿|都没决定|^只是举例)/u.test(word)
        )
          return true;
        continue;
      }
      if (otherAttribute(f, word) && !matches(f.subject, word)) break;
      if (dir === 1) {
        const named = matches(f.subject, word) || f.values.some((v) => matches(v, word));
        // A tentative parent object cannot acquire another object's choice.
        const pending =
          /^(?:我|那个|这个|至于|说回)?([\p{Script=Han}]{1,8}?)(?:子|那项|那个|的)?(?:还在想|待定|未定|还?没定|还?没想好|以后再说|再考虑)$/u.exec(
            word,
          );
        if (pending && (named || lexical(f.subject).endsWith(pending[1]!))) return true;
        const pointer =
          /^(?:上面|上述|前面|以上|刚才|刚刚|这几|那几|这[个句话条项段]|那[个句话条项段]|这不是|这不代表|这是|那是|我(?:刚|只是|代|替|转|说|帮|这|那|照))/u.test(
            word,
          );
        // A new instruction can itself be conditional, a quotation or a
        // revocation. Only detached modifiers refer to the preceding claim.
        if (
          !named &&
          !pointer &&
          (/^(?:别再|不要再|不用再)(?!记|存|照|按|用|固定|保留|默认|执行|设置|学习|保存|写入|采纳).{2,}/u.test(
            word,
          ) ||
            (word.length > 12 && /[，,。；;“”「」]/u.test(r.t.slice(0, -1))) ||
            (word.length > 10 &&
              /(?:新|另一|给.{2,}用|以前写|之前写|以后写|作.{1,3}名|时.{1,8}再|演一段)/u.test(word)))
        )
          break;
        if (
          /^我(?:的)?(?:室友|朋友|同事|同学|[哥姐弟妹])(?:也|却|只)?(?:喜欢|想要|用|选|买)(?:别的|其他的|不同的|另一种)$/u.test(
            word,
          )
        )
          break;
        if (limitedRemark.test(word)) return true;
        if (quotation.test(word) && !/^这(?:次|张|份|回).{1,16}(?:选|用|改|换)/u.test(word)) return true;
        if (foreign.test(word) && /^(?:前|上|刚|我|这|那|其|是|都|代|替|说|帮|仅|本|算|都|只)/u.test(word))
          return true;
        if (retract.test(word) || standaloneDelete.test(word) || followUp.test(word)) return true;
        if (
          (unclear.test(word) || temporary.test(word)) &&
          /^(?:每次|都|这|那|前|以|我|上|现|原|先|只|仅|不|没|下|暂|限|临|还|就|其|刚|偶|假|比|有|本|是|开|当|换|改|举|演|如果|转|算|模|忘|谁|今|示|其中|与)/u.test(
            word,
          ) &&
          !/^(?:今天|这次|这回|明天|这张|这份).{0,5}(?:先|就|改|用|换|写|填|吃|拿|放|印|加|选|做|喝|买).+/u.test(
            word,
          )
        )
          return true;
        if (
          compact &&
          (/^(?:改|换|另选|选别的|重来|先试|还是|等下再说|不行|纠正|打错|我没说|只在|仅限)/u.test(word) ||
            foreign.test(word))
        )
          return true;
      } else if (compact) {
        // A local recovery has no model-supplied speaker evidence. Require
        // a clean lead-in, even if the proposed citations start after it.
        if (
          quotation.test(word) ||
          foreign.test(word) ||
          roleOther.test(word) ||
          conditional.test(word) ||
          localOnly.test(word) ||
          cancel.test(word) ||
          unclear.test(word) ||
          temporary.test(word) ||
          /[“”「」"'：:]/u.test(r.t)
        )
          return true;
      }
      if (!loose.test(word)) break;
    }
  }
  return false;
}
