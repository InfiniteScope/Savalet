import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { guideTopics, type GuideEnvironment, type GuideTarget } from "../lib/handbook.ts";
import { ArrowOutIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, SavaletMark } from "./icons.tsx";
import { GuideIllustration } from "./GuideScene.tsx";
import "./GettingStarted.css";

export interface GettingStartedProps extends GuideEnvironment {
  onDismiss: () => void;
  onNavigate: (target: GuideTarget) => void;
}

export function GettingStarted({ language, local, desktop, onDismiss, onNavigate }: GettingStartedProps) {
  const en = language === "en";
  const chapters = useMemo(() => guideTopics({ language, local, desktop }), [language, local, desktop]);
  const [current, setCurrent] = useState(0);
  const index = Math.min(current, chapters.length - 1);
  const chapter = chapters[index];
  const dialog = useRef<HTMLDialogElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);
  const name = useId();
  const last = index === chapters.length - 1;

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (!node.open) node.showModal();
    tabs.current[0]?.focus({ preventScroll: true });
    return () => { if (node.open) node.close(); };
  }, []);

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const reveal = () => node.querySelector(".gs-steps [aria-selected=true]")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    const observer = new ResizeObserver(reveal);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    panel.current?.scrollTo({ top: 0 });
    tabs.current[index]?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (dialog.current && (!dialog.current.contains(document.activeElement) || document.activeElement?.matches(":disabled"))) {
      tabs.current[index]?.focus({ preventScroll: true });
    }
  }, [index]);

  function onKeyDown(e: KeyboardEvent<HTMLDialogElement>) {
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.metaKey || e.ctrlKey || e.altKey) {
      if (["n", "k", ",", "g"].includes(e.key.toLowerCase())) e.preventDefault();
      return;
    }
    if (e.key === "Tab") {
      const controls = Array.from(e.currentTarget.querySelectorAll("button:enabled")).filter(
        (element): element is HTMLButtonElement => element instanceof HTMLButtonElement && element.tabIndex >= 0,
      );
      if (document.activeElement === (e.shiftKey ? controls[0] : controls.at(-1))) {
        e.preventDefault();
        (e.shiftKey ? controls.at(-1) : controls[0])?.focus();
      }
      return;
    }
    const inTabs = (e.target as Element).closest(".gs-steps");
    const move: Record<string, number> = {
      ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: chapters.length - 1,
      ...(inTabs ? { ArrowUp: index - 1, ArrowDown: index + 1 } : {}),
    };
    if (!Object.hasOwn(move, e.key)) return;
    e.preventDefault();
    const next = Math.max(0, Math.min(chapters.length - 1, move[e.key]));
    setCurrent(next);
    if (inTabs) tabs.current[next]?.focus({ preventScroll: true });
  }

  return <dialog ref={dialog} lang={en ? "en" : "zh-CN"} className="gs-dialog" aria-labelledby={name}
    onCancel={event => { event.preventDefault(); onDismiss(); }} onKeyDown={onKeyDown}>
    <div className="gs-frame">
      <header>
        <SavaletMark width={24} height={24} />
        <h2 id={name}>{en ? "Getting started" : "快速上手"}</h2>
        <span className="gs-position">{index + 1} / {chapters.length}</span>
        <button className="gs-close" type="button" onClick={onDismiss} aria-label={en ? "Close" : "关闭"}>
          <CloseIcon width={18} height={18}/>
        </button>
      </header>
      <div className="gs-book">
        <div className="gs-steps" role="tablist" aria-label={en ? "Chapters" : "选择章节"}>
          {chapters.map(({ id, label }, i) => <button type="button" role="tab" key={id}
            id={name + id} aria-controls={name + "-page"} tabIndex={i === index ? 0 : -1}
            aria-selected={i === index} ref={el => { tabs.current[i] = el; }} onClick={() => setCurrent(i)}>
            <span aria-hidden="true">{String(i + 1).padStart(2, "0")}</span>{label}
          </button>)}
        </div>
        <div className="gs-page" role="tabpanel" id={name + "-page"} ref={panel}
          aria-labelledby={name + chapter.id}>
          <GuideIllustration key={chapter.id} scene={chapter.id} en={en} local={local}/>
          <div className="gs-copy">
            <div aria-live="polite" aria-atomic="true">
              <h3>{chapter.title}</h3>
              <p>{chapter.summary}</p>
            </div>
            <button type="button" className="gs-go" onClick={() => onNavigate(chapter.destination)}>
              {chapter.action}<ArrowOutIcon width={16} height={16}/>
            </button>
          </div>
        </div>
      </div>
      <footer>
        <button type="button" className="gs-skip" onClick={onDismiss}>{en ? "Skip" : "跳过"}</button>
        <button type="button" className="gs-back" disabled={!index} onClick={() => setCurrent(index - 1)}>
          <ChevronLeftIcon width={16} height={16}/>{en ? "Previous" : "上一步"}
        </button>
        <button type="button" className="gs-next" onClick={() => last ? onDismiss() : setCurrent(index + 1)}>
          {last ? (en ? "Done" : "完成") : (en ? "Next" : "下一步")}
          {!last && <ChevronRightIcon width={16} height={16}/>}
        </button>
      </footer>
    </div>
  </dialog>;
}
