import { z } from "zod";
export const textBody = z.string().trim().min(1).max(64000);
const key = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const tool = z.discriminatedUnion("name", [
  z.strictObject({
    name: z.literal("teams.post"),
    args: z.strictObject({ channelKey: key, text: textBody }),
  }),
  z.strictObject({
    name: z.literal("outlook.send"),
    args: z.strictObject({
      recipientKey: key,
      subject: z.string().min(1).max(256),
      text: textBody,
    }),
  }),
  z.strictObject({
    name: z.literal("sharepoint.createItem"),
    args: z.strictObject({
      listKey: key,
      title: z.string().min(1).max(256),
      text: textBody,
    }),
  }),
]);
export type Tool = z.infer<typeof tool>;
export const envelope = z.strictObject({
  hub: z.literal(1),
  run: z.string(),
  canonical_proposal: z
    .strictObject({
      target: z.literal("canonical/CONTEXT.md"),
      baseHash: z.string().regex(/^[a-f0-9]{64}$/),
      proposedText: z.string().max(128000),
    })
    .optional(),
  memory_candidates: z
    .array(
      z.strictObject({
        fact: z
          .string()
          .trim()
          .min(1)
          .max(1000)
          .regex(/^[^\r\n]+$/),
      }),
    )
    .max(12),
  tool_calls: z.array(tool).max(5),
});
export const newRun = z.strictObject({
  clientRequestId: z.string().min(1).max(128),
  text: textBody,
  mode: z.enum(["single", "reviewed"]).default("single"),
});
export const proposal = z.strictObject({
  fileId: z.string(),
  baseHash: z.string().length(64),
  proposedText: z.string().max(128000),
});
export const settingsSchema = z.strictObject({
  automation: z.boolean().default(false),
  site: z
    .string()
    .url()
    .regex(/^https:\/\/[^?#@]+$/)
    .or(z.literal(""))
    .default(""),
  account: z.string().max(256).default(""),
  library: z
    .string()
    .regex(/^[\p{L}\p{N} _-]+$/u)
    .default("Shared Documents"),
  baseFolder: z.string().max(400).refine((path) =>
    path === "" || path.split("/").every((part) =>
      part.length > 0 && part.length <= 255 && part === part.trim() &&
      !part.endsWith(".") && !/["*:<>?\\|%\x00-\x1f]/.test(part) && part !== "." && part !== ".."
    )
  ).default(""),
  copilotUrl: z
    .string()
    .url()
    .refine((s) => {
      const u = new URL(s);
      return (
        u.protocol === "https:" &&
        !u.username &&
        !u.password &&
        [
          "m365.cloud.microsoft",
          "copilot.cloud.microsoft",
          "www.microsoft365.com",
        ].includes(u.hostname)
      );
    })
    .default("https://m365.cloud.microsoft/chat"),
  cdpPort: z.number().int().min(1024).max(65535).default(9222),
});
export type Settings = z.infer<typeof settingsSchema>;
export const events = [
  "run.stage",
  "message.snapshot",
  "tool.status",
  "approval.required",
  "memory.diff",
  "sync.status",
  "cdp.status",
  "run.finished",
] as const;
export type EventName = (typeof events)[number];
const eventBody = z.looseObject({ v: z.literal(1) });
export const eventSchemas = {
  "run.stage": eventBody.extend({ threadId: z.string() }),
  "message.snapshot": eventBody.extend({
    threadId: z.string(),
    runId: z.string(),
    messageId: z.string(),
    revision: z.number().int().positive(),
    text: z.string(),
  }),
  "tool.status": eventBody.extend({
    id: z.string(),
    threadId: z.string().optional(),
    status: z.string(),
  }),
  "approval.required": eventBody.extend({
    id: z.string(),
    threadId: z.string(),
    runId: z.string(),
    tool,
    version: z.number().int().positive(),
    expectedHash: z.string(),
  }),
  "memory.diff": eventBody.extend({ id: z.string() }),
  "sync.status": eventBody.extend({ id: z.string() }),
  "cdp.status": eventBody.extend({ state: z.string() }),
  "run.finished": eventBody.extend({
    threadId: z.string(),
    runId: z.string(),
    status: z.string(),
  }),
} satisfies Record<EventName, z.ZodType>;

export const decision = z.enum(["approve", "reject", "revise", "discard"]);
export const version = z.number().int().positive();
export const runControl = z.strictObject({ version, stage: z.string() });
export const manual = runControl.extend({
  text: z.string().min(1).max(256000),
});

export interface Thread {
  id: string;
  title: string;
  created: number;
}
export interface Run {
  id: string;
  threadId: string;
  clientRequestId: string;
  text: string;
  mode: "single" | "reviewed";
  stage: string;
  version: number;
  status: string;
  prompt: string;
  sent: boolean;
  cancel: boolean;
  attempt: number;
  reason: string;
  outputs: Record<string, string>;
  memory: { name: string; hash: string; lines: number; date: string }[];
}
export interface Msg {
  id: string;
  threadId: string;
  runId: string;
  role: "user" | "assistant";
  label: string;
  text: string;
  revision: number;
}
export interface Approval {
  id: string;
  threadId: string;
  runId: string;
  executor: string;
  tool: Tool;
  version: number;
  expectedHash: string;
  status: string;
  expires: number;
  approved: number;
  next: number;
  result: string;
  submitted: boolean;
  remoteId: string;
  recheck?: boolean;
}
export interface FileEntry {
  id: string;
  name: string;
  text: string;
  etag: string;
  dirty: boolean;
  updated: string;
}
export interface Proposal {
  id: string;
  fileId: string;
  base: string;
  proposedText: string;
  expectedHash: string;
  status: string;
  diff: { value: string; added: boolean; removed: boolean; count: number }[];
}
export interface Conflict {
  name?: string;
  remoteDeleted?: boolean;
  localMissing?: boolean;
  id: string;
  fileId: string;
  local: string;
  remote: string;
  etag: string;
  expectedHash: string;
  diff: { value: string; added: boolean; removed: boolean; count: number }[];
}
