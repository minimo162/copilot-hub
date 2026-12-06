/**
 * 配布 ZIP の展開現物テスト（ネットワーク不要）。
 * 1. ZIP の中身を検査（禁止物：node_modules・.env・DB・会話データ・テスト fixture・demo）
 * 2. OS 一時フォルダ（空白と日本語を含むパス）へ展開
 * 3. 同梱 runtime\node.exe で server\index.cjs を起動（一時データ領域・空きポート・ブラウザなし）
 * 4. health・/・index.html の参照資産・/theme.js・/favicon.svg・未認証 401 を確認
 * 5. プロセス終了と一時フォルダ削除
 * 6. 成功したら SHA-256 を表示し <zip>.sha256 に書く
 */
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { unzipSync } from "fflate";

const root = resolve(import.meta.dirname, "..");
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string };
const zipPath = join(root, "dist/release", `copilot-hub-v${version}-win-x64.zip`);
// 検証前に古い SHA-256 と検証結果を消す（失敗しても前回の「検証済み」の印が残らない）
await rm(`${zipPath}.sha256`, { force: true });
await rm(join(root, "dist/release/verify-zip.json"), { force: true });
if (!existsSync(zipPath)) throw Error(`ZIP がありません: ${zipPath}`);

const results: { check: string; ok: boolean; detail: string }[] = [];
const record = (check: string, ok: boolean, detail = "") => {
  results.push({ check, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${check}${detail ? `  （${detail}）` : ""}`);
};

const zipBytes = await readFile(zipPath);
const entries = unzipSync(new Uint8Array(zipBytes));
const names = Object.keys(entries);

// ---- 1. 中身の検査
const forbidden: [string, RegExp][] = [
  ["node_modules", /(^|\/)node_modules\//],
  [".env", /(^|\/)\.env/i],
  ["DB（*.sqlite・*.db）", /\.(sqlite|sqlite3|db)(-wal|-shm|-journal)?$/i],
  ["会話・データ領域（data/・staging/・memory/・instance-origin）", /^copilot-hub\/(data|staging|memory|edge-profile)\/|instance-origin$/],
  ["テスト fixture（tests/・fixtures/）", /(^|\/)(tests?|fixtures?)\//],
  ["demo", /(^|\/)demo(\/|\.|$)/i],
  ["旧フロー文書（flows/）", /(^|\/)flows\//],
  ["旧設定 tools.json", /config\/tools\.json$/],
];
for (const [label, re] of forbidden) {
  const hits = names.filter((n) => re.test(n));
  record(`ZIP に ${label} が無い`, hits.length === 0, hits.slice(0, 3).join(", "));
}
const required = [
  "copilot-hub/start.cmd",
  "copilot-hub/runtime/node.exe",
  "copilot-hub/server/index.cjs",
  "copilot-hub/RELEASE.json",
  "copilot-hub/web/index.html",
  "copilot-hub/web/theme.js",
  "copilot-hub/web/favicon.svg",
  "copilot-hub/README.md",
  "copilot-hub/SECURITY.md",
  "copilot-hub/docs/setup-guide.md",
  "copilot-hub/docs/design.md",
  "copilot-hub/LICENSES/copilot-hub.txt",
  ...["roles.json", "selectors.ja.json", "models.json", "memory.json"].map((n) => `copilot-hub/config/${n}`),
];
const missing = required.filter((n) => !entries[n]);
record("必須ファイルがそろっている", missing.length === 0, missing.join(", "));
const rel = JSON.parse(new TextDecoder().decode(entries["copilot-hub/RELEASE.json"])) as { version: string; schema: number };
record("RELEASE.json は版一致・schema 2", rel.version === version && rel.schema === 2, `${rel.version} / schema ${rel.schema}`);
// 開発用デモ（?demo= と fixture）が本番バンドルに残っていない
const bundleText = names
  .filter((n) => /^copilot-hub\/web\/.*\.js$/.test(n))
  .map((n) => new TextDecoder().decode(entries[n]))
  .join("\n");
const demoMarks = ["DemoApp", "th-weekly", "?demo="].filter((m) => bundleText.includes(m));
record("Web バンドルに開発用デモ（fixture）が含まれない", demoMarks.length === 0, demoMarks.join(", "));

// ---- 2. 展開（空白と日本語を含むパス）
const work = await mkdtemp(join(tmpdir(), "copilot hub 検証 "));
const appDir = join(work, "展開 先");
const dataDir = join(work, "データ 領域");
let child: ReturnType<typeof spawn> | null = null;
let exitCode: number;
try {
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith("/")) continue;
    const file = join(appDir, ...name.split("/"));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
  }
  const base = join(appDir, "copilot-hub");
  record("一時フォルダ（空白・日本語を含むパス）へ展開", existsSync(join(base, "server", "index.cjs")), base);

  // ---- 3. 起動
  const port = await new Promise<number>((ok, ng) => {
    const s = createServer();
    s.once("error", ng);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => ok(p));
    });
  });
  const origin = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, COPILOT_HUB_DATA_DIR: dataDir, COPILOT_HUB_PORT: String(port), COPILOT_HUB_NO_BROWSER: "1" };
  // ネットワーク不要の確認：プロキシ等の外部設定を引き継がない
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NODE_OPTIONS"]) delete env[k];
  let log = "";
  child = spawn(join(base, "runtime", "node.exe"), [join("server", "index.cjs")], { cwd: base, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (d: Buffer) => (log += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (log += d.toString()));
  const started = Date.now();
  let up = false;
  while (Date.now() - started < 20000) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch(`${origin}/api/v1/health`);
      if (r.ok) {
        up = true;
        break;
      }
    } catch {
      /* 起動待ち */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  record("同梱 node.exe でサーバーが起動", up, up ? `${Date.now() - started} ms` : log.slice(-400));
  if (!up) throw Error("server did not start");
  record("起動ログに起動 URL", log.includes(`copilot-hub ${origin}`), log.trim().split(/\r?\n/)[0] ?? "");

  // ---- 4. 疎通
  const health = await (await fetch(`${origin}/api/v1/health`)).json();
  record("GET /api/v1/health（未認証）が {ok:true}", JSON.stringify(health) === '{"ok":true}', JSON.stringify(health));
  const index = await fetch(`${origin}/`);
  const html = await index.text();
  const csp = index.headers.get("content-security-policy") ?? "";
  record("GET / が 200", index.status === 200, String(index.status));
  record("GET / に CSP default-src 'self'", csp.includes("default-src 'self'"), csp);
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => u.startsWith("/"));
  for (const extra of ["/theme.js", "/favicon.svg"]) if (!refs.includes(extra)) refs.push(extra);
  const expectType: Record<string, RegExp> = { ".js": /javascript/, ".css": /text\/css/, ".svg": /image\/svg\+xml/ };
  for (const u of refs) {
    const r = await fetch(origin + u);
    await r.arrayBuffer();
    const ext = /\.[a-z]+$/.exec(u)?.[0] ?? "";
    const ct = r.headers.get("content-type") ?? "";
    const typeOk = expectType[ext] ? expectType[ext].test(ct) : true;
    record(`GET ${u} が 200・型 ${ct || "—"}`, r.status === 200 && typeOk, String(r.status));
  }
  for (const p of ["/api/v1/threads", "/api/v1/settings", "/api/v1/memory/overview", "/api/v1/events"]) {
    const r = await fetch(origin + p);
    await r.arrayBuffer();
    record(`未認証の ${p} が 401`, r.status === 401, String(r.status));
  }
  const evil = await fetch(`${origin}/api/v1/health`, { headers: { Origin: "http://evil.example" } });
  await evil.arrayBuffer();
  record("他オリジンからの要求は 403", evil.status === 403, String(evil.status));
  exitCode = results.every((r) => r.ok) ? 0 : 1;
} catch (e) {
  record("展開現物テストの実行", false, e instanceof Error ? e.message : String(e));
  exitCode = 1;
} finally {
  // ---- 5. 後始末
  if (child && child.exitCode === null && child.pid) {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      child.kill();
    }
    await new Promise<void>((ok) => {
      if (child?.exitCode !== null) ok();
      else child.once("exit", () => ok());
      setTimeout(ok, 5000);
    });
  }
  record("サーバープロセスを終了", !child || child.exitCode !== null || child.signalCode !== null);
  await rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  record("一時フォルダを削除", !existsSync(work), work);
}
if (!results.every((r) => r.ok)) exitCode = 1;

// ---- 6. SHA-256
if (exitCode === 0) {
  const sha = createHash("sha256").update(zipBytes).digest("hex");
  await writeFile(`${zipPath}.sha256`, `${sha}  ${basename(zipPath)}\n`);
  console.log(`\nZIP     ${zipPath}\nSIZE    ${zipBytes.length} bytes\nSHA-256 ${sha}`);
}
console.log(`\nverify-zip: ${results.filter((r) => r.ok).length}/${results.length} PASS`);
await writeFile(
  join(root, "dist/release/verify-zip.json"),
  JSON.stringify({ zip: basename(zipPath), ok: exitCode === 0, results }, null, 2),
);
process.exit(exitCode);
