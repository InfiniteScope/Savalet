// Keep technical names intact without fragmenting a sentence. A model may drop,
// merge, or reorder tokens. Accept substitutions only if every occurrence survives.
const term = /\b(?:Hugging Face|Hacker News|Stack Overflow|Visual Studio Code|Claude Code|Savalet|[A-Za-z][\w-]*[a-z][A-Z][\w-]*|[A-Za-z]+\.(?:js|ts|py|rs))\b/g;

export function protectNames(text) {
  if (/XZ/i.test(text)) return;
  const names = [];
  const masked = text.replace(term, name => "XZ" + (120 + names.push(name)));
  if (!names.length || names.length > 32) return;
  return {
    masked,
    restore(output) {
      const seen = new Set();
      let invalid = false;
      const restored = output.replace(/XZ\s*(\d+)/gi, (_, digits) => {
        const index = Number(digits) - 121;
        if (seen.has(index) || !names[index]) invalid = true;
        seen.add(index);
        return names[index] ?? "";
      });
      return invalid || seen.size !== names.length || /XZ/i.test(restored) ? null : restored;
    },
  };
}