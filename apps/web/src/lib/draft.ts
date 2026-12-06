/** 下書き（本文・添付 ID）のスレッド別保持（sessionStorage。CONTRACT §3.8） */

import type { Concurrency, ModelPreference } from "@hub/contracts";
import { CONCURRENCY_VALUES, MODEL_PREFERENCES } from "@hub/contracts";

export interface StoredDraft {
  text: string;
  attachmentIds: string[];
  concurrency: Concurrency | null;
  modelPreference: ModelPreference;
}

export const EMPTY_DRAFT: StoredDraft = {
  text: "",
  attachmentIds: [],
  concurrency: null,
  modelPreference: "assign",
};

/** スレッド未選択（新しいスレッド）の下書きキー */
export const NEW_THREAD_KEY = "_new";

export function draftKey(threadId: string | null): string {
  return `hub.draft.${threadId ?? NEW_THREAD_KEY}`;
}

/** 保存値を安全に読み戻す（壊れていれば空の下書き） */
export function parseDraft(raw: string | null): StoredDraft {
  if (!raw) return { ...EMPTY_DRAFT };
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null) return { ...EMPTY_DRAFT };
    const o = v as Record<string, unknown>;
    const text = typeof o.text === "string" ? o.text : "";
    const attachmentIds = Array.isArray(o.attachmentIds)
      ? o.attachmentIds.filter((x): x is string => typeof x === "string")
      : [];
    const concurrency = (CONCURRENCY_VALUES as readonly unknown[]).includes(o.concurrency)
      ? (o.concurrency as Concurrency)
      : null;
    const modelPreference = (MODEL_PREFERENCES as readonly unknown[]).includes(o.modelPreference)
      ? (o.modelPreference as ModelPreference)
      : "assign";
    return { text, attachmentIds, concurrency, modelPreference };
  } catch {
    return { ...EMPTY_DRAFT };
  }
}

export function loadDraft(threadId: string | null): StoredDraft {
  try {
    return parseDraft(sessionStorage.getItem(draftKey(threadId)));
  } catch {
    return { ...EMPTY_DRAFT };
  }
}

export function saveDraft(threadId: string | null, draft: StoredDraft): void {
  try {
    const empty =
      draft.text === "" &&
      draft.attachmentIds.length === 0 &&
      draft.concurrency === null &&
      draft.modelPreference === "assign";
    if (empty) sessionStorage.removeItem(draftKey(threadId));
    else sessionStorage.setItem(draftKey(threadId), JSON.stringify(draft));
  } catch {
    /* プライベートウィンドウ等で保存できなくても動作は続ける */
  }
}

export function clearDraft(threadId: string | null): void {
  try {
    sessionStorage.removeItem(draftKey(threadId));
  } catch {
    /* noop */
  }
}
