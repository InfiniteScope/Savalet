import { countedChoice } from "./write-context.ts";
import { nearbyQualifier } from "./qualifiers.ts";
/** Recover only self-contained, consecutive owner fragments omitted from a
 * completed extraction. Every proposed item must pass the regular full-log
 * verifier. Nothing inferred here can override a confirmed value. */
import type { Row, Fact, Decision } from "./source.ts";
import {
  cite,
  lexical,
  roleOther,
  matches,
  localOnly,
  conditional,
  unsafeTerm,
  changed,
  cancel,
  keyOf,
} from "./source.ts";
import { reconstruct, recurring, aliases } from "./evidence.ts";
import { borrowed, constrained } from "./timeline.ts";
import { retrospective } from "./scope.ts";
const position =
  /^(?:上方|下方|上面|下面|左边|右边|底部|底下|背面|正面|侧面|内侧|外侧|前面|后面|左侧|右侧|顶部|下边|上边|背后|左上角|右上角|左下角|右下角)$/u;
const field =
  /^(?:前缀|后缀|落款|署名|签名|页眉|页脚|题头|抬头|标头|标题|末尾|片尾|片头|首句|尾句|开头|结尾|第一行|最后一行|第一列|最后一列|正文|封面|封皮|标签|底色|配色|图案|角标|标记|背景|颜色|边框|底纹|花纹|字体|字号|格式|文件格式|材质|声音|响铃|铃声|音效|口味|方向|排版|朝向|版式|形状)$/u;
const action = /^(?:刻|印|存|签|写|填|放|选|留|打|用|导出|画|贴|盖|挑|指定|都用|都写|都放|都选|都印|都留)$/u;
const bare = /^(?:印|刻|存|签|导出)$/u;
const signal =
  /^(?:我)?(?:每一?[本枚只册单箱盒件袋包盆串门张缕段根排条个班格篇封站局种节场版辆座次月年台卷组回季期批遍份行章周天块款页把套笔届幅首口双部瓶课盘]|每个[\p{Script=Han}]|以后|今后|往后|一直|通常|向来|一向|一贯|平时|一律|每次|回回|往常|老规矩)(?:都|就|按|会)?(?:用|选|打|印|留|贴|写|刻|签|放|是|挑)?(?:这个|这样|这么来|这么做|这么写|这么用|这么排|它|一样|如此|这套|这个色|这款)?$/u;
const filler =
  /^(?:啊|嗯+|呃|哦|诶|唔|就|就它|这俩|俩字|两个字|这个|这样|都|吧|呀|哈|噢|咱俩|呗|呢|好的|行|这个吧|对)$/u;
const interruption =
  /^(?:我靠|靠|艹|操|草|淦|他妈的|妈的|卧槽|我艹|他喵的|破键盘|破网|又卡了|卡死了|卡了|真服了|这破输入法|辣鸡输入法|又掉帧|破输入法|破玩意|nmd|tmd|md|wtf)$/iu;
