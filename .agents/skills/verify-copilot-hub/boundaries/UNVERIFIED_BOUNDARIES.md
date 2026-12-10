# 未検証境界（verify-copilot-hub）

| UB-ID | 社内PC固有の未検証境界 | 自宅で検証不能な物理的理由 | 自宅 ThinkPad で実施した最近傍の実物検証 | 社内PC初回導入時の確認手順（1分以内） |
|---|---|---|---|---|
| UB-A1 | 社内 Entra ID 条件付きアクセス＋社内プロキシ・デバイス準拠ポリシー下での専用 Edge の SSO と職場 Copilot 接続 | 社内の条件付きアクセス・社内プロキシ・デバイス準拠ポリシーは社内 PC と社内ネットワークにしか適用されず、自宅 ThinkPad からは到達できない | F-02 Live：配布 ZIP 現物の `start.cmd` → 専用 Edge（KMSI）で自宅実 M365 Business テナントの職場 Copilot に `ready` 到達 → 合成依頼 1 往復 → 記憶の更新提案を承認して正本へ反映まで完走 | 配布 ZIP を展開して `start.cmd` → 設定で自動操作 ON・職場アカウント保存 →「Edge に接続」で画面上端が「接続中」になるのを 1 回見る |
| UB-A2 | 社内本番 SharePoint チームサイト固有のアクセス権限・サイトポリシー下での長期記憶同期 | 社内本番 SharePoint チームサイトとその権限・サイトポリシーは社内アカウントと社内ネットワークからしか到達できない | 02-Doctor Live：専用 Edge（KMSI）セッションから自宅 SharePoint `/sites/verify-sandbox` の REST API 認証疎通 HTTP 200 を確認。F-02 Fast：SharePoint 同期設定の入力検証・未保存時の無効化・保存後の有効化を実画面で確認 | 設定でサイト URL・職場アカウントを保存 →「専用 Edge を開く」でサインイン →「フォルダーを初期化」で作成件数が出ることを 1 回見る |
| UB-A3 | 社内 PC 固有の EDR/AV・AppLocker ポリシー下での展開 `start.cmd` および同梱 `runtime\node.exe` のプロセス実行許可 | 社内 PC に配布される EDR/AV 製品と AppLocker ポリシーは社内 PC にしか適用されず、自宅 ThinkPad では再現できない | F-01 Fast/Live：配布 ZIP 全ファイルに `ZoneId=3` を付与し、日本語・空白・括弧を含むパスから `start.cmd` と同梱 `runtime\node.exe` を実起動して `/api/v1/health` 応答と全画面操作の完走を確認 | 社内 PC で `start.cmd` を開き、コマンド画面に起動リンクが出て Hub の画面が表示されるまでを 1 回見る（ブロック時は EDR の通知を記録） |
