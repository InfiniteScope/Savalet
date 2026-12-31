import type { UiLanguage } from "./theme.ts";

export type GuideScene = "models" | "library" | "citations" | "profile" | "interop" | "discovery" | "plugins" | "desktop";
export type GuideTarget = "models" | "library" | "chat" | "profile" | "interop" | "discovery" | "plugins" | "setup" |
  "general" | "desktop" | "archive" | "storage" | "security" | "shortcuts" | "orchestration" | "help" | "recall" | "logs" | "atlas" | "annotations";
export interface GuideEnvironment {
  language: UiLanguage;
  local: boolean;
  desktop: boolean;
}

export interface HelpTopic {
  id: string;
  title: string;
  label: string;
  summary: string;
  action: string;
  destination: GuideTarget;
  steps: readonly string[];
  tags: string;
}

export interface GuideTopic extends HelpTopic {
  id: GuideScene;
}

// Shared by two lazy views. Only show tasks the current host can complete.
export function guideTopics({ language, local, desktop }: GuideEnvironment): GuideTopic[] {
  const t = (zh: string, en: string) => language === "en" ? en : zh;
  const chapters: GuideTopic[] = [
    {
      id: "models", label: t("开始对话", "First chat"),
      title: t("你好，我是知侍", "Welcome to Savalet"),
      summary: t("把常用资料留在电脑上，随时问我，也能让你常用的 Agent 来查。想先聊聊，接入一个对话模型就好。",
        "Keep your files on your computer. Ask me about them or connect the agents you use. To chat, start with a language model."),
      action: local ? t("一键推荐配置", "Open setup assistant") : t("配置模型", "Set up a model"),
      destination: local ? "setup" : "models",
      steps: local ? [
        t("打开「配置助手」。已有 API Key 或订阅就选「使用 API」，接入一个模型即可，不用下载本地模型。", "Open Setup assistant. Have a provider key or subscription? Choose Use an API and connect one model. No model download required."),
        t("日常问答可以选快速模型，复杂任务保留主模型。远程服务可能收到相关资料并计费。想在电脑上处理，选「在本机运行」。", "Pick a fast model for quick questions and a main model for complex tasks. Remote providers may receive excerpts and charge for use. For on-device inference, choose Run locally."),
        t("添加常用资料后，换个说法提问，点引用核对原文。向量模型和重排都可以以后再配。", "Add a folder. Ask in your own words and check the citations. Embeddings and reranking can wait."),
      ] : [
        t("打开「模型与 RAG」，选择服务商。使用云端模型时粘贴 API Key，使用本地模型时先启动服务。",
          "Open Models & RAG and pick a provider. Paste the API key for a hosted model or start your local service."),
        t("从模型目录选择可用模型，测试连接后保存并启用。目录没有列出时，填入服务商给出的模型 ID。",
          "Pick an available model, test it, then save and enable it. If it is missing, enter its exact model ID."),
        t("回到对话，先发一句简短的问题。向量和重排模型可以稍后配置。使用云端模型时，对话和选中的资料片段可能会发给服务商。",
          "Return to chat and send a short question. Embeddings and reranking are optional. A remote model may receive your messages and selected excerpts."),
      ],
      tags: "API key LLM 聊天 密钥 模型连接 添加 Ollama provider",
    },
    {
      id: "library", label: t("添加资料", "Add files"),
      title: t("先选一个常用文件夹", "Start with one folder"),
      summary: t("在右侧知识库添加一个资料目录。索引完成后，选「用于对话」，就能把提问范围限定在这里。",
        "Add a folder to the library on the right. Once indexed, use it in chat to focus on just those files."),
      action: t("打开知识库", "Open library"), destination: "library",
      steps: [
        t("在「知识库」选「添加目录」或「粘贴路径」。从一个项目或笔记文件夹开始，不能挂载整盘或用户主目录。",
          "Choose Add folder or paste a path in Library. Start with a project or notes folder. Drive roots and home directories are excluded."),
        t("需要长期检索就选择加入知识库。仅作工作目录适合临时任务，不会加入日常检索范围。",
          "Include it in the library for regular search. A work-only folder is for temporary tasks and stays out of general search."),
        t("打开目录查看索引进度。在对话框下方切换范围，选「全部知识库」即可恢复。分组只影响排列。",
          "Open the folder to check indexing. Change the scope under the composer or return to All libraries. Groups only organize the list."),
        ...(local ? [
          t("悬停在文件或目录上查看路径。右键或按 Shift + F10 可复制路径、移出文件或移除目录。原件保留在磁盘上。",
            "Hover over a file or folder to see its path. Right-click or press Shift + F10 to copy the path or remove it from the library. Originals stay on disk."),
          t("移出的文件会在扫描时跳过。在文件列表的状态筛选中选择「已移出」，点击文件即可恢复。多目录知识库可在「目录与权限」中单独移除来源。",
            "Scans skip removed files. Filter by Removed and click a file to restore it. Use Folders & access to disconnect just one folder."),
        ] : []),
      ], tags: "工作区 文件 分区 导入 挂载 索引 路径 目录与权限 分组 搜索 scope workspace directory import",
    },
    {
      id: "citations", label: t("核对原文", "Sources"),
      title: t("这句话出自哪里？", "Where did that come from?"),
      summary: t("试着问「上次评审定了什么？请标出出处。」点击回答里的引用角标，右侧会显示对应段落。",
        "Try “What did we decide at the review? Cite the source.” Follow a citation to the passage on the right."),
      action: t("回到对话", "Go to chat"), destination: "chat",
      steps: [
        t("选好资料范围，在 Chat 中问一个具体问题。需要严格依据原文时，打开「仅知识库」。",
          "Pick a scope and ask a specific question in Chat. Turn on library-only answers when the reply needs evidence."),
        t("点击正文中的引用角标，右侧「证据」会定位原文。再点同一角标取消，悬停不会改变阅读位置。",
          "Click a citation to locate the original passage in Evidence. Click it again to clear the selection. Hovering will not move your reading position."),
        t("在文档预览里看上下文。对照多条引用时，打开顶栏的证据辅助线。小窗口可在「更多工具」中找到。",
          "Read the surrounding text in the document preview. Turn on citation guides in the toolbar or under More tools."),
      ], tags: "证据 引用 辅助线 角标 来源 原文 仅知识库 citations grounding source",
    },
    {
      id: "profile", label: t("个人偏好", "Profile"),
      title: t("哪些习惯值得记住？", "What should I remember?"),
      summary: t("有些习惯只在特定场合适用。Savalet 会从近期对话和知识库里找出反复出现的主题，建议你把相关偏好放在同一个场景里。",
        "Some habits only apply to certain tasks. Savalet looks for recurring topics in chats and your library and suggests grouping related preferences into scenarios."),
      action: t("查看用户画像", "Review preferences"), destination: "profile",
      steps: [
        t("在「用户画像」查看场景建议。可以直接采纳、调整名字后采纳，或忽略。想马上整理一遍，点「更新画像」。",
          "In Profile, accept, edit or dismiss suggested scenarios. Choose Update profile to review your recent activity now."),
        t("采纳场景只会归类匹配的待审偏好。到「待审建议」核对依据后，逐条决定是否使用。外部 Agent 提交的偏好也需要你审核。",
          "Accepting a scenario groups matching suggestions for review. Check each preference in Review before approving it, including those from connected agents."),
        t("也可以点「添加偏好」，写下什么时候该怎么做，选好「生效场景」再点「保存并生效」。在「管理场景」里可以改名、补关键词。",
          "You can also choose Add preference. Describe when it applies and what helps, select a scenario under Applies to, then choose Save and apply. Edit names and keywords under Scenarios."),
        t("配置本机向量模型后，在「设置」搜索「语义匹配偏好」。开启后即使换了说法也能匹配场景。关闭或模型不可用时，仍会按场景名和关键词匹配。",
          "With a local embedding model, enable semantic preference matching in Settings to recognize different wording. If turned off or unavailable, scenario names and keywords still work."),
        t("过时的规则可以编辑或删除。接入其他 Agent 前，先预览会交给它的简报。",
          "Edit or delete outdated rules. Preview the brief before sharing it with another agent."),
      ], tags: "记忆 学习 画像 习惯 偏好 手写 添加偏好 生效场景 场景建议 语义匹配 纠正 草稿 profile memory review add preference scope scenario semantic embedding",
    },
    {
      id: "interop", label: t("跨端接入", "Agents"),
      title: t("让常用的 Agent 也能查", "Bring context to other agents"),
      summary: local ? t("在「跨端接入」选择客户端，决定共享偏好还是同时接入知识库。先看配置变更，再决定是否接入。",
        "Pick a client and choose preferences only or library access too. Preview the changes before connecting.")
        : t("在「跨端接入」中选取本次任务需要的偏好和资料，预览后复制给另一个 Agent。",
          "Prepare a brief with the preferences and references needed for the task. Preview it before sharing."),
      action: t("打开跨端接入", "Connect an agent"), destination: "interop",
      steps: local ? [
        t("打开「跨端接入 → 本机接入」，选择信任的客户端。未检测到时可展开其他客户端，或复制接入提示词交给 Agent。Marvis 支持导入技能或手动配置 MCP。",
          "Open Interop → Local clients and pick a trusted client. Expand the list if it is missing, or copy the setup prompt to your agent. For Marvis, import the skill or configure MCP manually."),
        t("选择「只读偏好」或「知识库与工具」。想让 Agent 提交待审建议，选「偏好建议」。先预览配置，再确认接入。",
          "Choose Read-only preferences, Library & tools or Preference suggestions. Preview the changes and confirm."),
        t("展开「从本机 Agent 对话学习偏好」，逐个开启客户端。默认只整理新消息。「近 7 天」会自动保存，只影响之后开启的客户端。已开启的可单独选「补读近 7 天」。若 Codex 只读到部分记录，可展开「检查长对话」。点「查看待审建议」核对结果。",
          "Enable learning for each client. By default, only new messages are processed. The 7-day default autosaves and applies to future grants. For an existing client, choose Read the last 7 days. For partial Codex results, open Check longer conversations. Select Review suggestions to check drafts."),
        t("本机记录按客户端选模式。默认「仅本机」不调用大模型。「轻量」用模型归纳偏好，在本机匹配。「智能」遇到不确定的匹配时才让模型复核。「严谨」每次在本机命中后都复核。旧授权只归纳历史，重新选模式后才会改变。",
          "Choose a mode per client. Local, the default, uses no LLM. Light uses a model to extract preferences and matches locally. Smart also reviews uncertain matches. Strict reviews each local match. Legacy grants stay limited to history until you select a new mode."),
        t("复核时，模型会收到你在 Savalet 或连接本服务的客户端提出的当前问题（经筛选）及该来源至多 3 条已确认偏好。独立 stdio 只在本机匹配。优先使用「后台任务」里的「偏好归纳」模型，未指定时跟随默认或智能路由的「简单问答」模型。服务可能收费。更换模型或地址后暂停发送，切回「仅本机」或关闭来源可停止后续发送。",
          "Review sends your screened question from Savalet or a connected client and up to 3 approved preferences from that source. Standalone stdio matches locally. Set a preference model under Background tasks or use the default or smart routing’s simple questions model. Charges may apply. Model or endpoint changes pause sending. Choose Local or disable the source to stop future sends."),
        t("重启客户端并新建对话，问「按我的习惯总结上次评审」。检查工具调用是否有 Savalet。远程模型可能收到查询结果。",
          "Restart the client and ask in a new chat, “Summarize the last review in my usual style.” Check for a Savalet tool call. Remote models may receive the results."),
      ] : [
        t("选择「导出简报」，限定范围和任务。", "Open Export brief and choose the scope and task."),
        t("预览内容，去掉无需分享的资料。", "Review the contents and exclude unnecessary material."),
        t("复制或下载简报，交给受信任的客户端。资料变化时重新导出。", "Copy or download it for a trusted client. Export again after changes."),
      ], tags: "Agent MCP CLI skill OpenCode Codex Claude Code DSH WorkBuddy CodeBuddy Qoder ZCode Marvis Kiro Copilot 简报 扫描 跨端 一键接入 外部 本机记录 轻量 智能 严谨 深度 history light smart strict deep",
    },
  ];

  if (local) chapters.push({
    id: "discovery", label: t("发现", "Discover"),
    title: t("从一个兴趣开始追踪", "Follow a topic you care about"),
    summary: t("在「发现」选择想读的来源。想留住一篇文章，可以编辑摘要，连同来源一起存进知识库。",
      "Pick your own sources in Discover. Edit a summary and keep it in your library with a link to the source."),
    action: t("浏览发现", "Open Discover"), destination: "discovery",
    steps: [
      t("先启用想看的来源，再按需添加主题。主题可以留空。刷新后可以搜索作者或关键词。",
        "Enable the sources you want to read. Topics are optional. Refresh and search by author or keyword."),
      t("选中一篇文章。按 O 打开原文，S 收藏，T 翻译。首次离线翻译需要本机有可用语言包。",
        "Select an article. Press O for the original, S to save or T to translate. Offline translation needs a local language pack."),
      t("入库时检查标题、正文和来源，选择可写且参与索引的私人工作区及文件名，再确认保存。博客的模型总结会调用当前模型。",
        "Review the title, text and source. Pick a private, writable, indexed workspace and filename, then confirm. Summarizing a blog uses your model."),
    ], tags: "arXiv hacker news HN RSS 博客 订阅 论文 收藏 离线翻译 语言包 摘要 入库 feed papers translation",
  });
  chapters.push({
    id: "plugins", label: t("插件", "Plugins"),
    title: t("用到什么，再打开什么", "Choose the tools you need"),
    summary: desktop
      ? t("想让知侍写笔记、打开终端或留在桌面上？在官方插件里查看权限，按需开启或卸载。",
          "Take notes, open a terminal or keep a small window on your desktop. Check the permissions before enabling a plugin.")
      : t("在「官方插件」查看每项工具能访问什么。需要写入时，先启用对应插件，再选择允许写入的目录。",
          "Review what each plugin can access. To write a note, enable the right plugin and choose a writable folder."),
    action: t("管理插件", "Manage plugins"), destination: "plugins",
    steps: [
      t("展开插件看权限和示例。写笔记需要「本地笔记」，启用它不会自动授予文件夹写入权限。",
        "Expand a plugin to see permissions and examples. Enabling Local Notes alone does not give it write access."),
      t("从示例填入 Work，确认任务和工作区后再发送。停用已运行的插件前，先保存进行中的工作。",
        "Insert an example into Work and review the task and workspace before sending. Save any active work before disabling a plugin."),
      t("不常用的插件可以停用或卸载。需要时在同一页面装回，再选择是否启用。",
        "Disable or uninstall unused plugins. Reinstall them on the same page, then choose whether to enable them."),
      ...(local ? [t("在「我的插件」导入目录或扫描本机的 DSH、Pi 插件。核对技能与提示词后再授权。更新时重新选择来源。",
        "In My plugins, import a folder or scan local DSH and Pi plugins. Review skills and prompts before granting access. Choose the source again to update."),
        t("只想查询 DSH 的知识库？在 DSH 安装 examples/dsh-bridge，再从「我的插件 → 连接 DSH」配对。授权后，Work 可按需检索并将匹配片段交给当前模型。",
          "For DSH knowledge search, install examples/dsh-bridge in DSH and pair it in My plugins → Connect DSH. Once authorized, Work may send matching excerpts to the current model."),
        t("单文件工具需先隔离检测，逐项勾选后授权。打开已启用的插件可试运行，或复制 /plugin 指令到 Work。",
          "Check single-file tools in isolation and approve the tools you select. Open an enabled plugin to test it or copy its /plugin command into Work.")] : []),
    ], tags: "工具 卸载 装回 恢复 插件 work tool plugin reinstall" + (local ? " Pi DSH vendor" : ""),
  });
  if (desktop) chapters.push({
    id: "desktop", label: t("桌面与后台", "Desktop"),
    title: t("随手问一句，或放进一份资料", "Ask a question or drop in a file"),
    summary: t("在官方插件开启「桌面悬浮窗」，点胶囊就能快速提问。拖入文件会先生成可编辑的笔记预览，确认后才入库。",
      "Enable the floating window in Plugins. Click the capsule to ask a question. Drop in a file to preview and edit a note before saving."),
    action: t("查看桌面设置", "Desktop settings"), destination: "desktop",
    steps: [
      t("首次关窗可选择收起或退出。在「常规 → 桌面与后台」修改偏好。支持托盘的系统可以从菜单打开工作台或彻底退出。",
        "Choose what closing the window does in General. If your desktop has a tray, use its menu to reopen the app or quit."),
      t("在官方插件启用桌面悬浮窗，点胶囊或使用设置里显示的快捷键。快问不会写文件。按 Esc 收起，想继续可回到主窗口。",
        "Enable the companion in Plugins. Click it or use the shortcut in General. Quick chat is read-only. Press Esc to collapse it, or continue in the main window."),
      t("在小窗中，Ctrl 或 ⌘ 加 1 / 2 切换快问与随手记，加 O 选文件，加 Enter 确认笔记。选择「转为笔记」可以先编辑快问的回答。",
        "In the panel, use Ctrl or ⌘ with 1 / 2 to switch tabs, O to pick files, or Enter to save a note. Choose To notes to edit the latest reply before saving."),
      t("隐藏后，右键托盘图标，选择「显示悬浮窗」。也可在「设置 → 常规」中重新显示。随手记保存后，点击文件名旁的复制按钮可复制路径。",
        "Right-click the tray icon and choose Show companion, or use Settings → General. After saving a note, use the copy button next to its name to copy the path."),
      t("拖入或粘贴不超过 16 MiB 的文件，逐份检查正文和保存位置，再确认入库。原件不变。想保留原版式，直接添加资料目录。",
        "Drop or paste files up to 16 MiB each. Review extracted text and the destination before saving. Originals stay unchanged. Add the folder to keep the original format."),
    ], tags: "托盘 后台 胶囊 快捷键 快问 悬浮球 浮窗 速记 随手记 转为笔记 拖入 粘贴 文件 退出 tray shortcut companion drag drop paste",
  });
  return chapters;
}

