import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ModelKey } from "@hub/contracts";

const strArr = z.array(z.string().min(1)).default([]);

const patternsSchema = z
  .object({
    uploadDone: z
      .string()
      .default("完了しました|upload(ed)?\\s*(complete|finished)"),
    uploadFail: z.string().default("失敗|エラー|failed|error"),
    attachFailToast: z
      .string()
      .default(
        "失敗|エラー|できません|上限|大きすぎ|非対応|サポートされ|制限|拒否|failed|error|too\\s*large|exceed|unsupported|cannot\\s*(upload|attach)|unable\\s*to\\s*(upload|attach)|rejected|denied",
      ),
    limit: z
      .string()
      .default(
        "(上限に達し|制限に達し|利用の上限|使用量の上限|reached (your|the) (daily |usage )?limit|limit reached)",
      ),
    busy: z
      .string()
      .default(
        "(too many requests|混み合って|混雑して|high demand|at capacity|try again later)",
      ),
    modelBanner: z
      .string()
      .default(
        "(今週の.{0,60}?アクセスを使用しました|アクセスを使い切りました|(?:再び|再度|もう一度)利用(?:可能になり|できるように?なり)ます|現在、?\\s*(?:Auto|自動)\\s*を使用しています|(?:週|週間|週次)の(?:利用)?(?:上限|制限)|used (?:up )?(?:all (?:of )?)?your .{0,60}?access|available again (?:on|in|at)|weekly\\s+.{0,40}?(?:limit|cap|quota)|now using (?:Auto|automatic)|switched (?:you )?to (?:Auto|automatic))",
      ),
    copilotError: z
      .string()
      .default(
        "(問題が発生しました|問題が発生|エラーが発生しました|エラーが発生|もう一度お試しください|もう一度お試し|Something went wrong|could(?: not|n.t) process|unable to process|an error occurred)",
      ),
    progress: z
      .string()
      .default(
        "コーディングと実行|コードを実行|\\d+\\s*[ms秒分]\\s*間の推論|間の推論|推論しています|分析(?:中|しています)?|Coding and executing|Reasoned for|Reasoning|Thinking|Analy[sz]ing",
      ),
  })
  .default({
    uploadDone: "完了しました|upload(ed)?\\s*(complete|finished)",
    uploadFail: "失敗|エラー|failed|error",
    attachFailToast:
      "失敗|エラー|できません|上限|大きすぎ|非対応|サポートされ|制限|拒否|failed|error|too\\s*large|exceed|unsupported|cannot\\s*(upload|attach)|unable\\s*to\\s*(upload|attach)|rejected|denied",
    limit:
      "(上限に達し|制限に達し|利用の上限|使用量の上限|reached (your|the) (daily |usage )?limit|limit reached)",
    busy: "(too many requests|混み合って|混雑して|high demand|at capacity|try again later)",
    modelBanner:
      "(今週の.{0,60}?アクセスを使用しました|アクセスを使い切りました|(?:再び|再度|もう一度)利用(?:可能になり|できるように?なり)ます|現在、?\\s*(?:Auto|自動)\\s*を使用しています|(?:週|週間|週次)の(?:利用)?(?:上限|制限)|used (?:up )?(?:all (?:of )?)?your .{0,60}?access|available again (?:on|in|at)|weekly\\s+.{0,40}?(?:limit|cap|quota)|now using (?:Auto|automatic)|switched (?:you )?to (?:Auto|automatic))",
    copilotError:
      "(問題が発生しました|問題が発生|エラーが発生しました|エラーが発生|もう一度お試しください|もう一度お試し|Something went wrong|could(?: not|n.t) process|unable to process|an error occurred)",
    progress:
      "コーディングと実行|コードを実行|\\d+\\s*[ms秒分]\\s*間の推論|間の推論|推論しています|分析(?:中|しています)?|Coding and executing|Reasoned for|Reasoning|Thinking|Analy[sz]ing",
  });

