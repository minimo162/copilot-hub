import { z } from "zod";
import {
  CANONICAL_FILES,
  CONCURRENCY,
  MAX_MEMORY_PROPOSALS,
  MAX_TASKS,
  MODEL_KEYS,
  type Concurrency,
} from "./constants";

/** タスク ID 形式（`T1`〜`T99`、CONTRACT §3.2） */
export const taskIdSchema = z.string().regex(/^T[1-9][0-9]?$/);

/** モデルキー検証スキーマ（CONTRACT §2・§3.2） */
export const modelKeySchema = z.enum(MODEL_KEYS);

/** 正本ファイル名検証スキーマ（CONTRACT §8.1・§8.2） */
export const canonicalFileSchema = z.enum(CANONICAL_FILES);

/** ワーカー並列数（2〜4 の整数）検証スキーマ（CONTRACT §3.2・§5・§7） */
export const concurrencySchema: z.ZodType<Concurrency> = z.union([
  z.literal(2),
  z.literal(3),
  z.literal(4),
]);

const singleLine = (min: number, max: number) =>
  z.string().trim().min(min).max(max).regex(/^[^\r\n]+$/);

const memoryProposalBase = {
  target: canonicalFileSchema,
  category: singleLine(1, 12),
  line: singleLine(1, 300),
  reason: z.string().trim().max(500).default(""),
};

/** 記憶提案 1 件の検証スキーマ（add / update 判別、CONTRACT §8.2） */
export const memoryProposalItem = z.discriminatedUnion("op", [
  z.strictObject({
    ...memoryProposalBase,
    op: z.literal("add"),
  }),
  z.strictObject({
    ...memoryProposalBase,
    op: z.literal("update"),
    match: singleLine(1, 300),
  }),
]);

/** 記憶提案 1 件の型（CONTRACT §8.2） */
export type MemoryProposalItem = z.infer<typeof memoryProposalItem>;

/** 記憶提案配列（最大 8 件）の検証スキーマ（CONTRACT §8.2） */
export const memoryProposalsSchema = z
  .array(memoryProposalItem)
  .max(MAX_MEMORY_PROPOSALS);

/** 計画・再委譲に含まれるワーカータスク定義の検証スキーマ（CONTRACT §3.2） */
export const planTaskSchema = z.strictObject({
  id: taskIdSchema,
  title: z.string().trim().min(1).max(80),
  model: modelKeySchema,
  prompt: z.string().trim().min(1).max(12000),
  attachments: z.array(z.string().min(1).max(255)).default([]),
  dependsOn: z.array(taskIdSchema).default([]),
});

/** 計画・再委譲のワーカータスク型（CONTRACT §3.2） */
export type PlanTask = z.infer<typeof planTaskSchema>;

/** タスク依存グラフ検証のエラー種別（CONTRACT §3.2） */
export type PlanIssueCode =
  | "INVALID_TASK_COUNT"
  | "INVALID_CONCURRENCY"
  | "INVALID_TASK_ID"
  | "DUPLICATE_TASK_ID"
  | "SELF_DEPENDENCY"
  | "UNKNOWN_DEPENDENCY"
  | "CYCLIC_DEPENDENCY";

/** 計画・タスクグラフ検証のエラー詳細（CONTRACT §3.2） */
export interface PlanIssue {
  code: PlanIssueCode;
  message: string;
  taskId?: string;
}

