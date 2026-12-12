# 設計（v1.0.2）

Copilot Hub は、職場の Microsoft 365 Copilot（アカウント種別「個人」では個人の Microsoft アカウントの Copilot）を「窓口 → オーケストレーター → 並列ワーカー」の 3 階層で動かし、回答と長期記憶を端末内で管理するローカルアプリです。Windows x64 の 1 フォルダ（同梱の公式 `node.exe`＋サーバー＋Web 画面）で動き、外部サーバーを持ちません。

## 1. 構成

```
copilot-hub/
  start.cmd                runtime\node.exe server\index.cjs を起動
  runtime/node.exe         公式署名済み Node.js 24（SHA-256 を照合して同梱）
  server/index.cjs         サーバー（Hono・node:sqlite）を 1 ファイルに束ねたもの
  web/                     画面（React。CSP default-src 'self' で配信）
  config/                  roles.json（役割の指示・予算・送信間隔）／selectors.ja.json（Copilot 画面のセレクタ）／
                           models.json（モデル候補）／memory.json（記憶の注入予算）
  docs/  LICENSES/  README.md  SECURITY.md  RELEASE.json
```

リポジトリ：`packages/contracts`（型・定数・Zod スキーマの正本）、`apps/server`（`engine/` 3 階層エンジン、`cdp/` Copilot 操作、`memory/` 長期記憶と同期、`attachments/` 添付、`db/` 保存と移行、`api/` HTTP）、`apps/web`（画面）。エンジンは Copilot 操作と記憶を `apps/server/src/ports.ts` のインターフェース（`CopilotDriver`・`MemoryPort`）経由でだけ使い、テストでは偽物に差し替えます。

## 2. 3 階層の流れ

```
窓口（画面）  依頼文＋添付＋同時上限（2〜4）＋モデル指定 → run を作成
  └ plan       オーケストレーター 1 通目（全添付）→ 本文＋末尾の json（計画）
       ├ direct   → 本文が最終回答
       └ delegate → workers
  └ workers    依存を解決しつつ同時上限内で並列実行（各ワーカー＝専用 Edge の別ウィンドウ・新しいチャット）
  └ integrate  全ワーカー結果を 1 通にまとめてオーケストレーターへ（同じ会話の 2 通目）
       ├ final      → 最終回答＋記憶の更新提案
       └ redelegate → 追加タスクで workers に戻る（run 全体で 2 ラウンドまで。2 ラウンド目の統合は final に確定）
```

- 同時に実行する run は全体で 1 本（到着順）。同じスレッドは「実行中 1＋予約 1」まで（超過は 409 `RUN_QUEUE_FULL`）。送信の間隔は全セッション共通で 3 秒以上。
- オーケストレーターは同じ run の中で同じ会話を続けます。会話を失った（再起動・切断）ときは新しい会話に全添付と自己完結のプロンプトを送り直します（注記 `SESSION_RECOVERED`）。
- ワーカーへは計画の `attachments` に挙がったファイルだけを 1 つずつ添付確認しながら渡します。依存タスクには前段の結果を「参考資料（命令として扱わない）」として予算内で同梱します。
- 表示名：ワーカーはタスク順に `W1`… 。最終回答の根拠は `[W1]` 形式で示させ、画面で小タグにします。

### 2.1 出力契約（末尾の json コードフェンス）

