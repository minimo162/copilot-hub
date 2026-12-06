import {
  realpathSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { resolve, dirname, relative, join, isAbsolute, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { serve } from "@hono/node-server";
import { settingsSchema, type Settings } from "@hub/contracts";
import { createCopilotDriver } from "./cdp/driver";
import { openWorkspace } from "./cdp/edge";
import { MemoryService } from "./memory/service";
import { SyncService } from "./memory/sync";
import { memoryRoutes } from "./api/memory";
import { Store, uid } from "./db/store";
import { migrate } from "./db/migrate";
import { Engine } from "./engine/engine";
import { application, formatLaunchUrlLine, token } from "./api/app";

const base = resolve(__dirname, "..");
const env = process.env;
const folder = resolve(
  env.COPILOT_HUB_DATA_DIR ?? join(env.LOCALAPPDATA ?? ".", "copilot-hub", "data"),
);

function checked(p: string): void {
  if (p.startsWith("\\\\")) throw Error("UNC_DATA_DIR");
  for (const root of [
    env.OneDrive,
    env.OneDriveCommercial,
    env.OneDriveConsumer,
  ].filter((x): x is string => Boolean(x))) {
    const d = relative(
      existsSync(root) ? realpathSync.native(root) : resolve(root),
      p,
    );
    if (!d || (d.split(sep)[0] !== ".." && !isAbsolute(d))) {
      throw Error("CLOUD_DATA_DIR");
    }
  }
}

checked(folder);
let ancestor = folder;
while (!existsSync(ancestor)) ancestor = dirname(ancestor);
checked(resolve(realpathSync.native(ancestor), relative(ancestor, folder)));
mkdirSync(folder, { recursive: true });
checked(realpathSync.native(folder));

const port = Number(env.COPILOT_HUB_PORT ?? 43127);
const origin = "http://127.0.0.1:" + port;
const key = token();

const edge = [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA]
  .filter((p): p is string => Boolean(p))
  .map((p) => join(p, "Microsoft", "Edge", "Application", "msedge.exe"))
  .find(existsSync);

function openExisting(): void {
  let existing: URL;
  try {
    existing = new URL(readFileSync(join(folder, "instance-origin"), "utf8"));
    if (existing.protocol !== "http:" || existing.hostname !== "127.0.0.1") {
      throw Error();
    }
  } catch {
    console.error("起動中のウィンドウを開いてください。");
    return;
  }
  console.info("起動中のウィンドウを開いてください。 " + existing.origin);
  if (edge && env.COPILOT_HUB_NO_BROWSER !== "1") {
    spawn(edge, [existing.origin], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
  }
}

// Hold a separate SQLite write lock for the lifetime of the process. A crash releases it.
const instance = new DatabaseSync(join(folder, "instance.sqlite"));
try {
  instance.exec(
    "CREATE TABLE IF NOT EXISTS instance (id INTEGER); BEGIN IMMEDIATE",
  );
} catch (e) {
  if (![5, 6].includes((e as { errcode: number }).errcode)) throw e;
  openExisting();
  process.exit(0);
}

const configDir = join(base, "config");
const db = new Store(join(folder, "hub.sqlite"));
migrate(db);
if (!db.get("meta", "device")) {
  db.put("meta", { id: "device", name: uid().slice(0, 8) });
}

const getSettings = (): Settings =>
  settingsSchema.parse(
    db.get<{ value: unknown }>("settings", "user")?.value ?? {},
  );

const memory = new MemoryService(db, join(folder, "memory"), configDir);
const sync = new SyncService(db, memory, getSettings);
const driver = createCopilotDriver({
  settings: getSettings,
  configDir,
  onStatus: (s) => {
    db.event("cdp.status", { state: s.state });
  },
});

const engine = new Engine({
  db,
  driver,
  memory,
  configDir,
  stagingDir: join(folder, "staging"),
  settings: getSettings,
});

const app = application({
  engine,
  db,
  webDir: join(base, "web"),
  dataDir: folder,
  origin,
  launchToken: key,
  memoryRouter: memoryRoutes({ db, memory, sync, settings: getSettings }),
  connectCdp: async () => {
    const s = getSettings();
    if (edge) {
      await openWorkspace(edge, s);
    }
    return driver.status();
  },
});

const server = serve(
  {
    fetch: app.fetch,
    hostname: "127.0.0.1",
    port,
  },
  () => {
    writeFileSync(join(folder, "instance-origin"), origin);
    console.log("copilot-hub " + origin);

    if (env.COPILOT_HUB_NO_BROWSER === "1") {
      const launchLine = formatLaunchUrlLine(origin, key, env);
      if (launchLine) {
        console.log(launchLine);
      }
      engine.start();
      sync.start();
      return;
    }
    if (!edge) {
      console.error("Edge executable unavailable");
      server.close();
      process.exitCode = 1;
      return;
    }
    spawn(edge, [origin + "/#token=" + key], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();

    // openWorkspace の完了・失敗を待たずにエンジンと同期を必ず開始する
    engine.start();
    sync.start();

    const s = getSettings();
    if (s.automation || s.site) {
      void openWorkspace(edge, s)
        .then(() => driver.status())
        .then((st) => {
          db.event("cdp.status", { state: st.state });
        })
        .catch((error: unknown) => {
          console.error(error instanceof Error ? error.message : "CDP_OFFLINE");
          db.event("cdp.status", { state: "offline" });
        });
    }
  },
);

server.on("error", (e) => {
  console.error(
    (e as NodeJS.ErrnoException).code === "EADDRINUSE"
      ? "既存のウィンドウを開いてください"
      : e.message,
  );
  process.exitCode = 1;
});

const shutdown = () => {
  void (async () => {
    sync.stop();
    await engine.stop().catch(() => undefined);
    await driver.closeAllWorkers().catch(() => 0);
    server.close();
  })();
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
