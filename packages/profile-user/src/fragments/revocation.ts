import type { Fact, Row } from "./source.ts";
import { attention, lexical, matches, localOnly, conditional, roleOther, durable } from "./source.ts";
/** Treat a bare withdrawal as an event. Link it to the latest explicit
 * referent, never to a selected span end supplied by the language model. */
const categories = [
  /颜色|配色|底色|色调/u,
  /材质|材料|面料|用料|质地|布料/u,
  /容量|容积|规格/u,
  /气味|香型|口味|味道/u,
  /厚度|薄厚|厚薄/u,
  /速度|语速|快慢/u,
  /署名|签名|落款|签字/u,
  /图案|花纹|纹理|图标|图形|形状/u,
  /文件格式|扩展名|格式|文件类型|编码|文件后缀/u,
  /顺序|排序|先后|列名|第一项|第一栏/u,
  /标题|栏名|题头|题名|刊名/u,
  /字体|字号|字形/u,
  /模式|音效|音质|档位|声道/u,
  /朝向|方向|方位/u,
  /宽度|长度|尺寸|大小|高度/u,
  /比例|倍数/u,
  /音色|声音|音量/u,
  /位置|放置|摆放/u,
  /收货地|地址|地点|收件地/u,
];
// A speaker may name the same attribute differently when withdrawing it.
// Match whole labels only: an unknown noun is not a bridge to another object.
const attributes = [
  ["背景", "底图", "背景图", "背景色", "底色"],
  [
    "位置",
    "摆法",
    "摆位",
    "摆放",
    "放置",
    "放置位置",
    "摆放位置",
    "放法",
    "摆放方式",
    "放置方式",
    "所在位置",
  ],
  ["材料", "材质", "用料", "质地", "面料", "布料"],
  ["颜色", "配色", "色调", "用色", "色彩", "颜色搭配"],
  ["落款", "署名", "签名", "签字", "签署", "末尾署名"],
  ["版式", "排版", "排版方式", "布局", "版面", "版面布局"],
  ["格式", "文件格式", "导出格式", "文件后缀", "后缀", "扩展名", "文件类型", "后缀名"],
  ["顺序", "排序", "先后", "先后顺序", "排列顺序", "排列", "字段顺序", "栏目顺序", "列顺序", "排列方式"],
  ["朝向", "方向", "面向", "朝哪边"],
  ["图案", "花纹", "纹样", "图样", "图形"],
  ["字体", "字形", "字体样式"],
  ["字号", "字体大小", "字的大小"],
  ["称呼", "昵称", "绰号", "叫法", "称谓"],
  ["音量", "响度", "声音大小"],
  ["口味", "味道", "风味"],
  ["开头", "起头", "第一句", "首句"],
  ["结尾", "尾句", "最后一句", "末句"],
];
const aliases = new Map(attributes.flatMap((group, i) => group.map((s) => [s, i] as const)));
function attrIndex(label: string) {
  return aliases.get(
    lexical(label).replace(
      /^(?:平时的|我的|这个|那个|之前的|上回的|常用的|惯用的|上次的|默认的?|固定的?)/u,
      "",
    ),
  );
}
export function otherAttribute(f: Pick<Fact, "subject" | "field">, t: string) {
  // An object name may contain an unrelated attribute as a substring.
  const label = lexical(t);
  if (label && [lexical(f.subject), lexical(f.field)].includes(label)) return false;
  const mine = attrIndex(f.field);
  const next = attrIndex(lexical(t).replace(lexical(f.subject), "").replace(/^的/u, ""));
  if (mine !== undefined && next !== undefined) return mine !== next;
  const tracked = categories.findIndex((re) => re.test(f.field === "默认值" ? f.subject : f.field));
  return tracked >= 0 && !categories[tracked]!.test(t) && categories.some((re) => re.test(t));
}
const cancelWord =
  /(?:撤回|撤销|撤消|撤掉|撤了|撤下|别再默认|别留|别存|别记|别再记|不要再记|别当默认|别再照做|不用再记|别再固定|别固定|不固定|不设默认|不用固定|别再设|不要(?:这个|那个|这项|该)?默认|不设定?|不指定|没默认|无默认|不要固定|不再固定|先空着|不留默认|收回|取消|不[作做算]数?|废除|废弃|作废|划掉|清掉|清除|别再用|别保留|不保留|删掉|删除|停用|忘掉|不要了|不用了|算了|免了|不生效|不再设|不用再|不设了|移除)/u;
