import { events } from "@hub/contracts";
let csrf = "";
export async function api<T>(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<T> {
  const r = await fetch("/api/v1" + path, {
    method,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json();
  if (!r.ok) throw Error(data.message ?? String(r.status));
  return data;
}
export async function login() {
  const key = new URLSearchParams(location.hash.slice(1)).get("token");
  if (key !== null)
    history.replaceState(null, "", location.pathname + location.search);
  const s = await api<{ csrf: string }>(
    "/session",
    key ? { token: key } : undefined,
  );
  csrf = s.csrf;
}
export function trackActivity(onExpired: (message: string) => void) {
  let last = Date.now();
  const touch = () => {
    if (Date.now() - last < 5 * 60000) return;
    last = Date.now();
    void api("/session").catch((error: Error) => {
      if (error.message === "SESSION_REQUIRED") onExpired(error.message);
    });
  };
  const signals = ["pointerdown", "keydown", "wheel"];
  for (const signal of signals)
    window.addEventListener(signal, touch, { passive: true });
  return () => {
    for (const signal of signals) window.removeEventListener(signal, touch);
  };
}
export function subscribe(
  after: number,
  refresh: (
    type?: (typeof events)[number],
    data?: any,
    eventId?: number,
  ) => void,
) {
  let s: EventSource,
    cursor = after,
    disposed = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  async function reconnect() {
    try {
      const state = await api<{ cursor: number }>("/threads");
      if (disposed) return;
      cursor = state.cursor;
      connect();
      refresh();
    } catch {
      if (!disposed) timer = setTimeout(reconnect, 3000);
    }
  }
  function connect() {
    s = new EventSource("/api/v1/events?after=" + cursor);
    s.onerror = () => {
      if (s.readyState === EventSource.CLOSED && !disposed) {
        s.close();
        timer = setTimeout(reconnect, 1000);
      }
    };
    for (const type of events)
      s.addEventListener(type, (event) => {
        const id = Number((event as MessageEvent).lastEventId);
        if (id > cursor) {
          cursor = id;
          refresh(type, JSON.parse((event as MessageEvent).data), id);
        }
      });
  }
  connect();
  return () => {
    disposed = true;
    clearTimeout(timer);
    s.close();
  };
}
