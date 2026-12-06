/**
 * 配布 ZIP を作る：dist/app（build の成果物）＋公式署名の node.exe＋ライセンス＋docs。
 * 出力：dist/release/copilot-hub-v<版>-win-x64.zip（展開すると copilot-hub/ 1 フォルダ）。
 * Node.js 公式の SHASUMS256.txt と LICENSE は dist/.cache に保存し、2 回目以降はオフラインでも作れる。
 */
import { resolve, join, relative, sep } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, readdir, copyFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { zipSync } from "fflate";

const root = resolve(import.meta.dirname, "..");
const out = join(root, "dist/app");
const release = join(root, "dist/release");
const cache = join(root, "dist/.cache", process.version);

if (process.arch !== "x64" || process.platform !== "win32" || !process.version.startsWith("v24.")) {
  throw Error("Windows x64 Node.js 24 required");
}
if (!existsSync(join(out, "server/index.cjs")) || !existsSync(join(out, "web/index.html"))) {
  throw Error("dist/app がありません。先に node scripts/build.ts を実行してください");
}
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string };

/** 取得結果を dist/.cache に保存（公開ホストのみ。2 回目以降はキャッシュを使う） */
async function cached(name: string, url: string): Promise<string> {
  const file = join(cache, name);
  if (existsSync(file)) return readFile(file, "utf8");
  const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw Error(`Download failed ${r.status}: ${url}`);
  const text = await r.text();
  await mkdir(cache, { recursive: true });
  await writeFile(file, text);
  return text;
}

// 同梱する node.exe は、実行中の公式配布物そのもの（SHA-256 と Authenticode 署名を照合）
const runtime = await readFile(process.execPath);
const sha = createHash("sha256").update(runtime).digest("hex");
const checks = await cached("SHASUMS256.txt", `https://nodejs.org/dist/${process.version}/SHASUMS256.txt`);
if (!checks.split(/\r?\n/).includes(`${sha}  win-x64/node.exe`)) throw Error("Node.js SHA-256 mismatch");
execFileSync(
  "powershell.exe",
  ["-NoProfile", "-NonInteractive", "-Command", "if ((Get-AuthenticodeSignature -LiteralPath $env:HUB_NODE_TO_VERIFY).Status -ne 'Valid'){exit 1}"],
  { env: { ...process.env, HUB_NODE_TO_VERIFY: process.execPath }, windowsHide: true },
);

const licenses = join(out, "LICENSES");
await rm(licenses, { recursive: true, force: true });
for (const p of [licenses, join(out, "runtime"), release]) await mkdir(p, { recursive: true });
await writeFile(join(out, "runtime/node.exe"), runtime);
await writeFile(join(licenses, "Node.txt"), await cached("LICENSE", `https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`));
await copyFile(join(out, "web/third-party-licenses.md"), join(licenses, "web.md"));
await copyFile(join(root, "LICENSE"), join(licenses, "copilot-hub.txt"));

// サーバーに束ねた npm パッケージのライセンス
const inputs = JSON.parse(await readFile(join(root, "dist/server-inputs.json"), "utf8")) as string[];
const noticeFiles = ["Node.txt", "web.md", "copilot-hub.txt"];
const dirs = new Set(
  inputs
    .map((p) => p.replaceAll("\\", "/").match(/^(.*?node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1])
    .filter((x): x is string => Boolean(x)),
);
for (const dir of [...dirs].sort()) {
  const base = join(root, dir);
  const pkg = JSON.parse(await readFile(join(base, "package.json"), "utf8")) as { name: string };
  const names = (await readdir(base)).filter((x) => /^(licen[sc]e|copying|notice)(\.|$)/i.test(x));
  if (!names.length) throw Error("Missing license for " + pkg.name);
  for (const n of names) {
    const name = `${pkg.name.replaceAll("/", "-")}-${n}`;
    await copyFile(join(base, n), join(licenses, name));
    noticeFiles.push(name);
  }
}

await writeFile(join(out, "start.cmd"), '@echo off\r\ncd /d "%~dp0"\r\n"runtime\\node.exe" "server\\index.cjs"\r\nif errorlevel 1 pause\r\n', "ascii");
await writeFile(
  join(out, "RELEASE.json"),
  JSON.stringify({ app: "copilot-hub", version, schema: 2, node: process.version, nodeSha256: sha }, null, 2),
);

const zip: Record<string, Uint8Array> = {};
const put = async (name: string, file: string) => {
  zip[`copilot-hub/${name}`] = await readFile(file);
};
async function addDir(base: string, prefix: string, skip: (rel: string) => boolean = () => false) {
  for (const f of await readdir(base, { withFileTypes: true })) {
    const p = join(base, f.name);
    const rel = `${prefix}/${relative(base, p).split(sep).join("/")}`;
    if (f.isDirectory()) await addDir(p, rel, skip);
    else if (!skip(rel)) await put(rel, p);
  }
}

await addDir(join(out, "web"), "web", (rel) => rel === "web/third-party-licenses.md");
await addDir(join(out, "config"), "config");
for (const name of ["start.cmd", "server/index.cjs", "runtime/node.exe", "RELEASE.json"]) await put(name, join(out, name));
for (const n of noticeFiles) await put(`LICENSES/${n}`, join(licenses, n));
// 文書（README・SECURITY・docs 配下すべて）
for (const doc of ["README.md", "SECURITY.md"]) await put(doc, join(root, doc));
for (const doc of (await readdir(join(root, "docs"))).filter((n) => n.endsWith(".md")).sort()) await put(`docs/${doc}`, join(root, "docs", doc));

const path = join(release, `copilot-hub-v${version}-win-x64.zip`);
// 上書きの前に、この版の ZIP・SHA-256・検証結果を消す（後続の scan / verify-zip が失敗しても
// 「新しい ZIP＋古い SHA-256」が並んで検証済みに見える状態を残さない。SHA-256 は verify-zip 成功時だけ書く）
for (const stale of [path, `${path}.sha256`, join(release, "verify-zip.json")]) await rm(stale, { force: true });
await writeFile(path, zipSync(zip, { level: 6 }));
console.log(`package: ${relative(root, path)}（${Object.keys(zip).length} files）`);