export function helpTopics(env: GuideEnvironment): HelpTopic[] {
  const t = (zh: string, en: string) => env.language === "en" ? en : zh;
  const topics: HelpTopic[] = [
    ...guideTopics(env).map(topic => topic.id === "models" ? {
      ...topic, title: t("怎样接入第一个对话模型？", "How do I connect a language model?"),
    } : topic),
    ...(env.local ? [{
      id: "setup", label: t("配置助手", "Setup assistant"),
      title: t("怎样让 Savalet 充分利用这台电脑？", "How do I get the most out of Savalet?"),
      summary: t("分配模型，检查检索与后台用量", "Model routing, search and background usage"),
      destination: "setup" as const, action: t("查看配置建议", "Review setup"), tags: "满血 一键 推荐 自检 健康 费用 预算 Ollama Qwen3.5 embedding",
      steps: [
        t("有 Kimi、DeepSeek 的 API Key 或 OpenCode Go 订阅，先选「使用 API」。在「模型与 RAG」测试保存，再回助手选简单问答和复杂任务的模型。两档可以用同一个模型。", "For Kimi, DeepSeek or OpenCode Go, choose Use an API. Test and save a model in Models & RAG, then select it for quick or complex tasks, or both."),
        t("Kimi K3.2 Flash 等快速模型适合日常问题。订阅可用模型和用途以服务商为准。远程处理会发送相关资料，可能产生费用。", "Fast models like Kimi K3.2 Flash suit everyday questions. Check your subscription for supported models and uses. Remote services may receive data and charge for usage."),
        t("想在电脑上运行，选「在本机运行」。安装 Ollama 后核对推荐模型和下载量。可保留已验证的主模型。更换向量模型后，按索引提示重建需要的目录。", "For on-device inference, choose Run locally. Install Ollama and check model sizes. You can keep a verified main model. After changing embeddings, rebuild only the folders you need."),
        t("长任务用 Work，步数选自动。归纳、摘要和翻译可在「模型与 RAG」分别调整。发现页仍需自行选择翻译方式。", "Use Work with automatic steps. Adjust the three background models in Models & RAG. Choose your translation method separately in Discover."),
        t("到「跨端接入」逐个授权可信客户端，检查「用户画像」待审建议。修改归纳模型后，重新确认需要的来源。", "Authorize trusted clients individually in Interop. Review suggestions in Profile and reconfirm sources after switching the review model."),
        t("仅有关键词结果时，检查向量服务、索引和目录设置。API 方案保留原检索设置。重排可选。助手不改变冻结状态或写入权限。", "If only keyword results appear, check embeddings, index and folder settings. API setup preserves search settings. Reranking is optional. Folder freezes and write permissions are unchanged."),
      ],
    }] : []),
    {
      id: "atlas", label: t("图谱", "Graph"), title: t("哪些资料在谈同一件事？", "Which documents are related?"),
      summary: t("从文档关系返回原文", "Explore links back to sources"),
      destination: "atlas", action: t("打开图谱", "Open atlas"), tags: "关系 连接 图谱 节点 层级树 分布 graph atlas tree distribution",
      steps: [
        t("打开「图谱」并选择分区。用「星图」看关联，用「层级树」逐层找资料。想按目录看，先切到「分区结构」。",
          "Open Atlas and pick a partition. Use Map for connections or Tree to browse topics. Choose Structure for folders."),
        t("切到「分布」，按文件格式或更新月份查看。输入名称、路径或 #标签缩小范围，展开条形图即可选文档。占比按筛选后的图谱文档计算。",
          "In Distribution, group by file format or month updated. Filter by name, path or #tag and expand a bar to pick a document. Percentages refer to the filtered atlas."),
        t("点文档读原文。打开「文档大纲」，选一个章节跳到对应行。图上的连线只提示相关性，观点要看原文。",
          "Open a document and use Document outline to jump to a section. Check the text to see whether linked sources agree."),
      ],
    },
    {
      id: "annotations", label: t("知识批注", "Annotations"), title: t("怎样给一段资料留批注？", "How do I annotate a passage?"),
      summary: t("原文旁的补充与勘误", "Add context to a source"),
      destination: "annotations", action: t("管理批注", "Manage annotations"), tags: "批注 勘误 原文 过期 笔记 annotation stale",
      steps: [
        t("在文档预览中定位要说明的片段，添加你的补充或勘误。批注独立保存，保留原文。",
          "Locate the passage in the document preview. Save a note or correction separately from the original."),
        t("在「知识批注」核对草稿和依据。原文有变动时，先确认批注仍适用。",
          "Review drafts and sources in Annotations. Check that a note still applies after its document changes."),
      ],
    },
    {
      id: "work", label: "Work", title: t("怎样让知侍完成多步任务？", "How do I run a multi-step task?"),
      summary: t("工作区、计划与写入确认", "Workspace, plan and approval"),
      destination: "chat", action: t("打开对话", "Go to chat"), tags: "Chat Work 工作模式 写入 文件 权限 计划 断点 编辑 续做 approval resume",
      steps: [
        t("在输入框切到 Work，选择一个项目目录。写清要交付的内容、哪些文件能改、怎样算完成。",
          "Switch to Work and select a project folder. Describe the result, which files may change and how to check it."),
        t("只查看资料就用「严格只读」。允许修改时确认插件和目录均可写，逐条核对操作、路径和差异后再批准。",
          "Use read-only access for review. To edit, check plugin and folder permissions and review each proposed path and change."),
        t("在原对话展开「任务」。最后一项写入获批后若仍暂停，点「断点续做」核对剩余要求。文件回读只核对内容，运行验证脚本需另行确认。",
          "Expand Task in the original chat. If it stays paused after the last file approval, select Resume to check remaining requirements. File checks verify contents. Running a script needs separate approval."),
      ],
    },
    {
      id: "recall", label: t("召回测试", "Recall test"), title: t("资料已经添加，为什么搜不到？", "Why is a file missing from results?"),
      summary: t("检索范围、索引与关键词", "Scope, indexing and keywords"),
      destination: "recall", action: t("测试召回", "Test retrieval"), tags: "搜不到资料 找不到资料 没有结果 查找 检索 搜索 索引 命中 向量 模型 词法 embedding search RAG",
      steps: [
        t("看对话下方的范围是否选对，再到知识库打开目录，确认已参与索引、文件解析成功。",
          "Check the chat scope and folder settings. Make sure indexing is enabled and parsing succeeded."),
        t("在召回测试中输入文档里独特的一小段原文，核对命中的文件和片段。",
          "Run a recall test using a distinctive phrase from the file and check the returned excerpts."),
        t("更换向量模型或维度后，按设置提示重建索引。只有关键词检索时，尽量用文件中的原词。",
          "After changing embedding models or dimensions, follow the rebuild prompt. Use original terms for keyword-only search."),
      ],
    },
    {
      id: "navigation", label: t("工作台", "Workspace"), title: t("小窗口怎样切换对话和资料？", "How do I use a narrow window?"),
      summary: t("打开侧栏、调整宽度与保留草稿", "Sidebars, resizing and drafts"),
      destination: "shortcuts", action: t("查看快捷键", "View shortcuts"),
      tags: "草稿 未发送 快捷键 键盘 侧边栏 收起 展开 搜索 侧栏 更多工具 toolbar drawer shortcuts keyboard draft unsent",
      steps: [
        t("顶栏两侧的面板按钮分别打开对话列表和资料栏。窄窗口中，按 Esc 收起侧栏。顶栏放不下的操作都在「更多工具」里。",
          "Use the left and right panel buttons for chats and sources. In a narrow window, press Esc to close the sidebar and look in More tools for extra commands."),
        t("大窗口可以拖动侧栏边缘，或选中分隔线后用方向键调整宽度。双击或按回车恢复默认宽度。",
          "In wide windows, drag a divider or focus it and press an arrow key. Double-click or press Enter to reset the width."),
        t("切换对话时，未发送的内容会留在当前窗口。点标有「草稿」的对话继续编辑。刷新、退出或登出会清空草稿，重要内容请另存。",
          "Unsent messages stay in this window. Open a chat marked Draft to continue. Save important text before reloading, signing out or quitting."),
      ],
    },
    {
      id: "archive", label: t("历史对话", "History"), title: t("怎么找回归档的对话？", "Where are archived chats?"),
      summary: t("查找、归档与恢复", "Find, archive and restore"),
      destination: "archive", action: t("查看归档对话", "View archived chats"), tags: "归档 历史 会话 删除 聊天记录 archive restore",
      steps: [
        t("左侧可以按标题、消息摘要和知识库搜索。用方向键选择，回车打开，F2 改名。清空搜索词可查看完整列表。",
          "Search by title, excerpt or library. Use the arrow keys to select a chat, Enter to open it and F2 to rename. Clear the search to see the list."),
        t("归档后对话从侧栏移走。在「存储与数据」找到归档记录并恢复。删除和归档是两种操作，删除后无法从归档取回。",
          "Restore archived conversations in Storage & data. Deleted conversations are not in the archive."),
      ],
    },
    {
      id: "context", label: t("上下文压缩", "Context"), title: t("压缩会删掉之前的对话吗？", "Does compaction delete messages?"),
      summary: t("长对话与模型上下文", "Long chats and context limits"),
      destination: "orchestration", action: t("查看编排与预算", "View orchestration"), tags: "上下文 压缩 token 预算 摘要 compact budget",
      steps: [
        t("压缩会把较早的内容整理成摘要，减少下一轮发给模型的内容。保存在历史里的原对话会保留。",
          "Compaction summarizes older turns for the next model request. The saved messages remain in chat history."),
        t("长任务中，把不能丢失的限制写明。继续时可以引用关键原文或附上对应文件。",
          "Restate essential constraints for a long task. Refer to the source passage or attach the relevant file when resuming."),
      ],
    },
  ];

  if (env.local) topics.push({
    id: "backup", label: t("迁移与备份", "Migration"), title: t("换了版本，原来的数据在哪里？", "Where is my data after switching builds?"),
    summary: t("开发版、安装版和旧数据目录", "Development, installed and older data folders"),
    destination: "storage", action: t("查看数据目录", "Find my data"), tags: "迁移 备份 恢复 找不到 旧版 丢失 位置 开发版 backup migration restore",
    steps: [
      t("开发版与安装版分别保存数据。在「存储与数据」核对当前路径，先为当前数据创建备份。",
        "Development and installed builds use separate folders. Check the active location in Storage & data and create a backup first."),
      t("在「迁移旧数据」选择检测到的旧目录，或在「恢复备份」选已保存的副本。只勾选需要的内容，先核对预览。",
        "Select an older data folder under migration, or choose a saved backup under restore. Pick the sections you need and review the preview."),
      t("完成后检查历史和偏好。知识库原文件需要单独保留，如果移动过目录，请重新添加。",
        "Check history and preferences after the transfer. Keep source documents separately and reconnect folders if their paths have changed."),
    ],
  });
  if (env.desktop) topics.push({
    id: "terminal", label: t("终端", "Terminal"), title: t("怎样在指定目录启动 CLI？", "How do I start a CLI in a folder?"),
    summary: t("桌面版终端与目录切换", "Desktop terminal tabs and folders"),
    destination: "plugins", action: t("查看官方插件", "Open plugins"), tags: "终端 文件夹 路径 命令行 terminal CLI cwd shell",
    steps: [
      t("在「官方插件」开启终端，回到工作台点击「终端」。从目录选择器中定位项目，再开一个新标签。",
        "Enable Terminal in Plugins, then open it from the workbench. Pick a project folder before creating a new tab."),
      t("在终端输入本机已安装的命令。切换到对话时任务可以继续，关闭终端或退出应用会中断任务。",
        "Enter an installed command. The session continues when you switch to chat. Closing the terminal or quitting the app interrupts it."),
    ],
  });
  return topics;
}

export function matchesTopic(topic: HelpTopic, query: string): boolean {
  const text = [topic.label, topic.title, topic.summary, topic.action, topic.tags, ...topic.steps].join(" ").toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(word => text.includes(word));
}
