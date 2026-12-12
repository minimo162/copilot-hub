# F-02 自動操作（Edge CDP）と職場モードの接続

## 1. User POV 導線

- 設定 → 接続：「自動操作」ON/OFF、アカウント種別、職場アカウント、Copilot の URL、CDP ポート。SharePoint 同期：サイト URL・ライブラリ・基点フォルダー、「専用 Edge を開く」「フォルダーを初期化」。下端の「元に戻す」「保存」。
- 自動操作 ON・職場アカウント保存後、画面上端の「Edge に接続」で専用 Edge が開き、Copilot（職場）に接続する。依頼を送ると計画 → 回答 → 記憶の提案まで自動で進む。
- 終わっていない依頼は入力欄の「中止」で止められる。

## 2. Drive 手順

**Fast**（外部通信なし）
1. 設定を開き、専用 Edge が「未接続」、未設定のあいだ「専用 Edge を開く」「フォルダーを初期化」が無効、足りない項目（職場アカウント・サイト URL）の表示、「保存」が無効であることを見る。
2. サイト URL に `http://…` を入れて検証エラー（`p.ferr`）と「保存」無効を見る。
3. `https://verify.example.com/sites/verify-sandbox`・アカウント `verify-user`・自動操作 ON →「未保存の変更 3 件」、SharePoint 操作は無効のまま、「保存」は有効。
4. 「元に戻す」→「変更はありません」、入力が空欄へ戻り、`GET /api/v1/settings` も変わっていない（取り消し導線）。
5. サイト URL とアカウントを入れて「保存」→ サーバーの設定に反映、SharePoint 操作が有効になる。サイト URL を空欄に戻して保存。
6. 新しいスレッドで依頼を送り、計画の手動待ちで入力欄の「中止」→ `GET /api/v1/threads/<id>` の run が `cancelled`。

**Live**（Stage 2 で直列 1 レーン実行。`Global\HomeM365CopilotVerifyLock` 保持下）
1. 設定：自動操作 ON・職場・職場アカウント（実行時に注入、画面とログはマスク）・CDP ポート（空きポート）を保存。
2. 「Edge に接続」→ Hub が `COPILOT_HUB_EDGE_PROFILE_DIR=%LOCALAPPDATA%\vpack\edge\copilot` で専用 Edge を起動。`/api/v1/health` の `cdp.state` が `ready` になるまで待つ（`m365.cloud.microsoft` ⇄ `copilot.cloud.microsoft` の転送は同じ面）。`signin_required`・`work_mode_required`・`account_mismatch` が 45 秒続いたら自動突破せず exit 10。接続後に専用 Edge の窓を画面外（-32000,0）へ移す。
3. `fixtures/live-request.txt`（4KB 以内・既定 auto・direct で 1 往復・記憶提案 1 件を依頼）を送信。`needs_attention` なら「再試行」を最大 1 回だけ押す。
4. run が `done`、最終回答の表で見出し・締切・担当の全6セルが指定の順で一致し、内部制御 JSON が回答本文と表示画面に混入していないことを確認し、記憶の更新提案カード →「承認して反映」→「反映済み」。
5. Cleanup で専用 Edge を CDP `Browser.close` で正常終了（KMSI 保護ファイルは触らない）→ Hub 停止。

## 3. 合格 Observable State

- Fast：上記の各ボタンの `disabled`、`未保存の変更 3 件`／`変更はありません`／`保存しました` の表示、`/api/v1/settings` の値、run の `cancelled`、Web 必須検査 0 件、スクショ `F-02-01`〜`F-02-04`。
- Live：`/api/v1/settings` の `automation=true`・`accountKind=work`・`cdpPort`、`cdp.state=ready`、run `done`、`final` メッセージ、提案の承認、データ領域の正本と最終回答の SHA-256（`output_sha256`）、スクショ `F-02-L1`〜`F-02-L4`、Edge の正常終了（`step-timeline.jsonl` の `edge_closed graceful=true`）。

2026-12-12　PS 5.1 で専用 Edge の最終1件を見落として強制終了したため、CIM 列挙を呼び出し側でも配列化し、1件のときも既定の20秒以内で自発終了を待つ。強制回収は PID と起動時刻が一致するものだけに限り、引き続き exit 50 とする。
