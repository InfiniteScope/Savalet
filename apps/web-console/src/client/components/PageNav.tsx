import { useState } from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "./icons.tsx";

interface PageNavProps {
  label: string;
  page: number;
  size: number;
  total: number;
  disabled: boolean;
  onPage: (page: number) => void;
}

export function PageNav({ label, page, size, total, disabled, onPage }: PageNavProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const pages = Math.ceil(total / size);
  if (pages < 2) return null;
  const jump = (value: number) => {
    setDraft(null);
    if (disabled || !Number.isSafeInteger(value)) return;
    const next = Math.max(0, Math.min(pages - 1, value));
    if (next !== page) onPage(next);
  };
  return (
    <nav className="v2-page-nav" aria-label={label}>
      <span className="v2-page-range" aria-live="polite">
        {page * size + 1}–{Math.min((page + 1) * size, total)} / {total}
      </span>
      <button type="button" className="v2-icon-btn" aria-label="上一页" title="上一页"
        disabled={disabled || page === 0} onClick={() => jump(page - 1)}><ChevronLeftIcon/></button>
      <label className="v2-page-jump">
        <input type="text" inputMode="numeric" autoComplete="off" aria-label="页码" title="输入页码，按 Enter 跳转"
          value={draft ?? String(page + 1)} disabled={disabled} maxLength={9}
          onFocus={event => event.currentTarget.select()}
          onChange={event => setDraft(event.target.value.replace(/\D/g, ""))}
          onBlur={() => setDraft(null)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape") {
              event.preventDefault();
              setDraft(null);
              event.currentTarget.blur();
            }
            if (event.key === "Enter") {
              event.preventDefault();
              if (draft) jump(Number(draft) - 1);
              else setDraft(null);
            }
          }}/>
        <span>/ {pages}</span>
      </label>
      <button type="button" className="v2-icon-btn" aria-label="下一页" title="下一页"
        disabled={disabled || page + 1 >= pages} onClick={() => jump(page + 1)}><ChevronRightIcon/></button>
    </nav>
  );
}
