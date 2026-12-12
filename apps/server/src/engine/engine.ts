import {
  CONCURRENCY,
  MAX_ROUNDS,
  MSG_LABELS,
  integrateLabel,
  type Concurrency,
  type MemoryProposal,
  type ModelKey,
  type Msg,
  type NewRunInput,
  type NoteCode,
  type PlanTask,
  type RunNote,
  type RunStatus,
  type RunView,
  type Settings,
  type TaskView,
  type Thread,
  type TurnDecisionKind,
  type TurnStep,
  type TurnView,
} from "@hub/contracts";
import { AttachmentStaging } from "../attachments/staging";
import { Fault, uid, type Store } from "../db/store";
import type {
  CopilotDriver,
  CopilotSession,
  DriverStatus,
  MemoryPort,
  StagedAttachment,
  TurnHooks,
  TurnResult,
} from "../ports";
import {
  domToMarkdown,
  extractFromDOM,
  extractFromText,
  parseIntegrateOutput,
  parsePlanOutput,
  type ExtractedOutput,
} from "../roles/output";
import {
  buildIntegratePrompt,
  buildPlanPrompt,
  buildPlanRepairPrompt,
  buildWorkerPrompt,
  loadRolesConfig,
  type IntegrateWorkerSummary,
  type PromptTrimKind,
  type RolesConfig,
  type WorkerDepOutput,
} from "../roles/prompts";
import {
  checkRunInvariants,
  effectiveConcurrency,
  findSkippedTasks,
  isRoundSettled,
  renumberRedelegateTasks,
  selectReadyTasks,
  SlotPool,
  taskNumber,
} from "./scheduler";
import { toRunView, type StoredRun } from "./types";

export interface EngineDeps {
  db: Store;
  driver: CopilotDriver;
  memory: MemoryPort;
  configDir: string;
  stagingDir: string;
  settings: () => Settings;
  minSendIntervalMs?: number;
  progressThrottleMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const CLOSED_RUN_STATUSES = new Set<RunStatus>([
  "done",
  "cancelled",
  "failed",
]);

const TERMINAL_TURN_STATUSES = new Set([
  "done",
  "failed",
  "skipped",
  "cancelled",
]);

const WAITING_USER_FAULTS = new Set([
  "ATTACH_FAILED",
  "SIGNIN_REQUIRED",
  "ACCOUNT_MISMATCH",
  "WORK_MODE_REQUIRED",
  "CDP_OFFLINE",
  "CDP_PROFILE_MISMATCH",
  "DUPLICATE_TABS",
  "PROMPT_TOO_LONG",
]);

/** 環境全体の接続・認証異常（他の未開始ワーカー投入も止める） */
const ENV_PAUSE_FAULTS = new Set([
  "SIGNIN_REQUIRED",
  "ACCOUNT_MISMATCH",
  "WORK_MODE_REQUIRED",
  "CDP_OFFLINE",
  "CDP_PROFILE_MISMATCH",
  "DUPLICATE_TABS",
]);

interface ManagedSession {
  session: CopilotSession;
  closeOnce: () => Promise<void>;
}

function wrapSession(session: CopilotSession): ManagedSession {
  let closed = false;
  return {
    session,
    closeOnce: async () => {
      if (closed) return;
      closed = true;
      await session.close();
    },
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });
}

