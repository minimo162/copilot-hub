/** 添付ファイルの件数・サイズ上限（CONTRACT §4） */
export const ATTACH_LIMITS = {
  maxFiles: 10,
  maxFileBytes: 50 * 1024 * 1024,
  maxTotalBytes: 200 * 1024 * 1024,
} as const;

/** 受付可能な添付ファイル拡張子の暫定一覧（CONTRACT §4。N1 が最終確定） */
export const ATTACH_EXTENSIONS = [
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".csv",
  ".txt",
  ".md",
  ".json",
  ".html",
  ".htm",
  ".png",
  ".jpg",
  ".jpeg",
  ".bmp",
  ".webp",
] as const;

/** 許可された添付ファイル拡張子型（CONTRACT §4） */
export type AttachExtension = (typeof ATTACH_EXTENSIONS)[number];

/** ワーカー・オーケストレーターで指定可能なモデルキー一覧（CONTRACT §2・§3.2） */
export const MODEL_KEYS = ["opus", "sonnet", "gpt", "auto"] as const;

/** モデルキー型（CONTRACT §2・§3.2） */
export type ModelKey = (typeof MODEL_KEYS)[number];

/** 窓口 run 作成時のモデル指定オプション一覧（CONTRACT §3.2・§5） */
export const MODEL_PREFERENCES = ["assign", ...MODEL_KEYS] as const;

/** 窓口 run 作成時のモデル指定型（CONTRACT §3.2・§5） */
export type ModelPreference = (typeof MODEL_PREFERENCES)[number];

/** 1 ターン内の 6 段階進捗ステップ一覧（CONTRACT §2・§3.5） */
export const TURN_STEPS = [
  "launch",
  "model",
  "attach",
  "send",
  "generate",
  "collect",
] as const;

/** ターン進捗ステップ型（CONTRACT §2・§3.5） */
export type TurnStep = (typeof TURN_STEPS)[number];

/** 長期記憶の正本ファイル名一覧（CONTRACT §8.1・§8.2） */
export const CANONICAL_FILES = [
  "RULES.md",
  "CONTEXT.md",
  "INDEX.md",
  "METHODS.md",
] as const;

/** 長期記憶の正本ファイル名型（CONTRACT §8.1・§8.2） */
export type CanonicalFile = (typeof CANONICAL_FILES)[number];

/** ワーカー並列数の最小・最大・既定値（CONTRACT §3.2・§7） */
export const CONCURRENCY = {
  min: 2,
  max: 4,
  default: 3,
} as const;

/** 許可されるワーカー並列数のリテラル一覧（CONTRACT §3.2・§5・§7） */
export const CONCURRENCY_VALUES = [2, 3, 4] as const;

/** ワーカー並列数型（CONTRACT §3.2・§5・§7） */
export type Concurrency = (typeof CONCURRENCY_VALUES)[number];

/** 1 計画あたりの最大タスク数（CONTRACT §3.2） */
export const MAX_TASKS = 8 as const;

/** 1 run あたりの最大委譲ラウンド数（CONTRACT §3.1） */
export const MAX_ROUNDS = 2 as const;

/** 1 回答あたりの最大記憶提案件数（CONTRACT §8.2） */
export const MAX_MEMORY_PROPOSALS = 8 as const;

/** Run の状態一覧（CONTRACT §3.5） */
export const RUN_STATUSES = [
  "queued",
  "running",
  "waiting_user",
  "needs_attention",
  "done",
  "cancelled",
  "failed",
] as const;

/** Run の状態型（CONTRACT §3.5） */
export type RunStatus = (typeof RUN_STATUSES)[number];

/** Run のフェーズ一覧（CONTRACT §3.5） */
export const RUN_PHASES = ["plan", "workers", "integrate", "done"] as const;

/** Run のフェーズ型（CONTRACT §3.5） */
export type RunPhase = (typeof RUN_PHASES)[number];

/** Turn / Task の状態一覧（CONTRACT §3.5） */
export const TURN_STATUSES = [
  "waiting",
  "queued",
  "running",
  "retrying",
  "waiting_user",
  "done",
  "failed",
  "skipped",
  "cancelled",
] as const;

/** Turn / Task の状態型（CONTRACT §3.5） */
export type TurnStatus = (typeof TURN_STATUSES)[number];

/** 自動回復・縮退・補足の記録コード一覧（CONTRACT §2・§3.2・§3.3・§3.6） */
export const NOTE_CODES = [
  "RESENT_NO_RESPONSE",
  "MODEL_UNAVAILABLE",
  "MODEL_FALLBACK",
  "RESENT_SEND_UNKNOWN",
  "UNKNOWN_ATTACHMENT_DROPPED",
  "PLAN_REPAIRED",
  "DEGRADED_SINGLE_WORKER",
  "MEMORY_PROPOSALS_DROPPED",
  "BUSY_RETRIED",
  "ATTACH_RETRIED",
  "SESSION_RECOVERED",
  "WITHOUT_ATTACHMENTS",
  "REDELEGATE_RENUMBERED",
  "REDELEGATE_FORCED_FINAL",
  "INFO",
] as const;

/** 自動回復・縮退・補足の記録コード型（CONTRACT §2・§3.5・§3.6） */
export type NoteCode = (typeof NOTE_CODES)[number];

