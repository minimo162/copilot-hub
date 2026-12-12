# copilot-hub 開発ルール（1 行 1 ルール）

仕様の拠り所は `docs/design.md` と `packages/contracts/src/`。ここには、クロスレビューで実際に起きた失敗から得た再発防止ルールだけを書く。

## 継ぎ目
- 型の正本は `packages/contracts` と `apps/server/src/ports.ts`。サーバーと Web の間で「文字列の約束」（`Msg.label`、`reason` のコード、ファイル名の形式）を増やすときは、必ず定数にして両側から参照する。
- 各担当範囲のテストが全部通っても全体は動かないことがある。実物を合成した `tests/integration.test.ts` に、新しい経路を 1 本足してから完了とする。
- サーバーが返すエラーコードを増やしたら、Web の説明表（`apps/web/src/lib/labels.ts`）にも足す（`tests/web-labels.test.ts` がソースを走査して落とす）。

## エンジン
- セッションとワーカー窓は run ID に紐づけて閉じる。「全部閉じる」処理を、対象 run が実行中かどうか確かめずに呼ばない。
- run の状態は、事前に取ったスナップショットではなく、その時点のターン状態から決める（`checkRunInvariants` を通す）。
- オーケストレーターのターンを新しい会話へ送るときは、必ず自己完結（依頼原文＋全添付＋記憶＋履歴）にして `expectedTurnIndex` を 1 に戻す。
- 自動回復の回数は note の有無ではなく、試行ごとのフラグで数える（利用者の「再試行」で数え直す）。
- プロンプトの例示 JSON は、スキーマとパーサをそのまま通ること（`tests/prompts.test.ts`）。strict なスキーマに無いキーを案内文で勧めない。
- 設定ファイルに、どこからも読まれない値を残さない（予算値は 1 か所で管理する）。

## Copilot の画面（CDP）
- `m365.cloud.microsoft` と `copilot.cloud.microsoft` は相互に転送される。設定 URL と origin が違うだけで「タブなし」と判定せず、`sameCopilotSurface`（https・既定ポート・ホスト名の完全一致）で同じ面として扱う。
- `about:blank`・読み込み中・別の面にいる間は `connecting` にする。画面の中身で決まる状態（`work_mode_required`・`account_mismatch`）は、URL が確定して読み込みが終わってから出す。
- 個人の Copilot の画面にはメールアドレスも「職場／Web」の切り替えも無い。照合の内容はアカウント種別（`work`／`personal`）で分け、「見つからないままタイムアウト」を不一致として扱わない。
- 新しい面のために足すセレクタと照合（`data-testid`・ラベルの取り方・メニューの探し方）は、その種別（`args.personal`）のときだけ効かせる。`work` は前の版と同じセレクタ列と順序を保ち、`git show HEAD:` と突き合わせる。
- 件数を数えるセレクタ（user・answer）に、すでに一致している要素の祖先や子孫を足さない。1 ターンが 2 件と数えられ、2 ターン目が `CONVERSATION_MISMATCH` になる。
- テスト用の DOM（`tests/fixtures/`）は、実機で採取した入れ子どおりに作る。複数の属性を 1 要素にまとめると、実物では落ちる実装が通る。
- 回答の解析（`apps/server/src/roles/output.ts`）は、実機で採取した回答の HTML（`tests/fixtures/personal-*.html`）を通して確かめる。個人の Copilot はコードブロックに `pre` を使わず、手書きの `pre > code` だけのテストでは実機で計画 JSON を読めない不具合を見逃した。
- 表は HTML から変換したワーカー回答・統合回答を F-01 の `answer-table.md` と照合し、配布版の実画面で各セルの値を確認する。
- 実機の DOM を採取するときは、Hub と同じ起動引数で専用 Edge を起動する。素の引数で起動した Edge はサインイン画面で止まった。
- 現行の職場 Copilot（`copilot.cloud.microsoft/home`）は「職場／Web」タブが無く「Work IQ」スイッチ（`role=switch`・`aria-checked`）で職場モードを判定する。新しい面のセレクタは既存の列の末尾に足す。
- 現行の職場 Copilot は画面にメールを出さない（「氏名, 職場アカウント」だけ）。アカウント照合はページの `nestedAppAuthService` の UPN を読み取り専用で使い、アカウント マネージャーを開くクリックはしない。
- 専用 Edge プロファイルのサインイン（`Preferences` の `account_info`）と Copilot の Web セッションのアカウントは別のことがある。照合に使う職場アカウントは Web セッション側（SharePoint の `currentuser` など）から取る。
- 完了を待たずに走らせる再評価（`void` で流す Promise）には世代番号を付け、最新の結果だけを発行する。古い結果で重複抑止のキーも書き換えない。

