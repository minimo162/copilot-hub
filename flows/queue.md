# AgentToolQueue ディスパッチフロー

1. 自動化クラウドフローを作成する。SharePoint の「項目が作成されたとき」に専用サイトと AgentToolQueue を指定する。トリガー条件の Author/Email を本人の接続アカウントに限定し、同時実行制御は 1 にする。
2. ID で項目を再取得し、Author、Status = Pending、RequestId と PayloadHash の存在、utcNow() < ExpiresAt を検証する。作成者や期限の不一致は Failed、ErrorCode を記録して終了する。
3. Tool を Switch し、ArgsJson に JSON の解析を適用する。追加プロパティを拒否し、本文の上限は 64000 文字とする。teams.post は channelKey・text、outlook.send は recipientKey・subject・text、sharepoint.createItem は listKey・title・text を必須にする。キー、Tool の未知値は Failed にする。宛先、URL、ヘッダー等を本文から取り出さない。
4. SharePoint 標準アクション「SharePoint に HTTP 要求を送信」でその項目を MERGE 更新する。If-Match に再取得時の ETag、Status に Running を指定する。412 は実行しない。DLP 制限下では単一のフローで同時実行 1 を維持し、再読直後の「項目の更新」で Running にする。
5. 専用の Switch 枝で general を固定チームとチャネルに解決し「チャットまたはチャネルでメッセージを投稿する」を実行する。owner は固定メールアドレスに解決し「メールの送信 (V2)」、tasks は固定リスト GUID に解決し「項目の作成」を実行する。プレーンテキストは HTML エスケープする。各操作の再試行ポリシーは「なし」。
6. 成功スコープで同じ ID の Status を Succeeded にして結果識別子を ResultJson に書く。識別子を返さないコネクタではフロー実行 ID を使う。失敗スコープの「実行条件の構成」に失敗・タイムアウトを指定する。未実行が確定した場合は Failed、サービスによる受付が不明なら Unknown とし ErrorCode を記録する。PayloadHash、RequestId、ArgsJson、Tool を書き換えない。
7. テスト用接続で却下・承認・期限切れ・未知キー・古いタグ・結果不明を確認する。照会がタイムアウトしても投入済み要求は実行され得る。再投稿前にリストと送信先を照合する。設定の変更時と長期未使用後にフローが有効であることを確認する。

