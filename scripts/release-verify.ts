/**
 * 配布前の全ゲートを 1 本で通す：lint → typecheck → test → build → package → scan-public → verify-zip（SHA-256 出力）
 * → verify-app（確定した ZIP の現物で verify-copilot-hub Tier Fast）→ verify-evidence（Test-VerifyEvidence.ps1）。
 * 途中で失敗したら、そこで止めて非 0 で終了する（部分差し替えはしない）。
 * verify-app は ZIP と .zip.sha256 が書かれた後に走り、リポジトリ配下には .verify-evidence/ 以外を書かない
 * （書くと Test-VerifyEvidence.ps1 が「検証開始後のソース変更」で exit 60 にする）。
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
// 実物検証（pstack）：配布 ZIP 現物を実入口から起動して ego-browser で操作し、manifest.json を機械検査する
const powershell = "powershell.exe";
const psArgs = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"];
const verifyScript = join(root, ".agents/skills/verify-copilot-hub/scripts/Invoke-Verify.ps1");
const evidenceGate = join(process.env.USERPROFILE ?? "", ".agents/skills/assert-evidence/scripts/Test-VerifyEvidence.ps1");

const steps: { name: string; cmd: string; args: string[] }[] = [
  { name: "lint", cmd: npx, args: ["eslint", ".", "--max-warnings", "0"] },
  { name: "typecheck", cmd: npx, args: ["tsc", "--noEmit"] },
  { name: "test", cmd: npx, args: ["tsx", "--test", "tests/*.test.ts"] },
  { name: "build", cmd: node, args: ["scripts/build.ts"] },
  { name: "package", cmd: node, args: ["scripts/package.ts"] },
  { name: "scan-public", cmd: node, args: ["scripts/scan-public.ts", "--require-zip"] },
  { name: "verify-zip", cmd: node, args: ["scripts/verify-zip.ts"] },
  { name: "verify-app", cmd: powershell, args: [...psArgs, verifyScript, "-Tier", "Fast"] },
  {
    name: "verify-evidence",
    cmd: powershell,
    args: [...psArgs, evidenceGate, "-RepoRoot", root, "-RequiredTier", "fast", "-RequiredFeatureIds", "F-01,F-02", "-ScanPaths", join(root, ".agents/skills/verify-copilot-hub/fixtures")],
  },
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
if (failed) {
  // verify-zip は verify-app より先に確定名の ZIP と .zip.sha256 を書く。後段（verify-app・verify-evidence）が
  // 失敗したら、検証済みに見える成果物 3 点をここで撤去する（成功時は ZIP に一切触れない：
  // 再書込すると ZIP の更新時刻が verify-app の開始より後になり Test-VerifyEvidence.ps1 が exit 60 になる）。
  for (const f of [zipPath, `${zipPath}.sha256`, join(root, "dist/release/verify-zip.json")]) rmSync(f, { force: true });
  console.log("release:verify: 失敗（dist/release の ZIP・.zip.sha256・verify-zip.json を撤去）");
  process.exit(1);
}
console.log("release:verify: すべて PASS");
process.exit(0);
