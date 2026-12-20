import { isProfileObservation, profileDisplayText } from "@savalet/contracts/profile-observation";
import type { UserProfileEntry } from "@savalet/contracts";
import { getDomainShortLabel, isDomainScope } from "./domains.ts";
import { isLesson, matchesLesson } from "./lessons.ts";
import { routineApplies, routineTrigger } from "./experiences.ts";
import { exampleTopic, isCurrentInterest } from "./interests.ts";
import { computeEntrySalience, extractAliasPair, tokenizeNormalizedText } from "./lifecycle.ts";

interface TaskProfileOptions {
  user_id: string;
  /** 仅使用调用方已授权的范围，不从提问推断工作区。 */
  scopes: readonly string[];
  query: string;
  domain: string | null;
  workspaceScope?: string | null;
  small_talk?: boolean;
  now?: number;
}

const GENERIC = new Set(["最近", "关注", "兴趣", "方面", "领域", "方向", "习惯", "偏好", "技术", "学习", "研究", "内容"]);

function matchesTerm(text: string, term: string): boolean {
  if (term.length < 2) return false;
  if (!/^[a-z0-9._+-]+$/i.test(term)) return text.includes(term.toLowerCase());
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "i").test(text);
}

/** 个人术语优先按已确认的映射表达。 */
export function preferenceText(entry: UserProfileEntry): string {
  const alias = entry.category === "terminology" && extractAliasPair(entry);
  if (alias) return alias.from + " = " + alias.to;
  return profileDisplayText(entry);
}

