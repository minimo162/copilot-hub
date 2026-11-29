# copilot-hub 全体設計書

Windows PC で、本人がログインした Microsoft 365 Copilot に独自のチャット画面から依頼する。会話ごとに「どの記憶を使ったか」「誰が何をレビューしたか」「何をどこへ送るか」を追跡できる。初期の配布単位は **1 人・1 端末・1 テナント**。端末の DB とツール接続は本人単位。チームで共有する記憶は既存の SharePoint ライブラリ配下に配置できる。

## 1. 実行構成

```text
通常の Edge のローカル UI ── 同一オリジンの HTTP / SSE ── Node.js サーバー
                                                  ├─ 会話・実行台帳 / Markdown キャッシュ
                                                  └─ 永続キュー（実行枠 1）
                                                      └─ 専用 Edge のローカル CDP
                                                          ├─ Copilot タブ → ステージごとの新規会話
                                                          └─ SharePoint タブ → 同一サイト REST
                                                               ├─ 文書ライブラリ（既定 Shared Documents）/ 任意の baseFolder
                                                               └─ AgentToolQueue
                                                                    ↓ 項目作成トリガー
                                                               Power Automate → Teams / Outlook / SharePoint
                                                                    └─ 同じ項目に結果を記録
```

推論は有償 M365 Copilot の職場向け Web 画面で行う。Power Automate は対象 M365 契約に含まれる標準コネクタだけを使用する。Copilot Studio、推論 API キー、HTTP プレミアムアクション、カスタムコネクタ、従量課金のリソースは構成に含めない。利用資格、組織の DLP、要求数上限は配布先の契約と環境で確認する。[Microsoft のライセンス FAQ](https://learn.microsoft.com/en-us/power-platform/admin/power-automate-licensing/faqs)

| 層 | 採用技術と責務 |
|---|---|
| Web | Vite・React・TypeScript。React と CSS でペイン、ダイアログ、ツリーを構成。assistant-ui の ExternalStoreRuntime にサーバー由来のメッセージと実行状態を渡す。[公式ランタイム仕様](https://www.assistant-ui.com/docs/runtimes/custom/external-store) |
| サーバー | Windows x64 の Node.js 24 系に固定（同梱パッチ版は RELEASE.json に記録）。Hono と Node アダプターで静的配信、JSON API、SSE。組み込みの fetch / WebSocket で対象タブを選び、コマンド ID と応答を対応付ける。 |
| 契約と永続化 | TypeScript と Zod の共有スキーマで API・イベント・モデル出力を検証。組み込み SQLite が利用できる公式 Node ビルドを選び、会話、ジョブ、承認、同期台帳、イベントをトランザクション保存する。記憶本文は UTF-8 Markdown。 |

**開発ツリー**

```text
copilot-hub/
  apps/web/src/           panes/, chat/, inspector/, runtime/
  apps/server/src/        api/, queue/, cdp/, roles/, memory/, tools/, db/
  packages/contracts/     API・SSE・ツール引数スキーマ
  config/                 selectors.ja.json, roles.json, tools.json
  flows/                  標準コネクタのフロー定義、必要な列・接続の設定手順
  scripts/                build.ts, package.ts
  tests/fixtures/         匿名化した会話 DOM、同期・復旧シナリオ
  package.json            ワークスペースとビルド手順
  package-lock.json
```

**配布 ZIP**

```text
copilot-hub/
  start.cmd
  runtime/node.exe        ビルドに使った署名・SHA-256 確認済みの Node.js 24
  server/index.cjs        esbuild で依存を含めて CJS 化
  web/                    Vite の index.html とハッシュ付き assets/
  config/                 セレクタ・ロール・許可ツール定義
  LICENSES/               Node.js と同梱ライブラリのライセンス
  README.md
  docs/                   setup-guide.md, design.md
  flows/                  setup.md, queue.md
  RELEASE.json            アプリ・スキーマ・Node の版
```

## 2. 画面と操作

| ペイン | 通常の操作 | 待機・障害時の表示 |
|---|---|---|
| 左（初期幅 260 px） | スレッド検索・新規作成・切替。記憶ツリーで Markdown を開き、編集案を保存。フッターに最終同期時刻と未送信件数。 | 「端末に保存済み」「SharePoint 反映済み」「競合」を区別。競合バッジから対象ファイルの差分へ移動する。 |
| 中央（可変） | assistant-ui の会話、入力欄、停止操作。`metadata.custom.role` をカスタムメッセージコンポーネントでロール名・アイコンとして表示し、Markdown、コピー可能なコードブロックを表示する。ツールカードは操作名と結果を一行で示し、展開すると引数・経過・結果を読める。 | 送信直後に受付・順番を表示。承認カードに実行者、宛先、本文全文、変更対象を表示し「この内容で実行」「修正」「却下」を選ぶ。修正した案は再承認。 |
| 右（初期幅 320 px、開閉可） | 現在のロールとステージ（reviewed 時は計画 → 実装 → レビュー → 確定）、試行回数、CDP 接続先と状態、採用した記憶の日付、正本の行単位 Diff を表示。 | 「再ログイン」「回答を貼り付け」「競合を解決」など、現在の停止理由に対応する操作を一つ示す。 |

新着は末尾を読んでいる時だけ追従し、履歴閲覧中は「新着へ」を出す。下書きとスクロール位置はスレッド別に保持。日本語 IME の変換確定で送信しない。MVP の会話 UI は新規送信と停止に対応し、`onEdit` / `onReload` は提供しない。状態には文字も付け、開閉・承認・却下をキーボードで操作できるようにする。

## 3. 記憶の形式と同期

対象サイト・ライブラリ・任意の `baseFolder` を端末の `data/memory/` に対応付ける。新規設定ではライブラリは `Shared Documents`、基点は空。チーム用の例は `General/copilot-hub-memory`。保存済みのライブラリ名を引き継ぐ。基点はライブラリからの相対パスで、全ファイル操作と列挙に同じルートを使用する。同期後の基点変更には別のデータ領域を使う。チームメンバーは SharePoint の継承権限に従って記憶を閲覧・編集できる。正本の取り込みには差分承認を使う。フォルダー初期化はライブラリの存在を確認し、基点の各階層と以下の六つのフォルダーを親から順に作成する。再実行時は存在するフォルダーを再利用する。

| 領域 | 内容と書き込み権限 |
|---|---|
| `canonical/` | 全ロールが参照する `CONTEXT.md`（現状）、`RULES.md`（恒常ルール）、`INDEX.md`（索引）。モデルが提案できる対象は CONTEXT のみ。RULES は本人による UI 編集に限る。すべての正本変更は本人が行単位 Diff を承認して確定する。 |
| `inbox/` | `YYYY-MM-DD_<role>[_話題].md` の見出し＋箇条書き形式。例は `- 事実（2026-11-29 09:30）：月次レビューは経理が担当する。`。1 行 1 事実とし、出典スレッド・候補 ID は台帳に保持する。新規ファイルは話題欄の末尾に端末 ID と永続連番を含める（例 `2026-11-29_review_月次-pc01-00042.md`）。 |
| `archive/` | 取り込み済み inbox と正本の旧版を保存する。 |
| `curator/` | スキル定義 `SKILL.md` と `references/expiration_logic.md` を置く。棚卸しレポートは `curator/reports/YYYY-MM-DD.md` に保存する。 |

**承認と同期。** 本文の SHA-256 は改行を LF、文字を NFC に正規化し、BOM なし UTF-8 にして計算する。承認対象には現行正本のハッシュ、ファイル ID、提案本文を結び付ける。承認時にサーバーで現行版と差分を再照合し、ファイル ID・現行版・提案版を束ねた Diff の `expectedHash` が一致する場合だけ適用する。相違があれば新しい Diff で再承認を求める。

- inbox は端末で連番と送信待ち記録を一緒に確保し、上書き禁止で新規作成する。応答消失時は同じ名前を再読し、ハッシュ一致なら完了とする。
- 正本はローカル確定を先に保存し、取得済み ETag を指定して同期する。412 では手元の承認版とリモート版を両方保存し、本人が Diff で採用版を選ぶ。リモートを更新するときは選択時の ETag を使い、再競合なら再び選択を求める。起動時・手動同期時はリモートの更新を取得し、未同期の手元版は保全する。通信断や権限不足を削除として扱わない。

**REST アダプター。** 登録済みのサイト・本人を照合した SharePoint タブで、固定関数へ CDP の `Runtime.callFunctionOn` で値を渡し、同一オリジンの fetch を実行する。Cookie と Digest はタブ内に留める。

1. すべての fetch に `redirect: 'manual'` を指定する。`opaqueredirect`、401、認証要求ヘッダー付き 403 は `AUTH_REQUIRED` とする。タブ再読込で SSO サイレント再認証を試し、サイト・本人を再照合する。確認できなければ本人に再ログインを依頼する。認証要求のない権限不足では停止する。
2. 変更要求には `POST {site}/_api/contextinfo` の FormDigestValue を `X-RequestDigest` として有効期間内だけ使い、失効確認時に一度再取得する。ファイルのメタデータと ETag は `/_api/web/GetFileByServerRelativePath(decodedUrl=…)`、本文は `/$value` から取得し、取得中の版変更は再読する。パスは許可ルート配下に限定し、OData 引用符と URL をエスケープする。
3. 新規作成は `overwrite=false`。更新は `/$value` への POST に `X-HTTP-Method: PUT` と `If-Match: <ETag>` を付ける。古い ETag で原文を保持して 412 を返すことを実機で確認する。条件が効かなければ `/_api/v2.0/drives/.../content` の条件付き更新、または CheckOut → 再読照合 → Upload → CheckIn を検証し、競合を検出できた経路だけを使う。[ファイル REST 仕様](https://learn.microsoft.com/en-us/sharepoint/dev/sp-add-ins/working-with-folders-and-files-with-rest)
4. 429/503 は Retry-After に従って再予約する。書き込み結果が不明なら再読・照合してから再試行する。

## 4. ロール実行と Edge 制御

既定の `mode: "single"` は 1 ロールで回答する。本人が `"reviewed"` を選んだときは、司令役が受入条件を作り、実装役が案を作り、独立したレビュー役が依頼原文・受入条件・成果物を評価する。レビューに実装役の自己評価は渡さない。司令役が指摘を採否し、修正は既定で 1 往復まで。

**1 ステージにつき新規会話を開く。** サーバーがステージに必要な文脈を全量注入し、スレッド・run・ステージに会話参照、入力版、成果物版を対応付ける。`config/roles.json` にロール規約、許可ツール、規約・記憶・成果物・履歴要約それぞれの入力文字数予算と `CONTEXT.md` の上限を定義する。プロンプトにはロール規約、依頼原文と受入条件、必要な引用・成果物・履歴要約、出力契約を含める。超過時は送信前に引用範囲や要約を見直し、必須の依頼・規約・契約が収まらなければ停止する。注入した記憶の版と行範囲を記録する。引用文やツール結果はデータとして扱う。Copilot 側に残る会話履歴は本人が手動整理する。

CDP 実行枠は 1。空いた枠には **対話 → ツール照会 → 同期** の順で割り当て、承認・ポーリング待ちの間は解放する。`queued → running` から、完了は `done`、失敗は `failed`。承認待ちは `waiting_user`、遠隔結果待ちは `waiting_remote` に移し、承認・照会時刻到来で再び `queued` に戻す。生成中の取消は停止ボタン押下 → 停止確認 → 当該会話を破棄扱い → `cancelled`。送信前の取消は直ちに `cancelled`。停止確認不能や再起動後に送信成否が不明な場合は `needs_attention` とし、本人の照合後に再開する。

**出力契約。** 利用者向け本文を素の Markdown で返し、機械可読部だけを末尾の単一 JSON コードブロックに置く。

```json
{"hub":1,"run":"r9","memory_candidates":[],"tool_calls":[{"name":"teams.post","args":{"channelKey":"general","text":"確認をお願いします"}}]}
```

生成中は暫定表示だけを行う。完了後、対象回答の最後の内容要素が JSON フェンス由来の `<pre><code>` の場合だけ、その `code.textContent` を JSON として読む。サイズを制限し、Zod で `hub: 1`・配列・要素数・引数を検証し、run ID とロール別許可を照合してから候補と提案を登録する。途中のコード例は本文として扱う。末尾ブロックが欠けたらアクションなしの回答として採用する。不正・別 run のブロックからは何も登録しない。修復依頼は任意。本文には共通の DOM→Markdown 変換器を一つ使い、見出し・リスト・リンク・引用・コード例・末尾ブロックの切り分けを匿名化 DOM fixtures で回帰テストする。

**送信と完了の識別。** `selectors.ja.json` に入力欄・送信・停止・回答・モード・会話識別子と `errorBanner` / `throttled` / `citation` を定義する。role・アクセシブル名、安定属性の順に照合し、複数一致では停止する。会話と回答末尾を記録し、`Input.insertText` で投入した後に空白を正規化した入力全文と選択モードを照合する。一致時のみ送信ボタンを一度クリックし、連続送信には config の最小間隔を適用する。新規の本人発言に続く回答を追跡し、停止ボタンの出現と消滅、または対象回答のコピー操作の出現を確認し、本文が連続して安定した段階で採用する。入力欄は M365 のエディター ID と Lexical 属性、回答は markdown-reply や応答要素を優先する。クリップボードは読まず、対象回答の DOM とテキストを取得する。エラー・制限表示・未知 DOM・タイムアウト・会話不一致で停止する。半自動では本人が依頼をコピーして Copilot に送り、最終回答を貼り付ける。貼付テキストの末尾フェンスを分離した後は同じ検証・承認経路に戻る。

## 5. Power Automate のツール実行

ツール名と引数は固定カタログで定義する。初期候補は `teams.post`（許可チャネルへの投稿）、`outlook.send`（許可宛先への送信）、`sharepoint.createItem`（指定業務リストへの追加）。各フローで使う標準コネクタは [SharePoint](https://learn.microsoft.com/en-us/connectors/sharepointonline/)・[Microsoft Teams](https://learn.microsoft.com/en-us/connectors/teams/)・[Office 365 Outlook](https://learn.microsoft.com/en-us/connectors/office365/)。

1. サーバーが提案を検証し、ツール名・実行者・宛先キー・本文または業務項目をカードに表示して凍結する。宛先指定として `ArgsJson` に渡すのは `channelKey` / `recipientKey` のみ。本文などの操作データはツールごとの固定スキーマに従う。本人が承認したときだけ要求・承認時刻・実行キー・内容ハッシュを同じトランザクションに保存する。
2. SharePoint タブから `AgentToolQueue` に要求を作成する。列は一意の `RequestId`、`Tool`、プレーンテキストの複数行列 `ArgsJson` / `ResultJson`、`PayloadHash`、`ExpiresAt`、`Status`、`ErrorCode`。`PayloadHash` はサーバーが承認済み内容と事後照合するために使う。`ExpiresAt` は承認時刻から 20 分以上先の UTC 時刻とする。通信断・重複キー時は同じキーで行と内容を確認する。
3. 本人用に限定する場合はリストの権限継承を解除して本人と所有者に制限し、「項目が作成されたとき」のトリガー条件を `Author = 本人` とする。書き込み権限のある本人は直接要求を作成できるため、フローは本人の接続で動き、実行前に作成者・入力・期限（`utcNow()`）を検証する。宛先キーから実 ID への解決と許可リストはフロー内の Switch に固定し、未知キーを拒否する。`sharepoint.createItem` の対象もフロー内の固定 GUID 表にあるリストだけとする。添付は後続フェーズ。
4. フローの並列度は 1。行を再取得し、`Pending` のときだけ ETag 指定で `Running` に更新して実行する。DLP が「SharePoint に HTTP 要求を送信」を制限する場合は、単一フロー・並列度 1 で状態を再読し「項目の更新」を使う。非冪等操作の自動再試行は無効とし、結果 ID と `Succeeded / Failed / Unknown` を同じ行へ記録する。
5. UI に「通常 1〜5 分」と表示する。行作成から 20〜30 秒後に初回照会し、以後 30〜60 秒間隔で確認する。15 分で照会をタイムアウトし、`needs_attention` に移す。取消・タイムアウト後も投入済み要求は実行され得る。結果不明時は同じ行や送信先を照合し、再投稿しない。サーバーが確認したフロー最終成功時刻を認証済みの `/health` に表示し、90 日間の未使用による無効化の確認に使う。

## 6. ローカル API と SSE

API は同一オリジンの `/api/v1` 配下。未認証の `GET /health` は生存情報のみ。それ以外の業務 API は読み取り・SSE を含めセッション必須とし、更新には CSRF トークンも要求する。非同期受付は 202 と対象 ID、競合は 409 と現行版、不正入力は 422。エラー本文は `{code,message,retryable,requestId}`。

| メソッド・パス | 契約 |
|---|---|
| GET /threads、POST /threads、GET /threads/:id、DELETE /threads/:id | 一覧、新規作成、履歴・実行・承認のスナップショット、ローカルスレッド削除。実行中の削除は 409。 |
| POST /threads/:id/runs | `{clientRequestId,text,mode?}` を受け付け、既定は single。応答は `{runId,status}`。同一キー・同一内容は同じ run を返す。 |
| POST /runs/:id/cancel、POST /runs/:id/manual-response、POST /runs/:id/resume | 取消、最終回答の手動入力、保留の解除。対象ステージ・状態・版を照合し、遠隔結果の再照会には既存の要求 ID を使う。 |
| GET /memory/tree、GET /memory/file、POST /memory/proposals | ファイルは不透明な ID で指定。編集案は `{fileId,baseHash,proposedText}`。 |
| POST /memory/proposals/:id/decision | 本人が Diff を確認し `{decision,expectedHash}` を送る。承認時に提案と現行正本の版を再照合する。 |
| POST /sync/init-folders | 保存済みのサイト、ライブラリ、基点で初期化。実行枠を排他取得し、完了時に root と created・existing のパス一覧を返す。 |
| POST /sync、GET /sync/status、POST /sync/conflicts/:id/resolve | 同期受付、進捗・競合一覧、競合の採用版選択。解決時は選択した Diff の expectedHash とリモート ETag を照合する。 |
| POST /approvals/:id/decision | `{decision,expectedHash,version}`。本人・内容・期限・未処理を照合し、一度だけ確定。 |
| GET /settings、PATCH /settings | 実行・同期設定の取得と検証付き更新。 |
| GET /health、GET /events | 認証済み health は端末・タブ・キューとフロー最終成功時刻を返す。events は UI タブごとに 1 本で全スレッドを配信する。 |

イベント例（1 件ごとに空行で終端）。

```text
id: 184
event: run.stage
data: {"v":1,"threadId":"t7","runId":"r9","stage":"review","status":"running"}

```

イベント種別は `run.stage`、`message.snapshot`（messageId・revision・その時点の全文。DOM の書き直しにも対応）、`tool.status`、`approval.required`、`memory.diff`、`sync.status`、`cdp.status`、`run.finished`。単調増加 ID のイベントを状態更新と同時にコミットしてから配信する。15 秒間無通信でハートビート。再接続のカーソルは `Last-Event-ID` を優先し、初回は一覧スナップショットに含めた同時点のカーソルを `after` で渡す。クライアントは重複 ID を無視する。保持期間外は接続を閉じ、クライアントがスナップショットと新しいカーソルを取得する。生成中の全文スナップショットは 300〜500 ms ごとに間引き、最終版は即時配信。SSE は圧縮対象から外す。

## 7. セキュリティと配布運用

- サーバーは `127.0.0.1` のみに bind する。Host は `127.0.0.1:<port>`、Origin は `http://127.0.0.1:<port>` の完全一致とし、localhost 別名は使わない。Origin を送らない同一オリジンの読み取りは Host とセッションで検証し、更新時は Origin を必須とする。CORS は開放しない。
- ローカル UI は通常の Edge プロファイルで開く。起動時に一度だけ使えるトークンを URL フラグメントで渡し、数十秒で失効させる。交換時に HttpOnly・SameSite=Strict の短命セッションと CSRF トークンを発行し、直後に `history.replaceState` でフラグメントを消す。UI は `Content-Security-Policy: default-src 'self'` を返し、Markdown のリンクは http(s) のみ許可する。生 HTML・外部画像自動取得・任意のファイル参照は無効とする。
- 組織が CDP を許可し、当該端末のローカルプロセスを信頼できる環境で使用する。自動操作専用 Edge はループバック CDP 接続を使い、`--user-data-dir="%LOCALAPPDATA%\copilot-hub\edge-profile"` に固定する。このプロファイルでローカル UI を開かない。本人が組織アカウントでのログイン・MFA を完了し、操作前にオリジン・サイト・本人・対象タブを照合する。`Runtime.evaluate` への値の文字列連結は禁止し、固定関数に `Runtime.callFunctionOn` 等で値を渡す。
- SharePoint はサイト設定だけでも専用タブを開く。Copilot は自動化有効時に同じ専用プロファイルの別タブを開く。既存ポートを発見した場合、ブラウザーの起動引数から専用プロファイル・ポート・ループバックを照合する。重複タブを検出すると操作を止める。専用 Edge は `--enable-automation` により起動引数を照合でき、自動テスト ソフトウェアによる制御を示す情報バーが表示される。`--remote-debugging-address=127.0.0.1 --remote-debugging-port=<設定値> --no-first-run --new-window` と `--disable-features=CalculateNativeWinOcclusion`、`--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling` を指定し、スリープタブを無効化するか両サイトを除外する。背面・最小化時の完了検知と SharePoint 応答を §8 で確認する。
- 端末データは ZIP 展開先から分離し、`%LOCALAPPDATA%\copilot-hub\data\` に DB と Markdown を保存する。データの実パスが UNC または `%OneDrive%` / `%OneDriveCommercial%` 配下なら起動を拒否する。SQLite は WAL と `busy_timeout` を設定する。本人専用 ACL、端末暗号化、適用される保持期間を適用し、ZIP・診断ログに会話本文・認証情報・プロファイルを含めない。監査には操作 ID・対象・段階・承認版・結果を記録し、退避版の保持期間と個別ライブラリの共有権限を明示する。
- 型検査 → Vite ビルド → esbuild の Node 向け CJS バンドル → 公式 node.exe の署名・配布元ハッシュ確認 → ZIP 作成。サーバーは `__dirname` 基準の絶対パスで web・config を解決する。ASCII の `start.cmd` で次を実行する。同梱 node.exe が端末のアプリ制御で起動できなければ、必要な組み込み SQLite を備えた端末に導入済みの Node.js 24 で `server/index.cjs` を起動する。

```bat
@echo off
cd /d "%~dp0"
"runtime\node.exe" "server\index.cjs"
if errorlevel 1 pause
```

更新時は停止後に data をバックアップし、新版を展開する。DB 移行失敗時は旧プログラムと更新前データを対で復元し、投入済み要求は RequestId で照合する。二重起動は既存インスタンスへ案内する。セレクタには言語・テスト日・版を記録する。

## 8. 開発順序と受入条件

**着手時の実機検証（6 点）**。いずれも配布先の管理端末・テナントで確認する。本設計時点では未検証。

1. 専用プロファイルで組織アカウントでのログイン・条件付きアクセスを通し、新規会話と送信後の会話を識別できる。
2. 実際の回答で末尾 JSON を抽出し、本文のリンク・リスト・コード例を DOM→Markdown 変換後も保てる。末尾ブロック欠落でも回答を採用できる。
3. 背面・最小化中も Copilot の生成完了と SharePoint の応答を取得できる。
4. SharePoint で古い ETag の条件付き更新が両版を保全する。代替経路を使う場合も競合を検出できる。
5. 対象本人の権限と DLP 設定で標準フローが起動し、許可先への操作と結果記録が完了する。
6. 会社管理 PC の標準ユーザーで同梱 `node.exe` から空の Hono アプリを起動し、ループバックで応答を得る。

| MVP の実装順 | 受入条件 |
|---|---|
| 1　単一ロールの会話 | 新規送信、逐次表示、停止確認、ローカル履歴の復元ができる。切断後の二重送信を防ぐ。 |
| 2　記憶同期 | inbox 新規作成と正本の Diff 承認が通る。オフライン編集後に 412 を再現し、両版から選べる。記憶の基点とキューの共有範囲を確認する。 |
| 3　明示選択の reviewed | 同時 CDP 実行数の最大値が 1。ステージごとの入力と独立レビューの範囲を照合できる。 |
| 4　Power Automate | テスト用チャネルで却下時は行 0 件。承認時は一度だけ投稿され、応答消失時も同じ要求を照会できる。 |
| 5　ZIP 配布 | 空白・日本語を含む展開先から起動でき、更新前のスレッドと未同期記憶を復元できる。 |

**後続フェーズ。** curator の A/B/C 自動化、英語セレクタ、archive 処理の段階再開、三者マージ・接頭辞マージ・改名追跡、狭幅ドロワー、SSE の `reset` イベント、配布ファイルのハッシュ一覧、ツールの添付対応、CDP の `--remote-debugging-pipe` を対象とする。