/** タスク配列の ID 形式・一意性・依存先存在・自己参照・循環依存を検証する純関数（CONTRACT §3.2） */
export function validateTaskGraph(tasks: readonly PlanTask[]): PlanIssue[] {
  const issues: PlanIssue[] = [];
  if (tasks.length < 1 || tasks.length > MAX_TASKS) {
    issues.push({
      code: "INVALID_TASK_COUNT",
      message: `tasks must contain 1..${MAX_TASKS} items (got ${tasks.length})`,
    });
  }

  const seen = new Set<string>();
  const taskMap = new Map<string, PlanTask>();
  for (const task of tasks) {
    if (!/^T[1-9][0-9]?$/.test(task.id)) {
      issues.push({
        code: "INVALID_TASK_ID",
        message: `invalid task id: ${task.id}`,
        taskId: task.id,
      });
    }
    if (seen.has(task.id)) {
      issues.push({
        code: "DUPLICATE_TASK_ID",
        message: `duplicate task id: ${task.id}`,
        taskId: task.id,
      });
    } else {
      seen.add(task.id);
      taskMap.set(task.id, task);
    }
  }

  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (dep === task.id) {
        issues.push({
          code: "SELF_DEPENDENCY",
          message: `task ${task.id} cannot depend on itself`,
          taskId: task.id,
        });
      } else if (!taskMap.has(dep)) {
        issues.push({
          code: "UNKNOWN_DEPENDENCY",
          message: `task ${task.id} depends on unknown task ${dep}`,
          taskId: task.id,
        });
      }
    }
  }

  // 3-color DFS cycle detection: 0 = unvisited, 1 = visiting, 2 = visited
  const state = new Map<string, 0 | 1 | 2>();
  const reportedCycles = new Set<string>();
  const dfs = (id: string, trail: string[]) => {
    state.set(id, 1);
    const task = taskMap.get(id);
    if (task) {
      for (const dep of task.dependsOn) {
        if (dep === id || !taskMap.has(dep)) continue;
        const depState = state.get(dep) ?? 0;
        if (depState === 1) {
          const cycleStart = trail.indexOf(dep);
          const cyclePath = [...trail.slice(cycleStart), dep].join(" -> ");
          if (!reportedCycles.has(cyclePath)) {
            reportedCycles.add(cyclePath);
            issues.push({
              code: "CYCLIC_DEPENDENCY",
              message: `cyclic dependency detected: ${cyclePath}`,
              taskId: id,
            });
          }
        } else if (depState === 0) {
          dfs(dep, [...trail, dep]);
        }
      }
    }
    state.set(id, 2);
  };

  for (const id of taskMap.keys()) {
    if ((state.get(id) ?? 0) === 0) {
      dfs(id, [id]);
    }
  }

  return issues;
}

const attachTaskGraphRefinement = (
  tasks: readonly PlanTask[],
  ctx: z.RefinementCtx,
) => {
  for (const issue of validateTaskGraph(tasks)) {
    ctx.addIssue({
      code: "custom",
      message: issue.message,
      path: ["tasks"],
    });
  }
};

/** 計画 JSON（direct モード）の検証スキーマ（CONTRACT §3.2） */
export const directPlanEnvelope = z.strictObject({
  hub: z.literal(1),
  run: z.string().min(1),
  mode: z.literal("direct"),
  memory_proposals: memoryProposalsSchema.default([]),
});

/** 計画 JSON（delegate モード）の検証スキーマ（CONTRACT §3.2） */
export const delegatePlanEnvelope = z
  .strictObject({
    hub: z.literal(1),
    run: z.string().min(1),
    mode: z.literal("delegate"),
    concurrency: concurrencySchema.default(CONCURRENCY.default),
    tasks: z.array(planTaskSchema).min(1).max(MAX_TASKS),
  })
  .superRefine((data, ctx) => attachTaskGraphRefinement(data.tasks, ctx));

/** オーケストレーター turn1 計画 JSON の判別スキーマ（CONTRACT §3.2） */
export const planEnvelope = z.discriminatedUnion("mode", [
  directPlanEnvelope,
  delegatePlanEnvelope,
]);

/** 計画 JSON（direct モード）の型（CONTRACT §3.2） */
export type DirectPlanEnvelope = z.infer<typeof directPlanEnvelope>;

/** 計画 JSON（delegate モード）の型（CONTRACT §3.2） */
export type DelegatePlanEnvelope = z.infer<typeof delegatePlanEnvelope>;

/** オーケストレーター turn1 計画 JSON の型（CONTRACT §3.2） */
export type PlanEnvelope = z.infer<typeof planEnvelope>;

