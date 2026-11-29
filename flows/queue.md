# Teams 投稿デモ用の Power Automate フロー

この手順で作るフローは、本人が Hub で承認した `teams.post` をチームサイトのリストから受け取り、一つのチャネルに投稿して結果を同じ行へ返します。先に固定のテスト用チャネルを一つ選びます。Hub の `general` はそのチャネルに対応するキーです。

## 1　リストを用意する

対象チームの SharePoint で **サイト コンテンツ → 新規 → リスト → 空白のリスト** を選び、名前を `AgentToolQueue` にします。**列の追加**で次の英字名をそのまま使います。後から表示名だけを変更した列は内部名が異なることがあります。

| 列 | 種類と設定 |
|---|---|
| Title | 既存の「タイトル」。Hub が RequestId と同じ値を設定 |
| RequestId | 1 行テキスト。必須。「一意の値を適用する」を「はい」 |
| Tool、PayloadHash | それぞれ 1 行テキスト、必須 |
| ArgsJson | 複数行テキスト、書式なし、変更の追加は「いいえ」、必須 |
| ExpiresAt | 日付と時刻、時刻を含める、必須 |
| Status | 選択肢、単一選択。`Pending`、`Running`、`Succeeded`、`Failed`、`Unknown`。既定は Pending |
| ResultJson | 複数行テキスト、書式なし、任意 |
| ErrorCode | 1 行テキスト、任意 |

チームサイトの編集メンバーは、既定ではキューの全行を閲覧・変更できます。本人と所有者に限定するには、所有者が「リストの設定」→「このリストに対する権限」→「権限の継承を中止」を選びます。所有者の権限を残し、本人に編集権限を付与し、他のグループや利用者の権限をこのリストから削除します。本人の SharePoint 接続と Teams 接続でフローを作成し、共有メンバーにフローの編集権限を付ける範囲を確認します。

## 2　作成トリガーと読み取り

1. Power Automate の **作成 → 自動化したクラウド フロー** で名前を付け、SharePoint の **項目が作成されたとき** を選びます。「サイトのアドレス」は Hub と同じサイト、「リスト名」は `AgentToolQueue` です。
2. トリガーの **設定**で「同時実行制御」をオン、並列度を `1` にします。「トリガーの条件」→「追加」に次の式を貼ります。`operator@example.invalid` はここでも後続の式でも本人のメールに置き換えます。

   ```text
   @equals(toLower(coalesce(triggerBody()?['Author']?['Email'], '')), toLower('operator@example.invalid'))
   ```

3. **＋ → アクションの追加 → データ操作 → 作成** を選び、メニューの「名前の変更」で `ItemUri` にします。「入力」の **fx（式）** に次を貼ります。以降も式エディターには先頭の `@` を付けません。トリガー条件だけは上記の表記を使います。

   ```text
   concat('_api/web/lists/getbytitle(''AgentToolQueue'')/items(', string(triggerBody()?['ID']), ')')
   ```

4. SharePoint の **SharePoint に HTTP 要求を送信します** を追加し `ReadRow` に改名します。「サイトのアドレス」は同じサイト、「方法」は `GET`、ヘッダー `Accept` は `application/json;odata=verbose`。「URI」には次の式を入れます。

   ```text
   concat(outputs('ItemUri'), '?$select=Id,Title,RequestId,Author/EMail,Editor/EMail,Tool,ArgsJson,ExpiresAt,PayloadHash,Status&$expand=Author,Editor')
   ```

5. 「作成」を追加し `Row` に改名します。入力式は `body('ReadRow')?['d']` です。**コントロール → 条件**を追加し、左辺に `outputs('Row')?['Status']`、演算子に「次の値に等しい」、右辺にテキスト `Pending` を入れます。「いいえ」側は **終了**（状態「成功」）。以降は「はい」側で進めます。

## 3　承認済みの行と本文を検証する

