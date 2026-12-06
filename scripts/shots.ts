/**
 * 画面の実レンダリングを PNG に撮る（Edge ヘッドレスを CDP で操作。組み込み WebSocket を使用）。
 *
 * 使い方：
 *   実サーバーモード（本番ビルドの dist/app/web を実 API で描画。架空データを投入）：
 *     node scripts/build.ts && npm run shots -- --real --out <保存先>
 *   開発用デモ（fixture）：
 *     npm run dev:web            # 別ターミナルで Vite 開発サーバー
 *     npm run shots -- --base http://localhost:5173
 * 主な引数：
 *   --base <url>          対象のベース URL（既定 http://localhost:5173）
 *   --url <template>      URL の組み立て（既定 "{base}/?demo={state}"。実サーバーなら "{base}/#/{state}" など）
 *   --states a,b@1280+390 撮る状態。"@" の後に幅を + 区切りで個別指定できる（省略時は --widths）
 *   --widths 1280,390     既定の幅
 *   --themes light,dark   配色
 *   --height 900          ビューポートの高さ（内容が長ければ自動で伸ばす。上限 --max-height）
 *   --out <dir>           保存先（既定 dist/shots）
 *   --edge <path>         msedge.exe の場所
 * 出力：<out>/<状態>__<theme>__<幅>.png と、横はみ出し等の検査結果 <out>/report.json
 */

import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { RealServer } from "./shots-seed";

const DEFAULT_STATES = [
  "done@1280+860+390",
  "running@1280+860+390",
  "empty@1280+860+390",
  "direct",
  "planning",
  "degraded",
  "worker-failed",
  "attach-excluded",
  "manual",
  "attention-attach",
  "attention-signin",
  "attention-cdp",
  "attention-limit",
  "cancelled",
  "queued",
  "memory-conflict",
  "memory-applied",
  "memory",
  "memory-local",
  "memory-sync-conflict",
  "memory-inbox",
  "settings",
  "loading",
  "session-expired",
  "reconnecting",
];

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const real = process.argv.includes("--real");
const REAL_STATES = [
  "done@1280+860+390",
  "running@1280+860+390",
  "empty@1280+860+390",
  "direct",
  "manual",
  "attention-attach",
  "memory",
  "settings",
  "drawer@390",
  "thread-delete@1280",
];
let base = arg("base", "http://localhost:5173").replace(/\/$/, "");
const urlTemplate = arg("url", "{base}/?demo={state}");
const widths = arg("widths", "1280,390").split(",").map(Number);
const themes = arg("themes", "light,dark").split(",") as ("light" | "dark")[];
const viewportHeight = Number(arg("height", "900"));
const maxHeight = Number(arg("max-height", "7000"));
const out = resolve(arg("out", join(import.meta.dirname, "..", "dist", "shots")));
const stateSpecs = arg("states", (real ? REAL_STATES : DEFAULT_STATES).join(",")).split(",").filter(Boolean);
const edgePath =
  arg("edge", "") ||
  ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find((p) =>
    existsSync(p),
  );

if (!edgePath) {
  console.error("msedge.exe が見つかりません（--edge で指定してください）");
  process.exit(2);
}

interface CdpMessage {
  id?: number;
  method?: string;
  result?: Record<string, unknown>;
  error?: { message: string };
  sessionId?: string;
  params?: Record<string, unknown>;
}

class Cdp {
  private ws: WebSocket;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private waiters: { method: string; sessionId?: string; resolve: () => void }[] = [];
  private listeners: { method: string; fn: (params: Record<string, unknown>) => void }[] = [];

  on(method: string, fn: (params: Record<string, unknown>) => void): void {
    this.listeners.push({ method, fn });
  }

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as CdpMessage;
      if (msg.id != null) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result ?? {});
      } else if (msg.method) {
        for (const l of this.listeners) if (l.method === msg.method) l.fn(msg.params ?? {});
        this.waiters = this.waiters.filter((w) => {
          if (w.method === msg.method && (w.sessionId === undefined || w.sessionId === msg.sessionId)) {
            w.resolve();
            return false;
          }
          return true;
        });
      }
    });
  }

  static open(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => resolve(new Cdp(ws)));
      ws.addEventListener("error", () => reject(new Error(`CDP に接続できません: ${url}`)));
    });
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  once(method: string, sessionId: string, timeoutMs: number): Promise<void> {
    return Promise.race([
      new Promise<void>((resolve) => this.waiters.push({ method, sessionId, resolve })),
      sleep(timeoutMs).then(() => undefined),
    ]);
  }

  close() {
    this.ws.close();
  }
}

