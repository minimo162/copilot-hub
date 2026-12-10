---
name: verify-copilot-hub
description: copilot-hub の実物検証ハーネス。release:verify が確定した配布 ZIP を日本語・空白・括弧入りの一時パスへ展開して ZoneId=3 を付け、実入口 start.cmd を隔離環境変数で起動し、ego-browser の独立 TaskSpace で実画面を操作して manifest.json 証跡を残す。Fast（ローカル完結・毎回）と Live（自宅実 M365 Copilot 職場モード・直列 1 レーン）の 2 層。copilot-hub の完了報告・リリース前・Gate ③/④ で使う。
---

# verify-copilot-hub

類型 A（M365 Copilot＋Edge CDP＋配布物）＋ C（ローカル Web UI）。Proxy PASS（ビルド・テスト通過だけ、モック、自己申告、静止画 1 枚）では完了にしない。

## 実行

リポジトリ直下で実行する（Antigravity の Neon / Carbon は実行せず、`.verify-evidence\latest.json` が指す `manifest.json` を読むだけ）。

| 目的 | コマンド |
|---|---|
| 配布物を作り直して Fast まで通す（通常） | `npm run release:verify` |
| 既存 ZIP で Fast＋証跡ゲート | `npm run verify` |
| Fast だけ | `powershell -NoProfile -ExecutionPolicy Bypass -File .agents\skills\verify-copilot-hub\scripts\Invoke-Verify.ps1 -Tier Fast` |
| Live（自宅実 M365 Copilot） | 同じコマンドの `-Tier Live` → `Test-VerifyEvidence.ps1 -RepoRoot . -RequiredTier live -RequiredFeatureIds "F-01,F-02" -ScanPaths ".agents/skills/verify-copilot-hub/fixtures"` |

- `Invoke-Verify.ps1` はリポジトリ配下に `.verify-evidence\` 以外を書かない。ZIP は `dist/release/copilot-hub-v<version>-win-x64.zip` を読み取り専用で使い、`.zip.sha256` と一致しなければ exit 20。
- Fast は `Global\HomeM365CopilotVerifyLock` と `%LOCALAPPDATA%\vpack\edge\copilot` に触れない（Doctor は run 専用 Mutex `Local\CopilotHubVerifyDoctor_<runToken>`、Hub には run 専用の隔離プロファイルを渡す）。他の Live 実行中でも並行して回せる。
- Live は `Global\HomeM365CopilotVerifyLock` を取れなければ即 exit 10。職場アカウントは `COPILOT_HUB_VERIFY_ACCOUNT` → 未追跡の `%LOCALAPPDATA%\vpack\verify-sandbox.json` の `copilotHubAccount` → ロック保持下で専用 Edge を画面外で一瞬開き `/sites/verify-sandbox/_api/web/currentuser`（`scripts\drive\resolve-account.mjs`。Web セッションのアカウント）→ 予備として専用 Edge プロファイルのサインイン済み職場アカウント（`Default\Preferences` / `Local State` を Read-only。Web セッションと別のことがある）の順にメモリ上だけで解決し、証跡・ログには `<masked-account>` で残す。
- 否定テスト（Hang → exit 40・Orphan → exit 50・ソース touch → exit 60）は初回 Self-Test で確認済み。注入コードは確認後に除去した（再確認が要るときは一時的に注入して確かめ、戻す）。

## 流れ（5 ステップ）

| ステップ | 内容 | 失敗 |
|---|---|---|
| 01-Launch | ZIP の SHA-256 照合 → `%TEMP%\<runToken>\配布 テスト (1)\` へ展開 → 全ファイルに `Zone.Identifier`（ZoneId=3）→ `copilot-hub\start.cmd` を `COPILOT_HUB_DATA_DIR`・`COPILOT_HUB_PORT`（空きポート）・`COPILOT_HUB_NO_BROWSER=1`・`COPILOT_HUB_PRINT_LAUNCH_URL=1`・`COPILOT_HUB_EDGE_PROFILE_DIR` で起動（stdin は空ファイル、stdout/stderr はファイル直結）→ `launch-url` 行と `/api/v1/health` | 20 |
| 02-Doctor | `Test-HomeM365VerifyEnv.ps1`（Fast は `-SkipLiveNetwork`）、空き 15GB、ego-browser の有無、Hub ポート到達、Live は職場アカウント設定 | 10 |
| 03-Drive | `scripts\drive\drive.mjs` を `ego-browser nodejs` で `Invoke-WatchdogProcess.ps1` 配下に実行。独立 TaskSpace・1280x900／390x844・CDP で console／例外／HTTP／CSP を収集、CLS は新規ドキュメントごとに注入した PerformanceObserver で測る。最後に `task.finish({ keep: [] })` | 30 / 40 / 50 / 10 |
| 05-Cleanup | finally で必ず実行。TaskSpace の後始末 → Live の専用 Edge を CDP `Browser.close` で正常終了 → Hub（PID＋CreationDate 一致）停止 → runToken を持つ残留プロセスを回収（あれば 50）→ ログをマスクして証跡へ → `%TEMP%\<runToken>` 削除 | 50 |
| 04-Evidence | `web-checks.json`・`manifest.json` を確定 → `Test-VerifyEvidence.ps1` で自己検査 → `latest.json` 更新 | 60 |

## 証跡

`.verify-evidence\<yyyyMMdd_HHmmss>_<tier>\`：`manifest.json`、`step-timeline.jsonl`、`drive-result.json`、`web-checks.json`、`logs\`（`drive.log`・`hub.out.log`・`doctor.log` ほか）、`screenshots\F-0x-*.png`、`outputs\CONTEXT.md`。

## 完了報告

`Test-VerifyEvidence.ps1` が出した行をそのまま末尾に貼る：

```
VERIFY-EVIDENCE-OK tier=<fast|live> app=copilot-hub manifest=<path>
```

Feature 一覧は `features/README.md`、未検証境界は `boundaries/UNVERIFIED_BOUNDARIES.md`。Copilot の画面（CDP・セレクタ・プロンプト・添付回収）、`start.cmd`・起動・プロセス管理、SharePoint 同期の変更と版を上げる出荷前は Live が必須。
