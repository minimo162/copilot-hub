# Feature Map（verify-copilot-hub）

| ID | ユーザー入口 | Tier | 観測証跡 |
|---|---|---|---|
| F-01 | 配布 ZIP 展開 → `copilot-hub\start.cmd` → 起動リンク → 入力欄・添付 → 計画／ワーカー／統合の「手動で進める」→ 記憶の更新提案 → 長期記憶・設定（1280x900 と 390x844） | fast, live | `screenshots/F-01-*.png`、`outputs/CONTEXT.md` と `output_sha256`（正本・退避版）、`web-checks.json`（console・pageerror・HTTP・CSP・CLS） |
| F-02 | 設定 → 接続（自動操作・職場アカウント・CDP ポート）・SharePoint 同期、画面上端「Edge に接続」、入力欄の「中止」 | fast, live | Fast：`screenshots/F-02-0*.png`、`drive-result.json`（`/api/v1/settings`・run 状態）／Live：`screenshots/F-02-L*.png`、`output_sha256`（正本・最終回答） |

入口の対応：`start.cmd`（F-01）、起動リンク `#token=`（F-01）、`#/memory`（F-01）、`#/settings`（F-01・F-02）、「Edge に接続」・「専用 Edge を開く」（F-02 Live・Fast は無効化状態）、「フォルダーを初期化」（F-02 Fast は有効化の状態遷移まで。実行は UB-A2）、「今すぐ同期」（UB-A2）。
