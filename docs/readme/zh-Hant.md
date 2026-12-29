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
<p align="center"><strong>以本機儲存為主的個人知識庫，讓多個 AI 助理共用你授權的資料與工作偏好。</strong><br>
Savalet 取自法語 <em>savoir</em>（知識）與 <em>valet</em>（貼身管家），中文名稱「知侍」與「知識」諧音。</p>
<p align="center">
  <a href="../../LICENSE"><img alt="Apache-2.0 授權條款" src="../../assets/brand/badges/license.svg"></a>
  <a href="../core.md"><img alt="Rust 核心" src="../../assets/brand/badges/core.svg"></a>
  <a href="../../apps/desktop/README.md"><img alt="Tauri 2 桌面版" src="../../assets/brand/badges/desktop.svg"></a>
  <a href="../../skills/savalet-context/SKILL.md"><img alt="透過 MCP 和 CLI 連接 AI 助理" src="../../assets/brand/badges/agents.svg"></a>
</p>
<p align="center">
  <a href="https://savalet.infinitescope.site/">官網</a> ·
  <a href="https://savalet.infinitescope.site/#beta">下載</a> ·
  <a href="https://savalet.infinitescope.site/#guide">使用教學</a> ·
  <a href="https://savalet.infinitescope.site/#faq">常見問題</a> ·
  <a href="../README.md">開發文件</a>
</p>

## 主要功能

- **文件搜尋與問答**　為指定資料夾中的 Markdown、PDF 和 Office 文件建立索引。可限定搜尋範圍，點選引用查看原文。
- **偏好管理**　手動記錄工作習慣，或審核從對話中整理出的偏好建議。讀取外部助理的本機對話紀錄須逐一授權。
- **[連接外部助理](../agent-connections.md)**　透過 MCP 或 CLI 讓 Codex、OpenCode 等工具查詢偏好或搜尋資料，也可匯出 Markdown 摘要。
- **[探索與翻譯](../discovery.md)**　瀏覽 arXiv、Hacker News 和技術部落格，以本機語言包或語言模型將標題與摘要譯成簡體中文，並儲存附有出處的筆記。
- **桌面工具**　在 Chat 提問，在 Work 預覽檔案變更。浮動視窗、終端機等官方外掛可以個別安裝、停用或解除安裝。
- **[獨立執行](../core.md)**　查找資料、查詢偏好和整理摘要只需執行 Rust 核心服務 `savaletd`。工作台可在需要時啟動，閒置時自動關閉。

**資料與權限**　索引、個人檔案和對話紀錄都儲存在本機。偏好建議經確認後才生效。雲端模型和遠端文件解析服務會收到處理所需的內容，外部助理會依自己的設定處理查詢結果。寫入檔案須取得目標資料夾的授權，預設每次都會請你確認。

[![Windows 版 Savalet 實際畫面，右側顯示範例回答所引用的原文](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

## 安裝與入門

從 [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases) 下載適合你電腦的安裝檔，並用同一版本的 `SHA256SUMS` 核對檔案。介面支援簡體中文和英文，可以在「设置 → 外观与语言」切換。下方步驟沿用簡體中文介面的按鈕名稱。

| 平台 | 處理器架構 | 安裝方式 |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | 執行 EXE，支援[在應用程式內更新](../windows-release.md)。 |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon、Intel | 開啟 DMG，將 Savalet 拖到「應用程式」。[公測版簽署說明](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64、ARM64 | 用系統的軟體安裝程式開啟 DEB。 |

<details>
<summary>也可以請現有的 AI 助理安裝並連接 Savalet（展開複製提示詞）</summary>

```text
請從 https://github.com/InfiniteScope/Savalet 安裝 Savalet，若已安裝就沿用。保留現有設定，將 Savalet 接到你目前的用戶端並確認連線。存取私人資料或金鑰前，請先徵得我的同意。
```

請先備份用戶端設定，只合併 Savalet 的項目。重新啟動用戶端後，可查看 MCP 工具清單來確認連線，無須讀取私人筆記。手動設定方式請見「设置 → 跨端接入」。

</details>

1. 在「[设置 → 配置助手](../setup-assistant.md)」選擇使用 API 或在本機執行模型。已有 API 金鑰的話，測試並啟用一個對話模型就能開始。向量與重排模型可以稍後再設定。
2. 在右側「知识库」選擇「添加目录」，等候索引完成。從知識庫移除資料夾時，磁碟上的原始檔案仍會保留。
3. 在資料夾旁選「用于对话」，針對文件內容提問，點選引用核對原文。也可以[連接常用的 AI 助理](../../skills/savalet-context/SKILL.md)。

## 使用範例 · 準備一場技術分享

假設你要在技術交流會上做一場 15 分鐘的分享，題目是「AI 助理記得越多，就越懂我們嗎？」

1. **查找資料**　在「发现」搜尋 AI 助理記憶機制的相關論文，將有用的內容存入知識庫。也可以複製[範例閱讀筆記](https://savalet.infinitescope.site/#library)，存成 Markdown 檔放進已建立索引的資料夾。
2. **核對數據**　問 Savalet「在 LongMemEval 實驗中，GPT-4o 讀取完整紀錄和只看相關對話時，答對率各是多少？」點選引用找到筆記，再與[論文圖 3(b)](https://arxiv.org/html/2410.10813v2#S3.F3) 核對。
3. **撰寫講稿**　在「设置 → 跨端接入」連接 Codex，授權它查閱筆記和已確認的偏好。請它沿用你從實際問題切入的習慣，圍繞這兩組數據撰寫講稿。
4. **製作投影片**　將定稿存入知識庫，改用連接同一知識庫的簡報助理，依照講稿和「每頁只講一個重點」的偏好製作投影片。

試講時，如果把比較圖移到開頭更容易講清楚，可以在「用户画像」記下新偏好「做技術分享時，先展示實驗結果，再解釋原理」。下次準備分享時，已授權的助理就能參考這項偏好。

[在官網查看從查找資料到試講的完整範例](https://savalet.infinitescope.site/#scenes)

| [檢視個人檔案與偏好](https://savalet.infinitescope.site/#memory) | [預覽要交給助理的摘要](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![深色模式下的個人檔案](../../apps/site/public/media/profile-dark.webp) | ![只匯出已生效的合作偏好](../../apps/site/public/media/agent.webp) |

## 從原始碼執行

準備 Node.js 24、pnpm 和 Rust 1.89 以上版本。在專案根目錄執行以下指令，再開啟啟動訊息中的網址。

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

要執行[桌面版](../desktop-platforms.md)，請將最後一行換成 `pnpm --filter @savalet/app-desktop dev`。如果平常主要使用外部助理，可以參考[獨立核心與隨需啟動](../core.md)。

原始碼版工作台啟動後，可在[終端機使用 Work](../cli.md)。用 `savalet tui` 逐項確認並繼續任務，或用 `savalet run` 讓可信任的程式發起唯讀任務。[外部諮詢](../agent-bridge.md)需本人在原終端機逐次核准。

[本機設定與獨立部署](../usage-and-deploy.md) · [檢索效能評測](../../eval/README.md) · [參與開發](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [第三方聲明](../../THIRD_PARTY_NOTICES.md) · 作者 [InfiniteScope](https://github.com/InfiniteScope) · [部落格](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
