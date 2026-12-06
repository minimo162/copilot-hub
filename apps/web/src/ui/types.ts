import type {
  AccountKind,
  Concurrency,
  Conflict,
  DriverState,
  HealthAuthenticated,
  ManualProposalInput,
  MemoryDecisionInput,
  MemoryFileResponse,
  MemoryListResponse,
  MemoryOverview,
  MemoryProposal,
  ModelPreference,
  Msg,
  RunStatus,
  RunView,
  Settings,
  SettingsPatch,
  SyncInitFoldersResponse,
  SyncStatusResponse,
  Thread,
  ThreadSummary,
  TurnDecisionKind,
  TurnPromptResponse,
} from "@hub/contracts";
import type { Route } from "../lib/route";
import type { StreamState } from "../runtime/events";

/** コンポーザーの添付 1 件（除外理由・失敗は自動で消さない） */
export interface DraftItem {
  key: string;
  name: string;
  size: number;
  state: "uploading" | "ready" | "rejected" | "failed";
  id?: string;
  reason?: string;
}

export interface DraftState {
  text: string;
  items: DraftItem[];
  concurrency: Concurrency;
  modelPreference: ModelPreference;
}

/** 選択・ドロップされたファイル（フォルダ判定付き） */
export interface PickedFile {
  name: string;
  size: number;
  isDirectory: boolean;
  file: File | null;
}

export interface ThreadData {
  thread: Thread;
  runs: RunView[];
  messages: Msg[];
  proposals: MemoryProposal[];
  /** 409 DIFF_CHANGED で載せ替えた提案（「差分を更新しました」を出す）。UI 内部の状態 */
  noticeIds?: string[];
}

export type ProposalOutcome =
  | { kind: "ok" }
  | { kind: "changed"; proposal: MemoryProposal }
  | { kind: "closed" }
  | { kind: "error"; message: string };

export type ConflictOutcome = { kind: "ok" } | { kind: "changed"; conflict: Conflict | null };

export interface ShellData {
  route: Route;
  threads: ThreadSummary[];
  /** スレッドごとの状態印（未終了 run の状態。無ければ省略） */
  threadStatus: Record<string, RunStatus>;
  /** 自動操作（CDP）が ON か。OFF なら「手動モード」と表示し接続ボタンを出さない */
  automation: boolean;
  health: HealthAuthenticated | null;
  cdpState: DriverState | null;
  overview: MemoryOverview | null;
  /** 保存済みのアカウント種別（個人では「職場」前提の文言を出さない） */
  accountKind: AccountKind;
  account: string;
  /** 保存済みの設定（`settings.changed` で取り直す。未取得なら null） */
  settings: Settings | null;
  /** 保存済みの SharePoint サイト URL（空＝ローカルのみ） */
  site: string;
  stream: StreamState;
  now: number;
}

export interface ChatData {
  threadId: string | null;
  data: ThreadData | null;
  loading: boolean;
  loadError: string | null;
  draft: DraftState;
  sending: boolean;
  sendError: string | null;
  automation: boolean;
}

export interface HubActions {
  navigate(route: Route): void;
  setDraft(update: (d: DraftState) => DraftState): void;
  addFiles(files: PickedFile[]): void;
  removeDraftItem(key: string): void;
  send(): Promise<void>;
  cancelRun(run: RunView): Promise<void>;
  decide(run: RunView, turnId: string, decision: TurnDecisionKind): Promise<void>;
  reconnect(run: RunView, turnId: string): Promise<void>;
  /** 手動フォールバックのプロンプト全文と添付ファイル名（毎回サーバーの最新を返す） */
  loadPrompt(runId: string, turnId: string): Promise<TurnPromptResponse>;
  submitManual(run: RunView, turnId: string, text: string): Promise<void>;
  connectCdp(): Promise<void>;
  /** スレッド削除（実行中は 409 THREAD_BUSY） */
  deleteThread(threadId: string): Promise<void>;
  decideProposal(
    p: MemoryProposal,
    decision: "approve" | "reject",
    items?: MemoryDecisionInput["items"],
  ): Promise<ProposalOutcome>;
  loadMemoryFile(name: string): Promise<MemoryFileResponse>;
  loadMemoryList(folder: "inbox" | "archive"): Promise<MemoryListResponse>;
  loadPendingProposals(): Promise<MemoryProposal[]>;
  createProposal(input: ManualProposalInput): Promise<MemoryProposal>;
  loadSyncStatus(): Promise<SyncStatusResponse>;
  syncNow(): Promise<void>;
  /** 同期競合の解決。409 DIFF_CHANGED のときは最新の競合（取れなければ null）を返す */
  resolveConflict(c: Conflict, choice: "local" | "remote"): Promise<ConflictOutcome>;
  loadSettings(): Promise<Settings>;
  saveSettings(patch: SettingsPatch): Promise<Settings>;
  initFolders(): Promise<SyncInitFoldersResponse>;
}
