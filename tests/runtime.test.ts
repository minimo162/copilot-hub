import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { login, subscribe } from "../apps/web/src/runtime/api";

function browserGlobal(t: TestContext, key: string, value: unknown) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, key, old);
    else Reflect.deleteProperty(globalThis, key);
  });
}
test("launch fragment is cleared before the session request", async (t) => {
  const location = new URL("http://localhost/?view=chat#token=start");
  browserGlobal(t, "location", location);
  browserGlobal(t, "history", {
    replaceState: (_: unknown, _title: string, url: string) => {
      location.href = new URL(url, location).href;
    },
  });
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      assert.equal(location.hash, "");
      assert.equal(location.search, "?view=chat");
      assert.equal(init.body, JSON.stringify({ token: "start" }));
      return Response.json({ csrf: "session" });
    },
  );
  await login();
});

test("SSE delivers revision payloads once without fetching a new snapshot", (t) => {
  let source: EventTarget;
  class Source extends EventTarget {
    constructor(public url: string) {
      super();
      source = this;
    }
    close() {}
  }
  browserGlobal(t, "EventSource", Source);
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected fetch"));
  const seen: unknown[] = [];
  const stop = subscribe(4, (...args) => seen.push(args));
  for (const id of [4, 5, 5])
    source!.dispatchEvent(
      new MessageEvent("message.snapshot", {
        lastEventId: String(id),
        data: JSON.stringify({ revision: 2 }),
      }),
    );
  assert.deepEqual(seen, [["message.snapshot", { revision: 2 }, 5]]);
  stop();
});