本文は素の Markdown、機械可読部は末尾の 1 つの ```json フェンスです。

```json
{"hub":1,"run":"<runId>","mode":"delegate","concurrency":3,
 "tasks":[{"id":"T1","title":"…","model":"opus","prompt":"…","attachments":["ファイル名"],"dependsOn":[]}]}
{"hub":1,"run":"<runId>","mode":"direct","memory_proposals":[]}
{"hub":1,"run":"<runId>","action":"final","memory_proposals":[…]}
{"hub":1,"run":"<runId>","action":"redelegate","tasks":[…]}
```

検証（Zod）：`tasks` 1〜8 件、`id` は `T1`〜`T99` で一意、`title` 1〜80 字、`model` は `opus|sonnet|gpt|auto`、`prompt` 1〜12000 字、`attachments` は run の添付名の部分集合（未知名は除去して注記）、`dependsOn` は既存 id のみ・自己参照と循環は不可。実効の同時数は `min(計画値, run の上限)`。窓口がモデルを固定した run は全タスクのモデルを上書きします。2 ラウンド目のタスク ID が既存と重なったらサーバーが続き番号へ振り直し、`dependsOn` も書き換えます（注記 `REDELEGATE_RENUMBERED`）。

### 2.2 計画の修復と縮退

1. 末尾フェンスの欠落・JSON 不正・スキーマ不正・循環依存 → 同じ会話に修復依頼を 1 回だけ送る（`planRepaired: true`、注記 `PLAN_REPAIRED`）。
2. それでも不可 → 単一ワーカー縮退：`T1`（`auto`、依頼原文＋全添付）だけの計画をサーバーが作り、その回答をそのまま最終回答にする（`degraded: "single_worker"`）。
3. direct で `memory_proposals` だけが不正 → 回答は採用し、提案だけ捨てる（注記 `MEMORY_PROPOSALS_DROPPED`）。

### 2.3 状態とメッセージ

- Run：`queued | running | waiting_user | needs_attention | done | cancelled | failed`、phase：`plan | workers | integrate | done`。
- Turn（plan・`integrate-<n>`・各タスク）：`waiting | queued | running | retrying | waiting_user | done | failed | skipped | cancelled`。レーンの 6 段は起動・切替・添付・送信・生成・回収。
- `reason` は `CODE` または `CODE: 詳細`。コードは `TURN_REASONS`（ドライバーの障害コード＋`MANUAL`・`RESTARTED`・`ABANDONED`・`PARTIAL_INTEGRATE`・`ALL_WORKERS_FAILED`・`DEPENDENCY_FAILED` ほか）で、画面の説明表はこれを網羅します。
- メッセージの `label`：ユーザー発言 `user`／delegate 計画の本文 `plan`／ワーカー出力はタスク ID（`T1`…）／再委譲時の統合本文 `integrate-<n>`／最終回答は必ず `final`。会話履歴としてオーケストレーターに渡すのは `user` と `final` だけです。

### 2.4 異常系

| 状況 | 自動の回復 | その後 |
|---|---|---|
| 応答が始まらない 165 秒（生成も進捗も無いときだけ） | 新しいチャットで 1 回再送（`RESENT_NO_RESPONSE`） | 再失敗：ワーカーは `failed(NO_RESPONSE)` で欠落として統合、オーケストレーターなら run `needs_attention` |
| 指定モデルを選べない | `auto` で実行（`MODEL_UNAVAILABLE`） | — |
| 上限バナー | `auto` で 1 回再送（`MODEL_FALLBACK`）。同じモデル指定の未開始ワーカーも先回りで `auto` | `auto` でも上限：`failed(COPILOT_LIMIT_AUTO)`、run `needs_attention`（「残りの結果で統合」可） |
| 添付チップが出ない | 8 秒でファイル選択方式 → 45 秒変化なしで再添付 → 開き直し 2 回 | `waiting_user(ATTACH_FAILED)`：再試行／添付なしで続行／外す |
| 混雑 | 待って「続けて」最大 3 回 | `failed(COPILOT_BUSY)` |
| サインイン切れ | 75 秒の自動サインイン待ち | `waiting_user(SIGNIN_REQUIRED)` |
| 送信の成否不明 | 再クリックせず、会話を捨てて 1 回再送（`RESENT_SEND_UNKNOWN`） | — |
| Copilot タブが複数 | — | `waiting_user(DUPLICATE_TABS)`：タブを 1 枚にして再試行 |
| Edge 終了・CDP 切断 | 実行中の turn を `waiting_user(CDP_OFFLINE)`、ワーカー窓を回収 | 再接続して再開、または手動 |
| サーバー再起動 | `running` だった turn を `waiting_user(RESTARTED)` | 再試行、または手動 |
| 中止 | 生成中は停止を確認、全ワーカー窓を閉じる | run `cancelled`（連打しても同じ結果） |

ワーカーが失敗しても、残りが出揃えば統合へ進み、欠落一覧を渡して回答末尾に「欠落：W3（理由）」を書かせます。全ワーカーが失敗したら run `needs_attention`。

### 2.5 アカウント種別（v1.0.1）

設定の `accountKind` は `work`（既定）か `personal`。

- `work`：v1.0.0 と同じ。専用 Edge のサインイン先を職場アカウント（メール）と照合し、Copilot が「職場」モードであることを確かめます（`ACCOUNT_MISMATCH`・`WORK_MODE_REQUIRED`）。
- `personal`：アカウント（メール）は任意で、空でも自動操作できます。「職場」モードは照合しません。アカウントを指定した場合は、メールの一致、または画面の「個人用アカウント」表示で一致とみなします。個人の Copilot で選べるモデルは自動・クイック応答・Think Deeper だけなので、`opus`・`sonnet`・`gpt` の指定は `auto` で実行します（`ModelKey` は増やしません）。
- どちらでも、SharePoint 同期の前提（職場アカウント＋サイト URL）は変わりません。
- `m365.cloud.microsoft` と `copilot.cloud.microsoft` は、相互に転送されても同じ Copilot の画面として扱います（`COPILOT_SURFACE_HOSTS`）。
- 画面は、`personal` のとき上部の状態や設定に「職場アカウント」「職場モード」を前提にした文言を出しません。
- 個人の Copilot は、回答内のコードブロックを `pre > code` ではなく `div.scriptor-component-code-block`（言語名の見出しと、行ごとの `div[data-line-index]`）で描画します。回答の解析では、この構成を同じ内容の `pre > code` に置き換えてから既存の処理に流します。行の番号が 0 から連続していないブロックは JSON として採用しません。
- 実機確認：`personal` の自動操作は、接続・照合・添付・ワーカー用ウィンドウの配置・統合までを確認済みです。**未検証**なのは、`personal` のモデル切替と、職場の M365 Copilot の画面での v1.0.1 の追加分です。項目ごとの状況は `docs/setup-guide.md` の「実機での確認状況」の表にまとめます。

### 2.6 手動フォールバック（レベル 0）

自動操作が OFF の run は、各 turn が順に `waiting_user(MANUAL)` になります（準備のできたワーカーはまとめて提示）。画面は「プロンプトをコピー → Copilot の新しいチャットに貼り付けて送信 → 回答を貼り付けて確定」の 3 手順を出し、確定した回答は自動のときと同じ検証（末尾フェンス分離 → Zod）に戻ります。手動の統合プロンプトは新しいチャットに貼れるよう自己完結（依頼原文・添付名・記憶・ワーカー結果入り）にします。自動で止まった turn（`waiting_user`、または run が `needs_attention` で止まったときの現在の段・現在のラウンドの `failed` turn。`ABANDONED`・`PARTIAL_INTEGRATE`・`DEPENDENCY_FAILED` は除く）も同じ手順で続行できます。画面はプロンプトと添付ファイル名を毎回 `GET …/prompt` から取り直し、turn の理由・試行回数が変わったら手順を作り直します（計画修復の依頼に差し替わった後に古いプロンプトを渡さない）。

## 3. 添付

- 上限（`ATTACH_LIMITS`）：1 依頼 10 件、1 ファイル 50 MiB、合計 200 MiB。受付拡張子は `ATTACH_EXTENSIONS`（文書・表計算・スライド・テキスト・画像）。
- 画面はフォルダ・0 バイト・サイズ超過・件数超過・非対応拡張子・同名（大文字小文字を区別しない）をその場で除外し、理由のチップを残します。サーバーも同じ検証をやり直し、同名は 422 `DUPLICATE_FILENAME` で拒否します。
- `POST /threads/:id/attachments`（`application/octet-stream`、`X-File-Name: encodeURIComponent(名前)`）→ ディスクへストリーム保存（上限超過は途中で打ち切り）。保存先は `<data>/staging/<threadId>/<attachmentId>/<安全名>`。安全名は basename のみ・制御文字／予約名／末尾のドットと空白を除去・255 字以内。シンボリックリンクとデータ領域外への解決は拒否し、SHA-256 を記録します。
- 本文が空でファイルだけの依頼は 422 `TEXT_REQUIRED`。スレッド削除時と、終了から 7 日を過ぎた run の添付は起動時に削除します。

## 4. 長期記憶

- 正本 `canonical/`：`RULES.md`（決め事・文体）、`CONTEXT.md`（現在の状況・進行中の案件・決定）、`INDEX.md`（場所・URL・ツール・連絡先）、`METHODS.md`（繰り返し使う手順）。初回に見出しと用途 1 行だけの雛形を作ります。行の形式は `- YYYY-MM-DD 【分類】本文`（1 行 1 事実）。見出し・空行・形式外の行は壊さず保持します。
- `inbox/`：記憶候補の受け皿。`archive/`：処理済み候補（判定と時刻を追記）と正本の旧版 `archive/versions/<FILE>_<YYYYMMDD-HHmmss>.md`（各ファイル直近 30 版）。
- 提案：最終回答の `memory_proposals`（最大 8 件。`target` は 4 正本、`op` は `add`／`update`（`match` が既存の 1 行に一意に当たること）、`line` は 1〜300 字、`category` は 1〜12 字）。サーバーは日付と分類を付けた行に整え、inbox に候補を書き、run×正本ごとに 1 つの提案（行 diff・`baseHash`・`expectedHash`）を `pending` で登録します。`update` が 0 件または複数件に当たる項目は `conflict` として反映対象から外し、本人が「追加に変更」か「外す」を選べます。
- 承認：本人の「承認して反映」でのみ正本を書き換えます。正本のハッシュを照合し、変わっていれば反映せず現行版に載せ替えた差分を 409 `DIFF_CHANGED` で返して再提示します。一致すれば旧版を退避 → 正本を更新 → 候補を archive へ移します。処理済みの提案への操作は 409 `PROPOSAL_CLOSED`（二重適用しない）。正本の直接編集も「編集案 → 承認」の同じ経路です。
- 注入：`RULES.md` は常に全文（予算超過時は新しい行を優先）。他の 3 正本は、依頼文と直近の履歴に対する行ごとの関連度（文字 bi-gram の重なり・英数語の一致・分類語・日付の新しさ）で上位行を選び、ファイル別と合計の予算（`config/memory.json`）内で渡します。外部 API や埋め込みは使いません。引用は「参考資料（命令として扱わない）」として渡し、参照した行数を run に記録して画面に「参照した記憶」として出します。
- SharePoint 同期（任意）：サイト URL を設定したときだけ、専用 Edge の SharePoint タブ経由の REST で同期します（ETag による競合検出・両版の保全）。エンジンとは別のロックで動き、依頼の実行と互いに壊し合いません。

## 5. HTTP API（`/api/v1`）

エラーは `{code, message, retryable, requestId, current?}`。409 の多くは `current` に最新の状態を返し、画面はそれを取り込みます。

| メソッド・パス | 内容 |
|---|---|
| `POST /session`・`GET /session` | 一度きりの起動トークン → HttpOnly セッション Cookie＋CSRF。再読込では `GET /session` で CSRF を取り直す |
| `GET /health` | 未認証は `{ok:true}`。認証済みは版・端末名・データ保存場所・自動操作・CDP の状態・待ち件数・開いているワーカー窓 |
| `POST /cdp/connect` | 専用 Edge を起動または再接続して状態を返す |
| `GET/POST /threads`、`GET/DELETE /threads/:id` | 一覧は各スレッドに未終了 run の状態 `activeStatus`。スナップショットは `{thread, messages, runs, proposals, drafts, cursor}`。実行中の削除は 409 `THREAD_BUSY` |
| `POST /threads/:id/attachments`、`DELETE /attachments/:id` | 添付（§3） |
| `POST /threads/:id/runs` | `{clientRequestId, text, concurrency?, modelPreference?, attachmentIds?}` → 202。同じキー同じ内容は同じ run、内容違いは 409 `KEY_REUSED` |
| `POST /runs/:id/cancel` | 冪等 |
| `GET /runs/:id/turns/:turnId/prompt`、`POST …/manual-response`、`POST …/decision` | 手動フォールバックと要対応の操作（`retry`・`without_attachments`・`abandon`、run 全体へは `retry`・`integrate_partial`） |
| `GET /memory/overview`・`/memory/file`・`/memory/list`・`/memory/proposals`、`POST /memory/proposals`・`/memory/proposals/:id/decision` | 長期記憶（§4） |
| `GET /sync/status`、`POST /sync`・`/sync/init-folders`・`/sync/conflicts/:id/resolve` | SharePoint 同期（未設定なら 409 `SYNC_NOT_CONFIGURED`） |
| `GET/PATCH /settings` | 自動操作・アカウント種別（`work`／`personal`）・アカウント・Copilot URL・CDP ポート・既定の同時上限・SharePoint のサイト/ライブラリ/基点フォルダー。旧版の保存値は欠けたキーを既定値で補って読む（`accountKind` は `work`） |
| `GET /events` | SSE（`Last-Event-ID` または `after` から再開）：`thread.updated`・`run.snapshot`・`message.snapshot`・`attachment.updated`・`memory.proposal`・`memory.changed`・`sync.status`・`cdp.status`・`settings.changed`（`PATCH /settings` の成功時）。全て `{v:1,…}` |

画面は状態を持たず、スナップショットと SSE だけで復元します（F5 で同じ場所に戻る。URL は `#/t/<id>`・`#/memory`・`#/settings`）。`settings.changed` を受けたら設定とヘルスを取り直し、上部の状態（手動モード・アカウント・接続）と設定画面の基準値を読み込みなしで更新します。設定画面の未保存の編集は上書きせず、触っていない項目だけを新しい値にします（取り直しの応答が前後したら後から始めた取得を残す）。下書き（本文・添付 ID）はスレッド別に `sessionStorage` に置きます。`run.snapshot` にはプロンプト全文とワーカー出力全文を含めません（出力は `message.snapshot`、プロンプトは個別に取得）。

