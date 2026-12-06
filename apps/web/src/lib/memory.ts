/** 長期記憶ファイルの台帳表示モデル（純関数。CONTRACT §8.1） */

import type { CanonicalFile, MemoryEntry } from "@hub/contracts";

export const CANONICAL_PURPOSE: Record<CanonicalFile, string> = {
  "RULES.md": "決め事・文体",
  "CONTEXT.md": "いまの状況・進行中の案件・決定",
  "INDEX.md": "場所・URL・ツール・連絡先",
  "METHODS.md": "繰り返し使える実務の手順",
};

export type LedgerRow =
  | { kind: "heading"; line: number; level: number; text: string }
  | { kind: "entry"; line: number; date: string; category: string; text: string }
  | { kind: "plain"; line: number; text: string };

/** 本文と構造化行（entries、line は 1 始まり）から台帳行を作る。空行は除き、非準拠行はそのまま残す */
export function ledgerRows(text: string, entries: readonly MemoryEntry[]): LedgerRow[] {
  const byLine = new Map(entries.map((e) => [e.line, e]));
  const rows: LedgerRow[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    const e = byLine.get(line);
    if (e) {
      rows.push({ kind: "entry", line, date: e.date, category: e.category, text: e.text });
      return;
    }
    const t = raw.trim();
    if (t === "") return;
    const h = /^(#{1,6})\s+(.*)$/.exec(t);
    if (h) rows.push({ kind: "heading", line, level: h[1].length, text: h[2] });
    else rows.push({ kind: "plain", line, text: t.replace(/^[-*]\s+/, "") });
  });
  return rows;
}

/** 分類ごとの件数（出現順） */
export function categoryCounts(rows: readonly LedgerRow[]): { category: string; count: number }[] {
  const map = new Map<string, number>();
  for (const r of rows) if (r.kind === "entry") map.set(r.category, (map.get(r.category) ?? 0) + 1);
  return [...map.entries()].map(([category, count]) => ({ category, count }));
}

/** 分類・文字検索で絞り込む。見出しは配下に残る行があるときだけ残す */
export function filterLedger(rows: readonly LedgerRow[], opts: { category: string | null; query: string }): LedgerRow[] {
  const q = opts.query.trim().toLowerCase();
  if (!opts.category && !q) return rows.slice();
  const keep = (r: LedgerRow) => {
    if (r.kind === "heading") return false;
    if (opts.category && (r.kind !== "entry" || r.category !== opts.category)) return false;
    if (q) {
      const hay = r.kind === "entry" ? `${r.date} ${r.category} ${r.text}` : r.text;
      if (!hay.toLowerCase().includes(q)) return false;
    }
    return true;
  };
  const out: LedgerRow[] = [];
  let pendingHeading: LedgerRow | null = null;
  for (const r of rows) {
    if (r.kind === "heading") {
      pendingHeading = r;
      continue;
    }
    if (keep(r)) {
      if (pendingHeading) {
        out.push(pendingHeading);
        pendingHeading = null;
      }
      out.push(r);
    }
  }
  return out;
}

/**
 * SharePoint 同期（フォルダー初期化・今すぐ同期・専用 Edge を開く）に足りない保存済み設定。
 * サーバーは職場アカウントとサイト URL の両方を要求する（apps/server/src/cdp/client.ts の SETUP_REQUIRED）。
 */
export function syncSetupMissing(account: string, site: string): string[] {
  const missing: string[] = [];
  if (!account.trim()) missing.push("職場アカウント");
  if (!site.trim()) missing.push("サイト URL");
  return missing;
}
