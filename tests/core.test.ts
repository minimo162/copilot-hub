import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { settingsSchema } from "@hub/contracts";
import { Fault, Store } from "../apps/server/src/db/store";
import {
  Library,
  digest,
  norm,
  type Proposal,
} from "../apps/server/src/memory/library";
import { fromText, fromDOM } from "../apps/server/src/roles/output";
import {
  Engine,
  type Approval,
  type Run,
} from "../apps/server/src/queue/engine";
import { application } from "../apps/server/src/api/app";
import type { SP } from "../apps/server/src/cdp/sharepoint";
function setup(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "hub-test-")),
    db = new Store(join(dir, "db.sqlite")),
    lib = new Library(db, join(dir, "memory")),
    engine = new Engine(db, lib, resolve("config"));
  t.after(() => {
    clearInterval(engine.timer);
    db.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, lib, engine };
}
const f = String.fromCharCode(96).repeat(3),
  packet = { hub: 1, run: "sample", memory_candidates: [], tool_calls: [] };
test("DOM fixtures preserve body markup and extract only a terminal JSON block", () => {
  const html = readFileSync(resolve("tests/fixtures/answer.html"), "utf8"),
    result = fromDOM(html, "sample", []);
  for (const s of [
    "## 確認事項",
    "1. 最初の手順",
    "2. [資料](<https://example.invalid/reference>)",
    "> 引用した文",
    f + "ts",
    "const stage = 1;",
    "完了しました。",
  ])
    assert.ok(result.body.includes(s), s);
  assert.equal(result.actions?.memory_candidates.length, 1);
  assert.ok(!result.body.includes('"hub"'));
  for (const suffix of ["<p>後記</p>", "後記"])
    assert.equal(fromDOM(html + suffix, "sample", []).actions, undefined);
  assert.equal(fromDOM(html, "different", []).actions, undefined);
});
test("manual contract rejects malformed, unauthorized or embedded action examples", () => {
  const wrap = (data: unknown) =>
    "本文\n" + f + "json\n" + JSON.stringify(data) + "\n" + f;
  assert.deepEqual(fromText(wrap(packet), "sample", []).actions, packet);
  for (const s of [
    wrap({ ...packet, run: "old" }),
    wrap({ ...packet, hub: 2 }),
    wrap({
      ...packet,
      tool_calls: [
        {
          name: "outlook.send",
          args: { recipientKey: "owner", subject: "s", text: "t" },
        },
      ],
    }),
    wrap(packet) + "\n続き",
    "本文のみ",
    f + "\n" + wrap(packet) + "\n" + f,
  ])
    assert.equal(fromText(s, "sample", []).actions, undefined);
});
test("canonical approvals bind current, proposed and file, and stale edits cannot overwrite", (t) => {
  const { lib, db, dir } = setup(t);
  assert.equal(norm("\uFEFFe\u0301\r\nz\r"), "é\nz\n");
  assert.equal(digest("é\n"), digest("\uFEFFe\u0301\r\n"));
  const current = lib.find("canonical/CONTEXT.md")!,
    p = lib.propose(current.id, digest(current.text), "変更\r\n"),
    other = lib.propose(current.id, digest(current.text), "別案");
  assert.throws(() => lib.decide(p.id, "approve", other.expectedHash));
  db.tx(() => lib.decide(p.id, "approve", p.expectedHash));
  lib.flush();
  assert.equal(
    readFileSync(join(dir, "memory", current.name), "utf8"),
    "変更\n",
  );
  assert.throws(() => lib.decide(other.id, "approve", other.expectedHash));
  assert.equal(db.need<Proposal>("proposal", other.id).status, "pending");
  const i = db.tx(() => lib.inbox("review", "記録。", "r"));
  assert.match(i.name, /review_[0-9a-f]+-00001\.md$/);
  assert.match(i.text, /- 事実（.{16}）：記録。/);
  lib.flush();
  assert.ok(existsSync(join(dir, "memory", i.name)));
});
test("412 preserves both versions and resolution binds observed ETag", async (t) => {
  const { lib, engine } = setup(t);
  const local = lib.record("canonical/CONTEXT.md", "端末", true, '"1"');
  let written = false;
  const fake = {
    names: async () => [],
    read: async (n: string) =>
      n === local.name
        ? { text: written ? "共有更新" : "以前", etag: written ? '"2"' : '"1"' }
        : { text: lib.find(n)!.text, etag: '"1"' },
    write: async () => {
      written = true;
      const { Fault } = await import("../apps/server/src/db/store");
      throw new Fault("SP_412");
    },
  };
  await engine.sync(fake as unknown as SP);
  const c = lib.db.need<ReturnType<typeof lib.conflict>>("conflict", local.id);
  assert.equal(c.remote, "共有更新");
  assert.equal(c.local, "端末");
  assert.throws(() => lib.resolve(c.id, "local", c.expectedHash, '"3"'));
  lib.resolve(c.id, "local", c.expectedHash, c.etag);
  assert.equal(lib.find(local.name)!.etag, '"2"');
  assert.equal(lib.find(local.name)!.dirty, true);
});
test("reviewed stages use new prompts, one revision and durable manual fallback", async (t) => {
  const { db, engine } = setup(t);
  db.put("thread", { id: "t", title: "test", created: 0 });
  const b = { clientRequestId: "key", mode: "reviewed" as const, text: "依頼" };
  const r = engine.create("t", b);
  assert.equal(engine.create("t", b).id, r.id);
  assert.throws(() => engine.create("t", { ...b, text: "別件" }));
  for (const stage of ["plan", "implement", "review", "decide", "revise"]) {
    await engine.tick();
    const current = db.need<Run>("run", r.id);
    assert.equal(current.status, "waiting_user");
    assert.equal(current.stage, stage);
    assert.ok(current.prompt.includes("依頼"));
    assert.throws(() => engine.control(r.id, current.version - 1, stage));
    db.tx(() =>
      engine.manual(
        current,
        stage === "decide" ? "[REVISE] 修正" : stage + " 結果",
      ),
    );
  }
  assert.equal(db.need<Run>("run", r.id).status, "done");
  assert.equal(db.all("stage").length, 5);
});
test("approved requests freeze destination and payload, poll once per slot, verify result", async (t) => {
  const { engine, db } = setup(t);
  engine.setSettings(
    settingsSchema.parse({
      account: "operator@example.invalid",
      site: "https://tenant.example.invalid/sites/work",
    }),
  );
  db.put("thread", { id: "t", title: "test", created: 0 });
  const r = engine.create("t", {
    text: "依頼",
    mode: "single",
    clientRequestId: "key",
  });
  await engine.tick();
  const run = db.need<Run>("run", r.id),
    call = {
      name: "teams.post" as const,
      args: { channelKey: "general", text: "確認" },
    };
  engine.manual(
    run,
    "本文\n" +
      f +
      "json\n" +
      JSON.stringify({ ...packet, run: r.id, tool_calls: [call] }) +
      "\n" +
      f,
  );
  let a = db.all<Approval>("approval")[0];
  assert.equal(a.status, "waiting_user");
  assert.throws(() => engine.tools.approve(a.id, "approve", 1, "stale"));
  a = engine.tools.approve(a.id, "revise", 1, a.expectedHash, {
    ...call,
    args: { ...call.args, text: "変更" },
  });
  a = engine.tools.approve(a.id, "approve", 2, a.expectedHash);
  assert.throws(() => engine.tools.approve(a.id, "approve", 2, a.expectedHash));
  let row: Record<string, unknown> | undefined,
    count = 0;
  const sp = {
    lookup: async () => row,
    submit: async (data: Record<string, unknown>) => {
      count++;
      row = data;
    },
  } as unknown as SP;
  await engine.tools.remote(a, sp);
  assert.equal(a.status, "waiting_remote");
  assert.ok(a.next - Date.now() > 20000);
  row!.Status = "Succeeded";
  row!.Id = 7;
  row!.PayloadHash = "changed";
  await assert.rejects(engine.tools.remote(a, sp), /PAYLOAD_CHANGED/);
  row!.PayloadHash = a.expectedHash;
  await engine.tools.remote(a, sp);
  assert.equal(a.status, "done");
  assert.equal(count, 1);
  assert.ok(db.get("meta", "flowSuccess"));
});
test("Host, Origin, single-use authentication, CSRF, snapshots and SSE cursor precedence", async (t) => {
  const { engine, db } = setup(t),
    origin = "http://127.0.0.1:43210",
    app = application(engine, resolve("apps/web"), origin, "test-token");
  const request = (
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ) =>
    app.request(origin + "/api/v1" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Host: "127.0.0.1:43210",
        Origin: origin,
        "Content-Type": "application/json",
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  assert.deepEqual(await (await request("/health")).json(), { ok: true });
  assert.equal(
    (await request("/health", undefined, { Host: "localhost:43210" })).status,
    403,
  );
  assert.equal((await request("/threads")).status, 401);
  assert.equal((await request("/events")).status, 401);
  assert.equal(
    (await request("/session", { token: "test-token" }, { Origin: "null" }))
      .status,
    403,
  );
  const res = await request("/session", { token: "test-token" });
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/i);
  const auth = {
    Cookie: cookie.split(";")[0],
    "X-CSRF-Token": (await res.json()).csrf,
  };
  assert.equal(
    (await request("/session", { token: "test-token" })).status,
    401,
  );
  assert.equal(
    (await request("/threads", {}, { Cookie: auth.Cookie })).status,
    403,
  );
  const thread = await (await request("/threads", {}, auth)).json();
  assert.ok(thread.id);
  assert.equal(
    (await request("/threads/" + thread.id + "/runs", { text: "" }, auth))
      .status,
    422,
  );
  const cur = db.cursor();
  db.event("cdp.status", { state: "fresh" });
  const sse = await request("/events?after=0", undefined, {
    ...auth,
    "Last-Event-ID": String(cur),
  });
  assert.match(sse.headers.get("content-type")!, /text\/event-stream/);
  const reader = sse.body!.getReader(),
    chunk = new TextDecoder().decode((await reader.read()).value);
  assert.match(chunk, /event: cdp.status/);
  assert.ok(!chunk.includes("run.stage"));
  await reader.cancel();
});

