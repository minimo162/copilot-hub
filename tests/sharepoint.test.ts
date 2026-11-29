import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { settingsSchema } from "@hub/contracts";
import { SP } from "../apps/server/src/cdp/sharepoint";
import { Fault } from "../apps/server/src/db/store";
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

test("initialization resumes a partially created team folder and never recreates existing folders", async () => {
  const { sp } = harness(() => assert.fail("unexpected browser call"));
  sp.s = settingsSchema.parse({ ...s, baseFolder: "General/試験 O'Brien" });
  const library = "/sites/work/Shared Documents";
  const existing = new Set([library, library + "/General"]);
  let fail = true;
  const created: string[] = [];
  sp.request = async (path, method = "GET") => {
    const match = /decodedUrl='(.*?)'\)/.exec(path)!;
    const folder = decodeURIComponent(match[1]).replaceAll("''", "'");
    if (method === "POST") {
      assert.ok(path.startsWith("web/Folders/AddUsingPath("));
      assert.ok(existing.has(folder.slice(0, folder.lastIndexOf("/"))));
      assert.ok(!existing.has(folder));
      if (fail && folder.endsWith("/archive")) throw new Fault("SP_FORBIDDEN");
      existing.add(folder);
      created.push(folder);
    } else if (!existing.has(folder) && folder.endsWith("/inbox")) throw new Fault("SP_404", 404);
    if (method === "GET") assert.ok(path.endsWith("?$select=Exists,Name"));
    return { status: 200, text: JSON.stringify({ Exists: existing.has(folder) }) };
  };
  await assert.rejects(sp.initFolders(), /SP_FORBIDDEN/);
  fail = false;
  const { root, created: resumed, existing: reused } = await sp.initFolders();
  assert.equal(root, library + "/General/試験 O'Brien");
  assert.equal(sp.path("canonical/CONTEXT.md"), root + "/canonical/CONTEXT.md");
  assert.deepEqual(resumed, ["archive", "curator", "curator/references", "curator/reports"].map(n => root + "/" + n));
  assert.deepEqual(reused, [library + "/General", root, root + "/canonical", root + "/inbox"]);
  assert.deepEqual((await sp.initFolders()).created, []);
  assert.equal(created.length, 7);
});
test("existing settings default to their saved library root and reject malformed subpaths", () => {
  const old = settingsSchema.parse({library: "agent-memory"});
  assert.equal(old.baseFolder, "");
  assert.equal(old.library, "agent-memory");
  assert.equal(settingsSchema.parse({}).library, "Shared Documents");
  for (const path of ["/General", "a//b", "..", "a/../b", "a/%2e%2e", "a\\b", "a/"]) {
    assert.equal(settingsSchema.safeParse({baseFolder: path}).success, false, path);
  }
});
