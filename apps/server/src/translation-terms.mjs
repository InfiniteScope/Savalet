// Mask spans before translation so that names can move with the sentence.
// A title in title case is not itself a proper name. Infer unfamiliar names
// only in technical contexts, after a connector and outside ordinary prose.
const identifiers = /\b(?:Hugging Face|Hacker News|Stack Overflow|Visual Studio Code|Claude Code|Savalet|[A-Za-z][\w-]*[a-z][A-Z][\w-]*|[A-Za-z]+\.(?:js|ts|py|rs))\b/g;
const technical = /\b(?:agents?|agentic|API|AI|SDK|LLMs?|inference|runtime|compiler|simulator|GPU|CPU|databases?|datasets?|robots?|robotics|framework|deploy(?:ing)?|plugins?|3D|benchmarks?|software|platforms?|open[- ]source|code|WebAssembly|[a-z]+\.(?:js|py))\b/i;
const platform = /\b(?:using|with|via|on|under|running|installing|deploying|integrating)\s+$/i;
const proper = /\b[A-Z][a-z][A-Za-z0-9_-]*(?:[ \t]+(?:[A-Z][A-Za-z0-9_-]*|\d+(?:\.\d+)*)){0,3}\b/g;
const ordinary = /\b(?:A|An|The|Of|From|In|And|For|To|With|Without|How|Why|What|When|Building|Understanding|Learning|Training|Theory|Practice|Control|Models?|Networks?|Systems?|Data|Science|Code|Software|Performance|Analysis|Language|Research|Design|Applications?|Agents?|Tools?|Reasoning|Robotics|Prompt|Action|AI|ML)\b/;
function spans(text, terms) {
  const picks = [];
  const take = (start, source, value = source) => {
    const end = start + source.length;
    if (picks.length >= 64 || picks.some(p => p.start < end && p.end > start)) return;
    picks.push({ start, end, value });
  };
  // User entries are literal strings, longest first. Do not interpret them as regex.
  for (const [source, value] of terms) {
    for (let i = text.indexOf(source); i !== -1; i = text.indexOf(source, i + source.length)) {
      if (!/\w/.test(text[i - 1] ?? "") && !/\w/.test(text[i + source.length] ?? "")) take(i, source, value);
    }
  }
  for (const m of text.matchAll(/\bretrieval[- ]augmented generation\b/gi)) take(m.index, m[0], "检索增强生成");
  if (technical.test(text)) {
    for (const m of text.matchAll(proper)) {
      if (ordinary.test(m[0])) continue;
      const before = text.slice(0, m.index);
      const after = text.slice(m.index + m[0].length);
      const inList = /\bin\s+$/i.test(before) && /^\s+(?:and|or)\s+[A-Z]/.test(after);
      const following = picks.some(({ end }) => /^\s+(?:and|or)\s+$/i.test(before.slice(end)));
      const subject = /\bof\s+$/i.test(before) && /^\s+(?:on|in|via|with|using|under|into)\s+[A-Z]/.test(after);
      if (platform.test(before) || inList || following || subject) take(m.index, m[0]);
    }
  }
  const languages = /\b(?:Python|Rust|Swift|Kotlin|Java|Ruby|TypeScript|Scala|Lua|JavaScript|Go|Dart)\b/g;
  const languageNames = [...text.matchAll(languages)];
  if (languageNames.length > 1) {
    for (const m of languageNames) take(m.index, m[0]);
  }
  for (const m of text.matchAll(identifiers)) take(m.index, m[0]);
  return picks.sort((a, b) => a.start - b.start);
}

export function protectNames(text, terms = []) {
  const names = spans(text, terms);
  if (!names.length) return;
  // Never interpret a product ID in the input (or in a restored name) as a
  // placeholder. Alternate markers are only needed for explicit glossaries.
  const upper = text.toUpperCase();
  const prefix = (terms.length ? ["XZ", "QZ", "ZQ", "KX"] : ["XZ"]).find(p => !upper.includes(p));
  if (!prefix) return;
  const marker = new RegExp(prefix + "\\s*[-–－]?\\s*(\\d+)", "gi");
  const parts = names.map((name, i) => text.slice(i ? names[i - 1].end : 0, name.start));
  parts.push(text.slice(names.at(-1).end));
  return {
    masked: parts.map((part, i) => part + (i < names.length ? prefix + "-" + (i + 1) : "")).join(""),
    restore(output) {
      if (output.replace(marker, "").toUpperCase().includes(prefix)) return null;
      const seen = new Set();
      let invalid = false;
      const restored = output.replace(marker, (match, digits, pos) => {
        const index = Number(digits) - 1;
        if (seen.has(index) || !names[index]) invalid = true;
        seen.add(index);
        return spacedName(names[index]?.value ?? "", output[pos - 1], output[pos + match.length]);
      });
      return invalid || seen.size !== names.length ? null : restored;
    },
    // If the model loses a placeholder, retry the prose separately as a
    // last resort. Never silently replace a user's term with a guessed name.
    recover(translate) {
      const chunks = parts.filter(part => /[a-z]/i.test(part));
      const output = chunks.length ? translate(chunks) : [];
      let index = 0;
      const prose = parts.map(part => /[a-z]/i.test(part) ? polish(part, output[index++]) : part);
      return prose.map((part, i) => part + (names[i]
        ? spacedName(names[i].value, part.at(-1), prose[i + 1][0]) : "")).join("");
    },
  };
}

function spacedName(name, left = "", right = "") {
  const before = /\p{Script=Han}/u.test(left) && /^[a-z0-9]/i.test(name);
  const after = /\p{Script=Han}/u.test(right) && /[a-z0-9+#]$/i.test(name);
  return (before ? " " : "") + name + (after ? " " : "");
}

// Only normalize agent terminology in computing contexts. A real estate
// agent, a user agent string or a proxy server is not an AI assistant.
export function polish(text, output) {
  if (/\b(?:AI|llm|language model|software|analytics|coding|autonomous|intelligent|robotic)\s+agents?\b|\bagentic\b/i.test(text)) {
    output = output.replace(/(?:人工智能|AI|智能)\s*代理(?:人)?/g, "智能体")
      .replace(/(软件|分析|编程|自主|机器人)代理(?:人)?/g, "$1智能体");
    if (/\bagentic\b/i.test(text)) output = output.replace(/代理(控制|系统|工作流|框架|工具|推理)/g, "智能体$1");
  }
  return output.replace(/([\u3400-\u9fff])([,:!?])/g, (_, word, mark) => word + ({",":"，",":":"：","!":"！","?":"？"})[mark]);
}
