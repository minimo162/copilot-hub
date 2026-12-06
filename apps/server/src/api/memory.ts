import { Hono } from "hono";
import { z } from "zod";
import {
  conflictResolve,
  manualProposal,
  MEMORY_PROPOSAL_STATUSES,
  memoryDecision,
  type Settings,
} from "@hub/contracts";
import { Fault, type Store } from "../db/store";
import type { MemoryService } from "../memory/service";
import type { SyncService } from "../memory/sync";

const folderQuerySchema = z.enum(["inbox", "archive"]);
const proposalStatusQuerySchema = z.enum([...MEMORY_PROPOSAL_STATUSES, "all"]);

export interface MemoryRoutesDeps {
  db: Store;
  memory: MemoryService;
  sync: SyncService;
  settings: () => Settings;
}

export function memoryRoutes(deps: MemoryRoutesDeps): Hono {
  const { memory, sync } = deps;
  const router = new Hono();

  router.get("/memory/overview", (c) => {
    const syncStatus = sync.status();
    return c.json(
      memory.getOverview({
        mode: syncStatus.mode,
        status: syncStatus.status,
        last: syncStatus.last,
        conflicts: syncStatus.conflicts.length,
      }),
    );
  });

  router.get("/memory/file", (c) => {
    const name = c.req.query("name") ?? "";
    if (!name) throw new Fault("INVALID_PATH", 422);
    return c.json(memory.getFile(name));
  });

  router.get("/memory/list", (c) => {
    const folder = folderQuerySchema.parse(c.req.query("folder"));
    return c.json(memory.listFolder(folder));
  });

  router.get("/memory/proposals", (c) => {
    const rawStatus = c.req.query("status");
    const status = rawStatus
      ? proposalStatusQuerySchema.parse(rawStatus)
      : undefined;
    return c.json(memory.listProposals(status));
  });

  router.post("/memory/proposals", async (c) => {
    const body = manualProposal.parse(await c.req.json());
    const proposal = memory.createManualProposal(body);
    return c.json(proposal, 201);
  });

  router.post("/memory/proposals/:id/decision", async (c) => {
    const body = memoryDecision.parse(await c.req.json());
    const result = memory.decideProposal(c.req.param("id"), body);
    return c.json(result, 200);
  });

  router.get("/sync/status", (c) => {
    return c.json(sync.status());
  });

  router.post("/sync", (c) => {
    const state = sync.trigger();
    return c.json(state, 202);
  });

  router.post("/sync/init-folders", async (c) => {
    const result = await sync.initFolders();
    return c.json(result, 200);
  });

  router.post("/sync/conflicts/:id/resolve", async (c) => {
    const body = conflictResolve.parse(await c.req.json());
    await sync.resolveConflict(
      c.req.param("id"),
      body.choice,
      body.expectedHash,
      body.etag,
    );
    return c.json({ ok: true as const }, 202);
  });

  return router;
}
