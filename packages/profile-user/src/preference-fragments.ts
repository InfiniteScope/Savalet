import type { ConversationProfileTurn as Turn } from "./index.ts";

// No wording is supplied here. The containing statement still needs an
// independent check of ownership, duration, scope and method.
const link = /^(?:再|然后|最后|接着|随后|而不|不要|而非|但不|但只|但仅|才|这样我|(?:and )?(?:then|next|finally|before|after|when|whenever|while|but only|rather than|instead of|so I)\b)/i;
const sentence = /[。！？!?；;]|\.(?=\s|$)/;
const heading = /^(?:(?:我|每次|以后)?[^，,。]{2,30}?(?:的时候|(?<!平|临|小)时)|(?:when(?:ever)?|while|for|before|after)\b)/i;
const assignment = /^(?:再|然后|接着|and then )?(?:请你?|给我|帮我|麻烦|顺便|另外|另一个|聊(?:聊|个|一个)|[写做讲](?:一下|点|一篇|一份)|(?:please|could you|can you|help me|write|draft|show me)\b)/i;
export function fragmentText(parts: string[]) {
  return parts.map(p => p.trim().replace(/[。.!！]+$/, "")).join(parts.some(p => /\p{Script=Han}/u.test(p)) ? "" : " ");
}

export function continuesFragments(parts: string[]) {
  if (parts.length < 2 || parts.some(s => !s.trim() || /[?？]/.test(s))) return false;
  const text = fragmentText(parts);
  if (/^我.{2,}/.test(parts[0]!) && !heading.test(parts[0]!) && /^我/.test(parts[1]!)) return false;
  if (assignment.test(parts[1]!) && !/^(?:我)?(?:以后|今后|每次)|\b(?:always|from now on)\b/i.test(parts[0]!)) return false;
  if (sentence.test(text) || (text.match(/的时候|(?<!平|临|小)时(?=[，,我]|习惯|喜欢|会|都|先)|\b(?:when(?:ever)?|while)\b/gi)?.length ?? 0) > 1) return false;
  const open = /(?:的时候|时|前|后|每次|习惯|偏好|偏爱|喜欢|通常|总是|我|一律|默认|先|再|用|选|按|[，,]|\b(?:I|for|prefer|usually|always|first|then|with|to))$/i;
  const head = /^(?:我(?:一般|通常|习惯|喜欢|更喜欢|偏爱|就|先|得)|每次|都会|习惯|喜欢|通常|更|先|I\b)/i;
  const framed = /^(?:我|以后|今后|每次|平时|(?:when(?:ever)?|while|for|before|after|I|my)\b)|(?:的时候|时)[，, ]*我/i.test(text) ||
    /^我/.test(parts[1]!.trim());
  return parts.slice(1).every((part, i) => {
    const prior = parts[i]!.trim(), next = part.trim();
    if (i && /^我/.test(next) && heading.test(parts[0]!) && !open.test(prior)) return false;
    if (link.test(next)) return true;
    if (sentence.test(prior) || /^(?:另|还有|顺便|帮我|麻烦|(?:also|another|separately|meanwhile|please help)\b)/i.test(next)) return false;
    // Some boundaries split the object of a verb or the name of the
    // activity. A closed statement requires an explicit continuation.
    if (open.test(prior) || !i && head.test(next)) return true;
    return framed && !/^(?:我(?:要|想)|(?:I want|can you|I need)\b)/i.test(next);
  });
}

// A parser may match an incomplete "I prefer" or "习惯先看". A new
// object can finish it. A complete method can only gain a linked step.
export function closesMethod(method: string, next?: string) {
  if (next && link.test(next.trim())) return false;
  const verb = method.replace(/^(?:我|每次|都会|会|都|总|先|一向|偏爱|习惯|喜欢|通常|一般|总是|常常|偏好|更|优先|时|要)+/, "")
    .replace(/^I (?:(?:normally|always|usually|prefer|like|to|first|only) )*/i, "").trim();
  if (!verb || /^(?:I )?(?:prefer|like|usually|always|only)$/i.test(verb) ||
      /(?:[，,]|然后|接着|再|先|按照|\b(?:to|by|with|the|a|an|then|and|for|before|after))$/i.test(verb)) return false;
  return !next || (/\p{Script=Han}/u.test(verb) ? verb.length > 1 : verb.includes(" "));
}

// One session at a time, before filtering rows. Even an empty placeholder
// is a boundary. Session timestamps cannot establish turn adjacency.
export function fragmentRuns(turns: readonly Turn[], end = turns.length) {
  const groups = new Map<Turn, Turn[]>();
  let run: Turn[] = [];
  let start = 0, previous = 0;
  function close() {
    if (run.length >= 2 && run.length <= 6 && previous - start <= 45000) {
      for (const part of run) groups.set(part, run);
    }
    run = [];
  }
  for (let i = 0; i < end && i < turns.length; i++) {
    const part = turns[i]!;
    const time = Date.parse(part.created_at ?? "");
    if (part.role !== "user" || !Number.isFinite(time) || !part.text.trim() || part.text.length > 96) {
      close();
      continue;
    }
    if (run.length && (time < previous || time - previous > 15000)) close();
    if (run.length && /[。！.!?？;；]$/.test(run.at(-1)!.text.trim()) && !link.test(part.text.trim())) close();
    if (run.length > 1 && (heading.test(part.text.trim()) && !/^(?:before|after)\b/i.test(part.text) && heading.test(run[0]!.text.trim()) ||
        assignment.test(part.text.trim()) && !/^(?:我|以后|每次|今后|I|For)$/i.test(run.at(-1)!.text.trim()))) close();
    if (/[?？]/.test(part.text) || /^(?:谢谢|另一个问题|thanks|thank you)[。！!. ]*$/i.test(part.text.trim())) { close(); continue; }
    if (!run.length) start = time;
    run.push(part);
    previous = time;
  }
  close();
  return groups;
}
