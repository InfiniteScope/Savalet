import type { GuideScene } from "../lib/handbook.ts";
import {
  BookIcon, BookmarkNoteIcon, CheckIcon, CpuIcon, FolderIcon, PlugIcon, PuzzlePluginIcon, SavaletMark,
  SendIcon, SlidersIcon, StarIcon, TerminalDocIcon, UserIcon,
} from "./icons.tsx";

// Illustration only. Names and excerpts are examples, never read from the user's library.
function PaperStack() {
  return <svg className="gs-stack" viewBox="0 0 220 158" fill="none" stroke="currentColor" strokeWidth="1.4"
    strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
    <g className="gs-print">
      <path d="m12 104 90 44 103-51M11 59l94 47 104-51M106 9v141M82 14l107 53M30 132l145-72" strokeDasharray="2 4"/>
      <path d="M15 76h12m-6-6v12m158 39h12m-6-6v12M163 18h8m-4-4v8"/>
    </g>
    <g className="gs-sheet gs-sheet-base">
      <path d="m38 96 80-40 66 33v8l-80 40-66-33Z" fill="var(--bg-surface)"/>
      <path d="m38 96 66 33 80-40-66-33Z" fill="var(--bg-panel)"/>
      <path d="M104 129v8m-54-31 22 11m4 2 7 3"/>
    </g>
    <g className="gs-sheet gs-sheet-center">
      <path d="m38 77 80-40 66 33-80 40Z" fill="var(--accent-cta-bg)" stroke="var(--accent-cta-bg)"/>
      <path d="m57 77 61-30 46 23-60 30Z" stroke="var(--accent-cta-ink)" opacity=".42"/>
    </g>
    <g className="gs-sheet gs-sheet-top">
      <path d="m38 57 80-40 66 33-80 40Z" fill="var(--bg-surface)"/>
      <path d="m52 58 53 26m38-43 20 10m-13-13 20 10" opacity=".32"/>
      <path d="m108 36-24 12v8l15 7 11-6-12-6 22-11Zm4 35 24-12v-8l-15-7-11 6 12 6-22 11Z" fill="currentColor" stroke="none"/>
      <path d="m110 50 12 6" stroke="var(--accent-cta-bg)" strokeWidth="2"/>
    </g>
    <path className="gs-thread" d="m68 71-35 18c-6 3-6 6 0 9l64 32q7 4 14 0l70-35q6-3 6-11V58q0-6 6-9l11-6"/>
    <circle className="gs-pin" cx="204" cy="43" r="3.5"/>
    <circle className="gs-pin" cx="68" cy="71" r="3.5"/>
  </svg>;
}

export function GuideIllustration({ scene, en, local }: { scene: GuideScene; en: boolean; local: boolean }) {
  const t = (zh: string, english: string) => en ? english : zh;
  const content = () => {
    switch (scene) {
      case "models":
        return <div className="gs-cover"><PaperStack/>
          <div className="gs-index">
            <span><FolderIcon/>{t("本地资料", "Local files")}</span>
            <span><UserIcon/>{t("个人偏好", "Preferences")}</span>
            <span><PlugIcon/>{t("外部 Agent", "Other agents")}</span>
          </div>
        </div>;
      case "library":
        return <div className="gs-mock">
          <div className="gs-mock-heading"><FolderIcon/>{t("项目资料", "Project files")}<span>2 / 2</span></div>
          <div className="gs-files">
            <div>{t("评审记录.md", "Review notes.md")}<CheckIcon/></div>
            <div>{t("调研报告.pdf", "Research report.pdf")}<CheckIcon/></div>
          </div>
        </div>;
      case "citations":
        return <div className="gs-mock">
          <p>{t("下一轮先测试离线检索。", "Test offline retrieval next.")} <b className="gs-source">1</b></p>
          <blockquote className="gs-excerpt">
            <strong>{t("评审记录.md", "Review notes.md")}</strong>
            {t("先验证断网时能否找到这份报告。", "Verify the report can be found offline.")}
          </blockquote>
        </div>;
      case "profile":
        return <div className="gs-mock">
          <div className="gs-mock-heading"><UserIcon/>{t("论文阅读", "Paper review")}<span>{t("已确认", "Confirmed")}</span></div>
          <div className="gs-excerpt">{t("先说实验限制，再谈可能的应用。", "Start with limitations, then cover applications.")}</div>
        </div>;
      case "interop":
        return <div className="gs-bridge">
          <div className="gs-box"><SavaletMark width={34} height={34}/><strong>Savalet</strong></div>
          <div className="gs-wire"><span>{local ? "MCP" : "Brief"}</span></div>
          <div className="gs-clients">
            <span><TerminalDocIcon/>OpenCode</span><span><CpuIcon/>Codex</span><span><PlugIcon/>DSH</span>
          </div>
        </div>;
      case "discovery":
        return <div className="gs-mock">
          <div className="gs-mock-heading"><BookIcon/>{t("订阅文章", "Articles")}<span><StarIcon/></span></div>
          <strong>{t("如何评估本地检索", "Evaluating local search")}</strong>
          <div className="gs-keep"><BookmarkNoteIcon/>{t("阅读笔记", "Reading notes")}<span>→</span> Markdown</div>
        </div>;
      case "plugins":
        return <div className="gs-mock gs-plugins">
          <div><BookmarkNoteIcon/>{t("本地笔记", "Local notes")}<span className="gs-switch gs-switch-on"/></div>
          <div><PuzzlePluginIcon/>{t("文档研读", "Document review")}<span className="gs-switch"/></div>
        </div>;
      case "desktop":
        return <div className="gs-satellite">
          <div className="gs-bubble"><SavaletMark width={28} height={28}/></div>
          <div className="gs-mock">
            <div className="gs-mock-heading">{t("快速提问", "Quick question")}<span><SlidersIcon/></span></div>
            <div className="gs-question">{t("上次评审说了什么？", "What did we decide?")}<SendIcon/></div>
          </div>
        </div>;
    }
  };
  return <div className="gs-scene" aria-hidden="true">
    {scene !== "models" && <span className="gs-sample">{t("示例", "Example")}</span>}
    {content()}
  </div>;
}
