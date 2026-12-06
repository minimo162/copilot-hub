import { ATTACH_LIMITS } from "@hub/contracts";
import { formatBytes } from "./format";
import type {
  AccountKind,
  DriverState,
  ModelPreference,
  NoteCode,
  RunStatus,
  SyncStatusValue,
  TurnReason,
  TurnStatus,
  TurnStep,
} from "@hub/contracts";

/** 状態の調子（色は必ずアイコン＋文字と組で使う） */
export type Tone = "ok" | "run" | "warn" | "bad" | "idle";

export const STEP_LABELS: Record<TurnStep, string> = {
  launch: "起動",
  model: "切替",
  attach: "添付",
  send: "送信",
  generate: "生成",
  collect: "回収",
};

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  queued: "予約中",
  running: "実行中",
  waiting_user: "操作待ち",
  needs_attention: "要対応",
  done: "完了",
  cancelled: "中止済み",
  failed: "失敗",
};

export const TURN_STATUS_LABELS: Record<TurnStatus, string> = {
  waiting: "待機",
  queued: "順番待ち",
  running: "実行中",
  retrying: "再送中",
  waiting_user: "要対応",
  done: "回収済み",
  failed: "失敗",
  skipped: "省略",
  cancelled: "中止",
};

export const TURN_STATUS_TONE: Record<TurnStatus, Tone> = {
  waiting: "idle",
  queued: "idle",
  running: "run",
  retrying: "warn",
  waiting_user: "warn",
  done: "ok",
  failed: "bad",
  skipped: "idle",
  cancelled: "idle",
};

export const MODEL_PREFERENCE_LABELS: Record<ModelPreference, string> = {
  assign: "おまかせ",
  opus: "opus",
  sonnet: "sonnet",
  gpt: "gpt",
  auto: "auto",
};

export interface DriverLabel {
  text: string;
  tone: Tone;
  /** 「Edge に接続」ボタンを出すか */
  connectable: boolean;
}

export const DRIVER_LABELS: Record<DriverState, DriverLabel> = {
  offline: { text: "Edge 未接続", tone: "bad", connectable: true },
  connecting: { text: "Edge に接続中", tone: "run", connectable: false },
  signin_required: { text: "サインインが必要", tone: "warn", connectable: false },
  account_mismatch: { text: "職場アカウントが不一致", tone: "warn", connectable: false },
  work_mode_required: { text: "職場モードに切り替えが必要", tone: "warn", connectable: false },
  profile_mismatch: { text: "専用 Edge ではありません", tone: "bad", connectable: true },
  ready: { text: "Edge 接続中", tone: "ok", connectable: false },
  busy: { text: "Edge 接続中・実行中", tone: "run", connectable: false },
  error: { text: "Edge の接続エラー", tone: "bad", connectable: true },
};

/**
 * アカウント種別を踏まえた接続状態の表示。
 * 個人（personal）では職場モード・職場アカウントの照合をしない（サーバー C2）ため、
 * 「職場」を前提にした文言を出さない。
 */
export function driverLabel(state: DriverState, kind: AccountKind): DriverLabel {
  if (kind === "personal") {
    if (state === "account_mismatch") return { text: "アカウントが不一致", tone: "warn", connectable: false };
    // 個人モードではモード照合をしない。古い状態が残っていても「職場モード」は案内しない
    if (state === "work_mode_required") return { text: "Copilot の画面を確認中", tone: "run", connectable: false };
  }
  return DRIVER_LABELS[state];
}

/** 画面上部の「アカウント」表示（種別・保存済みアカウント・接続状態から決める） */
export function accountStatus(kind: AccountKind, account: string, state: DriverState | null): { text: string; tone: Tone } {
  const has = account.trim() !== "";
  const verified = state === "ready" || state === "busy";
  if (kind === "personal") {
    if (state === "account_mismatch") return { text: "アカウントが不一致", tone: "warn" };
    // メール未指定なら照合しない（サーバー C2）ので「確認済み」とは言わない
    if (!has) return { text: "個人アカウント", tone: "idle" };
    return { text: verified ? "個人アカウント確認済み" : "個人アカウント設定済み", tone: "ok" };
  }
  if (state === "account_mismatch") return { text: "職場アカウントが不一致", tone: "warn" };
  if (!has) return { text: "職場アカウント未設定", tone: "idle" };
  return { text: verified ? "職場アカウント確認済み" : "職場アカウント設定済み", tone: "ok" };
}

