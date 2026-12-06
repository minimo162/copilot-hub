import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import {
  settingsSchema,
  type Conflict,
  type MemoryFileResponse,
  type MemoryListResponse,
  type MemoryOverview,
  type MemoryProposal,
  type Settings,
  type SyncInitFoldersResponse,
  type SyncStatusResponse,
} from "@hub/contracts";
import { memoryRoutes } from "../apps/server/src/api/memory";
import type { SharePointClient } from "../apps/server/src/cdp/sharepoint";
import { Fault, Store, uid } from "../apps/server/src/db/store";
import { digest } from "../apps/server/src/memory/paths";
import { MemoryService } from "../apps/server/src/memory/service";
import { SyncService } from "../apps/server/src/memory/sync";

function setupApp(
  t: { after: (fn: () => void) => void },
  initialSettings: Partial<Settings> = {},
  fakeSp?: SharePointClient,
) {
  const dir = mkdtempSync(join(tmpdir(), "hub-mem-api-"));
  const db = new Store(join(dir, "db.sqlite"));
  const root = join(dir, "memory");
  const memory = new MemoryService(db, root, resolve("config"));
  const settings = () => settingsSchema.parse(initialSettings);
  const sync = new SyncService(db, memory, settings, {
    connect: fakeSp ? async (_s, work) => work(fakeSp) : undefined,
  });

  const app = new Hono();
  app.onError((err, c) => {
    const e =
      err instanceof Fault
        ? err
        : err instanceof z.ZodError || err instanceof SyntaxError
          ? new Fault("INVALID_INPUT", 422)
          : new Fault("INTERNAL", 500);
    return c.json(
      {
        code: e.code,
        message: e.message,
        retryable: e.status === 503,
        requestId: uid(),
        current: e.current,
      },
      e.status,
    );
  });
  app.route("/api/v1", memoryRoutes({ db, memory, sync, settings }));

  t.after(() => {
    sync.stop();
    db.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const req = (path: string, method = "GET", body?: unknown) =>
    app.request("http://127.0.0.1:43210/api/v1" + path, {
      method,
      headers:
        body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  return { app, db, memory, sync, req };
}

test("memoryRoutes exposes overview, file, list, manual proposal, decision, and forbids direct canonical write", async (t) => {
  const { memory, req } = setupApp(t);

  // GET /memory/overview
  const ovRes = await req("/memory/overview");
  assert.equal(ovRes.status, 200);
  const overview = (await ovRes.json()) as MemoryOverview;
  assert.equal(overview.files.length, 4);
  assert.deepEqual(
    overview.files.map((f) => f.name),
    [
      "canonical/RULES.md",
      "canonical/CONTEXT.md",
      "canonical/INDEX.md",
      "canonical/METHODS.md",
    ],
  );
  assert.equal(overview.pending, 0);
  assert.equal(overview.sync.mode, "local");

  // Direct write to /memory/file does not exist
  const putRes = await req("/memory/file?name=canonical/CONTEXT.md", "PUT", {
    text: "direct",
  });
  assert.equal(putRes.status, 404);

  // GET /memory/file
  const fileRes = await req("/memory/file?name=canonical/CONTEXT.md");
  assert.equal(fileRes.status, 200);
  const fileBody = (await fileRes.json()) as MemoryFileResponse;
  assert.equal(fileBody.name, "canonical/CONTEXT.md");
  assert.equal(fileBody.hash, digest(fileBody.text));
  assert.deepEqual(fileBody.entries, []);

  // Invalid path rejected with 422
  assert.equal((await req("/memory/file?name=../secret.md")).status, 422);

  // POST /memory/proposals (manual edit)
  const proposedText = fileBody.text + "- 2026-12-06 【決定】API 経由の手動提案\n";
  const createRes = await req("/memory/proposals", "POST", {
    target: "CONTEXT.md",
    baseHash: fileBody.hash,
    proposedText,
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as MemoryProposal;
  assert.equal(created.source, "manual");
  assert.equal(created.status, "pending");

  // GET /memory/proposals?status=pending
  const listPropRes = await req("/memory/proposals?status=pending");
  assert.equal(listPropRes.status, 200);
  const pending = (await listPropRes.json()) as MemoryProposal[];
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, created.id);

  // POST /memory/proposals/:id/decision (approve)
  const decRes = await req(`/memory/proposals/${created.id}/decision`, "POST", {
    decision: "approve",
    expectedHash: created.expectedHash,
  });
  assert.equal(decRes.status, 200);
  assert.deepEqual(await decRes.json(), { id: created.id, status: "approved" });

  // Second approve returns 409 PROPOSAL_CLOSED
  const dupRes = await req(`/memory/proposals/${created.id}/decision`, "POST", {
    decision: "approve",
    expectedHash: created.expectedHash,
  });
  assert.equal(dupRes.status, 409);
  assert.equal(((await dupRes.json()) as { code: string }).code, "PROPOSAL_CLOSED");

  // GET /memory/file shows parsed entry now
  const updatedFile = (await (
    await req("/memory/file?name=canonical/CONTEXT.md")
  ).json()) as MemoryFileResponse;
  assert.equal(updatedFile.entries.length, 1);
  assert.equal(updatedFile.entries[0].category, "決定");
  assert.equal(updatedFile.entries[0].text, "API 経由の手動提案");

  // Register a run proposal to populate inbox, then inspect GET /memory/list
  memory.registerProposals({ id: "r1", threadId: "t1" }, [
    {
      target: "INDEX.md",
      category: "場所",
      op: "add",
      line: "リポジトリ構成メモ",
      reason: "test",
    },
  ]);

  const inboxList = (await (
    await req("/memory/list?folder=inbox")
  ).json()) as MemoryListResponse;
  assert.equal(inboxList.files.length, 1);
  assert.ok(inboxList.files[0].name.startsWith("inbox/"));

  const archiveList = (await (
    await req("/memory/list?folder=archive")
  ).json()) as MemoryListResponse;
  assert.ok(
    archiveList.files.some((f) => f.name.startsWith("archive/versions/CONTEXT_")),
  );

  // Invalid folder returns 422
  assert.equal((await req("/memory/list?folder=canonical")).status, 422);
});

test("memoryRoutes returns 409 DIFF_CHANGED with rebased current proposal on stale approval", async (t) => {
  const { memory, req } = setupApp(t);
  const [p1] = memory.registerProposals({ id: "r1", threadId: "t1" }, [
    { target: "RULES.md", category: "方針", op: "add", line: "方針1", reason: "" },
  ]);
  const [p2] = memory.registerProposals({ id: "r2", threadId: "t1" }, [
    { target: "RULES.md", category: "方針", op: "add", line: "方針2", reason: "" },
  ]);

  // Approve p1
  assert.equal(
    (
      await req(`/memory/proposals/${p1.id}/decision`, "POST", {
        decision: "approve",
        expectedHash: p1.expectedHash,
      })
    ).status,
    200,
  );

  // Approve p2 with stale hash -> 409 DIFF_CHANGED with rebased current
  const staleRes = await req(`/memory/proposals/${p2.id}/decision`, "POST", {
    decision: "approve",
    expectedHash: p2.expectedHash,
  });
  assert.equal(staleRes.status, 409);
  const errBody = (await staleRes.json()) as {
    code: string;
    current: MemoryProposal;
  };
  assert.equal(errBody.code, "DIFF_CHANGED");
  assert.ok(errBody.current.proposedText.includes("方針1"));
  assert.ok(errBody.current.proposedText.includes("方針2"));

  // Re-approve with rebased expectedHash succeeds
  const retryRes = await req(`/memory/proposals/${p2.id}/decision`, "POST", {
    decision: "approve",
    expectedHash: errBody.current.expectedHash,
  });
  assert.equal(retryRes.status, 200);
});

test("sync routes enforce SYNC_NOT_CONFIGURED when local and work when SharePoint is configured", async (t) => {
  // Local mode
  const local = setupApp(t, { site: "" });
  const localStatus = (await (
    await local.req("/sync/status")
  ).json()) as SyncStatusResponse;
  assert.equal(localStatus.mode, "local");
  const triggerLocal = await local.req("/sync", "POST");
  assert.equal(triggerLocal.status, 409);
  assert.equal(
    ((await triggerLocal.json()) as { code: string }).code,
    "SYNC_NOT_CONFIGURED",
  );

  // SharePoint configured mode
  const fakeSp: SharePointClient = {
    initFolders: async () => ({
      root: "/sites/team/Shared Documents",
      created: ["/sites/team/Shared Documents/canonical"],
      existing: [],
    }),
    names: async () => [],
    read: async () => ({ text: "共有版\n", etag: '"2"' }),
    write: async () => ({ status: 200, text: "" }),
  };
  const spApp = setupApp(
    t,
    {
      site: "https://example.invalid/sites/team",
      account: "user@example.invalid",
    },
    fakeSp,
  );

  const statusRes = await spApp.req("/sync/status");
  assert.equal(statusRes.status, 200);
  assert.equal(((await statusRes.json()) as SyncStatusResponse).mode, "sharepoint");

  const triggerRes = await spApp.req("/sync", "POST");
  assert.equal(triggerRes.status, 202);

  const initRes = await spApp.req("/sync/init-folders", "POST");
  assert.equal(initRes.status, 200);
  const initBody = (await initRes.json()) as SyncInitFoldersResponse;
  assert.equal(initBody.root, "/sites/team/Shared Documents");

  // Create a conflict and resolve via API
  const ctx = spApp.memory.find("canonical/CONTEXT.md")!;
  const conflict: Conflict = spApp.memory.recordConflict(ctx, "共有版\n", '"2"');
  const resolveRes = await spApp.req(
    `/sync/conflicts/${conflict.id}/resolve`,
    "POST",
    {
      choice: "remote",
      expectedHash: conflict.expectedHash,
      etag: conflict.etag,
    },
  );
  assert.equal(resolveRes.status, 202);
  assert.deepEqual(await resolveRes.json(), { ok: true });
  assert.equal(spApp.memory.find("canonical/CONTEXT.md")?.text, "共有版\n");
});
