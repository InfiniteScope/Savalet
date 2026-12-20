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
<p align="center"><strong>いつもの資料と作業の好みを手元のパソコンに。AI エージェントを替えても、続きから作業できます。</strong><br>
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

## 来月、勉強会で話すことになった

大規模言語モデルの勉強会で、15 分ほど話してほしいと頼まれました。最近ずっと調べているのは、AI エージェントが過去のやり取りをどう記憶するか。Codex と相談して、こんなタイトルに決めました。

**エージェントは、たくさん覚えるほど私のことをよく理解してくれるのか？**

Savalet と連携した Codex は、以前保存した論文や研究ノートを参照できます。私が発表で大切にしていることも把握しています。身近な疑問から入り、実験と自分なりの考察に時間をかけることです。

Discover で文献を探し、オフライン翻訳で英語の要旨に目を通しました。じっくり読みたい論文や技術ブログの記事はナレッジベースに保存。意外だったのは、[LongMemEval の実験結果](https://arxiv.org/html/2410.10813v2#S3.F3)です。モデルに会話履歴をすべて読ませたときよりも、質問に関係する会話だけを見せたときのほうが正答率が高かったのです。

Codex と原稿を書き、引用元を開いて数字を確認しました。スライド作りはいつも使っている別のエージェントに交代です。こちらも Savalet 経由で、共有を許可した最終原稿とノートを読めます。図は大きく、文字は少なめに、伝えたいことは 1 枚に 1 つ。そんな好みも引き継げます。

リハーサルで同僚が「このグラフを見て、最初の問いの意味がやっとわかった」と言いました。そこでグラフを冒頭に移し、発表を終えてから、Savalet に新しい好みを登録しました。

> 技術発表では、まず実験結果を見せてから、なぜそうなるのかを説明する。

次の発表をどのエージェントと準備しても、この方針を引き継げます。

[![Windows 版の作業画面で、発表原稿の数値を研究ノートと照合する様子](../../apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

*サンプル資料と会話を使った Windows 版の実際の画面です。[公式サイトで発表の準備をたどる](https://savalet.infinitescope.site/#scenes)。*

## 手元の資料を、いろいろな場面で

- **必要な機能だけを起動。** ノートの検索、好みの確認、引き継ぎ用の要約作成は Rust のプロセス 1 つで動きます。オンデマンド起動を有効にすると、必要なときに作業画面が開き、使わなくなると自動で終了します。
- **今のフォルダーをそのまま利用。** Markdown、PDF、Office 文書などを元の場所で索引化し、ワークスペースごとに検索範囲を絞れます。登録を解除しても、元のファイルは残ります。
- **覚えてほしいことを自分で確認。** 日々の会話や繰り返し伝えた修正から、Savalet が好みの候補をまとめます。用途別に確認、編集、削除できます。外部エージェントからの提案は、まず下書きに入ります。
- **共有する範囲を選択。** **Settings → Interop** から OpenCode や Codex CLI を接続し、好みだけを共有するか、資料の検索も許可するかを選べます。一度きりの作業なら、引き継ぎ内容を確認して Markdown で書き出せます。
- **新しい資料を探す。** [Discover](../discovery.md) で arXiv、Hacker News、技術ブログをチェック。英語のタイトルや要旨は端末上で簡体字中国語に翻訳できます。選んだ記事は出典付きのノートにまとめられます。
- **ツールを使い分ける。** Chat で質問し、Work でファイルへの書き込み内容を確認できます。フローティングウィンドウやターミナルなどの公式プラグインは、個別にインストール、無効化、アンインストールできます。

| [プロフィールと好みを確認](https://savalet.infinitescope.site/#memory) | [エージェントへの引き継ぎ内容をプレビュー](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![ダークモードのプロフィール画面](../../apps/site/public/media/profile-dark.webp) | ![有効な好みだけをまとめた引き継ぎ用メモ](../../apps/site/public/media/agent.webp) |

**データの扱い。** インデックス、プロフィール、会話履歴は端末に保存されます。クラウドモデルや外部の文書解析サービスを利用すると、処理に必要な内容が提供元に送信されます。外部エージェントはそれぞれの設定に従って検索結果を扱います。ファイルの書き込みには対象フォルダーへの許可が必要で、初期設定では毎回確認を求めます。

## インストールと最初の質問

端末を操作できるエージェントを使っている場合は、次の依頼文をコピーして送ってください。

```text
https://github.com/InfiniteScope/Savalet から Savalet をインストールしてください。すでに入っていればそのまま使い、既存の設定を残してください。今使っているクライアントに Savalet を接続して動作を確認してください。個人ファイルや認証情報にアクセスする前に私の許可を取ってください。
```

[GitHub Releases](https://github.com/InfiniteScope/Savalet/releases) からお使いの環境に合うインストーラーをダウンロードします。画面の言語は簡体字中国語と英語です。以下は **设置 → 外观与语言 → English** で英語に切り替えた場合の手順です。公式サイトとリンク先の資料は主に中国語です。

| OS | アーキテクチャ | インストール方法 |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | EXE を実行します。正式版は[アプリ内更新](../windows-release.md)に対応しています。 |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon、Intel | DMG を開き、Savalet を「アプリケーション」にドラッグします。[ベータ版の署名について](../desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64、ARM64 | システムのソフトウェアインストーラーで DEB を開きます。 |

1. **Settings → Models & RAG** でローカルまたはクラウドのチャットモデルを選び、接続をテストして有効にします。埋め込みモデルと再ランキングモデルは後から設定できます。
2. 右側の **Knowledge → Add Folder** でフォルダーを追加し、索引の作成が終わるまで待ちます。手元に資料がなければ、[サンプルの読書ノート](https://savalet.infinitescope.site/#library)を Markdown ファイルに保存し、そのフォルダーを追加してください。
3. フォルダーの横の **Use** を選びます。サンプルなら「LongMemEval の実験で GPT-4o の正答率が高かったのはどんな条件ですか？ 出典も教えてください」と聞いてみましょう。引用を開いて原文を確認したり、[普段使うエージェントと連携](../../skills/savalet-context/SKILL.md)したりできます。

## ソースから起動する

Node.js 24、pnpm、Rust 1.89 以上を用意します。リポジトリのルートで以下を実行し、起動ログに表示される URL を開きます。

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

[デスクトップ版](../desktop-platforms.md)を起動するときは、最後の行を `pnpm --filter @savalet/app-desktop dev` に置き換えます。外部エージェントを中心に使う場合は、[コアの単独実行とオンデマンド起動](../core.md)をご覧ください。

[ローカル設定とデプロイ](../usage-and-deploy.md) · [検索性能の評価](../../eval/README.md) · [開発への参加](../../CONTRIBUTING.md)

---

[Apache-2.0](../../LICENSE) · [サードパーティに関する表記](../../THIRD_PARTY_NOTICES.md) · 作者 [InfiniteScope](https://github.com/InfiniteScope) · [ブログ](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
