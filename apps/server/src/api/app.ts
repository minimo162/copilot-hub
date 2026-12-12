import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { bodyLimit } from "hono/body-limit";
import { serveStatic } from "@hono/node-server/serve-static";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  newThread,
  sessionExchange,
  settingsPatchSchema,
  settingsSchema,
  type FileEntry,
  type MemoryProposal,
  type Msg,
  type RunStatus,
  type Settings,
  type SyncState,
  type Thread,
  type ThreadSummary,
} from "@hub/contracts";
import { Fault, uid, type Store } from "../db/store";
import type { Engine } from "../engine/engine";
import type { DriverStatus } from "../ports";
import { runsRoutes } from "./runs";

export const APP_VERSION = "1.0.2";

export const token = (): string => randomBytes(32).toString("base64url");

/**
 * `COPILOT_HUB_NO_BROWSER=1` かつ `COPILOT_HUB_PRINT_LAUNCH_URL=1` のときだけ
 * 標準出力用の `launch-url` 行を返す純関数。
 */
export function formatLaunchUrlLine(
  origin: string,
  launchToken: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  if (
    env.COPILOT_HUB_NO_BROWSER === "1" &&
    env.COPILOT_HUB_PRINT_LAUNCH_URL === "1"
  ) {
    return `launch-url ${origin}/#token=${launchToken}`;
  }
  return null;
}

export interface AppDeps {
  engine: Engine;
  db: Store;
  webDir: string;
  /** データ保存場所（認証済み health で返す） */
  dataDir: string;
  origin: string;
  launchToken: string;
  memoryRouter?: Hono;
  connectCdp?: () => Promise<DriverStatus>;
  setSettings?: (next: Settings) => Settings;
  version?: string;
}

const ATTACHMENT_UPLOAD_RE = /^\/api\/v1\/threads\/[^/]+\/attachments$/;

/** サイドバーに出す未終了 run の優先順 */
const ACTIVE_PRIORITY: readonly RunStatus[] = [
  "needs_attention",
  "waiting_user",
  "running",
  "queued",
];