/** CDP ドライバーおよびヘルス表示の接続状態一覧（CONTRACT §2・§5・§6） */
export const DRIVER_STATES = [
  "offline",
  "connecting",
  "signin_required",
  "account_mismatch",
  "work_mode_required",
  "profile_mismatch",
  "ready",
  "busy",
  "error",
] as const;

/** CDP ドライバーの接続状態型（CONTRACT §2・§5・§6） */
export type DriverState = (typeof DRIVER_STATES)[number];

/** 記憶提案の状態一覧（CONTRACT §8.2・§8.3） */
export const MEMORY_PROPOSAL_STATUSES = [
  "pending",
  "approved",
  "rejected",
] as const;

/** 記憶提案の状態型（CONTRACT §8.2・§8.3） */
export type MemoryProposalStatus = (typeof MEMORY_PROPOSAL_STATUSES)[number];

/** 記憶同期モード一覧（CONTRACT §5・§8.5） */
export const SYNC_MODES = ["local", "sharepoint"] as const;

/** 記憶同期モード型（CONTRACT §5・§8.5） */
export type SyncMode = (typeof SYNC_MODES)[number];

/** 同期ジョブ状態一覧（CONTRACT §5・§8.5） */
export const SYNC_STATUS_VALUES = [
  "idle",
  "queued",
  "running",
  "done",
  "needs_attention",
] as const;

/** 同期ジョブ状態型（CONTRACT §5・§8.5） */
export type SyncStatusValue = (typeof SYNC_STATUS_VALUES)[number];

/** アカウント種別一覧（職場 M365／個人、v1.0.1 C1） */
export const ACCOUNT_KINDS = ["work", "personal"] as const;

/** アカウント種別型（v1.0.1 C1） */
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

/** Copilot 接続先として許可する Microsoft 公式ホスト一覧（CONTRACT §0・§7） */
export const ALLOWED_COPILOT_HOSTS = [
  "m365.cloud.microsoft",
  "copilot.cloud.microsoft",
  "www.microsoft365.com",
] as const;

/** 相互リダイレクト後に同一の Copilot 面として扱う公式ホスト一覧（v1.0.1 C3） */
export const COPILOT_SURFACE_HOSTS = [
  "m365.cloud.microsoft",
  "copilot.cloud.microsoft",
] as const;

/**
 * 2 つの URL が同一の Copilot 面を指すか判定する純関数（v1.0.1 C3）。
 * - origin 完全一致（`about:blank` 等の `"null"` origin は除外）
 * - または両方 https（標準ポート）かつ両ホストが `COPILOT_SURFACE_HOSTS` に含まれる
 */
export const sameCopilotSurface = (a: string, b: string): boolean => {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.origin === "null" || ub.origin === "null") return false;
    if (ua.origin === ub.origin) return true;
    if (ua.protocol !== "https:" || ub.protocol !== "https:") return false;
    if (ua.port !== "" || ub.port !== "") return false;
    const hosts: readonly string[] = COPILOT_SURFACE_HOSTS;
    return hosts.includes(ua.hostname) && hosts.includes(ub.hostname);
  } catch {
    return false;
  }
};

/**
 * Turn / Task / Run の `reason` に入る理由コード一覧（CONTRACT §3.5・§3.6）。
 * `reason` の形式は `CODE` または `CODE: 詳細`（空文字＝理由なし）。
 * 先頭の 18 件は CDP ドライバーが `Fault(code)` で送出するコード（`DUPLICATE_TABS` を含む）、
 * 残りはエンジンが付けるコード。
 */
export const TURN_REASONS = [
  "CANCELLED",
  "CDP_OFFLINE",
  "CDP_PROFILE_MISMATCH",
  "SIGNIN_REQUIRED",
  "ACCOUNT_MISMATCH",
  "WORK_MODE_REQUIRED",
  "TEMP_CHAT_ON",
  "UNKNOWN_DOM",
  "INPUT_MISMATCH",
  "ATTACH_FAILED",
  "SEND_UNCONFIRMED",
  "NO_RESPONSE",
  "RESPONSE_TIMEOUT",
  "COPILOT_LIMIT_AUTO",
  "COPILOT_BUSY",
  "COPILOT_UNAVAILABLE",
  "CONVERSATION_MISMATCH",
  "STOP_UNCONFIRMED",
  "DUPLICATE_TABS",
  "MANUAL",
  "RESTARTED",
  "ABANDONED",
  "PARTIAL_INTEGRATE",
  "ALL_WORKERS_FAILED",
  "DEPENDENCY_FAILED",
  "PLAN_REPAIR",
  "WAITING_USER",
  "PROMPT_TOO_LONG",
  "INTERNAL",
  "MIGRATED_TO_V1",
] as const;

/** 理由コード型（CONTRACT §3.5・§3.6） */
export type TurnReason = (typeof TURN_REASONS)[number];

/**
 * `Msg.label` の規約（CONTRACT §3・§6）。
 * - ユーザー発言：`user`
 * - plan 段の本文（delegate 計画の前置き）：`plan`
 * - ワーカー出力：タスク ID（`T1`…）
 * - integrate の中間（redelegate 時の本文）：`integrate-<n>`
 * - 最終回答：必ず `final`（direct・単一ワーカー縮退・通常すべて）
 */
export const MSG_LABELS = {
  user: "user",
  plan: "plan",
  final: "final",
} as const;

/** integrate 中間メッセージの label（`integrate-<n>`） */
export const integrateLabel = (round: number): string => `integrate-${round}`;
