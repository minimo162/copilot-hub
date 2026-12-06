import { Hono } from "hono";
import {
  manualResponse,
  newRun,
  runCancel,
  turnDecision,
} from "@hub/contracts";
import { Fault } from "../db/store";
import type { Engine } from "../engine/engine";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function runsRoutes(engine: Engine): Hono {
  const router = new Hono();

  router.post("/threads/:id/attachments", async (c) => {
    const rawHeader = c.req.header("X-File-Name");
    if (!rawHeader) {
      throw new Fault("INVALID_FILENAME", 422);
    }
    let decodedName: string;
    try {
      decodedName = decodeURIComponent(rawHeader);
    } catch {
      throw new Fault("INVALID_FILENAME", 422);
    }

    const clHeader = c.req.header("Content-Length");
    const declaredSize =
      clHeader !== undefined && /^\d+$/.test(clHeader)
        ? Number(clHeader)
        : undefined;

    const attachment = await engine.staging.stageStream(
      c.req.param("id"),
      decodedName,
      c.req.raw.body,
      declaredSize,
    );

    return c.json(
      {
        id: attachment.id,
        name: attachment.name,
        size: attachment.size,
        sha256: attachment.sha256,
      },
      201,
    );
  });

  router.delete("/attachments/:id", (c) => {
    const res = engine.staging.deleteDraft(c.req.param("id"));
    return c.json(res);
  });

  router.post("/threads/:id/runs", async (c) => {
    const raw: unknown = await c.req.json();
    if (
      isRecord(raw) &&
      (raw.text === undefined ||
        (typeof raw.text === "string" && raw.text.trim() === ""))
    ) {
      throw new Fault("TEXT_REQUIRED", 422);
    }
    const input = newRun.parse(raw);
    const run = engine.createRun(c.req.param("id"), input);
    return c.json({ runId: run.id, status: run.status }, 202);
  });

  router.post("/runs/:id/cancel", async (c) => {
    const input = runCancel.parse(await c.req.json());
    const result = await engine.cancelRun(c.req.param("id"), input.version);
    return c.json(result, 202);
  });

  router.get("/runs/:id/turns/:turnId/prompt", (c) => {
    const result = engine.getTurnPrompt(
      c.req.param("id"),
      c.req.param("turnId"),
    );
    return c.json(result);
  });

  router.post("/runs/:id/turns/:turnId/manual-response", async (c) => {
    const input = manualResponse.parse(await c.req.json());
    const result = engine.submitManualResponse(
      c.req.param("id"),
      c.req.param("turnId"),
      input.version,
      input.text,
    );
    return c.json(result, 202);
  });

  router.post("/runs/:id/turns/:turnId/decision", async (c) => {
    const input = turnDecision.parse(await c.req.json());
    const result = engine.decideTurn(
      c.req.param("id"),
      c.req.param("turnId"),
      input.version,
      input.decision,
    );
    return c.json(result, 202);
  });

  return router;
}
