/** 表示用の整形（純関数。DOM・React に依存しない） */

const KiB = 1024;
const MiB = 1024 * 1024;
const GiB = 1024 * 1024 * 1024;

function trimDecimal(n: number): string {
  const s = n.toFixed(1);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

/** バイト数を「48 KB」「1.2 MB」の形にする（1024 基準。Windows のエクスプローラーと同じ表記） */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < KiB) return `${bytes} B`;
  if (bytes < MiB) return `${Math.max(1, Math.round(bytes / KiB))} KB`;
  if (bytes < GiB) return `${trimDecimal(bytes / MiB)} MB`;
  return `${trimDecimal(bytes / GiB)} GB`;
}

/** 経過時間を「1分12秒」「0分38秒」「1時間02分」にする */
export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}時間${String(m).padStart(2, "0")}分`;
  return `${m}分${String(s).padStart(2, "0")}秒`;
}

/** 開始・終了（または現在）から経過時間を求めて整形する。未開始は「—」 */
export function elapsedBetween(
  startedAt: number | null,
  finishedAt: number | null,
  now: number,
): string {
  if (startedAt == null) return "—";
  return formatElapsed((finishedAt ?? now) - startedAt);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 時刻「10:42」 */
export function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 日時「12/06 10:45」 */
export function formatDateTime(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${formatClock(ts)}`;
}

/** 相対時刻「たった今」「2分前」「3時間前」「12/04」 */
export function formatRelative(ts: number, now: number): string {
  const diff = Math.max(0, now - ts);
  if (diff < 45_000) return "たった今";
  const min = Math.round(diff / 60_000);
  if (min < 60) return `${min}分前`;
  const h = Math.round(diff / 3_600_000);
  if (h < 24) return `${h}時間前`;
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
}

/** "T1","T2","T3" のように連番だけで構成される ID 群を「T1〜T3」に、飛び番は「T1・T4」にまとめる */
export function formatIdRange(ids: readonly string[]): string {
  if (ids.length === 0) return "";
  const parsed = ids.map((id) => {
    const m = /^([A-Za-z]+)(\d+)$/.exec(id);
    return m ? { prefix: m[1], n: Number(m[2]), id } : null;
  });
  if (parsed.some((p) => p === null)) return ids.join("・");
  const items = (parsed as { prefix: string; n: number; id: string }[])
    .slice()
    .sort((a, b) => (a.prefix === b.prefix ? a.n - b.n : a.prefix < b.prefix ? -1 : 1));
  const prefixes = new Set(items.map((p) => p.prefix));
  if (prefixes.size !== 1) return ids.join("・");
  const prefix = items[0].prefix;
  const groups: string[] = [];
  let start = items[0].n;
  let prev = items[0].n;
  const flush = () => {
    if (start === prev) groups.push(`${prefix}${start}`);
    else if (prev === start + 1) groups.push(`${prefix}${start}・${prefix}${prev}`);
    else groups.push(`${prefix}${start}〜${prefix}${prev}`);
  };
  for (const p of items.slice(1)) {
    if (p.n === prev) continue;
    if (p.n === prev + 1) {
      prev = p.n;
      continue;
    }
    flush();
    start = p.n;
    prev = p.n;
  }
  flush();
  return groups.join("・");
}

/** 依存の注記「T1〜T3 完了後」 */
export function formatDependsOn(ids: readonly string[]): string {
  return ids.length === 0 ? "" : `${formatIdRange(ids)} 完了後`;
}
