import { promptSeeds, startingPoints, type StarterContext, type StartingPoint } from "../lib/chat-starters.ts";
import {
  ArrowOutIcon, AtlasIcon, BookmarkNoteIcon, ChevronRightIcon, CpuIcon, EditIcon, FolderIcon,
  PlugIcon, RecentClockIcon, SavaletMark, SearchIcon, SlidersIcon, WorkflowIcon,
} from "./icons.tsx";

const shortcuts = {
  folder: [FolderIcon, "添加资料目录", "预览内容，再决定是否加入知识库", "Add a folder", "Review the contents before indexing"],
  model: [CpuIcon, "接入对话模型", "使用云端服务或本机模型", "Connect a model", "Choose a provider or use a local model"],
  agents: [PlugIcon, "连接外部 Agent", "让常用的工具按需查阅资料和偏好", "Connect an agent", "Use your library and preferences in other tools"],
  discover: [BookmarkNoteIcon, "发现新资料", "选择来源，追踪感兴趣的话题", "Discover", "Pick sources and follow your interests"],
  atlas: [AtlasIcon, "浏览知识图谱", "从主题出发找相关资料", "Browse the atlas", "Follow topics to the original files"],
  select: [SlidersIcon, "选择知识库", "查看可用的目录和索引进度", "Choose a library", "Check available folders and indexing"],
  ask: [SearchIcon, "对照不同资料的观点", "填入想比较的话题", "Compare sources", "Choose a topic to compare"],
  recent: [RecentClockIcon, "回顾最近的更新", "按时间整理要点和出处", "Catch up on changes", "Review recent files with citations"],
  plan: [WorkflowIcon, "梳理一件事", "写下目标，排出先后顺序", "Make a plan", "Start with a goal, then put the steps in order"],
  attachment: [EditIcon, "读一读附件", "提炼要点，标出需要核对的细节", "Review attachments", "Find the main points and what to check"],
} as const;

const publicPrompts = [
  [RecentClockIcon, "最近更新了哪些公开文章？", "Which posts were updated recently?"],
  [AtlasIcon, "这里的文章主要讨论哪些问题？", "What topics do these articles cover?"],
  [SearchIcon, "有哪些工程实践文章值得先读？", "Which engineering posts should I read first?"],
] as const;

interface Props extends StarterContext {
  en: boolean;
  publicOnly: boolean;
  pending: boolean;
  onAction: (key: StartingPoint) => void;
  onPrompt: (text: string) => void;
}

function Folio() {
  return <svg className="sv-folio" aria-hidden="true" focusable="false" viewBox="0 0 160 112"
    fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
    <g className="sv-folio-marks">
      <path d="M6 66h6m-3-3v6m127-50h6m-3-3v6m-8 65h6m-3-3v6M27 20h6m-3-3v6"/>
      <path strokeDasharray="1 5" d="M11 80 146 9M7 31l136 71M7 20l144 76M28 7l118 62M33 99 150 37"/>
    </g>
    <path fill="var(--accent-teal-soft)" stroke="none" d="M28 76 84 47l46 24-57 30Z"/>
    {[0, 1, 2].map(index =>
      <path key={index} transform={"translate(0 " + (index * -5) + ")"}
        d="m27 69 56-29q2-1 4 0l41 22q4 2 0 4L72 95q-2 1-4 0L27 73q-4-2 0-4Z"
        fill="var(--bg-stage)"/>)}
    <path d="M36 64V32m86 26V26" strokeDasharray="2 4"/>
    <g className="sv-folio-leaf">
      <path d="M27 38 83 9q2-1 4 0l41 22q4 2 0 4L72 64q-2 1-4 0L27 42q-4-2 0-4Z"
        fill="var(--bg-stage)" strokeWidth="1.4"/>
      <path d="m31 38 48-25 41 22-50 26-39-21Z" fill="var(--accent-teal-soft)" stroke="none"/>
      <path d="m47 30 45 24M42 35l5-2m-1 4 6-3m-1 5 5-2m-1 4 6-3" strokeWidth="1.2"/>
      <g stroke="none" transform="matrix(.98 -.51 .98 .51 58 32)">
        <SavaletMark width={26} height={26}/>
      </g>
      <path strokeWidth="3" d="m100 18 11 6"/>
    </g>
    <path strokeWidth="2" d="m45 61 12 6m-12 0 12 6m38 3 14-7"/>
  </svg>;
}

export function ChatWelcome(props: Props) {
  const { en, publicOnly, onAction, onPrompt, pending, configured, hasAttachment, onlyLibrary, work } = props;
  const { actions, indexed, newLibrary, missing } = startingPoints(props);
  const title = publicOnly ? (en ? "Explore the public library" : "想了解哪些公开文章？")
    : missing ? (en ? "Choose another folder" : "请重新选择范围")
    : !configured ? newLibrary ? (en ? "Set up your workspace" : "从手边的资料开始")
      : (en ? "Where would you like to chat?" : "想在哪里提问？")
    : hasAttachment ? (en ? "The files are ready" : "附件已就绪")
    : work ? (en ? "What needs doing?" : "今天要做什么？")
    : indexed ? (en ? "Ask your library" : "在资料里找答案")
    : onlyLibrary ? (en ? "Choose your sources" : "先选一份资料")
    : (en ? "Start a conversation" : "想聊点什么？");
  const hint = publicOnly ? (en ? "Follow a citation to the original post." : "点开回答中的引用，可以回到原文。")
    : missing ? (en ? "The previous folder is no longer available." : "之前的目录已不可用，选择新范围后再发送。")
    : !configured ? (en ? "Chat here with a model, or connect the tools you already use."
      : "可以在这里提问，也可以连接常用的 Agent。")
    : onlyLibrary && !indexed && !hasAttachment ? (en ? "Library-only mode needs indexed sources." : "已开启「仅知识库」，当前范围还没有可检索的资料。")
    : hasAttachment ? (en ? "Ask a question below, or start with the draft." : "直接提问，或选一条草稿再编辑。")
    : work ? (en ? "Describe the result, then check the workspace and permissions below."
      : "写下想要的结果，发送前核对下方的目录和权限。")
    : indexed ? (en ? "Write a question or edit one of the drafts below." : "直接提问，或选一个例子填入对话框。")
    : (en ? "Ask directly or add material for context." : "可以直接提问，也可以附上文件一起读。");

  return <section className="sv-welcome">
    <div className="sv-welcome-intro">
      <div><h2>{title}</h2><p>{hint}</p></div>
      <Folio/>
    </div>
    <div className="sv-starters">
      {publicOnly ? publicPrompts.map(([Icon, zh, english]) =>
        <button key={zh} type="button" onClick={() => onPrompt(en ? english : zh)}>
          <Icon width={18} height={18}/><span>{en ? english : zh}</span><ArrowOutIcon width={16} height={16}/>
        </button>
      ) : actions.map(id => {
        const [Icon, zh, description, english, help] = shortcuts[id];
        const insert = id in promptSeeds;
        return <button key={id} type="button" data-action={id} disabled={id === "folder" && pending}
          onClick={() => insert ? onPrompt(promptSeeds[id as keyof typeof promptSeeds][en ? 1 : 0]) : onAction(id)}>
          <Icon width={18} height={18}/>
          <span>{en ? english : zh}<small>{en ? help : description}</small></span>
          {insert ? <ArrowOutIcon width={16} height={16}/> : <ChevronRightIcon width={16} height={16}/>}
        </button>;
      })}
    </div>
  </section>;
}
