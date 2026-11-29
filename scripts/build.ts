import { build as bundle } from "esbuild";
import { build as vite } from "vite";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
const root = resolve(import.meta.dirname, ".."),
  out = resolve(root, "dist/app");
await mkdir(out, { recursive: true });
await vite({
  root: resolve(root, "apps/web"),
  build: {
    outDir: resolve(out, "web"),
    emptyOutDir: true,
    license: { fileName: "third-party-licenses.md" },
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
  logLevel: "info",
});
await writeFile(
  resolve(root, "dist/server-inputs.json"),
  JSON.stringify(Object.keys(result.metafile.inputs)),
);
await cp(resolve(root, "config"), resolve(out, "config"), { recursive: true });
