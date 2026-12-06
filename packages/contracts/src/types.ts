import type {
  CanonicalFile,
  Concurrency,
  DriverState,
  MemoryProposalStatus,
  ModelKey,
  ModelPreference,
  NoteCode,
  RunPhase,
  RunStatus,
  SyncMode,
  SyncStatusValue,
  TurnStatus,
  TurnStep,
} from "./constants";
import type { Settings } from "./schemas";

/** スレッド（会話単位）のモデル（CONTRACT §5・§10） */
export interface Thread {
  id: string;
  title: string;
  created: number;
}

/** `GET /threads` の 1 件（未終了 run の状態をサイドバーの状態印に使う、CONTRACT §5） */
export interface ThreadSummary extends Thread {
  /** 未終了（queued/running/waiting_user/needs_attention）の run の状態。無ければ null */
  activeStatus: RunStatus | null;
}

/** スレッド内の発言・回答メッセージ（CONTRACT §5・§6・§10） */
export interface Msg {
  id: string;
  threadId: string;
  runId: string;
  role: "user" | "assistant";
  /**
   * 規約（`MSG_LABELS`）：ユーザー発言 `user`／plan 段の本文 `plan`／ワーカー出力はタスク ID（`T1`…）／
   * integrate の中間 `integrate-<n>`／最終回答は必ず `final`。
   */
  label: string;
  text: string;
  revision: number;
  createdAt?: number;
}

/** ステージング済み添付ファイルの公開メタデータ（CONTRACT §4・§5） */
export interface Attachment {
  id: string;
  threadId: string;
  runId: string | null;
  name: string;
  size: number;
  sha256: string;
  createdAt: number;
}

/** 自動回復・縮退・補足の 1 件記録（CONTRACT §3.5・§3.6） */
export interface RunNote {
  code: NoteCode;
  text: string;
  at: number;
}

/** run へ注入された長期記憶の参照記録（CONTRACT §8.4） */
export interface MemoryRef {
  name: string;
  hash: string;
  lines: number;
  total: number;
  truncated: boolean;
}

/** オーケストレーター／ワーカー共通のターン実行状態ビュー（プロンプト・出力全文は含まない、CONTRACT §3.5・§6） */
export interface TurnView {
  turnId: string;
  kind: "plan" | "integrate" | "worker";
  round: number;
  status: TurnStatus;
  step: TurnStep | null;
  model: ModelKey;
  modelUsed: ModelKey | null;
  attempt: number;
  startedAt: number | null;
  finishedAt: number | null;
  progress: string;
  reason: string;
  notes: RunNote[];
}

/** ワーカーレーン表示用のタスク状態ビュー（プロンプト・出力全文は含まない、CONTRACT §3.5・§6） */
export interface TaskView {
  id: string;
  worker: string;
  title: string;
  model: ModelKey;
  modelUsed: ModelKey | null;
  status: TurnStatus;
  step: TurnStep | null;
  attempt: number;
  startedAt: number | null;
  finishedAt: number | null;
  progress: string;
  notes: RunNote[];
  attachments: string[];
  dependsOn: string[];
  reason: string;
  round?: number;
  /** このタスクでワーカー窓を 1 回以上実際に開いたか（未開窓・最初から手動・v1.0.0 保存済みは未設定） */
  windowOpened?: boolean;
}

/** run に確定した添付 1 件の表示用メタデータ（CONTRACT §4・§6） */
export interface RunAttachment {
  name: string;
  size: number;
}

