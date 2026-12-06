import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runViewSchema, settingsSchema, type Msg, type Thread } from "@hub/contracts";
import { Store } from "../apps/server/src/db/store";
import { migrate, SCHEMA_VERSION } from "../apps/server/src/db/migrate";
import { toRunView, type StoredRun } from "../apps/server/src/engine/types";

function makeTempStore(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "hub-mig-"));
  const file = join(dir, "hub.sqlite");
  const store = new Store(file);
  t.after(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, file, store };
}

describe("DB migration schema 1 -> 2", () => {
  test("migrates legacy v0.2.0 runs, removes approvals/stages/conversations, preserves threads and messages", (t) => {
    const { store } = makeTempStore(t);

    // Seed v0.2.0 fixture (no meta.schema)
    store.put("thread", { id: "th-1", title: "旧スレッド", created: 1000 });
    store.put("message", {
      id: "r-done/user",
      threadId: "th-1",
      runId: "r-done",
      role: "user",
      label: "あなた",
      text: "以前の質問",
      revision: 1,
    });
    store.put("message", {
      id: "r-done/single",
      threadId: "th-1",
      runId: "r-done",
      role: "assistant",
      label: "single",
      text: "以前の回答",
      revision: 1,
    });

    // Legacy runs (done, running, waiting_user)
    store.put("run", {
      id: "r-done",
      threadId: "th-1",
      clientRequestId: "req-1",
      mode: "single",
      stage: "single",
      text: "以前の質問",
      status: "done",
      version: 3,
      prompt: "secret",
      outputs: { single: "以前の回答" },
      memory: [],
    });
    store.put("run", {
      id: "r-active",
      threadId: "th-1",
      clientRequestId: "req-2",
      mode: "reviewed",
      stage: "review",
      text: "進行中だった質問",
      status: "running",
      version: 2,
      prompt: "secret2",
      outputs: {},
      memory: [],
    });
    store.put("run", {
      id: "r-wait",
      threadId: "th-1",
      clientRequestId: "req-3",
      mode: "single",
      stage: "single",
      text: "待機中だった質問",
      status: "waiting_user",
      version: 1,
      prompt: "secret3",
      outputs: {},
      memory: [],
    });

    // Legacy approvals, stages, conversations, flowSuccess, settings
    store.put("approval", {
      id: "app-1",
      threadId: "th-1",
      runId: "r-done",
      status: "waiting_user",
    });
    store.put("stage", { id: "r-done/single", output: "old" });
    store.put("conversation", { id: "r-done/single", reference: "conv-old" });
    store.put("meta", { id: "flowSuccess", time: 123456 });
    store.put("settings", {
      id: "user",
      value: {
        automation: true,
        account: "",
        copilotUrl: "https://m365.cloud.microsoft/chat",
        cdpPort: 9222,
        site: "",
        library: "Shared Documents",
        baseFolder: "",
        legacyFlag: true,
      },
    });

    const report = migrate(store, () => 999999);
    assert.equal(report.from, 1);
    assert.equal(report.to, SCHEMA_VERSION);
    assert.equal(report.migratedRuns, 3);
    assert.equal(report.removedApprovals, 1);
    assert.equal(report.removedStages, 1);
    assert.equal(report.removedConversations, 1);

    // Schema version persisted
    const schemaMeta = store.get<{ id: string; version: number }>(
      "meta",
      "schema",
    );
    assert.equal(schemaMeta?.version, 2);
    assert.equal(store.get("meta", "flowSuccess"), undefined);

    // Threads and messages preserved verbatim
    assert.equal(store.all<Thread>("thread").length, 1);
    assert.equal(store.all<Msg>("message").length, 2);

    // Legacy objects removed
    assert.equal(store.all("approval").length, 0);
    assert.equal(store.all("stage").length, 0);
    assert.equal(store.all("conversation").length, 0);

    // Runs normalized and match strict RunView schema
    const doneRun = store.need<StoredRun>("run", "r-done");
    const activeRun = store.need<StoredRun>("run", "r-active");
    const waitRun = store.need<StoredRun>("run", "r-wait");
    assert.equal(doneRun.status, "done");
    assert.equal(doneRun.phase, "done");
    assert.equal(activeRun.status, "cancelled");
    assert.equal(waitRun.status, "cancelled");
    for (const r of [doneRun, activeRun, waitRun]) {
      assert.equal(runViewSchema.safeParse(toRunView(r)).success, true);
    }

    // Settings normalized with defaultConcurrency
    const saved = store.need<{ id: string; value: unknown }>(
      "settings",
      "user",
    );
    const parsedSettings = settingsSchema.parse(saved.value);
    assert.equal(parsedSettings.defaultConcurrency, 3);
    assert.equal("legacyFlag" in (saved.value as Record<string, unknown>), false);

    // Second run is a clean idempotent no-op
    const second = migrate(store, () => 1000000);
    assert.equal(second.from, 2);
    assert.equal(second.to, 2);
    assert.equal(second.migratedRuns, 0);
  });

  test("rolls back completely if migration fails mid-transaction", (t) => {
    const { store } = makeTempStore(t);

    // Corrupt run without valid id inside JSON body to trigger failure
    store.db
      .prepare("INSERT INTO objects VALUES(?,?,?)")
      .run("run", "bad-row", JSON.stringify({ id: "", mode: "single", status: "running" }));
    store.put("approval", { id: "keep-me", status: "waiting_user" });
    store.put("thread", { id: "th-keep", title: "保全確認", created: 100 });

    assert.throws(() => migrate(store), /MIGRATION_INVALID_RUN/);

    // Original data must remain intact
    assert.equal(store.get("meta", "schema"), undefined);
    assert.equal(store.all("approval").length, 1);
    assert.equal(store.all("thread").length, 1);
  });
});
