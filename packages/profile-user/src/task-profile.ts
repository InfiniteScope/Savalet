import { isProfileObservation, profileDisplayText } from "@savalet/contracts/profile-observation";
import type { UserProfileEntry } from "@savalet/contracts";
import { getDomainShortLabel, isDomainScope, QUANTITATIVE_TOPIC } from "./domains.ts";
import { isLesson, matchesLesson } from "./lessons.ts";
import { routineApplies, routineTrigger } from "./experiences.ts";
import { exampleTopic, isCurrentInterest } from "./interests.ts";
import { computeEntrySalience, extractAliasPair, tokenizeNormalizedText } from "./lifecycle.ts";
import { corroboratedTopic } from "./knowledge-analyzer.ts";
import { practiceFor } from "./practice.ts";

export interface TaskProfileOptions {
  user_id: string;
  /** 仅使用调用方已授权的范围，不从提问推断工作区。 */
  scopes: readonly string[];
  query: string;
  domain: string | null;
  workspaceScope?: string | null;
  small_talk?: boolean;
  /** Optional context applies only with automatically inferred, authorized scopes. */
  allowTaskContext?: boolean;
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

const NO_PROFILE = /(?:不要|别|禁用|禁止|严禁|忽略|无需|不必|不用|不需要|不)(?:再)?(?:读取|参考|根据|使用|调用|结合|考虑|看|查|拿|用)?(?:任何|我的?|用户|个人|历史|已有|之前的|过去的){0,3}(?:偏好|画像)|\b(?:without|ignore|do not use|don't use) (?:my )?(?:profile|preferences)\b/i;
const NO_EXAMPLE = /(?:不要|不用|无需|别|不必|不|不需要|省略|禁止|严禁|避免|跳过)(?:再)?(?:举例|提供(?:例子|示例|实例)|举.{0,5}例子|例子|用.{0,10}例子|给(?:出)?(?:例子|示例|实例))|只(?:想)?(?:要|给|输出|写|看|列出?)(?:出)?(?:代码|结论|答案|结果|公式|定义)|一句话(?!.*(?:举例|例子|类比|比喻))|\b(?:no|without) examples?\b/i;
const NO_ANALOGY = /(?:不要|不用|无需|别|不必|不|不需要|省略|禁止|严禁|避免|跳过)(?:再)?(?:用.{0,10}|做|作|使用)?(?:打比方|类比|比喻)|\b(?:no|without) (?:analogies|an analogy|metaphors?)\b/i;
export function declinesTaskProfile(query: string): boolean {
  return NO_PROFILE.test(query);
}

const ANALOGY = /类比|比喻|打比方/;
const EXAMPLE = /例子|举例|实例|数值示例/;
const GENERIC_CONCEPT = /^(?:新的?|陌生的?|抽象的?|复杂的?|专业的?|不熟悉的?)?(?:概念|原理|知识点|术语|方法)$/;

/** Limit automatic teaching cues to explanatory tasks, including short requests. */
function explains(query: string): boolean {
  // A noun in a course, file or book title is not a request for an explanation.
  const short = /说说|谈谈|聊聊|说一下|通俗点|通俗地说|没弄懂|没看懂/.test(query) && (QUANTITATIVE_TOPIC.test(query) || /概念|原理|机制|术语/.test(query));
  if (!short && !/讲[讲解下]|讲一讲|讲一下|解释|解读|介绍|什么是|是什么|是啥|怎么回事|是什么意思|怎么理解|如何理解|怎么用|如何使用|什么原理|(?:的原理|的定义|的概念|区别)[?？]?$|举例|入门|科普|类比|打比方|\b(?:explain|what is|walk me through|how does)\b/i.test(query)) return false;
  if (/我的|你的|你觉得|推荐|最新|怎么写|联网查|翻译|润色|改写|出(?:一|个|份|套)?(?:试)?卷|试题|试卷|考试题|自我介绍|介绍(?:一下|下)?(?:你自己|自己|你能|你会)|(?:查询|搜索|查找|找到|找出|列出|整理).{0,24}(?:文件|文章|文档|资料|笔记|记录)|\b(?:translate|rewrite|exam|quiz)\b/i.test(query)) return false;
  return !practiceFor(query);
}

/** Some older profiles put general teaching instructions alongside casual tone.
 * The caller still has to authorize this scope before reading any entry. */
export function taskSupplementScopes(query: string, domain: string | null): string[] {
  return domain !== "domain:casual_chat" && !NO_PROFILE.test(query) && !NO_EXAMPLE.test(query) && !NO_ANALOGY.test(query) && explains(query)
    ? ["domain:casual_chat"] : [];
}

function generalAnalogy(entry: UserProfileEntry): boolean {
  if (entry.scope !== "domain:casual_chat" || entry.category !== "communication" ||
      entry.origin !== "explicit" || entry.key === "chat_tone") return false;
  // Require a single, unconditional instruction about explaining concepts.
  // Do not carry topic-specific examples, project details or chat tone across scopes.
  const text = entry.value.trim().replace(/[。！!]$/, "");
  const object = text.match(/^(?:讲解?|解释|介绍|解读|理解)(.{2,12}?)(?:时|的时候)[，, ]*(?:请|应|优先|尽量|可以|可|通常|多)?(?:使用|用|借助|做|加入|配上)(?:一个|些)?(?:生动|恰当|准确|贴切|直观|简单|形象|合适|通俗|易懂|生活化|自然|具体|的|、|和|且|又|而){0,12}(?:类比|比喻)$/u)?.[1] ??
    text.match(/^(?:用|借助)(?:类比|比喻)(?:来)?(?:讲解?|解释|介绍|解读|理解)(.{2,12})$/u)?.[1];
  return !!object && GENERIC_CONCEPT.test(object);
}

function conflictsWithRequest(entry: UserProfileEntry, query: string): boolean {
  if (entry.category === "communication" || entry.category === "workflow") {
    const text = preferenceText(entry);
    if (NO_EXAMPLE.test(query) && (EXAMPLE.test(text) || ANALOGY.test(text) || exampleTopic(text))) return true;
    if (NO_ANALOGY.test(query) && ANALOGY.test(text)) return true;
    if (entry.key.startsWith("routine_") || (entry.category === "workflow" && routineTrigger(text) && !exampleTopic(entry.value))) {
      if (/只(?:要|给|输出|写)(?:正文|结果|结论|代码)|\b(?:code|answer) only\b/.test(query)) return true;
      const action = text.replace(/^.{2,40}?时，/, "");
      for (const match of query.matchAll(/(?:不需要|不要|不用|不必|无需|别|省略|跳过)(?:再)?(?:给出?|写|列出?|提供)?([^，。？！、,\s]{2,32})/gu)) {
        if (action.includes(match[1]!.replace(/(?:就行|就好|了|吧)$/, ""))) return true;
      }
    }
    if (entry.key === "behavior_examples" && (!explains(query) || /只要|只给|只用|直接写/.test(query))) return true;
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
    if (/(?:用|以|只要|需要)英[文语]|英[文语](?:回答|作答|回复)|\b(?:in english|english only)\b/i.test(positive) &&
        (/中文/.test(text) && !negative.test(text) || /不要用英文/.test(text))) return true;
    if (/(?:用|以|只要|需要)中文|中文(?:回答|作答|回复)/.test(positive) &&
        (/英文/.test(text) && !negative.test(text) || /不要用中文/.test(text))) return true;
    if (/中英(?:文)?双语/.test(query) && /用中文|用英文/.test(text)) return true;
    if ((ANALOGY.test(text) || /陌生概念|解释方法时/.test(text)) && !explains(query)) return true;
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
  if (NO_PROFILE.test(options.query)) return [];
  const supplements = options.allowTaskContext ? taskSupplementScopes(query, options.domain) : [];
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
    if (inDomain && options.domain !== entry.scope && !(supplements.includes(entry.scope) && generalAnalogy(entry))) continue;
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
    if (topic && !(GENERIC_CONCEPT.test(topic) ? explains(query) : matchesTerm(query, topic))) continue;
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
    if (entry.key === "behavior_examples" && ranked.some(other => other.entry !== entry && EXAMPLE.test(preferenceText(other.entry)))) continue;
    if (chosen.has(key) || seen.has(text)) continue;
    chosen.set(key, entry);
    seen.add(text);
  }
  return [...chosen.values()];
}

/** An optional analogy source is a task hint, never a new user preference.
 * Require two independent observations and an applicable teaching instruction.
 * No raw observation, topic list, path, source excerpt or inferred proficiency leaves this process. */
export function exampleContextHint(
  entries: readonly UserProfileEntry[], options: TaskProfileOptions, selected: readonly UserProfileEntry[],
): string | undefined {
  const { query, scopes, domain, user_id } = options;
  if (!options.allowTaskContext || !domain || !scopes.includes("global") || !scopes.includes(domain) ||
      options.small_talk || NO_PROFILE.test(query) || NO_EXAMPLE.test(query) || NO_ANALOGY.test(query) || !explains(query)) return;
  // The user's chosen analogy or prior explicit background always takes precedence.
  if (/(?:(?<!应)用|拿|结合|以|换成|从)[^，。；：,;:]{1,22}(?:类比|举例|比喻|例子|为例|打比方|角度)|(?:别|不要|不用|不考虑|忽略).{0,10}(?:背景|资料|兴趣|历史)|零基础|没基础|新手|小白|儿童|小学生?|初中生|初学|\b(?:beginner|using|without prior)\b/i.test(query)) return;
  if (selected.some(e => e.category === "domain_context" || e.category === "interest" || exampleTopic(e.value) ||
      /(?:不要|别|避免|不用).{0,8}(?:类比|比喻|例子|举例)|(?:用|拿|结合|以).{1,16}(?:为例|来举例|来类比)/.test(e.value))) return;
  if (!selected.some(e => e.category === "communication" && ANALOGY.test(e.value)) &&
      !ANALOGY.test(query)) return;
  const trusted = entries.filter(e => e.user_id === user_id && e.status === "active" && e.visibility === "owner-private" &&
    scopes.includes(e.scope) && (e.scope === "global" || e.scope === domain) &&
    e.category === "interest" && isProfileObservation(e) && isCurrentInterest(e, options.now ?? Date.now()));
  const knowledge = trusted.find(e => e.key === "primary_domains" && e.evidence.source_session_id === "knowledge_synthesis");
  const discussion = trusted.find(e => e.key === "dialogue_focus" && e.evidence.source_session_id === "conversation_synthesis");
  if (!knowledge || !discussion) return;
  const topic = corroboratedTopic(knowledge.value, discussion.value, domain, query);
  if (!topic) return;
  const examples = topic.examples ? "（如" + topic.examples + "）" : "";
  return "本次类比选材建议：用" + topic.label + "里的另一个场景" + examples +
    "解释这个概念。先说两者怎样对应，再用一句话说清局限。算例和类比各有用途，定量结论要用原式核对。对应牵强时换例子，不推断用户水平。";
}

/** 外部 Agent 只需可直接使用的偏好，不带来源会话、用户原话摘录或完整导出模板。 */
export function formatTaskBrief(entries: readonly UserProfileEntry[], budget: number, exampleHint?: string): { text: string; truncated: boolean } {
  const header = "# 用户画像";
  let text = header;
  let truncated = false;
  for (const entry of entries) {
    const scope = isDomainScope(entry.scope) && !generalAnalogy(entry) ? `[${getDomainShortLabel(entry.scope)}] ` : "";
    const line = `\n- ${scope}${preferenceText(entry)}`;
    if (text.length + line.length <= budget) text += line;
    else truncated = true;
  }
  if (exampleHint && !truncated && text !== header) {
    const line = "\n\n" + exampleHint;
    if (text.length + line.length <= budget) text += line;
    else truncated = true;
  }
  return { text: text === header ? "" : text, truncated };
}
