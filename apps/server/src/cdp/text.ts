import { basename, extname } from "node:path";
import { Fault } from "../db/store";

/**
 * 空白・改行・NBSP・ゼロ幅・双方向制御文字（AllinTurn.ps1 $AllinWsPattern 準拠）
 */
export const WS_PATTERN = /(?:\u200d|[\s\u200b\u200c\ufeff\u2060\u200e\u200f\u2066-\u2069])/g;
const WS_CHAR_RE = /(?:\u200d|[\s\u200b\u200c\ufeff\u2060\u200e\u200f\u2066-\u2069])/;

/** ConvertTo-AllinCompactText 忠実移植 */
export function compactText(text: string | null | undefined): string {
  if (text == null) return "";
  return text.replace(WS_PATTERN, "");
}

function formatCodePoint(text: string, index: number): string {
  if (index >= text.length) return "EOF";
  let i = index;
  const code = text.charCodeAt(i);
  if (i > 0 && code >= 0xdc00 && code <= 0xdfff) {
    const prev = text.charCodeAt(i - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) i--;
  }
  const cp = text.codePointAt(i);
  if (cp == null) return "EOF";
  return "U+" + cp.toString(16).toUpperCase().padStart(4, "0");
}

export interface PromptResumePoint {
  ok: boolean;
  pos: number;
  matched: number;
  compact: number;
  expected?: string;
  actual?: string;
}

/** Get-AllinPromptResumePoint 忠実移植 */
export function findPromptResumePoint(
  prompt: string,
  current: string | null | undefined,
): PromptResumePoint {
  const cur = current ?? "";
  const cc = compactText(cur);
  const pc = compactText(prompt);
  if (cc.length > pc.length || !pc.startsWith(cc)) {
    let at = 0;
    const n = Math.min(cc.length, pc.length);
    while (at < n && cc[at] === pc[at]) at++;
    return {
      ok: false,
      pos: -1,
      matched: at,
      compact: cc.length,
      expected: formatCodePoint(pc, at),
      actual: formatCodePoint(cc, at),
    };
  }
  const k = cc.length;
  let pos = 0;
  if (k > 0) {
    let count = 0;
    for (let idx = 0; idx < prompt.length; idx++) {
      if (!WS_CHAR_RE.test(prompt[idx])) {
        count++;
        if (count === k) {
          pos = idx + 1;
          break;
        }
      }
    }
  }
  let nl = 0;
  let sp = 0;
  const norm = cur.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  for (let j = norm.length - 1; j >= 0 && WS_CHAR_RE.test(norm[j]); j--) {
    if (norm[j] === "\n") nl++;
    else sp++;
  }
  if (k > 0) {
    while (pos < prompt.length && WS_CHAR_RE.test(prompt[pos])) {
      const c = prompt[pos];
      if (c === "\r" || c === "\n") {
        if (nl <= 0) break;
        nl--;
        if (c === "\r" && pos + 1 < prompt.length && prompt[pos + 1] === "\n") {
          pos++;
        }
      } else {
        if (sp <= 0) break;
        sp--;
      }
      pos++;
    }
  }
  return { ok: true, pos, matched: k, compact: k };
}

/**
 * Assert-AllinPromptText 忠実移植：
 * 長さ許容幅 Max(16, ceil(期待長 * 0.1)) かつ空白・改行除き完全一致。
 * 不一致なら Fault("INPUT_MISMATCH") を投げる。
 */
export function assertPromptText(expected: string, finalText: string): void {
  const fc = compactText(finalText);
  const pc = compactText(expected);
  const margin = Math.max(16, Math.ceil(expected.length * 0.1));
  if (Math.abs(finalText.length - expected.length) > margin) {
    throw new Fault("INPUT_MISMATCH");
  }
  if (fc !== pc) {
    throw new Fault("INPUT_MISMATCH");
  }
}

/** Test-KoseiAttachmentNameMatch 忠実移植 */
export function attachmentNameMatch(
  actual: string | null | undefined,
  expected: string | null | undefined,
): boolean {
  const norm = (s: string | null | undefined): string => {
    let v = (s ?? "").trim();
    try {
      v = v.normalize("NFKC");
    } catch {
      // ignore
    }
    return v.replace(/\s+/g, " ").toLowerCase();
  };
  const a = norm(actual).replace(/[.…‥]+$/, "");
  const e = norm(expected).replace(/[.…‥]+$/, "");
  if (!a || !e) return false;
  if (a === e) return true;
  if (extname(a) !== extname(e)) return false;
  return basename(a) === basename(e);
}

export interface AttachmentChipItem {
  name: string;
  names: string[];
  live: string;
  busy: boolean;
}

export interface AttachmentSnapshot {
  count: number;
  items: AttachmentChipItem[];
  usedItemSelector: string;
  usedListSelector: string;
  laxUsed: boolean;
  listHtml: string;
}

/** Test-KoseiAttachmentSnapshotHasName 忠実移植 */
export function attachmentSnapshotHasName(
  snapshot: AttachmentSnapshot | null | undefined,
  expected: string,
): boolean {
  if (!snapshot) return false;
  for (const item of snapshot.items) {
    const candidates = [item.name, ...item.names];
    for (const c of candidates) {
      if (c && attachmentNameMatch(c, expected)) return true;
    }
  }
  return false;
}

/** Get-AllinChipItem 忠実移植 */
export function findChipItem(
  snapshot: AttachmentSnapshot | null | undefined,
  expected: string,
  last = false,
): AttachmentChipItem | null {
  if (!snapshot) return null;
  let hit: AttachmentChipItem | null = null;
  for (const item of snapshot.items) {
    const candidates = [item.name, ...item.names];
    for (const c of candidates) {
      if (c && attachmentNameMatch(c, expected)) {
        if (!last) return item;
        hit = item;
        break;
      }
    }
  }
  return hit;
}

const CHIP_PROGRESSING_RE =
  /upload|アップロード|processing|処理中|pending|準備中|loading|読み込み|添付中|進行中/i;

/** Test-AllinChipUploadState 忠実移植 */
export function evaluateChipUploadState(
  item: AttachmentChipItem,
  doneRe: RegExp,
  failRe: RegExp,
  state: { stable: number },
): "failed" | "done" | "pending" {
  const live = item.live || "";
  if (live && failRe.test(live)) {
    state.stable = 0;
    return "failed";
  }
  if (live && doneRe.test(live)) {
    state.stable = 0;
    return "done";
  }
  const progressing = Boolean(live && CHIP_PROGRESSING_RE.test(live));
  if (!item.busy && !progressing) {
    state.stable = 1 + state.stable;
    if (state.stable >= 2) return "done";
  } else {
    state.stable = 0;
  }
  return "pending";
}

/** Test-AllinInitialNoResponse 忠実移植 */
export function isInitialNoResponse(
  generating: boolean,
  info: { panels: number; activityLen: number },
  isNew: boolean,
  length: number,
): boolean {
  if (generating) return false;
  if (info.panels > 0 || info.activityLen > 0) return false;
  if (isNew && length > 0) return false;
  return true;
}

/** 添付失敗トースト判定（AllinAttachFailToastRegex 忠実移植） */
export function isAttachFailToast(
  toast: string,
  pattern?: string,
): boolean {
  if (!toast) return false;
  const re = new RegExp(
    pattern ??
      "失敗|エラー|できません|上限|大きすぎ|非対応|サポートされ|制限|拒否|failed|error|too\\s*large|exceed|unsupported|cannot\\s*(upload|attach)|unable\\s*to\\s*(upload|attach)|rejected|denied",
    "i",
  );
  return re.test(toast);
}