export const selectorsConfigSchema = z.object({
  version: z.number().int().positive().default(4),
  language: z.string().default("ja"),
  verifiedAt: z.string().nullable().default(null),
  minSendIntervalMs: z.number().int().nonnegative().default(3000),
  pollIntervalMs: z.number().int().min(100).default(2000),
  newChatPathRegex: z.string().default("^/(home|chat)/?$"),
  input: strArr.default([
    "#m365-chat-editor-target-element",
    '[data-lexical-editor="true"][contenteditable]',
    '[role="combobox"][contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
    '[role="textbox"][contenteditable]',
    "textarea",
  ]),
  send: strArr.default([
    "button.fai-SendButton:not(:has(.fai-SendButton__stopBackground))",
    'button[type="submit"][aria-label="Send"]',
    'button[title="送信"]',
    'button[aria-label="送信"]',
    'button[data-testid="send-button"]',
  ]),
  stop: strArr.default([
    "button:has(.fai-SendButton__stopBackground)",
    'button[data-testid="stopGeneratingButton"]',
    'button[data-testid="stop-button"]',
    'button[aria-label*="Stop generating" i]',
    'button[aria-label="生成を停止"]',
    'button[aria-label="生成を停止する"]',
    'button[aria-label="応答を停止"]',
  ]),
  answer: strArr.default([
    '[data-testid="markdown-reply"]',
    '[data-content="ai-message"]',
    '[class*="ai-message" i]',
    '[role="article"][data-author="assistant"]',
    '[role="article"][aria-label*="Copilot" i]',
    '[data-message-author-role="assistant"] [data-content-element]',
    '[data-testid="response-content"]',
    ".fai-Response",
    '[data-message-author-role="assistant"]',
  ]),
  user: strArr.default([
    '[data-content="user-message"]',
    '[data-testid="user-message"]',
    '[data-message-author-role="user"]',
    '[data-testid*="user-message" i]',
    '[data-testid*="usermessage" i]',
    '[data-testid*="user-query" i]',
    '[data-testid*="user-turn" i]',
    '[class*="ChatMyMessage"]:not([class*="ChatMyMessage__"])',
    '[class*="fai-MyMessage"]:not([class*="MyMessage__"])',
    '[class*="UserMessage" i]:not([class*="UserMessage__" i])',
    '[data-author="user"]',
    ".fai-UserMessage",
  ]),
  newChat: strArr.default([
    'a.fai-CopilotNavItem[href="/chat"]',
    'a[aria-label="New chat"]',
    'button[aria-label="New chat"]',
    'button[aria-label="新しいチャット"]',
    'a[aria-label="新しいチャット"]',
    'button[aria-label="新規"]',
  ]),
  mode: strArr.default([
    '[role="tab"][aria-selected="true"][aria-label="職場"]',
    '[role="tab"][aria-selected="true"][aria-label="Work"]',
    'button[aria-pressed="true"][aria-label="職場"]',
    'button[aria-pressed="true"][aria-label="Work"]',
    '[aria-selected="true"][data-mode="work"]',
    'button[role="switch"][aria-checked="true"][aria-label="Work IQ"]',
  ]),
  account: strArr.default([
    '#mectrl_main_trigger[aria-label*="@"]',
    'button[title*="@"][aria-haspopup="menu"]',
    "[data-account-email]",
    'button[aria-label*="@"]',
  ]),
  accountPersonal: strArr.default([
    '[aria-label$="個人用アカウント"]',
    '[aria-label*="個人用アカウント"]',
    '[aria-label$="Personal account" i]',
    '[aria-label*="Personal account" i]',
  ]),
  conversation: strArr.default(["[data-conversation-id]"]),
  errorBanner: strArr.default([
    '[role="alert"][data-testid*="error" i]',
    '[data-testid="error-banner"]',
  ]),
  throttled: strArr.default([
    '[role="alert"][data-testid*="limit" i]',
    '[data-testid="throttled"]',
  ]),
  notice: strArr.default([
    '[role="alert"]',
    '[role="status"]',
    ".fui-MessageBar",
    '[class*="MessageBar"]',
    '[class*="ChatInput__banner"]',
    '[data-testid="above-input"]',
    '[aria-live="assertive"]',
    '[aria-live="polite"]',
  ]),
  citation: strArr.default([
    '[data-testid="citation"]',
    'button[aria-label^="引用:"]',
  ]),
  copy: strArr.default([
    'button[aria-label="応答をコピー"]',
    'button[aria-label="Copy response" i]',
    'button[data-testid="copy-response-button"]',
    'button[aria-label="応答のコピー"][data-testid="CopyButtonTestId"]',
    'button[data-testid="CopyButtonTestId"]',
  ]),
  fileInput: strArr.default(["#upload-file-button"]),
  fileInputFallback: strArr.default([
    'input[type="file"][accept*="text/plain"]',
    'input[type="file"][accept*=".txt"]',
    'input[type="file"]:not([accept])',
  ]),
  attachmentList: strArr.default([
    '[focusgroup^="toolbar"][aria-label="添付ファイル"]',
    '[focusgroup^="toolbar"][aria-label*="attach" i]',
    'div[role="toolbar"][aria-label="添付ファイル"]',
    '[role="toolbar"][aria-label*="attach" i]',
    ".fai-AttachmentList",
  ]),
  attachmentItem: strArr.default([
    '[data-overflow-item="true"][aria-label]',
    ".fai-BebopAttachment",
    ".fai-Attachment",
    '[class*="Attachment"][data-overflow-item]',
    ".fx-Attachment",
    '[data-testid="attachment-chip"]',
    '[data-testid*="attachment"][role="listitem"]',
  ]),
  attachmentName: strArr.default([
    '[data-overflow-item="true"][aria-label]',
    ".fai-BebopAttachment__content > span:first-child",
    ".fai-Attachment__content span",
    ".fx-Attachment",
    '[data-testid="attachment-chip"]',
    '[data-testid*="attachment"][role="listitem"]',
  ]),
  modelSwitcher: strArr.default([
    "#gptModeSwitcher",
    'button[aria-label$="モデル セレクター"]',
    'button[aria-label$="Model selector" i]',
  ]),
  patterns: patternsSchema,
});

