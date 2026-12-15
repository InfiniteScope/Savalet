import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import type { highlight } from "../lib/syntax.ts";

type Branch = NonNullable<ReturnType<typeof highlight>>[number];

function paint(node: Branch, index: number): ReactNode {
  if (node.type === "text") return node.value;
  if (node.type !== "element") return null;
  const names = node.properties.className;
  return <span className={Array.isArray(names) ? names.join(" ") : undefined} key={index}>
    {node.children.map(paint)}
  </span>;
}

export function languageOf(path: string): string {
  return path.trim().split(/[./\\]/).pop()?.toLowerCase() ?? "";
}

export const SyntaxCode = memo(function SyntaxCode({ code, lang }: { code: string; lang: string }) {
  const [loaded, setLoaded] = useState<typeof highlight>();
  const lastPaint = useRef(0);
  const [painted, setPainted] = useState<{ code: string; lang: string; nodes: ReactNode }>();
  useEffect(() => {
    if (!lang || /^(text|txt|plaintext)$/i.test(lang) || code.length > 60000 || loaded) return;
    let active = true;
    void import("../lib/syntax.ts").then(module => {
      if (active) setLoaded(() => module.highlight);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [lang, loaded, code.length > 60000]);
  useEffect(() => {
    if (!loaded || !lang || code.length > 60000) return;
    // Update at most ten times per second while a long answer streams.
    const delay = Math.max(0, lastPaint.current + 100 - performance.now());
    const timer = setTimeout(() => {
      lastPaint.current = performance.now();
      const tokens = loaded(lang, code);
      if (tokens) setPainted({ code, lang, nodes: tokens.map(paint) });
    }, delay);
    return () => clearTimeout(timer);
  }, [loaded, code, lang]);
  return <code className="syntax-code" data-language={lang}>
    {painted && painted.lang === lang && code.length <= 60000 && code.startsWith(painted.code)
      ? <>{painted.nodes}{code.slice(painted.code.length)}</> : code}
  </code>;
});
