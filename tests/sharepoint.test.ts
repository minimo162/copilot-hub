import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { settingsSchema } from "@hub/contracts";
import { SP, memoryFolders, quoteODataParam } from "../apps/server/src/cdp/sharepoint";
import { Fault } from "../apps/server/src/db/store";
import type { CDP } from "../apps/server/src/cdp/client";

const s = settingsSchema.parse({
  site: "https://tenant.example.invalid/sites/work",
  account: "operator@example.invalid",
});

function harness(
  fetcher: (path: string, init: RequestInit) => Response,
  settings = s,
) {
  const tabWindow: Record<string, unknown> = {};
  const calls: string[] = [];
  const remote = {
    command: async (method: string) => {
      calls.push(method);
    },
    call: async (fn: (...a: unknown[]) => unknown, ...args: unknown[]) =>
      runInNewContext("(" + fn.toString() + ")(...args)", {
        args,
        location: new URL(settings.site),
        window: tabWindow,
        URL,
        Date,
        __name: (v: unknown) => v,
        fetch: async (url: string, init: RequestInit) => {
          assert.equal(init.redirect, "manual");
          assert.equal(init.credentials, "same-origin");
          assert.ok(url.startsWith(settings.site + "/_api/"));
          return fetcher(url.slice((settings.site + "/_api/").length), init);
        },
      }),
  };
  return { sp: new SP(remote as unknown as Pick<CDP, "call" | "command">, settings), calls };
}

function extractAliasParam(endpoint: string, paramName: string): string {
  const qIndex = endpoint.indexOf("?");
  assert.ok(qIndex > 0, `expected query string in endpoint: ${endpoint}`);
  const beforeQuery = endpoint.slice(0, qIndex);
  // Path segment before '?' must contain only ASCII safe characters (no raw Japanese, &, %, ')
  assert.match(beforeQuery, /^[\x20-\x7e]+$/);
  assert.ok(!beforeQuery.includes("&"), `unexpected '&' before '?': ${beforeQuery}`);
  assert.ok(!beforeQuery.includes("%"), `unexpected '%' before '?': ${beforeQuery}`);
  assert.ok(!beforeQuery.includes("'"), `unexpected quote before '?': ${beforeQuery}`);

  const query = endpoint.slice(qIndex + 1);
  const re = new RegExp(`(?:^|&)${paramName}='([^']*)'(?:&|$)`);
  const m = re.exec(query);
  assert.ok(m, `missing ${paramName} in query: ${query}`);
  return decodeURIComponent(m[1]).replaceAll("''", "'");
}