/** run 全体のスナップショットビュー（プロンプト・出力全文は含まない、CONTRACT §3.5・§5・§6） */
export interface RunView {
  id: string;
  threadId: string;
  clientRequestId: string;
  text: string;
  status: RunStatus;
  phase: RunPhase;
  mode: "direct" | "delegate" | null;
  round: number;
  version: number;
  concurrency: Concurrency;
  modelPreference: ModelPreference;
  planRepaired: boolean;
  degraded: "single_worker" | null;
  reason: string;
  /** 依頼に添えた添付（送信済みチップに名前とサイズを出す） */
  attachments: RunAttachment[];
  turns: TurnView[];
  tasks: TaskView[];
  notes: RunNote[];
  memory: MemoryRef[];
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

/** 行単位 diff の 1 断片（CONTRACT §8.2・§8.3） */
export interface DiffPart {
  value: string;
  added: boolean;
  removed: boolean;
  count: number;
}

/** 記憶提案内の個別項目ビュー（conflict 情報付き、CONTRACT §8.2） */
export interface MemoryProposalEntry {
  index: number;
  target: CanonicalFile;
  category: string;
  op: "add" | "update";
  match?: string;
  line: string;
  formattedLine: string;
  reason: string;
  conflict: boolean;
  conflictReason?: string;
}

/** 正本ファイル更新の承認待ち／処理済み提案（CONTRACT §5・§8.2・§8.3） */
export interface MemoryProposal {
  id: string;
  source: "run" | "manual";
  runId: string | null;
  threadId: string | null;
  target: CanonicalFile;
  fileName: `canonical/${CanonicalFile}`;
  inboxFile: string | null;
  items: MemoryProposalEntry[];
  base: string;
  baseHash: string;
  proposedText: string;
  expectedHash: string;
  diff: DiffPart[];
  status: MemoryProposalStatus;
  conflict: boolean;
  createdAt: number;
  decidedAt: number | null;
}

/** 記憶ファイル内の構造化 1 行エントリ（`- YYYY-MM-DD 【分類】本文`、CONTRACT §5・§8.1） */
export interface MemoryEntry {
  line: number;
  date: string;
  category: string;
  text: string;
}

/** `GET /memory/overview` 内の正本ファイル要約（CONTRACT §5） */
export interface MemoryFileSummary {
  name: string;
  hash: string;
  lines: number;
  updated: string;
  dirty: boolean;
}

/** `GET /memory/overview` の記憶概要ビュー（CONTRACT §5） */
export interface MemoryOverview {
  files: MemoryFileSummary[];
  inbox: number;
  archive: number;
  pending: number;
  sync: {
    mode: SyncMode;
    status: SyncStatusValue;
    last: number;
    conflicts: number;
  };
}

/** 永続化された記憶ファイルのレコード型（CONTRACT §8.1・§8.5） */
export interface FileEntry {
  id: string;
  name: string;
  text: string;
  etag: string;
  dirty: boolean;
  updated: string;
}

/** SharePoint 同期の競合レコード型（CONTRACT §5・§8.5） */
export interface Conflict {
  id: string;
  fileId: string;
  name?: string;
  remoteDeleted?: boolean;
  localMissing?: boolean;
  local: string;
  remote: string;
  etag: string;
  expectedHash: string;
  diff: DiffPart[];
}

/** 未認証時の `GET /health` 応答型（CONTRACT §5） */
export interface HealthPublic {
  ok: true;
}

/** 認証済み時の `GET /health` 応答型（CONTRACT §5） */
export interface HealthAuthenticated {
  ok: true;
  version: string;
  device: string;
  /** データ保存場所の絶対パス（設定画面「このアプリについて」に表示） */
  dataDir: string;
  automation: boolean;
  cdp: {
    state: DriverState;
    target: string;
  };
  queue: number;
  workers: {
    open: number;
  };
}

/** `GET /health` の応答型（未認証／認証済みの判別ユニオン、CONTRACT §5） */
export type Health = HealthPublic | HealthAuthenticated;

/** 全 API 共通エラー応答形式（CONTRACT §5） */
export interface ApiError<T = unknown> {
  code: string;
  message: string;
  retryable: boolean;
  requestId: string;
  current?: T;
}

/** `POST /session`・`GET /session` 応答型（CONTRACT §5） */
export interface SessionResponse {
  csrf: string;
}

/** `GET /health` 応答型（CONTRACT §5） */
export type HealthResponse = Health;

/** `GET /threads` 応答型（CONTRACT §5） */
export interface ThreadListResponse {
  threads: ThreadSummary[];
  cursor: number;
}

/** `POST /threads` 応答型（CONTRACT §5） */
export type CreateThreadResponse = Thread;

/** `GET /threads/:id` スナップショット応答型（CONTRACT §3.8・§5） */
export interface ThreadSnapshotResponse {
  thread: Thread;
  messages: Msg[];
  runs: RunView[];
  proposals: MemoryProposal[];
  drafts: Attachment[];
  cursor: number;
}

/** `DELETE /threads/:id` 応答型（CONTRACT §5） */
export interface DeleteThreadResponse {
  id: string;
}

/** `POST /threads/:id/attachments` 201 応答型（CONTRACT §4・§5） */
export interface UploadAttachmentResponse {
  id: string;
  name: string;
  size: number;
  sha256: string;
}

/** `DELETE /attachments/:id` 応答型（CONTRACT §4・§5） */
export interface DeleteAttachmentResponse {
  id: string;
}

/** `POST /threads/:id/runs` 202 応答型（CONTRACT §5） */
export interface CreateRunResponse {
  runId: string;
  status: RunStatus;
}

/** `POST /runs/:id/cancel` 応答型（CONTRACT §5） */
export interface RunCancelResponse {
  runId: string;
  status: RunStatus;
  version: number;
}

/** `GET /runs/:id/turns/:turnId/prompt` 応答型（CONTRACT §3.7・§5） */
export interface TurnPromptResponse {
  prompt: string;
  attachments: string[];
}

/** `POST /runs/:id/turns/:turnId/manual-response` 応答型（CONTRACT §3.7・§5） */
export interface ManualResponseResult {
  runId: string;
  status: RunStatus;
  version: number;
}

/** `POST /runs/:id/turns/:turnId/decision` 応答型（CONTRACT §5） */
export interface TurnDecisionResponse {
  runId: string;
  status: RunStatus;
  version: number;
}

/** `GET /memory/overview` 応答型（CONTRACT §5） */
export type MemoryOverviewResponse = MemoryOverview;

/** `GET /memory/file` 応答型（CONTRACT §5） */
export interface MemoryFileResponse {
  name: string;
  text: string;
  hash: string;
  updated: string;
  entries: MemoryEntry[];
}

/** `GET /memory/list` 内のファイル要約 1 件（CONTRACT §5） */
export interface MemoryListItem {
  name: string;
  updated: string;
  lines: number;
}

/** `GET /memory/list` 応答型（CONTRACT §5） */
export interface MemoryListResponse {
  files: MemoryListItem[];
}

/** `GET /memory/proposals` 応答型（CONTRACT §5） */
export type MemoryProposalsResponse = MemoryProposal[];

/** `POST /memory/proposals` 応答型（CONTRACT §5） */
export type CreateMemoryProposalResponse = MemoryProposal;

/** `POST /memory/proposals/:id/decision` 応答型（CONTRACT §5・§8.3） */
export interface MemoryProposalDecisionResponse {
  id: string;
  status: MemoryProposalStatus;
}

/** 同期エラー・取込異常 1 件（CONTRACT §5・§8.5） */
export interface SyncIssue {
  name: string;
  reason: string;
}

/** 同期状態の永続レコード型（CONTRACT §5・§8.5） */
export interface SyncState {
  id: string;
  status: SyncStatusValue;
  last: number;
  reason: string;
  next: number;
  issues?: SyncIssue[];
}

/** `GET /sync/status` 応答型（CONTRACT §5・§8.5） */
export interface SyncStatusResponse extends SyncState {
  mode: SyncMode;
  conflicts: Conflict[];
  pending: number;
}

/** `POST /sync` 応答型（CONTRACT §5・§8.5） */
export type SyncTriggerResponse = SyncState;

/** `POST /sync/init-folders` 応答型（CONTRACT §5・§8.5） */
export interface SyncInitFoldersResponse {
  root: string;
  created: string[];
  existing: string[];
}

/** `POST /sync/conflicts/:id/resolve` 応答型（CONTRACT §5・§8.5） */
export interface SyncConflictResolveResponse {
  ok: true;
}

/** `GET /settings`・`PATCH /settings` 応答型（CONTRACT §5・§7） */
export type SettingsResponse = Settings;
