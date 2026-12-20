<p align="center">
  <a href="../../README.md">简体中文</a> ·
  <a href="en.md">English</a> ·
  <strong>繁體中文</strong> ·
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
<p align="center"><strong>Savoir（知識）與 Valet（貼身管家），合起來就是 Savalet。</strong><br>
「知侍」與「知識」諧音。它在你的電腦上整理資料和偏好，就算換了 AI 助理，也能接著做下去。</p>
<p align="center">
  <a href="../../LICENSE"><img alt="Apache-2.0 授權條款" src="../../assets/brand/badges/license.svg"></a>
  <a href="../core.md"><img alt="Rust 核心" src="../../assets/brand/badges/core.svg"></a>
  <a href="../../apps/desktop/README.md"><img alt="Tauri 2 桌面版" src="../../assets/brand/badges/desktop.svg"></a>
  <a href="../../skills/savalet-context/SKILL.md"><img alt="透過 MCP 和 CLI 連接 AI 助理" src="../../assets/brand/badges/agents.svg"></a>
</p>
<p align="center">
  <a href="https://savalet.infinitescope.site/">官網</a> ·
  <a href="https://savalet.infinitescope.site/#beta">下載桌面版</a> ·
  <a href="https://savalet.infinitescope.site/#guide">使用教學</a> ·
  <a href="https://savalet.infinitescope.site/#faq">常見問題</a> ·
  <a href="../README.md">開發文件</a>
</p>

## 下個月，我要做一場技術分享

下個月有場大型語言模型的技術交流會，我受邀上台講十五分鐘。最近我一直在研究 AI 助理如何記住事情，正好可以聊聊這段時間的發現。

**AI 助理記得越多，就越懂我嗎？**

這是我和 Codex 一起想的題目。連上知侍後，Codex 可以查閱我存過的論文和研究筆記，也知道我習慣從實際問題切入，花多一點時間講實驗和自己的看法。

我在「發現」裡找資料，用離線翻譯讀英文摘要，把值得細讀的論文和技術文章存進知識庫。[LongMemEval 的一項實驗](https://arxiv.org/html/2410.10813v2#S3.F3)讓我有點意外。只看與問題有關的幾段對話，模型的答對率竟然比讀完整份聊天紀錄還高。

我和 Codex 寫好講稿，點開引用核對數字，再換到平常做簡報用的 AI 助理。它也連上了知侍，能讀到我授權分享的定稿和筆記，還知道我喜歡用大圖、少放文字，每張投影片只講一個重點。

試講時，同事說：「看到這張圖，我才懂你一開始為什麼那樣問。」我就把圖往前挪了幾頁。分享結束後，我在知侍裡確認了一項新偏好。

> 做技術分享時，先讓大家看到實驗結果，再解釋背後的原理。

下次準備分享時，就算換了個 AI 助理，也能沿用這個習慣。

[![在 Windows 工作台對照閱讀筆記，核對講稿中的實驗數據](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

*Windows 實機畫面，採用範例資料與對話。[到官網看看我如何準備這場分享](https://savalet.infinitescope.site/#scenes)。*

## 同一份資料，多種用法

- **只執行需要的部分。** 查筆記、讀取偏好、整理摘要，只需一個 Rust 程序。啟用隨需啟動後，要對話時才開啟工作台，閒置後會自動關閉。
- **沿用原本的資料夾。** 就地為 Markdown、PDF、Office 文件等建立索引，依工作區限定搜尋範圍。從知識庫移除資料夾，磁碟上的原始檔案仍會保留。
- **自己決定要記住什麼。** 知侍從日常對話和反覆修正中整理出偏好建議，你可以依情境檢視、修改或刪除。外部助理提出的建議先存為草稿。
- **決定助理能查哪些資料。** 在「设置 → 跨端接入」連接 OpenCode、Codex CLI 等工具。可以只分享偏好，也可以開放知識庫查詢。偶爾合作時，預覽並匯出一份 Markdown 摘要就夠了。
- **補充新資料。** 在[發現](../discovery.md)追蹤 arXiv、Hacker News 和技術部落格，用離線語言包將英文標題和摘要譯成簡體中文，並將選讀的文章整理成附有出處的筆記。
- **選用合適的工具。** 在 Chat 提問，在 Work 檢視即將寫入的變更。桌面浮動視窗、終端機等官方外掛都能個別安裝、停用或解除安裝。

| [檢視個人檔案與偏好](https://savalet.infinitescope.site/#memory) | [預覽要交給助理的摘要](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![深色模式下的個人檔案](../../apps/site/public/media/profile-dark.webp) | ![只匯出已生效的合作偏好](../../apps/site/public/media/agent.webp) |

**資料會送到哪裡？** 索引、個人檔案和對話紀錄都儲存在本機。選用雲端模型或遠端文件解析服務時，相關內容會送交服務供應商。外部助理會依自己的設定處理查詢結果。寫入檔案前需要取得目標資料夾的授權，預設每次都會請你確認。

## 安裝與入門

如果你的 Agent 可以操作這台電腦，請複製以下內容給它。

```text
請從 https://github.com/InfiniteScope/Savalet 安裝 Savalet，若已安裝就沿用。保留現有設定，將 Savalet 接到你目前的用戶端並確認連線。存取私人資料或金鑰前，請先徵得我的同意。
```

從 [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases) 下載適合你電腦的安裝檔。介面支援簡體中文和英文，可以在「设置 → 外观与语言」切換。下方步驟沿用簡體中文介面的按鈕名稱。

| 平台 | 處理器架構 | 安裝方式 |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | 執行 EXE。正式版支援[在應用程式內更新](../windows-release.md)。 |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon、Intel | 開啟 DMG，將 Savalet 拖到「應用程式」。[公測版簽署說明](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64、ARM64 | 用系統的軟體安裝程式開啟 DEB。 |

1. 在「设置 → 模型与 RAG」選擇本機或雲端對話模型，測試連線並啟用。向量與重排模型可以稍後再設定。
2. 在右側「知识库」選「添加目录」，等候索引完成。手邊沒有資料時，可以複製[範例閱讀筆記](https://savalet.infinitescope.site/#library)，存成 Markdown 檔，再加入所在的資料夾。
3. 在資料夾旁選「用于对话」。如果用了範例筆記，可以問「在 LongMemEval 實驗裡，GPT-4o 讀完整份聊天紀錄和只看相關對話時，哪種情況下答對率更高？請附上出處。」點選引用核對原文，或[連接常用的 AI 助理](../../skills/savalet-context/SKILL.md)。

## 從原始碼執行

準備 Node.js 24、pnpm 和 Rust 1.89 以上版本。在專案根目錄執行以下指令，再開啟啟動訊息中的網址。

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

要執行[桌面版](../desktop-platforms.md)，請將最後一行換成 `pnpm --filter @savalet/app-desktop dev`。如果平常主要使用外部助理，可以參考[獨立核心與隨需啟動](../core.md)。

[本機設定與獨立部署](../usage-and-deploy.md) · [檢索效能評測](../../eval/README.md) · [參與開發](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [第三方聲明](../../THIRD_PARTY_NOTICES.md) · 作者 [InfiniteScope](https://github.com/InfiniteScope) · [部落格](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
