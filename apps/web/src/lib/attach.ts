import { ATTACH_EXTENSIONS, ATTACH_LIMITS } from "@hub/contracts";
import { formatBytes } from "./format";

/** 添付の上限（契約定数と同じ形。テストで差し替えられるよう引数化） */
export interface AttachLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

/** 選択・ドロップされた 1 件（File を抽象化） */
export interface AttachCandidate {
  name: string;
  size: number;
  isDirectory?: boolean;
}

/** 下書きに既に載っている（またはアップロード中の）添付 */
export interface AttachExisting {
  name: string;
  size: number;
}

/** クライアント側で除外する理由（CONTRACT §4） */
export type AttachRejectCode =
  | "folder"
  | "empty"
  | "extension"
  | "too_large"
  | "duplicate"
  | "too_many"
  | "total_exceeded";

export interface AttachRejection<T extends AttachCandidate = AttachCandidate> {
  file: T;
  code: AttachRejectCode;
  reason: string;
}

export interface AttachScreenResult<T extends AttachCandidate = AttachCandidate> {
  accepted: T[];
  rejected: AttachRejection<T>[];
}

/** 拡張子（小文字・ドット付き）。拡張子が無ければ空文字 */
export function extensionOf(name: string): string {
  const base = name.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? name;
  const i = base.lastIndexOf(".");
  if (i <= 0 || i === base.length - 1) return "";
  return base.slice(i).toLowerCase();
}

/** 除外理由の文言（上限値は定数から生成する） */
export function rejectReason(
  code: AttachRejectCode,
  file: AttachCandidate,
  limits: AttachLimits = ATTACH_LIMITS,
): string {
  switch (code) {
    case "folder":
      return "フォルダは添付できません";
    case "empty":
      return "空のファイル（0 バイト）です";
    case "extension": {
      const ext = extensionOf(file.name);
      return ext ? `対応していない形式です（${ext}）` : "拡張子のないファイルは添付できません";
    }
    case "too_large":
      return `1 ファイル ${formatBytes(limits.maxFileBytes)} までです（${formatBytes(file.size)}）`;
    case "duplicate":
      return "同じ名前のファイルを添付済みです";
    case "too_many":
      return `1 回の依頼に添付できるのは ${limits.maxFiles} 件までです`;
    case "total_exceeded":
      return `合計 ${formatBytes(limits.maxTotalBytes)} を超えます`;
  }
}

/**
 * 追加しようとしたファイルを、既存の下書き添付と合わせて検査する。
 * 判定順：フォルダ → 0 バイト → 拡張子 → 1 ファイル上限 → 同名 → 件数 → 合計。
 * 受け付けたものから順に件数・合計を積み上げるので、上限ぎりぎりでは後ろのファイルが除外される。
 */
export function screenAttachments<T extends AttachCandidate>(
  existing: readonly AttachExisting[],
  incoming: readonly T[],
  limits: AttachLimits = ATTACH_LIMITS,
  extensions: readonly string[] = ATTACH_EXTENSIONS,
): AttachScreenResult<T> {
  const accepted: T[] = [];
  const rejected: AttachRejection<T>[] = [];
  const names = new Set(existing.map((e) => e.name.toLowerCase()));
  let count = existing.length;
  let total = existing.reduce((sum, e) => sum + e.size, 0);
  const allowed = new Set(extensions.map((e) => e.toLowerCase()));

  for (const file of incoming) {
    let code: AttachRejectCode | null = null;
    if (file.isDirectory) code = "folder";
    else if (file.size <= 0) code = "empty";
    else if (!allowed.has(extensionOf(file.name))) code = "extension";
    else if (file.size > limits.maxFileBytes) code = "too_large";
    else if (names.has(file.name.toLowerCase())) code = "duplicate";
    else if (count + 1 > limits.maxFiles) code = "too_many";
    else if (total + file.size > limits.maxTotalBytes) code = "total_exceeded";

    if (code) {
      rejected.push({ file, code, reason: rejectReason(code, file, limits) });
      continue;
    }
    accepted.push(file);
    names.add(file.name.toLowerCase());
    count += 1;
    total += file.size;
  }
  return { accepted, rejected };
}

const KIND_LABELS: { label: string; exts: string[] }[] = [
  { label: "PDF", exts: [".pdf"] },
  { label: "Word", exts: [".docx", ".doc"] },
  { label: "Excel", exts: [".xlsx", ".xls", ".csv"] },
  { label: "PowerPoint", exts: [".pptx", ".ppt"] },
  { label: "テキスト", exts: [".txt", ".md", ".json", ".html", ".htm", ".xml"] },
  { label: "画像", exts: [".png", ".jpg", ".jpeg", ".bmp", ".webp", ".gif"] },
];

/** 受付形式のまとめ表記（拡張子一覧から生成。どの分類にも入らない拡張子はそのまま列挙） */
export function acceptedKinds(extensions: readonly string[] = ATTACH_EXTENSIONS): string {
  const set = new Set(extensions.map((e) => e.toLowerCase()));
  const out: string[] = [];
  const used = new Set<string>();
  for (const k of KIND_LABELS) {
    const hit = k.exts.filter((e) => set.has(e));
    if (hit.length > 0) {
      out.push(k.label);
      for (const e of hit) used.add(e);
    }
  }
  for (const e of set) if (!used.has(e)) out.push(e);
  return out.join("・");
}

/** コンポーザーに常設する上限の一言（「10 件・1 ファイル 50 MB・合計 200 MB まで」） */
export function attachLimitText(limits: AttachLimits = ATTACH_LIMITS): string {
  return `${limits.maxFiles} 件・1 ファイル ${formatBytes(limits.maxFileBytes)}・合計 ${formatBytes(limits.maxTotalBytes)} まで`;
}

/** `<input type="file" accept>` に渡す値 */
export function acceptAttribute(extensions: readonly string[] = ATTACH_EXTENSIONS): string {
  return extensions.join(",");
}
