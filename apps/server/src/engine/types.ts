import type {
  Concurrency,
  RunAttachment,
  RunView,
  TaskView,
  TurnView,
} from "@hub/contracts";

export interface TurnInternal {
  prompt: string;
  attachments: string[];
  output: string;
  taskPrompt?: string;
  skipAttachments?: boolean;
  repairAttempted?: boolean;
  repairErrorSummary?: string;
  noResponseRetried?: boolean;
  sendUnknownRetried?: boolean;
  sessionRecovered?: boolean;
  selfContained?: boolean;
  workerLabel?: string;
  taskId?: string;
}

export interface StoredRun extends Omit<RunView, "attachments"> {
  /** run に確定した添付の安全名（プロンプト・計画の検証に使う） */
  attachments: string[];
  /** 添付のサイズ（表示用。schema 1 から移行した run には無い） */
  attachmentSizes?: number[];
  attachmentIds: string[];
  orchestratorConversation: string;
  orchestratorTurnCount: number;
  effectiveConcurrency: Concurrency;
  cancelRequested: boolean;
  turnsInternal: Record<string, TurnInternal>;
}

/**
 * 内部永続化用の `StoredRun` から、SSE / API 公開用の `RunView` へ射影する。
 * プロンプト全文およびワーカー出力全文は絶対に含めない（CONTRACT §6）。
 */
export function toRunView(run: StoredRun): RunView {
  return {
    id: run.id,
    threadId: run.threadId,
    clientRequestId: run.clientRequestId,
    text: run.text,
    status: run.status,
    phase: run.phase,
    mode: run.mode,
    round: run.round,
    version: run.version,
    concurrency: run.concurrency,
    modelPreference: run.modelPreference,
    planRepaired: run.planRepaired,
    degraded: run.degraded,
    reason: run.reason,
    attachments: run.attachments.map(
      (name, i): RunAttachment => ({
        name,
        size: run.attachmentSizes?.[i] ?? 0,
      }),
    ),
    turns: run.turns.map((t): TurnView => ({ ...t, notes: [...t.notes] })),
    tasks: run.tasks.map((t): TaskView => ({
      ...t,
      notes: [...t.notes],
      attachments: [...t.attachments],
      dependsOn: [...t.dependsOn],
    })),
    notes: [...run.notes],
    memory: run.memory.map((m) => ({ ...m })),
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
  };
}