const filler =
  /^(?:呃+|啊+|哈+|诶|额+|对|好|等等|等下|慢着|这个|那个|刚才说的|我想想|算我没说|唉|哦|靠|草|我靠|喂|嗯+|再说|就它|说的是|那项|先等下|我改主意了|改主意了|我想了想|不对)?$/u;
// Walk across pronouns in a broken utterance without walking through a
// new object. The attribute is checked separately. No quantity of filler
// can bridge the session, speaker or time boundary below.
export const retainRequest = (s: string) =>
  /^(?:我|先|还|暂时|这条|那个|这个|前面那条|上一条|原来的|请|其实|并|并没说|是说|麻烦|帮我){0,4}(?:不必|别|没说要|没有说要|不用|没|没有|未|不想|不|不要|不需要|并未)(?:再|先|真的)?(?:取消|撤回|撤销|撤消|作废|移除|废弃|收回|删除|删掉|清除|去掉)(?:(?:这|那)(?:一)?(?:条|项|个|句))?(?:偏好|默认值?|设置|设定|约定|规则|习惯|要求|规矩)?(?:了|啦|啊|呀|吧|哦|哈)?$/u.test(
    lexical(s),
  );
const reference = (s: string, f: Fact) => {
  const label = lexical(s);
  // Check the literal label before stripping pointers. A complete field may
  // be one character or may itself contain an ordinal such as 第一项.
  if (label && label === lexical(f.field)) return true;
  // A bare relative clause may point back to the last owner choice. Never
  // strip this from a longer noun phrase such as “先前定的格式”.
  if (
    /^(?:是)?(?:我(?:本人|自己)?)?(?:先前|原先|原来|以前|刚才|刚刚|之前|上次|上回|前面|刚|最初|先前的|当时|当初|早先|那时|那会儿|早前|前阵子|之前就)?(?:我(?:本人|自己)?)?(?:曾经|曾|已经)?(?:定|确定|做|做出|说|提|挑|选|选定|设|设置|指定|约定|决定|要求)(?:过|好|下|下来|出来|好了)?的(?:那|这)?(?:一)?(?:个|项|句|条|种)?(?:安排|设置|偏好|约定|规则|习惯|要求|默认值)?$/u.test(
      label,
    )
  )
    return true;
  if (otherAttribute(f, s)) return false;
  if (attrIndex(s) !== undefined && attrIndex(f.field) === attrIndex(s))
    return true;
  const text = lexical(s).replace(
          /上一次|前一次|上回|偏好|规定|指示|指令|规程|用法|习惯|老规矩|上一个|设定|那一项|说过的/gu,
          "",
        );
  const rest = text.replace(
    /(?:那个|这个|原来|原先|先前|以前|那一|这一|之前|前面|过去|上面|上次|上个|方才|刚才|刚刚|刚说|上回|刚|那|这|个|事儿|一件|件事|一句|一条|一项|条|项|约定|规矩|惯例|习惯|要求|默认值|默认|固定值|方法|办法|指令|设置|选项|规则|做法|说过|说|的|我|啊|呀|哈|吧|哦|老|旧|就|先|嗯)/gu,
    "",
  );
  if (aliases.has(rest) && attrIndex(f.field) === aliases.get(rest)) return true;
  return !rest || (rest.length >= 2 && (matches(rest, f.field) || matches(rest, f.subject)));
};
/** A shared value is not a unique reference. Exempt only a cancellation
 * naming a different, previously attested object with this exact attribute
 * and value. A bare value, pronoun, ambiguous name or collective retirement
 * cannot earn this exemption. Keep every original row and evidence ID. */