## Web UI
- 画面に出す操作は、その状態でサーバーが受理するものだけにする（対応表は `tests/web-spine.test.ts`）。終了していない run には必ず中止の導線を置く。
- 同じ対象への操作群（承認/修正/却下 など）は busy を 1 つ共有する。ボタン個別の busy では隣を同時に押せる。
- 取り直したスナップショットで状態を丸ごと置き換えない。version / revision を比べて新しい方を残す。
- 同じ `turnId` でも中身（理由・試行回数）が変わったら、手順の表示とプロンプトを取り直す。
- 保存の応答で入力中のフォームを丸ごと置き換えない。保存中の編集は残し、古い応答を捨てたときはストアの最新値を返す。
- 設定が変わったら、設定に依存する表示（ヘルス・長期記憶の概要）も同じ取り直しで更新する。再読み込みしないと進めない手順を作らない。
- API のエラーは `e.message`（コードの文字列）をそのまま出さず、`errorText`（`apps/web/src/ui/common/errors.ts`）を通して説明文にする。
- 「ウィンドウを開いた・閉じた」のような事実は、時刻の差から推測せず、サーバーが記録した値（`TaskView.windowOpened`）で表示する。
- CSP は `default-src 'self'`。インライン script・style 属性・SVG 内 `<style>`・`new Function`（Zod の JIT を含む）は使えない。本番ビルドを実サーバーで撮って確かめる（`npm run shots -- --real`）。
- UI の変更は UI/UX 指導書の 8 観点を PNG で自己採点してから出す。カードは本人の判断が要る対象（記憶の承認）にだけ使う。

## 配布
- 配布物は `npm run release:verify` 1 本で作る（lint → typecheck → test → build → package → scan-public → verify-zip → SHA-256）。部分差し替えをしない。
- ZIP を作り直す前に、同じ版の `.zip.sha256` と `verify-zip.json` を消す。SHA-256 は検証成功後にだけ書く。
- 例示にも実在のドメイン・メールアドレス・利用者のパスを書かない（`https://（会社のSharePoint）/sites/（チーム名）`、`example.invalid`、`C:\Users\（ユーザー名）\…`）。
- docs に「できる」と書いたら、その導線が画面に実在することを確かめる。手順は、サーバーが要求する前提（職場アカウントなど）を省かずに書く。
- 実機での確認状況は `docs/setup-guide.md` の「実機での確認状況」の表 1 か所で管理する。配布物に入らない文書（リリースノートなど）を docs から参照しない。
- 実機テストは `COPILOT_HUB_DATA_DIR`・`COPILOT_HUB_EDGE_PROFILE_DIR`・`COPILOT_HUB_NO_BROWSER=1`＋`COPILOT_HUB_PRINT_LAUNCH_URL=1` で分離して行う。`LOCALAPPDATA` の差し替えや `msedge.exe` の代役は使わない。
- 実機の実走は配布 ZIP の現物で行う。実走のあとに変えてよいのは docs だけで、ZIP 内の各ファイルのハッシュを実走時のものと照合する。

## 作業の進め方
- 未追跡ファイルを一括置換やスクリプトで書き換えない。git に原本が無いファイルは壊すと戻せない（実際に 2 ファイルを作り直した）。編集前に `git add -N` するか、1 か所ずつ編集する。
- 並行作業では所有ファイルを分け、リポジトリ全体のゲートは全員の完了後に 1 回で通す。
- 長いゲートや委譲の前に、ドライブの空き容量を確かめる。空きが 0 になると作業の保存に失敗して担当が途中で落ちる。落ちたら、対象ファイルの更新時刻と `git diff` で途中の編集が無いことを確かめてから出し直す。
- CDP の自動操作（モデル切替・添付・ワーカー窓の配置）と SharePoint 同期は、実機で確かめるまで「未検証」と書く。

## 実物検証（pstack）
- 完了報告は `verify-copilot-hub` 実行後に `Test-VerifyEvidence.ps1` が exit 0 を返した場合のみ。末尾に出力どおりの `VERIFY-EVIDENCE-OK tier=<fast|live> app=copilot-hub manifest=<path>` を付ける（`npm run release:verify` は ZIP 確定直後に Fast と証跡ゲートまで通す）。
- 通常修正は Tier Fast（`npm run verify`）。Copilot の画面（CDP・セレクタ・プロンプト・添付回収）・`start.cmd`・起動とプロセス管理・SharePoint 同期の変更と版を上げる出荷前は Tier Live（`Global\HomeM365CopilotVerifyLock` 下で直列 1 レーン、Fast は KMSI プロファイルに触れない）。SharePoint の書込先は `/sites/verify-sandbox` 配下のみ。
- `.claude\skills\verify-copilot-hub` はジャンクション。移動・再クローン後は `cmd /c mklink /J .claude\skills\verify-copilot-hub .agents\skills\verify-copilot-hub` で作り直す。