test("retry after a lost submission uses one RequestId and verifies duplicate content", async (t) => {
  const { engine, db } = setup(t);
  const executor = "owner@example.invalid";
  engine.setSettings(
    settingsSchema.parse({ account: executor, site: "https://tenant.invalid" }),
  );
  const tool = {
    name: "teams.post" as const,
    args: { channelKey: "general", text: "message" },
  };
  const a: Approval = {
    id: "request",
    runId: "r",
    threadId: "t",
    executor,
    tool,
    expectedHash: engine.tools.toolHash(tool, executor),
    version: 1,
    status: "running",
    remoteId: "",
    approved: Date.now(),
    expires: Date.now() + 60000,
    next: 0,
    result: "",
    submitted: true,
  };
  const ids: string[] = [];
  let row: Record<string, unknown> | undefined;
  const sp = {
    lookup: async () => row,
    submit: async (data: Record<string, unknown>) => {
      ids.push(String(data.RequestId));
      if (ids.length === 2)
        row = { ...data, Id: 7, Status: "Succeeded", PayloadHash: "other" };
      throw Error("submit failed");
    },
  } as unknown as SP;
  await engine.tools.remote(a, sp);
  assert.equal(a.status, "waiting_remote");
  await assert.rejects(engine.tools.remote(a, sp), /PAYLOAD_CHANGED/);
  assert.deepEqual(ids, ["request", "request"]);
  row!.PayloadHash = a.expectedHash;
  await engine.tools.remote(a, sp);
  assert.equal(a.status, "done");
  row = undefined;
  a.expires = Date.now() - 1;
  await engine.tools.remote(a, sp);
  assert.equal(db.need<Approval>("approval", a.id).status, "failed");
  assert.equal(ids.length, 2);
  db.put("approval", {
    ...a,
    status: "waiting_user",
    executor: "former",
    version: 3,
  });
  assert.equal(
    engine.tools.approve(a.id, "reject", 3, a.expectedHash).status,
    "rejected",
  );
  db.put("approval", { ...a, status: "waiting_user", submitted: false });
  await engine.tick();
  assert.equal(db.need<Approval>("approval", a.id).result, "APPROVAL_EXPIRED");
});

