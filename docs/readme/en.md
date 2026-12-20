<p align="center">
  <a href="../../README.md">简体中文</a> ·
  <strong>English</strong> ·
  <a href="zh-Hant.md">繁體中文</a> ·
  <a href="ja.md">日本語</a> ·
  <a href="ko.md">한국어</a> ·
  <a href="es.md">Español</a> ·
  <a href="fr.md">Français</a> ·
  <a href="pt-BR.md">Português (Brasil)</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/brand/savalet-mark-dark.svg">
    <img src="../../assets/brand/savalet-mark-light.svg" alt="" width="76">
  </picture>
</p>
<h1 align="center">Savalet 知侍</h1>
<p align="center"><strong>Savalet keeps your notes and preferences on your computer so you can pick up where you left off, even with a different AI agent.</strong><br>
The name pairs the French words <em>savoir</em> (knowledge) and <em>valet</em> (personal attendant). In Chinese, 知侍 sounds like 知识, the word for knowledge.</p>
<p align="center">
  <a href="../../LICENSE"><img alt="Apache-2.0 license" src="../../assets/brand/badges/license.svg"></a>
  <a href="../core.md"><img alt="Rust core" src="../../assets/brand/badges/core.svg"></a>
  <a href="../../apps/desktop/README.md"><img alt="Tauri 2 desktop app" src="../../assets/brand/badges/desktop.svg"></a>
  <a href="../../skills/savalet-context/SKILL.md"><img alt="Agent access via MCP and CLI" src="../../assets/brand/badges/agents.svg"></a>
</p>
<p align="center">
  <a href="https://savalet.infinitescope.site/">Website</a> ·
  <a href="https://savalet.infinitescope.site/#beta">Download</a> ·
  <a href="https://savalet.infinitescope.site/#guide">User guide</a> ·
  <a href="https://savalet.infinitescope.site/#faq">FAQ</a> ·
  <a href="../README.md">Developer docs</a>
</p>

## I’m giving a talk next month

I’ve been invited to give a 15-minute talk at a meetup about large language models. I’ve spent the last few weeks studying how AI agents remember things. Codex and I settled on a question for the talk.

**Does an agent understand me better if it remembers more?**

Once I connected Codex to Savalet, it could search the papers and research notes I’d saved. It also knew how I like to give a talk. I start with a real problem, walk through an experiment, and explain what I think the results mean.

I used Discover to find more papers and technical blog posts. I read the English abstracts in Chinese using the offline translation pack and saved the pieces I wanted to revisit. [One experiment in LongMemEval](https://arxiv.org/html/2410.10813v2#S3.F3) surprised me. The model answered more questions correctly when it saw only the relevant conversations than when it read the entire chat history.

Codex and I drafted the talk. I followed the citations to check the numbers, then switched to the agent I use for slide decks. Through Savalet, it could read the final script and the notes I’d shared. It also knew I like one idea per slide, a big chart, and very little text.

During rehearsal, a colleague said, “Now that I’ve seen that chart, I get why you asked that question at the start.” I moved the chart up. After the talk, I confirmed a new preference in Savalet.

> When I give a technical talk, show the experimental results first. Then explain why they happened.

Next time, whichever agent I work with can start there.

[![Checking the figures in my talk against a research note in Savalet on Windows](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

*The Windows app with sample files and a demo conversation. [Follow the talk from research to rehearsal](https://savalet.infinitescope.site/#scenes).*

## One library, several ways to use it

- **Keep it lightweight.** A single Rust process can search your notes, look up preferences, and prepare briefs. In on-demand mode, the workbench starts when you need it and shuts down when idle.
- **Keep your folders.** Index Markdown, PDF, and Office files where they are. Limit searches to a workspace. Removing a folder from the library leaves the originals on disk.
- **Review what Savalet learns.** Savalet suggests preferences based on your conversations and recurring corrections. You can edit each suggestion, decide when it applies, or delete it. Suggestions from external agents start as drafts.
- **Choose what agents can access.** Connect OpenCode, Codex CLI, or another client in **Settings → Interop**. Share just your preferences or allow library searches too. For a one-off task, preview and export a Markdown brief.
- **Find new material.** Follow arXiv, Hacker News, and technical blogs in [Discover](../discovery.md). Translate English titles and abstracts into Simplified Chinese locally. Save selected articles as notes with links to their sources.
- **Choose your tools.** Ask questions in Chat and review proposed file changes in Work. Install, disable, or uninstall the floating desktop window and terminal plugins independently.

| [Review your profile and preferences](https://savalet.infinitescope.site/#memory) | [Preview a brief before sharing it](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![Profile in dark mode](../../apps/site/public/media/profile-dark.webp) | ![A brief containing only active preferences](../../apps/site/public/media/agent.webp) |

**Where your data goes.** The index, profile, and chat history stay on your device. If you use a cloud model or a remote document parser, the provider receives the content it needs to process. External agents handle search results according to their own settings. File writes require access to the destination folder and, by default, your confirmation each time.

## Install and try it

If your agent can install software on this device, copy this request into its chat.

```text
Install Savalet from https://github.com/InfiniteScope/Savalet or use the existing installation. Keep my settings, connect Savalet to the client you're running in and verify the connection. Ask me before accessing private files or credentials.
```

Download the installer for your computer from [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases). The app supports English and Simplified Chinese. If it opens in Chinese, choose **设置 → 外观与语言 → English**. The website and most linked guides are in Chinese.

| Platform | Architecture | Installation |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | Run the EXE. [In-app updates](../windows-release.md) are available for stable releases. |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon, Intel | Open the DMG and drag Savalet to Applications. [Beta signing notes](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64, ARM64 | Open the DEB with your system’s software installer. |

1. In **Settings → Models & RAG**, choose a local or hosted chat model, test the connection, and enable it. Embeddings and reranking can wait.
2. In **Knowledge** on the right, choose **Add Folder** and wait for indexing to finish. For a sample, copy the [reading notes](https://savalet.infinitescope.site/#library) into a Markdown file and add its folder.
3. Choose **Use** next to the folder. Try asking “In LongMemEval, was GPT-4o more accurate with the full chat history or with just the relevant conversations? Cite the source.” Open the citation to check the passage, or [connect your usual agent](../../skills/savalet-context/SKILL.md).

## Run from source

Use Node.js 24, pnpm, and Rust 1.89 or later. Run these commands from the repository root, then open the URL in the startup log.

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

For the [desktop app](../desktop-platforms.md), replace the last command with `pnpm --filter @savalet/app-desktop dev`. If you mostly use other agents, see [Standalone core and on-demand startup](../core.md).

[Configuration and deployment](../usage-and-deploy.md) · [Retrieval benchmarks](../../eval/README.md) · [Contributing](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [Third-party notices](../../THIRD_PARTY_NOTICES.md) · By [InfiniteScope](https://github.com/InfiniteScope) · [Blog](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
