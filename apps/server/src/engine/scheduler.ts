import {
  CONCURRENCY,
  type Concurrency,
  type PlanTask,
  type RunPhase,
  type RunStatus,
  type TurnStatus,
} from "@hub/contracts";

export interface SchedulableTask {
  id: string;
  status: TurnStatus;
  dependsOn: readonly string[];
  round?: number;
}

const TERMINAL_TASK_STATUSES = new Set<TurnStatus>([
  "done",
  "failed",
  "skipped",
  "cancelled",
]);

const FAILED_DEP_STATUSES = new Set<TurnStatus>([
  "failed",
  "skipped",
  "cancelled",
]);

/**
 * タスク ID（`T1`〜`T99`）の数値部分を抽出する。
 */
export function taskNumber(id: string): number {
  const m = /^T([1-9][0-9]?)$/.exec(id);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * 計画の concurrency と run 上限から実効 concurrency を求める（CONTRACT §3.2）。
 */
export function effectiveConcurrency(
  planValue: Concurrency,
  runMax: Concurrency,
): Concurrency {
  const clamped = Math.max(
    CONCURRENCY.min,
    Math.min(CONCURRENCY.max, Math.min(planValue, runMax)),
  );
  return clamped as Concurrency;
}

/**
 * 依存先が failed / skipped / cancelled になった待機タスクを連鎖的に検出する純関数（CONTRACT §3.4）。
 */
export function findSkippedTasks(
  tasks: readonly SchedulableTask[],
): { id: string; reason: string }[] {
  const statusById = new Map<string, TurnStatus>();
  for (const t of tasks) statusById.set(t.id, t.status);

  const skipped: { id: string; reason: string }[] = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of tasks) {
      const cur = statusById.get(t.id);
      if (cur !== "waiting" && cur !== "queued") continue;
      const badDep = t.dependsOn.find((dep) => {
        const depStatus = statusById.get(dep);
        return depStatus !== undefined && FAILED_DEP_STATUSES.has(depStatus);
      });
      if (badDep) {
        statusById.set(t.id, "skipped");
        skipped.push({
          id: t.id,
          reason: `DEPENDENCY_FAILED: ${badDep}`,
        });
        changed = true;
      }
    }
  }
  return skipped;
}

/**
 * 実行可能（全 dependsOn が done）なタスク ID を、空きスロット数の範囲内で ID 順に選ぶ純関数（CONTRACT §3.4）。
 */
export function selectReadyTasks(
  tasks: readonly SchedulableTask[],
  maxConcurrency: number,
  runningCount: number,
): string[] {
  const available = Math.max(0, maxConcurrency - runningCount);
  if (available === 0) return [];

  const statusById = new Map<string, TurnStatus>();
  for (const t of tasks) statusById.set(t.id, t.status);

  const ready = tasks.filter(
    (t) =>
      (t.status === "waiting" || t.status === "queued") &&
      t.dependsOn.every((dep) => statusById.get(dep) === "done"),
  );

  ready.sort((a, b) => taskNumber(a.id) - taskNumber(b.id));
  return ready.slice(0, available).map((t) => t.id);
}

/**
 * 指定ラウンドのタスクがすべて終端状態（done / failed / skipped / cancelled）に達したかを判定する純関数。
 */
export function isRoundSettled(
  tasks: readonly SchedulableTask[],
  round: number,
): boolean {
  const inRound = tasks.filter((t) => (t.round ?? 1) === round);
  if (inRound.length === 0) return true;
  return inRound.every((t) => TERMINAL_TASK_STATUSES.has(t.status));
}

/**
 * 再委譲ラウンド（round 2）のタスク ID が既存タスクと衝突する場合、
 * 続き番号へ振り直し `dependsOn` も書き換える純関数（CONTRACT §12-4）。
 */
export function renumberRedelegateTasks(
  existingIds: readonly string[],
  incoming: readonly PlanTask[],
): { tasks: PlanTask[]; idMap: Record<string, string>; renumbered: boolean } {
  const existing = new Set(existingIds);
  let maxNum = 0;
  for (const id of existingIds) {
    const n = taskNumber(id);
    if (Number.isFinite(n) && n < Number.MAX_SAFE_INTEGER && n > maxNum) {
      maxNum = n;
    }
  }

  const assigned = new Set<string>(existing);
  const idMap: Record<string, string> = {};
  let renumbered = false;

  for (const task of incoming) {
    if (!assigned.has(task.id)) {
      assigned.add(task.id);
      idMap[task.id] = task.id;
      const n = taskNumber(task.id);
      if (Number.isFinite(n) && n < Number.MAX_SAFE_INTEGER && n > maxNum) {
        maxNum = n;
      }
    } else {
      renumbered = true;
      do {
        maxNum++;
      } while (assigned.has(`T${maxNum}`));
      const nextId = `T${maxNum}`;
      assigned.add(nextId);
      idMap[task.id] = nextId;
    }
  }

  const tasks = incoming.map((t) => ({
    ...t,
    id: idMap[t.id] ?? t.id,
    dependsOn: t.dependsOn.map((dep) => idMap[dep] ?? dep),
  }));

  return { tasks, idMap, renumbered };
}

