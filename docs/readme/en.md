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
<p align="center"><strong>A local-first personal knowledge base for sharing documents and preferences with AI agents.</strong><br>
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

## Key features

- **Document search and Q&A.** Index Markdown, PDF, and Office files in their existing folders. Limit a question to one workspace and open citations to check the original passages.
- **Preferences.** Record preferences yourself or review suggestions drawn from conversations. Reading an external agent’s local chat history requires separate permission for each client. Suggestions take effect after you approve them.
- **[Agent integrations](../agent-connections.md).** Connect clients such as Codex and OpenCode over MCP or the CLI. Grant access to preferences or library search, or export a Markdown brief for a single task.
- **[Discovery and translation](../discovery.md).** Browse arXiv, Hacker News, and technical blogs. Translate titles and abstracts into Simplified Chinese with a local language pack or a configured model. Save articles as notes with source links.
- **Desktop tools.** Ask questions in Chat and preview file changes in Work. Install, disable, or remove the floating window and terminal plugins independently.
- **[Standalone core](../core.md).** For search, preference queries, and briefs, run just the Rust service `savaletd`. The workbench can start on demand and shut down when idle.

**Where your data goes.** The index, profile, and chat history stay on your device. If you use a cloud model or a remote document parser, the provider receives the content it needs to process. External agents handle search results according to their own settings. File writes require access to the destination folder and, by default, your confirmation each time.

[![Savalet on Windows showing a sample answer alongside the passage it cites](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

## Installation and quick start

Download the installer for your computer from [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases). Verify the file against `SHA256SUMS` from the same release. The app supports English and Simplified Chinese. If it opens in Chinese, choose **设置 → 外观与语言 → English**. The website and most linked guides are in Chinese.

| Platform | Architecture | Installation |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | Run the EXE. Supports [in-app updates](../windows-release.md). |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon, Intel | Open the DMG and drag Savalet to Applications. [Beta signing notes](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64, ARM64 | Open the DEB with your system’s software installer. |

<details>
<summary>Install and connect Savalet using an existing agent (expand to copy the prompt)</summary>

```text
Install Savalet from https://github.com/InfiniteScope/Savalet or use the existing installation. Keep my settings, connect Savalet to the client you're running in and verify the connection. Ask me before accessing private files or credentials.
```

Back up your client configuration and merge only the Savalet entries. Restart the client and check its MCP tool list to verify the connection without opening private files. For manual setup, see **Settings → Interop**.

</details>

1. In **[Settings → Setup assistant](../setup-assistant.md)**, choose whether to use an API or run a model locally. If you have an API key, just test and enable one chat model to get started. You can add embeddings and reranking later.
2. In **Knowledge**, select **Add Folder** and wait for indexing to finish. Removing the folder from the library leaves the files on disk.
3. Select **Use** next to the folder, ask a question about its contents, and open a citation to check the source. You can also [connect your usual agent](../../skills/savalet-context/SKILL.md).

## Example · Preparing a technical talk

Suppose you have 15 minutes at a meetup to answer one question. **Does an agent understand you better if it remembers more?**

1. **Find sources.** Use Discover to find papers on agent memory and save relevant notes to your library. To follow along, save the [sample reading notes](https://savalet.infinitescope.site/#library) as a Markdown file in an indexed folder.
2. **Check the numbers.** Ask Savalet “How accurate was GPT-4o on LongMemEval with the full history compared with just the relevant conversations?” Open the cited note and compare it with [Figure 3(b) in the paper](https://arxiv.org/html/2410.10813v2#S3.F3).
3. **Draft the talk.** Connect Codex in **Settings → Interop** and give it access to the notes and your approved preferences. If you like to open with a practical question, Codex can use that approach to introduce the two results.
4. **Make the slides.** Save the final script in the library. A presentation agent with access to the same material can use the script and your preference for one idea per slide.

If moving the chart to the opening makes the talk easier to follow, add “Show the results before explaining them in technical talks” to **Profile**. Other authorized agents can use that preference next time.

[Follow the example from research to rehearsal](https://savalet.infinitescope.site/#scenes)

| [Review your profile and preferences](https://savalet.infinitescope.site/#memory) | [Preview a brief before sharing it](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![Profile in dark mode](../../apps/site/public/media/profile-dark.webp) | ![A brief containing only active preferences](../../apps/site/public/media/agent.webp) |

## Run from source

Use Node.js 24, pnpm, and Rust 1.89 or later. Run these commands from the repository root, then open the URL in the startup log.

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

For the [desktop app](../desktop-platforms.md), replace the last command with `pnpm --filter @savalet/app-desktop dev`. If you mostly use other agents, see [Standalone core and on-demand startup](../core.md).

With the local workbench running, use [Work in the terminal](../cli.md) to approve individual changes and resume tasks with `savalet tui`. Trusted programs can use `savalet run` for read-only tasks. Each [external consultation](../agent-bridge.md) needs your approval in the original terminal.

[Configuration and deployment](../usage-and-deploy.md) · [Retrieval benchmarks](../../eval/README.md) · [Contributing](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [Third-party notices](../../THIRD_PARTY_NOTICES.md) · By [InfiniteScope](https://github.com/InfiniteScope) · [Blog](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