export const SYNC_STATUS_LABELS: Record<SyncStatusValue, string> = {
  idle: "待機",
  queued: "同期待ち",
  running: "同期中",
  done: "同期済み",
  needs_attention: "要確認",
};

/** 自動回復・縮退メモの見出し（本文はサーバーの text を優先） */
export const NOTE_LABELS: Record<NoteCode, { text: string; tone: Tone }> = {
  RESENT_NO_RESPONSE: { text: "応答が始まらないため新しいチャットで再送しました", tone: "warn" },
  MODEL_UNAVAILABLE: { text: "指定モデルを選べないため auto で実行しました", tone: "warn" },
  MODEL_FALLBACK: { text: "上限バナーを検知して auto に切り替えて再送しました", tone: "warn" },
  RESENT_SEND_UNKNOWN: { text: "送信できたか不明なため会話を破棄して再送しました", tone: "warn" },
  UNKNOWN_ATTACHMENT_DROPPED: { text: "計画にあった不明な添付名を除外しました", tone: "warn" },
  PLAN_REPAIRED: { text: "計画 JSON を 1 回修復しました", tone: "warn" },
  DEGRADED_SINGLE_WORKER: { text: "計画を読み取れなかったため単一ワーカーで回答しました", tone: "warn" },
  MEMORY_PROPOSALS_DROPPED: { text: "形式が不正な記憶の提案を破棄しました", tone: "warn" },
  BUSY_RETRIED: { text: "混雑のため待機して「続けて」を送りました", tone: "warn" },
  ATTACH_RETRIED: { text: "添付をやり直しました", tone: "warn" },
  SESSION_RECOVERED: { text: "会話を失ったため新しい会話で再開しました", tone: "warn" },
  WITHOUT_ATTACHMENTS: { text: "添付なしで続行しました", tone: "warn" },
  REDELEGATE_RENUMBERED: { text: "追加タスクの ID が重複したため続き番号に振り直しました", tone: "idle" },
  REDELEGATE_FORCED_FINAL: { text: "再委譲は 2 ラウンドまでのため、この統合を最終回答として確定しました", tone: "warn" },
  INFO: { text: "補足", tone: "idle" },
};