/** 例外 → 理由コード（`CODE` または `CODE: 詳細`。CONTRACT §3.5・TURN_REASONS） */
function extractFaultCode(err: unknown): string {
  if (err instanceof Fault) return err.code;
  if (err instanceof Error && /^[A-Z][A-Z0-9_]{2,}$/.test(err.message)) {
    return err.message;
  }
  const detail = err instanceof Error ? err.message : String(err);
  return detail ? `INTERNAL: ${detail.slice(0, 200)}` : "INTERNAL";
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export class Engine {
  readonly db: Store;
  readonly driver: CopilotDriver;
  readonly memory: MemoryPort;
  readonly staging: AttachmentStaging;
  readonly config: RolesConfig;
  private readonly getSettings: () => Settings;
  private readonly minSendIntervalMs: number;
  private readonly progressThrottleMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private pumping = false;
  private activeRunId: string | null = null;
  private idleResolvers: (() => void)[] = [];

  private sendGate: Promise<void> = Promise.resolve();
  private lastSendAt = 0;

  private readonly orchSessions = new Map<string, ManagedSession>();
  private readonly workerSessionsByRun = new Map<string, Set<ManagedSession>>();
  private readonly workerLoopWakeups = new Map<string, () => void>();
  private readonly lastProgressEmit = new Map<string, number>();

  constructor(deps: EngineDeps) {
    this.db = deps.db;
    this.driver = deps.driver;
    this.memory = deps.memory;
    this.getSettings = deps.settings;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.config = loadRolesConfig(deps.configDir);
    this.minSendIntervalMs =
      deps.minSendIntervalMs ?? this.config.limits.minSendIntervalMs;
    this.progressThrottleMs =
      deps.progressThrottleMs ?? this.config.limits.progressThrottleMs;
    this.staging = new AttachmentStaging(deps.db, deps.stagingDir, {
      now: this.now,
    });

    this.recoverAfterRestart();
  }

  settings(): Settings {
    return this.getSettings();
  }

  isBusy(): boolean {
    return this.activeRunId !== null;
  }

  openWorkerCount(): number {
    let total = 0;
    for (const set of this.workerSessionsByRun.values()) {
      total += set.size;
    }
    return total;
  }

  private trackWorkerSession(runId: string, managed: ManagedSession): void {
    let set = this.workerSessionsByRun.get(runId);
    if (!set) {
      set = new Set<ManagedSession>();
      this.workerSessionsByRun.set(runId, set);
    }
    set.add(managed);
  }

  private untrackWorkerSession(runId: string, managed: ManagedSession): void {
    const set = this.workerSessionsByRun.get(runId);
    if (!set) return;
    set.delete(managed);
    if (set.size === 0) {
      this.workerSessionsByRun.delete(runId);
    }
  }

  private async closeRunSessions(runId: string): Promise<void> {
    const orch = this.orchSessions.get(runId);
    if (orch) {
      this.orchSessions.delete(runId);
      await orch.closeOnce().catch(() => undefined);
    }
    const workers = this.workerSessionsByRun.get(runId);
    if (workers) {
      this.workerSessionsByRun.delete(runId);
      for (const managed of [...workers]) {
        await managed.closeOnce().catch(() => undefined);
      }
    }
  }

  private wakeWorkerLoop(runId: string): void {
    this.workerLoopWakeups.get(runId)?.();
  }

  queuedRunCount(): number {
    return this.db
      .all<StoredRun>("run")
      .filter((r) => r.status === "queued" || r.status === "running").length;
  }

  async driverStatus(): Promise<DriverStatus> {
    try {
      return await this.driver.status();
    } catch (err) {
      return {
        state: "offline",
        target: "",
        detail: extractFaultCode(err),
      };
    }
  }

  /**
   * 起動時リカバリ（CONTRACT §3.6・§4）：
   * - 前回プロセス終了時に running だった turn および不変条件を破っている未終了 run を
   *   `waiting_user(RESTARTED)`（または操作可能な状態）へ正規化する
   * - 終了後 7 日超の run に紐づくステージングファイルを清掃する
   */
  private recoverAfterRestart(): void {
    const runs = this.db.all<StoredRun>("run");
    const closedRuns: { id: string; finishedAt: number | null }[] = [];

    for (const run of runs) {
      if (CLOSED_RUN_STATUSES.has(run.status)) {
        closedRuns.push({ id: run.id, finishedAt: run.finishedAt });
        continue;
      }

      const hasActiveTurns =
        run.turns.some(
          (t) => t.status === "running" || t.status === "retrying",
        ) ||
        run.tasks.some(
          (t) => t.status === "running" || t.status === "retrying",
        );
      const violations = checkRunInvariants(run);

      if (run.status === "running" || hasActiveTurns || violations.length > 0) {
        this.db.tx(() => {
          for (const turn of run.turns) {
            if (turn.status === "running" || turn.status === "retrying") {
              turn.status = "waiting_user";
              turn.reason = "RESTARTED";
              const task = run.tasks.find((t) => t.id === turn.turnId);
              if (task) {
                task.status = "waiting_user";
                task.reason = "RESTARTED";
              }
            }
          }
          for (const task of run.tasks) {
            if (task.status === "running" || task.status === "retrying") {
              task.status = "waiting_user";
              task.reason = "RESTARTED";
            }
          }

          // waiting_user のターンがまだ無い場合、現在フェーズの未終端ターンを waiting_user(RESTARTED) へ正規化する
          if (!run.turns.some((t) => t.status === "waiting_user")) {
            if (run.phase === "plan") {
              let planTurn = run.turns.find((t) => t.turnId === "plan");
              if (!planTurn) {
                planTurn = {
                  turnId: "plan",
                  kind: "plan",
                  round: 1,
                  status: "waiting_user",
                  step: null,
                  model: this.resolveOrchestratorModel(run),
                  modelUsed: null,
                  attempt: 0,
                  startedAt: null,
                  finishedAt: null,
                  progress: "",
                  reason: "RESTARTED",
                  notes: [],
                };
                run.turns.push(planTurn);
                if (!run.turnsInternal["plan"]) {
                  run.turnsInternal["plan"] = {
                    prompt: "",
                    attachments: [...run.attachments],
                    output: "",
                  };
                }
              } else if (!TERMINAL_TURN_STATUSES.has(planTurn.status)) {
                planTurn.status = "waiting_user";
                planTurn.reason = "RESTARTED";
              }
            } else if (run.phase === "workers") {
              this.propagateTaskSkips(run);
              const roundTasks = run.tasks.filter(
                (t) => (t.round ?? 1) === run.round,
              );
              if (isRoundSettled(roundTasks, run.round)) {
                const doneTotal = run.tasks.filter(
                  (t) => t.status === "done",
                ).length;
                if (run.degraded === "single_worker" || doneTotal === 0) {
                  run.status = "needs_attention";
                  run.reason = "ALL_WORKERS_FAILED";
                } else {
                  run.phase = "integrate";
                  this.prepareIntegrateTurn(run, true, false);
                  const intId = `integrate-${run.round}`;
                  const intTurn = run.turns.find((t) => t.turnId === intId);
                  if (intTurn && !TERMINAL_TURN_STATUSES.has(intTurn.status)) {
                    intTurn.status = "waiting_user";
                    intTurn.reason = "RESTARTED";
                  }
                }
              } else {
                const queuedIds = roundTasks
                  .filter((t) => t.status === "queued")
                  .map((t) => t.id);
                const readyIds = selectReadyTasks(
                  roundTasks,
                  roundTasks.length,
                  0,
                );
                const targets =
                  queuedIds.length > 0
                    ? queuedIds
                    : readyIds.length > 0
                      ? readyIds
                      : roundTasks
                          .filter((t) => !TERMINAL_TURN_STATUSES.has(t.status))
                          .map((t) => t.id);
                for (const tid of targets) {
                  const task = run.tasks.find((t) => t.id === tid);
                  const turn = run.turns.find((t) => t.turnId === tid);
                  if (task) {
                    task.status = "waiting_user";
                    task.reason = "RESTARTED";
                  }
                  if (turn) {
                    turn.status = "waiting_user";
                    turn.reason = "RESTARTED";
                  }
                }
              }
            } else if (run.phase === "integrate") {
              const intId = `integrate-${run.round}`;
              let intTurn = run.turns.find((t) => t.turnId === intId);
              if (!intTurn) {
                this.prepareIntegrateTurn(run, true, false);
                intTurn = run.turns.find((t) => t.turnId === intId);
              }
              if (intTurn && !TERMINAL_TURN_STATUSES.has(intTurn.status)) {
                intTurn.status = "waiting_user";
                intTurn.reason = "RESTARTED";
              }
            }
          }

          if (run.status !== "needs_attention") {
            if (run.turns.some((t) => t.status === "waiting_user")) {
              run.status = "waiting_user";
              run.reason = "RESTARTED";
            } else {
              run.status = "needs_attention";
              run.reason = "RESTARTED";
            }
          }

          run.version++;
          this.saveRun(run, true);
        });
      }
    }

    const retentionMs =
      this.config.limits.stagingRetentionDays * 24 * 3600 * 1000;
    this.staging.cleanupExpired(closedRuns, retentionMs);
  }

  start(): void {
    this.stopped = false;
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.kick();
      }, 500);
      this.timer.unref();
    }
    this.kick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const wake of [...this.workerLoopWakeups.values()]) {
      wake();
    }
    await this.waitForIdle();
    for (const managed of [...this.orchSessions.values()]) {
      await managed.closeOnce().catch(() => undefined);
    }
    this.orchSessions.clear();
    for (const workers of [...this.workerSessionsByRun.values()]) {
      for (const managed of [...workers]) {
        await managed.closeOnce().catch(() => undefined);
      }
    }
    this.workerSessionsByRun.clear();
  }

  kick(): void {
    if (this.stopped || this.pumping) return;
    queueMicrotask(() => {
      void this.pump();
    });
  }

  async waitForIdle(): Promise<void> {
    if (!this.pumping && (this.stopped || !this.hasRunnableRun())) return;
    await new Promise<void>((resolve) => {
      this.idleResolvers.push(resolve);
      if (!this.stopped) this.kick();
    });
  }

  private notifyIdle(): void {
    if (this.pumping) return;
    const list = this.idleResolvers.splice(0);
    for (const fn of list) fn();
  }

  private hasRunnableRun(): boolean {
    return this.db.all<StoredRun>("run").some((r) => r.status === "queued");
  }

  /**
   * 新規 run を作成し FIFO キューへ投入する（CONTRACT §3.1・§4・§5）。
   */
  createRun(threadId: string, input: NewRunInput): StoredRun {
    const run = this.db.tx(() => {
      const thread = this.db.need<Thread>("thread", threadId);
      const effectiveConc: Concurrency =
        input.concurrency ?? this.settings().defaultConcurrency;

      const runsInThread = this.db
        .all<StoredRun>("run")
        .filter((r) => r.threadId === threadId);

      // 冪等チェック
      const existing = runsInThread.find(
        (r) => r.clientRequestId === input.clientRequestId,
      );
      if (existing) {
        const same =
          existing.text === input.text &&
          existing.modelPreference === input.modelPreference &&
          existing.concurrency === effectiveConc &&
          sameStringArray(existing.attachmentIds, input.attachmentIds);
        if (!same) {
          throw new Fault("KEY_REUSED", 409, toRunView(existing));
        }
        return existing;
      }

      // スレッドごと「実行中 1 + 予約 1」まで
      const activeInThread = runsInThread.filter(
        (r) => !CLOSED_RUN_STATUSES.has(r.status),
      );
      if (activeInThread.length >= 2) {
        throw new Fault("RUN_QUEUE_FULL", 409);
      }

      const runId = uid();
      const bound = this.staging.bindToRun(
        threadId,
        runId,
        input.attachmentIds,
      );
      const attachmentNames = bound.map((b) => b.name);
      const ts = this.now();

      if (thread.title === "新しいスレッド") {
        this.db.put("thread", {
          ...thread,
          title: input.text.slice(0, 48),
        });
        this.db.event("thread.updated", { threadId });
      }

      const stored: StoredRun = {
        id: runId,
        threadId,
        clientRequestId: input.clientRequestId,
        text: input.text,
        status: "queued",
        phase: "plan",
        mode: null,
        round: 1,
        version: 1,
        concurrency: effectiveConc,
        modelPreference: input.modelPreference,
        planRepaired: false,
        degraded: null,
        reason: "",
        attachments: attachmentNames,
        attachmentSizes: bound.map((b) => b.size),
        attachmentIds: [...input.attachmentIds],
        turns: [],
        tasks: [],
        notes: [],
        memory: [],
        createdAt: ts,
        startedAt: null,
        finishedAt: null,
        orchestratorConversation: "",
        orchestratorTurnCount: 0,
        effectiveConcurrency: effectiveConc,
        cancelRequested: false,
        turnsInternal: {},
      };

      this.upsertMessage(
        stored,
        "user",
        `${runId}/user`,
        MSG_LABELS.user,
        input.text,
      );
      this.saveRun(stored, true);
      return stored;
    });

    this.kick();
    return run;
  }

  /**
   * run を中止する（冪等、CONTRACT §3.6・§5）。
   */
  async cancelRun(
    runId: string,
    expectedVersion: number,
  ): Promise<{ runId: string; status: RunStatus; version: number }> {
    const result = this.db.tx(() => {
      const run = this.db.need<StoredRun>("run", runId);

      // すでに cancelled または中止要求済みなら冪等に現状を返す
      if (run.status === "cancelled" || run.cancelRequested) {
        return {
          runId: run.id,
          status: run.status,
          version: run.version,
          isExecutingNow: false,
          closeOwnSessions: false,
        };
      }

      if (run.version !== expectedVersion) {
        throw new Fault("RUN_CHANGED", 409, toRunView(run));
      }

      if (CLOSED_RUN_STATUSES.has(run.status)) {
        return {
          runId: run.id,
          status: run.status,
          version: run.version,
          isExecutingNow: false,
          closeOwnSessions: false,
        };
      }

      const isExecutingNow = this.activeRunId === run.id;
      this.finalizeCancelled(run, "CANCELLED");

      return {
        runId: run.id,
        status: run.status,
        version: run.version,
        isExecutingNow,
        closeOwnSessions: true,
      };
    });

    if (result.closeOwnSessions) {
      // 中止対象 run 自身のセッションだけを閉じる（別 run のセッションには一切触らない）
      await this.closeRunSessions(runId);
      if (result.isExecutingNow) {
        this.wakeWorkerLoop(runId);
        await this.driver.closeAllWorkers().catch(() => 0);
      }
    }

    return {
      runId: result.runId,
      status: result.status,
      version: result.version,
    };
  }

  /**
   * 手動フォールバック用のプロンプト全文と添付ファイル名一覧を取得する（CONTRACT §3.7・§5）。
   */
  getTurnPrompt(
    runId: string,
    turnId: string,
  ): { prompt: string; attachments: string[] } {
    const run = this.db.need<StoredRun>("run", runId);
    const internal = run.turnsInternal[turnId];
    if (!internal || !internal.prompt) {
      throw new Fault("NOT_FOUND", 404);
    }
    return {
      prompt: internal.prompt,
      attachments: [...internal.attachments],
    };
  }

  /**
   * 手動フォールバックの回答を受け付け、自動実行と同一の検証経路へ渡す（CONTRACT §3.7・§5）。
   */
  submitManualResponse(
    runId: string,
    turnId: string,
    expectedVersion: number,
    text: string,
  ): { runId: string; status: RunStatus; version: number } {
    const out = this.db.tx(() => {
      const run = this.db.need<StoredRun>("run", runId);
      if (run.version !== expectedVersion) {
        throw new Fault("RUN_CHANGED", 409, toRunView(run));
      }
      if (CLOSED_RUN_STATUSES.has(run.status)) {
        throw new Fault("INVALID_STATE", 409, toRunView(run));
      }
      const turn = run.turns.find((t) => t.turnId === turnId);
      const internal = run.turnsInternal[turnId];
      if (!turn || !internal || !internal.prompt) {
        throw new Fault("NOT_FOUND", 404);
      }
      if (turn.status !== "waiting_user" && turn.status !== "failed") {
        throw new Fault("INVALID_STATE", 409, toRunView(run));
      }

      const ts = this.now();
      turn.attempt++;
      if (turn.startedAt === null) turn.startedAt = ts;
      turn.step = "collect";
      turn.modelUsed = turn.model;
      turn.reason = "";

      if (turn.kind === "plan") {
        const extracted = extractFromText(text);
        this.processPlanOutput(run, turn, extracted, true);
      } else if (turn.kind === "worker") {
        const body = text.trim();
        internal.output = body;
        turn.status = "done";
        turn.finishedAt = ts;
        const task = run.tasks.find((t) => t.id === turn.turnId);
        if (task) {
          task.status = "done";
          task.step = "collect";
          task.modelUsed = task.model;
          task.attempt = turn.attempt;
          if (task.startedAt === null) task.startedAt = ts;
          task.finishedAt = ts;
          task.reason = "";
          this.upsertMessage(
            run,
            "assistant",
            `${run.id}/${task.id}`,
            task.id,
            body,
          );
        }
        this.afterManualWorkerSettled(run);
      } else {
        const extracted = extractFromText(text);
        this.processIntegrateOutput(run, turn, extracted, true);
      }

      run.version++;
      this.saveRun(run, true);
      return { runId: run.id, status: run.status, version: run.version };
    });

    if (this.activeRunId === runId) {
      this.wakeWorkerLoop(runId);
    }
    this.kick();
    return out;
  }

  /**
   * `waiting_user` / `needs_attention` に対するユーザー判断を適用する（CONTRACT §5）。
   */
  decideTurn(
    runId: string,
    turnId: string,
    expectedVersion: number,
    decision: TurnDecisionKind,
  ): { runId: string; status: RunStatus; version: number } {
    const out = this.db.tx(() => {
      const run = this.db.need<StoredRun>("run", runId);
      if (run.version !== expectedVersion) {
        throw new Fault("RUN_CHANGED", 409, toRunView(run));
      }
      if (CLOSED_RUN_STATUSES.has(run.status)) {
        throw new Fault("INVALID_STATE", 409, toRunView(run));
      }

      const isExecutingNow = this.activeRunId === run.id;
      if (turnId === "run") {
        this.applyRunDecision(run, decision);
      } else {
        this.applyTurnDecision(run, turnId, decision, isExecutingNow);
      }

      run.version++;
      this.saveRun(run, true);
      return {
        runId: run.id,
        status: run.status,
        version: run.version,
        isExecutingNow,
      };
    });

    if (out.isExecutingNow) {
      this.wakeWorkerLoop(runId);
    } else if (out.status === "cancelled") {
      void this.closeRunSessions(runId);
    }
    this.kick();
    return { runId: out.runId, status: out.status, version: out.version };
  }

  private applyRunDecision(run: StoredRun, decision: TurnDecisionKind): void {
    if (run.status !== "needs_attention" && run.status !== "waiting_user") {
      throw new Fault("INVALID_STATE", 409, toRunView(run));
    }

    switch (decision) {
      case "retry": {
        if (run.phase === "plan") {
          const planTurn = run.turns.find((t) => t.turnId === "plan");
          if (planTurn && planTurn.status !== "done") {
            planTurn.status = "queued";
            planTurn.reason = "";
            const internal = run.turnsInternal["plan"];
            if (internal) {
              internal.noResponseRetried = false;
              internal.sendUnknownRetried = false;
            }
          }
        } else if (run.phase === "workers") {
          for (const task of run.tasks) {
            if ((task.round ?? 1) !== run.round) continue;
            if (task.status === "failed" || task.status === "waiting_user" || task.status === "skipped") {
              task.status = "waiting";
              task.reason = "";
              task.finishedAt = null;
              const turn = run.turns.find((t) => t.turnId === task.id);
              if (turn) {
                turn.status = "waiting";
                turn.reason = "";
                turn.finishedAt = null;
              }
              const internal = run.turnsInternal[task.id];
              if (internal) {
                internal.noResponseRetried = false;
                internal.sendUnknownRetried = false;
              }
            }
          }
        } else if (run.phase === "integrate") {
          const intId = `integrate-${run.round}`;
          const intTurn = run.turns.find((t) => t.turnId === intId);
          if (intTurn && intTurn.status !== "done") {
            intTurn.status = "queued";
            intTurn.reason = "";
            const internal = run.turnsInternal[intId];
            if (internal) {
              internal.noResponseRetried = false;
              internal.sendUnknownRetried = false;
            }
          }
        }
        run.status = "queued";
        run.reason = "";
        break;
      }
      case "integrate_partial": {
        const doneCount = run.tasks.filter((t) => t.status === "done").length;
        if (doneCount === 0) {
          throw new Fault("NO_COMPLETED_WORKERS", 409, toRunView(run));
        }
        const ts = this.now();
        for (const task of run.tasks) {
          if (!TERMINAL_TURN_STATUSES.has(task.status)) {
            task.status = "skipped";
            task.reason = "PARTIAL_INTEGRATE";
            task.finishedAt = ts;
            const turn = run.turns.find((t) => t.turnId === task.id);
            if (turn) {
              turn.status = "skipped";
              turn.reason = "PARTIAL_INTEGRATE";
              turn.finishedAt = ts;
            }
          }
        }
        run.phase = "integrate";
        run.status = "queued";
        run.reason = "";
        break;
      }
      case "abandon": {
        this.finalizeCancelled(run, "ABANDONED");
        break;
      }
      case "without_attachments": {
        throw new Fault("INVALID_STATE", 409, toRunView(run));
      }
    }
  }

  private applyTurnDecision(
    run: StoredRun,
    turnId: string,
    decision: TurnDecisionKind,
    isExecutingNow: boolean,
  ): void {
    const turn = run.turns.find((t) => t.turnId === turnId);
    if (!turn) throw new Fault("NOT_FOUND", 404);
    if (turn.status !== "waiting_user" && turn.status !== "failed") {
      throw new Fault("INVALID_STATE", 409, toRunView(run));
    }

    const internal = run.turnsInternal[turnId];
    const task = run.tasks.find((t) => t.id === turnId);

    switch (decision) {
      case "retry": {
        turn.status = "queued";
        turn.reason = "";
        turn.finishedAt = null;
        if (task) {
          task.status = "queued";
          task.reason = "";
          task.finishedAt = null;
        }
        if (internal) {
          internal.noResponseRetried = false;
          internal.sendUnknownRetried = false;
        }
        if (isExecutingNow) {
          // 実行中 run は queued に落とさず、動いているワーカーループに拾わせる
          run.status = "running";
          run.reason = "";
        } else {
          const remainingWaiting = run.turns.find(
            (t) => t.status === "waiting_user",
          );
          if (!remainingWaiting) {
            run.status = "queued";
            run.reason = "";
          } else {
            run.status = "waiting_user";
            run.reason = remainingWaiting.reason || "WAITING_USER";
          }
        }
        break;
      }
      case "without_attachments": {
        if (internal) {
          internal.skipAttachments = true;
          internal.attachments = [];
          internal.noResponseRetried = false;
          internal.sendUnknownRetried = false;
        }
        if (task) {
          task.attachments = [];
          task.status = "queued";
          task.reason = "";
          task.finishedAt = null;
        }
        turn.status = "queued";
        turn.reason = "";
        turn.finishedAt = null;
        this.addTurnNote(run, turn, "WITHOUT_ATTACHMENTS", "添付なしで続行");
        if (isExecutingNow) {
          run.status = "running";
          run.reason = "";
        } else {
          const remainingWaiting = run.turns.find(
            (t) => t.status === "waiting_user",
          );
          if (!remainingWaiting) {
            run.status = "queued";
            run.reason = "";
          } else {
            run.status = "waiting_user";
            run.reason = remainingWaiting.reason || "WAITING_USER";
          }
        }
        break;
      }
      case "abandon": {
        if (turn.kind === "worker") {
          const ts = this.now();
          turn.status = "failed";
          turn.reason = "ABANDONED";
          turn.finishedAt = ts;
          if (task) {
            task.status = "failed";
            task.reason = "ABANDONED";
            task.finishedAt = ts;
          }
          this.propagateTaskSkips(run);
          if (isExecutingNow) {
            // 並走中のワーカーが完了した時点でフェーズ終了判定に委ねる
            run.status = "running";
            run.reason = "";
          } else {
            const remainingWaiting = run.turns.find(
              (t) => t.status === "waiting_user",
            );
            if (remainingWaiting) {
              run.status = "waiting_user";
              run.reason = remainingWaiting.reason || "WAITING_USER";
            } else {
              const roundTasks = run.tasks.filter(
                (t) => (t.round ?? 1) === run.round,
              );
              if (
                roundTasks.some(
                  (t) => t.status === "failed" && t.reason === "COPILOT_LIMIT_AUTO",
                )
              ) {
                run.status = "needs_attention";
                run.reason = "COPILOT_LIMIT_AUTO";
              } else if (isRoundSettled(roundTasks, run.round)) {
                const doneAny = run.tasks.some((t) => t.status === "done");
                if (!doneAny || run.degraded === "single_worker") {
                  run.status = "needs_attention";
                  run.reason = "ALL_WORKERS_FAILED";
                } else {
                  run.phase = "integrate";
                  run.status = "queued";
                  run.reason = "";
                }
              } else {
                run.status = "queued";
                run.reason = "";
              }
            }
          }
        } else {
          // オーケストレーター turn の abandon は run cancelled（CONTRACT §5）
          this.finalizeCancelled(run, "ABANDONED");
        }
        break;
      }
      case "integrate_partial": {
        throw new Fault("INVALID_STATE", 409, toRunView(run));
      }
    }
  }

  /**
   * FIFO 1 本ずつ実行するメインポンプ。
   */
  private async pump(): Promise<void> {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    try {
      while (!this.stopped) {
        const next = this.db
          .all<StoredRun>("run")
          .find((r) => r.status === "queued");
        if (!next) break;
        await this.executeRun(next.id);
      }
    } finally {
      this.pumping = false;
      this.notifyIdle();
    }
  }

  private async executeRun(runId: string): Promise<void> {
    this.activeRunId = runId;
    try {
      while (!this.stopped) {
        const run = this.db.get<StoredRun>("run", runId);
        if (!run || CLOSED_RUN_STATUSES.has(run.status) || run.cancelRequested) {
          break;
        }
        if (run.status === "waiting_user" || run.status === "needs_attention") {
          break;
        }

        if (run.status === "queued") {
          this.db.tx(() => {
            if (run.startedAt === null) run.startedAt = this.now();
            run.status = "running";
            run.reason = "";
            run.version++;
            this.saveRun(run, true);
          });
        }

        switch (run.phase) {
          case "plan":
            await this.runPlanPhase(runId);
            break;
          case "workers":
            await this.runWorkersPhase(runId);
            break;
          case "integrate":
            await this.runIntegratePhase(runId);
            break;
          case "done":
            return;
        }
      }
    } finally {
      const current = this.db.get<StoredRun>("run", runId);
      if (current && CLOSED_RUN_STATUSES.has(current.status)) {
        await this.closeRunSessions(runId);
        await this.driver.closeAllWorkers().catch(() => 0);
        this.lastProgressEmit.delete(runId);
      }
      this.activeRunId = null;
    }
  }

  private recordPromptTrimNotes(
    run: StoredRun,
    trimmed: readonly PromptTrimKind[],
  ): void {
    if (trimmed.includes("memory")) {
      this.addRunNote(
        run,
        "INFO",
        "プロンプト合計文字数上限のため長期記憶の一部を省略しました",
      );
    }
  }

  private async runPlanPhase(runId: string): Promise<void> {
    const run = this.db.need<StoredRun>("run", runId);
    const planTurn = run.turns.find((t) => t.turnId === "plan");
    const internal = run.turnsInternal["plan"];

    if (!planTurn || !internal || (!internal.prompt && !internal.repairAttempted)) {
      const orchModel = this.resolveOrchestratorModel(run);
      const injection = this.memory.inject(run.text, "orchestrator");
      const history = this.getThreadHistory(run.threadId, run.id);
      const trimmedKinds: PromptTrimKind[] = [];
      let prompt = "";
      let promptTooLong = false;
      try {
        prompt = buildPlanPrompt({
          config: this.config,
          runId: run.id,
          text: run.text,
          attachments: internal?.skipAttachments ? [] : run.attachments,
          maxConcurrency: run.concurrency,
          memoryText: injection.text,
          history,
          onTrim: (kinds) => {
            trimmedKinds.push(...kinds);
          },
        });
      } catch (err) {
        if (extractFaultCode(err) !== "PROMPT_TOO_LONG") throw err;
        promptTooLong = true;
      }

      this.db.tx(() => {
        const fresh = this.db.need<StoredRun>("run", runId);
        fresh.memory = injection.refs;
        let t = fresh.turns.find((x) => x.turnId === "plan");
        if (!t) {
          t = {
            turnId: "plan",
            kind: "plan",
            round: 1,
            status: "queued",
            step: null,
            model: orchModel,
            modelUsed: null,
            attempt: 0,
            startedAt: null,
            finishedAt: null,
            progress: "",
            reason: "",
            notes: [],
          };
          fresh.turns.push(t);
        }
        const prev = fresh.turnsInternal["plan"];
        fresh.turnsInternal["plan"] = {
          prompt,
          attachments: prev?.skipAttachments ? [] : [...fresh.attachments],
          output: prev?.output ?? "",
          skipAttachments: prev?.skipAttachments,
          noResponseRetried: prev?.noResponseRetried,
          sendUnknownRetried: prev?.sendUnknownRetried,
          selfContained: !promptTooLong,
        };
        if (trimmedKinds.length > 0) {
          this.recordPromptTrimNotes(fresh, trimmedKinds);
        }
        if (promptTooLong) {
          t.status = "waiting_user";
          t.reason = "PROMPT_TOO_LONG";
          fresh.status = "waiting_user";
          fresh.reason = "PROMPT_TOO_LONG";
        }
        fresh.version++;
        this.saveRun(fresh, true);
      });

      if (promptTooLong) return;
    }

    if (!this.settings().automation) {
      this.db.tx(() => {
        const fresh = this.db.need<StoredRun>("run", runId);
        const t = fresh.turns.find((x) => x.turnId === "plan")!;
        t.status = "waiting_user";
        t.reason = "MANUAL";
        fresh.status = "waiting_user";
        fresh.reason = "MANUAL";
        fresh.version++;
        this.saveRun(fresh, true);
      });
      return;
    }

    const res = await this.executeOrchestratorTurn(runId, "plan");
    if (!res) return;

    let extracted = extractFromDOM(res.html, runId);
    let needsRepair = false;

    this.db.tx(() => {
      const fresh = this.db.need<StoredRun>("run", runId);
      if (fresh.cancelRequested || CLOSED_RUN_STATUSES.has(fresh.status)) return;
      const t = fresh.turns.find((x) => x.turnId === "plan")!;
      t.modelUsed = res.modelUsed;
      fresh.orchestratorConversation = res.conversation;
      const parsed = parsePlanOutput(extracted, fresh.id, fresh.attachments);
      const planInt = fresh.turnsInternal["plan"];
      if (parsed.ok || planInt.repairAttempted) {
        this.processPlanOutput(fresh, t, extracted, false);
      } else {
        planInt.repairAttempted = true;
        planInt.repairErrorSummary = parsed.error;
        planInt.selfContained = false;
        fresh.planRepaired = true;
        this.addRunNote(
          fresh,
          "PLAN_REPAIRED",
          `計画 JSON を修復依頼します: ${parsed.error}`,
        );
        try {
          planInt.prompt = buildPlanRepairPrompt({
            config: this.config,
            runId: fresh.id,
            errorSummary: parsed.error,
            maxConcurrency: fresh.concurrency,
            attachments: fresh.attachments,
          });
          planInt.attachments = [];
          needsRepair = true;
        } catch (err) {
          if (extractFaultCode(err) !== "PROMPT_TOO_LONG") throw err;
          planInt.prompt = "";
          t.status = "waiting_user";
          t.reason = "PROMPT_TOO_LONG";
          fresh.status = "waiting_user";
          fresh.reason = "PROMPT_TOO_LONG";
        }
      }
      fresh.version++;
      this.saveRun(fresh, true);
    });

    if (!needsRepair) return;

    // 修復依頼（同じ会話へ 1 回だけ送信。セッション喪失時は自己完結プロンプト＋全添付で新規会話へ再送）
    const repairRes = await this.executeOrchestratorTurn(runId, "plan");
    if (!repairRes) return;

    extracted = extractFromDOM(repairRes.html, runId);
    this.db.tx(() => {
      const fresh = this.db.need<StoredRun>("run", runId);
      if (fresh.cancelRequested || CLOSED_RUN_STATUSES.has(fresh.status)) return;
      const t = fresh.turns.find((x) => x.turnId === "plan")!;
      t.modelUsed = repairRes.modelUsed;
      fresh.orchestratorConversation = repairRes.conversation;
      this.processPlanOutput(fresh, t, extracted, false);
      fresh.version++;
      this.saveRun(fresh, true);
    });
  }

  private processPlanOutput(
    run: StoredRun,
    planTurn: TurnView,
    extracted: ExtractedOutput,
    isManual: boolean,
  ): void {
    const planInt = run.turnsInternal["plan"];
    const parsed = parsePlanOutput(extracted, run.id, run.attachments);

    if (parsed.ok) {
      if (parsed.plan.mode === "direct") {
        run.mode = "direct";
        planTurn.status = "done";
        planTurn.finishedAt = this.now();
        planInt.output = parsed.body;

        if (parsed.memoryProposalsDropped) {
          this.addRunNote(
            run,
            "MEMORY_PROPOSALS_DROPPED",
            "記憶提案の形式が不正だったため提案のみ破棄しました",
          );
        } else if (parsed.plan.memory_proposals.length > 0) {
          this.registerMemoryProposalsSafely(run, parsed.plan.memory_proposals);
        }

        this.upsertMessage(
          run,
          "assistant",
          `${run.id}/final`,
          MSG_LABELS.final,
          parsed.body,
        );
        run.phase = "done";
        run.status = "done";
        run.finishedAt = this.now();
        return;
      }

      // delegate
      run.mode = "delegate";
      for (const drop of parsed.droppedAttachments) {
        this.addRunNote(
          run,
          "UNKNOWN_ATTACHMENT_DROPPED",
          `${drop.taskId} の未知添付 "${drop.name}" を除外しました`,
        );
      }
      run.effectiveConcurrency = effectiveConcurrency(
        parsed.plan.concurrency,
        run.concurrency,
      );
      this.appendRoundTasks(run, parsed.plan.tasks, 1);
      if (parsed.body.trim()) {
        this.upsertMessage(
          run,
          "assistant",
          `${run.id}/plan`,
          MSG_LABELS.plan,
          parsed.body,
        );
      }
      planTurn.status = "done";
      planTurn.finishedAt = this.now();
      run.phase = "workers";
      if (isManual) {
        this.prepareManualReadyWorkers(run);
      } else {
        run.status = "running";
      }
      return;
    }

    // 計画不正（手動パスまたは修復後）
    if (!planInt.repairAttempted) {
      planInt.repairAttempted = true;
      planInt.repairErrorSummary = parsed.error;
      planInt.selfContained = false;
      run.planRepaired = true;
      this.addRunNote(
        run,
        "PLAN_REPAIRED",
        `計画 JSON を修復依頼します: ${parsed.error}`,
      );
      try {
        planInt.prompt = buildPlanRepairPrompt({
          config: this.config,
          runId: run.id,
          errorSummary: parsed.error,
          maxConcurrency: run.concurrency,
          attachments: run.attachments,
        });
        planInt.attachments = [];
        planTurn.status = "waiting_user";
        planTurn.reason = "PLAN_REPAIR";
        run.status = "waiting_user";
        run.reason = "PLAN_REPAIR";
      } catch (err) {
        if (extractFaultCode(err) !== "PROMPT_TOO_LONG") throw err;
        planInt.prompt = "";
        planTurn.status = "waiting_user";
        planTurn.reason = "PROMPT_TOO_LONG";
        run.status = "waiting_user";
        run.reason = "PROMPT_TOO_LONG";
      }
      return;
    }

    // 修復後も不正 → 単一ワーカー縮退（CONTRACT §3.3）
    run.degraded = "single_worker";
    run.mode = "delegate";
    run.effectiveConcurrency = CONCURRENCY.min;
    this.addRunNote(
      run,
      "DEGRADED_SINGLE_WORKER",
      "計画を読み取れなかったため単一ワーカーで回答しました",
    );
    const fallbackTask: PlanTask = {
      id: "T1",
      title: "直接回答",
      model: "auto",
      prompt: run.text,
      attachments: [...run.attachments],
      dependsOn: [],
    };
    this.appendRoundTasks(run, [fallbackTask], 1, true);
    planTurn.status = "done";
    planTurn.finishedAt = this.now();
    run.phase = "workers";
    if (isManual) {
      this.prepareManualReadyWorkers(run);
    } else {
      run.status = "running";
    }
  }

  private appendRoundTasks(
    run: StoredRun,
    tasks: readonly PlanTask[],
    round: number,
    preserveAuto = false,
  ): void {
    const startIndex = run.tasks.length;
    const exhausted = new Set<ModelKey>(this.driver.exhausted());

    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      const worker = `W${startIndex + i + 1}`;
      const chosenModel: ModelKey =
        preserveAuto
          ? "auto"
          : run.modelPreference !== "assign"
            ? run.modelPreference
            : t.model;

      const taskNotes: RunNote[] = [];
      let effectiveModel = chosenModel;
      if (effectiveModel !== "auto" && exhausted.has(effectiveModel)) {
        taskNotes.push({
          code: "MODEL_FALLBACK",
          text: `${effectiveModel} は上限検知済みのため auto へ先回り切替`,
          at: this.now(),
        });
        effectiveModel = "auto";
      }

      const taskView: TaskView = {
        id: t.id,
        worker,
        title: t.title,
        model: chosenModel,
        modelUsed: effectiveModel !== chosenModel ? "auto" : null,
        status: "waiting",
        step: null,
        attempt: 0,
        startedAt: null,
        finishedAt: null,
        progress: "",
        notes: taskNotes,
        attachments: [...t.attachments],
        dependsOn: [...t.dependsOn],
        reason: "",
        round,
      };
      const turnView: TurnView = {
        turnId: t.id,
        kind: "worker",
        round,
        status: "waiting",
        step: null,
        model: effectiveModel,
        modelUsed: effectiveModel !== chosenModel ? "auto" : null,
        attempt: 0,
        startedAt: null,
        finishedAt: null,
        progress: "",
        reason: "",
        notes: [...taskNotes],
      };

      run.tasks.push(taskView);
      run.turns.push(turnView);
      run.turnsInternal[t.id] = {
        prompt: "",
        attachments: [...t.attachments],
        output: "",
        taskPrompt: t.prompt,
        workerLabel: worker,
        taskId: t.id,
      };
    }
  }

  private prepareWorkerPrompt(run: StoredRun, task: TaskView): string {
    const internal = run.turnsInternal[task.id];
    if (internal.prompt) return internal.prompt;

    const depOutputs: WorkerDepOutput[] = [];
    for (const depId of task.dependsOn) {
      const depTask = run.tasks.find((t) => t.id === depId);
      const depInt = run.turnsInternal[depId];
      if (depTask && depInt && depInt.output) {
        depOutputs.push({
          worker: depTask.worker,
          taskId: depTask.id,
          title: depTask.title,
          output: depInt.output,
        });
      }
    }

    const round1Outputs: WorkerDepOutput[] = [];
    if ((task.round ?? 1) > 1) {
      for (const prev of run.tasks) {
        if ((prev.round ?? 1) === 1 && prev.status === "done") {
          const prevInt = run.turnsInternal[prev.id];
          if (prevInt?.output) {
            round1Outputs.push({
              worker: prev.worker,
              taskId: prev.id,
              title: prev.title,
              output: prevInt.output,
            });
          }
        }
      }
    }

    const taskPrompt = internal.taskPrompt ?? run.text;
    const injection = this.memory.inject(
      `${task.title}\n${taskPrompt}`,
      "worker",
    );

    const prompt = buildWorkerPrompt({
      config: this.config,
      workerLabel: task.worker,
      taskTitle: task.title,
      taskPrompt,
      attachments: internal.skipAttachments ? [] : internal.attachments,
      memoryText: injection.text,
      dependencyOutputs: depOutputs,
      round1Outputs,
      onTrim: (trimmed) => {
        this.recordPromptTrimNotes(run, trimmed);
      },
    });
    internal.prompt = prompt;
    return prompt;
  }

  private prepareManualReadyWorkers(run: StoredRun): void {
    this.propagateTaskSkips(run);
    const roundTasks = run.tasks.filter((t) => (t.round ?? 1) === run.round);

    if (isRoundSettled(roundTasks, run.round)) {
      this.transitionAfterRoundSettled(run, true);
      return;
    }

    const readyIds = selectReadyTasks(roundTasks, roundTasks.length, 0);
    for (const id of readyIds) {
      const task = run.tasks.find((t) => t.id === id)!;
      const turn = run.turns.find((t) => t.turnId === id)!;
      try {
        this.prepareWorkerPrompt(run, task);
        task.status = "waiting_user";
        task.reason = "MANUAL";
        turn.status = "waiting_user";
        turn.reason = "MANUAL";
      } catch (err) {
        if (extractFaultCode(err) !== "PROMPT_TOO_LONG") throw err;
        task.status = "waiting_user";
        task.reason = "PROMPT_TOO_LONG";
        turn.status = "waiting_user";
        turn.reason = "PROMPT_TOO_LONG";
      }
    }

    const firstWaiting = run.tasks.find(
      (t) => (t.round ?? 1) === run.round && t.status === "waiting_user",
    );
    if (firstWaiting) {
      run.status = "waiting_user";
      run.reason = firstWaiting.reason || "MANUAL";
    }
  }

  private afterManualWorkerSettled(run: StoredRun): void {
    if (this.settings().automation) {
      this.propagateTaskSkips(run);
      if (this.activeRunId === run.id) {
        // 実行中ワーカーループに状態遷移を委ねる
        return;
      }
      const roundTasks = run.tasks.filter((t) => (t.round ?? 1) === run.round);
      if (
        roundTasks.some(
          (t) => t.status === "failed" && t.reason === "COPILOT_LIMIT_AUTO",
        )
      ) {
        run.status = "needs_attention";
        run.reason = "COPILOT_LIMIT_AUTO";
      } else if (isRoundSettled(roundTasks, run.round)) {
        this.transitionAfterRoundSettled(run, false);
      } else {
        const remainingWaiting = run.turns.find(
          (t) => t.status === "waiting_user",
        );
        if (!remainingWaiting) {
          run.status = "queued";
          run.reason = "";
        } else {
          run.status = "waiting_user";
          run.reason = remainingWaiting.reason || "WAITING_USER";
        }
      }
      return;
    }
    this.prepareManualReadyWorkers(run);
  }

  private async runWorkersPhase(runId: string): Promise<void> {
    if (!this.settings().automation) {
      this.db.tx(() => {
        const run = this.db.need<StoredRun>("run", runId);
        this.prepareManualReadyWorkers(run);
        run.version++;
        this.saveRun(run, true);
      });
      return;
    }

    const initial = this.db.need<StoredRun>("run", runId);
    const pool = new SlotPool(initial.effectiveConcurrency);
    const running = new Map<string, Promise<void>>();

    let wakeResolve: (() => void) | null = null;
    const makeWake = (): Promise<void> =>
      new Promise<void>((resolve) => {
        wakeResolve = resolve;
      });
    let wakePromise = makeWake();
    const triggerWake = (): void => {
      const fn = wakeResolve;
      wakeResolve = null;
      wakePromise = makeWake();
      if (fn) fn();
    };
    this.workerLoopWakeups.set(runId, triggerWake);

    try {
      while (!this.stopped) {
        const run = this.db.need<StoredRun>("run", runId);
        if (run.cancelRequested || CLOSED_RUN_STATUSES.has(run.status)) {
          break;
        }

        let skippedChanged = false;
        this.db.tx(() => {
          const fresh = this.db.need<StoredRun>("run", runId);
          if (this.propagateTaskSkips(fresh) > 0) {
            fresh.version++;
            this.saveRun(fresh, true);
            skippedChanged = true;
          }
        });
        if (skippedChanged) continue;

        const latest = this.db.need<StoredRun>("run", runId);
        const roundTasks = latest.tasks.filter(
          (t) => (t.round ?? 1) === latest.round,
        );

        if (isRoundSettled(roundTasks, latest.round)) {
          break;
        }

        const hasLimitAuto = roundTasks.some(
          (t) => t.status === "failed" && t.reason === "COPILOT_LIMIT_AUTO",
        );
        const hasEnvPause = roundTasks.some(
          (t) => t.status === "waiting_user" && ENV_PAUSE_FAULTS.has(t.reason),
        );

        if (!hasLimitAuto && !hasEnvPause) {
          const readyIds = selectReadyTasks(
            roundTasks,
            latest.effectiveConcurrency,
            running.size,
          );

          for (const taskId of readyIds) {
            const slot = pool.acquire();
            if (slot === null) break;

            // 先回り auto 化 & プロンプト準備 & 状態更新
            let promptTooLong = false;
            this.db.tx(() => {
              const fresh = this.db.need<StoredRun>("run", runId);
              const task = fresh.tasks.find((t) => t.id === taskId)!;
              const turn = fresh.turns.find((t) => t.turnId === taskId)!;
              try {
                this.prepareWorkerPrompt(fresh, task);
              } catch (err) {
                if (extractFaultCode(err) !== "PROMPT_TOO_LONG") throw err;
                promptTooLong = true;
                task.status = "waiting_user";
                task.reason = "PROMPT_TOO_LONG";
                turn.status = "waiting_user";
                turn.reason = "PROMPT_TOO_LONG";
                fresh.version++;
                this.saveRun(fresh, true);
                return;
              }

              const exhausted = new Set<ModelKey>(this.driver.exhausted());
              if (turn.model !== "auto" && exhausted.has(turn.model)) {
                const prev = turn.model;
                turn.model = "auto";
                turn.modelUsed = "auto";
                task.modelUsed = "auto";
                this.addTurnNote(
                  fresh,
                  turn,
                  "MODEL_FALLBACK",
                  `${prev} は上限検知済みのため auto へ先回り切替`,
                );
              }

              task.status = "running";
              task.step = "launch";
              task.attempt++;
              if (task.startedAt === null) task.startedAt = this.now();
              task.reason = "";
              turn.status = "running";
              turn.step = "launch";
              turn.attempt = task.attempt;
              turn.startedAt = task.startedAt;
              turn.reason = "";
              fresh.version++;
              this.saveRun(fresh, true);
            });

            if (promptTooLong) {
              pool.release(slot);
              continue;
            }

            const workerPromise = this.executeWorkerTask(
              runId,
              taskId,
              slot,
              latest.effectiveConcurrency,
            ).finally(() => {
              running.delete(taskId);
              pool.release(slot);
            });

            running.set(taskId, workerPromise);
          }
        }

        if (running.size === 0) {
          break;
        }

        await Promise.race([...running.values(), wakePromise]);
      }

      // 進行中ワーカーがすべて閉じ切るのを待つ
      if (running.size > 0) {
        await Promise.allSettled(running.values());
      }
    } finally {
      this.workerLoopWakeups.delete(runId);
    }

    const finalRun = this.db.need<StoredRun>("run", runId);
    if (finalRun.cancelRequested || finalRun.status === "cancelled") {
      await this.driver.closeAllWorkers().catch(() => 0);
      return;
    }

    // フェーズ終了時の状態はスナップショットではなく、その時点の実際のターン状態から決める
    this.db.tx(() => {
      const fresh = this.db.need<StoredRun>("run", runId);
      if (fresh.cancelRequested || CLOSED_RUN_STATUSES.has(fresh.status)) return;
      this.propagateTaskSkips(fresh);
      const roundTasks = fresh.tasks.filter(
        (t) => (t.round ?? 1) === fresh.round,
      );
      if (
        roundTasks.some(
          (t) => t.status === "failed" && t.reason === "COPILOT_LIMIT_AUTO",
        )
      ) {
        fresh.status = "needs_attention";
        fresh.reason = "COPILOT_LIMIT_AUTO";
        fresh.version++;
        this.saveRun(fresh, true);
        return;
      }
      if (isRoundSettled(roundTasks, fresh.round)) {
        this.transitionAfterRoundSettled(fresh, false);
        fresh.version++;
        this.saveRun(fresh, true);
        return;
      }
      const hasEnvPause = roundTasks.some(
        (t) => t.status === "waiting_user" && ENV_PAUSE_FAULTS.has(t.reason),
      );
      if (
        !hasEnvPause &&
        selectReadyTasks(roundTasks, fresh.effectiveConcurrency, 0).length > 0
      ) {
        fresh.status = "running";
        fresh.reason = "";
        fresh.version++;
        this.saveRun(fresh, true);
        return;
      }
      const waiting = fresh.turns.find((t) => t.status === "waiting_user");
      if (waiting) {
        fresh.status = "waiting_user";
        fresh.reason = waiting.reason || "WAITING_USER";
        fresh.version++;
        this.saveRun(fresh, true);
        return;
      }
      fresh.status = "needs_attention";
      fresh.reason = "INTERNAL";
      fresh.version++;
      this.saveRun(fresh, true);
    });
  }

  private transitionAfterRoundSettled(run: StoredRun, isManual: boolean): void {
    if (run.degraded === "single_worker") {
      const t1 = run.tasks.find((t) => t.id === "T1");
      const output = run.turnsInternal["T1"]?.output ?? "";
      if (t1 && t1.status === "done") {
        this.upsertMessage(
          run,
          "assistant",
          `${run.id}/final`,
          MSG_LABELS.final,
          output,
        );
        run.phase = "done";
        run.status = "done";
        run.finishedAt = this.now();
      } else {
        run.status = "needs_attention";
        run.reason = t1?.reason || "ALL_WORKERS_FAILED";
      }
      return;
    }

    const doneTotal = run.tasks.filter((t) => t.status === "done").length;
    if (doneTotal === 0) {
      run.status = "needs_attention";
      run.reason = "ALL_WORKERS_FAILED";
      return;
    }

    run.phase = "integrate";
    if (isManual) {
      const prepared = this.prepareIntegrateTurn(run, false, true);
      if (!prepared) return;
      const intId = `integrate-${run.round}`;
      const intTurn = run.turns.find((t) => t.turnId === intId)!;
      intTurn.status = "waiting_user";
      intTurn.reason = "MANUAL";
      run.status = "waiting_user";
      run.reason = "MANUAL";
    } else {
      run.status = this.activeRunId === run.id ? "running" : "queued";
      run.reason = "";
    }
  }

  private async executeWorkerTask(
    runId: string,
    taskId: string,
    slot: number,
    totalSlots: number,
  ): Promise<void> {
    let managed: ManagedSession | null = null;

    const closeCurrent = async () => {
      if (!managed) return;
      const m = managed;
      managed = null;
      this.untrackWorkerSession(runId, m);
      await m.closeOnce().catch(() => undefined);
    };

    try {
      while (true) {
        const run = this.db.need<StoredRun>("run", runId);
        if (run.cancelRequested || CLOSED_RUN_STATUSES.has(run.status)) {
          return;
        }
        const turn = run.turns.find((t) => t.turnId === taskId)!;
        const internal = run.turnsInternal[taskId];

        const attachments: StagedAttachment[] = internal.skipAttachments
          ? []
          : this.staging.resolveForRun(run.id, internal.attachments);

        await this.acquireSendSlot(() => this.isCancelled(runId));
        if (this.isCancelled(runId)) return;

        const rawSession = await this.driver.open("worker", slot, totalSlots);
        managed = wrapSession(rawSession);
        this.trackWorkerSession(runId, managed);

        this.db.tx(() => {
          const fresh = this.db.need<StoredRun>("run", runId);
          if (fresh.cancelRequested || CLOSED_RUN_STATUSES.has(fresh.status)) {
            return;
          }
          const task = fresh.tasks.find((x) => x.id === taskId);
          if (task && !task.windowOpened) {
            task.windowOpened = true;
            fresh.version++;
            this.saveRun(fresh, true);
          }
        });

        const hooks = this.createTurnHooks(runId, taskId);
        try {
          const result = await managed.session.turn(
            {
              prompt: internal.prompt,
              model: turn.model,
              attachments,
              expectedTurnIndex: 1,
              skipAttachments: internal.skipAttachments,
            },
            hooks,
          );

          const body = domToMarkdown(result.html);
          this.db.tx(() => {
            const fresh = this.db.need<StoredRun>("run", runId);
            if (fresh.cancelRequested || CLOSED_RUN_STATUSES.has(fresh.status)) {
              return;
            }
            const t = fresh.turns.find((x) => x.turnId === taskId)!;
            const task = fresh.tasks.find((x) => x.id === taskId)!;
            fresh.turnsInternal[taskId].output = body;
            t.status = "done";
            t.step = "collect";
            t.modelUsed = result.modelUsed;
            t.finishedAt = this.now();
            t.reason = "";
            task.status = "done";
            task.step = "collect";
            task.modelUsed = result.modelUsed;
            task.finishedAt = t.finishedAt;
            task.reason = "";
            this.upsertMessage(
              fresh,
              "assistant",
              `${fresh.id}/${task.id}`,
              task.id,
              body,
            );
            fresh.version++;
            this.saveRun(fresh, true);
          });
          return;
        } catch (err) {
          const code = extractFaultCode(err);
          await closeCurrent();

          if (code === "CANCELLED" || this.isCancelled(runId)) {
            return;
          }

          const shouldRetry = this.shouldAutoRetryTurn(runId, taskId, code);
          if (shouldRetry) {
            continue;
          }

          if (code === "COPILOT_LIMIT_AUTO") {
            this.markTurnFailed(runId, taskId, code);
            return;
          }

          if (WAITING_USER_FAULTS.has(code)) {
            if (code === "CDP_OFFLINE" || code === "CDP_PROFILE_MISMATCH") {
              await this.resetOrchSession(runId);
              await this.driver.closeAllWorkers().catch(() => 0);
            }
            this.markTurnWaitingUser(runId, taskId, code);
            return;
          }

          this.markTurnFailed(runId, taskId, code);
          return;
        }
      }
    } catch (err) {
      const code = extractFaultCode(err);
      if (code === "CANCELLED" || this.isCancelled(runId)) {
        return;
      }
      if (WAITING_USER_FAULTS.has(code)) {
        if (code === "CDP_OFFLINE" || code === "CDP_PROFILE_MISMATCH") {
          await this.resetOrchSession(runId);
          await this.driver.closeAllWorkers().catch(() => 0);
        }
        this.markTurnWaitingUser(runId, taskId, code);
        return;
      }
      this.markTurnFailed(runId, taskId, code);
      return;
    } finally {
      await closeCurrent();
    }
  }

  private async runIntegratePhase(runId: string): Promise<void> {
    const run = this.db.need<StoredRun>("run", runId);
    const intId = `integrate-${run.round}`;
    const hasSession = this.orchSessions.has(runId);

    let prepared = true;
    this.db.tx(() => {
      const fresh = this.db.need<StoredRun>("run", runId);
      const needsRecovery = this.settings().automation && !hasSession;
      prepared = this.prepareIntegrateTurn(
        fresh,
        needsRecovery,
        !this.settings().automation,
      );
      fresh.version++;
      this.saveRun(fresh, true);
    });
    if (!prepared) return;

    if (!this.settings().automation) {
      this.db.tx(() => {
        const fresh = this.db.need<StoredRun>("run", runId);
        const t = fresh.turns.find((x) => x.turnId === intId)!;
        t.status = "waiting_user";
        t.reason = "MANUAL";
        fresh.status = "waiting_user";
        fresh.reason = "MANUAL";
        fresh.version++;
        this.saveRun(fresh, true);
      });
      return;
    }

    const res = await this.executeOrchestratorTurn(runId, intId);
    if (!res) return;

    const extracted = extractFromDOM(res.html, runId);
    this.db.tx(() => {
      const fresh = this.db.need<StoredRun>("run", runId);
      if (fresh.cancelRequested || CLOSED_RUN_STATUSES.has(fresh.status)) return;
      const t = fresh.turns.find((x) => x.turnId === intId)!;
      t.modelUsed = res.modelUsed;
      fresh.orchestratorConversation = res.conversation;
      this.processIntegrateOutput(fresh, t, extracted, false);
      fresh.version++;
      this.saveRun(fresh, true);
    });
  }

  /**
   * integrate turn のプロンプトを用意する。
   * sessionLost：オーケストレーター会話を失った（新規会話＋全添付＋自己完結）。
   * manual：手動フォールバック（本人が新しいチャットへ貼るため自己完結にする。会話喪失の注記は付けない）。
   * `PROMPT_TOO_LONG` 時は turn/run を `waiting_user(PROMPT_TOO_LONG)` にし false を返す。
   */
  private prepareIntegrateTurn(
    run: StoredRun,
    sessionLost: boolean,
    manual = false,
  ): boolean {
    const intId = `integrate-${run.round}`;
    let turn = run.turns.find((t) => t.turnId === intId);
    const existingInt = run.turnsInternal[intId];
    const wantSelfContained = sessionLost || manual;
    if (
      turn &&
      existingInt &&
      existingInt.prompt &&
      (!wantSelfContained || existingInt.selfContained)
    ) {
      return true;
    }

    const orchModel = this.resolveOrchestratorModel(run);
    if (!turn) {
      turn = {
        turnId: intId,
        kind: "integrate",
        round: run.round,
        status: "queued",
        step: null,
        model: orchModel,
        modelUsed: null,
        attempt: 0,
        startedAt: null,
        finishedAt: null,
        progress: "",
        reason: "",
        notes: [],
      };
      run.turns.push(turn);
    }

    const workerResults: IntegrateWorkerSummary[] = run.tasks.map((t) => ({
      worker: t.worker,
      taskId: t.id,
      title: t.title,
      round: t.round ?? 1,
      status: t.status,
      reason: t.reason,
      output: run.turnsInternal[t.id]?.output ?? "",
    }));

    const maxTaskNum = run.tasks.reduce(
      (max, t) => Math.max(max, taskNumber(t.id)),
      0,
    );

    const attachmentsForTurn =
      wantSelfContained && !existingInt?.skipAttachments
        ? [...run.attachments]
        : [];

    const selfContained = wantSelfContained
      ? {
          text: run.text,
          attachments: attachmentsForTurn,
          memoryText: this.memory.inject(run.text, "orchestrator").text,
          history: this.getThreadHistory(run.threadId, run.id),
        }
      : undefined;

    let prompt: string;
    try {
      prompt = buildIntegratePrompt({
        config: this.config,
        runId: run.id,
        round: run.round,
        forceFinal: run.round >= MAX_ROUNDS,
        nextTaskNumber: maxTaskNum + 1,
        maxConcurrency: run.concurrency,
        workerResults,
        selfContained,
        onTrim: (trimmed) => {
          this.recordPromptTrimNotes(run, trimmed);
        },
      });
    } catch (err) {
      if (extractFaultCode(err) !== "PROMPT_TOO_LONG") throw err;
      run.turnsInternal[intId] = {
        prompt: "",
        attachments: attachmentsForTurn,
        output: existingInt?.output ?? "",
        skipAttachments: existingInt?.skipAttachments,
        noResponseRetried: existingInt?.noResponseRetried,
        sendUnknownRetried: existingInt?.sendUnknownRetried,
        sessionRecovered: sessionLost || existingInt?.sessionRecovered,
        selfContained: false,
      };
      turn.status = "waiting_user";
      turn.reason = "PROMPT_TOO_LONG";
      run.status = "waiting_user";
      run.reason = "PROMPT_TOO_LONG";
      return false;
    }

    run.turnsInternal[intId] = {
      prompt,
      attachments: attachmentsForTurn,
      output: existingInt?.output ?? "",
      skipAttachments: existingInt?.skipAttachments,
      noResponseRetried: existingInt?.noResponseRetried,
      sendUnknownRetried: existingInt?.sendUnknownRetried,
      sessionRecovered: sessionLost || existingInt?.sessionRecovered,
      selfContained: wantSelfContained,
    };
    if (
      sessionLost &&
      !turn.notes.some((n) => n.code === "SESSION_RECOVERED")
    ) {
      this.addTurnNote(
        run,
        turn,
        "SESSION_RECOVERED",
        "オーケストレーター会話を新規再構築し全添付を再送します",
      );
    }
    return true;
  }

  /**
   * オーケストレーターのターンが新規会話（expectedTurnIndex === 1）で送られる前に、
   * 必ず自己完結プロンプト＋全添付（skipAttachments 時を除く）へ整える共通経路。
   */
  private ensureSelfContainedOrchestratorTurn(
    runId: string,
    turnId: string,
  ): boolean {
    return this.db.tx(() => {
      const fresh = this.db.need<StoredRun>("run", runId);
      const turn = fresh.turns.find((x) => x.turnId === turnId);
      const internal = fresh.turnsInternal[turnId];
      if (!turn || !internal) return false;

      if (turn.kind === "integrate") {
        if (!internal.selfContained || !internal.prompt) {
          const ok = this.prepareIntegrateTurn(fresh, true, false);
          fresh.version++;
          this.saveRun(fresh, true);
          return ok;
        }
        return true;
      }

      if (turn.kind === "plan" && internal.repairAttempted) {
        if (!internal.selfContained || !internal.prompt) {
          const attachmentsForTurn = internal.skipAttachments
            ? []
            : [...fresh.attachments];
          const injection = this.memory.inject(fresh.text, "orchestrator");
          const history = this.getThreadHistory(fresh.threadId, fresh.id);
          try {
            internal.prompt = buildPlanRepairPrompt({
              config: this.config,
              runId: fresh.id,
              errorSummary:
                internal.repairErrorSummary || "計画 JSON の形式に誤りがありました",
              maxConcurrency: fresh.concurrency,
              attachments: attachmentsForTurn,
              selfContained: {
                text: fresh.text,
                attachments: attachmentsForTurn,
                memoryText: injection.text,
                history,
              },
              onTrim: (trimmed) => {
                this.recordPromptTrimNotes(fresh, trimmed);
              },
            });
          } catch (err) {
            if (extractFaultCode(err) !== "PROMPT_TOO_LONG") throw err;
            internal.prompt = "";
            turn.status = "waiting_user";
            turn.reason = "PROMPT_TOO_LONG";
            fresh.status = "waiting_user";
            fresh.reason = "PROMPT_TOO_LONG";
            fresh.version++;
            this.saveRun(fresh, true);
            return false;
          }
          internal.attachments = attachmentsForTurn;
          internal.selfContained = true;
          internal.sessionRecovered = true;
          if (!turn.notes.some((n) => n.code === "SESSION_RECOVERED")) {
            this.addTurnNote(
              fresh,
              turn,
              "SESSION_RECOVERED",
              "オーケストレーター会話を新規再構築し全添付を再送します",
            );
          }
          fresh.version++;
          this.saveRun(fresh, true);
        }
        return true;
      }

      // 初期 plan ターンで未生成の場合（PROMPT_TOO_LONG 後の再試行等）
      if (turn.kind === "plan" && !internal.prompt) {
        const attachmentsForTurn = internal.skipAttachments
          ? []
          : [...fresh.attachments];
        const injection = this.memory.inject(fresh.text, "orchestrator");
        const history = this.getThreadHistory(fresh.threadId, fresh.id);
        try {
          internal.prompt = buildPlanPrompt({
            config: this.config,
            runId: fresh.id,
            text: fresh.text,
            attachments: attachmentsForTurn,
            maxConcurrency: fresh.concurrency,
            memoryText: injection.text,
            history,
            onTrim: (trimmed) => {
              this.recordPromptTrimNotes(fresh, trimmed);
            },
          });
        } catch (err) {
          if (extractFaultCode(err) !== "PROMPT_TOO_LONG") throw err;
          internal.prompt = "";
          turn.status = "waiting_user";
          turn.reason = "PROMPT_TOO_LONG";
          fresh.status = "waiting_user";
          fresh.reason = "PROMPT_TOO_LONG";
          fresh.version++;
          this.saveRun(fresh, true);
          return false;
        }
        internal.attachments = attachmentsForTurn;
        internal.selfContained = true;
        fresh.version++;
        this.saveRun(fresh, true);
      }

      return true;
    });
  }

  private processIntegrateOutput(
    run: StoredRun,
    intTurn: TurnView,
    extracted: ExtractedOutput,
    isManual: boolean,
  ): void {
    const forceFinal = run.round >= MAX_ROUNDS;
    const parsed = parseIntegrateOutput(
      extracted,
      run.id,
      run.attachments,
      forceFinal,
    );

    if (parsed.fallbackNote) {
      this.addRunNote(
        run,
        parsed.fallbackCode ?? "INFO",
        parsed.fallbackNote,
      );
    }

    if (parsed.envelope.action === "redelegate" && !forceFinal) {
      for (const drop of parsed.droppedAttachments) {
        this.addRunNote(
          run,
          "UNKNOWN_ATTACHMENT_DROPPED",
          `${drop.taskId} の未知添付 "${drop.name}" を除外しました`,
        );
      }

      const existingIds = run.tasks.map((t) => t.id);
      const { tasks: renumberedTasks, renumbered } = renumberRedelegateTasks(
        existingIds,
        parsed.envelope.tasks,
      );
      if (renumbered) {
        this.addRunNote(
          run,
          "REDELEGATE_RENUMBERED",
          "再委譲タスク ID が既存と重複したため続き番号へ振り直しました",
        );
      }

      intTurn.status = "done";
      intTurn.finishedAt = this.now();
      if (parsed.body.trim()) {
        this.upsertMessage(
          run,
          "assistant",
          `${run.id}/${intTurn.turnId}`,
          integrateLabel(run.round),
          parsed.body,
        );
      }
      run.round++;
      if (parsed.envelope.concurrency !== undefined) {
        run.effectiveConcurrency = effectiveConcurrency(
          parsed.envelope.concurrency,
          run.concurrency,
        );
      }
      this.appendRoundTasks(run, renumberedTasks, run.round);
      run.phase = "workers";
      if (isManual) {
        this.prepareManualReadyWorkers(run);
      } else {
        run.status = "running";
      }
      return;
    }

    // action === "final" (またはラウンド 2 強制 final)
    intTurn.status = "done";
    intTurn.finishedAt = this.now();
    run.turnsInternal[intTurn.turnId].output = parsed.body;

    if (parsed.memoryProposalsDropped) {
      this.addRunNote(
        run,
        "MEMORY_PROPOSALS_DROPPED",
        "記憶提案の形式が不正だったため提案のみ破棄しました",
      );
    } else if (
      parsed.envelope.action === "final" &&
      parsed.envelope.memory_proposals.length > 0
    ) {
      this.registerMemoryProposalsSafely(run, parsed.envelope.memory_proposals);
    }

    this.upsertMessage(
      run,
      "assistant",
      `${run.id}/final`,
      MSG_LABELS.final,
      parsed.body,
    );
    run.phase = "done";
    run.status = "done";
    run.finishedAt = this.now();
  }

  private async executeOrchestratorTurn(
    runId: string,
    turnId: string,
  ): Promise<TurnResult | null> {
    while (true) {
      const run = this.db.need<StoredRun>("run", runId);
      if (run.cancelRequested || CLOSED_RUN_STATUSES.has(run.status)) {
        return null;
      }
      const turn = run.turns.find((t) => t.turnId === turnId)!;
      const internal = run.turnsInternal[turnId];

      // 新規会話になる場合は送信前に必ず自己完結プロンプト＋全添付へ整える
      const isFreshConversation = !this.orchSessions.has(runId);
      if (isFreshConversation) {
        const ready = this.ensureSelfContainedOrchestratorTurn(runId, turnId);
        if (!ready) return null;
      }

      // 先回り auto 化
      this.db.tx(() => {
        const fresh = this.db.need<StoredRun>("run", runId);
        const t = fresh.turns.find((x) => x.turnId === turnId)!;
        const exhausted = new Set<ModelKey>(this.driver.exhausted());
        if (t.model !== "auto" && exhausted.has(t.model)) {
          const prev = t.model;
          t.model = "auto";
          t.modelUsed = "auto";
          this.addTurnNote(
            fresh,
            t,
            "MODEL_FALLBACK",
            `${prev} は上限検知済みのため auto へ先回り切替`,
          );
        }
        t.status = "running";
        t.step = "launch";
        t.attempt++;
        if (t.startedAt === null) t.startedAt = this.now();
        t.reason = "";
        fresh.version++;
        this.saveRun(fresh, true);
      });

      await this.acquireSendSlot(() => this.isCancelled(runId));
      if (this.isCancelled(runId)) return null;

      try {
        let managed = this.orchSessions.get(runId);
        let expectedTurnIndex = run.orchestratorTurnCount + 1;
        if (!managed) {
          const raw = await this.driver.open("orchestrator", 0, 1);
          managed = wrapSession(raw);
          this.orchSessions.set(runId, managed);
          expectedTurnIndex = 1;
        }

        const latest = this.db.need<StoredRun>("run", runId);
        const latestTurn = latest.turns.find((x) => x.turnId === turnId)!;
        const latestInt = latest.turnsInternal[turnId];
        const useAttachments =
          !latestInt.skipAttachments &&
          expectedTurnIndex === 1 &&
          latestInt.attachments.length > 0;
        const attachments: StagedAttachment[] = useAttachments
          ? this.staging.resolveForRun(latest.id, latestInt.attachments)
          : [];

        const hooks = this.createTurnHooks(runId, turnId);
        const result = await managed.session.turn(
          {
            prompt: latestInt.prompt,
            model: latestTurn.model,
            attachments,
            expectedTurnIndex,
            skipAttachments: latestInt.skipAttachments,
          },
          hooks,
        );

        this.db.tx(() => {
          const fresh = this.db.need<StoredRun>("run", runId);
          fresh.orchestratorTurnCount = expectedTurnIndex;
          this.saveRun(fresh, false);
        });
        return result;
      } catch (err) {
        const code = extractFaultCode(err);
        if (code === "CANCELLED" || this.isCancelled(runId)) {
          return null;
        }

        // セッション喪失・会話不一致なら新規会話で自己完結再試行 1 回
        if (
          code === "CONVERSATION_MISMATCH" &&
          (turn.kind === "integrate" ||
            (turn.kind === "plan" && internal.repairAttempted)) &&
          !internal.sessionRecovered
        ) {
          await this.resetOrchSession(runId);
          continue;
        }

        if (this.shouldAutoRetryTurn(runId, turnId, code)) {
          await this.resetOrchSession(runId);
          continue;
        }

        if (WAITING_USER_FAULTS.has(code)) {
          if (code === "CDP_OFFLINE" || code === "CDP_PROFILE_MISMATCH") {
            await this.resetOrchSession(runId);
            await this.driver.closeAllWorkers().catch(() => 0);
          }
          this.db.tx(() => {
            const fresh = this.db.need<StoredRun>("run", runId);
            const t = fresh.turns.find((x) => x.turnId === turnId)!;
            t.status = "waiting_user";
            t.reason = code;
            fresh.status = "waiting_user";
            fresh.reason = code;
            fresh.version++;
            this.saveRun(fresh, true);
          });
          return null;
        }

        // オーケストレーター turn 失敗 → run needs_attention（CONTRACT §3.6）
        this.db.tx(() => {
          const fresh = this.db.need<StoredRun>("run", runId);
          const t = fresh.turns.find((x) => x.turnId === turnId)!;
          t.status = "failed";
          t.reason = code;
          t.finishedAt = this.now();
          fresh.status = "needs_attention";
          fresh.reason = code;
          fresh.version++;
          this.saveRun(fresh, true);
        });
        return null;
      }
    }
  }

  private shouldAutoRetryTurn(
    runId: string,
    turnId: string,
    code: string,
  ): boolean {
    if (code !== "NO_RESPONSE" && code !== "SEND_UNCONFIRMED") {
      return false;
    }
    return this.db.tx(() => {
      const fresh = this.db.need<StoredRun>("run", runId);
      const turn = fresh.turns.find((x) => x.turnId === turnId);
      const internal = fresh.turnsInternal[turnId];
      if (!turn || !internal) return false;

      if (code === "NO_RESPONSE") {
        // 過去の note ではなく現在の試行（attempt）フラグで判定する（ユーザー明示 retry でリセットされる）
        if (internal.noResponseRetried) return false;
        internal.noResponseRetried = true;
        turn.status = "retrying";
        turn.reason = "NO_RESPONSE";
        const task = fresh.tasks.find((t) => t.id === turnId);
        if (task) {
          task.status = "retrying";
          task.reason = "NO_RESPONSE";
        }
        this.addTurnNote(
          fresh,
          turn,
          "RESENT_NO_RESPONSE",
          "無応答のため新規会話で 1 回再送します",
        );
        fresh.version++;
        this.saveRun(fresh, true);
        return true;
      }

      if (internal.sendUnknownRetried) return false;
      internal.sendUnknownRetried = true;
      turn.status = "retrying";
      turn.reason = "SEND_UNCONFIRMED";
      const task = fresh.tasks.find((t) => t.id === turnId);
      if (task) {
        task.status = "retrying";
        task.reason = "SEND_UNCONFIRMED";
      }
      this.addTurnNote(
        fresh,
        turn,
        "RESENT_SEND_UNKNOWN",
        "送信成否不明のため会話を破棄して 1 回再送します",
      );
      fresh.version++;
      this.saveRun(fresh, true);
      return true;
    });
  }

  private createTurnHooks(runId: string, turnId: string): TurnHooks {
    return {
      step: (step: TurnStep, detail?: string) => {
        this.db.tx(() => {
          const fresh = this.db.get<StoredRun>("run", runId);
          if (!fresh || CLOSED_RUN_STATUSES.has(fresh.status)) return;
          const turn = fresh.turns.find((t) => t.turnId === turnId);
          if (!turn) return;
          turn.step = step;
          if (detail !== undefined) turn.progress = detail;
          const task = fresh.tasks.find((t) => t.id === turnId);
          if (task) {
            task.step = step;
            if (detail !== undefined) task.progress = detail;
          }
          this.saveRun(fresh, true);
        });
      },
      note: (code: NoteCode, detail?: string) => {
        this.db.tx(() => {
          const fresh = this.db.get<StoredRun>("run", runId);
          if (!fresh) return;
          const turn = fresh.turns.find((t) => t.turnId === turnId);
          if (!turn) return;
          this.addTurnNote(fresh, turn, code, detail ?? code);
          if (code === "MODEL_UNAVAILABLE" || code === "MODEL_FALLBACK") {
            turn.modelUsed = "auto";
            const task = fresh.tasks.find((t) => t.id === turnId);
            if (task) task.modelUsed = "auto";
          }
          this.saveRun(fresh, true);
        });
      },
      snapshot: (html: string) => {
        const ts = this.now();
        const last = this.lastProgressEmit.get(runId) ?? 0;
        if (ts - last < this.progressThrottleMs) return;
        this.lastProgressEmit.set(runId, ts);

        this.db.tx(() => {
          const fresh = this.db.get<StoredRun>("run", runId);
          if (!fresh || CLOSED_RUN_STATUSES.has(fresh.status)) return;
          const task = fresh.tasks.find((t) => t.id === turnId);
          if (task) {
            const text = domToMarkdown(html);
            if (text) {
              this.upsertMessage(
                fresh,
                "assistant",
                `${fresh.id}/${task.id}`,
                task.id,
                text,
              );
            }
          }
        });
      },
      progress: (text: string) => {
        const ts = this.now();
        const last = this.lastProgressEmit.get(runId) ?? 0;
        const shouldEmit = ts - last >= this.progressThrottleMs;
        if (shouldEmit) this.lastProgressEmit.set(runId, ts);

        this.db.tx(() => {
          const fresh = this.db.get<StoredRun>("run", runId);
          if (!fresh || CLOSED_RUN_STATUSES.has(fresh.status)) return;
          const turn = fresh.turns.find((t) => t.turnId === turnId);
          if (!turn) return;
          turn.progress = text;
          const task = fresh.tasks.find((t) => t.id === turnId);
          if (task) task.progress = text;
          this.saveRun(fresh, shouldEmit);
        });
      },
      sent: () => {
        this.db.tx(() => {
          const fresh = this.db.get<StoredRun>("run", runId);
          if (!fresh || CLOSED_RUN_STATUSES.has(fresh.status)) return;
          const turn = fresh.turns.find((t) => t.turnId === turnId);
          if (!turn) return;
          turn.step = "generate";
          const task = fresh.tasks.find((t) => t.id === turnId);
          if (task) task.step = "generate";
          this.saveRun(fresh, true);
        });
      },
      cancelled: () => this.isCancelled(runId),
    };
  }

  private isCancelled(runId: string): boolean {
    if (this.stopped) return true;
    const run = this.db.get<StoredRun>("run", runId);
    return !run || run.cancelRequested || run.status === "cancelled";
  }

  private async resetOrchSession(runId: string): Promise<void> {
    const managed = this.orchSessions.get(runId);
    if (managed) {
      this.orchSessions.delete(runId);
      await managed.closeOnce().catch(() => undefined);
    }
  }

  private async acquireSendSlot(isCancelled: () => boolean): Promise<void> {
    if (this.minSendIntervalMs <= 0) return;
    const prev = this.sendGate;
    let release!: () => void;
    this.sendGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      if (isCancelled()) return;
      const elapsed = this.now() - this.lastSendAt;
      const wait = this.minSendIntervalMs - elapsed;
      if (this.lastSendAt > 0 && wait > 0) {
        await this.sleep(wait);
      }
      this.lastSendAt = this.now();
    } finally {
      release();
    }
  }

  private resolveOrchestratorModel(run: StoredRun): ModelKey {
    if (run.modelPreference !== "assign") {
      return run.modelPreference;
    }
    return "auto";
  }

  private getThreadHistory(threadId: string, excludeRunId: string): Msg[] {
    return this.db
      .all<Msg>("message")
      .filter((m) => m.threadId === threadId && m.runId !== excludeRunId);
  }

  private propagateTaskSkips(run: StoredRun): number {
    const roundTasks = run.tasks.filter((t) => (t.round ?? 1) === run.round);
    const skips = findSkippedTasks(roundTasks);
    const ts = this.now();
    for (const s of skips) {
      const task = run.tasks.find((t) => t.id === s.id);
      const turn = run.turns.find((t) => t.turnId === s.id);
      if (task) {
        task.status = "skipped";
        task.reason = s.reason;
        task.finishedAt = ts;
      }
      if (turn) {
        turn.status = "skipped";
        turn.reason = s.reason;
        turn.finishedAt = ts;
      }
    }
    return skips.length;
  }

  private markTurnFailed(runId: string, turnId: string, reason: string): void {
    this.db.tx(() => {
      const fresh = this.db.need<StoredRun>("run", runId);
      if (fresh.cancelRequested || CLOSED_RUN_STATUSES.has(fresh.status)) return;
      const ts = this.now();
      const turn = fresh.turns.find((t) => t.turnId === turnId);
      const task = fresh.tasks.find((t) => t.id === turnId);
      if (turn) {
        turn.status = "failed";
        turn.reason = reason;
        turn.finishedAt = ts;
      }
      if (task) {
        task.status = "failed";
        task.reason = reason;
        task.finishedAt = ts;
      }
      fresh.version++;
      this.saveRun(fresh, true);
    });
  }

  private markTurnWaitingUser(
    runId: string,
    turnId: string,
    reason: string,
  ): void {
    this.db.tx(() => {
      const fresh = this.db.need<StoredRun>("run", runId);
      if (fresh.cancelRequested || CLOSED_RUN_STATUSES.has(fresh.status)) return;
      const turn = fresh.turns.find((t) => t.turnId === turnId);
      const task = fresh.tasks.find((t) => t.id === turnId);
      if (turn) {
        turn.status = "waiting_user";
        turn.reason = reason;
      }
      if (task) {
        task.status = "waiting_user";
        task.reason = reason;
      }
      fresh.version++;
      this.saveRun(fresh, true);
    });
  }

  private finalizeCancelled(run: StoredRun, reason: string): void {
    const ts = this.now();
    run.cancelRequested = true;
    run.status = "cancelled";
    run.reason = reason;
    run.finishedAt = ts;
    for (const t of run.turns) {
      if (!TERMINAL_TURN_STATUSES.has(t.status)) {
        t.status = "cancelled";
        t.reason = reason;
        t.finishedAt = ts;
      }
    }
    for (const t of run.tasks) {
      if (!TERMINAL_TURN_STATUSES.has(t.status)) {
        t.status = "cancelled";
        t.reason = reason;
        t.finishedAt = ts;
      }
    }
    run.version++;
    this.saveRun(run, true);
  }

  private registerMemoryProposalsSafely(run: StoredRun, raw: unknown): MemoryProposal[] {
    try {
      return this.memory.registerProposals(
        { id: run.id, threadId: run.threadId },
        raw,
      );
    } catch {
      this.addRunNote(
        run,
        "MEMORY_PROPOSALS_DROPPED",
        "記憶提案の登録に失敗したため提案のみ破棄しました",
      );
      return [];
    }
  }

  private addRunNote(run: StoredRun, code: NoteCode, text: string): void {
    run.notes.push({ code, text, at: this.now() });
  }

  private addTurnNote(
    run: StoredRun,
    turn: TurnView,
    code: NoteCode,
    text: string,
  ): void {
    const note: RunNote = { code, text, at: this.now() };
    turn.notes.push(note);
    const task = run.tasks.find((t) => t.id === turn.turnId);
    if (task) task.notes.push(note);
  }

  private upsertMessage(
    run: StoredRun,
    role: Msg["role"],
    id: string,
    label: string,
    text: string,
  ): void {
    const prev = this.db.get<Msg>("message", id);
    const msg: Msg = {
      id,
      threadId: run.threadId,
      runId: run.id,
      role,
      label,
      text,
      revision: (prev?.revision ?? 0) + 1,
      createdAt: prev?.createdAt ?? this.now(),
    };
    this.db.put("message", msg);
    this.db.event("message.snapshot", {
      threadId: msg.threadId,
      runId: msg.runId,
      messageId: msg.id,
      revision: msg.revision,
      role: msg.role,
      label: msg.label,
      text: msg.text,
    });
  }

  private saveRun(run: StoredRun, emitSnapshot: boolean): void {
    this.db.put("run", run);
    if (emitSnapshot) {
      this.db.event("run.snapshot", {
        threadId: run.threadId,
        runId: run.id,
        run: toRunView(run),
      });
    }
  }

  /**
   * スレッド削除前チェック＋削除（実行中 run があれば 409 THREAD_BUSY、CONTRACT §5）。
   */
  deleteThread(threadId: string): { id: string } {
    return this.db.tx(() => {
      this.db.need<Thread>("thread", threadId);
      const runs = this.db
        .all<StoredRun>("run")
        .filter((r) => r.threadId === threadId);
      for (const r of runs) {
        if (!CLOSED_RUN_STATUSES.has(r.status)) {
          throw new Fault("THREAD_BUSY", 409, toRunView(r));
        }
      }
      for (const r of runs) {
        this.db.del("run", r.id);
      }
      for (const m of this.db
        .all<Msg>("message")
        .filter((m) => m.threadId === threadId)) {
        this.db.del("message", m.id);
      }
      this.staging.removeThread(threadId);
      this.db.del("thread", threadId);
      this.db.event("thread.updated", { threadId, deleted: true });
      return { id: threadId };
    });
  }

  /**
   * テスト・UI スナップショット用：run の公開ビュー一覧を返す。
   */
  listRunViews(threadId: string): RunView[] {
    return this.db
      .all<StoredRun>("run")
      .filter((r) => r.threadId === threadId)
      .map(toRunView);
  }
}