「条件」を追加し、左辺に次の式、右辺に fx から Boolean の `true` を指定します。作成時の入力と再取得時の入力を比較します。`PayloadHash` はアプリが結果照会時にも照合します。

```text
and(
  equals(toLower(coalesce(outputs('Row')?['Author']?['EMail'], '')), toLower('operator@example.invalid')),
  equals(toLower(coalesce(outputs('Row')?['Editor']?['EMail'], '')), toLower('operator@example.invalid')),
  equals(outputs('Row')?['RequestId'], triggerBody()?['RequestId']),
  not(empty(outputs('Row')?['RequestId'])),
  equals(outputs('Row')?['PayloadHash'], triggerBody()?['PayloadHash']),
  equals(length(coalesce(outputs('Row')?['PayloadHash'], '')), 64),
  equals(outputs('Row')?['Tool'], 'teams.post'),
  equals(outputs('Row')?['Tool'], triggerBody()?['Tool']),
  equals(outputs('Row')?['ArgsJson'], triggerBody()?['ArgsJson']),
  equals(ticks(outputs('Row')?['ExpiresAt']), ticks(triggerBody()?['ExpiresAt'])),
  greater(ticks(outputs('Row')?['ExpiresAt']), ticks(utcNow()))
)
```

「いいえ」は次節の条件付き更新で `Failed` と `INVALID_REQUEST` を記録して「終了」。「はい」に **データ操作 → JSON の解析**を追加し、`ParseArgs` に改名します。「コンテンツ」の式は `json(outputs('Row')?['ArgsJson'])`。「スキーマ」に以下を貼ります。

```json
{
  "type": "object",
  "required": ["channelKey", "text"],
  "properties": {
    "channelKey": {"type":"string","enum":["general"]},
    "text": {"type":"string","minLength":1,"maxLength":64000}
  },
  "additionalProperties": false
}
```

解析失敗の枝は「並列分岐の追加」で作り、**設定 → 実行条件の構成**で `ParseArgs` の「失敗」「タイムアウト」を選びます。条件付き更新で `Failed` と `INVALID_ARGS` を記録し終了します。解析成功側に条件を置き、次の式が true のときだけ進みます。false は同じ `Failed` 処理にします。

```text
and(equals(body('ParseArgs')?['channelKey'], 'general'), not(empty(trim(body('ParseArgs')?['text']))), greater(ticks(outputs('Row')?['ExpiresAt']), ticks(utcNow())))
```

## 4　行を一回だけ取得して Teams に投稿する

**SharePoint に HTTP 要求を送信します** を追加し `Claim` に改名します。上の失敗枝でも同じ設定を複製し、「本文」の値だけを変更できます。

| 入力フィールド | 入力する値 |
|---|---|
| サイトのアドレス | 同じチームサイト |
| 方法 | `POST` |
| URI | 式 `outputs('ItemUri')` |
| ヘッダー Accept / Content-Type | 両方とも `application/json;odata=nometadata` |
| ヘッダー X-HTTP-Method | `MERGE` |
| ヘッダー IF-MATCH | 式 `outputs('Row')?['__metadata']?['etag']` |
| 本文 | `{"Status":"Running"}` |

検証失敗枝の本文は例えば `{"Status":"Failed","ErrorCode":"INVALID_ARGS"}` です。`Claim` の「設定」→「再試行ポリシー」を「なし」にします。412 は他の実行または編集が先に行を変更したことを表します。投稿アクションの「実行条件」は `Claim` の**成功のみ**にします。

Microsoft Teams の **チャットまたはチャネルでメッセージを投稿する** を追加し `PostTeams` に改名します。「投稿者」は「ユーザー」、「投稿先」は「チャネル」。**チーム**と**チャネル**はドロップダウンからテスト先を固定選択します。**メッセージ**は HTML 編集表示（`</>`）に切り替え、次の式を挿入します。「設定」→「再試行ポリシー」は「なし」です。

