<p align="center">
  <a href="../../README.md">简体中文</a> ·
  <a href="en.md">English</a> ·
  <a href="zh-Hant.md">繁體中文</a> ·
  <strong>日本語</strong> ·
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
<p align="center"><strong>手元の資料と作業上の好みを複数の AI エージェントで共有できる、ローカルファーストの個人用ナレッジベースです。</strong><br>
Savalet はフランス語の <em>savoir</em>（知識）と <em>valet</em>（身の回りの世話をする人）を組み合わせた名前です。中国語の「知侍」には「知識」と同じ響きがあります。</p>
<p align="center">
  <a href="../../LICENSE"><img alt="Apache-2.0 ライセンス" src="../../assets/brand/badges/license.svg"></a>
  <a href="../core.md"><img alt="Rust 製のコア" src="../../assets/brand/badges/core.svg"></a>
  <a href="../../apps/desktop/README.md"><img alt="Tauri 2 デスクトップアプリ" src="../../assets/brand/badges/desktop.svg"></a>
  <a href="../../skills/savalet-context/SKILL.md"><img alt="MCP と CLI によるエージェント連携" src="../../assets/brand/badges/agents.svg"></a>
</p>
<p align="center">
  <a href="https://savalet.infinitescope.site/">公式サイト</a> ·
  <a href="https://savalet.infinitescope.site/#beta">ダウンロード</a> ·
  <a href="https://savalet.infinitescope.site/#guide">使い方</a> ·
  <a href="https://savalet.infinitescope.site/#faq">よくある質問</a> ·
  <a href="../README.md">開発者向けドキュメント</a>
</p>

## 主な機能

- **文書検索と質問応答**　既存のフォルダーにある Markdown、PDF、Office 文書にインデックスを作成します。ワークスペースを指定して質問し、回答の引用から原文を確認できます。
- **好みの管理**　作業の進め方を自分で登録したり、会話から抽出された候補を確認したりできます。外部エージェントのローカル会話履歴は、個別に許可した場合だけ読み取ります。候補は承認後に反映されます。
- **[エージェント連携](../agent-connections.md)**　MCP または CLI 経由で Codex や OpenCode に接続し、好みの参照や資料の検索を許可できます。単発の作業には Markdown 形式の引き継ぎメモも使えます。
- **[情報収集と翻訳](../discovery.md)**　arXiv、Hacker News、技術ブログを巡回し、記事を出典付きのノートとして保存できます。タイトルや要旨はローカルの言語パックか設定済みのモデルで簡体字中国語に翻訳できます。
- **デスクトップ機能**　Chat では資料について質問し、Work ではファイルの変更内容を事前に確認できます。フローティングウィンドウやターミナルなどの公式プラグインは個別にインストール、無効化、削除が可能です。
- **[コアの単独実行](../core.md)**　検索、好みの参照、引き継ぎメモの作成は Rust 製のサービス `savaletd` だけで動作します。作業画面は必要なときだけ起動し、使わなくなったら自動で終了するよう設定できます。

**データの扱い。** インデックス、プロフィール、会話履歴は端末に保存されます。クラウドモデルや外部の文書解析サービスを利用すると、処理に必要な内容が提供元に送信されます。外部エージェントはそれぞれの設定に従って検索結果を扱います。ファイルの書き込みには対象フォルダーへの許可が必要で、初期設定では毎回確認を求めます。

