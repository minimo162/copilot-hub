/** HTTP API クライアント（`/api/v1`。応答は契約の型で型付け。CONTRACT §5・§12-7） */

import type {
  ConflictResolveInput,
  CreateMemoryProposalResponse,
  CreateRunResponse,
  CreateThreadResponse,
  DeleteAttachmentResponse,
  DeleteThreadResponse,
  HealthResponse,
  ManualProposalInput,
  ManualResponseResult,
  MemoryDecisionInput,
  MemoryFileResponse,
  MemoryListResponse,
  MemoryOverviewResponse,
  MemoryProposalDecisionResponse,
  MemoryProposalsResponse,
  RunCancelResponse,
  SessionResponse,
  SettingsPatch,
  SettingsResponse,
  SyncConflictResolveResponse,
  SyncInitFoldersResponse,
  SyncStatusResponse,
  SyncTriggerResponse,
  ThreadListResponse,
  ThreadSnapshotResponse,
  TurnDecisionKind,
  TurnDecisionResponse,
  TurnPromptResponse,
  UploadAttachmentResponse,
  Concurrency,
  ModelPreference,
  DriverState,
} from "@hub/contracts";

const BASE = "/api/v1";

/** API エラー（共通形式 `{code,message,retryable,requestId,current?}`） */
export class HubApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly current: unknown;
  constructor(status: number, code: string, message: string, retryable: boolean, current: unknown) {
    super(message);
    this.name = "HubApiError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.current = current;
  }
}

let csrf = "";
let onExpired: (() => void) | null = null;

/** 401（セッション切れ）を受けたときの通知先を登録する */
export function setSessionExpiredHandler(fn: (() => void) | null): void {
  onExpired = fn;
}

function readError(status: number, body: unknown): HubApiError {
  if (typeof body === "object" && body !== null) {
    const o = body as Record<string, unknown>;
    return new HubApiError(
      status,
      typeof o.code === "string" ? o.code : `HTTP_${status}`,
      typeof o.message === "string" ? o.message : `HTTP ${status}`,
      o.retryable === true,
      o.current,
    );
  }
  return new HubApiError(status, `HTTP_${status}`, `HTTP ${status}`, false, undefined);
}

interface RequestOptions {
  json?: unknown;
  body?: BodyInit;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...opts.headers };
  if (method !== "GET") headers["X-CSRF-Token"] = csrf;
  let body: BodyInit | undefined = opts.body;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  }
  let res: Response;
  try {
    res = await fetch(BASE + path, { method, credentials: "same-origin", headers, body, signal: opts.signal });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    throw new HubApiError(0, "NETWORK", "サーバーに接続できません", true, undefined);
  }
  let data: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const err = readError(res.status, data);
    if (res.status === 401 && onExpired) onExpired();
    throw err;
  }
  return data as T;
}

const q = encodeURIComponent;

export const api = {
  /** 起動 URL の一度きりトークンをセッションへ交換、または既存セッションの CSRF を取得 */
  async session(token: string | null): Promise<void> {
    const s = token
      ? await request<SessionResponse>("POST", "/session", { json: { token } })
      : await request<SessionResponse>("GET", "/session");
    csrf = s.csrf;
  },
  health: () => request<HealthResponse>("GET", "/health"),

  threads: () => request<ThreadListResponse>("GET", "/threads"),
  createThread: (title?: string) => request<CreateThreadResponse>("POST", "/threads", { json: title ? { title } : {} }),
  thread: (id: string, signal?: AbortSignal) => request<ThreadSnapshotResponse>("GET", `/threads/${q(id)}`, { signal }),
  deleteThread: (id: string) => request<DeleteThreadResponse>("DELETE", `/threads/${q(id)}`),

  /** 添付：本文＝ファイルのバイト列、名前は X-File-Name（encodeURIComponent） */
  upload: (threadId: string, file: Blob, name: string, signal?: AbortSignal) =>
    request<UploadAttachmentResponse>("POST", `/threads/${q(threadId)}/attachments`, {
      body: file,
      headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(name) },
      signal,
    }),
  deleteAttachment: (id: string) => request<DeleteAttachmentResponse>("DELETE", `/attachments/${q(id)}`),

  createRun: (
    threadId: string,
    input: {
      clientRequestId: string;
      text: string;
      concurrency?: Concurrency;
      modelPreference?: ModelPreference;
      attachmentIds?: string[];
    },
  ) => request<CreateRunResponse>("POST", `/threads/${q(threadId)}/runs`, { json: input }),
  cancelRun: (runId: string, version: number) =>
    request<RunCancelResponse>("POST", `/runs/${q(runId)}/cancel`, { json: { version } }),
  prompt: (runId: string, turnId: string) =>
    request<TurnPromptResponse>("GET", `/runs/${q(runId)}/turns/${q(turnId)}/prompt`),
  manualResponse: (runId: string, turnId: string, version: number, text: string) =>
    request<ManualResponseResult>("POST", `/runs/${q(runId)}/turns/${q(turnId)}/manual-response`, {
      json: { version, text },
    }),
  decide: (runId: string, turnId: string, version: number, decision: TurnDecisionKind) =>
    request<TurnDecisionResponse>("POST", `/runs/${q(runId)}/turns/${q(turnId)}/decision`, {
      json: { version, decision },
    }),

  memoryOverview: () => request<MemoryOverviewResponse>("GET", "/memory/overview"),
  memoryFile: (name: string) => request<MemoryFileResponse>("GET", `/memory/file?name=${q(name)}`),
  memoryList: (folder: "inbox" | "archive") => request<MemoryListResponse>("GET", `/memory/list?folder=${folder}`),
  proposals: (status?: "pending" | "approved" | "rejected") =>
    request<MemoryProposalsResponse>("GET", `/memory/proposals${status ? `?status=${status}` : ""}`),
  createProposal: (input: ManualProposalInput) =>
    request<CreateMemoryProposalResponse>("POST", "/memory/proposals", { json: input }),
  decideProposal: (id: string, input: MemoryDecisionInput) =>
    request<MemoryProposalDecisionResponse>("POST", `/memory/proposals/${q(id)}/decision`, { json: input }),

  syncStatus: () => request<SyncStatusResponse>("GET", "/sync/status"),
  syncNow: () => request<SyncTriggerResponse>("POST", "/sync", { json: {} }),
  initFolders: () => request<SyncInitFoldersResponse>("POST", "/sync/init-folders", { json: {} }),
  resolveConflict: (id: string, input: ConflictResolveInput) =>
    request<SyncConflictResolveResponse>("POST", `/sync/conflicts/${q(id)}/resolve`, { json: input }),

  settings: () => request<SettingsResponse>("GET", "/settings"),
  patchSettings: (patch: SettingsPatch) => request<SettingsResponse>("PATCH", "/settings", { json: patch }),

  /** 専用 Edge を起動または再接続（CONTRACT §12-7） */
  connectCdp: () => request<{ state: DriverState; target: string; detail?: string }>("POST", "/cdp/connect", { json: {} }),
};

/** 送信試行ごとに 1 つ作る冪等キー */
export function newClientRequestId(): string {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
