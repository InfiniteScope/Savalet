import type { Choice } from "./source.ts";
import { attention, display, matches, terms } from "./source.ts";
import { otherAttribute } from "./revocation.ts";
import { sameScope } from "./scope.ts";

const groups = [
  attention,
  /(?:头像|头像图|头像框|个人图标|avatar)/iu,
  /(?:格式|导出|存成|扩展名|文件类型|附件|后缀名|存档|另存|格式化|\bformat\b)/iu,
  /(?:排在|第一|第一个|首列|首栏|先[写给讲看列放用]|顺序|放头|哪个先|列名|栏名|排头|首项|头一个|打头)/iu,
  /(?:签名|落款|署名|签字|签啥|写谁|署啥|末尾署|签个|留名|签上)/iu,
  /(?:标题|题头|首行|第一行|开头|开场|页眉|前缀|抬头|起头)/iu,
  /(?:标记|标志|水印|印章|盖章|打标|配字|角标|标签|贴纸|标个|标签名|标注|\btag\b)/iu,
  /(?:语言|代码|例程|程序|示例函数|code|example program)/iu,
  /(?:配色|颜色|底色|背景色|色调|色儿|啥色|什么色|色系|color)/iu,
  /(?:结尾|尾巴|尾标|收尾|片尾|最后|结束语|页脚|后缀|末尾|尾声)/iu,
  /(?:吃|喝|饮料|口味|早餐|饮品|午餐|午饭|晚餐|早饭|晚饭|点餐)/u,
  /(?:表情|符号|语气词|口头禅|emoji)/iu,
];
const stops =
  /^(?:..我|我[的要在这那们]|习惯|默认|没定|平时|一般|固定|通常|什么|不知|知道|只回|只写|回未|未知|照我|常用|定回|说过|没有|以后|这次|我的|给我|每次|现在|如何|只要|要用|不清|清楚|之前|记得|按我|该用|写未|题目|帮我|给出|告诉|直接|一下|需要|只给|惯用|怎么|我们|哪一|哪个|那[个条]|这个|对了|只说|不确|确定|选择|有没|输出|想要|用户|要求|还是|the|for|use|an|is|or|me|to|if|of|do|with|at|my|am|you|only|write)$/iu;
function keys(s: string) {
  const out = new Set([...terms(s)].filter((k) => !stops.test(k)));
  groups.forEach((re, i) => {
    if (re.test(s)) out.add("$" + i);
  });
  return out;
}
export function rankApproved(facts: Choice[], query: string, budget = 500) {
  const q = keys(query);
  let size = 0;
  if (!q.size || budget <= 0) return [];
  const ranked = facts
    .map((f) => {
      let score = 0;
      const fields = keys(f.subject + " " + f.field);
      for (const k of fields) if (q.has(k)) score += k[0] === "$" ? 1.3 : 2;
      if (f.subject && matches(f.subject, query)) score += 6;
      if (f.field === "称呼" && attention.test(query)) score += 6;
      for (const v of f.values) if (matches(v, query)) score += 1;
      return { f, score };
    })
    .filter((x) => x.score > 0 && sameScope(x.f, query) && !otherAttribute(x.f, query))
    // Stable ties keep the newest preference first (see prepare).
    .sort((a, b) => b.score - a.score);
  const hit: Choice[] = [];
  for (const { f } of ranked) {
    const n = display(f).length + (hit.length ? 1 : 0);
    if (n + size <= budget) {
      hit.push(f);
      size += n;
    }
    if (hit.length >= 4) break;
  }
  return hit;
}
