import { resolve, join, dirname, relative, sep } from "node:path";
import {
  mkdir,
  readFile,
  writeFile,
  readdir,
  copyFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { zipSync } from "fflate";
const root = resolve(import.meta.dirname, ".."),
  out = join(root, "dist/app"),
  release = join(root, "dist/release");
if (
  process.arch !== "x64" ||
  process.platform !== "win32" ||
  !process.version.startsWith("v24.")
)
  throw Error("Windows x64 Node.js 24 required");
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
async function download(url: string) {
  const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw Error("Download failed " + r.status);
  return r.text();
}
const runtime = await readFile(process.execPath),
  sha = createHash("sha256").update(runtime).digest("hex");
const checks = await download(
  "https://nodejs.org/dist/" + process.version + "/SHASUMS256.txt",
);
if (!checks.split(/\r?\n/).includes(sha + "  win-x64/node.exe"))
  throw Error("Node.js SHA-256 mismatch");
execFileSync(
  "powershell.exe",
  [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "if ((Get-AuthenticodeSignature -LiteralPath $env:HUB_NODE_TO_VERIFY).Status -ne 'Valid'){exit 1}",
  ],
  {
    env: { ...process.env, HUB_NODE_TO_VERIFY: process.execPath },
    windowsHide: true,
  },
);
const licenses = join(out, "LICENSES");
for (const p of [licenses, join(out, "runtime"), release])
  await mkdir(p, { recursive: true });
await writeFile(join(out, "runtime/node.exe"), runtime);
await writeFile(
  join(licenses, "Node.txt"),
  await download(
    "https://raw.githubusercontent.com/nodejs/node/" +
      process.version +
      "/LICENSE",
  ),
);
await copyFile(
  join(out, "web/third-party-licenses.md"),
  join(licenses, "web.md"),
);
await copyFile(join(root, "LICENSE"), join(licenses, "copilot-hub.txt"));
const inputs: string[] = JSON.parse(
  await readFile(join(root, "dist/server-inputs.json"), "utf8"),
);
const noticeFiles = ["Node.txt", "web.md", "copilot-hub.txt"];
const dirs = new Set(
  inputs
    .map(
      (p) =>
        p
          .replaceAll("\\", "/")
          .match(/^(.*?node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1],
    )
    .filter(Boolean) as string[],
);
for (const dir of dirs) {
  const base = join(root, dir),
    pkg = JSON.parse(await readFile(join(base, "package.json"), "utf8"));
  const names = (await readdir(base)).filter((x) =>
    /^(licen[sc]e|copying|notice)(\.|$)/i.test(x),
  );
  if (!names.length) throw Error("Missing license for " + pkg.name);
  for (const n of names) {
    const name = pkg.name.replaceAll("/", "-") + "-" + n;
    await copyFile(join(base, n), join(licenses, name));
    noticeFiles.push(name);
  }
}
await writeFile(
  join(out, "start.cmd"),
  '@echo off\r\ncd /d "%~dp0"\r\n"runtime\\node.exe" "server\\index.cjs"\r\nif errorlevel 1 pause\r\n',
  "ascii",
);
await writeFile(
  join(out, "RELEASE.json"),
  JSON.stringify(
    {
      app: "copilot-hub",
      version,
      schema: 1,
      node: process.version,
      nodeSha256: sha,
    },
    null,
    2,
  ),
);
const zip: Record<string, Uint8Array> = {};
async function add(base: string) {
  for (const f of await readdir(base, { withFileTypes: true })) {
    const p = join(base, f.name);
    if (f.isDirectory()) await add(p);
    else if (p !== join(out, "web/third-party-licenses.md"))
      zip["copilot-hub/" + relative(out, p).split(sep).join("/")] =
        await readFile(p);
  }
}
await add(join(out, "web"));
for (const name of [
  "start.cmd",
  "server/index.cjs",
  "runtime/node.exe",
  "RELEASE.json",
  ...["roles.json", "selectors.ja.json", "tools.json"].map(
    (n) => "config/" + n,
  ),
  ...noticeFiles.map((n) => "LICENSES/" + n),
])
  zip["copilot-hub/" + name] = await readFile(join(out, name));
for (const doc of ["README.md", "docs/setup-guide.md", "docs/design.md", "flows/setup.md", "flows/queue.md"])
  zip["copilot-hub/" + doc] = await readFile(join(root, doc));
const path = join(release, "copilot-hub-v" + version + "-win-x64.zip");
await writeFile(path, zipSync(zip, { level: 6 }));
console.log(relative(root, path));
