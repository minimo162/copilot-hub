/** 行 diff（DiffPart[]）を表示行へ畳む純関数（CONTRACT §8.2・§8.3） */

import type { DiffPart } from "@hub/contracts";

export type DiffRow =
  | { kind: "add" | "del" | "ctx"; text: string }
  | { kind: "gap"; count: number };

function linesOf(value: string): string[] {
  const lines = value.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** 変更行の前後 `context` 行だけ残し、それ以外の変更なし区間は「n 行 変更なし」にまとめる */
export function diffRows(parts: readonly DiffPart[], context = 1): DiffRow[] {
  const flat: { kind: "add" | "del" | "ctx"; text: string }[] = [];
  for (const p of parts) {
    const kind = p.added ? "add" : p.removed ? "del" : "ctx";
    for (const text of linesOf(p.value)) flat.push({ kind, text });
  }
  const keep = new Array<boolean>(flat.length).fill(false);
  flat.forEach((r, i) => {
    if (r.kind === "ctx") return;
    for (let j = Math.max(0, i - context); j <= Math.min(flat.length - 1, i + context); j++) keep[j] = true;
  });
  const out: DiffRow[] = [];
  let gap = 0;
  flat.forEach((r, i) => {
    if (keep[i]) {
      if (gap > 0) out.push({ kind: "gap", count: gap });
      gap = 0;
      out.push(r);
    } else gap += 1;
  });
  if (gap > 0 && out.length > 0) out.push({ kind: "gap", count: gap });
  return out;
}

export function diffCounts(parts: readonly DiffPart[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const p of parts) {
    const n = linesOf(p.value).length;
    if (p.added) added += n;
    else if (p.removed) removed += n;
  }
  return { added, removed };
}

/** 記憶の準拠行 `- YYYY-MM-DD 【分類】本文` を分解する（非準拠行は null。CONTRACT §8.1） */
export function splitMemoryLine(line: string): { date: string; category: string; text: string } | null {
  const m = /^- (\d{4}-\d{2}-\d{2}) 【([^】\r\n]{1,12})】(.*)$/.exec(line);
  return m ? { date: m[1], category: m[2], text: m[3].trim() } : null;
}
