import { safeHistoryText, productRequirement } from "./preference-evidence.ts";
import { safeExternalStatement } from "./external-statement.ts";
import { interestSubject } from "./interests.ts";
import { interestContextExcluded } from "./interest-habits.ts";

// These are actions and linguistic boundaries, not a taxonomy. A phrase does
// not enter the profile merely by matching an entity in an index or in a reply.
const seeking = /(?:(?:继续|接着|再|还想)(?:问问?|讲讲|说说|聊聊|详细了解)|追问|推荐|搜集|收集|收录|收藏|标记|订阅|追踪|找|查阅|查找|查一查|查下|搜|阅读|(?:查|整理|再来|补充|收一下|分享|来)[^，。！？]{0,20}(?:资料|论文|视频|教程|书|文章|文献|读物)|读[了过]|听[了过]|看[了过]|(?:想|接着|继续|再|最近在|我在|还在|正在|开始|自)(?:多|深入|系统|认真|着手|重新|接着|继续)?(?:看|读|听|学|了解|研究|练|探索|钻研|追|补|弄懂)|入门|自学|选[择了]|留存|存了|存下|存到|想要|求[几一些份推荐]|读书)|\b(?:recommend|suggest|learn|learning|follow up|collect\w*|bookmark\w*|save[ds]?|find|search\w*|reading|watching|listening|explore|collect|keep)\b/iu;
const material = /资料|教程|论文|文献|书籍?|书单|文章|读物|播客|课程|综述|博客|\b(?:resources?|tutorials?|papers?|books?|articles?|podcasts?|videos?|courses?)\b/iu;
const questioning = /[?？]|(?:请教|想问|讲讲|解释|为什么|如何|怎么|什么|哪些|有没有|能否|怎么样|怎样|请讲|介绍|区别|原理|聊聊|再说|接着讲)|\b(?:why|how|explain|tell me|discuss)\b/iu;
const unrelated = /[“”「」『』"‘’]|(?:客户|同事|老师|同学|朋友|导师|领导|老板|他们|代写|作业|课设|考试|备考|面试|工作需要|任务|项目|时[，,]|的时候|演示|汇报|开会|工作要求|上班|交差|被迫|不得不|不得已|翻译|仿写|改写|引用|举例|假如|假设|台词|例句|扮演|模拟|照抄|复述|转述|临时|除非|如果|忘掉|保密|敏感|不要|不喜欢|没兴趣|讨厌|无关|不感兴趣|无意|不必|取消|仅限|仅此|只为|只是|仅为|素材库|登录|帮[他她]|给[他她])|\b(?:boss|clients?|colleagues?|customers?|friends?|they|she|he|assignment|homework|work|school|exam|project|meeting|interview|quot\w*|pretend|imagine|for someone|on behalf|only|temporary|not|never|except|unless|no longer|translate|forced|private)\b/iu;
// A request for a deliverable is not a deliberate choice of reading material.
const production = /(?:请|帮|需要|必须|要求|安排|让|给我|替我|去|做|生成|制作|输出|编写|完成|编辑|修改|重写|概括|整理|总结|搭建|创建).{0,48}(?:代码|文件|目录|修复|改动|总结|发言|报告|方案|表格|写一|做一|幻灯|测试|格式|功能|模板|表单|界面)|\b(?:write|draft|create|build|summarize|fix|debug|implement|edit|translate|generate|convert)\b/iu;
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const split = /(?:[一二两三四五六七八九十几百千\d]+\s*(?:个?字|句|行|段|页|分钟|小时|年|天)(?:以内|左右|以下|以上|之内)?|[，,。？！?!；;：:、（）()的]|(?:感兴趣|想了解|推荐|再来|收藏|相关|方面|适合|有关|关于|能否|我们|文章|视频|教程|入门|哪些|如何|怎么|哪里|什么|文献|论文|博客|资料|资料库|手册|课程|教材|文档|书籍|书单|综述|播客|报道|材料|资源|有什么|新闻|网站|内容|知识点|基础知识|研究进展|最新进展|进阶|实战|技巧|讲解|学习路线|案例|实践|指南|分享|继续|建议|查找|查阅|阅读|更多|介绍|比较|原理|区别|解释|详细|给我|帮我|帮忙|麻烦|可以|请问|想看|想学|想听|想要|想读|看看|了解|再讲|搜一下)|[一二两三四五六七八九十多几\d]+(?:个|部|篇|本|份|套|段|条|些|种|首)|\b(?:i|me|you|my|a|an|the|for|on|with|in|of|from|at|to|by|could|can|would|and|or|any|some|more|good|best|better|new|other|another|please|again|about|related|tell|help|how|why|what|where|is|are|does|do|will|it|this|explain|read|watch|bookmarks?|recommend\w*|papers?|blogs?|guides?|tutorials?|resources?|books?|articles?|videos?|podcasts?|courses?|introduction|beginner\w*|advanced|recent|latest|suggest\w*)\b)/iu;
// Filler separates phrases, while a generic term can still refine a subject
// (e.g. in a field name) but cannot establish an interest by itself.
const filler = new Set(`
  你 我 了 和 或 给 帮 找 想 让 要 选 还 再 也 读 看 在 学过 学着
  查 搜 能 有 哪些 想要 听 请 来 到 跟 聊聊 说说 讲讲 新手 初学者 之前 刚刚 最近 今天
  一次 一下 想请教 自己 这种 别的 很好 上次 看过 看了 更多 那种 那些 专业 深入 系统地 下来 刚才 每天 为什么
  呢 啊 吗 吧 好 第 比较 一些 有没有 还有 越来越 感 这样 希望 正在 开始 讲 学习者 容易 有用
  值得 最好 如果 通过 高质量 很 实用 或者 近来 优质 不错 有什么 什么样 已经 又 另外 里 中 这次 几
  点 一 看点 有点 别 要不要 找到 不 多 想找 研究者
`.trim().split(/\s+/u));
const fillerEnglish = /^(?:suggest|learning|saved?|bookmark\w*|find|looking|listening|reading|watching|searching|am|have|want|keep|other|than|covering|interesting|great|useful|reliable|related|different|basics?|practical|examples?)$/iu;
const generic = new Set(`
  字 句子 简短 以内 以下 以上 左右 简洁 更好 好看 最好 方便 简单 清晰 高效 详细 有趣 热门 便宜 优秀
  优质 有用 合适 直接 实用 长期 可以 使用 基础知识 初学者 新手 小白 从零开始 通俗 深入 专题 综述 信息 分类 内容
  设计 风格 分析 研发 开发 研究 学习 推荐 咨询 项目 最新 方向 收藏 练习 方法 知识 基础 背景 应该 还有
  技能 步骤 理论 技术 学生 国际 质量 原理 作者 更新 书 网站 问题 解答 系统 数据 语言 历史 模型 东西
  测试 整理 系列 目前 视频 来源 课程 资源 计划 攻略 分享 经典 主要 过程 参考 适用 工具 相关 不同 最先
  重点 清单 应用 主题 相关性 笔记 正在 书目 工作 设计师 论文 具体 阅读 思想 介绍 建议 思路 路线 解释 平台
  博客 资料 全文 关键 区别 教程 现在 最近 技术性 研究生 领域 报告 趋势 文章 入门 更多 当下 文献 书评 方式
  做法 逻辑 书本 文件
`.trim().split(/\s+/u));
const genericEnglish = /^(?:news|methods?|research|design|development|models?|history|technology|science|examples?|studies|background|reviews?|references?|basics?|theory|learning|systems?|tools?|data|reading|materials?|tips?|practice|analysis|papers?)$/iu;

type Witness = { id: string; turn: { text: string } };
const phraseKey = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
const variant = (text: string) => phraseKey(text).replace(/[\p{P}]/gu, "")
  .replace(/^(?:请|麻烦|再|能不能|给我|帮我|我想|继续|please|canyou|couldyou)+/iu, "")
  .replace(/[一二两三四五几多\d]+(?=[篇本部份些个])|(?:another|afew|more|some)(?=books?|videos?|articles?|papers?)/giu, "");

// Index short phrases lazily. Avoid comparing every pair of utterances.
// A match cannot cross a clause boundary or the end of a segmented word.
export function explorationTrails<T extends Witness>() {
  type Vote = { source: T; deliberate: boolean; signature: string; whole: boolean };
  const phrases = new Map<string, { topic: string; votes: Vote[] }>();
  function observe(source: T) {
    const text = source.turn.text.trim();
    if (text.length < 4 || text.length > 320 || unrelated.test(text) || production.test(text) || interestContextExcluded(text)) return;
    const deliberate = seeking.test(text) || (material.test(text) && questioning.test(text));
    if ((!deliberate && !questioning.test(text)) || productRequirement(text) || !safeHistoryText(text) || !safeExternalStatement(text)) return;
    const signature = variant(text);
    const seen = new Set<string>();
    for (const chunk of text.normalize("NFKC").split(split)) {
      let words: { start: number; end: number }[] = [];
      function flush() {
        for (let end = 1; end <= words.length && seen.size < 48; end++) {
          for (let start = Math.max(0, end - 6); start < end; start++) {
            const topic = chunk.slice(words[start]!.start, words[end - 1]!.end);
            if (topic.length < 2 || topic.length > 36 || generic.has(topic) || genericEnglish.test(topic)) continue;
            if (/^(?:[一二两三四五六七八九十几\d]+(?:个?字|句|行|段|页|分钟|小时|篇)|\d+\s+words?)/iu.test(topic) || !/\p{L}/u.test(topic)) continue;
            const key = phraseKey(topic);
            if (seen.has(key)) continue;
            seen.add(key);
            const group = phrases.get(key) ?? { topic, votes: [] };
            group.votes.push({ source, deliberate, signature, whole: start === 0 && end === words.length });
            phrases.set(key, group);
          }
        }
        words = [];
      }
      for (const { segment, index, isWordLike } of segmenter.segment(chunk)) {
        if (!segment.trim()) continue;
        if (isWordLike && !filler.has(segment) && !fillerEnglish.test(segment)) words.push({ start: index, end: index + segment.length });
        else flush();
      }
      flush();
      if (seen.size >= 48) break;
    }
  }

  // Recheck only the witnesses that can actually support the proposed topic.
  // A withdrawal, or a stronger overlapping phrase, can remove older votes.
  function enough(votes: Vote[]) {
    if (votes.length < 2) return 0;
    const need = votes.some(v => v.deliberate) ? 2 : 3;
    const sessions = new Set(votes.map(v => v.source.id)).size;
    if (sessions < need || new Set(votes.map(v => v.signature)).size < need) return 0;
    return sessions;
  }

  function groups(eligible: (topic: string, witness: T) => boolean) {
    const possible = [];
    for (const group of phrases.values()) {
      if (group.votes.length < 2) continue;
      const topic = group.topic;
      const votes = group.votes.filter(v => eligible(topic, v.source));
      const sessions = enough(votes);
      if (!sessions) continue;
      const whole = votes.filter(v => v.whole).length;
      // A short domain in the preamble may be incidental. Two different
      // requests about techniques in that domain are not two choices of it.
      if (topic.length < 3 && sessions < 3 && (!whole || !votes.some(v =>
        v.source.turn.text.split(/[，,。？！?!；;：:]/u).some(part =>
          (seeking.test(part) || material.test(part)) && phraseKey(part).includes(phraseKey(topic)))))) continue;
      if (!interestSubject(topic)) continue;
      possible.push({ topic, votes, score: sessions * 10 + Math.min(8, topic.length) + (whole ? 2 : 0) });
    }
    const selected: { topic: string; votes: T[] }[] = [];
    const claimed = new Set<T>();
    for (const group of possible.sort((a, b) => b.score - a.score)) {
      const unclaimed = group.votes.filter(v => !claimed.has(v.source));
      if (!enough(unclaimed)) continue;
      const free = unclaimed.map(v => v.source);
      selected.push({ topic: group.topic, votes: free });
      for (const vote of free) claimed.add(vote);
      if (selected.length === 8) break;
    }
    return selected;
  }
  return { observe, groups, hasVotes: () => phrases.size > 0 };
}