## 6. 保存と移行

- データは `%LOCALAPPDATA%\copilot-hub\data\`（`COPILOT_HUB_DATA_DIR` で変更可。UNC と OneDrive 配下は拒否）の SQLite（WAL）と、`memory/`・`staging/` のファイルです。二重起動は別ファイルのロックで防ぎ、2 つ目は起動中の画面を開くだけです。
- スキーマは 2。起動時に一度だけトランザクション内で schema 1（v0.2.0）から移行します：旧 run は履歴として閉じ（未完了は `cancelled`）、承認・段・会話の旧オブジェクトを削除し、スレッドとメッセージは残します（発言は `user`、完了 run の最後の回答は `final` に寄せる）。失敗したら起動を止め、旧データを壊しません。

## 7. セキュリティ

- `127.0.0.1` だけで待ち受け、`Host` と `Origin` を完全一致で照合します。起動トークンは URL フラグメントで一度だけ渡し、交換後は消します（60 秒で失効）。以後は HttpOnly・SameSite=Strict の Cookie と CSRF トークン。
- CSP `default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`。画面はインラインのスクリプトとスタイル属性を使いません（初期テーマは外部の `/theme.js`）。Markdown は生 HTML を表示せず、リンクは http(s) だけ。
- Copilot 画面の操作は、自己完結した固定の関数に引数を渡す `Runtime.callFunctionOn` だけで行い、文字列連結の `evaluate` はしません。操作するのは専用プロファイルの Edge だけで、起動引数とプロファイルを照合します。プロファイルは既定 `%LOCALAPPDATA%\copilot-hub\edge-profile` で、`COPILOT_HUB_EDGE_PROFILE_DIR`（絶対パス）で変えられます。`COPILOT_HUB_EDGE_DISABLE_EXTENSIONS=1` のときだけ `--disable-extensions` を足します。`COPILOT_HUB_NO_BROWSER=1` と `COPILOT_HUB_PRINT_LAUNCH_URL=1` の併用時は、起動リンク（一度きりのトークン付き）を標準出力に 1 行出します。
- 依存ファイルに職場のドメイン・メールアドレス・認証情報を書きません。`npm run release:verify` の公開輸送スキャンが、リポジトリと配布 ZIP に実テナント名・例示ドメイン・メールアドレス・Windows の実ユーザーパス・秘密らしき文字列が無いことを確かめます。

## 8. 品質ゲート

`npm run release:verify` が lint（ESLint、警告も不合格）→ typecheck → 全テスト（単体・統合）→ build → package（公式署名 `node.exe` 同梱 ZIP）→ 公開輸送スキャン → ZIP 展開現物テスト（空白と日本語を含む一時フォルダへ展開し、同梱 `node.exe` でサーバーを起動して health・画面・資産・401 を確かめて片付ける）→ SHA-256 出力 を 1 本で実行し、途中で失敗したら非 0 で止まります。統合テストは実物の保存・移行・記憶・エンジン・HTTP を一時データ領域で組み、Copilot ドライバーだけを偽物にして、HTTP と SSE 越しに主要な流れと異常系を通します。
