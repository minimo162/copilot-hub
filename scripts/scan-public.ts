/**
 * 公開輸送スキャン：追跡対象（git の追跡＋未追跡で ignore されていないもの）と配布 ZIP の展開物に、
 * 会社ドメイン・例示ドメイン・メールアドレス・Windows の実ユーザーパス・ローカル固有のドライブ／同期フォルダーのパス・
 * 秘密らしき文字列が無いことを確かめる。見つかったら一覧を出して非 0 で終了する。
 * 対象外の拡張子で読まなかったファイルは、件数と一覧を出す（黙って飛ばさない）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { unzipSync } from "fflate";

const root = resolve(import.meta.dirname, "..");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };

interface Rule {
  id: string;
  re: RegExp;
  /** 一致した文字列のうち許可するもの */
  allow?: (match: string) => boolean;
  /** 対象外にするファイル（パスは / 区切り） */
  skipFile?: (path: string) => boolean;
}

/** 第三者ライセンス本文・依存の束（著作者の連絡先は公開済みの帰属表示として許可） */
const thirdParty = (p: string) => /(^|\/)LICENSES\//.test(p) || /third-party-licenses\.md$/.test(p);
const lockfile = (p: string) => /(^|\/)package-lock\.json$/.test(p);
const bundle = (p: string) => /^copilot-hub\/(server\/index\.cjs|web\/assets\/)/.test(p);