[![Windows 版の画面。サンプルの回答と引用元の文章を並べて表示](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

## インストールと初期設定

[GitHub Releases](https://github.com/InfiniteScope/Savalet/releases) からお使いの環境に合うインストーラーをダウンロードします。同じリリースの `SHA256SUMS` でファイルを照合してください。画面の言語は簡体字中国語と英語です。以下は **设置 → 外观与语言 → English** で英語に切り替えた場合の手順です。公式サイトとリンク先の資料は主に中国語です。

| OS | アーキテクチャ | インストール方法 |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | EXE を実行します。[アプリ内更新](../windows-release.md)に対応しています。 |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon、Intel | DMG を開き、Savalet を「アプリケーション」にドラッグします。[ベータ版の署名について](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64、ARM64 | システムのソフトウェアインストーラーで DEB を開きます。 |

<details>
<summary>普段使っているエージェントにインストールと接続を依頼する（開いて依頼文をコピー）</summary>

```text
https://github.com/InfiniteScope/Savalet から Savalet をインストールしてください。すでに入っていればそのまま使い、既存の設定を残してください。今使っているクライアントに Savalet を接続して動作を確認してください。個人ファイルや認証情報にアクセスする前に私の許可を取ってください。
```

クライアントの設定をバックアップしてから、Savalet の項目だけを追加します。再起動後に MCP ツールの一覧を確認すれば、個人のファイルを開かずに接続を検証できます。手動設定の手順は **Settings → Interop** にあります。

</details>

1. **[Settings → Setup assistant](../setup-assistant.md)** で、API を使うか、ローカルでモデルを実行するかを選びます。API キーをお持ちなら、チャットモデルを 1 つテストして有効にするだけで始められます。埋め込みモデルと再ランキングモデルは後から設定できます。
2. 右側の **Knowledge → Add Folder** でフォルダーを追加し、インデックスの作成が終わるまで待ちます。フォルダーの登録を解除しても元のファイルは残ります。
3. フォルダーの横の **Use** を選び、資料について質問します。回答の引用から原文を確認できます。[普段使っているエージェントとの連携](../../skills/savalet-context/SKILL.md)も可能です。

## 活用例 · 技術勉強会での発表を準備する

「エージェントは記憶が増えるほど私たちをよく理解できるのか」をテーマに、勉強会で 15 分間の発表をする場合を考えます。

1. **資料を集める**　Discover でエージェントの記憶に関する論文を探し、参考になる内容を保存します。[サンプルの読書ノート](https://savalet.infinitescope.site/#library)を Markdown ファイルにして登録済みのフォルダーに置いても試せます。
2. **数値を確かめる**　Savalet に「LongMemEval で、GPT-4o が履歴全体を読んだ場合と関連する会話だけを読んだ場合の正答率をそれぞれ教えて」と質問します。引用先のノートを開き、[論文の図 3(b)](https://arxiv.org/html/2410.10813v2#S3.F3) と照合します。
3. **原稿を書く**　**Settings → Interop** で Codex を接続し、ノートと承認済みの好みの参照を許可します。実際の疑問から話を始めるという好みに沿って、2 つの結果を比較する原稿の下書きを依頼します。
4. **スライドを作る**　完成した原稿を保存します。同じ資料を参照できるプレゼン用エージェントに切り替え、「スライド 1 枚につき伝えることは 1 つ」という好みに沿ってスライドを作成します。

リハーサルで比較グラフを冒頭に置くと伝わりやすいと分かったら、**Profile** に「技術発表では実験結果を見せてから仕組みを説明する」と登録します。次回はほかの許可済みエージェントもこの好みを参照できます。

[資料集めからリハーサルまでの流れを公式サイトで見る](https://savalet.infinitescope.site/#scenes)

| [プロフィールと好みを確認](https://savalet.infinitescope.site/#memory) | [エージェントへの引き継ぎ内容をプレビュー](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![ダークモードのプロフィール画面](../../apps/site/public/media/profile-dark.webp) | ![有効な好みだけをまとめた引き継ぎ用メモ](../../apps/site/public/media/agent.webp) |

## ソースから起動する

Node.js 24、pnpm、Rust 1.89 以上を用意します。リポジトリのルートで以下を実行し、起動ログに表示される URL を開きます。

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

[デスクトップ版](../desktop-platforms.md)を起動するときは、最後の行を `pnpm --filter @savalet/app-desktop dev` に置き換えます。外部エージェントを中心に使う場合は、[コアの単独実行とオンデマンド起動](../core.md)をご覧ください。

ローカルの作業画面を起動したら、[ターミナルで Work を使えます](../cli.md)。`savalet tui` で変更を個別に承認し、作業を再開できます。信頼できるプログラムからの読み取り専用の依頼には `savalet run` を使います。[外部エージェントへの相談](../agent-bridge.md)は毎回、依頼元のターミナルで本人が承認します。

[ローカル設定とデプロイ](../usage-and-deploy.md) · [検索性能の評価](../../eval/README.md) · [開発への参加](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [サードパーティに関する表記](../../THIRD_PARTY_NOTICES.md) · 作者 [InfiniteScope](https://github.com/InfiniteScope) · [ブログ](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
