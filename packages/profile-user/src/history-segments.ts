import { reviewable } from "./history-context.ts";
import { digest } from "./history-evidence.ts";
import type { Observation } from "./history-window.ts";
import type { ConversationProfileSource } from "./index.ts";
import { acknowledgment, disownedVoice, lastingChoice, personalPriority, productRequirement, quotedVoice, regret,
  reportedSpeech, retractsChoice, temporaryChoice } from "./preference-evidence.ts";
import { narrativeContext, oneOffReminder } from "./preference-lifecycle.ts";
import { localEnding, standaloneWithdrawal, withdrawalIntent } from "./preference-withdrawal.ts";

// Positions refer to the original session, including intervening turns.
// Never attach a transcript, title, timestamp or source id to wire data.
export type LocatedTurn = { row: Observation; index: number; time: number };
type Segment = { rows: Observation[] };
type Place = { segment: Segment; position: number; section: number; scope?: Observation };
const places = new WeakMap<Observation, Place>();
export const position = (row: Observation) => places.get(row);

const terse = (text: string) => /\p{Script=Han}/u.test(text) ? text.length <= 11 :
  text.length <= 30 && text.trim().split(/\s+/).length <= 5;
const attribution = /^(?:(?:我(?:的)?|这位|那位)?(?:同事|同学|家人|朋友|老师|客户|老板|主管|家里人|别人|对方)|他(?:们)?|她(?:们)?|转述|据说|比如说|有人|假设|举例|(?:he|she|they|others|my (?:friend|colleague|boss|mother|father|teacher|coworker)|someone|imagine|suppose)\b)/i;
const direct = /我(?!们)|本人|每次|平时|以后|今后|通常|我的|默认|\b(?:I|my|mine|personally|usually|always|from now on|as for me)\b/i;
const task = /[?？]|^(?:请|帮我|替我|给我|问你|麻烦|顺便|能否|能不能|先帮|能帮|查一下|试试|试一下|可不可以|帮忙|(?:please|could you|would you|how|when is|let['’]s try|can you|help me|tell me|give me)\b)/i;
const courtesy = /^(?:好的?|嗯+|是的|谢谢|收到|继续|明白|明白了|知道了|还有|另外|对了|再说|然后|ok(?:ay)?|sure|thanks?|got it|yes)[。！!. ]*$/i;
const reported = /^(?:(?:my|our|another|the) [\w'’-]+(?: [\w'’-]+)?|[A-Z][a-z]+) (?:says?|said|prefers?|likes?|wants?|asked|always|usually)\b/i;
const newTopic = /^(?:换个话题|下个话题|说别的|另外一件事|new topic|moving on|another subject)/i;
const scoped = /^(?:(?:我|每次)?[^，,。！？?!]{2,22}(?:的时候|时)|(?:when(?:ever)?|while|for my)\b.+)[，, ]*$/i;
const resume = /^(?:说回|回到|再说|改成|改用|换成)|(?:现在|以后)$|^(?:back to|switching to)\b/i;

export function personal(s: string) {
  return !attribution.test(s) && (lastingChoice.test(s) || personalPriority.test(s) || direct.test(s) ||
    /偏好|倾向|习惯|选用|一向|首选|优先|想要|喜欢|改用|改成|改为|换成|\b(?:prefer|default|stick to|switch to|my usual)\b/i.test(s));
}

function unsafe(s: string) {
  return !reviewable(s, 72) || productRequirement(s) || quotedVoice(s, s) || reportedSpeech(s) ||
    temporaryChoice.test(s) || attribution.test(s) || !/^(?:I|my (?:preferred|usual|default|personal))\b/i.test(s) && reported.test(s) ||
    task.test(s) || narrativeContext(s) || oneOffReminder(s);
}

// A short, direct change of mind can disown the last choice even
// without restating the object. This is a local veto on the adjacent
// evidence only. It cannot delete a saved preference or establish a new one.
function disowned(session: ConversationProfileSource, node: LocatedTurn) {
  const reply = session.turns[node.index + 1];
  const ack = reply?.role === "assistant" && acknowledgment.test(reply.text.trim());
  const next = ack ? session.turns[node.index + 2] : reply;
  if (!next || next.role !== "user") return false;
  const delay = Date.parse(next.created_at ?? "") - node.time;
  if (!(delay >= 0 && delay <= 45000)) return false;
  if (!ack && (disownedVoice(next) || regret.test(next.text.trim()))) return true;
  const end = localEnding(next);
  return !!end && withdrawalIntent(end) && standaloneWithdrawal(end) && retractsChoice(end);
}

// An explicit replacement may follow an intervening withdrawal. That
// withdrawn value stays on the device. Only the independently admissible
// heading can be quoted as scope, and the new choice must stand on its own.
function replacementHeading(session: ConversationProfileSource, left: LocatedTurn, right: LocatedTurn) {
  if (right.index !== left.index + 2 || right.time - left.time > 45000) return false;
  const end = localEnding(session.turns[left.index + 1]!);
  if (!reviewable(end, 96) || !withdrawalIntent(end) || !retractsChoice(end) || temporaryChoice.test(end)) return false;
  const name = left.row.sample.user, current = right.row.sample.user;
  return !unsafe(name) && !unsafe(current) && name.length <= 40 &&
    /(?:.{2,20}的.{1,16}$|.{2,20}(?:[，,：: ]|方面|这件事)$|^for .{3,36}$)/i.test(name) &&
    /^(?:(?:我|以后|现在|今后|都|那就|还是|接着|[，, ])*(?:改用|改成|改为|选用|换成|换用)|(?:going forward |from now on )?(?:I )?(?:switch to|use|choose)\b)/i.test(current);
}

// Adjacent fragments can jointly form a secret or instruction. Never
// publish them just because each separate line passed the input screen.
function jointExclusions(list: LocatedTurn[]) {
  const blocked = new Set<Observation>();
  for (const [i, entry] of list.entries()) {
    let combined = entry.row.sample.user, spaced = combined;
    for (let j = i + 1; j < Math.min(list.length, i + 6); j++) {
      if (list[j]!.index !== list[j - 1]!.index + 1) break;
      combined += list[j]!.row.sample.user;
      spaced += " " + list[j]!.row.sample.user;
      if (reviewable(combined, 432) && (!/[a-z]/i.test(combined) || reviewable(spaced, 438))) continue;
      for (let k = i; k <= j; k++) blocked.add(list[k]!.row);
      break;
    }
  }
  return blocked;
}

function qualify(session: ConversationProfileSource, list: LocatedTurn[],
    seen: ReadonlySet<string> | undefined, hidden: Set<Observation>) {
  if (list.length < 2 || list[0]!.row.fragment?.item && list.every(n => n.row.fragment === list[0]!.row.fragment)) return;
  const links = new Map<LocatedTurn, LocatedTurn>();
  for (let i = 1; i < list.length; i++) {
    if (replacementHeading(session, list[i - 1]!, list[i]!)) links.set(list[i]!, list[i - 1]!);
  }
  const short = list.filter(n => terse(n.row.sample.user));
  if (!links.size && (list.length < 6 || short.length < 5 || short.length < list.length * .65 ||
      list.filter(n => !/[。！.!?？]$/.test(n.row.sample.user)).length < 3)) return;
  const useful = new Set(list.filter(n => !unsafe(n.row.sample.user) && !courtesy.test(n.row.sample.user)));
  const anchors = list.filter(n => useful.has(n) && personal(n.row.sample.user));
  const start = /^(?:我的|我(?:选|用|平时|一般|通常)|每[次回]|偏好|默认|以后|改用|改成|(?:for my|my|i (?:choose|use|typically|prefer)|going forward)\b)/i;
  if (!anchors.some(({ row: { sample: { user } } }) => lastingChoice.test(user) || personalPriority.test(user) || start.test(user)) ||
      !links.size && short.filter(n => useful.has(n) && !personal(n.row.sample.user)).length < 3) return;

  const blocked = jointExclusions(list);
  const headings = new Set(links.values());
  const allowed: { node: LocatedTurn; section: number }[] = [];
  let section = 1, previous = -1, paused = false;
  for (const [i, node] of list.entries()) {
    const { row, index } = node, text = row.sample.user;
    if (!links.has(node) && previous >= 0 && index > previous + 1) {
      const gap = session.turns.slice(previous + 1, index);
      if (!gap.every(t => t.role === "assistant" && acknowledgment.test(t.text.trim()))) section++;
      if (gap.some(t => t.role === "user" && !t.text.trim())) paused = !disownedVoice(gap.at(-1)!);
    }
    previous = index;
    if (newTopic.test(text)) { section++; paused = false; hidden.add(row); continue; }
    if (!headings.has(node) && (regret.test(text) || disowned(session, node))) {
      hidden.add(row);
      section++;
      continue;
    }
    if (!useful.has(node) || blocked.has(row)) {
      hidden.add(row);
      if (!courtesy.test(text)) { section++; paused = true; }
      continue;
    }
    const next = list[i + 1];
    const heading = scoped.test(text) && next?.index === index + 1 && useful.has(next) && personal(next.row.sample.user);
    if (paused && !heading && !headings.has(node) && !direct.test(text) && !resume.test(text)) {
      hidden.add(row);
      continue;
    }
    paused = false;
    allowed.push({ node, section });
  }

  const segment: Segment = { rows: [] };
  for (const [i, { node, section }] of allowed.entries()) {
    const { row, index } = node;
    const linked = allowed.slice(Math.max(0, i - 10), i + 6).some(x => x.section === section &&
      x.node.index >= index - 10 && x.node.index <= index + 5 && personal(x.node.row.sample.user));
    if (!linked) {
      if (!row.signal || terse(row.sample.user)) hidden.add(row);
      continue;
    }
    const { chat, id, user } = row.sample;
    const scope = links.get(node)?.row;
    if (scope && !places.has(scope)) { hidden.add(row); continue; }
    places.set(row, { segment, position: index + 1, section, scope });
    segment.rows.push(row);
    row.sample = { chat, id, user };
    row.fragment = row.adopted = undefined;
    row.signal = true;
    // Preserve the old cursor when upgrading. Identical short words in
    // different positions no longer collapse into another topic.
    if (!seen?.has(row.fingerprint)) row.fingerprint = digest([
      "dense-observation/v1", row.session, node.time, index, user, row.qualifier, row.revision,
    ]);
  }
}

export function markSegments(session: ConversationProfileSource, turns: LocatedTurn[],
    seen: ReadonlySet<string> | undefined, hidden: Set<Observation>) {
  let run: LocatedTurn[] = [];
  for (const turn of turns) {
    const prior = run.at(-1);
    const invalid = !turn.time || !turn.row.sample.user || turn.row.sample.user.length > 72;
    if (invalid || prior && (turn.time < prior.time || turn.time - prior.time > 45000 || turn.time - run[0]!.time > 240000)) {
      qualify(session, run, seen, hidden);
      run = [];
    }
    if (!invalid) run.push(turn);
  }
  qualify(session, run, seen, hidden);
}

export function segmentSnippet(row: Observation) {
  const { id, chat, user } = row.sample;
  const place = places.get(row)!;
  return { id, chat, pos: place.position, part: place.section, user, basis: place.scope?.sample.id,
    activity: row.revision?.activity, limits: row.qualifier };
}
