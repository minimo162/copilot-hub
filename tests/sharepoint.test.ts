import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { settingsSchema } from "@hub/contracts";
import { SP } from "../apps/server/src/cdp/sharepoint";
import type { CDP } from "../apps/server/src/cdp/client";
const s = settingsSchema.parse({
  site: "https://tenant.example.invalid/sites/work",
  account: "operator@example.invalid",
});
function harness(fetcher: (path: string, init: RequestInit) => Response) {
  const tabWindow = {},
    calls: string[] = [];
  const remote = {
    command: async (method: string) => {
      calls.push(method);
    },
    call: async (fn: Function, ...args: unknown[]) =>
      runInNewContext("(" + fn.toString() + ")(...args)", {
        args,
        location: new URL(s.site),
        window: tabWindow,
        URL,
        Date,
        __name: (v: unknown) => v,
        fetch: async (url: string, init: RequestInit) => {
          assert.equal(init.redirect, "manual");
          assert.equal(init.credentials, "same-origin");
          assert.ok(url.startsWith(s.site + "/_api/"));
          return fetcher(url.slice((s.site + "/_api/").length), init);
        },
      }),
  };
  return { sp: new SP(remote as unknown as CDP, s), calls };
}
test("tab performs identity check, renews invalid digest once and keeps it inside tab", async () => {
  let digests = 0,
    writes = 0;
  const { sp } = harness((path, init) => {
    if (path.startsWith("web/currentuser"))
      return Response.json({ Email: s.account });
    if (path === "contextinfo") {
      digests++;
      return Response.json({
        FormDigestValue: "fixture-" + digests,
        FormDigestTimeoutSeconds: 300,
      });
    }
    assert.equal(
      (init.headers as Record<string, string>)["X-RequestDigest"],
      "fixture-" + digests,
    );
    assert.equal((init.headers as Record<string, string>)["If-Match"], '"1"');
    assert.ok(path.endsWith("/$value"));
    writes++;
    return writes === 1
      ? new Response("security validation", { status: 403 })
      : new Response(null, { status: 204 });
  });
  await sp.write("canonical/CONTEXT.md", "更新", '"1"');
  await sp.write("canonical/RULES.md", "内容", '"1"');
  assert.equal(digests, 2);
  assert.equal(writes, 3);
  assert.throws(() => sp.path("inbox/../../private.md"));
});
test("auth challenge triggers one silent reload then requires interactive login", async () => {
  const { sp, calls } = harness(
    () =>
      new Response("", {
        status: 403,
        headers: { "www-authenticate": "Bearer" },
      }),
  );
  await assert.rejects(sp.read("canonical/CONTEXT.md"), /AUTH_REQUIRED/);
  assert.deepEqual(calls, ["Page.reload"]);
});
test("ordinary denial, mismatched identity and throttling are distinct outcomes", async () => {
  for (const [response, code] of [
    [new Response("", { status: 403 }), "SP_FORBIDDEN"],
    [Response.json({ Email: "different@example.invalid" }), "ACCOUNT_MISMATCH"],
    [
      new Response("", { status: 429, headers: { "retry-after": "45" } }),
      "RETRY_AFTER",
    ],
  ] as const) {
    const { sp, calls } = harness(() => response);
    await assert.rejects(
      sp.read("canonical/CONTEXT.md"),
      (e: Error & { current?: number }) =>
        e.message === code && (code !== "RETRY_AFTER" || e.current === 45),
    );
    assert.equal(calls.length, 0);
  }
});
test("file download retries metadata-body race and returns the coherent version", async () => {
  let meta = 0,
    bodies = 0;
  const { sp } = harness((path) => {
    if (path.startsWith("web/currentuser"))
      return Response.json({ Email: s.account });
    if (path.endsWith("/$value")) return new Response("body " + ++bodies);
    return Response.json({ ETag: ++meta === 1 ? '"1"' : '"2"' });
  });
  assert.deepEqual(await sp.read("canonical/CONTEXT.md"), {
    etag: '"2"',
    text: "body 2",
  });
});

test("malformed or ambiguous lookup never authorizes insertion", async () => {
  for (const value of [{}, [null], [{ RequestId: "a" }, { RequestId: "a" }]]) {
    const { sp } = harness((path) =>
      path.startsWith("web/currentuser")
        ? Response.json({ Email: s.account })
        : Response.json({ value }),
    );
    await assert.rejects(sp.lookup("a"), /QUEUE_LOOKUP_INVALID/);
  }
});

test("unsupported filenames are reported without hiding later files", async () => {
  const { sp } = harness((path) =>
    path.startsWith("web/currentuser")
      ? Response.json({ Email: s.account })
      : Response.json({
          value: ["bad.txt", "a?.md", "../outside.md", "kept.md"].map(
            (Name) => ({ Name }),
          ),
        }),
  );
  const skipped: string[] = [];
  assert.deepEqual(await sp.names("inbox", (name) => skipped.push(name)), [
    "inbox/kept.md",
  ]);
  assert.deepEqual(skipped, [
    "inbox/bad.txt",
    "inbox/a?.md",
    "inbox/../outside.md",
  ]);
});