test("sync isolates errors, binds canonical updates and remote deletion to explicit decisions", async (t) => {
  const { lib, engine, db, dir } = setup(t);
  const ctx = lib.record("canonical/CONTEXT.md", "local", false, "old");
  const removed = lib.record("canonical/INDEX.md", "remove", false, "old");
  const next = lib.record("inbox/next.md", "old", false, "old");
  const broken = lib.record("inbox/broken.md", "original");
  const sp = {
    names: async (folder: string, skip: (name: string) => void) => {
      if (folder === "canonical") {
        skip("canonical/invalid.txt");
        return ["canonical/new.md"];
      }
      return [];
    },
    read: async (name: string) => {
      if (name === removed.name) throw new Fault("SP_404");
      if (name === broken.name) throw new Fault("SP_FORBIDDEN");
      return {
        text:
          name === ctx.name || name === next.name || name === "canonical/new.md"
            ? "updated"
            : lib.find(name)!.text,
        etag: "new",
      };
    },
  } as unknown as SP;
  const issues = await engine.sync(sp);
  assert.deepEqual(issues.map((i) => i.name).sort(), [
    "canonical/invalid.txt",
    broken.name,
  ]);
  assert.equal(lib.find(next.name)?.text, "updated");
  assert.equal(lib.find(ctx.name)?.text, "local");
  assert.equal(lib.find("canonical/new.md"), undefined);
  engine.connected = async (work) => work(sp);
  for (const c of db.all<ReturnType<typeof lib.conflict>>("conflict"))
    await engine.resolveConflict(c.id, "remote", c.expectedHash, c.etag);
  assert.equal(lib.find(ctx.name)?.text, "updated");
  assert.equal(lib.find("canonical/new.md")?.text, "updated");
  assert.equal(existsSync(join(dir, "memory", removed.name)), false);
  mkdirSync(join(lib.root, "unrelated"));
  writeFileSync(join(lib.root, "unrelated", "private.md"), "private");
  const reopened = new Library(db, lib.root);
  assert.equal(reopened.find(removed.name), undefined);
  assert.equal(reopened.find("unrelated/private.md"), undefined);
});

