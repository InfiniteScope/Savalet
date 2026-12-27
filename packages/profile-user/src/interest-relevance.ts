import type { UserProfileEntry } from "@savalet/contracts";
import { confirmedInterestTopics } from "./interests.ts";
import { tokenizeNormalizedText } from "./lifecycle.ts";
import { singular } from "./preference-action.ts";
import type { SemanticMatch } from "./semantic.ts";

// Fingerprinting retains weak words. Two first-person statements should
// never qualify for retrieval by sharing "my", "like" or "with".
const weak = new Set((
  "about after again all also always any anyone around because been before being best both can could did does doing down " +
  "each enjoy especially even every first get give good had has have having help here how into interested interests just " +
  "know like look looking love make many more most much need new next not now often one other our out own people please " +
  "really recommend right should some something take tell than their them then there these they think those time too " +
  "try usually very want what when where which while who why will would you your " +
  "最近 关注 兴趣 方面 领域 方向 习惯 偏好 技术 学习 研究 内容 喜欢 平时 特别 热爱 经常 主要 目前 推荐"
).split(" "));

export function topicalTerms(text: string): Set<string> {
  const result = new Set<string>();
  for (const token of tokenizeNormalizedText(text)) {
    if (token.length < 2 || weak.has(token) || /^\d+$/u.test(token)) continue;
    if (/^[a-z]/u.test(token) && token.length < 3 && !text.includes(token.toUpperCase())) continue;
    // Ignore artificial CJK pairs joined across a removed stop word.
    if (/\p{Script=Han}/u.test(token) && !text.includes(token)) continue;
    result.add(singular(token));
  }
  return result;
}

// Unlike workflow dimensions, independent interests can be completely
// unrelated. Require evidence over this owner's eligible catalog, including
// when a close alternative or no applicable topic is on file.
export function relevantInterests(
  entries: readonly UserProfileEntry[], query: string, terms: Set<string>, now: number,
  matchesTerm: (text: string, term: string) => boolean,
  matches?: ReadonlyMap<UserProfileEntry, SemanticMatch>,
): Map<UserProfileEntry, number> {
  const selected = new Map<UserProfileEntry, number>();
  const compared = new Map<Float32Array, { entry: UserProfileEntry; match: SemanticMatch; score: number }>();
  for (const entry of entries) {
    const match = matches?.get(entry);
    if (confirmedInterestTopics(entry, now).some(topic => !weak.has(topic.toLowerCase()) && matchesTerm(query, topic))) {
      selected.set(entry, 7);
    }
    if (match) {
      const score = match.interestTopic === undefined ? match.similarity : (match.similarity + match.interestTopic) / 2;
      if (!compared.has(match.vector)) compared.set(match.vector, { entry, match, score });
      continue;
    }
    const words = topicalTerms(entry.value);
    const shared = [...words].filter(t => terms.has(t));
    if (shared.length >= 2 || shared.some(t => /^[a-z]{6,}$/u.test(t) || /^[a-z]{2,}$/u.test(t) && words.size === 1)) {
      selected.set(entry, 7);
    }
  }
  if (selected.size || !compared.size) return selected;
  const [best, ...others] = [...compared.values()].sort((a, b) => b.score - a.score);
  if (!best) return selected;
  const { entry, match, score } = best;
  const runner = others[0];
  const lead = runner ? score - runner.score : 0;
  // With no measured lead, use an absolute test. With enough alternatives
  // compare to both the nearest competitor and the mean background score.
  if (!runner || match.interestTopic === undefined) {
    if (match.similarity >= 0.58 && match.margin >= 0.12 && (!runner || lead >= 0.09)) selected.set(entry, 6);
  } else {
    const average = others.reduce((sum, item) => sum + item.score, 0) / others.length;
    // A single outlier among generally high scores is weak evidence. In a
    // small catalog the runner-up is the only meaningful reference.
    if (score >= 0.36 && (others.length < 3 ? lead >= 0.11 :
        lead >= 0.07 && score >= average + 0.16)) selected.set(entry, 6);
  }
  return selected;
}
