import {
  CONCURRENCY,
  MSG_LABELS,
  settingsSchema,
  type Msg,
  type RunStatus,
} from "@hub/contracts";
import { Fault, type Store } from "./store";

export const SCHEMA_VERSION = 2;

export interface MigrationReport {
  from: number;
  to: number;
  migratedRuns: number;
  removedApprovals: number;
  removedStages: number;
  removedConversations: number;
}

interface SchemaMeta {
  id: string;
  version?: number;
  value?: number;
  migratedAt?: number;
}

const CLOSED_STATUSES = new Set<string>(["done", "cancelled", "failed"]);

function isLegacyRun(raw: Record<string, unknown>): boolean {
  if (raw.mode === "single" || raw.mode === "reviewed") return true;
  if (typeof raw.phase !== "string") return true;
  if (!Array.isArray(raw.turns) || !Array.isArray(raw.tasks)) return true;
  return false;
}

function normalizeLegacyRun(
  raw: Record<string, unknown>,
  now: number,
): Record<string, unknown> {
  const id = typeof raw.id === "string" && raw.id ? raw.id : "";
  if (!id) throw new Fault("MIGRATION_INVALID_RUN", 500);
  const threadId = typeof raw.threadId === "string" ? raw.threadId : "";
  const clientRequestId =
    typeof raw.clientRequestId === "string" && raw.clientRequestId
      ? raw.clientRequestId
      : id;
  const text = typeof raw.text === "string" ? raw.text : "";
  const rawStatus = typeof raw.status === "string" ? raw.status : "";
  const status: RunStatus = CLOSED_STATUSES.has(rawStatus)
    ? (rawStatus as RunStatus)
    : "cancelled";
  const rawVersion =
    typeof raw.version === "number" &&
    Number.isInteger(raw.version) &&
    raw.version > 0
      ? raw.version
      : 1;
  const rawReason = typeof raw.reason === "string" ? raw.reason : "";
  const reason =
    rawReason || (status === "cancelled" && rawStatus !== "cancelled" ? "MIGRATED_TO_V1" : "");
  const createdAt =
    typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
      ? raw.createdAt
      : now;

  return {
    id,
    threadId,
    clientRequestId,
    text,
    status,
    phase: "done",
    mode: null,
    round: 0,
    version: rawVersion,
    concurrency: CONCURRENCY.default,
    modelPreference: "assign",
    planRepaired: false,
    degraded: null,
    reason,
    attachments: [],
    attachmentIds: [],
    turns: [],
    tasks: [],
    notes: [],
    memory: [],
    createdAt,
    startedAt: null,
    finishedAt: now,
    orchestratorConversation: "",
    orchestratorTurnCount: 0,
    effectiveConcurrency: CONCURRENCY.default,
    cancelRequested: false,
    turnsInternal: {},
  };
}

/**
 * DB スキーマ移行（schema 1 → 2、CONTRACT §10）。
 * 起動時に一度だけトランザクション内で実行する。失敗時はロールバックし旧データを破壊しない。
 */
export function migrate(store: Store, now: () => number = Date.now): MigrationReport {
  const meta = store.get<SchemaMeta>("meta", "schema");
  const from = meta?.version ?? meta?.value ?? 1;

  if (from === SCHEMA_VERSION) {
    return {
      from,
      to: SCHEMA_VERSION,
      migratedRuns: 0,
      removedApprovals: 0,
      removedStages: 0,
      removedConversations: 0,
    };
  }
  if (from > SCHEMA_VERSION || from < 1 || !Number.isInteger(from)) {
    throw new Fault("UNSUPPORTED_SCHEMA", 500);
  }

  return store.tx(() => {
    const ts = now();
    let migratedRuns = 0;
    const legacyDone = new Set<string>();
    const legacy = new Set<string>();

    for (const raw of store.all<Record<string, unknown>>("run")) {
      if (isLegacyRun(raw)) {
        const normalized = normalizeLegacyRun(raw, ts) as {
          id: string;
          status: RunStatus;
        };
        store.put("run", normalized);
        legacy.add(normalized.id);
        if (normalized.status === "done") legacyDone.add(normalized.id);
        migratedRuns++;
      }
    }

    // 旧メッセージの label を v1 規約（Msg.label：user／final）へ寄せる。
    // 完了済み旧 run の最後のアシスタント発言（旧 stage 名）を最終回答 `final` とみなす。
    const lastAssistant = new Map<string, Msg>();
    for (const m of store.all<Msg>("message")) {
      if (!legacy.has(m.runId)) continue;
      if (m.role === "user" && m.label !== MSG_LABELS.user) {
        store.put("message", { ...m, label: MSG_LABELS.user });
      } else if (m.role === "assistant") {
        lastAssistant.set(m.runId, m);
      }
    }
    for (const [runId, m] of lastAssistant) {
      if (legacyDone.has(runId) && m.label !== MSG_LABELS.final) {
        store.put("message", { ...m, label: MSG_LABELS.final });
      }
    }

    const removedApprovals = store.delKind("approval");
    const removedStages = store.delKind("stage");
    const removedConversations = store.delKind("conversation");
    store.del("meta", "flowSuccess");

    const savedSettings = store.get<{ id: string; value?: unknown }>(
      "settings",
      "user",
    );
    if (savedSettings) {
      const normalizedSettings = settingsSchema.parse(savedSettings.value ?? {});
      store.put("settings", { id: "user", value: normalizedSettings });
    }

    store.put("meta", {
      id: "schema",
      version: SCHEMA_VERSION,
      migratedAt: ts,
    });

    return {
      from,
      to: SCHEMA_VERSION,
      migratedRuns,
      removedApprovals,
      removedStages,
      removedConversations,
    };
  });
}
