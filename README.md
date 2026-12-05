# MatchCut

iPhoneで撮影した試合動画を撮影時刻順につなぎ、冒頭に大会名・ラウンド・対戦相手を入れて、YouTube向けのMP4に書き出す静的Webアプリです。

## 使い方

1. MOVやMP4をドロップするか、「フォルダを選ぶ」「動画を選ぶ」から取り込みます。フォルダ内のサブフォルダも検索します。
2. 素材一覧から書き出す動画にチェックを付けます。iPhoneの撮影日時を優先し、取得できない場合は動画の作成日時、ファイルの更新日時の順に使います。異なるiPhoneの時計がずれていると、並び順にもそのずれが反映されます。
3. 「チーム管理」でチームを登録し、ラウンドと対戦相手を入力します。テロップは対戦カードを大きく表示し、大会名と試合日を下段に添えます。書き出し対象の先頭素材から撮影日を取得できると、試合日に自動入力します。手入力で変更できます。テロップは再生開始から0.5秒後に表示を始め、表示時間の最初と最後でそれぞれ約0.3秒かけてフェードします。縦横の素材を16:9に収め、既定では約0.25秒のクロスフェードで映像と音声をつなぎます。
4. 「MP4を書き出す」から1080pまたは720pのMP4を作成します。映像はH.264、音声はAACで書き出します。フレームレートは選択した素材に合わせて最大60 fpsまで自動で選びます。「MP4を保存」からダウンロードできます。
5. 「YouTubeにアップロード」を開くと、大会名・ラウンド・チーム・対戦相手から動画タイトルと概要が自動入力されます。試合日を入力していれば概要に年月日も入ります。OAuthを設定すると、非公開・子ども向けではない設定を初期値としてアプリから投稿できます。YouTube Studioを使う場合は、保存したMP4をアップロードし、自動入力されたタイトルと概要をコピーして使えます。
6. 直接投稿するときは、Googleで投稿先のチャンネルを認証し、アプリに表示される名前を確認します。このタブで複数のチャンネルを認証すると、投稿先の選択欄で切り替えられます。再生リストにも追加する場合は、そのチャンネルの再生リストを読み込み、一覧から選んで投稿します。投稿後は「YouTube Studioでコンテンツを開く」から、そのチャンネルのコンテンツ一覧を表示できます。

書き出し方式の既定は「CPU互換」です。「GPU優先」を選ぶと、対応するブラウザでSDRのH.264・HEVC素材の読み込みと、H.264への書き出しにハードウェア支援を優先します。HDR素材やブラウザが対応していない映像・音声は、自動でFFmpeg WebAssemblyの互換方式に切り替わります。初めて使う変換ライブラリは jsDelivr から取得します。FFmpeg WebAssemblyは約32 MBです。所要時間や扱える素材の量は端末の性能・空きメモリに依存します。

## プロジェクトを保存・再開する

「プロジェクトを保存」で、テロップ、書き出し設定、素材の順序と選択状態を `.matchcut.json` に保存します。元の素材は、フォルダを基準にした相対パス、または単体で選んだときのファイル名だけで参照します。

「プロジェクトを開く」で設定と一覧を復元したら、元のフォルダや動画を選んで素材を再接続してください。同名素材などで特定できない場合は、一覧で未接続の素材を押して個別に再指定できます。

画面の「更新確認」で、表示中のバージョンと公開版を比較します。更新がある場合は、今の編集画面を開いたまま最新版を別のタブで開けます。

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

リリース時は `index.html` の `matchcut-version` を更新してください。「更新確認」はこの値を公開版と比較します。

[GitHub Pagesの公式手順](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

別のリポジトリに公開する場合は、`privacy.html` のお問い合わせ先を公開先に合わせて更新してください。

## YouTubeに直接アップロードする設定

1. Google Cloudで **YouTube Data API v3** を有効にし、Google Auth PlatformでOAuth同意画面と **ウェブ アプリケーション** のクライアントIDを設定します。
2. クライアントの **承認済みの JavaScript 生成元** に `https://OWNER.github.io` を登録します。`/VideoMaker/` のようなパスは含めません。ローカルの動作確認には `http://localhost` と `http://localhost:4173` を開発用クライアントに登録します。
3. OAuthの公開ステータスがテスト中の場合は、クライアントIDを作成したプロジェクトの [Google Auth Platformの「対象」](https://console.cloud.google.com/auth/audience) を開きます。**テストユーザー** の **ユーザーを追加** を選び、投稿に使うGoogleアカウントのメールアドレスを入力して保存します。
4. アプリの「YouTube連携」にクライアントIDを貼り付けます。書き出し後、Googleで投稿先チャンネルを認証し、タイトル、概要、公開設定、対象視聴者を確認して投稿します。

Google Auth Platformの「データアクセス」でスコープを設定する際は、チャンネル確認用の `youtube.readonly` と投稿用の `youtube.upload` を使います。再生リストを読み込んで動画を追加する機能は `youtube.force-ssl` を要求します。スコープの共通の接頭辞は `https://www.googleapis.com/auth/` です。

Googleの認証画面に、テストユーザーだけが利用できるというメッセージと `403 access_denied` が表示された場合は、画面を閉じて手順3で登録したアカウントを選び直してください。

直接アップロードには公開するサイトのオリジンを使ったOAuth設定が必要です。一般ユーザーに連携を提供する場合は、Googleの本番公開要件をご確認ください。

[GoogleのクライアントID設定](https://developers.google.com/identity/oauth2/web/guides/get-google-api-clientid) ・ [OAuth本番公開要件](https://developers.google.com/identity/protocols/oauth2/production-readiness/policy-compliance)
