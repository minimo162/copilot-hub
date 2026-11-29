const labels: Record<string, string> = {
  queued: "順番待ち",
  running: "実行中",
  done: "完了",
  failed: "失敗",
  cancelled: "中止",
  rejected: "却下",
  waiting_user: "操作待ち",
  needs_attention: "要確認",
  waiting_remote: "共有先の処理待ち",
  DUPLICATE_TABS: "専用 Edge の重複タブを閉じてから再開してください。",
  TARGET_MISMATCH: "専用 Edge で登録したサイトを開いてください。",
  CDP_PROFILE_MISMATCH: "CDP ポートが専用 Edge と一致しません。専用ウィンドウを閉じ、ポートを確認して再起動してください。",
  COPILOT_NOT_READY: "専用 Edge でログインを完了し、入力欄が表示されてから再開してください。",
  COPILOT_LIMIT: "Copilot の利用制限が表示されました。画面の案内に従ってください。",
  CDP_OFFLINE: "専用 Edge を起動して再接続してください。",
  ACCOUNT_MISMATCH:
    "専用 Edge のサインイン先と設定のアカウントを確認してください。",
  INVALID_INPUT: "入力内容と URL の形式を確認してください。",
  AUTH_REQUIRED: "専用 Edge で再ログインして同期してください。",
  INVALID_PATH:
    "対象外のファイル名です。名前または保存場所を確認してください。",
  THREAD_BUSY: "処理中の依頼と承認を終了してから削除してください。",
  QUEUE_LOOKUP_INVALID:
    "共有キューの RequestId 列と一意制約を確認してから再照会してください。",
  QUEUE_BUSY: "処理の終了後にもう一度操作してください。",
  APPROVAL_EXPIRED:
    "承認期限が切れました。必要なら新しい依頼を作成してください。",
  USE_SEPARATE_DATA_DIRECTORY:
    "同期済みの接続先です。別のデータ領域で起動してください。",
  SESSION_REQUIRED: "セッションが切れました。アプリを再起動してください。",
  TOKEN_EXPIRED: "起動リンクの期限が切れました。アプリを再起動してください。",
  SETUP_REQUIRED: "設定でアカウントとサイトを登録してください。",
  DIFF_CHANGED: "共有版が更新されました。最新の差分を確認してください。",
  CONFIRM_REMOTE_STATE:
    "共有先の状態を確認してから、確認済みとして終了してください。",
  PAYLOAD_CHANGED:
    "共有先の要求内容が異なります。キューの内容を確認してください。",
  WORK_MODE_REQUIRED: "専用 Edge で Copilot の職場モードを選択してください。",
  LOCAL_FILE_FAILED: "ファイルの保存先とアクセス権を確認してください。",
  LOCAL_READ_FAILED: "ファイルを読み込めません。アクセス権を確認してください。",
  INIT_MEMORY_FOLDERS: "記憶フォルダーを初期化してください。",
  SP_404: "SharePoint の対象が見つかりません。サイトと保存先を確認してください。",
  RETRY_AFTER: "SharePoint が混み合っています。しばらく待ってください。",
  COPILOT_UNAVAILABLE: "Copilot が応答できません。専用 Edge の表示を確認してください。",
  NEW_CHAT_UNCONFIRMED: "新しい会話を確認できません。専用 Edge のチャットを確認してください。",
  RESPONSE_TIMEOUT: "回答の完了を確認できません。専用 Edge で回答を確認してください。",
  SP_FORBIDDEN: "共有先のアクセス権を確認してください。",
  APPROVAL_CHANGED: "最新の承認内容とアカウントを確認してください。",
};
export function label(value: string) {
  return (
    labels[value] ??
    (/^[A-Z][A-Z0-9_]+$/.test(value)
      ? "処理を完了できません。設定と接続状態を確認してください。（" +
        value +
        "）"
      : value)
  );
}