/** 要対応・失敗の理由コード → 平文（コードは等幅で併記する。TURN_REASONS を網羅） */
export const REASON_TEXT: Record<TurnReason, string> = {
  ATTACH_FAILED: "ファイルを添付できませんでした。自動のやり直し（ファイル選択方式・再添付・開き直し 2 回）を使い切りました。",
  SIGNIN_REQUIRED: "Copilot のサインインが切れています。専用 Edge でサインインしてから再試行してください。",
  CDP_OFFLINE: "専用 Edge との接続が切れました。再接続すると中断した所から再開できます。",
  CDP_PROFILE_MISMATCH: "接続先が専用 Edge ではありません。専用 Edge を起動し直してください。",
  ACCOUNT_MISMATCH: "専用 Edge のサインイン先が設定のアカウントと一致しません。",
  WORK_MODE_REQUIRED: "Copilot を「職場」モードに切り替えてください。",
  TEMP_CHAT_ON: "「一時的なチャット」を解除できませんでした。",
  UNKNOWN_DOM: "Copilot の画面を読み取れませんでした。",
  INPUT_MISMATCH: "入力欄の内容が依頼文と一致しないため送信を止めました。",
  SEND_UNCONFIRMED: "送信できたか確認できませんでした。",
  NO_RESPONSE: "応答が始まりませんでした（165 秒・新しいチャットで再送 1 回）。",
  RESPONSE_TIMEOUT: "応答が時間内に終わりませんでした。",
  COPILOT_LIMIT_AUTO: "auto に切り替えても利用上限に達しています。",
  COPILOT_BUSY: "Copilot が混雑しています（「続けて」3 回で打ち切り）。",
  COPILOT_UNAVAILABLE: "Copilot を利用できません。",
  CONVERSATION_MISMATCH: "想定と違う会話が開いています。",
  STOP_UNCONFIRMED: "生成の停止を確認できませんでした。",
  DUPLICATE_TABS: "専用 Edge の Copilot タブを 1 枚にしてください。",
  RESTARTED: "アプリの再起動で中断しました。",
  MANUAL: "自動操作が OFF のため、手順に沿って手動で進めます。",
  ABANDONED: "このワーカーを外して統合しました。",
  CANCELLED: "中止しました。",
  PARTIAL_INTEGRATE: "残りの結果で統合するため、このワーカーを外しました。",
  ALL_WORKERS_FAILED: "すべてのワーカーが失敗しました。",
  DEPENDENCY_FAILED: "依存先のタスクが失敗したため実行しませんでした。",
  PLAN_REPAIR: "計画 JSON の修復依頼を手動で送ってください。",
  WAITING_USER: "操作を待っています。",
  PROMPT_TOO_LONG:
    "Copilot に一度に送れる長さを超えたため、自動では送信しませんでした。「手動で進める」で内容を確かめて送るか、依頼を中止して依頼文・添付を短くしてください。",
  INTERNAL: "アプリ内部でエラーが起きました。",
  MIGRATED_TO_V1: "以前の版で未完了だった依頼のため、更新時に閉じました。",
};

/** 異常ではない理由（info・中立の調子で出す） */
export const NEUTRAL_REASONS: ReadonlySet<string> = new Set<TurnReason>(["MANUAL", "PLAN_REPAIR"]);

/** reason 文字列の先頭にある大文字コード（例 "ATTACH_FAILED: …"）を取り出す */
export function reasonCode(reason: string): string {
  const m = /^([A-Z][A-Z0-9_]{2,})\b/.exec(reason.trim());
  return m ? m[1] : "";
}

/** reason 文字列 → { code, text }。未知コードは本文をそのまま使う */
export function describeReason(reason: string): { code: string; text: string } {
  const code = reasonCode(reason);
  const rest = code ? reason.trim().slice(code.length).replace(/^[\s:：-]+/, "") : reason.trim();
  const known = code && code in REASON_TEXT ? REASON_TEXT[code as TurnReason] : undefined;
  if (known) return { code, text: rest ? `${known}（${rest}）` : known };
  return { code, text: rest || (code ? "原因の詳細はありません。" : "") };
}

/**
 * API エラーコード → 平文（何が起きたか＋次に何をすればよいか）。
 * サーバーが返しうるコード（apps/server/src の `new Fault("…")`）はすべてここか REASON_TEXT に載せる。
 * 漏れは tests/web-labels.test.ts がソースを走査して落とす。
 */
