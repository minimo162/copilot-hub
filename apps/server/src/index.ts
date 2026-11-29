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
import { CDP } from "./cdp/client";
import { Store } from "./db/store";
import { Library } from "./memory/library";
import { Engine } from "./queue/engine";
import { application, token } from "./api/app";
const base = resolve(__dirname, ".."),
  env = process.env;
const folder = resolve(
  env.COPILOT_HUB_DATA_DIR ?? join(env.LOCALAPPDATA!, "copilot-hub", "data"),
);
function checked(p: string) {
  if (p.startsWith("\\\\")) throw Error("UNC_DATA_DIR");
  for (const root of [
    env.OneDrive,
    env.OneDriveCommercial,
    env.OneDriveConsumer,
  ].filter(Boolean) as string[]) {
    const d = relative(
      existsSync(root) ? realpathSync.native(root) : resolve(root),
      p,
    );
    if (!d || (d.split(sep)[0] !== ".." && !isAbsolute(d)))
      throw Error("CLOUD_DATA_DIR");
  }
}
checked(folder);
let ancestor = folder;
while (!existsSync(ancestor)) ancestor = dirname(ancestor);
checked(resolve(realpathSync.native(ancestor), relative(ancestor, folder)));
mkdirSync(folder, { recursive: true });
checked(realpathSync.native(folder));
const port = Number(env.COPILOT_HUB_PORT ?? 43127),
  origin = "http://127.0.0.1:" + port,
  key = token();
const edge = [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA]
  .filter(Boolean)
  .map((p) => join(p!, "Microsoft", "Edge", "Application", "msedge.exe"))
  .find(existsSync);
function openExisting() {
  let existing: URL;
  try {
    existing = new URL(readFileSync(join(folder, "instance-origin"), "utf8"));
    if (existing.protocol !== "http:" || existing.hostname !== "127.0.0.1")
      throw Error();
  } catch {
    console.error("起動中のウィンドウを開いてください。");
    return;
  }
  console.info("起動中のウィンドウを開いてください。 " + existing.origin);
  if (edge && env.COPILOT_HUB_NO_BROWSER !== "1")
    spawn(edge, [existing.origin], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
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
const db = new Store(join(folder, "hub.sqlite")),
  mem = new Library(db, join(folder, "memory")),
  engine = new Engine(db, mem, join(base, "config"));
const server = serve(
  {
    fetch: application(engine, join(base, "web"), origin, key).fetch,
    hostname: "127.0.0.1",
    port,
  },
  async () => {
    writeFileSync(join(folder, "instance-origin"), origin);
    engine.start();
    console.log("copilot-hub " + origin);
    if (env.COPILOT_HUB_NO_BROWSER === "1") return;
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
    const s = engine.settings();
    if (s.automation) {
      const flags = [
        "--user-data-dir=" +
          join(env.LOCALAPPDATA!, "copilot-hub", "edge-profile"),
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=" + s.cdpPort,
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-background-timer-throttling",
        "--new-window",
      ];
      let targets: Awaited<ReturnType<typeof CDP.targets>> = [];
      try {
        targets = await CDP.targets(s);
      } catch (e) {
        if (
          (e as { cause?: { code?: string } }).cause?.code !== "ECONNREFUSED"
        ) {
          console.error("専用 Edge の接続状態を確認してください。");
          return;
        }
      }
      for (const url of new Set([s.copilotUrl, s.site].filter(Boolean))) {
        const matches = CDP.matches(targets, url);
        if (matches.length > 1)
          console.error("専用 Edge の重複タブを閉じてください。 " + url);
        if (matches.length) continue;
        spawn(edge, [...flags, url], {
          detached: true,
          windowsHide: true,
          stdio: "ignore",
        }).unref();
      }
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