const RULES: Rule[] = [
  // *.sharepoint.com の実テナント名（例示も含めて書かない。公式ホストの検証用正規表現 `sharepoint\.com` は対象外）
  { id: "sharepoint-tenant", re: /\b[a-z0-9][a-z0-9-]*\.sharepoint\.com\b/gi },
  // 検出語そのものをこのファイルに書かない（自己検出を避ける）
  { id: "example-tenant", re: new RegExp(["con", "toso"].join(""), "gi") },
  { id: "ms-initial-domain", re: new RegExp(["on", "microsoft"].join(""), "gi") },
  {
    // メールアドレスは予約ドメイン example.invalid だけ許可（example.com/org/net も実在ドメインとして扱う）
    id: "email",
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
    allow: (m) => /@example\.invalid$/i.test(m),
    skipFile: (p) => thirdParty(p) || bundle(p) || lockfile(p),
  },
  // ローカル固有のパス：C ドライブ以外のドライブ文字（ネットワーク・同期ドライブを想定）
  {
    id: "local-drive-path",
    re: /(?<![A-Za-z0-9])[D-Z]:(?:\\\\|\\)|(?<![A-Za-z0-9/])[D-Z]:\/(?!\/)/g,
    skipFile: (p) => thirdParty(p) || bundle(p) || lockfile(p),
  },
  // 同期フォルダー名（検出語そのものをこのファイルに書かない：自己検出を避ける）
  {
    id: "synced-folder",
    re: new RegExp([["マイ", "ドライブ"], ["My", " Drive"], ["Google", " Drive"], ["OneDrive", " - "]].map((w) => w.join("")).join("|"), "g"),
    skipFile: (p) => thirdParty(p) || bundle(p) || lockfile(p),
  },
  // Windows の実ユーザープロファイル（C:\Users\<名前> / C:/Users/<名前> / /c/Users/<名前>）。Public・Default と全角プレースホルダーは許可
  {
    id: "user-profile-path",
    re: /(?:\b[A-Za-z]:|\/[a-z])(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)([^\\/\s"'`<>）]+)/g,
    allow: (m) => /Users(?:\\\\|\\|\/)(Public|Default|All Users|demo|（|<|\$|%|\{)/i.test(m),
    skipFile: (p) => thirdParty(p),
  },
  // 秘密らしき文字列
  { id: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { id: "github-token", re: /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/g },
  { id: "aws-key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: "slack-token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { id: "openai-like-key", re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}/g },
  { id: "jwt", re: /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/g },
  {
    id: "assigned-secret",
    re: /\b(?:api[_-]?key|secret|client[_-]?secret|password|passwd|access[_-]?token|refresh[_-]?token)\b\s*[:=]\s*["'`][^"'`\s]{12,}["'`]/gi,
    skipFile: (p) => thirdParty(p) || bundle(p) || lockfile(p),
  },
  {
    // 長い高エントロピー文字列（英大小・数字が混在する 40 字以上。純粋な 16 進ハッシュは対象外）
    id: "long-token",
    re: /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9+/_-])/g,
    allow: (m) =>
      /^[a-f0-9]+$/i.test(m) ||
      !(/[a-z]/.test(m) && /[A-Z]/.test(m) && /[0-9]/.test(m)) ||
      /^[A-Za-z]+(?:[_-][A-Za-z0-9]+)+$/.test(m) ||
      // パス（archive/versions/CONTEXT_20261204-123000 など）
      (m.includes("/") && m.split("/").every((s) => s.length <= 32)),
    skipFile: (p) => thirdParty(p) || bundle(p) || lockfile(p) || /\.svg$/.test(p),
  },
];

const TEXT_EXT = /\.(ts|tsx|js|cjs|mjs|json|md|html|css|txt|cmd|ps1|yml|yaml|svg|gitignore)$|(^|\/)(\.gitignore|[^/]*(LICEN[SC]E|NOTICE|COPYING)[^/.]*)$/i;

interface Hit {
  where: string;
  line: number;
  rule: string;
  text: string;
}

function scanText(where: string, text: string, hits: Hit[]): void {
  const lines = text.split(/\r?\n/);
  for (const rule of RULES) {
    if (rule.skipFile?.(where)) continue;
    lines.forEach((line, i) => {
      for (const m of line.matchAll(rule.re)) {
        if (rule.allow?.(m[0])) continue;
        hits.push({ where, line: i + 1, rule: rule.id, text: m[0].slice(0, 80) });
      }
    });
  }
}

const hits: Hit[] = [];

// 1. 追跡対象（コミット予定を含む）
const listed = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root })
  .toString("utf8")
  .split("\0")
  .filter(Boolean);
let scannedFiles = 0;
const skipped: string[] = [];
for (const rel of listed) {
  const abs = join(root, rel);
  if (!existsSync(abs) || !statSync(abs).isFile()) continue; // 削除済み
  if (!TEXT_EXT.test(rel)) {
    skipped.push(rel.replaceAll("\\", "/"));
    continue;
  }
  scanText(rel.replaceAll("\\", "/"), readFileSync(abs, "utf8"), hits);
  scannedFiles++;
}

// 2. 配布 ZIP の展開物
const zipPath = join(root, "dist/release", `copilot-hub-v${version}-win-x64.zip`);
let scannedZip = 0;
if (existsSync(zipPath)) {
  const entries = unzipSync(new Uint8Array(readFileSync(zipPath)));
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith("/")) continue;
    if (!TEXT_EXT.test(name)) {
      skipped.push(`ZIP:${name}`);
      continue;
    }
    scanText(name, new TextDecoder().decode(data), hits);
    scannedZip++;
  }
} else if (process.argv.includes("--require-zip")) {
  console.error(`ZIP がありません: ${zipPath}`);
  process.exit(1);
}

for (const h of hits) console.log(`FAIL  [${h.rule}] ${h.where}:${h.line}  ${h.text}`);
// 対象外の拡張子（画像・実行ファイルなど）で読まなかったファイル：黙って飛ばさず一覧を出す
if (skipped.length > 0) {
  console.log(`SKIP  テキスト以外の拡張子のため内容を検査しなかったファイル ${skipped.length} 件：`);
  for (const f of skipped) console.log(`  - ${f}`);
}
console.log(
  `scan-public: 追跡ファイル ${scannedFiles} 件・ZIP 内 ${scannedZip} 件を検査、対象外 ${skipped.length} 件、検出 ${hits.length} 件`,
);
process.exit(hits.length === 0 ? 0 : 1);