export function application(deps: AppDeps): Hono {
  const app = new Hono();
  const { engine, db, webDir, origin } = deps;
  let launchToken = deps.launchToken;
  let settingsStatusSeq = 0;
  const expires = Date.now() + 60000;
  const sessions = new Map<
    string,
    { csrf: string; until: number; absolute: number }
  >();

  const saveSettings =
    deps.setSettings ??
    ((next: Settings) => {
      db.put("settings", { id: "user", value: next });
      return next;
    });

  const session = (c: Context, touch = true) => {
    const k = getCookie(c, "hub") ?? "";
    const s = sessions.get(k);
    if (s && s.until > Date.now()) {
      if (touch) s.until = Math.min(s.absolute, Date.now() + 4 * 3600000);
      return s;
    }
    sessions.delete(k);
    return undefined;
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
        ...(e.current !== undefined ? { current: e.current } : {}),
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

    const o = c.req.header("Origin");
    const write = !["GET", "HEAD"].includes(c.req.method);
    if (
      c.req.header("Host") !== new URL(origin).host ||
      ((write || o !== undefined) && o !== origin)
    ) {
      throw new Fault("ORIGIN_DENIED", 403);
    }
    await next();
  });

  // 添付アップロード以外の /api/* は 1 MiB 上限を維持（CONTRACT §4・§5）
  const defaultBodyLimit = bodyLimit({
    maxSize: 1024 * 1024,
    onError: () => {
      throw new Fault("BODY_TOO_LARGE", 422);
    },
  });
  app.use("/api/*", async (c, next) => {
    if (c.req.method === "POST" && ATTACHMENT_UPLOAD_RE.test(c.req.path)) {
      await next();
      return;
    }
    return defaultBodyLimit(c, next);
  });

  const api = new Hono();

  api.post("/session", async (c) => {
    const b = sessionExchange.parse(await c.req.json());
    if (!launchToken || Date.now() > expires || launchToken !== b.token) {
      throw new Fault("TOKEN_EXPIRED", 401);
    }
    launchToken = "";
    const k = token();
    const s = {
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

  api.get("/health", async (c) => {
    if (!session(c)) {
      return c.json({ ok: true as const });
    }
    const s = engine.settings();
    const status = await engine.driverStatus();
    const device = db.get<{ name: string }>("meta", "device")?.name ?? "";
    return c.json({
      ok: true as const,
      version: deps.version ?? APP_VERSION,
      device,
      dataDir: deps.dataDir,
      automation: s.automation,
      cdp: {
        state: status.state,
        target: status.target,
      },
      queue: engine.queuedRunCount(),
      workers: {
        open: status.openWorkers ?? engine.openWorkerCount(),
      },
    });
  });

  api.use("*", async (c, next) => {
    const s = session(c);
    if (!s) throw new Fault("SESSION_REQUIRED", 401);
    if (c.req.method !== "GET" && c.req.header("X-CSRF-Token") !== s.csrf) {
      throw new Fault("CSRF_DENIED", 403);
    }
    await next();
  });

  api.get("/session", (c) => c.json({ csrf: session(c)!.csrf }));

  api.post("/cdp/connect", async (c) => {
    const s = engine.settings();
    const hasCopilot =
      s.automation && (s.accountKind === "personal" || Boolean(s.account.trim()));
    const hasSite = Boolean(s.site.trim()) && Boolean(s.account.trim());
    if (!hasCopilot && !hasSite) {
      throw new Fault("SETUP_REQUIRED", 409);
    }
    const status = deps.connectCdp
      ? await deps.connectCdp()
      : await engine.driverStatus();
    db.event("cdp.status", { state: status.state });
    return c.json(
      {
        state: status.state,
        target: status.target,
        ...(status.detail !== undefined ? { detail: status.detail } : {}),
      },
      202,
    );
  });

  api.get("/threads", (c) => {
    // カーソルは一覧より先に読む（間に起きたイベントを取りこぼさない。重複は UI 側で冪等）
    const cursor = db.cursor();
    // 未終了 run の状態をスレッドごとに 1 つ選ぶ（サイドバーの状態印。CONTRACT §5）
    const active = new Map<string, RunStatus>();
    for (const r of db.all<{ threadId: string; status: RunStatus }>("run")) {
      const rank = ACTIVE_PRIORITY.indexOf(r.status);
      if (rank < 0) continue;
      const cur = active.get(r.threadId);
      if (cur === undefined || rank < ACTIVE_PRIORITY.indexOf(cur)) {
        active.set(r.threadId, r.status);
      }
    }
    const threads: ThreadSummary[] = db
      .all<Thread>("thread")
      .sort((a, b) => b.created - a.created)
      .map((t) => ({ ...t, activeStatus: active.get(t.id) ?? null }));
    return c.json({ threads, cursor });
  });

  api.post("/threads", async (c) => {
    const b = newThread.parse(await c.req.json());
    const created = db.tx(() => {
      const t: Thread = db.put("thread", {
        id: uid(),
        title: b.title ?? "新しいスレッド",
        created: Date.now(),
      });
      db.event("thread.updated", { threadId: t.id });
      return t;
    });
    return c.json(created, 201);
  });

  api.get("/threads/:id", (c) => {
    const id = c.req.param("id");
    const cursor = db.cursor();
    return c.json({
      thread: db.need<Thread>("thread", id),
      messages: db.all<Msg>("message").filter((m) => m.threadId === id),
      runs: engine.listRunViews(id),
      proposals: db
        .all<MemoryProposal>("proposal")
        .filter((p) => p.threadId === id),
      drafts: engine.staging.listDrafts(id),
      cursor,
    });
  });

  api.delete("/threads/:id", (c) => {
    const res = engine.deleteThread(c.req.param("id"));
    return c.json(res);
  });

  // Run・添付ルート
  api.route("/", runsRoutes(engine));

  // 長期記憶・同期ルート（N3 提供、CONTRACT §12-8）
  if (deps.memoryRouter) {
    api.route("/", deps.memoryRouter);
  }

  api.get("/settings", (c) => c.json(engine.settings()));

  api.patch("/settings", async (c) => {
    const raw: unknown = await c.req.json();
    const prepared =
      typeof raw === "object" &&
      raw !== null &&
      !Array.isArray(raw) &&
      typeof (raw as Record<string, unknown>).baseFolder === "string"
        ? {
            ...(raw as Record<string, unknown>),
            baseFolder: (
              (raw as Record<string, unknown>).baseFolder as string
            ).replace(/^\/+|\/+$/g, ""),
          }
        : raw;
    const parsedPatch = settingsPatchSchema.parse(prepared);
    const old = engine.settings();
    const next = settingsSchema.parse({ ...old, ...parsedPatch });

    if (engine.isBusy()) {
      throw new Fault("QUEUE_BUSY", 409);
    }

    const syncState = db.get<SyncState>("sync", "sync");
    const hasSynced =
      Boolean(syncState?.last) ||
      db.all<FileEntry>("file").some((f) => Boolean(f.etag)) ||
      db.all("conflict").length > 0;

    if (
      hasSynced &&
      (next.account !== old.account ||
        (old.site &&
          (next.site !== old.site ||
            next.library !== old.library ||
            next.baseFolder !== old.baseFolder)))
    ) {
      throw new Fault("USE_SEPARATE_DATA_DIRECTORY", 409);
    }

    const saved = saveSettings(next);
    db.event("settings.changed", {});
    const statusSeq = ++settingsStatusSeq;
    void engine
      .driverStatus()
      .then((status) => {
        if (statusSeq !== settingsStatusSeq) return;
        db.event("cdp.status", { state: status.state });
      })
      .catch(() => {
        // driverStatus の再評価失敗や DB 終了後の書き込み失敗で設定保存自体は落とさない
      });
    return c.json(saved);
  });

  api.get("/events", (c) => {
    const raw = c.req.header("Last-Event-ID") ?? c.req.query("after") ?? "0";
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      throw new Fault("INVALID_CURSOR", 422);
    }
    let cursor = Number(raw);
    if (!db.canReplay(cursor)) return c.body(null, 204);

    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      let beat = Date.now();
      while (!stream.aborted && session(c, false)) {
        if (!db.canReplay(cursor)) break;
        const rows = db.since(cursor);
        for (const row of rows) {
          cursor = row.id;
          await stream.writeSSE({
            id: String(cursor),
            event: row.kind,
            data: row.body,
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
      root: webDir,
      rewriteRequestPath: (path) => (path === "/" ? "/index.html" : path),
    }),
  );

  return app;
}
