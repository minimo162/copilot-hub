# F-01 配布 ZIP 実入口からのレベル 0 手動導線

## 1. User POV 導線

1. `copilot-hub-v<version>-win-x64.zip` を展開し、`copilot-hub\start.cmd` を開く（コマンド画面に起動リンクが出る）。
2. 起動リンクを開くと「手動モード」の Hub の画面が出る。
3. 入力欄にファイル（日本語・`&`・`%`・空白・括弧入りの名前）を添付し、依頼を書いて送信する。
4. 計画の段に「手動で進めます」の 3 手順が出る。プロンプトをコピー → Copilot に貼る → 回答全文（json コードブロック付き）を貼って確定。
5. 計画が 2 つに分けたので、ワーカー T1・T2 も同じ 3 手順で確定する。
6. 統合の段も同じ手順で確定すると、最終回答が運行表の ④ に出る。
7. ⑤ 記憶に「記憶の更新提案」のカードが出る。差分を見て「承認して反映」を押すと「反映済み」になる。
8. 長期記憶の画面で反映した行が見える。設定の画面も開ける。スマートフォン幅ではメニュー（ドロワー）から移動する。

## 2. Drive 手順（`scripts/drive/drive.mjs`）

- ego-browser 独立 TaskSpace（`copilot-hub verify <runToken>`）。CDP：`egoAutomated.disable` → `Page/Runtime/Log/Network.enable` → `Page.addScriptToEvaluateOnNewDocument`（PerformanceObserver `layout-shift`・`securitypolicyviolation`・`error`）。
- `Emulation.setDeviceMetricsOverride` 1280x900 → `goto(launch-url)`。
- 添付：`form[aria-label="指示の入力"] input[type=file]` に `setInputFiles`。`li.dchip` が送信中でも除外でもないこと。
- 送信：`textarea[placeholder^="指示を入力"]` → `role:button[name="送信"]`。
- 手動段：`textarea[id="manual-<runId>-<turnId>"]` を含む `ol.manual` の「プロンプトをコピー」→ `textarea.manual-prompt` の中身を検査 → 回答を `fill` →「確定」（同名ボタンは `data-verify` で 1 つに特定して実クリック）。
- 記憶：`section.card` の `.diff-add` に合成行 →「承認して反映」→ `p.decided.ok`。データ領域 `memory/canonical/CONTEXT.md` と `memory/archive/versions/CONTEXT_*.md` を実ファイルで読む。
- 画面切替：`#/memory` → `#/settings` → スレッド（1280）、390x844 で再読み込み → `メニューを開く` → `#/memory` → `#/settings`。各切替の前後で CLS 差分を測る。

## 3. 合格 Observable State

- `/api/v1/health`：`ok`・`automation=false`・`version` が配布物の版・`cdp.state=offline`。
- 計画プロンプトに依頼原文と run ID、手順 2 に添付ファイル名。T1 の手順 2 にも添付ファイル名。統合プロンプトに依頼原文と T1・T2 の回答。
- 最終回答が `.answer` に表示。提案の対象が `CONTEXT.md`、差分の追加行に合成行。
- 承認後：`canonical/CONTEXT.md` に合成行があり、`archive/versions` の旧版には無い。SHA-256 を `output_sha256` に記録し、正本の写しを `outputs/CONTEXT.md` に置いて照合。
- Web 必須検査：`console.error`／`pageerror` 0、HTTP 4xx/5xx・失敗リクエスト 0、CSP 違反 0、初回（1280・390）と各画面切替の CLS = 0.0000、390 幅で横はみ出し 0。
- スクショ：`F-01-01-empty-1280` 〜 `F-01-10-settings-390`。

注：エクスプローラーで ZoneId=3 の `start.cmd` をダブルクリックしたときの「発行元を確認できません」確認ダイアログは人の操作で、ハーネスは `cmd.exe /c` で同じ `start.cmd` を起動する（`start.cmd` と同梱 `node.exe` 自体は ZoneId=3 のまま実行される）。

2026-12-12　回答の表が段落に崩れる不具合を受け、HTTP 統合テストで HTML 変換結果と照合した `answer-table.md` を手動入力し、1280 幅と 390 幅で再読込後の全 15 セルを検査する。表のコードで縦棒直前のバックスラッシュが0〜3本のまま保たれ、通常セルと隣接列の数値も一致することを確かめる。山括弧付きの文字列が HTML として消えず、2つの数値範囲に取り消し線が付かないことも確認する。
