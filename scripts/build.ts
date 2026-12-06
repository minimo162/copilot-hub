/**
 * 本番ビルド：Web（Vite）→ dist/app/web、サーバー（esbuild）→ dist/app/server/index.cjs、
 * config/*.json → dist/app/config。前回の成果物は消してから作る（古いファイルを ZIP に混ぜない）。
 */
import { build as bundle } from "esbuild";
import { build as vite } from "vite";
import { copyFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const out = resolve(root, "dist/app");

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

await vite({
  root: resolve(root, "apps/web"),
  logLevel: "warn",
  build: {
    outDir: resolve(out, "web"),
    emptyOutDir: true,
    license: { fileName: "third-party-licenses.md" },
    rollupOptions: {
      // 依存パッケージ内の注記コメント位置の警告（INVALID_ANNOTATION）だけは出さない。それ以外は表示する
      onwarn(warning, warn) {
        if (warning.code === "INVALID_ANNOTATION" && warning.id?.includes("node_modules")) return;
        warn(warning);
      },
    },
  },
});

const result = await bundle({
  entryPoints: [resolve(root, "apps/server/src/index.ts")],
  outfile: resolve(out, "server/index.cjs"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "cjs",
  metafile: true,
  legalComments: "eof",
  logLevel: "warning",
});
await writeFile(
  resolve(root, "dist/server-inputs.json"),
  JSON.stringify(Object.keys(result.metafile.inputs)),
);

// 設定は実在の JSON だけを配る（roles / selectors / models / memory ほか）
const configSrc = resolve(root, "config");
await mkdir(join(out, "config"), { recursive: true });
const configs = (await readdir(configSrc)).filter((n) => n.endsWith(".json")).sort();
for (const name of configs) await copyFile(join(configSrc, name), join(out, "config", name));
console.log(`build: web・server・config（${configs.join(", ")}）→ dist/app`);
