/**
 * 安全 Markdown 渲染组件。
 *
 * 解析器只产出语法树，React 仅用文本节点渲染内容；本项目从不使用
 * `dangerouslySetInnerHTML` / `innerHTML`，因此模型输出里的 HTML 只会显示为文字。
 */

import { useState } from "react";
import type { ReactNode } from "react";
import { parseMarkdown } from "../lib/markdown.ts";
import type { InlineToken, MarkdownBlock } from "../lib/markdown.ts";

export interface MarkdownProps {
  source: string;
  onCitation?: (evidenceId: string) => void;
  onCitationHover?: (evidenceId: string | null) => void;
  selectedEvidenceId?: string | null;
}

function renderText(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split("\n");
  const nodes: ReactNode[] = [];
  parts.forEach((part, index) => {
    if (index > 0) nodes.push(<br key={`${keyPrefix}-br-${index}`} />);
    if (part.length > 0) nodes.push(part);
  });
  return nodes;
}

function shortEvidenceLabel(evidenceId: string): string {
  const bare = evidenceId.replace(/^ev_/, "");
  return bare.length > 10 ? `${bare.slice(0, 6)}…${bare.slice(-3)}` : bare;
}

function Inline({
  tokens,
  keyPrefix,
  onCitation,
  onCitationHover,
  selectedEvidenceId,
}: {
  tokens: InlineToken[];
  keyPrefix: string;
  onCitation?: (evidenceId: string) => void;
  onCitationHover?: (evidenceId: string | null) => void;
  selectedEvidenceId?: string | null;
}): ReactNode {
  return (
    <>
      {tokens.map((token, index) => {
        const key = `${keyPrefix}-${index}`;
        switch (token.kind) {
          case "text":
            return <span key={key}>{renderText(token.text, key)}</span>;
          case "code":
            return (
              <code key={key} className="md-inline-code">
                {token.text}
              </code>
            );
          case "strong":
            return (
              <strong key={key}>
                <Inline
                  tokens={token.tokens}
                  keyPrefix={key}
                  onCitation={onCitation}
                  onCitationHover={onCitationHover}
                  selectedEvidenceId={selectedEvidenceId}
                />
              </strong>
            );
          case "em":
            return (
              <em key={key}>
                <Inline
                  tokens={token.tokens}
                  keyPrefix={key}
                  onCitation={onCitation}
                  onCitationHover={onCitationHover}
                  selectedEvidenceId={selectedEvidenceId}
                />
              </em>
            );
          case "link":
            return (
              <a key={key} className="md-link" href={token.href} target="_blank" rel="noreferrer noopener">
                {token.text}
              </a>
            );
          case "citation": {
            const active = selectedEvidenceId === token.evidenceId;
            return (
              <button
                key={key}
                type="button"
                className={active ? "citation-chip citation-chip-active" : "citation-chip"}
                title={`查看证据 ${token.evidenceId}`}
                aria-label={`查看证据 ${token.evidenceId}`}
                onClick={() => onCitation?.(token.evidenceId)}
                onMouseEnter={() => onCitationHover?.(token.evidenceId)}
                onMouseLeave={() => onCitationHover?.(null)}
              >
                <span aria-hidden="true" className="citation-mark">
                  ⟡
                </span>
                {shortEvidenceLabel(token.evidenceId)}
              </button>
            );
          }
          default:
            return null;
        }
      })}
    </>
  );
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  return (
    <figure className="code-block">
      <figcaption className="code-head">
        <span className="code-lang">{lang.length > 0 ? lang : "text"}</span>
        <button type="button" className="copy-btn" onClick={copy}>
          {copied ? "已复制" : "复制"}
        </button>
      </figcaption>
      <pre className="code-body">
        <code>{code}</code>
      </pre>
    </figure>
  );
}

function renderBlock(
  block: MarkdownBlock,
  index: number,
  props: MarkdownProps,
): ReactNode {
  const key = `block-${index}`;
  const inlineProps = {
    keyPrefix: key,
    onCitation: props.onCitation,
    onCitationHover: props.onCitationHover,
    selectedEvidenceId: props.selectedEvidenceId,
  };

  switch (block.kind) {
    case "heading": {
      const Tag = `h${Math.min(6, block.level + 2)}` as "h3" | "h4" | "h5" | "h6";
      return (
        <Tag key={key} className={`md-heading md-heading-${block.level}`}>
          <Inline tokens={block.tokens} {...inlineProps} />
        </Tag>
      );
    }
    case "paragraph":
      return (
        <p key={key} className="md-paragraph">
          <Inline tokens={block.tokens} {...inlineProps} />
        </p>
      );
    case "code":
      return <CodeBlock key={key} lang={block.lang} code={block.code} />;
    case "list": {
      const items = block.items.map((tokens, itemIndex) => (
        <li key={`${key}-item-${itemIndex}`}>
          <Inline {...inlineProps} tokens={tokens} keyPrefix={`${key}-item-${itemIndex}`} />
        </li>
      ));
      return block.ordered ? (
        <ol key={key} className="md-list md-list-ordered">
          {items}
        </ol>
      ) : (
        <ul key={key} className="md-list md-list-unordered">
          {items}
        </ul>
      );
    }
    case "quote":
      return (
        <blockquote key={key} className="md-quote">
          <Inline tokens={block.tokens} {...inlineProps} />
        </blockquote>
      );
    case "divider":
      return <hr key={key} className="md-divider" />;
    default:
      return null;
  }
}

export function Markdown(props: MarkdownProps) {
  const source = typeof props.source === "string" ? props.source : "";
  if (source.trim().length === 0) return null;
  const blocks = parseMarkdown(source);
  return <div className="md-body">{blocks.map((block, index) => renderBlock(block, index, props))}</div>;
}
