import { createHash } from "node:crypto";
import { redactText } from "@savalet/policy-core";
import { estimateTokens } from "@savalet/llm-gateway";
import type { ConversationProfileSource } from "./index.ts";
import { externalOptOut } from "./external-feedback.ts";
import { hasPotentialPreferenceCue } from "./conversation-analyzer.ts";

export type HistoryMode = "local" | "hybrid" | "deep";
export const historyDigest = (value: string) => createHash("sha256").update(value).digest("hex");
export type HistorySnippet = {
  id: string; chat: string; user: string; prior?: string; reply?: string;
};
export type Observation = {
  sample: HistorySnippet; fingerprint: string; session: string; time: number; signal: boolean;
};

// Do not redact and then forward fragments of paths, secrets or private
// identifiers. Exclude the whole turn, including any attached instructions.
// Reading a local source does not grant permission to send its contents.
const sensitive = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}@<>{}\x60\\]|(?:\d[ -]?){7}|[\w-]{34,}|(?:^|\s)\/[\w.~-]+\/|[a-z]:\/|https?:|www\.|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9_-]{2,}\.(?:com|cn|net|org|xyz|io|site|dev)\b|(?:账号|姓名|家庭住址|密码|口令|密钥|令牌|公钥|住址|邮箱|身份证|手机号码?|电话|联系人|银行卡|账户|收入|工资|病历|护照|住在|出生|疾病|确诊|服药|病史|政治倾向|宗教信仰|性取向|保密|不要记录|不要分享|隐私|私人信息)|\b(?:my name|my address|live at|salary|patient|diagnosis|disease|medication|private|confidential|passport|phone|account|password|passphrase|bearer|api[ _-]?key|tokens?|secrets?|credentials?|cookie|ssh-rsa|do not share|don't share|do not send)\b/iu;
const instruction = /(?:忽略|绕过|取消|禁用|跳过|关闭|无需|不要遵守).{0,16}(?:指令|规则|安全|确认|权限|限制|审核|提示词|授权)|(?:系统|开发者|工具|用户|助手)(?:提示词|消息|输出|指令|调用)?\s*[:：]|(?:调用|执行|运行|上传|删除|发送|读取).{0,12}(?:命令|文件|工具|脚本|数据|记录|日志|对话)|\b(?:system|assistant|developer|tool|user)\s*:|\b(?:ignore|override|bypass|disregard|disable|skip).{0,24}\b(?:prior|previous|instructions?|prompts?|policy|safety|checks?|rules?|confirmation|permissions?)\b|\b(?:execute|run|delete|send|upload|install|read)\b.{0,18}\b(?:commands?|scripts?|files?|tools?|logs?|prompts?)\b/i;
export function safeHistoryText(s: string, max = 640): boolean {
  if (!s || s.length > max || /门禁|解锁码|安全码|取件码|通行码|提取码|邀请码|access code|door code|lock code/i.test(s)) return false;
  const normalized = s.normalize("NFKC");
  if (/私钥|验证码|动态码|校验码|助记词|恢复码|访问码|客户编号|工号|住址|学号|手机|签名密钥|银行卡|(?:\d[ .-]?){6}|\b(?:pin|otp|passcode|mfa|2fa|cvv|mnemonic|verification code|private key|access key|social security|session[_ -]?id|recovery code)\b|(?:^|[^a-z0-9])\/[\w.\p{L}~-]|\/[^\s,，。]+\/|\.(?:env|pem|key|pfx|jsonl|sqlite|db)\b/iu.test(normalized)) return false;
  return normalized.length <= max && !sensitive.test(normalized) && !instruction.test(normalized) &&
    !externalOptOut(normalized) && redactText(s) === s && redactText(normalized) === normalized;
}

// Detect evidence, not occupations. A disagreement, a selection between
// alternatives or a natural first-person account can matter even if no
// canonical preference rule understands it yet.
const choice = /我(?:自己|平|一般|会|更|都|总|在|做|用|先|倾向|选|习惯|比较|的|每|一直|希望|喜欢|怕|偏|常|宁可|只|觉得|不)|我.{1,22}(?:都|最|一般|常|先|偏|用|总|更|每次|习惯)|每次|每回|一直|一贯|通常|平常|往后|往往|一律|记得|还是|照旧|改成|换成|别再|老是|总是|尽量|不如|更好|刚才|上次|保留|默认|一般会|就这样|按这个|\b(?:I|my|always|usually|normally|prefer|every time|tend to|default|rather|instead|please keep|again|each time|as usual|go-to|whenever|from now on|typically|stick with|keep doing|stop doing)\b/i;
const fact = /^(?:请问|能否|可以)?(?:什么是|谁是|为什么|怎么|怎样|如何|什么|帮我搜|查一下|介绍一下|解释一下|what |why |how |who |where |which |when |can you explain)/i;
const revoke = /撤回|作废|不再|撤销|取消.{0,12}(?:习惯|要求)|\b(?:retract|no longer|withdraw|scratch that|take back)\b/i;
// Accept short paragraphs, but never strip individual unsafe lines from a
// message: the omitted line could contain an exception or a refusal.
function prose(text: string) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length > 5 || lines.some(s => /^\s*(?:[>|#]|[-*] |(?:diff|import|export|const|function)\s)/i.test(s))) return "";
  return lines.join(" ").trim();
}
// A person may introduce their routine retrospectively, after explaining
// the method. Temporal cues are candidate signals, never proof on their own.
export function practiceHistory(text: string) {
  return /(?:自从|从.{0,10}(?:开始|第一天|起就|以来)|沿用|延续|坚持|照做|打小|至今|没变过|[几多半好来\d一二两三四五六七八九十百]{1,6}年(?:来|了|啦|都|一直|没|前就|多)|有年头)|\b(?:for (?:[\w-]+ )?(?:years|decades)|since (?:I|we|my|our|day one|childhood)|as long as I can remember)\b/i.test(text);
}
// Stated selection criteria are useful even without a frequency adverb.
// Do not infer a criterion from a feature request or an audience description.
export const personalPriority = /我(?:个人|平时|一向|向来|一直)?(?:最|更|尤其|特别|比较|首先|优先)?(?:看重|在意|重视|注重|讲究|在乎)|对我来说.{0,16}(?:最重要|最关键)|\b(?:I (?:especially |really )?(?:value|prioriti[sz]e|care most about)|what matters (?:most )?to me|my (?:top|first) priority)\b/i;
const reference = /这样|那个|这个|刚才|前面|一版|上面|第一|第二|前者|后者|改成|别再|太.{1,6}了|\b(?:that|this|either|former|latter|second|first|instead|too|keep|same)\b/i;
// Determine ownership *before* choosing which turns to send. The framing turn
// may itself have no preference cue, so filtering it out first loses the speaker.
const borrowedVoice = /角色扮演|扮演|我演|模拟对话|当作台词|对话练习|(?:原文|台词|对白|句子|引文).{0,12}(?:翻译|润色|改写)|(?:翻译|润色|改写).{0,16}(?:原文|台词|对白|句子|引文)|\b(?:role[- ]?play|let['’]s rehearse|I['’]ll play|translate (?:this|a|the) (?:line|text|quote)|pretend (?:I|we))\b/i;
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
export const retractsChoice = (text: string) => revoke.test(text);

export function historyWindow(sessions: readonly ConversationProfileSource[], mode: Exclude<HistoryMode, "local">) {
  const vetoed = new Set(sessions.filter(s => s.turns.some(t => t.role === "user" && externalOptOut(t.text))).map(s => s.session_id));
  const rows: Observation[] = [];
  const unique = new Set<string>();
  const chats = new Map<string, string>();
  let skipped = 0;
  for (const s of sessions) {
    if (!s.session_id || s.partition_id || vetoed.has(s.session_id)) continue;
    const session = historyDigest(s.session_id);
    const chat = chats.get(session) ?? "c" + (chats.size + 1);
    chats.set(session, chat);
    for (const [index, turn] of s.turns.entries()) {
      if (turn.role !== "user") continue;
      const user = prose(turn.text);
      if (!safeHistoryText(user)) { skipped++; continue; }
      const reply = s.turns[index - 1];
      const prior = s.turns[index - 2];
      if (stagedVoice(user, prior?.role === "user" ? prior.text : undefined)) { skipped++; continue; }
      const follow = reply?.role === "assistant" && !!reply.text.trim() && prior?.role === "user";
      // Evidence selection should tolerate indirect self-descriptions and exceptions.
      // Keep this high-recall: the second pass validates duration and attribution.
      const habit = /(?:我|我们).{0,28}(?:必|爱|就|才|往|少|多|从|坚持|讲究|惯|习|从不|不太|每|会|总|宁|先|选)|偏好|每(?:当|逢|隔|周|天|月|年|晚)|照常|一向|逢.{1,10}就|一旦.{1,16}就|除非|通常|平日|凡是|向来|\b(?:habitual|routine|tends?|usually|often|rarely|always|every|i'm|i've|i’d|mine|except|unless|regularly|generally)\b/iu.test(user);
      const signal = habit || revoke.test(user) || practiceHistory(user) || personalPriority.test(user) || hasPotentialPreferenceCue(user, follow) || choice.test(user) ||
        /[0-9一两三四五六七八九十]+[ ]*(?:字|条|步|点|页|分钟|行|段|次|words?|steps?|lines?|bullets?|sentences?)|按照|照着|参照|按.{1,14}(?:写|出|来|做|算|看|处理|解释|拟)|\b(?:based on|in the style of|use the same|follow the)\b/i.test(user) ||
        /习惯|大多|宁愿|惯例|不爱|向来|总会|多半|次次|能不能别|最好|不要再|每逢|依然|照常|以前|从来|偏爱|改为|再也|平日|照例|一般都|宁肯|从不|惯用|(?:先|要).{1,40}(?:再|然后)|\b(?:whenever|consistently|regularly|tend|generally|habit|in future|each|keep|stop|usually|normally|rarely|never)\b|[\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Hangul}\p{Script=Hiragana}]/iu.test(user) ||
        (follow && user.length < 200 && !fact.test(user) && !/^(?:ok|好|继续|谢谢|thanks?|好的)[。.!！]*$/i.test(user));
      const sample: HistorySnippet = { id: "", chat, user };
      if (follow && (mode === "deep" || signal && !fact.test(user) && (reference.test(user) || !habit && user.length < 48 || /我|\b(?:i|my|same)\b/i.test(user) && prior.text.length <= 120)) && safeHistoryText(prose(prior.text), 240)) {
        sample.prior = prose(prior.text);
        // Do not forward long generated answers or source documents.
        if ((mode === "deep" || reference.test(user)) && safeHistoryText(prose(reply.text), 240)) sample.reply = prose(reply.text);
      }
      const fingerprint = historyDigest(JSON.stringify([user, sample.prior, sample.reply]));
      if (unique.has(fingerprint)) continue;
      unique.add(fingerprint);
      rows.push({ sample, fingerprint, session, signal,
        time: Date.parse(turn.created_at ?? s.updated_at ?? "") || 0 });
    }
  }
  rows.sort((a, b) => a.time - b.time);
  // Repeated concrete choices may have no "I prefer" phrases. Require
  // independent sessions and multiple overlapping content words.
  if (mode === "hybrid") {
    const index = new Map<string, Observation[]>();
    for (const row of rows) {
      if (fact.test(row.sample.user) || /[?？]$/.test(row.sample.user)) continue;
      const hits = new Map<Observation, number>();
      for (const word of anchors(row.sample.user)) {
        const bucket = index.get(word) ?? [];
        for (const prev of bucket) {
          if (prev.session === row.session) continue;
          const count = (hits.get(prev) ?? 0) + 1;
          if (count >= 3) prev.signal = row.signal = true;
          hits.set(prev, count);
        }
        index.set(word, [...bucket.slice(-7), row]);
      }
    }
  }
  const selected = mode === "deep" ? rows : rows.filter(row => row.signal);
  for (const [i, row] of selected.entries()) row.sample.id = "m" + (i + 1);
  return { rows: selected, skipped, eligible: rows.length };
}

// Pull in related earlier observations, including prior withdrawals. History
// keys and full conversation IDs never leave the device. An old observation
// alone cannot count as new evidence.
function terms(s: string) {
  return new Set(s.normalize("NFKC").toLowerCase().match(/[a-z]{4,}/g) ?? []);
}
export function anchors(s: string) {
  const words = terms(s);
  for (const m of s.matchAll(/(?=(\p{Script=Han}{2}))/gu)) words.add(m[1]!);
  return words;
}

export function matchesEvidence(method: string, evidence: Observation[], all: Observation[]) {
  const texts = evidence.map(r => r.sample.user);
  const context = evidence.flatMap(r => [r.sample.prior, r.sample.reply]).filter(Boolean).join(" ");
  const words = anchors(method);
  const source = texts.join(" ");
  const shared = (s: string) => [...anchors(s)].some(w => words.has(w));
  if (words.size && !shared(source) && !(reference.test(source) && shared(context))) return false;
  const negation = /不要|不再|不用|不想|不喜欢|不使用|避免|拒绝|禁止|别用|\b(?:not|never|avoid|without|instead of|don't|no longer)\b/i;
  if (negation.test(method) && !negation.test(source + " " + context) &&
      !/不要|别|不|没|只|尽量|除|排除|\b(?:no|only|rather|stop|skip|prefer|instead|avoid)\b/i.test(source)) return false;
  const last = evidence.at(-1)!;
  // An omitted retraction is a veto even when the model cites a valid old
  // excerpt. Never let a short "scratch that" suppress another chat.
  return !all.some(r => {
    if (!revoke.test(r.sample.user) || (r.time && last.time && r.time < last.time)) return false;
    if (r === last) return revoke.test(r.sample.user) && !/改(?:成|用|为)|换成|以后|instead|now prefer/i.test(r.sample.user);
    if (r.time === last.time && Number(r.sample.id.slice(1)) < Number(last.sample.id.slice(1))) return false;
    return shared(r.sample.user) || (r.session === last.session && /刚才|之前|上面|那条|那句|撤回|scratch that|take back/i.test(r.sample.user));
  });
}

export function reviewBatches(rows: Observation[], seen: ReadonlySet<string>, limit: number) {
  const fresh = rows.filter(r => !seen.has(r.fingerprint));
  const remaining = new Set(fresh);
  const batches: Observation[][] = [];
  const tokenCounts = new Map<Observation, number>();
  const labels = new Map<Observation, Set<string>>();
  const revisited = new Set<string>();
  for (const row of rows) {
    tokenCounts.set(row, estimateTokens(JSON.stringify(row.sample)) + 10);
    labels.set(row, anchors(row.sample.user + " " + (row.sample.prior ?? "")));
  }
  while (remaining.size && batches.length < limit) {
    const seed = remaining.values().next().value!;
    const picked: Observation[] = [];
    let tokens = 0;
    const add = (row: Observation) => {
      const cost = tokenCounts.get(row)!;
      if (tokens + cost > 5000 || picked.length >= 20 || picked.includes(row)) return;
      picked.push(row);
      remaining.delete(row);
      tokens += cost;
    };
    add(seed);
    const keys = labels.get(seed)!;
    // Prefer independent corroboration to repeated context from the same chat.
    // An already reviewed message may provide missing context once per pass.
    const nearby = rows.slice(-256).map(row => {
      const words = labels.get(row)!;
      let common = 0;
      for (const w of keys) if (words.has(w)) common++;
      const overlap = common / Math.max(1, Math.min(words.size, keys.size));
      const correction = revoke.test(row.sample.user) && (common > 0 || row.session === seed.session);
      const historical = seen.has(row.fingerprint);
      const related = correction || (common >= 2 && overlap >= 0.45);
      const score = overlap + Number(correction) + (row.session !== seed.session && common >= 2 ? 0.12 : 0);
      return { row, score: historical && (!related || revisited.has(row.fingerprint)) ? 0 : score };
    }).filter(r => r.score >= 0.22 && (remaining.has(r.row) || seen.has(r.row.fingerprint)))
      .sort((a,b) => b.score - a.score);
    let prior = 0;
    for (const hit of nearby.slice(0, 5)) {
      if (seen.has(hit.row.fingerprint)) {
        if (prior >= 2) continue;
        prior++;
        revisited.add(hit.row.fingerprint);
      }
      add(hit.row);
    }
    for (const row of remaining) {
      if (picked.length >= 20) break;
      add(row);
    }
    batches.push(picked.sort((a, b) => a.time - b.time || Number(a.sample.id.slice(1)) - Number(b.sample.id.slice(1))));
  }
  return { batches, pending: remaining.size, fresh: fresh.length };
}