test("truncated context cannot propose replacement; complete context can", async (t) => {
  const { db, engine, lib } = setup(t);
  db.put("thread", { id: "t", created: 0, title: "test" });
  for (const [index, ctxText] of [
    "first\n" + "x".repeat(10001),
    "x".repeat(10000),
  ].entries()) {
    const ctx = lib.record("canonical/CONTEXT.md", ctxText);
    const r = engine.create("t", {
      text: "question",
      mode: "single",
      clientRequestId: String(index),
    });
    await engine.tick();
    engine.manual(
      db.need("run", r.id),
      "answer\n" +
        f +
        "json\n" +
        JSON.stringify({
          ...packet,
          run: r.id,
          canonical_proposal: {
            target: ctx.name,
            baseHash: digest(ctx.text),
            proposedText: "replacement",
          },
        }) +
        "\n" +
        f,
    );
    assert.equal(db.all("proposal").length, index);
  }
  db.put("thread", { id: "newer", title: "second" });
  db.put("thread", { id: "t", title: "updated" });
  assert.deepEqual(
    db.all<{ id: string }>("thread").map((t) => t.id),
    ["t", "newer"],
  );
});

test("active sessions slide up to 24 hours and manual prompt stays outside snapshots", async (t) => {
  const { db, engine } = setup(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const origin = "http://127.0.0.1:43210",
    app = application(engine, resolve("apps/web"), origin, "start");
  const headers: Record<string, string> = {
    Host: new URL(origin).host,
    Origin: origin,
    "Content-Type": "application/json",
  };
  const req = (path: string, method = "GET", body?: object) =>
    app.request(origin + "/api/v1" + path, {
      method,
      headers,
      body: body && JSON.stringify(body),
    });
  const login = await req("/session", "POST", { token: "start" });
  headers.Cookie = login.headers.get("set-cookie")!.split(";")[0];
  headers["X-CSRF-Token"] = (await login.json()).csrf;
  db.put("thread", { id: "t", created: 0, title: "test" });
  const r = engine.create("t", {
    mode: "single",
    text: "question",
    clientRequestId: "key",
  });
  await engine.tick();
  const snap = await (await req("/threads/t")).json();
  assert.equal("prompt" in snap.runs[0], false);
  const run = db.need<Run>("run", r.id);
  const manual = await req(
    "/runs/" + r.id + "/prompt?version=" + run.version + "&stage=single",
  );
  assert.match((await manual.json()).prompt, /question/);
  engine.change(run, "needs_attention");
  const discard = await req("/runs/" + r.id + "/discard", "POST", {
    stage: "single",
    version: run.version,
  });
  assert.equal(discard.status, 202);
  const tool = {
    name: "teams.post" as const,
    args: { channelKey: "general", text: "body" },
  };
  db.put("approval", {
    id: "a",
    threadId: "t",
    tool,
    version: 1,
    status: "needs_attention",
    expectedHash: "hash",
  });
  assert.equal(
    (
      await req("/approvals/a/decision", "POST", {
        decision: "discard",
        version: 1,
        expectedHash: "hash",
      })
    ).status,
    200,
  );
  assert.equal((await req("/threads/t", "DELETE")).status, 200);
  const patch = (library: string) =>
    req("/settings", "PATCH", { site: "https://example.invalid", library });
  assert.equal((await patch("first")).status, 200);
  assert.equal((await patch("revised")).status, 200);
  assert.equal((await req("/settings", "PATCH", {baseFolder:"/General/test/"})).status, 200);
  assert.equal(engine.settings().baseFolder, "General/test");
  assert.equal((await req("/settings", "PATCH", {account:"corrected@example.invalid"})).status, 200);
  db.put("approval", { id: "prior" });
  assert.equal((await req("/settings", "PATCH", {account:"another@example.invalid"})).status, 409);
  db.del("approval", "prior");
  engine.syncChange({ last: now });
  assert.equal((await req("/settings", "PATCH", {account:"another@example.invalid"})).status, 409);
  assert.equal((await req("/settings", "PATCH", {baseFolder:"General/other"})).status, 409);
  assert.equal((await patch("another")).status, 409);
  for (let i = 0; i < 7; i++) {
    now += 3 * 3600000;
    assert.equal((await req("/session")).status, 200);
  }
  now += 3 * 3600000;
  assert.equal((await req("/session")).status, 401);
});
