import { useState } from "react";
import { ActionMenu, type ActionItem } from "./ActionMenu.tsx";
import { MoreIcon } from "./icons.tsx";

interface Tool extends ActionItem {
  text?: string;
  active?: boolean;
  className?: string;
  fault?: boolean;
}

export function TopbarTools({ label, items }: { label: string; items: (Tool | false | undefined | null)[] }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const tools = items.filter((item): item is Tool => !!item);
  return <>
    <div className="sv-top-tools">
      {tools.map(({ label, icon, select, text, active, className, fault }) =>
        <button type="button" key={className ?? label} title={label} aria-label={label}
          aria-pressed={active}
          className={[fault ? "v2-fault-pill visible" : text ? "v2-ghost-pill" : "v2-icon-btn",
            active && "active", className].filter(Boolean).join(" ")}
          onClick={select}>
          {icon}{text && <span>{text}</span>}
        </button>)}
    </div>
    <button type="button" title={label} aria-label={label} aria-expanded={!!anchor}
      aria-haspopup="menu" className="v2-icon-btn sv-more-tools" onClick={event => setAnchor(anchor ? null : event.currentTarget)}>
      <MoreIcon width={18} height={18}/>
      {tools.some(tool => tool.fault) && <span className="v2-fault-dot" />}
    </button>
    {anchor && <ActionMenu anchor={anchor} items={tools} label={label} onClose={() => setAnchor(null)}/>}
  </>;
}