test("tab performs identity check, renews invalid digest once and keeps it inside tab", async () => {
  let digests = 0;
  let writes = 0;
  const { sp } = harness((path, init) => {
    if (path.startsWith("web/currentuser")) {
      return Response.json({ Email: s.account });
    }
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
    assert.ok(
      path.startsWith("web/GetFileByServerRelativePath(decodedurl=@a1)/$value?@a1="),
    );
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

test("OData parameter aliases safely encode Japanese, ampersand, percent and quotes in query string", async () => {
  const trickySettings = settingsSchema.parse({
    site: "https://example.invalid/sites/%E9%96%8B%E7%99%BA%251",
    account: "operator@example.invalid",
    library: "Shared Documents",
    baseFolder: "一般/R&D O'Brien",
  });
  const seenEndpoints: string[] = [];
  const { sp } = harness((path) => {
    seenEndpoints.push(path);
    if (path.startsWith("web/currentuser")) {
      return Response.json({ Email: trickySettings.account });
    }
    if (path === "contextinfo") {
      return Response.json({
        FormDigestValue: "digest-1",
        FormDigestTimeoutSeconds: 300,
      });
    }
    if (path.includes("/Files?")) {
      return Response.json({ value: [{ Name: "BS&PLメモ.md" }] });
    }
    if (path.includes("$select=ETag")) {
      return Response.json({ ETag: '"etag-1"' });
    }
    if (path.includes("/$value?")) {
      return new Response("hello", { status: 200 });
    }
    return new Response(null, { status: 200 });
  }, trickySettings);

  // quoteODataParam encodes %, &, ', Japanese
  const encoded = quoteODataParam("A&B 100% O'Brien 日本語");
  assert.ok(encoded.startsWith("'") && encoded.endsWith("'"));
  assert.ok(!encoded.includes("&"));
  assert.ok(encoded.includes("%26"));
  assert.ok(encoded.includes("%25"));
  assert.ok(encoded.includes("%27%27"));

  // write (create) puts both folder (@a1) and file (@a2) in query string
  await sp.write("inbox/BS&PLメモ.md", "本文", "");
  const createCall = seenEndpoints.find((e) =>
    e.startsWith(
      "web/GetFolderByServerRelativePath(decodedurl=@a1)/Files/AddUsingPath(decodedurl=@a2,overwrite=false)?",
    ),
  );
  assert.ok(createCall, "expected AddUsingPath with @a1 and @a2");
  assert.equal(
    extractAliasParam(createCall, "@a1"),
    "/sites/開発%1/Shared Documents/一般/R&D O'Brien/inbox",
  );
  assert.equal(extractAliasParam(createCall, "@a2"), "BS&PLメモ.md");

  // read puts path in @a1
  const readRes = await sp.read("inbox/BS&PLメモ.md");
  assert.equal(readRes.text, "hello");
  const readMeta = seenEndpoints.find((e) => e.includes("$select=ETag"));
  assert.ok(readMeta);
  assert.equal(
    extractAliasParam(readMeta, "@a1"),
    "/sites/開発%1/Shared Documents/一般/R&D O'Brien/inbox/BS&PLメモ.md",
  );

  // names puts folder path in @a1
  const listed = await sp.names("inbox");
  assert.deepEqual(listed, ["inbox/BS&PLメモ.md"]);
  const namesCall = seenEndpoints.find((e) => e.includes("/Files?"));
  assert.ok(namesCall);
  assert.equal(
    extractAliasParam(namesCall, "@a1"),
    "/sites/開発%1/Shared Documents/一般/R&D O'Brien/inbox",
  );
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
  let meta = 0;
  let bodies = 0;
  const { sp } = harness((path) => {
    if (path.startsWith("web/currentuser")) {
      return Response.json({ Email: s.account });
    }
    if (path.includes("/$value?")) return new Response("body " + ++bodies);
    return Response.json({ ETag: ++meta === 1 ? '"1"' : '"2"' });
  });
  assert.deepEqual(await sp.read("canonical/CONTEXT.md"), {
    etag: '"2"',
    text: "body 2",
  });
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

test("initialization uses OData alias, creates v1 folders only, and resumes partially created tree", async () => {
  assert.deepEqual(memoryFolders, [
    "canonical",
    "inbox",
    "archive",
    "archive/versions",
  ]);

  const { sp } = harness(() => assert.fail("unexpected browser call"));
  sp.s = settingsSchema.parse({ ...s, baseFolder: "General/試験&検証 O'Brien" });
  const library = "/sites/work/Shared Documents";
  const existing = new Set([library, library + "/General"]);
  let fail = true;
  const created: string[] = [];

  sp.request = async (path, method = "GET") => {
    const folder = extractAliasParam(path, "@a1");
    if (method === "POST") {
      assert.ok(path.startsWith("web/Folders/AddUsingPath(decodedurl=@a1)?@a1="));
      assert.ok(existing.has(folder.slice(0, folder.lastIndexOf("/"))));
      assert.ok(!existing.has(folder));
      if (fail && folder.endsWith("/archive")) throw new Fault("SP_FORBIDDEN", 403);
      existing.add(folder);
      created.push(folder);
    } else if (!existing.has(folder) && folder.endsWith("/inbox")) {
      throw new Fault("SP_404", 404);
    }
    if (method === "GET") assert.ok(path.endsWith("&$select=Exists,Name"));
    return { status: 200, text: JSON.stringify({ Exists: existing.has(folder) }) };
  };

  await assert.rejects(sp.initFolders(), /SP_FORBIDDEN/);
  fail = false;
  const { root, created: resumed, existing: reused } = await sp.initFolders();
  assert.equal(root, library + "/General/試験&検証 O'Brien");
  assert.equal(sp.path("canonical/CONTEXT.md"), root + "/canonical/CONTEXT.md");
  assert.deepEqual(
    resumed,
    ["archive", "archive/versions"].map((n) => root + "/" + n),
  );
  assert.deepEqual(reused, [
    library + "/General",
    root,
    root + "/canonical",
    root + "/inbox",
  ]);
  assert.deepEqual((await sp.initFolders()).created, []);
  assert.equal(created.length, 5);
});

test("existing settings default to their saved library root and reject malformed subpaths", () => {
  const old = settingsSchema.parse({ library: "agent-memory" });
  assert.equal(old.baseFolder, "");
  assert.equal(old.library, "agent-memory");
  assert.equal(settingsSchema.parse({}).library, "Shared Documents");
  for (const path of ["/General", "a//b", "..", "a/../b", "a/%2e%2e", "a\\b", "a/"]) {
    assert.equal(settingsSchema.safeParse({ baseFolder: path }).success, false, path);
  }
});