/** 統合 JSON（final アクション）の検証スキーマ（CONTRACT §3.2） */
export const finalIntegrateEnvelope = z.strictObject({
  hub: z.literal(1),
  run: z.string().min(1),
  action: z.literal("final"),
  memory_proposals: memoryProposalsSchema.default([]),
});

/** 統合 JSON（redelegate アクション）の検証スキーマ（CONTRACT §3.2） */
export const redelegateIntegrateEnvelope = z
  .strictObject({
    hub: z.literal(1),
    run: z.string().min(1),
    action: z.literal("redelegate"),
    concurrency: concurrencySchema.optional(),
    tasks: z.array(planTaskSchema).min(1).max(MAX_TASKS),
  })
  .superRefine((data, ctx) => attachTaskGraphRefinement(data.tasks, ctx));

/** オーケストレーター turn2 以降統合 JSON の判別スキーマ（CONTRACT §3.2） */
export const integrateEnvelope = z.discriminatedUnion("action", [
  finalIntegrateEnvelope,
  redelegateIntegrateEnvelope,
]);

/** 統合 JSON（final アクション）の型（CONTRACT §3.2） */
export type FinalIntegrateEnvelope = z.infer<typeof finalIntegrateEnvelope>;

/** 統合 JSON（redelegate アクション）の型（CONTRACT §3.2） */
export type RedelegateIntegrateEnvelope = z.infer<
  typeof redelegateIntegrateEnvelope
>;

/** オーケストレーター turn2 以降統合 JSON の型（CONTRACT §3.2） */
export type IntegrateEnvelope = z.infer<typeof integrateEnvelope>;

/** 未知添付ファイル除去の記録（CONTRACT §3.2） */
export interface DroppedAttachment {
  taskId: string;
  name: string;
}

/** `validatePlan` の戻り値型（CONTRACT §3.2） */
export type PlanValidationResult =
  | {
      ok: true;
      plan: PlanEnvelope;
      droppedAttachments: DroppedAttachment[];
    }
  | {
      ok: false;
      issues: PlanIssue[];
    };

/** タスク配列から run 未所属の添付ファイル名を除去して返す純関数（CONTRACT §3.2） */
export function sanitizeTaskAttachments(
  tasks: readonly PlanTask[],
  attachmentNames: readonly string[],
): { tasks: PlanTask[]; droppedAttachments: DroppedAttachment[] } {
  const allowed = new Set(attachmentNames);
  const droppedAttachments: DroppedAttachment[] = [];
  const sanitized = tasks.map((task) => {
    const kept: string[] = [];
    for (const name of task.attachments) {
      if (allowed.has(name)) {
        kept.push(name);
      } else {
        droppedAttachments.push({ taskId: task.id, name });
      }
    }
    return { ...task, attachments: kept };
  });
  return { tasks: sanitized, droppedAttachments };
}

/** 計画 JSON の依存グラフ検証と添付ファイル名サニタイズを行う純関数（CONTRACT §3.2） */
export function validatePlan(
  envelope: PlanEnvelope,
  attachmentNames: readonly string[] = [],
): PlanValidationResult {
  if (envelope.mode === "direct") {
    return { ok: true, plan: envelope, droppedAttachments: [] };
  }

  const issues: PlanIssue[] = [];
  if (
    !Number.isInteger(envelope.concurrency) ||
    envelope.concurrency < CONCURRENCY.min ||
    envelope.concurrency > CONCURRENCY.max
  ) {
    issues.push({
      code: "INVALID_CONCURRENCY",
      message: `concurrency must be an integer between ${CONCURRENCY.min} and ${CONCURRENCY.max}`,
    });
  }
  issues.push(...validateTaskGraph(envelope.tasks));
  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const { tasks, droppedAttachments } = sanitizeTaskAttachments(
    envelope.tasks,
    attachmentNames,
  );
  return {
    ok: true,
    plan: { ...envelope, tasks },
    droppedAttachments,
  };
}