/**
 * ワーカーウィンドウのスロット番号（0 .. capacity-1）を最小番号優先で再利用するプール（CONTRACT §3.4）。
 */
export class SlotPool {
  private readonly used = new Set<number>();

  constructor(public readonly capacity: number) {}

  acquire(): number | null {
    for (let i = 0; i < this.capacity; i++) {
      if (!this.used.has(i)) {
        this.used.add(i);
        return i;
      }
    }
    return null;
  }

  release(slot: number): void {
    this.used.delete(slot);
  }

  inUse(): number {
    return this.used.size;
  }
}

export type RunInvariantViolation =
  | "WAITING_USER_WITHOUT_WAITING_TURN"
  | "NON_TERMINAL_RUN_IN_DONE_PHASE"
  | "NO_PROGRESSABLE_TURN";

export interface InvariantCheckTurn {
  turnId: string;
  kind: "plan" | "worker" | "integrate";
  round: number;
  status: TurnStatus;
}

export interface InvariantCheckRun {
  status: RunStatus;
  phase: RunPhase;
  round: number;
  turns: readonly InvariantCheckTurn[];
  tasks: readonly SchedulableTask[];
}

const CLOSED_RUN_STATUS_SET = new Set<RunStatus>([
  "done",
  "cancelled",
  "failed",
]);

/**
 * Run と Turn / Task 状態の不変条件を検証する純関数（CONTRACT §3.5）。
 * - `run.status === "waiting_user"` なら `waiting_user` のターンが 1 つ以上存在する
 * - 未終了（`queued | running | waiting_user`）の run が、実行中でも待ちでも実行可能でもないターンしか持たない状態にならない
 */
export function checkRunInvariants(
  run: InvariantCheckRun,
): RunInvariantViolation[] {
  if (CLOSED_RUN_STATUS_SET.has(run.status)) {
    return [];
  }

  const violations: RunInvariantViolation[] = [];
  const hasWaitingUserTurn = run.turns.some((t) => t.status === "waiting_user");

  if (run.status === "waiting_user" && !hasWaitingUserTurn) {
    violations.push("WAITING_USER_WITHOUT_WAITING_TURN");
  }

  // needs_attention は turnId="run" に対するユーザー操作で進行可能
  if (run.status === "needs_attention") {
    return violations;
  }

  if (run.phase === "done") {
    violations.push("NON_TERMINAL_RUN_IN_DONE_PHASE");
    return violations;
  }

  const isProgressableTurnStatus = (status: TurnStatus): boolean =>
    status === "running" ||
    status === "retrying" ||
    status === "waiting_user" ||
    status === "queued";

  switch (run.phase) {
    case "plan": {
      const planTurn = run.turns.find((t) => t.turnId === "plan");
      if (planTurn && !isProgressableTurnStatus(planTurn.status)) {
        violations.push("NO_PROGRESSABLE_TURN");
      }
      break;
    }
    case "integrate": {
      const intId = `integrate-${run.round}`;
      const intTurn = run.turns.find((t) => t.turnId === intId);
      if (intTurn && !isProgressableTurnStatus(intTurn.status)) {
        violations.push("NO_PROGRESSABLE_TURN");
      }
      break;
    }
    case "workers": {
      const roundTasks = run.tasks.filter((t) => (t.round ?? 1) === run.round);
      if (roundTasks.length === 0) {
        violations.push("NO_PROGRESSABLE_TURN");
        break;
      }
      if (isRoundSettled(roundTasks, run.round)) {
        // ラウンド終端済みなら queued/running は integrate へ遷移可能（waiting_user の場合は上で検出済み）
        break;
      }
      const hasActive = roundTasks.some(
        (t) => t.status === "running" || t.status === "retrying",
      );
      const hasWaitingUser = roundTasks.some(
        (t) => t.status === "waiting_user",
      );
      const hasReady =
        selectReadyTasks(roundTasks, roundTasks.length, 0).length > 0;
      const hasSkippable = findSkippedTasks(roundTasks).length > 0;
      if (!hasActive && !hasWaitingUser && !hasReady && !hasSkippable) {
        violations.push("NO_PROGRESSABLE_TURN");
      }
      break;
    }
  }

  return violations;
}
