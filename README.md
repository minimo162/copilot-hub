# Copilot Hub

Windows のローカル UI で、職場の Copilot を使う会話、記憶の変更、Power Automate の実行承認を管理する。初期設定では依頼をコピーし、回答を貼り付ける半自動モードを利用できる。

## 起動

Windows x64 で配布 ZIP を展開し、start.cmd を起動する。通常の Edge ウィンドウが開く。起動 URL は一度だけ利用でき、60 秒で失効する。セッションは 4 時間有効。再ログインするときはサーバーを終了して起動し直す。

設定から職場アカウント、サイト、ライブラリを登録する。自動操作を有効にしたら再起動し、開いた専用 Edge で本人が職場ログインと MFA を完了する。スリープタブから両サイトを除外する。config/selectors.ja.json を利用環境の表示言語と DOM に合わせ、本人・職場モード・会話識別子を確認する。照合できないときはコピーと貼り付けで続ける。

- [SharePoint 設定](flows/setup.md)
- [フロー構築手順](flows/queue.md)
- [設計と管理端末での受入手順](docs/design.md)

## 操作

左でスレッドを作成する。Enter で送信、Shift+Enter で改行する。独立レビューを選ぶと計画、実装、レビュー、採否の順で進み、必要時に一度だけ修正する。ツール提案は宛先と全文を確認して承認する。設定したサイト・本人・ライブラリの組み合わせごとにデータ領域を分ける。

記憶タブで正本を選び、編集後に差分を作成する。インスペクターで承認すると端末に保存される。同期ボタンで SharePoint への反映を要求する。競合は同じ画面で両版を比較し、採用する版を選ぶ。

## 開発と配布

公式 Windows x64 Node.js 24 を使用する。npm ci、npm test、npm run build、npm run package の順に実行する。npm start はビルド済みサーバーを起動する。npm run package は型検査とビルドを再実行し、公式 SHA-256 と Windows 署名を確認して dist/release に ZIP を生成する。配布元チェックとライセンス取得にインターネット接続が必要。

データの既定位置は %LOCALAPPDATA%\copilot-hub\data。COPILOT_HUB_DATA_DIR で専用のローカルディレクトリを指定できる。COPILOT_HUB_PORT の既定値は 43127。COPILOT_HUB_NO_BROWSER=1 は自動起動を止める検証用設定。更新前にサーバーを停止し、データ全体をバックアップする。復元時はアプリとデータの世代をそろえる。退避版は本人の承認に基づき組織の保持期間に従って整理する。本人専用 ACL と端末暗号化を適用する。

## ライセンス

本体は MIT。配布物に含む依存ライブラリと Node.js の表示は LICENSES に収録する。


## プロジェクトと利用条件

Copilot Hub は独立した非公式プロジェクトです。Microsoft、Microsoft 365、Microsoft Edge、Microsoft Copilot、SharePoint および Teams は Microsoft グループの商標です。利用する組織のポリシー、契約、各サービスの利用規約と自動操作の許可については、利用者の責任で確認してください。
