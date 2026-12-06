import type {
  DriverState,
  MemoryProposal,
  MemoryRef,
  ModelKey,
  NoteCode,
  TurnStep,
} from "@hub/contracts";

export type {
  DriverState,
  MemoryProposal,
  MemoryRef,
  ModelKey,
  NoteCode,
  TurnStep,
};

/** セッション種別（オーケストレーター／ワーカー、CONTRACT §2） */
export type SessionKind = "orchestrator" | "worker";

/** CDP ドライバーが `Fault(code)` で送出するエラーコード一覧（CONTRACT §2） */
export const DRIVER_FAULT_CODES = [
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
] as const;

/** CDP ドライバーが送出する Fault コードのユニオン型（CONTRACT §2） */
export type DriverFaultCode = (typeof DRIVER_FAULT_CODES)[number];

/** ドライバーへ渡すステージング済み添付ファイル参照（CONTRACT §2・§4） */
export interface StagedAttachment {
  name: string;
  path: string;
}

/** 1 ターン実行要求（CONTRACT §2） */
export interface TurnRequest {
  prompt: string;
  model: ModelKey;
  attachments: StagedAttachment[];
  expectedTurnIndex: number;
  skipAttachments?: boolean;
}

/** 1 ターン実行中の進捗・回復・中断コールバック群（CONTRACT §2） */
export interface TurnHooks {
  step(step: TurnStep, detail?: string): void;
  note(code: NoteCode, detail?: string): void;
  snapshot(html: string): void;
  progress(text: string): void;
  sent(): void;
  cancelled(): boolean;
}

/** 1 ターン実行結果（CONTRACT §2） */
export interface TurnResult {
  html: string;
  conversation: string;
  modelUsed: ModelKey;
}

/** ドライバーの現在接続状態（CONTRACT §2・§5） */
export interface DriverStatus {
  state: DriverState;
  target: string;
  detail?: string;
  openWorkers?: number;
}

/** 単一 Copilot 会話セッションのポート（CONTRACT §2） */
export interface CopilotSession {
  readonly kind: SessionKind;
  turn(req: TurnRequest, hooks: TurnHooks): Promise<TurnResult>;
  close(): Promise<void>;
}

/** Copilot CDP 層のポート（エンジンは本インターフェース経由でのみ操作、CONTRACT §2） */
export interface CopilotDriver {
  status(): Promise<DriverStatus>;
  open(kind: SessionKind, slot: number, total: number): Promise<CopilotSession>;
  exhausted(): ModelKey[];
  closeAllWorkers(): Promise<number>;
}

/** プロンプト注入用に抽出された長期記憶テキストと参照一覧（CONTRACT §2・§8.4） */
export interface MemoryInjection {
  text: string;
  refs: MemoryRef[];
}

/** 長期記憶層のポート（エンジンは本インターフェース経由でのみ参照・登録、CONTRACT §2・§8） */
export interface MemoryPort {
  inject(query: string, scope: SessionKind): MemoryInjection;
  registerProposals(
    run: { id: string; threadId: string },
    raw: unknown,
  ): MemoryProposal[];
}
