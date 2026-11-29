import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { bodyLimit } from "hono/body-limit";
import { serveStatic } from "@hono/node-server/serve-static";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  newRun,
  proposal,
  decision,
  version,
  manual,
  runControl,
  tool,
  settingsSchema,
} from "@hub/contracts";
import {
  Engine,
  type Run,
  type Msg,
  type Thread,
  type Approval,
} from "../queue/engine";
import {
  digest,
  type FileEntry,
  type Conflict,
  type Proposal,
} from "../memory/library";
import { Fault, uid } from "../db/store";
export const token = () => randomBytes(32).toString("base64url");
export function application(
  engine: Engine,
  web: string,
  origin: string,
  launchToken: string,
) {
  const app = new Hono(),
    db = engine.db,
    mem = engine.mem,
    expires = Date.now() + 60000,
    sessions = new Map<
      string,
      { csrf: string; until: number; absolute: number }
    >();
  const session = (c: Context, touch = true) => {
    const k = getCookie(c, "hub") ?? "",
      s = sessions.get(k);
    if (s && s.until > Date.now()) {
      if (touch) s.until = Math.min(s.absolute, Date.now() + 4 * 3600000);
      return s;
    }
    sessions.delete(k);
  };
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
  app.use("*", async (c, next) => {
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const o = c.req.header("Origin"),
      write = !["GET", "HEAD"].includes(c.req.method);
    if (
      c.req.header("Host") !== new URL(origin).host ||
      ((write || o !== undefined) && o !== origin)
    )
      throw new Fault("ORIGIN_DENIED", 403);
    await next();
  });
  app.use(
    "/api/*",
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: () => {
        throw new Fault("BODY_TOO_LARGE", 422);
      },
    }),
  );
  const api = new Hono();
  api.post("/session", async (c) => {
    const b = z.strictObject({ token: z.string() }).parse(await c.req.json());
    if (!launchToken || Date.now() > expires || launchToken !== b.token)
      throw new Fault("TOKEN_EXPIRED", 401);
    launchToken = "";
    const k = token(),
      s = {
        csrf: token(),
        absolute: Date.now() + 24 * 3600000,
        until: Date.now() + 4 * 3600000,
      };
    sessions.set(k, s);
    setCookie(c, "hub", k, {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: 86400,
    });
    return c.json({ csrf: s.csrf });
  });
  api.get("/health", (c) =>
    c.json(
      session(c)
        ? {
            ok: true,
            demoReady: !!(engine.settings().site && engine.settings().account.trim()),
            device: db.get<{ name: string }>("meta", "device")?.name,
            target: (engine.settings().automation || engine.settings().site)
              ? "127.0.0.1:" + engine.settings().cdpPort
              : "",
            cdp: engine.connection,
            queue: db.all<Run>("run").filter((r) => r.status === "queued")
              .length,
            flowLastSuccess:
              db.get<{ time: number }>("meta", "flowSuccess")?.time ?? null,
          }
        : { ok: true },
    ),
  );
  api.use("*", async (c, next) => {
    const s = session(c);
    if (!s) throw new Fault("SESSION_REQUIRED", 401);
    if (c.req.method !== "GET" && c.req.header("X-CSRF-Token") !== s.csrf)
      throw new Fault("CSRF_DENIED", 403);
    await next();
  });
  api.get("/session", (c) => c.json({ csrf: session(c)!.csrf }));
  api.get("/threads", (c) =>
    c.json({
      threads: db.all<Thread>("thread").sort((a, b) => b.created - a.created),
      cursor: db.cursor(),
    }),
  );
  api.post("/threads", async (c) => {
    const b = z
      .strictObject({ title: z.string().trim().min(1).max(120).optional() })
      .parse(await c.req.json());
    return c.json(
      db.tx(() => {
        const t = db.put("thread", {
          id: uid(),
          title: b.title ?? "新しいスレッド",
          created: Date.now(),
        });
        db.event("run.stage", { threadId: t.id });
        return t;
      }),
      201,
    );
  });
  api.get("/threads/:id", (c) => {
    const id = c.req.param("id");
    return c.json({
      thread: db.need<Thread>("thread", id),
      messages: db.all<Msg>("message").filter((m) => m.threadId === id),
      runs: db
        .all<Run>("run")
        .filter((r) => r.threadId === id)
        .map(({ prompt, ...run }) => run),
      approvals: db.all<Approval>("approval").filter((a) => a.threadId === id),
      cursor: db.cursor(),
    });
  });
  api.get("/runs/:id/prompt", (c) => {
    const run = engine.control(
      c.req.param("id"),
      Number(c.req.query("version")),
      c.req.query("stage") ?? "",
    );
    return c.json({ prompt: run.prompt });
  });
  api.delete("/threads/:id", (c) => {
    const id = c.req.param("id");
    db.tx(() => {
      db.need("thread", id);
      for (const k of ["run", "message", "approval"])
        for (const x of db
          .all<Run | Approval>(k)
          .filter((x) => x.threadId === id)) {
          if (
            k !== "message" &&
            !["done", "cancelled", "failed", "rejected"].includes(x.status)
          )
            throw new Fault("THREAD_BUSY");
          if (k === "run")
            for (const sub of ["stage", "conversation"])
              for (const y of db
                .all<{ id: string }>(sub)
                .filter((y) => y.id.startsWith(x.id + "/")))
                db.del(sub, y.id);
          db.del(k, x.id);
        }
      db.del("thread", id);
      db.event("run.stage", { threadId: id, deleted: true });
    });
    return c.json({ id });
  });
  api.post("/threads/:id/runs", async (c) => {
    const b = newRun.parse(await c.req.json());
    const r = db.tx(() => engine.create(c.req.param("id"), b));
    return c.json({ runId: r.id, status: r.status }, 202);
  });
  api.post("/runs/:id/:action", async (c) => {
    const action = c.req.param("action"),
      body = await c.req.json();
    if (action === "resume" && body?.requestId) {
      const b = runControl.extend({ requestId: z.string() }).parse(body);
      const r = db.need<Run>("run", c.req.param("id")),
        a = db.need<Approval>("approval", b.requestId);
      if (r.stage !== b.stage || r.version !== b.version || a.runId !== r.id)
        throw new Fault("RUN_CHANGED");
      return c.json(engine.tools.recheck(b.requestId), 202);
    }
    const b =
      action === "manual-response"
        ? manual.parse(body)
        : runControl.parse(body);
    const result = db.tx(() => {
      const r = engine.control(c.req.param("id"), b.version, b.stage);
      if (action === "discard" && r.status === "needs_attention")
        engine.change(r, "cancelled");
      else if (action === "cancel") {
        if (r.status === "running") {
          r.cancel = true;
          db.put("run", r);
        } else if (r.sent && r.status === "needs_attention")
          throw new Fault("CONFIRM_REMOTE_STATE");
        else engine.change(r, "cancelled");
      } else if (action === "manual-response")
        engine.manual(r, manual.parse(b).text);
      else if (
        action === "resume" &&
        ["waiting_user", "needs_attention"].includes(r.status)
      ) {
        r.cancel = false;
        r.sent = false;
        engine.change(r, "queued");
      } else throw new Fault("INVALID_STATE");
      return { runId: r.id, status: r.status };
    });
    mem.flush();
    return c.json(result, 202);
  });
  api.get("/memory/tree", (c) =>
    c.json({
      files: mem.list().map(({ text, ...f }) => ({ ...f, hash: digest(text) })),
      proposals: db
        .all<Proposal>("proposal")
        .filter((p) => p.status === "pending"),
    }),
  );
  api.get("/memory/file", (c) => {
    const f = db.need<FileEntry>(
      "file",
      c.req.query("id") ?? c.req.query("fileId") ?? "",
    );
    return c.json({ ...f, hash: digest(f.text) });
  });
  api.post("/memory/proposals", async (c) => {
    const b = proposal.parse(await c.req.json());
    return c.json(
      db.tx(() => mem.propose(b.fileId, b.baseHash, b.proposedText)),
      202,
    );
  });
  api.post("/memory/proposals/:id/decision", async (c) => {
    const b = z
      .strictObject({
        decision: z.enum(["approve", "reject"]),
        expectedHash: z.string(),
      })
      .parse(await c.req.json());
    const r = db.tx(() =>
      mem.decide(c.req.param("id"), b.decision, b.expectedHash),
    );
    mem.flush();
    return c.json(r);
  });
  api.post("/approvals/:id/decision", async (c) => {
    const b = z
      .strictObject({
        decision,
        expectedHash: z.string(),
        version,
        tool: tool.optional(),
      })
      .parse(await c.req.json());
    return c.json(
      db.tx(() =>
        engine.tools.approve(
          c.req.param("id"),
          b.decision,
          b.version,
          b.expectedHash,
          b.tool,
        ),
      ),
    );
  });
  api.post("/approvals/:id/recheck", (c) => {
    const a = engine.tools.recheck(c.req.param("id"));
    return c.json({ id: a.id }, 202);
  });
  api.get("/sync/status", (c) =>
    c.json({
      ...engine.syncState(),
      conflicts: db.all<Conflict>("conflict"),
      pending: mem.list().filter((f) => f.dirty || !f.etag).length,
    }),
  );
  api.post("/sync/init-folders", async (c) => {
    if (engine.busy) throw new Fault("QUEUE_BUSY");
    engine.busy = true;
    try {
      return c.json(await engine.connected((sp) => sp.initFolders()));
    } finally {
      engine.busy = false;
    }
  });
  api.post("/sync", (c) => {
    const s = engine.syncState();
    return c.json(
      s.status === "running"
        ? s
        : engine.syncChange({ status: "queued", next: 0 }),
      202,
    );
  });
  api.post("/sync/conflicts/:id/resolve", async (c) => {
    const b = z
      .strictObject({
        choice: z.enum(["local", "remote"]),
        expectedHash: z.string(),
        etag: z.string(),
      })
      .parse(await c.req.json());
    await engine.resolveConflict(
      c.req.param("id"),
      b.choice,
      b.expectedHash,
      b.etag,
    );
    return c.json({ ok: true }, 202);
  });
  api.get("/settings", (c) => c.json(engine.settings()));
  api.patch("/settings", async (c) => {
    const patch = z.record(z.string(), z.unknown()).parse(await c.req.json());
    if (typeof patch.baseFolder === "string") patch.baseFolder = patch.baseFolder.replace(/^\/+|\/+$/g, "");
    const s = settingsSchema.parse({ ...engine.settings(), ...patch });
    if (engine.busy) throw new Fault("QUEUE_BUSY");
    const old = engine.settings();
    const hasSynced =
      engine.syncState().last ||
      mem.list().some((f) => f.etag) ||
      db.all("conflict").length;
    if (
      (s.account !== old.account && (hasSynced || db.all("approval").length)) ||
      (old.site && hasSynced && (s.site !== old.site || s.library !== old.library || s.baseFolder !== old.baseFolder))
    )
      throw new Fault("USE_SEPARATE_DATA_DIRECTORY");
    return c.json(engine.setSettings(s));
  });
  api.get("/events", (c) => {
    const raw = c.req.header("Last-Event-ID") ?? c.req.query("after") ?? "0";
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
      throw new Fault("INVALID_CURSOR", 422);
    let cursor = Number(raw);
    if (!db.canReplay(cursor)) return c.body(null, 204);
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      let beat = Date.now();
      while (!stream.aborted && session(c, false)) {
        if (!db.canReplay(cursor)) break;
        const rows = db.since(cursor);
        for (const row of rows) {
          cursor = Number(row.id);
          await stream.writeSSE({
            id: String(cursor),
            event: String(row.kind),
            data: String(row.body),
          });
          beat = Date.now();
        }
        if (Date.now() - beat >= 15000) {
          await stream.write(": heartbeat\n\n");
          beat = Date.now();
        }
        await stream.sleep(150);
      }
    });
  });
  app.route("/api/v1", api);
  app.use(
    "*",
    serveStatic({
      root: web,
      rewriteRequestPath: (path) => (path === "/" ? "/index.html" : path),
    }),
  );
  return app;
}