export type SelectorsConfig = z.infer<typeof selectorsConfigSchema>;

const modelEntrySchema = z.object({
  candidates: z.array(z.string().min(1)).min(1),
});

const personalModelsSchema = z
  .object({
    itemSelector: z
      .string()
      .min(1)
      .default('[role="menuitemradio"][data-testid^="gptSubMenuModelTrigger-"]'),
    autoTestId: z.string().min(1).default("gptSubMenuModelTrigger-Magic"),
    allowedTestIds: z
      .array(z.string().min(1))
      .default([
        "gptSubMenuModelTrigger-Magic",
        "gptSubMenuModelTrigger-Chat",
        "gptSubMenuModelTrigger-Reasoning",
      ]),
  })
  .default({
    itemSelector: '[role="menuitemradio"][data-testid^="gptSubMenuModelTrigger-"]',
    autoTestId: "gptSubMenuModelTrigger-Magic",
    allowedTestIds: [
      "gptSubMenuModelTrigger-Magic",
      "gptSubMenuModelTrigger-Chat",
      "gptSubMenuModelTrigger-Reasoning",
    ],
  });

export const modelsConfigSchema = z.object({
  version: z.number().int().positive().default(2),
  switcherSelectors: z
    .array(z.string().min(1))
    .default([
      "#gptModeSwitcher",
      'button[aria-label$="モデル セレクター"]',
      'button[aria-label$="Model selector" i]',
    ]),
  autoLabelPattern: z
    .string()
    .default("^(自動選択|自動|auto|automatic|既定|default)(\\b|\\s|\\(|（|$)"),
  models: z
    .object({
      opus: modelEntrySchema.default({ candidates: ["claude:opus"] }),
      sonnet: modelEntrySchema.default({ candidates: ["claude:sonnet"] }),
      gpt: modelEntrySchema.default({ candidates: ["gpt:latest"] }),
      auto: modelEntrySchema.default({ candidates: ["auto"] }),
    })
    .default({
      opus: { candidates: ["claude:opus"] },
      sonnet: { candidates: ["claude:sonnet"] },
      gpt: { candidates: ["gpt:latest"] },
      auto: { candidates: ["auto"] },
    }),
  personal: personalModelsSchema,
});

export type ModelsConfig = z.infer<typeof modelsConfigSchema>;

export function defaultSelectorsConfig(): SelectorsConfig {
  return selectorsConfigSchema.parse({});
}

export function defaultModelsConfig(): ModelsConfig {
  return modelsConfigSchema.parse({});
}

export function loadSelectorsConfig(configDir: string): SelectorsConfig {
  const file = join(configDir, "selectors.ja.json");
  if (!existsSync(file)) return defaultSelectorsConfig();
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  return selectorsConfigSchema.parse(raw);
}

export function loadModelsConfig(configDir: string): ModelsConfig {
  const file = join(configDir, "models.json");
  if (!existsSync(file)) return defaultModelsConfig();
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  return modelsConfigSchema.parse(raw);
}

export function getModelSpecs(config: ModelsConfig, key: ModelKey): string[] {
  return config.models[key].candidates;
}
