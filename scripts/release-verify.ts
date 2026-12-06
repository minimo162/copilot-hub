/**
 * 配布前の全ゲートを 1 本で通す：lint → typecheck → test → build → package → scan-public → verify-zip（SHA-256 出力）。
 * 途中で失敗したら、そこで止めて非 0 で終了する（部分差し替えはしない）。
 */
import { spawnSync } from "node:child_process";
import { rmSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };

// 最初に、この版の配布物（ZIP・SHA-256・検証結果）を消す。途中で失敗したら配布物は何も残らない
// （古い ZIP や SHA-256 が「検証済み」に見える状態で残らない）。SHA-256 は verify-zip 成功時だけ書かれる。
const zipPath = join(root, "dist/release", `copilot-hub-v${version}-win-x64.zip`);
for (const stale of [zipPath, `${zipPath}.sha256`, join(root, "dist/release/verify-zip.json")]) rmSync(stale, { force: true });
const node = process.execPath;
const npx = process.platform === "win32" ? "npx.cmd" : "npx";

const steps: { name: string; cmd: string; args: string[] }[] = [
  { name: "lint", cmd: npx, args: ["eslint", ".", "--max-warnings", "0"] },
  { name: "typecheck", cmd: npx, args: ["tsc", "--noEmit"] },
  { name: "test", cmd: npx, args: ["tsx", "--test", "tests/*.test.ts"] },
  { name: "build", cmd: node, args: ["scripts/build.ts"] },
  { name: "package", cmd: node, args: ["scripts/package.ts"] },
  { name: "scan-public", cmd: node, args: ["scripts/scan-public.ts", "--require-zip"] },
  { name: "verify-zip", cmd: node, args: ["scripts/verify-zip.ts"] },
];

const summary: { name: string; code: number; ms: number }[] = [];
for (const step of steps) {
  console.log(`\n=== ${step.name} ===`);
  const t0 = Date.now();
  const r = spawnSync(step.cmd, step.args, { cwd: root, stdio: "inherit", shell: step.cmd === npx });
  const code = r.status ?? 1;
  summary.push({ name: step.name, code, ms: Date.now() - t0 });
  if (code !== 0) break;
}

console.log("\n=== release:verify 結果 ===");
for (const s of summary) console.log(`${s.code === 0 ? "PASS" : "FAIL"}  ${s.name.padEnd(12)} exit ${s.code}  ${(s.ms / 1000).toFixed(1)}s`);
const failed = summary.some((s) => s.code !== 0) || summary.length !== steps.length;
console.log(failed ? "release:verify: 失敗" : "release:verify: すべて PASS");
process.exit(failed ? 1 : 0);
