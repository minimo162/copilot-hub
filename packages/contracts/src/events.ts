import { z } from "zod";
import {
  DRIVER_STATES,
  MEMORY_PROPOSAL_STATUSES,
  MODEL_KEYS,
  MODEL_PREFERENCES,
  NOTE_CODES,
  RUN_PHASES,
  RUN_STATUSES,
  SYNC_MODES,
  SYNC_STATUS_VALUES,
  TURN_STATUSES,
  TURN_STEPS,
} from "./constants";
import { concurrencySchema } from "./plan";
import type {
  MemoryRef,
  RunNote,
  RunView,
  TaskView,
  TurnView,
} from "./types";

/** `RunNote` 検証スキーマ（CONTRACT §3.5・§6） */
export const runNoteSchema = z.strictObject({
  code: z.enum(NOTE_CODES),
  text: z.string(),
  at: z.number(),
}) satisfies z.ZodType<RunNote>;

/** `MemoryRef` 検証スキーマ（CONTRACT §6・§8.4） */
export const memoryRefSchema = z.strictObject({
  name: z.string(),
  hash: z.string(),
  lines: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  truncated: z.boolean(),
}) satisfies z.ZodType<MemoryRef>;

/** `TurnView` 検証スキーマ（CONTRACT §3.5・§6） */
export const turnViewSchema = z.strictObject({
  turnId: z.string(),
  kind: z.enum(["plan", "integrate", "worker"]),
  round: z.number().int().nonnegative(),
  status: z.enum(TURN_STATUSES),
  step: z.enum(TURN_STEPS).nullable(),
  model: z.enum(MODEL_KEYS),
  modelUsed: z.enum(MODEL_KEYS).nullable(),
  attempt: z.number().int().nonnegative(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  progress: z.string(),
  reason: z.string(),
  notes: z.array(runNoteSchema),
}) satisfies z.ZodType<TurnView>;

/** `TaskView` 検証スキーマ（CONTRACT §3.5・§6） */
export const taskViewSchema = z.strictObject({
  id: z.string(),
  worker: z.string(),
  title: z.string(),
  model: z.enum(MODEL_KEYS),
  modelUsed: z.enum(MODEL_KEYS).nullable(),
  status: z.enum(TURN_STATUSES),
  step: z.enum(TURN_STEPS).nullable(),
  attempt: z.number().int().nonnegative(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  progress: z.string(),
  notes: z.array(runNoteSchema),
  attachments: z.array(z.string()),
  dependsOn: z.array(z.string()),
  reason: z.string(),
  round: z.number().int().positive().optional(),
  windowOpened: z.boolean().optional(),
}) satisfies z.ZodType<TaskView>;

/** `RunView` 検証スキーマ（プロンプト・出力全文を除外した厳格形状、CONTRACT §3.5・§6） */
export const runViewSchema = z.strictObject({
  id: z.string(),
  threadId: z.string(),
  clientRequestId: z.string(),
  text: z.string(),
  status: z.enum(RUN_STATUSES),
  phase: z.enum(RUN_PHASES),
  mode: z.enum(["direct", "delegate"]).nullable(),
  round: z.number().int().nonnegative(),
  version: z.number().int().nonnegative(),
  concurrency: concurrencySchema,
  modelPreference: z.enum(MODEL_PREFERENCES),
  planRepaired: z.boolean(),
  degraded: z.literal("single_worker").nullable(),
  reason: z.string(),
  attachments: z.array(
    z.strictObject({ name: z.string(), size: z.number().int().nonnegative() }),
  ),
  turns: z.array(turnViewSchema),
  tasks: z.array(taskViewSchema),
  notes: z.array(runNoteSchema),
  memory: z.array(memoryRefSchema),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
}) satisfies z.ZodType<RunView>;

/** SSE イベント名一覧（CONTRACT §6） */
export const events = [
  "thread.updated",
  "run.snapshot",
  "message.snapshot",
  "attachment.updated",
  "memory.proposal",
  "memory.changed",
  "sync.status",
  "cdp.status",
  "settings.changed",
] as const;

/** SSE イベント名型（CONTRACT §6） */
export type EventName = (typeof events)[number];

const eventBody = z.looseObject({ v: z.literal(1) });

/** SSE イベント別のペイロード検証スキーマ辞書（全て `{v:1, ...}`、CONTRACT §6） */
export const eventSchemas = {
  "thread.updated": eventBody.extend({
    threadId: z.string(),
    deleted: z.boolean().optional(),
  }),
  "run.snapshot": eventBody.extend({
    threadId: z.string(),
    runId: z.string(),
    run: runViewSchema,
  }),
  "message.snapshot": eventBody.extend({
    threadId: z.string(),
    runId: z.string(),
    messageId: z.string(),
    revision: z.number().int().positive(),
    role: z.enum(["user", "assistant"]),
    label: z.string(),
    text: z.string(),
  }),
  "attachment.updated": eventBody.extend({
    threadId: z.string(),
    id: z.string(),
    removed: z.boolean().optional(),
  }),
  "memory.proposal": eventBody.extend({
    id: z.string(),
    status: z.enum(MEMORY_PROPOSAL_STATUSES),
  }),
  "memory.changed": eventBody.extend({
    name: z.string(),
  }),
  "sync.status": eventBody.extend({
    mode: z.enum(SYNC_MODES).optional(),
    status: z.enum(SYNC_STATUS_VALUES).optional(),
    last: z.number().optional(),
    reason: z.string().optional(),
    next: z.number().optional(),
    conflicts: z.number().int().nonnegative().optional(),
    pending: z.number().int().nonnegative().optional(),
  }),
  "cdp.status": eventBody.extend({
    state: z.enum(DRIVER_STATES),
  }),
  "settings.changed": eventBody,
} satisfies Record<EventName, z.ZodType>;

/** SSE イベント名ごとのペイロード型マップ（CONTRACT §6） */
export type EventPayloadMap = {
  [K in EventName]: z.infer<(typeof eventSchemas)[K]>;
};

/** 指定した SSE イベントのペイロード型（CONTRACT §6） */
export type EventPayload<K extends EventName = EventName> = EventPayloadMap[K];
