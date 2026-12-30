/** 引用证据抽屉：标题、定位、脱敏摘要与作用域标签。 */

import { useEffect, useRef, type MouseEvent } from "react";
import type { AttachWorkspacePdf, EvidenceSummary } from "../lib/types.ts";
import { PdfButton } from "./PdfReader.tsx";

export interface EvidencePanelProps {
  owner?: boolean;
  onAttachPdf?: AttachWorkspacePdf;
  en: boolean;
  evidences: EvidenceSummary[];
  selectedId: string | null;
  onSelect: (evidenceId: string) => void;
}

function locatorText(evidence: EvidenceSummary, en: boolean): string {
  const locator = evidence.locator;
  const missing = en ? "Location unavailable" : "定位信息不可用";
  if (!locator) return missing;
  if (locator.url) return locator.url;
  const parts: string[] = [];
  if (locator.path) parts.push(locator.path);
  if (typeof locator.start_line === "number" && locator.start_line > 0) {
    const lines = locator.end_line ? `${locator.start_line}–${locator.end_line}` : String(locator.start_line);
    parts.push(en ? "L" + lines : lines + " 行");
  }
  if (locator.workspace_id) parts.push(locator.workspace_id);
  return parts.length > 0 ? parts.join(" · ") : missing;
}

function Locator({ evidence, en }: { evidence: EvidenceSummary; en: boolean }) {
  const url = evidence.locator?.url;
  if (typeof url === "string" && /^https?:\/\//i.test(url)) {
    return (
      <a className="evidence-locator" href={url} target="_blank" rel="noreferrer noopener">
        {url}
      </a>
    );
  }
  return <p className="evidence-locator">{locatorText(evidence, en)}</p>;
}

export function EvidencePanel({ evidences, selectedId, onSelect, en, owner, onAttachPdf }: EvidencePanelProps) {
  const cardRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    if (!selectedId) return;
    const card = cardRefs.current.get(selectedId);
    card?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selectedId]);

  if (evidences.length === 0) {
    return (
      <p className="drawer-empty">
        {en ? "Citations will appear here when an answer includes sources." : "回答中的引用证据会显示在这里。"}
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
            title={active ? (en ? "Deselect evidence" : "点击取消选中该证据") : (en ? "Select evidence" : "点击选中该证据")}
          >
            <div className="evidence-top">
              <h3 className="evidence-title">
                {evidence.title ?? (legacyFallback ? (en ? "Evidence ID only" : "证据摘要（旧后端仅返回 ID）") : evidence.evidence_id)}
              </h3>
            </div>
            <p className="evidence-locator">{evidence.evidence_id}</p>
            {!legacyFallback ? <Locator evidence={evidence} en={en} /> : null}
            {evidence.excerpt ? <p className="evidence-excerpt">{evidence.excerpt}</p> : null}
            {owner && evidence.locator?.workspace_id && evidence.locator.path?.toLowerCase().endsWith(".pdf") &&
              <PdfButton en={en} label={en ? "View PDF page" : "查看 PDF 原页"} onAttach={onAttachPdf}
                source={{ workspace_id: evidence.locator.workspace_id, doc_id: evidence.doc_id,
                  path: evidence.locator.path, file_name: evidence.locator.path.split(/[\\/]/).pop()!,
                  line: evidence.locator.start_line ?? undefined }}/>}
            <div className="evidence-footer">
              {evidence.source_type ? <span className="tag">{evidence.source_type}</span> : null}
              {evidence.visibility ? <span className="tag tag-jade">{evidence.visibility}</span> : null}
              {typeof evidence.score === "number" ? (
                <span className="tag tag-score" title={en ? "Relevance" : "检索相关度"}>
                  {evidence.score.toFixed(2)}
                </span>
              ) : null}
              <button
                type="button"
                className={active ? "ghost-btn evidence-selected-btn" : "ghost-btn"}
                aria-pressed={active}
                onClick={() => onSelect(evidence.evidence_id)}
              >
                {active ? (en ? "Deselect" : "取消选中") : (en ? "Select" : "定位")}
              </button>
            </div>
          </div>
        );
      })}
    </>
  );
}
