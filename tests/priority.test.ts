import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../apps/server/src/db/store";
import { Library } from "../apps/server/src/memory/library";
import {
  Engine,
  type Approval,
  type Run,
} from "../apps/server/src/queue/engine";
import type { SP } from "../apps/server/src/cdp/sharepoint";
test("interaction wins over due tools and sync, concurrent ticks share a single slot", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-queue-")),
    db = new Store(":memory:"),
    lib = new Library(db, dir),
    eng = new Engine(db, lib, resolve("config"));
  t.after(() => {
    db.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.put("thread", { id: "t", title: "test", created: 0 });
  const r = eng.create("t", {
    clientRequestId: "key",
    text: "依頼",
    mode: "single",
  });
  db.put("approval", {
    id: "a",
    approved: Date.now(),
    next: 0,
    status: "queued",
  });
  eng.syncChange({ status: "queued" });
  let calls = 0,
    release!: () => void;
  eng.connected = async <T>(_work: (sp: SP) => Promise<T>): Promise<T> => {
    calls++;
    await new Promise<void>((ok) => {
      release = ok;
    });
    throw Error("offline");
  };
  await eng.tick();
  assert.equal(db.need<Run>("run", r.id).status, "waiting_user");
  assert.equal(calls, 0);
  const work = eng.tick();
  await Promise.all([eng.tick(), eng.tick()]);
  assert.equal(calls, 1);
  assert.equal(db.need<Approval>("approval", "a").status, "running");
  assert.equal(eng.syncState().status, "queued");
  release();
  await work;
  const sync = eng.tick();
  assert.equal(calls, 2);
  release();
  await sync;
  assert.equal(eng.syncState().status, "needs_attention");
});
