import { createHash } from "node:crypto";
import type { UserProfileEntry } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";
import type { ProgrammaticCandidate } from "./knowledge-analyzer.ts";

// User-reported events are evidence, not commands. No assistant transcripts,
// filenames or inferred success signals are stored as independent memories.
export function projectStatement(text: string): boolean {
  return /(?:这个|本|该|当前)(?:项目|仓库|工作区)/.test(text);
}

export function isLesson(key: string): boolean {
  return /^(?:decision|episode)_[0-9a-f]{12}(?:_evolve_routine)?$/.test(key);
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\s，。？！、,.!?：:]/g, "");
}

export function parseLesson(raw: string): ProgrammaticCandidate | null {
  const text = raw.trim();
  if (text.length > 240 || redactText(text) !== text ||
      /[\r\n?？“”「」]|(?:这次|今天先|别记|不要记|不用记|不要保存|仅限|助手说|用户说|密码|密钥|口令|令牌|https?:|[a-z]:[\\/]|@)/i.test(text)) return null;
  const decision = /^(?:这个|本|该|当前)(?:项目|仓库|工作区)(?:的|里|中)?[，, ]*(.{2,36}?)(?:我们)?(?:决定|确定|改为|改用|选用|采用|选择|坚持|统一用|优先用)([^，,。！!]{2,100})[，,]\s*(?:因为|原因是|为了)([^。！!]{2,90})[。！!]*$/u.exec(text);
  const episode = /^(?:(?:这个|本|当前)(?:项目|仓库|工作区)(?:里|中)?[，, ]*)?(?:上次|之前|此前)(?:遇到的?|碰到的?)?(.{2,40}?)[，,]\s*(?:我们)?(?:最后|最终|后来)(?:通过|靠|用)?([^。！？!]{2,100}?)(?:就|才)?(?:解决了|搞定了|修好了|恢复正常了|成功了)[。！!]*$/u.exec(text);
  const match = decision ?? episode;
  if (!match || /[，,。！!]|不再|说过|提到/.test(match[1]!) ||
      /还没|未能|没能|没有解决|未解决|没解决|没成功|失败了|尚未|并没|建议|打算|可能|假如|如果|除非|据说|貌似|并未/.test(text)) return null;
  const subject = match[1]!.trim();
  const resolution = match[2]!.trim();
  if (normalize(subject).length < 2 || resolution.length < 2 || /^(?:这个|那个|问题|故障|事情|错误|情况)$/.test(subject)) return null;
  const digest = createHash("sha256").update(normalize(subject)).digest("hex").slice(0, 12);
  // A decision still requires a verified workspace at the write boundary.
  const value = decision
    ? text.split(/[，,]\s*(?:因为|原因是|为了)/)[0]! + "。"
    : subject + "时，曾通过" + resolution + "解决。";
  return {
    key: (decision ? "decision_" : "episode_") + digest, label: subject, scope: "global",
    category: "workflow", value, excerpt: text, confidence: 0.8, source_session_id: "dialogue_extraction",
  };
}

export function matchesLesson(entry: UserProfileEntry, query: string): boolean {
  const subject = normalize(entry.label ?? "");
  if (subject.length < 2) return false;
  const text = normalize(query);
  if (text.includes(subject)) return true;
  // Require both a named component and the reported symptom, even when separated.
  const parts = /^(.{2,28}?)(启动失败|无法启动|连接超时|写入失败|导入失败|闪退|报错|超时)$/.exec(subject);
  return !!parts && text.includes(parts[1]!) && text.includes(parts[2]!);
}
