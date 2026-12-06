import { z } from "zod";
import {
  ACCOUNT_KINDS,
  ALLOWED_COPILOT_HOSTS,
  ATTACH_LIMITS,
  CONCURRENCY,
  MODEL_PREFERENCES,
} from "./constants";
import { canonicalFileSchema, concurrencySchema } from "./plan";

/** 依頼本文の検証スキーマ（空文字不可・最大 64,000 字、CONTRACT §4・§5） */
export const textBody = z.string().trim().min(1).max(64000);

/** SHA-256 16進文字列の検証スキーマ（CONTRACT §4・§5） */
export const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

/** 楽観ロック用バージョン番号の検証スキーマ（CONTRACT §5） */
export const version = z.number().int().positive();

/** 窓口 run 作成時のモデル指定検証スキーマ（CONTRACT §3.2・§5） */
export const modelPreferenceSchema = z.enum(MODEL_PREFERENCES);

/** `POST /session` リクエストの検証スキーマ（CONTRACT §5） */
export const sessionExchange = z.strictObject({
  token: z.string().min(1),
});

/** `POST /threads` リクエストの検証スキーマ（CONTRACT §5） */
export const newThread = z.strictObject({
  title: z.string().trim().min(1).max(120).optional(),
});

/** `POST /threads/:id/runs` リクエストの検証スキーマ（CONTRACT §5） */
export const newRun = z.strictObject({
  clientRequestId: z.string().min(1).max(128),
  text: textBody,
  concurrency: concurrencySchema.optional(),
  modelPreference: modelPreferenceSchema.default("assign"),
  attachmentIds: z
    .array(z.string().min(1).max(128))
    .max(ATTACH_LIMITS.maxFiles)
    .default([]),
});

/** `POST /threads/:id/runs` リクエストの型（CONTRACT §5） */
export type NewRunInput = z.infer<typeof newRun>;

/** `POST /runs/:id/cancel` リクエストの検証スキーマ（CONTRACT §5） */
export const runCancel = z.strictObject({
  version,
});

/** `POST /runs/:id/cancel` リクエストの型（CONTRACT §5） */
export type RunCancelInput = z.infer<typeof runCancel>;

/** ターン／run へのユーザー判断種別の検証スキーマ（CONTRACT §5） */
export const turnDecisionKind = z.enum([
  "retry",
  "without_attachments",
  "abandon",
  "integrate_partial",
]);

/** ターン／run へのユーザー判断種別型（CONTRACT §5） */
export type TurnDecisionKind = z.infer<typeof turnDecisionKind>;

/** `POST /runs/:id/turns/:turnId/decision` リクエストの検証スキーマ（CONTRACT §5） */
export const turnDecision = z.strictObject({
  version,
  decision: turnDecisionKind,
});

/** `POST /runs/:id/turns/:turnId/decision` リクエストの型（CONTRACT §5） */
export type TurnDecisionInput = z.infer<typeof turnDecision>;

/** `POST /runs/:id/turns/:turnId/manual-response` リクエストの検証スキーマ（CONTRACT §3.7・§5） */
export const manualResponse = z.strictObject({
  version,
  text: z.string().min(1).max(256000),
});

/** `POST /runs/:id/turns/:turnId/manual-response` リクエストの型（CONTRACT §3.7・§5） */
export type ManualResponseInput = z.infer<typeof manualResponse>;

/** `POST /memory/proposals` 手動編集案リクエストの検証スキーマ（CONTRACT §5） */
export const manualProposal = z.strictObject({
  target: canonicalFileSchema,
  baseHash: sha256Hex,
  proposedText: z.string().max(128000),
});

/** `POST /memory/proposals` 手動編集案リクエストの型（CONTRACT §5） */
export type ManualProposalInput = z.infer<typeof manualProposal>;

/** `POST /memory/proposals/:id/decision` の修正行 1 件スキーマ（CONTRACT §5・§8.2） */
export const memoryDecisionItem = z.strictObject({
  index: z.number().int().nonnegative(),
  line: z.string().trim().min(1).max(300).regex(/^[^\r\n]+$/),
  op: z.enum(["add", "update"]).optional(),
  removed: z.boolean().optional(),
});

/** `POST /memory/proposals/:id/decision` リクエストの検証スキーマ（CONTRACT §5・§8.3） */
export const memoryDecision = z.strictObject({
  decision: z.enum(["approve", "reject"]),
  expectedHash: z.string().min(1),
  items: z.array(memoryDecisionItem).optional(),
});

/** `POST /memory/proposals/:id/decision` リクエストの型（CONTRACT §5・§8.3） */
export type MemoryDecisionInput = z.infer<typeof memoryDecision>;

/** `POST /sync/conflicts/:id/resolve` リクエストの検証スキーマ（CONTRACT §5） */
export const conflictResolve = z.strictObject({
  choice: z.enum(["local", "remote"]),
  expectedHash: z.string().min(1),
  etag: z.string(),
});

/** `POST /sync/conflicts/:id/resolve` リクエストの型（CONTRACT §5） */
export type ConflictResolveInput = z.infer<typeof conflictResolve>;

const siteUrlSchema = z
  .string()
  .url()
  .regex(/^https:\/\/[^?#@]+$/)
  .or(z.literal(""));

const librarySchema = z.string().regex(/^[\p{L}\p{N} _-]+$/u);

const baseFolderSchema = z
  .string()
  .max(400)
  .refine(
    (path) =>
      path === "" ||
      path
        .split("/")
        .every(
          (part) =>
            part.length > 0 &&
            part.length <= 255 &&
            part === part.trim() &&
            !part.endsWith(".") &&
            !/["*:<>?\\|%]/.test(part) &&
            ![...part].some((ch) => ch.charCodeAt(0) <= 0x1f) &&
            part !== "." &&
            part !== "..",
        ),
  );

const copilotUrlSchema = z
  .string()
  .url()
  .refine((s) => {
    const u = new URL(s);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      (ALLOWED_COPILOT_HOSTS as readonly string[]).includes(u.hostname)
    );
  });

const cdpPortSchema = z.number().int().min(1024).max(65535);

/** ユーザー設定の検証スキーマ（旧保存値の欠損キーを既定値補完、CONTRACT §7） */
export const settingsSchema = z.object({
  automation: z.boolean().default(false),
  accountKind: z.enum(ACCOUNT_KINDS).default("work"),
  account: z.string().max(256).default(""),
  copilotUrl: copilotUrlSchema.default("https://m365.cloud.microsoft/chat"),
  cdpPort: cdpPortSchema.default(9222),
  defaultConcurrency: concurrencySchema.default(CONCURRENCY.default),
  site: siteUrlSchema.default(""),
  library: librarySchema.default("Shared Documents"),
  baseFolder: baseFolderSchema.default(""),
});

/** ユーザー設定の型（CONTRACT §7） */
export type Settings = z.infer<typeof settingsSchema>;

/** `PATCH /settings` 部分更新リクエストの厳密検証スキーマ（CONTRACT §5・§7） */
export const settingsPatchSchema = z.strictObject({
  automation: z.boolean().optional(),
  accountKind: z.enum(ACCOUNT_KINDS).optional(),
  account: z.string().max(256).optional(),
  copilotUrl: copilotUrlSchema.optional(),
  cdpPort: cdpPortSchema.optional(),
  defaultConcurrency: concurrencySchema.optional(),
  site: siteUrlSchema.optional(),
  library: librarySchema.optional(),
  baseFolder: baseFolderSchema.optional(),
});

/** `PATCH /settings` 部分更新リクエストの型（CONTRACT §5・§7） */
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;
