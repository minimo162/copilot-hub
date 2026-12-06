/** SSE 購読（CONTRACT §6）：EventSource 自身の再接続は Last-Event-ID を送る。
 *  サーバーが保持期間外（204）で閉じたら、スナップショットを取り直してから新しいカーソルで再接続する。 */

import { eventSchemas, events, type EventName, type EventPayload } from "@hub/contracts";

export type HubEvent = { [K in EventName]: { type: K; id: number; data: EventPayload<K> } }[EventName];

export type StreamState = "open" | "reconnecting";

export interface Subscription {
  close(): void;
}

export function subscribe(opts: {
  cursor: number;
  onEvent: (e: HubEvent) => void;
  /** 保持期間外・長時間切断のあとに呼ぶ。新しいカーソルを返すこと（スナップショットを取り直す） */
  resync: () => Promise<number>;
  onState?: (s: StreamState) => void;
}): Subscription {
  let source: EventSource | null = null;
  let cursor = opts.cursor;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let backoff = 1000;

  const connect = () => {
    if (disposed) return;
    const s = new EventSource(`/api/v1/events?after=${cursor}`);
    source = s;
    s.onopen = () => {
      backoff = 1000;
      opts.onState?.("open");
    };
    s.onerror = () => {
      opts.onState?.("reconnecting");
      // CONNECTING のあいだはブラウザが Last-Event-ID 付きで自動再接続する。CLOSED（204 等）は取り直し。
      if (s.readyState === EventSource.CLOSED && !disposed) {
        s.close();
        timer = setTimeout(() => void recover(), backoff);
        backoff = Math.min(backoff * 2, 15000);
      }
    };
    for (const type of events) {
      s.addEventListener(type, (raw) => {
        const ev = raw as MessageEvent<string>;
        const id = Number(ev.lastEventId);
        if (Number.isFinite(id) && id <= cursor) return;
        let json: unknown;
        try {
          json = JSON.parse(ev.data);
        } catch {
          return;
        }
        const parsed = eventSchemas[type].safeParse(json);
        if (!parsed.success) return;
        if (Number.isFinite(id)) cursor = id;
        opts.onEvent({ type, id, data: parsed.data } as HubEvent);
      });
    }
  };

  const recover = async () => {
    if (disposed) return;
    try {
      cursor = await opts.resync();
      connect();
    } catch {
      if (!disposed) {
        timer = setTimeout(() => void recover(), backoff);
        backoff = Math.min(backoff * 2, 15000);
      }
    }
  };

  connect();
  return {
    close() {
      disposed = true;
      clearTimeout(timer);
      source?.close();
    },
  };
}
