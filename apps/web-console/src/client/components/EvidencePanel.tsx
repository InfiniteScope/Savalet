/** 引用证据抽屉：标题、定位、脱敏摘要与作用域标签。 */

import { useEffect, useRef, type MouseEvent } from "react";
import type { EvidenceSummary } from "../lib/types.ts";

export interface EvidencePanelProps {
  evidences: EvidenceSummary[];
  selectedId: string | null;
  onSelect: (evidenceId: string) => void;
}

function locatorText(evidence: EvidenceSummary): string {
  const locator = evidence.locator;
  if (!locator) return "定位信息不可用";
  if (locator.url) return locator.url;
  const parts: string[] = [];
  if (locator.path) parts.push(locator.path);
  if (typeof locator.start_line === "number" && locator.start_line > 0) {
    parts.push(
      typeof locator.end_line === "number" && locator.end_line > 0
        ? `${locator.start_line}–${locator.end_line} 行`
        : `${locator.start_line} 行`,
    );
  }
  if (locator.workspace_id) parts.push(locator.workspace_id);
  return parts.length > 0 ? parts.join(" · ") : "定位信息不可用";
}

function Locator({ evidence }: { evidence: EvidenceSummary }) {
  const url = evidence.locator?.url;
  if (typeof url === "string" && /^https?:\/\//i.test(url)) {
    return (
      <a className="evidence-locator" href={url} target="_blank" rel="noreferrer noopener">
        {url}
      </a>
    );
  }
  return <p className="evidence-locator">{locatorText(evidence)}</p>;
}

export function EvidencePanel({ evidences, selectedId, onSelect }: EvidencePanelProps) {
  const cardRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    if (!selectedId) return;
    const card = cardRefs.current.get(selectedId);
    card?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selectedId]);

  if (evidences.length === 0) {
    return (
      <p className="drawer-empty">
        回答中的 <code className="md-inline-code">[ev_xxx]</code> 角标会在这里展开。
        <br />
        当前还没有可展示的引用证据。
      </p>
    );
  }

  return (
    <>
      {evidences.map((evidence) => {
        const active = selectedId === evidence.evidence_id;
        const legacyFallback = !evidence.title && !evidence.excerpt && !evidence.locator;
        const handleCardClick = (event: MouseEvent<HTMLDivElement>) => {
          const target = event.target as HTMLElement | null;
          if (target?.closest("a, button")) return;
          if (window.getSelection()?.toString()) return;
          onSelect(evidence.evidence_id);
        };
        return (
          <div
            key={evidence.evidence_id}
            data-evidence-id={evidence.evidence_id}
            ref={(node) => {
              if (node) cardRefs.current.set(evidence.evidence_id, node);
              else cardRefs.current.delete(evidence.evidence_id);
            }}
            className={active ? "evidence-card evidence-card-active" : "evidence-card"}
            onClick={handleCardClick}
            title={active ? "点击取消选中该证据" : "点击选中该证据"}
          >
            <div className="evidence-top">
              <h3 className="evidence-title">
                {evidence.title ?? (legacyFallback ? "证据摘要（旧后端仅返回 ID）" : evidence.evidence_id)}
              </h3>
            </div>
            <p className="evidence-locator">{evidence.evidence_id}</p>
            {!legacyFallback ? <Locator evidence={evidence} /> : null}
            {evidence.excerpt ? <p className="evidence-excerpt">{evidence.excerpt}</p> : null}
            <div className="evidence-footer">
              {evidence.source_type ? <span className="tag">{evidence.source_type}</span> : null}
              {evidence.visibility ? <span className="tag tag-jade">{evidence.visibility}</span> : null}
              {typeof evidence.score === "number" ? (
                <span className="tag tag-score" title="检索相关度">
                  {evidence.score.toFixed(2)}
                </span>
              ) : null}
              <button
                type="button"
                className={active ? "ghost-btn evidence-selected-btn" : "ghost-btn"}
                onClick={() => onSelect(evidence.evidence_id)}
              >
                {active ? "取消选中" : "定位"}
              </button>
            </div>
          </div>
        );
      })}
    </>
  );
}
