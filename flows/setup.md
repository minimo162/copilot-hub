# 標準コネクタの接続設定

本人の SharePoint、Microsoft Teams、Office 365 Outlook 接続を使う。組織の DLP と契約を管理者に確認する。

1. 専用サイトに本人だけがアクセスできる文書ライブラリを作成する。canonical、inbox、archive、curator、curator/references、curator/reports フォルダーを作成する。ライブラリと次のリストの詳細設定で検索結果への表示を「いいえ」にする。
2. AgentToolQueue カスタムリストに次の内部列名を作成する。Title、RequestId、Tool、PayloadHash、ErrorCode は単一行テキスト、ArgsJson、ResultJson は書式なし複数行テキスト、ExpiresAt は時刻付き日付、Status は Pending、Running、Succeeded、Failed、Unknown を許可する選択肢。RequestId の一意性を強制する。
3. リストの項目レベル権限を本人の作成項目のみ読み取り・編集に設定する。運用担当は接続とリストの共有範囲を定期確認する。
4. 設定画面に本人の職場メール、サイト URL、ライブラリ名を入力する。config/tools.json の汎用キーをフローの Switch と一致させる。実チャネル ID、メールアドレス、業務リスト GUID は配布ファイルに書き込まず、フロー側だけに設定する。
5. 動作確認用ライブラリで同じファイルの ETag を取得し、本文更新後、古い ETag でもう一度更新する。HTTP 412 と現行本文の維持を確認してから同期を使う。古いタグを受理する環境では条件付き更新を利用できる構成への変更が必要。

