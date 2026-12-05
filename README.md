# MatchCut

iPhoneで撮影した試合動画を撮影時刻順につなぎ、冒頭に大会名・ラウンド・対戦相手を入れて、YouTube向けのMP4に書き出す静的Webアプリです。

## 使い方

1. MOVやMP4をドロップするか、「フォルダを選ぶ」「動画を選ぶ」から取り込みます。フォルダ内のサブフォルダも検索します。
2. 素材一覧から書き出す動画にチェックを付けます。iPhoneの撮影日時を優先し、取得できない場合は動画の作成日時、ファイルの更新日時の順に使います。異なるiPhoneの時計がずれていると、並び順にもそのずれが反映されます。
3. 「チーム管理」でチームを登録し、ラウンドと対戦相手を入力します。テロップは対戦カードを大きく表示し、大会名と試合日を下段に添えます。書き出し対象の先頭素材から撮影日を取得できると、試合日に自動入力します。手入力で変更できます。テロップは再生開始から0.5秒後に表示を始め、表示時間の最初と最後でそれぞれ約0.3秒かけてフェードします。縦横の素材を16:9に収め、既定では約0.25秒のクロスフェードで映像と音声をつなぎます。
4. 「MP4を書き出す」から1080pまたは720pのH.264/AAC動画を作成します。「MP4を保存」からダウンロードできます。
5. 「YouTubeにアップロード」を開くと、大会名・ラウンド・チーム・対戦相手から動画タイトルと概要が自動入力されます。OAuthを設定すると、非公開・子ども向けではない設定を初期値としてアプリから投稿できます。YouTube Studioを使う場合は、保存したMP4をアップロードし、自動入力されたタイトルと概要をコピーして使えます。

安定した書き出しにはデスクトップ版のChromeまたはEdgeを使ってください。初回書き出し時に jsDelivr から FFmpeg WebAssembly（約32 MB）を取得します。短いクリップを想定しており、所要時間や処理できる素材の量は端末の性能・空きメモリに依存します。ブラウザによっては一部のHEVC素材を編集画面で再生できませんが、FFmpegで書き出して確認できます。

## ローカルで起動

Node.jsがある環境で、プロジェクトフォルダから実行します。依存パッケージのインストールは不要です。

```powershell
node scripts/serve.mjs
```

ブラウザで [http://localhost:4173/](http://localhost:4173/) を開きます。別のポートは `node scripts/serve.mjs 8080` のように指定できます。

## GitHub Pagesで公開

1. ファイル一式を公開先リポジトリの `main` に追加します。
2. GitHubのリポジトリで **Settings → Pages → Build and deployment → Source → GitHub Actions** を選びます。
3. **Actions → Deploy GitHub Pages → Run workflow** から初回公開を実行します。実行結果に公開URLが表示され、その後は `main` にプッシュするたびに更新されます。

[GitHub Pagesの公式手順](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

別のリポジトリに公開する場合は、`privacy.html` のお問い合わせ先を公開先に合わせて更新してください。

## YouTubeに直接アップロードする設定

1. Google Cloudで **YouTube Data API v3** を有効にし、Google Auth PlatformでOAuth同意画面と **ウェブ アプリケーション** のクライアントIDを設定します。テスト公開中はアップロードするGoogleアカウントをテストユーザーに追加します。
2. クライアントの **承認済みの JavaScript 生成元** に `https://OWNER.github.io` を登録します。`/VideoMaker/` のようなパスは含めません。ローカルの動作確認には `http://localhost` と `http://localhost:4173` を開発用クライアントに登録します。
3. アプリの「YouTube連携」にクライアントIDを貼り付けます。書き出し後、自動入力されたタイトルと概要、公開設定と対象視聴者を確認し、Googleで認証してアップロードします。

直接アップロードには公開するサイトのオリジンを使ったOAuth設定が必要です。一般ユーザーに連携を提供する場合は、Googleの本番公開要件をご確認ください。

[GoogleのクライアントID設定](https://developers.google.com/identity/oauth2/web/guides/get-google-api-clientid) ・ [OAuth本番公開要件](https://developers.google.com/identity/protocols/oauth2/production-readiness/policy-compliance)