function killTree(proc: ChildProcess | null) {
  if (!proc?.pid) return;
  try {
    execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    /* 既に終了している */
  }
}

async function readDevToolsPort(profile: string): Promise<{ port: number; path: string }> {
  const file = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100; i++) {
    if (existsSync(file)) {
      const [port, path] = readFileSync(file, "utf8").split(/\r?\n/);
      if (port && path) return { port: Number(port), path };
    }
    await sleep(100);
  }
  throw new Error("Edge の DevToolsActivePort を読めませんでした");
}

interface Shot {
  file: string;
  state: string;
  theme: string;
  width: number;
  height: number;
  overflowX: boolean;
  overflowEls: string[];
  cspViolations: string[];
  consoleErrors: string[];
  check?: string;
}

const INSPECT = `(() => {
  const vw = document.documentElement.clientWidth;
  const offenders = [];
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (getComputedStyle(el).position === "fixed") continue;
    if (r.right > vw + 1 || r.left < -1) {
      // 横スクロール容器（表・コード）の中身は容器ごと判定する
      if (el.closest("[hidden], .side, pre, .md pre") || el.parentElement?.closest(".md-table")) continue;
      offenders.push((el.className && typeof el.className === "string" ? "." + el.className.split(" ").join(".") : el.tagName.toLowerCase()) + " " + Math.round(r.left) + "→" + Math.round(r.right));
    }
  }
  const sc = document.querySelector("[data-shot-scroll]");
  return JSON.stringify({
    overflowX: document.documentElement.scrollWidth > vw + 1,
    offenders: offenders.slice(0, 8),
    extra: sc ? Math.max(0, sc.scrollHeight - sc.clientHeight) : 0,
  });
})()`;

let server: RealServer | null = null;

