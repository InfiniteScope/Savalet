export type Practice = "review" | "coding" | "blog" | "paper";

function requestedAction(text: string): string {
  return text.slice(0, 1200).replace(/[“「][^”」]{0,240}[”」]/g, "")
    .replace(/(?:不是让你|不打算|不准备|不需要|不要|不用|无需|不必|先别|别再|别(?=帮我|写|做|读|审)|不写|不做|不读|不审)[^，。！？；\n]{0,80}/gu, "");
}

// A topic may be the input to an entirely different task. Prefer the last
// positive request with an explicit deliverable over words in its background.
export function practiceFor(text: string): Practice | null {
  const request = requestedAction(text);
  if (!request || /^(?:他说|她说|文中说|用户说|原文|翻译以下)/.test(request.trim())) return null;
  const clauses = request.split(/[，。！？；\n]/).filter(Boolean);
  const technical = /代码|接口|函数|并发|逻辑|提交|改动|实现|分支|模块|\b(?:pr|diff|patch|commit)\b/i.test(request);
  const research = /论文|学术文献|顶会文章|综述|\bpaper\b/i.test(request);
  const inspect = technical && /(?:看|查|审|检查|评估).{0,12}(?:这|那|下|份|段|个)/.test(request);
  for (const part of clauses.reverse()) {
    if (/^(?:请问|解释下|讲讲)?(?:什么是|为什么要|如何学习|怎么学会)/.test(part.trim())) continue;
    if (/^(?:我)?(?:平时|刚刚|之前|上次|曾经|已经)/.test(part.trim()) && !/帮我|请你/.test(part)) continue;
    if (/(?:整理成|串成|写成?|撰写|起草|改成|生成).{0,36}(?:博文|博客(?!系统|程序|插件|接口|代码|页面|网站)|专栏文章|分享帖|复盘文章|科普长文)|(?:博客|博文).{0,10}(?:提纲|大纲|初稿|起个标题|拟个标题)/.test(part)) return "blog";
    if (inspect && /(?:会不会|是否|有没有).{0,12}(?:越界|丢帧|漏洞|风险|报错|隐患|死锁|问题)/.test(part)) return "review";
    if (technical && !/(?:什么是|为什么需要|介绍一下|解释一下)代码(?:审查|评审|走查)/.test(part) &&
        /代码(?:审查|评审|走查)(?!工具|是什么|的概念)|(?:审查|评审|走查|过一下|过一遍|审一?下|review).{0,16}(?:代码|改动|提交|diff|\bpr\b)|把把关|帮我审一下|过一遍|挑挑.{0,12}(?:漏洞|逻辑|问题)|(?:看看|代码).{0,12}有没(?:有)?.{0,6}(?:坑|漏洞|缺陷)/i.test(part)) return "review";
    if (/(?:编写|补全|生成|实现|写|弄个|做个).{0,22}(?:代码(?!审查|评审|走查)|函数|小?脚本|程序|单元测试)|(?:函数|脚本|实现|测试|代码).{0,10}(?:写出来|敲出来|补全|实现一下)/.test(part)) return "coding";
    if (research && /(?:实验|基线|方法|论点|局限).{0,14}(?:讲了什么|是什么|如何|有哪些)/.test(part)) return "paper";
    if (research && /(?:读|精读|研读|拆解|解读|总结|吃透|梳理|理理|分析(?!的)).{0,32}(?:论文|文献|综述|paper|核心方法|实验|创新点|结论|基线|脉络|痛点)/i.test(part)) return "paper";
  }
  return null;
}
