import { lstatSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { CANONICAL_FILES, type CanonicalFile } from "@hub/contracts";
import { Fault, hash } from "../db/store";

export const norm = (s: string): string =>
  s
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .normalize("NFC");

export const digest = (s: string): string => hash(norm(s));

export const expected = (id: string, base: string, next: string): string =>
  hash(JSON.stringify([id, digest(base), digest(next)]));

export function canonicalFileName(
  target: CanonicalFile,
): `canonical/${CanonicalFile}` {
  return `canonical/${target}`;
}

export const CANONICAL_SEEDS: Readonly<Record<`canonical/${CanonicalFile}`, string>> = {
  "canonical/RULES.md":
    "# RULES ― 決め事・スタイル\n\n用途：常に守るルール・出力スタイル・禁止事項を 1 行 1 事実で記録する。\n",
  "canonical/CONTEXT.md":
    "# CONTEXT ― 現在の状況・進行中案件・決定\n\n用途：進行中の案件・直近の決定事項・前提状況を 1 行 1 事実で記録する。\n",
  "canonical/INDEX.md":
    "# INDEX ― 場所・URL・ツール・連絡先\n\n用途：プロジェクト・ツール・ファイル・参照先の所在を 1 行 1 事実で記録する。\n",
  "canonical/METHODS.md":
    "# METHODS ― 再現性ある実務ノウハウ\n\n用途：実務で得た手順・注意点・回避策を 1 行 1 事実で記録する。\n",
};

export const INITIAL_FOLDERS = [
  "canonical",
  "inbox",
  "archive",
  "archive/versions",
] as const;

export const SCAN_FOLDERS = [
  "canonical",
  "inbox",
  "archive",
  "curator",
] as const;

export const MAX_VERSION_BACKUPS = 30;

export function isCanonicalTarget(value: string): value is CanonicalFile {
  return (CANONICAL_FILES as readonly string[]).includes(value);
}

export function allowedName(name: string): boolean {
  const parts = name.split("/");
  return (
    /^(canonical|archive|inbox|curator)\/[\p{L}\p{M}\p{N}_. /&-]+\.md$/u.test(
      name,
    ) &&
    parts.every(
      (part) =>
        part.length > 0 &&
        !part.startsWith(".") &&
        !/[ .]$/.test(part) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
    )
  );
}

export function resolveSafePath(root: string, name: string): string {
  if (!allowedName(name)) throw new Fault("INVALID_PATH", 422);
  let current = root;
  if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Fault("INVALID_PATH", 422);
  }
  for (const part of name.split("/")) {
    current = join(current, part);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Fault("INVALID_PATH", 422);
    }
  }
  const rel = relative(root, current);
  if (rel === ".." || rel.startsWith(".." + sep)) {
    throw new Fault("INVALID_PATH", 422);
  }
  return current;
}

export function localDateString(now: Date): string {
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 10);
}

export function localTimestampCompact(now: Date): string {
  const shifted = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 19);
  const [datePart, timePart] = shifted.split("T");
  return `${datePart.replaceAll("-", "")}-${timePart.replaceAll(":", "")}`;
}