export const API_ERROR_TEXT: Record<string, string> = {
  // 実行・スレッド
  RUN_QUEUE_FULL: "このスレッドは実行中 1 件と予約 1 件で埋まっています。どちらかが終わってから送信してください。",
  QUEUE_BUSY: "ほかの依頼を実行中のため受け付けられませんでした。終わってからもう一度操作してください。",
  KEY_REUSED: "同じ送信が別の内容で使われました。もう一度送信してください。",
  TEXT_REQUIRED: "指示を入力してください（ファイルだけでは送信できません）。",
  THREAD_BUSY: "実行中・予約中の依頼があるスレッドは削除できません。依頼を中止するか、終わってから削除してください。",
  RUN_CHANGED: "依頼の状態が変わっていました。最新の状態を確かめてから、もう一度操作してください。",
  INVALID_STATE: "いまの状態ではこの操作はできません。最新の状態を確かめてください。",
  NO_COMPLETED_WORKERS: "回収できたワーカーの結果が無いため統合できません。「再試行」か「依頼を中止」を選んでください。",
  NOT_FOUND: "対象が見つかりません（削除されたか、まだ作られていません）。画面を読み直してください。",
  INVALID_INPUT: "入力の形式が正しくありません。内容を確かめてもう一度操作してください。",
  BODY_TOO_LARGE: "送ったデータが大きすぎます。添付や本文を小さくしてください。",
  INVALID_CURSOR: "更新の受信位置がずれました。画面を読み直してください。",
  INVALID_PAGE: "Copilot の画面が想定と違います。専用 Edge で Copilot を開き直してから再試行してください。",
  PAGE_OPERATION_FAILED: "Copilot の画面を操作できませんでした。専用 Edge の画面を確かめてから再試行してください。",
  TARGET_MISMATCH: "操作しようとした Copilot のタブが見つかりません。専用 Edge の Copilot タブを開き直して再試行してください。",
  INTERNAL: "アプリ内部でエラーが起きました。もう一度試し、続く場合はアプリを再起動してください。",
  MIGRATION_INVALID_RUN: "以前の版のデータを読み替えられませんでした。データ領域をバックアップしてから、新しいデータ領域で起動してください。",
  UNSUPPORTED_SCHEMA: "このデータ領域は新しい版のアプリで作られています。新しい版で開くか、別のデータ領域を指定してください。",
  // セッション・接続
  SESSION_REQUIRED: "セッションが切れました。アプリを終了して起動し直してください。",
  TOKEN_EXPIRED: "起動リンクの有効期限が切れています。アプリを終了して起動し直してください。",
  CSRF_DENIED: "安全確認に失敗しました。画面を読み直してください。続く場合はアプリを起動し直してください。",
  ORIGIN_DENIED: "このページからは操作できません。起動時に開いたページから操作してください。",
  NETWORK: "サーバーに接続できません。copilot-hub が起動しているか確認してください。",
  SETUP_REQUIRED:
    "専用 Edge を開くには、設定で自動操作を ON にするか SharePoint のサイト URL を保存してください。アカウント種別が職場（M365）のとき、または SharePoint 同期を使うときは、職場アカウントも保存が要ります。",
  CDP_OFFLINE: "専用 Edge に接続できません。「Edge に接続」（SharePoint 同期だけなら設定の「専用 Edge を開く」）で開いてから、もう一度操作してください。",
  CDP_PROFILE_MISMATCH: "接続先が専用 Edge ではありません。専用 Edge を閉じて開き直すか、設定の CDP ポートを変えてください。",
  DUPLICATE_TABS: "専用 Edge に Copilot のタブが複数あります。1 枚にしてから再試行してください。",
  AUTH_REQUIRED: "SharePoint のサインインが必要です。専用 Edge で SharePoint のサイトを開き、職場アカウントでサインインしてください。",
  // 添付（サーバー側の再検証。文言はクライアント側の即時除外と揃える：lib/attach.ts）
  DUPLICATE_FILENAME: "同じ名前のファイルを添付済みです",
  TOO_MANY_FILES: `1 回の依頼に添付できるのは ${ATTACH_LIMITS.maxFiles} 件までです`,
  FILE_TOO_LARGE: `1 ファイル ${formatBytes(ATTACH_LIMITS.maxFileBytes)} までです`,
  TOTAL_SIZE_EXCEEDED: `合計 ${formatBytes(ATTACH_LIMITS.maxTotalBytes)} を超えます`,
  UNSUPPORTED_EXTENSION: "対応していない形式です",
  EMPTY_FILE: "空のファイル（0 バイト）です",
  INVALID_FILENAME: "ファイル名を扱えません。名前を変えてから添付してください",
  SYMLINK_REJECTED: "ショートカット（リンク）は添付できません",
  INVALID_PATH: "扱えない場所のファイルです。ファイルをいったん別の場所に保存してから添付してください",
  PATH_OUTSIDE_STAGING: "添付の保存先が正しくありません。添付し直してください",
  ATTACHMENT_IN_USE: "この添付は送信済みの依頼で使われているため外せません",
  ATTACHMENT_NOT_FOUND: "添付が見つかりません。添付し直してください",
  ATTACHMENT_MISSING_ON_DISK: "添付ファイルがデータ領域から消えています。添付し直してください",
  DUPLICATE_ATTACHMENT_ID: "同じ添付が二重に指定されました。添付を確かめて送信し直してください",
  // 長期記憶
  DIFF_CHANGED: "内容が変わったため差分を更新しました。確かめてからもう一度選んでください。",
  BASE_CHANGED: "正本が更新されていました。最新を読み込んでから差分を取り直してください。",
  PROPOSAL_CLOSED: "この提案はすでに処理済みです。",
  CANONICAL_REQUIRED: "編集できるのは 4 つの正本（RULES・CONTEXT・INDEX・METHODS）だけです。",
  INVALID_MEMORY_PROPOSAL: "記憶の更新提案の形式が正しくありません。内容を直してもう一度作ってください。",
  // SharePoint 同期
  SYNC_NOT_CONFIGURED: "SharePoint 同期は未設定です（ローカルのみで動作中）。同期する場合は設定でサイト URL を保存してください。",
  SYNC_BUSY: "同期を実行中です。終わってからもう一度操作してください。",
  USE_SEPARATE_DATA_DIRECTORY:
    "一度同期した端末では、別のサイト・ライブラリ・基点フォルダー・職場アカウントへ切り替えられません。アプリを終了し、新しいデータ領域を指定して起動してください。",
  ETAG_REQUIRED: "SharePoint の版を確認できませんでした。同期をもう一度実行してから選び直してください。",
  REMOTE_CHANGED: "SharePoint の版が先に変わりました。競合として表示される両方の版を見て選んでください。",
  RETRY_AFTER: "SharePoint が混み合っています。少し待つと自動で再試行します。",
  SP_404: "SharePoint の同期先が見つかりません。サイト URL・ライブラリ・基点フォルダーと権限を確かめ、必要なら「フォルダーを初期化」を押してください。",
  SP_FORBIDDEN: "SharePoint の同期先に書き込む権限がありません。サイトの権限を確かめてください。",
};

