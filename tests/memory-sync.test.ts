import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { settingsSchema, type Conflict, type Settings } from "@hub/contracts";
import type { SharePointClient } from "../apps/server/src/cdp/sharepoint";
import { Fault, Store } from "../apps/server/src/db/store";
import { MemoryService } from "../apps/server/src/memory/service";
import { SyncService } from "../apps/server/src/memory/sync";

function setup(
  t: { after: (fn: () => void) => void },
  initialSettings: Partial<Settings> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "hub-sync-test-"));
  const db = new Store(join(dir, "db.sqlite"));
  const root = join(dir, "memory");
  const memory = new MemoryService(db, root, resolve("config"));
  let currentSettings = settingsSchema.parse(initialSettings);
  let nowMs = Date.parse("2026-12-06T12:00:00Z");

  t.after(() => {
    db.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir,
    root,
    db,
    memory,
    getSettings: () => currentSettings,
    setSettings: (patch: Partial<Settings>) => {
      currentSettings = settingsSchema.parse({ ...currentSettings, ...patch });
    },
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

test("unconfigured SharePoint stays in local mode and rejects manual sync with 409 SYNC_NOT_CONFIGURED", async (t) => {
  const { db, memory, getSettings } = setup(t, { site: "" });
  let connectCalled = false;
  const sync = new SyncService(db, memory, getSettings, {
    connect: async () => {
      connectCalled = true;
      throw new Error("should not connect");
    },
  });

  assert.equal(sync.mode(), "local");
  const status = sync.status();
  assert.equal(status.mode, "local");
  assert.equal(status.status, "idle");

  assert.throws(
    () => sync.trigger(),
    (err: unknown) =>
      err instanceof Fault &&
      err.code === "SYNC_NOT_CONFIGURED" &&
      err.status === 409,
  );
  await assert.rejects(
    sync.initFolders(),
    (err: unknown) =>
      err instanceof Fault &&
      err.code === "SYNC_NOT_CONFIGURED" &&
      err.status === 409,
  );

  await sync.tick();
  assert.equal(connectCalled, false);
});

test("412 conflict preserves both local and remote versions and resolution validates observed ETag", async (t) => {
  const { db, memory, getSettings } = setup(t, {
    site: "https://example.invalid/sites/team",
    account: "user@example.invalid",
  });
  const local = memory.record("canonical/CONTEXT.md", "端末の更新\n", true, '"1"');
  let written = false;

  const fakeSp: SharePointClient = {
    initFolders: async () => ({ root: "/sites/team", created: [], existing: [] }),
    names: async () => [],
    read: async (name) =>
      name === local.name
        ? {
            text: written ? "共有の更新\n" : "以前の内容\n",
            etag: written ? '"2"' : '"1"',
          }
        : { text: memory.find(name)?.text ?? "", etag: '"1"' },
    write: async () => {
      written = true;
      throw new Fault("SP_412", 409);
    },
  };

  const sync = new SyncService(db, memory, getSettings, {
    connect: async (_s, work) => work(fakeSp),
  });

  const issues = await sync.sync(fakeSp);
  assert.deepEqual(issues, []);

  const conflict = db.need<Conflict>("conflict", local.id);
  assert.equal(conflict.local, "端末の更新\n");
  assert.equal(conflict.remote, "共有の更新\n");
  assert.equal(conflict.etag, '"2"');

  // Wrong ETag rejected with 409 DIFF_CHANGED
  await assert.rejects(
    sync.resolveConflict(conflict.id, "local", conflict.expectedHash, '"3"'),
    (err: unknown) =>
      err instanceof Fault && err.code === "DIFF_CHANGED" && err.status === 409,
  );

  // Resolving with matching ETag preserves losing version in archive and keeps local dirty with new ETag
  await sync.resolveConflict(
    conflict.id,
    "local",
    conflict.expectedHash,
    conflict.etag,
  );
  const resolved = memory.find(local.name)!;
  assert.equal(resolved.text, "端末の更新\n");
  assert.equal(resolved.etag, '"2"');
  assert.equal(resolved.dirty, true);
  assert.equal(db.get("conflict", conflict.id), undefined);
  assert.ok(
    memory.list().some((f) => f.name.startsWith("archive/conflict-") && f.text === "共有の更新\n"),
  );
});

test("Retry-After schedules backoff without failing permanently", async (t) => {
  const { db, memory, getSettings, now, advance } = setup(t, {
    site: "https://example.invalid/sites/team",
    account: "user@example.invalid",
  });

  let syncRuns = 0;
  const fakeSp: SharePointClient = {
    initFolders: async () => ({ root: "/sites/team", created: [], existing: [] }),
    names: async () => {
      if (syncRuns === 1) throw new Fault("RETRY_AFTER", 503, 45);
      return [];
    },
    read: async (name) => ({ text: memory.find(name)?.text ?? "", etag: '"1"' }),
    write: async () => ({ status: 200, text: "" }),
  };

  const sync = new SyncService(db, memory, getSettings, {
    connect: async (_s, work) => {
      syncRuns++;
      return work(fakeSp);
    },
    now,
  });

  sync.trigger();
  await sync.tick();
  const afterThrottle = sync.syncState();
  assert.equal(afterThrottle.status, "queued");
  assert.equal(afterThrottle.reason, "RETRY_AFTER");
  assert.equal(afterThrottle.next, now() + 45000);
  assert.equal(syncRuns, 1);

  // Before backoff expires, tick does nothing
  advance(10000);
  await sync.tick();
  assert.equal(syncRuns, 1);

  // After backoff expires, tick retries and completes
  advance(36000);
  await sync.tick();
  assert.equal(syncRuns, 2);
  assert.equal(sync.syncState().status, "done");
});

test("sync isolates per-file errors, requires explicit decision for canonical changes, and ignores missing legacy curator", async (t) => {
  const { root, db, memory, getSettings } = setup(t, {
    site: "https://example.invalid/sites/team",
    account: "user@example.invalid",
  });
  const ctx = memory.record("canonical/CONTEXT.md", "local\n", false, '"old"');
  const removed = memory.record("canonical/INDEX.md", "remove\n", false, '"old"');
  const inbox = memory.record("inbox/next.md", "old\n", false, '"old"');
  const broken = memory.record("inbox/broken.md", "original\n", true, "");

  const fakeSp: SharePointClient = {
    initFolders: async () => ({ root: "/sites/team", created: [], existing: [] }),
    names: async (folder, skip) => {
      if (folder.startsWith("curator")) throw new Fault("SP_404", 404);
      if (folder === "canonical") {
        skip?.("canonical/invalid.txt");
        return ["canonical/new.md"];
      }
      return [];
    },
    read: async (name) => {
      if (name === removed.name) throw new Fault("SP_404", 404);
      if (name === broken.name) throw new Fault("SP_FORBIDDEN", 403);
      return {
        text:
          name === ctx.name || name === inbox.name || name === "canonical/new.md"
            ? "updated\n"
            : memory.find(name)!.text,
        etag: '"new"',
      };
    },
    write: async () => ({ status: 200, text: "" }),
  };

  const sync = new SyncService(db, memory, getSettings, {
    connect: async (_s, work) => work(fakeSp),
  });

  const issues = await sync.sync(fakeSp);
  assert.deepEqual(
    issues.map((i) => i.name).sort(),
    ["canonical/invalid.txt", broken.name],
  );

  // Non-canonical inbox auto-updated; canonical kept local pending conflict decision
  assert.equal(memory.find(inbox.name)?.text, "updated\n");
  assert.equal(memory.find(ctx.name)?.text, "local\n");
  assert.equal(memory.find("canonical/new.md"), undefined);

  for (const c of db.all<Conflict>("conflict")) {
    await sync.resolveConflict(c.id, "remote", c.expectedHash, c.etag);
  }
  assert.equal(memory.find(ctx.name)?.text, "updated\n");
  assert.equal(memory.find("canonical/new.md")?.text, "updated\n");
  assert.equal(existsSync(join(root, removed.name)), false);
});