```text
replace(replace(replace(replace(body('ParseArgs')?['text'], '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), decodeUriComponent('%0A'), '<br>')
```

Teams コネクタの投稿サイズは HTML 込みで約 28 KB です。初回は短いテスト文を使ってください。テナントで Workflows アプリが許可されていることも確認します。[Microsoft Teams コネクタ仕様](https://learn.microsoft.com/en-us/connectors/teams/)

## 5　結果を返す

`PostTeams` の後ろに成功と失敗の並列分岐を作ります。各枝で SharePoint の HTTP 要求を使い、方法、URI、Content-Type、X-HTTP-Method は `Claim` と同じ値にします。結果更新だけは所有を取得済みの同じ行の状態列だけを MERGE し、`IF-MATCH` に `*` を設定します。

- 成功枝は実行条件「成功」。本文に以下を貼ります。フロー実行名は Power Automate の実行履歴と照合する識別子です。デザイナー上で式が展開されない場合は `workflow()?['run']?['name']` を fx から該当箇所に挿入します。

  ```json
  {"Status":"Succeeded","ResultJson":"{\"flowRunId\":\"@{workflow()?['run']?['name']}\"}","ErrorCode":""}
  ```

- 失敗枝は「実行条件の構成」で **失敗**と**タイムアウト**のみ選択。本文は `{"Status":"Unknown","ErrorCode":"TEAMS_RESULT_UNKNOWN"}`。受付の成否が確定できないため、実行履歴と実チャネルを照合します。
- **保存 → テスト → 手動** を選んで Hub からデモを送信します。Hub は承認後に行を作成し、初回約25秒、その後約45秒ごとに結果を照会します。「完了」カードを展開すると結果を読めます。`Running` のままなら結果更新アクションを調べます。投稿済みの行の再投入は重複投稿につながります。

## 他のツールも使用する場合

レベル 3 のデモは `teams.post` のみ許可します。拡張時は手順 3 のツール固定条件を許可するツール名の判定に変更し、**コントロール → スイッチ** の「オン」に `outputs('Row')?['Tool']` を指定します。各 case 内で個別に JSON 解析、宛先・期限検証、Claim、実行、結果更新を行います。既定の枝は `Failed / UNKNOWN_TOOL` とします。

- `outlook.send` は `recipientKey`（列挙値 `owner`）、`subject`（1〜256文字）、`text` を必須文字列とするスキーマを使います。**メールの送信 (V2)** の宛先は固定アドレスを選び、件名と HTML エスケープした本文を渡します。
- `sharepoint.createItem` は `listKey`（列挙値 `tasks`）、`title`（1〜256文字）、`text` を必須文字列とするスキーマを使います。**項目の作成**のサイトとリストは固定し、タイトルと本文のみをマップします。

両ケースとも追加プロパティは拒否し、本文は 1〜64000 文字、非冪等アクションの再試行は「なし」にします。許可キーは Hub の `config/tools.json` とそろえます。

## 動作確認チェックリスト

- [ ] デモの下書きを送信し、承認前にキュー行が増えない。
- [ ] 一度「却下」し、Teams に投稿がない。新しい依頼で「修正」を試し、修正した本文を確認して承認できる。
- [ ] 承認後、RequestId が一意の一行に Pending → Running → Succeeded が記録され、固定チャネルに修正後の本文が一件だけ表示される。
- [ ] Hub の完了カードの flowRunId が実行履歴と一致する。
- [ ] テスト行で期限切れ、未知キー、不正 JSON は Failed になる。別ユーザー作成の行にはフローが起動しない。
- [ ] テスト用コピーで古い ETag の Claim が 412 になり、投稿がスキップされる。
- [ ] 結果不明のテスト行でカードが「要確認」になる。チャネルとリストを確認し「同じ要求を照会」を押しても重複投稿されない。

## 困ったとき

実行履歴に何も出ない場合はトリガー条件のメール表記を確認してください。本人が作成した行の作成者メールと、式に設定したメールを照合します。