async function main() {
  mkdirSync(out, { recursive: true });
  if (real) {
    if (!existsSync(join(import.meta.dirname, "..", "dist", "app", "web", "index.html"))) throw new Error("dist/app/web がありません。先に node scripts/build.ts を実行してください");
    const { startRealServer } = await import("./shots-seed");
    server = await startRealServer();
    base = server.base;
  }
  const profile = mkdtempSync(join(tmpdir(), "hub-shots-"));
  let edge: ChildProcess | null = null;
  let browser: Cdp | null = null;
  const shots: Shot[] = [];
  const cleanup = () => {
    try {
      browser?.close();
    } catch {
      /* noop */
    }
    killTree(edge);
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 30, retryDelay: 250 });
    } catch {
      /* Edge の終了待ちでロック中なら残る（一時フォルダ） */
    }
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });

  try {
    edge = spawn(
      edgePath as string,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--hide-scrollbars",
        "--force-color-profile=srgb",
        "--lang=ja-JP",
        "about:blank",
      ],
      { stdio: "ignore", windowsHide: true },
    );
    const { port, path } = await readDevToolsPort(profile);
    browser = await Cdp.open(`ws://127.0.0.1:${port}${path}`);
    const { targetId } = (await browser.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
    const { sessionId } = (await browser.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
    const s = (m: string, p: Record<string, unknown> = {}) => (browser as Cdp).send(m, p, sessionId);
    await s("Page.enable");
    await s("Runtime.enable");
    await s("Log.enable");
    // CSP 違反とコンソールエラーを集める（撮影 1 枚ごとに区切る）
    let csp: string[] = [];
    let errors: string[] = [];
    const isCsp = (t: string) => /Content Security Policy|Refused to (load|execute|apply|connect|frame)/i.test(t);
    browser.on("Log.entryAdded", (p) => {
      const e = p.entry as { level?: string; text?: string; source?: string } | undefined;
      const text = e?.text ?? "";
      if (isCsp(text) || e?.source === "security") csp.push(text);
      else if (e?.level === "error") errors.push(text);
    });
    browser.on("Runtime.consoleAPICalled", (p) => {
      if (p.type !== "error") return;
      const text = ((p.args as { value?: unknown; description?: string }[] | undefined) ?? [])
        .map((a) => (typeof a.value === "string" ? a.value : (a.description ?? JSON.stringify(a.value ?? ""))))
        .join(" ");
      if (isCsp(text)) csp.push(text);
      else errors.push(text);
    });
    browser.on("Runtime.exceptionThrown", (p) => {
      const d = p.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
      errors.push(d?.exception?.description ?? d?.text ?? "exception");
    });

    if (real && server) {
      // 一度きりの起動トークンで入る（以後は Cookie のセッションで各画面へ）
      const loaded = browser.once("Page.loadEventFired", sessionId, 15000);
      await s("Page.navigate", { url: `${base}/?shot=boot#token=${server.token}` });
      await loaded;
      await sleep(1500);
    }

    for (const spec of stateSpecs) {
      const [state, ws] = spec.split("@");
      const list = ws ? ws.split("+").map(Number) : widths;
      for (const theme of themes) {
        for (const width of list) {
          await s("Emulation.setDeviceMetricsOverride", { width, height: viewportHeight, deviceScaleFactor: 1, mobile: width < 600 });
          await s("Emulation.setEmulatedMedia", { media: "screen", features: [{ name: "prefers-color-scheme", value: theme }] });
          let url = urlTemplate.replace("{base}", base).replace("{state}", encodeURIComponent(state));
          if (real && server) {
            const route = server.routes[state];
            if (!route) throw new Error(`実サーバーモードに無い状態です: ${state}`);
            server.setSettings({ automation: true, ...route.settings });
            // クエリを変えて毎回フル読み込み（ハッシュだけの遷移では load が来ない）
            url = `${base}/?shot=${encodeURIComponent(`${state}-${theme}-${width}`)}${route.hash}`;
          }
          csp = [];
          errors = [];
          const loaded = browser.once("Page.loadEventFired", sessionId, 15000);
          await s("Page.navigate", { url });
          await loaded;
          await s("Runtime.evaluate", { expression: "document.fonts.ready.then(() => true)", awaitPromise: true });
          await sleep(700);
          const route = real && server ? server.routes[state] : undefined;
          if (route?.action) {
            await s("Runtime.evaluate", { expression: route.action });
            await sleep(500);
          }
          const check = route?.check
            ? (((await s("Runtime.evaluate", { expression: route.check, returnByValue: true })) as { result: { value?: string } }).result.value ?? "")
            : undefined;
          const first = JSON.parse(
            String(((await s("Runtime.evaluate", { expression: INSPECT, returnByValue: true })) as { result: { value: string } }).result.value),
          ) as { overflowX: boolean; offenders: string[]; extra: number };
          const height = Math.min(maxHeight, viewportHeight + first.extra);
          if (height !== viewportHeight) {
            await s("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
            await sleep(400);
          }
          const shot = (await s("Page.captureScreenshot", { format: "png" })) as { data: string };
          const file = join(out, `${state}__${theme}__${width}.png`);
          writeFileSync(file, Buffer.from(shot.data, "base64"));
          shots.push({ file, state, theme, width, height, overflowX: first.overflowX, overflowEls: first.offenders, cspViolations: [...csp], consoleErrors: [...errors], check });
          const flag = first.overflowX || first.offenders.length || csp.length ? "!!" : "ok";
          console.log(
            `${flag} ${state}__${theme}__${width}.png (${width}x${height})${first.offenders.length ? `  はみ出し: ${first.offenders.join(" / ")}` : ""}${csp.length ? `  CSP: ${csp.length}` : ""}${errors.length ? `  console.error: ${errors.length}` : ""}${check ? `  確認: ${check}` : ""}`,
          );
        }
      }
    }
    const totals = {
      shots: shots.length,
      cspViolations: shots.reduce((n, x) => n + x.cspViolations.length, 0),
      overflowShots: shots.filter((x) => x.overflowX || x.overflowEls.length > 0).length,
      consoleErrors: shots.reduce((n, x) => n + x.consoleErrors.length, 0),
    };
    writeFileSync(
      join(out, "report.json"),
      JSON.stringify({ mode: real ? "real-server" : "demo", base: real ? "(一時サーバー)" : base, at: new Date().toISOString(), totals, shots: shots.map((x) => ({ ...x, file: x.file.split(/[\\/]/).pop() })) }, null, 2),
    );
    try {
      await browser.send("Browser.close");
    } catch {
      /* 既に閉じている */
    }
  } finally {
    await sleep(300);
    cleanup();
    // Edge の子プロセスが終わるまでプロファイルが掴まれていることがあるので、消えるまで待って削除する
    for (let n = 0; n < 60 && existsSync(profile); n++) {
      try {
        rmSync(profile, { recursive: true, force: true });
      } catch {
        await sleep(250);
      }
    }
    if (existsSync(profile)) console.error(`一時プロファイルを削除できませんでした: ${profile}`);
    await server?.close().catch(() => undefined);
  }
  const bad = shots.filter((x) => x.overflowX || x.overflowEls.length > 0);
  console.log(`\n撮影 ${shots.length} 枚 → ${out}${bad.length ? `／横はみ出しの疑い ${bad.length} 枚` : "／横はみ出しなし"}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