function conflictsWithRequest(entry: UserProfileEntry, query: string): boolean {
  if (entry.category === "communication" || entry.category === "workflow") {
    const text = preferenceText(entry);
    if (/(?:不要|不用|无需|别|不必|不|不需要|省略)(?:再)?(?:举例|举.{0,5}例子|用例子|给例子|例子|打比方|类比)|只要(?:代码|结论)|只(?:给|输出)(?:代码|结论)|\b(?:no|without) (?:examples?|analogies)\b/i.test(query) &&
        (/举例|例子|类比/.test(text) || exampleTopic(text))) return true;
    if (entry.key.startsWith("routine_") || (entry.category === "workflow" && routineTrigger(text) && !exampleTopic(entry.value))) {
      if (/只(?:要|给|输出|写)(?:正文|结果|结论|代码)|\b(?:code|answer) only\b/.test(query)) return true;
      const action = text.replace(/^.{2,40}?时，/, "");
      for (const match of query.matchAll(/(?:不需要|不要|不用|不必|无需|别|省略|跳过)(?:再)?(?:给出?|写|列出?|提供)?([^，。？！、,\s]{2,32})/gu)) {
        if (action.includes(match[1]!.replace(/(?:就行|就好|了|吧)$/, ""))) return true;
      }
    }
    if (entry.key === "behavior_examples" && (!/讲讲|解释|讲解|怎么用|如何使用|原理|区别|定义|什么是|是什么|怎么理解|举例|入门|概念|科普|explain|what is/i.test(query) ||
        /我的|你的|你觉得|推荐|最新|只要|只给|只用|一句话|怎么写|直接写|生成代码|联网查/.test(query))) return true;
    if (entry.key === "behavior_compare" && (!/比较|对比|区别|选型|如何选|怎么选|权衡|优缺点|versus|compare/i.test(query) || /(?:不要|别|不用|禁止).{0,5}表/.test(query))) return true;
    if (entry.key === "behavior_brief" && /详细|深入|展开|长文|全面|逐步|一步一步/.test(query)) return true;
    if (entry.key === "behavior_natural" && /正式|文书|书面|公文|严肃/.test(query)) return true;
    if (entry.category !== "communication") return false;
    const noConclusion = /(?:不要|别|不用|无需|避免)(?:再)?先(?:给出?|说|讲)结论/;
    const conclusion = /先(?:给出?|说|讲)结论|结论先行/;
    if (conclusion.test(query) && conclusion.test(text) && noConclusion.test(query) !== noConclusion.test(text)) return true;
    const negative = /(?:不要|别|避免|不用|不再)(?:再)?(?:使?用)?(中文|英[文语])/;
    const veto = query.match(negative)?.[1];
    if (veto && !negative.test(text) && (veto === "中文" ? /中文/.test(text) : /英文|英语/.test(text))) return true;
    const positive = query.replace(negative, "");
    if (/(?:用|以|只要)英[文语]|\b(?:in english|english only)\b/i.test(positive) &&
        (/中文/.test(text) && !negative.test(text) || /不要用英文/.test(text))) return true;
    if (/(?:用|以|只要)中文/.test(positive) &&
        (/英文/.test(text) && !negative.test(text) || /不要用中文/.test(text))) return true;
    if (/中英(?:文)?双语/.test(query) && /用中文|用英文/.test(text)) return true;
    if (/类比|陌生概念|解释方法时/.test(text) &&
        !/讲[讲解下]|说说|解释|解读|介绍|什么|怎么|如何|理解|原理|场景|入门|区别|举例|概念|科普|explain|how to|what is/i.test(query)) return true;
  }
  if (entry.category !== "coding_style") return false;
  const languages = /(?<![a-z0-9_])(?:c\+\+|c#|cpp|csharp|go(?:lang)?|rust|python|typescript|javascript|java|kotlin|swift|ruby|php|scala|lua|dart|c)(?![a-z0-9_+#])/g;
  const canonical = (name: string) => ({ cpp: "c++", csharp: "c#", golang: "go" } as Record<string,string>)[name] ?? name;
  const defaults = entry.value.toLowerCase().match(languages)?.map(canonical);
  if (defaults) {
    const requested: string[] = [];
    for (const match of query.matchAll(languages)) {
      const verb = query.slice(0, match.index).trimEnd();
      const after = query.slice(match.index + match[0].length).trimStart();
      const language = canonical(match[0]);
      if (/(?:(?:不(?:要|再)?|别|禁止|避免)(?:使?用|写)|\b(?:no|avoid|without))$/.test(verb)) {
        if (defaults.includes(language)) return true;
      } else if (/(?:用|改成|写成|改为|只要|写(?:一[段份个])?|提供|生成|\bin|\buse)$/.test(verb) ||
          /^(?:版|代码|脚本|函数|程序|实现|示例|语言|\b(?:function|snippet|implementation|code)\b)/.test(after)) {
        requested.push(language);
      }
    }
    if (requested.length && !requested.some(language => defaults.includes(language))) return true;
    const named = query.match(languages);
    if (/^preferred_languages?$/.test(entry.key) && named?.length === 1 && !defaults.includes(canonical(named[0]!))) return true;
  }
  return /(?:不加|不要|不用|无需|不写|不要写)(?:单元)?测试|\bno tests\b/i.test(query) &&
    /测试|assert|\btests?\b/i.test(entry.value);
}

/** 聊天与外部简报共用。仅对已经授权的条目排序，返回值不含任何未确认内容。 */
export function selectTaskPreferences(entries: readonly UserProfileEntry[], options: TaskProfileOptions): UserProfileEntry[] {
  const now = options.now ?? Date.now();
  const scopes = new Set(options.scopes);
  const query = options.query.toLowerCase().slice(0, 1200);
  if (/(?:不用|不要|别|禁用|忽略)(?:读取|参考|使用|调用)?(?:我的|用户|个人|历史)?(?:偏好|画像)|without (?:my )?(?:profile|preferences)/i.test(query)) return [];
  const terms = new Set(tokenizeNormalizedText(query).filter(t => t.length > 1 && !GENERIC.has(t)));
  const coding = options.domain === "domain:open_source" ||
    /代码|编程|脚本|实现|修复|调试|开发|编译|重构|函数|算法示例|单元测试|返回(?:值|空|索引|下标)|\b(?:code|coding|function|snippet|implement(?:ation)?|programming|unit test|debug|refactor|python|rust|typescript)\b/i.test(query) ||
    (/查找|排序|遍历|递归|搜索树|链表|数组|队列|哈希表|正则|算法|\b(?:binary search|sort|recursion)\b/i.test(query) &&
      /例子|范例|示例|示范|样例|返回|空值|边界条件|\b(?:example|sample|return|none|null)\b/i.test(query));
  const ranked: Array<{ entry: UserProfileEntry; rank: number; score: number }> = [];
  for (const entry of entries) {
    if (entry.user_id !== options.user_id || entry.status !== "active" || entry.visibility !== "owner-private" ||
        !scopes.has(entry.scope) || !isCurrentInterest(entry, now) ||
        isProfileObservation(entry) || conflictsWithRequest(entry, query)) continue;
    const inDomain = isDomainScope(entry.scope);
    if (inDomain && options.domain !== entry.scope) continue;
    if (options.small_talk && !entry.pinned && entry.category !== "communication" && entry.category !== "constraint") continue;
    const lesson = isLesson(entry.key);
    if (lesson && (!matchesLesson(entry, query) ||
        (entry.scope.startsWith("ws:") && options.workspaceScope !== entry.scope) ||
        (entry.key.startsWith("decision_") && !entry.scope.startsWith("ws:")))) continue;
    const routine = (entry.category === "workflow" && (entry.key.startsWith("routine_") || (!!routineTrigger(entry.value) && !exampleTopic(entry.value)))) ||
      (entry.category === "communication" && /(?:分享|演讲|汇报|讲座|交流会|讨论会)$/.test(routineTrigger(entry.value) ?? ""));
    if (routine && !routineApplies(entry.value, query, entry.label)) continue;
    const topic = entry.category === "workflow" ? exampleTopic(entry.value)
      : entry.category === "communication" ? entry.value.match(/^(?:讲解?|解释|讨论)([^，。]{2,30}?)时[，, ]*(?:我)?(?:习惯|喜欢|偏好)?用.+(?:举例|例子|类比)/u)?.[1]
      : undefined;
    if (topic && !matchesTerm(query, topic)) continue;
    let rank = 0;
    if (entry.pinned) rank = 10;
    else if (entry.category === "constraint") rank = 9;
    else if (lesson) rank = 8;
    else if (topic || routine) rank = 7;
    else if (entry.category === "terminology") {
      const pair = extractAliasPair(entry);
      if (!pair || !(matchesTerm(query, pair.from) || matchesTerm(query, pair.to))) continue;
      rank = 8;
    } else if (entry.category === "interest" || entry.category === "workflow") {
      const tokens = tokenizeNormalizedText(entry.value);
      const overlap = tokens.filter(token => terms.has(token));
      // 单个通用汉语双字片段（例如“模型”）不足以把整条兴趣带入本轮。
      const matched = overlap.length >= 2 || overlap.some(t => matchesTerm(query, t) &&
        (/^[a-z0-9]/.test(t) || entry.value.trim() === t || entry.value.includes(t + "感兴趣") || query === t));
      if (!matched && !(entry.category === "workflow" && inDomain)) continue;
      rank = matched ? 7 : 4;
    } else if (entry.category === "coding_style") {
      if (!coding && !inDomain) continue;
      rank = 6;
    } else if (entry.category === "communication") {
      if (entry.key === "chat_tone" && !options.small_talk && options.domain !== "domain:casual_chat") continue;
      rank = inDomain ? 6 : 5;
    } else if (entry.category === "domain_context") rank = 4;
    ranked.push({ entry, rank, score: computeEntrySalience(entry, now) });
  }
  ranked.sort((a, b) => b.rank - a.rank ||
    Number(b.entry.origin === "explicit") - Number(a.entry.origin === "explicit") ||
    Number(b.entry.scope === options.domain) - Number(a.entry.scope === options.domain) ||
    b.score - a.score || b.entry.updated_at.localeCompare(a.entry.updated_at));
  const chosen = new Map<string, UserProfileEntry>();
  const seen = new Set<string>();
  for (const { entry } of ranked) {
    const key = `${entry.category}/${entry.key}`;
    const text = preferenceText(entry).toLowerCase().replace(/[。.!！]+$/, "");
    if (entry.key === "behavior_examples" && ranked.some(other => other.entry !== entry && /例子|举例|类比/.test(preferenceText(other.entry)))) continue;
    if (chosen.has(key) || seen.has(text)) continue;
    chosen.set(key, entry);
    seen.add(text);
  }
  return [...chosen.values()];
}

/** 外部 Agent 只需可直接使用的偏好，不带来源会话、用户原话摘录或完整导出模板。 */
export function formatTaskBrief(entries: readonly UserProfileEntry[], budget: number): { text: string; truncated: boolean } {
  const header = "# 用户画像";
  let text = header;
  let truncated = false;
  for (const entry of entries) {
    const scope = isDomainScope(entry.scope) ? `[${getDomainShortLabel(entry.scope)}] ` : "";
    const line = `\n- ${scope}${preferenceText(entry)}`;
    if (text.length + line.length <= budget) text += line;
    else truncated = true;
  }
  return { text: text === header ? "" : text, truncated };
}