const blocker =
  /[?？“”「」"：:]|不|别|没|撤|他|她|别人|有人|他说|临时|这次|这回|今天|试试|先用|现在|可能|仅限|不一定|未定|待定|暂时|有时|如果|也许|转述|除了|只在|算了|作废|临时|回头|之后才|例子|举例|帮忙|原话|同学|同事|室友|朋友|队友|替人|引用|草稿|能否|开玩笑|好像|随便|算啦|候选|假设|想想|这张|这份|这条|本次|偶尔|有空|可否|考虑|才行|想好|打错|说错|要是|都行|猜猜|还在|例外|看来|昨天|明天|前天|刚才|只用一次|试一下|试一试|待会|大概/u;
const word = (s: string) =>
  /^[\p{Script=Han}a-zA-Z0-9+#]{2,10}$/u.test(s) &&
  !blocker.test(s) &&
  !signal.test(s) &&
  !field.test(s) &&
  !position.test(s) &&
  !filler.test(s) &&
  !action.test(s) &&
  !recurring(s) &&
  !unsafeTerm(s) &&
  !changed.test(s) &&
  !cancel.test(s) &&
  !/^(?:我|你|谁|还有|给|这|那|先|换|改|再|等|帮|还是|已经|什么|怎么|请|今天|别|以后|每|全部|全都|选个|上面|下面|用的|同样|写的|大家|感觉|让|想|点|只|是|还|都|新款|太|未知|暂无|原来|下一|直接|暂|设为|默认|上次|取|设置|叫我|喊我|它|说|不是|我说|打错)/u.test(
    s,
  ) &&
  !/(?:了|哈|吗|嘛|吧|啊|呀|呢|的|再说|这个|那个|一下|看看|知道|这样|如此|什么|一样|未选|也行|就行|行不行|中断|需要)$/u.test(
    s,
  );
const safe = (r: Row, all: Row[]) =>
  r.actor === "U" &&
  !blocker.test(r.t) &&
  !roleOther.test(r.t) &&
  !conditional.test(r.t) &&
  !localOnly.test(r.t) &&
  !cancel.test(r.t) &&
  !borrowed(r, all) &&
  !retrospective(r, all);
const adjacent = (a: Row, b: Row) => a.chat === b.chat && b.id === a.id + 1 && b.gap >= 0 && b.gap <= 4200;
const asField = (s: string) =>
  s === "存" || s === "导出" ? "格式" : s === "签" ? "署名" : s === "印" ? "印字" : s === "刻" ? "刻字" : s;
type Verifier = (fact: Fact, all: Row[]) => string;

export function compactProofs(batch: Row[], all: Row[], known: Decision[], verify: Verifier): Decision[] {
  const recovered: Decision[] = [];
  const existing = known.flatMap((d) => (d.fact ? [d.fact] : []));
  const disallow = new Set(
    known
      .filter(
        (d) =>
          !d.fact &&
          /^(?:not-current|unverified-source|unverified-exclusion|schema|out-of-batch|meaning|value-without-quote|wrong-addressee|bad-exclusion|invalid-quote|ambiguous-revision)$/u.test(
            d.reason,
          ),
      )
      .flatMap((d) => d.ids),
  );
  const repairs = aliases(batch);
  // A correction is just a topic. Require a separate first-person repeated
  // choice and an explicit repair signal, never a free-standing new noun.
  const submit = (proposal: Fact, value: Row) => {
    if (
      existing.some(
        (f) =>
          keyOf(f) === keyOf(proposal) ||
          f.cite.some((c) => c.id === value.id) ||
          f.values.some((v) => matches(v, value.t)),
      )
    )
      return;
    const result = reconstruct(proposal, all, batch, verify);
    if (!result.fact || nearbyQualifier(result.fact, all, true)) return;
    result.reason = "local-proof";
    recovered.push(result);
    existing.push(result.fact);
  };
  for (const correction of repairs) {
    const proof = correction.ids.map((id) => all[id - 1]!);
    if (
      !word(lexical(correction.resolved)) ||
      proof.some(
        (r) =>
          r.actor !== "U" ||
          borrowed(r, all) ||
          retrospective(r, all) ||
          conditional.test(r.t) ||
          localOnly.test(r.t) ||
          disallow.has(r.id),
      )
    )
      continue;
    if (!proof.some((r) => /打错|写错|我说|纠正|更正|[*!＊！]/u.test(r.t))) continue;
    const end = proof.at(-1)!;
    const tail = batch.filter(
      (r) => r.id > end.id && r.id - end.id <= 4 && r.chat === end.chat && r.at - end.at <= 6200,
    );
    let label = "",
      last = end;
    const skipped: number[] = [];
    for (const r of tail) {
      if (r.gap < 0 || r.gap > 3500 || !adjacent(last, r) || r.actor !== "U" || disallow.has(r.id)) break;
      last = r;
      const s = lexical(r.t);
      if (interruption.test(s)) {
        skipped.push(r.id);
        continue;
      }
      if (!safe(r, all)) break;
      if (field.test(s) && !label) {
        label = s;
        proof.push(r);
        continue;
      }
      const choice =
        /^(?:每一?[本枚只册单箱盒件袋束套张条个组双幅份批台回次篇页]我都|我(?:一直|常年|一贯|每次|平时|都|一般|向来|长期|习惯|通常|一向|总是|每回)(?:都)?)(?:挑选|选用|用|选|挑|穿|贴|盖|买|戴|印|写|放|填|签)([\p{Script=Han}a-zA-Z0-9+#]{2,7})[。!！]?$/u.exec(
          r.t,
        )?.[1];
      if (
        choice &&
        word(lexical(choice)) &&
        !matches(choice, correction.resolved) &&
        !/^(?:那|这|一个|一件|两|的|它|这种|同一|自己|同样|一样|朋友|该|固定|有点|某个|上面|原来)/u.test(
          choice,
        )
      ) {
        const proposal: Fact = {
          subject: correction.resolved,
          field: label || "常用选项",
          values: [choice],
          owner: "self",
          lifetime: "standing",
          confidence: 0.84,
          cite: [...proof, r].map(cite),
          exclude: skipped,
        };
        submit(proposal, r);
      }
      break;
    }
  }
  for (const [j, anchor] of batch.entries()) {
    const fieldWord = lexical(anchor.t);
    const named = /^(?:叫我|喊我|称呼我|你叫我|你喊我)$/u.test(fieldWord);
    if (!named && !field.test(fieldWord) && !position.test(fieldWord) && !bare.test(fieldWord)) continue;
    if (!safe(anchor, all)) continue;
    let subject = "",
      property = named ? "称呼" : asField(fieldWord);
    const accepted = [anchor],
      noise: Row[] = [];
    if (named) {
      for (let k = j - 1; k >= Math.max(0, j - 3); k--) {
        const r = batch[k]!;
        if (
          !adjacent(r, batch[k + 1]!) ||
          !safe(r, all) ||
          !/^(?:以后|今后|每次|往后|一直|就|咱俩|你)$/u.test(lexical(r.t))
        )
          break;
        accepted.unshift(r);
      }
    } else {
      let k = j - 1;
      while (
        k >= 0 &&
        adjacent(batch[k]!, batch[k + 1]!) &&
        interruption.test(lexical(batch[k]!.t)) &&
        batch[k]!.actor === "U" &&
        noise.length < 2
      )
        noise.push(batch[k--]!);
      const obj = batch[k];
      if (!obj || !adjacent(obj, batch[k + 1]!) || !safe(obj, all)) continue;
      const rev = repairs.filter(
        (x) =>
          x.ids.at(-1) === obj.id &&
          /[!！*＊。]|打错|说的是|我说|写错|纠正|更正/u.test(x.ids.map((id) => all[id - 1]!.t).join("")),
      );
      if (rev.length === 1) {
        const correction = rev[0]!;
        const group = correction.ids.map((id) => all[id - 1]!);
        if (
          group.some(
            (r) =>
              r.actor !== "U" ||
              borrowed(r, all) ||
              retrospective(r, all) ||
              localOnly.test(r.t) ||
              conditional.test(r.t),
          )
        )
          continue;
        subject = correction.resolved;
        accepted.unshift(...group);
      } else {
        if (/^(?:我说|是|打错|写错|纠正|不对)/u.test(obj.t)) continue;
        subject = obj.t.trim();
        accepted.unshift(obj);
      }
      if (!word(lexical(subject))) continue;
    }
    const start = accepted[0]!;
    let value: Row | undefined,
      ambiguous = false;
    for (let i = j + 1; i < Math.min(j + 7, batch.length); i++) {
      const r = batch[i]!,
        s = lexical(r.t);
      if (!adjacent(batch[i - 1]!, r) || r.actor !== "U" || r.at - start.at > 14500) break;
      if (interruption.test(s) && noise.length < 2) {
        noise.push(r);
        continue;
      }
      if (value && countedChoice(r, all, (id) => accepted.some((z) => z.id === id))) break;
      if (!safe(r, all)) {
        if (
          !(
            value &&
            accepted.some((t) => signal.test(lexical(t.t))) &&
            r.t.length >= 4 &&
            !matches(subject, r.t) &&
            !/撤回|作废|算了|说的|原话|不算|没定|选的|仅限|临时|说错|改|暂|例|指的是|不要|别记/u.test(r.t)
          )
        )
          ambiguous = true;
        break;
      }
      if (signal.test(s) || filler.test(s) || action.test(s)) {
        if (value && action.test(s) && !/^都/u.test(s)) {
          ambiguous = true;
          break;
        }
        if (position.test(property) && /^(?:刻|印|签|写|贴|画)$/u.test(s))
          property += /^(?:刻|印|签)$/u.test(s) ? asField(s) : s + "的内容";
        accepted.push(r);
        continue;
      }
      if (value) {
        if (
          !accepted.some((t) => signal.test(lexical(t.t))) ||
          /^或|还是|换成|改用|要不|或者|也行|刚才|选一|错了|作废|撤回|说错|重来/u.test(s)
        )
          ambiguous = true;
        break;
      }
      if (
        !word(s) ||
        s.length > 7 ||
        lexical(subject) === s ||
        s !== r.t.normalize("NFKC").toLowerCase().trim()
      )
        break;
      value = r;
      accepted.push(r);
    }
    if (
      !value ||
      ambiguous ||
      accepted.length < 3 ||
      accepted.some((r) => disallow.has(r.id)) ||
      constrained(accepted, all)
    )
      continue;
    if (!accepted.some((r) => signal.test(lexical(r.t)))) continue;
    if (
      named &&
      (!/^[\p{Script=Han}a-zA-Z]{2,5}$/u.test(value.t) ||
        /^去|帮|干活|过来|开门|吃饭|回家|睡觉|工作|上班|下班|取件|下楼|出门|看书|学习|起床/u.test(value.t))
    )
      continue;
    if (position.test(property)) continue;
    if (bare.test(fieldWord) && property === "格式" && !/^[a-z][a-z0-9+#]{1,6}$/iu.test(value.t)) continue;
    const proposal: Fact = {
      subject,
      field: property,
      values: [value.t],
      lifetime: "standing",
      owner: "self",
      confidence: 0.84,
      cite: accepted.map(cite),
      exclude: noise.map((r) => r.id).sort((a, b) => a - b),
    };
    submit(proposal, value);
  }
  return recovered;
}
