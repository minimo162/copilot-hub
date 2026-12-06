/** スナップショット（GET /threads/:id）と SSE の取り込み規則（純関数。CONTRACT §3.8・§6） */

import type { MemoryProposal, Msg, RunStatus, RunView } from "@hub/contracts";

/** run を version の新しい方で置き換える（古い version では巻き戻さない） */
export function upsertRun(runs: readonly RunView[], run: RunView): RunView[] {
  const i = runs.findIndex((r) => r.id === run.id);
  if (i < 0) return [...runs, run];
  if (runs[i].version > run.version) return runs.slice();
  const next = runs.slice();
  next[i] = run;
  return next;
}

/** メッセージを revision の新しい方で置き換える */
export function upsertMessage(messages: readonly Msg[], m: Msg): Msg[] {
  const i = messages.findIndex((x) => x.id === m.id);
  if (i < 0) return [...messages, m];
  if (messages[i].revision >= m.revision) return messages.slice();
  const next = messages.slice();
  next[i] = m;
  return next;
}

export interface ThreadParts {
  runs: RunView[];
  messages: Msg[];
  proposals: MemoryProposal[];
}

/**
 * 同じスレッドの再読込：遅れて届いたスナップショットが、その間に SSE で届いた新しい状態を巻き戻さない。
 * run は version、メッセージは revision の新しい方を残す。スナップショットに無い run・メッセージ
 * （取得後に SSE で届いたもの）も残す。提案は版を持たないため、スナップショットを正とする。
 */
export function mergeThreadParts(prev: ThreadParts, snap: ThreadParts): ThreadParts {
  let runs = snap.runs.slice();
  for (const r of prev.runs) runs = upsertRun(runs, r);
  let messages = snap.messages.slice();
  for (const m of prev.messages) messages = upsertMessage(messages, m);
  return { runs, messages, proposals: snap.proposals };
}

/** サイドバーの状態印に出す未終了 run の優先順（終了した run は印なし） */
export const THREAD_MARK_PRIORITY: readonly RunStatus[] = ["needs_attention", "waiting_user", "running", "queued"];

/**
 * スレッドの状態印。runs は SSE・スナップショットで知っている run の状態、listed は GET /threads の activeStatus。
 * listed は古いことがあるため、run の状態が変わったら store 側で listed を捨てて一覧を読み直す。
 */
export function threadStatusOf(runs: Record<string, RunStatus> | undefined, listed: RunStatus | null = null): RunStatus | undefined {
  const values = runs ? Object.values(runs) : [];
  if (listed) values.push(listed);
  for (const p of THREAD_MARK_PRIORITY) if (values.includes(p)) return p;
  return undefined;
}

/** 進行中の Promise を共有して、同じ処理を同時に 2 回走らせない */
export function singleFlight<T>(fn: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    if (pending) return pending;
    const p = fn().finally(() => {
      if (pending === p) pending = null;
    });
    pending = p;
    return p;
  };
}