/** SharePoint の HTTP 状態コード由来（`SP_<状態>`）の汎用文 */
const SP_STATUS = /^SP_(\d{3})$/;

/** API エラーコードの説明があるか（REASON_TEXT・SP_<状態>・HTTP_<状態> も含む） */
export function hasErrorText(code: string): boolean {
  return code in API_ERROR_TEXT || code in REASON_TEXT || SP_STATUS.test(code) || /^HTTP_\d{3}$/.test(code);
}

/**
 * API エラーコード → 平文。未登録のコードは汎用文の末尾に「（CODE）」を付け、
 * 画面（InlineError）はそれを等幅のコードとして表示する。
 */
export function apiErrorText(code: string): string {
  const known = API_ERROR_TEXT[code];
  if (known) return known;
  if (code in REASON_TEXT) return REASON_TEXT[code as TurnReason];
  const sp = SP_STATUS.exec(code);
  if (sp) return `SharePoint への要求が失敗しました（HTTP ${sp[1]}）。少し待ってから同期をやり直してください。（${code}）`;
  return `処理を完了できませんでした。もう一度試し、続く場合はアプリを再起動してください。（${code}）`;
}

/** 末尾の「（CODE）」を等幅のコードとして分ける（apiErrorText の未登録コードの汎用文を InlineError が表示する） */
export function splitErrorCode(message: string): { text: string; code: string } {
  const m = /^([\s\S]*?)（([A-Z][A-Z0-9_]{2,})）$/.exec(message.trim());
  return m ? { text: m[1], code: m[2] } : { text: message, code: "" };
}
