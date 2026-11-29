# セットアップガイド

## Teams から保存先を特定する

1. Teams で対象チャネルを開き、「共有」または「ファイル」タブで **SharePoint で開く** を選びます。メニューが折りたたまれている場合は「…」を開きます。プライベート／共有チャネルには専用サイトがあるため、対象チャネルから開始します。
2. SharePoint のアドレスバーを確認します。例えば次の URL で `id` を URL デコードすると `/sites/Team/Shared Documents/General` になります。パンくずでもチャネルのフォルダー名を照合できます。

   ```text
   https://contoso.sharepoint.com/sites/Team/Shared%20Documents/Forms/AllItems.aspx?id=%2Fsites%2FTeam%2FShared%20Documents%2FGeneral
   ```

   | Hub の設定欄 | この例の入力値 |
   |---|---|
   | SharePoint サイト URL | `https://contoso.sharepoint.com/sites/Team` |
   | 記憶ライブラリ | `Shared Documents` |
   | 基点フォルダー | `General/copilot-hub-memory` |

3. ライブラリにはアドレス上のフォルダー名を入力します。画面表示が「ドキュメント」でも、URL が `Shared%20Documents` なら空白入りの `Shared Documents` です。サイト URL には `/Forms/AllItems.aspx` やクエリを含めません。基点はライブラリからの相対パスで、先頭・末尾の `/` は省きます。
4. 対象フォルダーの「アクセス許可の管理」で、参加者と編集権限を確認します。基点を分けても権限は親から継承されます。チーム共有の基点にはメンバーに公開できる記憶を置きます。端末ごとに記憶を分ける場合は別の基点を選びます。

## 初回の保存とログイン

設定に職場メールと上記の値を入力して保存し、Hub のコマンド画面で Ctrl+C を押して終了します。`start.cmd` で起動し直します。通常の Edge が Hub を、専用プロファイルの Edge が登録したサイトを開きます。SharePoint のみ使う場合は Copilot の自動操作をオフにしたままで構いません。

専用 Edge は起動引数の照合に必要な `--enable-automation` を付けて起動するため、自動テスト ソフトウェアによる制御を示す情報バーが表示されます。

専用 Edge で本人の職場アカウントにサインインし、MFA を完了します。SharePoint のサイトに戻ったら、Hub の設定で **設定を保存して記憶フォルダーを初期化** を押します。表示された基点配下に `canonical`、`inbox`、`archive`、`curator`、`curator/references`、`curator/reports` があれば成功です。途中で失敗しても同じボタンを押せます。既存フォルダーとファイルは保持されます。同期ボタンで初期の Markdown を送ります。

既存版のライブラリ設定は引き継がれ、追加された基点欄の初期値は空です。同期済み端末を別の基点へ切り替える場合は、アプリを終了し、新しいローカルディレクトリを `COPILOT_HUB_DATA_DIR` に指定して起動します。旧記憶のコピーや共有範囲の変更は、移行先のメンバーを確認して行ってください。

## Copilot の準備とセレクタ確認

1. 設定で Copilot の Edge 自動操作を有効にし、保存して再起動します。旧版から更新した場合は旧版が開いた専用 Edge を先に終了します。専用プロファイルの保存先は `%LOCALAPPDATA%\copilot-hub\edge-profile` です。
2. 専用 Edge で `https://m365.cloud.microsoft/chat` を開き、職場アカウント、職場モード、空の入力欄を確認します。Edge の「設定」→「システムとパフォーマンス」でスリーピングタブの除外リストに Copilot とチームの SharePoint サイトを追加します。ポリシーで編集できない場合は管理者に対象 URL を伝えます。
3. 表示が変わった場合は専用 Edge の F12 →「要素」で対象の入力欄を選び、`id`、`role`、`data-testid`、`aria-label` を確認します。コンソールで以下を実行すると候補の表示件数を確認できます。

   ```js
   [...document.querySelectorAll('#m365-chat-editor-target-element')].filter(el => el.getClientRects().length).length
   ```

4. 展開先の `config/selectors.ja.json` で `input`、`send`、`stop`、`newChat` を確認します。各配列は優先順です。操作対象は表示中の一件に限定します。`account` は本人のメールを属性またはラベルで識別できる要素、`mode` は選択中の職場モードに限る属性を指定します。
5. 手動で短い質問を送り、`user` と `answer` が発言と本文に対応し、`conversation` または URL が会話を識別できることを確認します。生成中の停止ボタン、完了後の回答コピーボタンも照合します。JSON を提案する回答では末尾のコードブロックまで本文に含めます。修正後に Hub を再起動して試します。セレクタには職場メールや実際の会話本文を記録しません。

## 困ったとき

| 症状・コード | 確認と復帰操作 |
|---|---|
| 起動リンクの期限切れ | サーバーを終了し `start.cmd` を起動。新しく開く通常の Edge を使用。 |
| `CDP_PROFILE_MISMATCH` / 接続不能 | 専用 Edge を閉じて再起動。別アプリが 9222 を使用中なら、Hub の設定で空きポートを選んで保存・再起動。 |
| `DUPLICATE_TABS` / `TARGET_MISMATCH` | 専用プロファイルで登録 URL に合うタブを各一枚にする。サインイン画面が残っていればログインを完了。 |
| `ACCOUNT_MISMATCH` / `WORK_MODE_REQUIRED` | 専用 Edge の本人メール・職場モードを照合。セレクタで識別できない間は手動で回答を取り込む。 |
| `COPILOT_LIMIT` / `RETRY_AFTER` | Copilot の画面に出た再開時刻を確認。SharePoint の同期キューは指定の待ち時間後に再試行。 |
| `SP_404` / `SP_FORBIDDEN` | サイト、URL 上のライブラリ名、保存先の編集権限を確認。キュー操作中なら同サイトのリスト名と列も確認。 |
| 「要確認」・完了しない | 専用タブで対象会話と送信済みかを確認。回答があれば最終版を貼り付ける。再送前に照合。 |
| フォルダー初期化が途中で止まる | 表示された設定を確認し、再ログインや権限修正後に再度初期化。`QUEUE_BUSY` は進行中の処理後に再操作。 |
| 投稿が届かない | 承認カード、リストの `Status`、フローの実行履歴を順に確認。`Unknown` は実チャネルと照合し、カードの再照会を使う。 |
| 同期の競合 | インスペクターで共有版と端末版を比較し、採用する版を選ぶ。 |

フォルダー作成には SharePoint の ResourcePath API を使用します。[Microsoft Learn の REST 例](https://learn.microsoft.com/en-us/sharepoint/dev/solution-guidance/supporting-and-in-file-and-folder-with-the-resourcepath-api)