export function scopedElsewhere(f: Fact, rows: Row[]): ReadonlySet<number> {
  const apart = new Set<number>();
  if (f.values.length !== 1 || !f.subject) return apart;
  const subject = lexical(f.subject),
    field = lexical(f.field),
    value = lexical(f.values[0]!);
  if (!subject || !field || !value) return apart;
  const subjects = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.actor !== "U" || roleOther.test(r.t) || localOnly.test(r.t) || conditional.test(r.t)) continue;
    const word = lexical(r.t);
    if (durable.test(r.t) && !cancelWord.test(word) && word.endsWith(value)) {
      const pos = word.indexOf(field);
      if (pos >= 2) {
        const noun = word
          .slice(0, pos)
          .replace(/^(?:我的|我|本人|关于)/u, "")
          .replace(/的$/u, "");
        const link = word.slice(pos + field.length, -value.length);
        if (
          /^[\p{L}\p{N}]{2,14}$/u.test(noun) &&
          !/^(?:当前|原来|先前|刚刚|上次|那|这|其他|全部|所有|之前|以前|我|上面|前面)/u.test(noun) &&
          !noun.includes(subject) &&
          !subject.includes(noun) &&
          /^(?:我|个人|本人|一般|喜欢|常用|习惯|每次|一直|固定|一律|默认|都|总是|用|选|是|写|填|打|设为|要|印|放){1,8}$/u.test(
            link,
          )
        )
          subjects.add(noun);
      }
    }
    if (!subjects.size || !cancelWord.test(word) || retainRequest(word)) continue;
    const action = word.replace(/算了[呀啊哦哈吧啦]*$/u, "取消").replace(/[呀啊哦哈吧啦了]+$/u, "");
    let ref = action.replace(
      /(?:取消|撤销|撤回|作废|不要|停用|不用|废弃|收回|撤掉|移除|划掉|清除|删掉)$/u,
      "",
    );
    if (ref === action) continue;
    // Repeating a bare imperative immediately after a fully resolved
    // cancellation keeps its scope. A new noun or speaker breaks the link.
    const prior = rows[i - 1];
    if (!ref && prior && prior.chat === r.chat && r.at - prior.at < 5000 && apart.has(prior.id)) {
      apart.add(r.id);
      continue;
    }
    for (let j = i; j >= Math.max(0, i - 6); j--) {
      const part = rows[j]!;
      if (part.chat !== r.chat || r.at - part.at > 30000) break;
      if (part.actor !== "U") continue;
      if (j < i) {
        if (
          roleOther.test(part.t) ||
          conditional.test(part.t) ||
          localOnly.test(part.t) ||
          cancelWord.test(part.t)
        )
          break;
        if (filler.test(lexical(part.t))) continue;
        ref = lexical(part.t) + ref;
      }
      if (ref.length > field.length + value.length + 27) break;
      if (!ref.endsWith(value)) continue;
      const head = ref.slice(0, -value.length).replace(/^(?:把|我的|我|请|帮我|关于){0,3}/u, "");
      if (!head.endsWith(field)) continue;
      const name = head.slice(0, -field.length).replace(/的$/u, "");
      if (subjects.has(name)) {
        apart.add(r.id);
        break;
      }
      if (name) break;
    }
  }
  return apart;
}
export function revokedAfter(
  f: Fact,
  all: Row[],
  value: string,
  occurrence: number,
  elsewhere: ReadonlySet<number> = scopedElsewhere(f, all),
) {
  // A later turn can use a shortened object name, but only alone or
  // with referential language. "灯" must not bind to "台灯底座".
  const core = lexical(f.subject).replace(
    /(?:的)?(?:模式|音效|效果|方位|朝向|方向|比例|尺寸|材质|排序|分类|档位|格式|底色|颜色|配色|花纹|图案|图形|形状|署名|设置|默认值|字体|顺序|标题|位置|名字|昵称|用途|地点|声音)$/u,
    "",
  );
  const topic = (s: string) => {
    if (f.field === "称呼") return attention.test(s);
    if (!f.subject) return false;
    if (matches(f.subject, s)) return true;
    // A possessive ending before the attribute is optional. Compare the
    // whole object and attribute before using the more limited short form.
    if (core.length >= 2 && core !== lexical(f.subject)) {
      const suffix = lexical(f.subject).slice(core.length).replace(/^的/u, "");
      if (matches(core + "的" + suffix, s) || matches(core + suffix, s)) return true;
    }
    if (core.length < 2 || core === lexical(f.subject)) return false;
    const label = lexical(s)
      .replace(cancelWord, "")
      .replace(/^(?:嗯|啊|我的|我|说回|说到|刚才的|刚说的|关于|那个|这个|原来的|再说|把|上次)+/u, "")
      .replace(
        /(?:那事|那条|这个|那个|之前的|的默认|默认值|默认|这项|设置|规则|的话|设置|啊|哈|呢|吧|了|的)+$/u,
        "",
      );
    return core === label;
  };
  const points = (s: string) => matches(value, s) || (topic(s) && !otherAttribute(f, s));
  for (let i = occurrence; i < all.length; i++) {
    const r = all[i]!;
    if (elsewhere.has(r.id)) continue;
    if (r.actor !== "U" || roleOther.test(r.t) || conditional.test(r.t) || localOnly.test(r.t)) continue;
    const token = lexical(r.t)
      .replace(/(?:撤一下|撤一撤|算我没说|当我没说)/u, "撤回")
      .replace(/删了|去掉/u, "删掉")
      .replace(/(?:改成|换成|设为)(?=不固定|无默认|不设默认)/u, "")
      .replace(/[哦哈啊呀啦吧呢]+$/u, "");
    if (
      !cancelWord.test(token) ||
      retainRequest(token) ||
      /[?？]/u.test(r.t) ||
      /(?:没有取消|没撤回|不撤回|没说要撤|(?:别|不要)(?:取消|撤销|撤回)|没有收回)/u.test(token)
    )
      continue;
    if (points(r.t) && !/(?:以前的|原来的|之前的|旧的|原先的|老的).{0,9}(?:撤|作废|不用|不算)/u.test(token))
      return true;
    // Imperative politeness is not an object. Strip just the request
    // preamble and keep all explicit nouns, including another attribute.
    const request = token.replace(
      /^(?:请|麻烦|劳驾|拜托|您|你|请你|帮我|帮忙|给我|替我|赶紧|直接|干脆|把(?:这|那)(?:一)?(?:条|项|个|件事)){1,6}/u,
      "",
    );
    const plain = request
      .replace(cancelWord, "")
      .replace(
        /(?:把|今后|该项|这一项|那一项|以后|往后|从今起|现在|刚才|先前|刚刚|之前|刚说的|那个|这个|那一条|这一条|一条|这条|那条|刚|上次|该|本条|相关|原本|固定值|选项|设定|上条|那句|这句|前一句|上一句|句话|说过的|说的|刚才的|这项|那项|偏好|约定|规则|规矩|指令|做法|方案|要求|习惯|安排|设置|默认值|默认|立刻|直接|一下|好了|先|再|了|啊|吧|我|的|就|哈|哦|请|都|掉|全|对|不用|保留|这么做|算数|作数|数)/gu,
        "",
      );
    if (plain.length > 0 && !reference(plain, f)) continue;
    for (let j = i - 1; j >= Math.max(occurrence - 1, i - 8); j--) {
      const prev = all[j]!;
      if (prev.chat !== r.chat || r.at - prev.at > 45000) break;
      if (prev.actor !== "U" || filler.test(lexical(prev.t))) continue;
      if (roleOther.test(prev.t) || localOnly.test(prev.t) || conditional.test(prev.t)) break;
      if (points(prev.t)) return true;
      if (reference(prev.t, f)) continue;
      break;
    }
  }
  return false;
}
