import { useCallback, useEffect, useRef, useState } from "react";
import { Archive, ChevronRight, GitCompare, Inbox, Info, LoaderCircle, Pencil, Plug, RefreshCw, Search, TriangleAlert, Undo2 } from "lucide-react";
import {
  CANONICAL_FILES,
  type CanonicalFile,
  type Conflict,
  type DriverState,
  type MemoryFileResponse,
  type MemoryListItem,
  type MemoryOverview,
  type MemoryProposal,
} from "@hub/contracts";
import { diffRows } from "../../lib/diff";
import { formatDateTime, formatRelative } from "../../lib/format";
import { apiErrorText } from "../../lib/labels";
import type { SyncStatusValue } from "@hub/contracts";
import { CANONICAL_PURPOSE, categoryCounts, filterLedger, ledgerRows, syncSetupMissing, type LedgerRow } from "../../lib/memory";
import { HubApiError } from "../../runtime/api";
import { AsyncButton, BusyGroup, InlineError, useActions } from "../common/parts";
import { ProposalCard } from "./ProposalCard";

const SYNC_LINE: Record<SyncStatusValue, string> = {
  idle: "SharePoint 同期 待機中",
  queued: "SharePoint 同期 順番待ち",
  running: "SharePoint と同期中",
  done: "SharePoint と同期済み",
  needs_attention: "SharePoint 同期 要確認",
};

type Tab = CanonicalFile | "inbox" | "archive";

function errText(e: unknown): string {
  if (e instanceof HubApiError) return apiErrorText(e.code);
  return e instanceof Error ? e.message : String(e);
}

function fileSummary(overview: MemoryOverview | null, f: CanonicalFile) {
  return overview?.files.find((x) => x.name === `canonical/${f}`) ?? null;
}

/** BASE_CHANGED の current（最新の正本）を取り出す */
function baseChangedFile(e: unknown, name: string): MemoryFileResponse | null {
  if (!(e instanceof HubApiError) || e.code !== "BASE_CHANGED") return null;
  const c = e.current;
  if (typeof c !== "object" || c === null) return null;
  const o = c as Record<string, unknown>;
  if (typeof o.text !== "string" || typeof o.hash !== "string") return null;
  return {
    name: typeof o.name === "string" ? o.name : name,
    text: o.text,
    hash: o.hash,
    updated: typeof o.updated === "string" ? o.updated : "",
    entries: Array.isArray(o.entries) ? (o.entries as MemoryFileResponse["entries"]) : [],
  };
}

function parseUpdated(s: string): number | null {
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function LedgerTable({ rows }: { rows: LedgerRow[] }) {
  if (rows.length === 0) return <p className="pending-line">該当する行はありません</p>;
  return (
    <div className="mledger" role="table" aria-label="台帳">
      {rows.map((r) =>
        r.kind === "heading" ? (
          <div className="mrow mhead" role="row" key={r.line}>
            <span role="cell">{r.text}</span>
          </div>
        ) : r.kind === "entry" ? (
          <div className="mrow" role="row" key={r.line}>
            <span className="mdate" role="cell">
              {r.date}
            </span>
            <span className="mcat" role="cell">
              【{r.category}】
            </span>
            <span className="mtext" role="cell">
              {r.text}
            </span>
          </div>
        ) : (
          <div className="mrow plain" role="row" key={r.line}>
            <span className="mdate" role="cell" aria-label="日付なし" />
            <span className="mcat" role="cell" />
            <span className="mtext" role="cell">
              {r.text}
            </span>
          </div>
        ),
      )}
    </div>
  );
}

function ConflictRow({
  conflict,
  notice,
  onDone,
  onChanged,
}: {
  conflict: Conflict;
  /** 409 DIFF_CHANGED で最新の内容に差し替えた直後 */
  notice: boolean;
  onDone: () => void;
  /** 409 DIFF_CHANGED：最新の競合（取れなければ null＝一覧を取り直す） */
  onChanged: (c: Conflict | null) => void;
}) {
  const actions = useActions();
  const [open, setOpen] = useState(notice);
  const [error, setError] = useState<string | null>(null);
  const rows = diffRows(conflict.diff, 1);
  const choose = async (choice: "local" | "remote") => {
    setError(null);
    try {
      const r = await actions.resolveConflict(conflict, choice);
      if (r.kind === "ok") onDone();
      else {
        setOpen(true);
        onChanged(r.conflict);
      }
    } catch (e) {
      setError(errText(e));
    }
  };
  return (
    <div className="conflict">
      <p className="warn-line">
        <TriangleAlert aria-hidden="true" />
        <span>
          <code>{conflict.name ?? conflict.fileId}</code> がこの端末と SharePoint の両方で変更されています。
          {conflict.remoteDeleted ? "SharePoint 側では削除されています。" : ""}
          {conflict.localMissing ? "この端末には存在しません。" : ""}
        </span>
      </p>
      {notice ? (
        <p className="rebased" role="status">
          <Info aria-hidden="true" />
          内容が変わったため差分を更新しました。もう一度確かめてから選んでください。
        </p>
      ) : null}
      <div className="actions tight">
        <button type="button" className="btn sm" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <GitCompare aria-hidden="true" />
          差分を見て選ぶ
        </button>
      </div>
      {open ? (
        <>
          <div className="diff" role="group" aria-label="SharePoint の版（+）とこの端末の版（−）の差分">
            {rows.map((r, i) =>
              r.kind === "gap" ? (
                <div key={i} className="diff-gap">
                  … {r.count} 行 変更なし
                </div>
              ) : (
                <div key={i} className={`diff-${r.kind}`}>
                  <b>{r.kind === "add" ? "+" : r.kind === "del" ? "−" : " "}</b>
                  {r.text}
                </div>
              ),
            )}
          </div>
          <p className="note">＋ は SharePoint の版、− はこの端末の版にだけある行です。選ばなかった版も archive に残ります。</p>
          <BusyGroup>
            <div className="actions">
              <AsyncButton className="btn strong" label="この端末の版を採用" busyLabel="反映中" onRun={() => choose("local")} />
              <AsyncButton className="btn" label="SharePoint の版を採用" busyLabel="反映中" onRun={() => choose("remote")} />
            </div>
          </BusyGroup>
          <InlineError message={error} />
        </>
      ) : null}
    </div>
  );
}

function CanonicalPanel({ file, hash, onProposal }: { file: CanonicalFile; hash: string | null; onProposal: (p: MemoryProposal) => void }) {
  const actions = useActions();
  const name = `canonical/${file}`;
  const [data, setData] = useState<MemoryFileResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  /** 編集中に正本が変わった（入力は保持して、最新を読み込むまで差分を作らせない） */
  const [stale, setStale] = useState(false);
  /** 自動で読み直した overview の hash（読み直しても一致しないときに繰り返さない） */
  const triedHash = useRef<string | null>(null);

  useEffect(() => {
    let alive = true;
    setData(null);
    setLoadError(null);
    setSaveError(null);
    setEditing(false);
    setStale(false);
    setCategory(null);
    triedHash.current = null;
    actions
      .loadMemoryFile(name)
      .then((d) => {
        if (alive) setData(d);
      })
      .catch((e: unknown) => {
        if (alive) setLoadError(errText(e));
      });
    return () => {
      alive = false;
    };
  }, [actions, name]);

  // 正本の hash が変わった（承認で反映・memory.changed）：表示中なら読み直し、編集中なら知らせる
  const dataHash = data?.hash ?? null;
  useEffect(() => {
    if (!hash || !dataHash || hash === dataHash) return;
    if (editing) {
      setStale(true);
      return;
    }
    if (triedHash.current === hash) return;
    triedHash.current = hash;
    let alive = true;
    actions
      .loadMemoryFile(name)
      .then((d) => {
        if (alive) setData(d);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [actions, name, hash, dataHash, editing]);

  /** 最新の正本を読み込む（編集中の入力はそのまま。次の「差分を確認」は最新を基準に取り直す） */
  const reloadLatest = async () => {
    setSaveError(null);
    try {
      const d = await actions.loadMemoryFile(name);
      setData(d);
      setStale(false);
    } catch (e) {
      setSaveError(errText(e));
    }
  };

  if (loadError) return <InlineError message={loadError} />;
  if (!data)
    return (
      <p className="pending-line">
        <LoaderCircle className="spin" aria-hidden="true" />
        読み込んでいます
      </p>
    );
  const rows = ledgerRows(data.text, data.entries);
  const cats = categoryCounts(rows);
  const shown = filterLedger(rows, { category, query });
  const updated = parseUpdated(data.updated);

  if (editing) {
    return (
      <div className="medit">
        <p className="note">正本は直接書き換えません。「差分を確認」で更新提案を作り、内容を確かめてから反映します。</p>
        {stale ? (
          <div className="rebased stale" role="status">
            <Info aria-hidden="true" />
            <span>正本が更新されました。入力はそのまま残しています。最新を読み込んでから差分を取り直してください。</span>
            <AsyncButton className="btn sm" icon={<RefreshCw aria-hidden="true" />} label="最新を読み込む" busyLabel="読み込み中" onRun={reloadLatest} />
          </div>
        ) : null}
        <label className="sr" htmlFor="medit-text">
          {file} の本文
        </label>
        <textarea id="medit-text" className="medit-text" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
        <div className="actions">
          <AsyncButton
            className="btn strong"
            icon={<GitCompare aria-hidden="true" />}
            label="差分を確認"
            busyLabel="差分を作成中"
            disabled={text === data.text || stale}
            onRun={async () => {
              setSaveError(null);
              try {
                const p = await actions.createProposal({ target: file, baseHash: data.hash, proposedText: text });
                onProposal(p);
                setEditing(false);
              } catch (e) {
                const latest = baseChangedFile(e, name);
                if (latest) {
                  // 基にした正本が古い：入力は残して最新を基準に切り替え、取り直しを促す
                  setData(latest);
                  setStale(false);
                  setSaveError("正本が更新されていたため、最新を読み込みました。入力はそのままです。もう一度「差分を確認」を押してください。");
                } else setSaveError(errText(e));
              }
            }}
          />
          <button
            type="button"
            className="btn ghost"
            onClick={() => {
              setEditing(false);
              setStale(false);
              setSaveError(null);
            }}
          >
            <Undo2 aria-hidden="true" />
            編集をやめる
          </button>
        </div>
        <InlineError message={saveError} />
      </div>
    );
  }

  return (
    <>
      <div className="mtools">
        <div className="mchips" role="group" aria-label="分類で絞り込む">
          <button type="button" className="fchip" aria-pressed={category === null} onClick={() => setCategory(null)}>
            すべて
          </button>
          {cats.map((c) => (
            <button
              type="button"
              className="fchip"
              key={c.category}
              aria-pressed={category === c.category}
              onClick={() => setCategory(category === c.category ? null : c.category)}
            >
              {c.category}
              <span className="fcount">{c.count}</span>
            </button>
          ))}
        </div>
        <label className="search sm">
          <Search aria-hidden="true" />
          <span className="sr">本文を検索</span>
          <input type="search" value={query} placeholder="本文を検索" onChange={(e) => setQuery(e.target.value)} />
        </label>
        <button
          type="button"
          className="btn"
          onClick={() => {
            setText(data.text);
            setSaveError(null);
            setStale(false);
            setEditing(true);
          }}
        >
          <Pencil aria-hidden="true" />
          正本を編集
        </button>
      </div>
      <p className="mfile-meta">
        <code>canonical/{file}</code>
        <span>記録 {rows.filter((r) => r.kind === "entry").length} 件</span>
        {rows.some((r) => r.kind === "plain") ? <span>形式外の行 {rows.filter((r) => r.kind === "plain").length}</span> : null}
        {updated ? <span>更新 {formatDateTime(updated)}</span> : null}
        {category || query ? <span>表示 {shown.filter((r) => r.kind !== "heading").length} 件</span> : null}
      </p>
      <LedgerTable rows={shown} />
    </>
  );
}

function FolderPanel({ folder }: { folder: "inbox" | "archive" }) {
  const actions = useActions();
  const [files, setFiles] = useState<MemoryListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [content, setContent] = useState<string | null>(null);
  /** いま開いているファイル（連打・切替で古い応答が上書きしないよう照合する） */
  const latest = useRef<string | null>(null);

  useEffect(() => {
    let alive = true;
    setFiles(null);
    setError(null);
    setOpen(null);
    setContent(null);
    latest.current = null;
    actions
      .loadMemoryList(folder)
      .then((r) => {
        if (alive) setFiles(r.files.slice().sort((a, b) => (a.updated < b.updated ? 1 : -1)));
      })
      .catch((e: unknown) => {
        if (alive) setError(errText(e));
      });
    return () => {
      alive = false;
      latest.current = null;
    };
  }, [actions, folder]);

  if (error) return <InlineError message={error} />;
  if (!files)
    return (
      <p className="pending-line">
        <LoaderCircle className="spin" aria-hidden="true" />
        読み込んでいます
      </p>
    );
  if (files.length === 0)
    return <p className="pending-line">{folder === "inbox" ? "受け皿は空です。新しい提案はここに届きます。" : "履歴はまだありません。"}</p>;
  const prefix = new RegExp(`^${folder}/`);
  return (
    <ul className="flist">
      {files.map((f) => {
        const t = parseUpdated(f.updated);
        const isOpen = open === f.name;
        return (
          <li key={f.name}>
            <button
              type="button"
              className="frow"
              aria-expanded={isOpen}
              onClick={() => {
                if (isOpen) {
                  latest.current = null;
                  setOpen(null);
                  return;
                }
                const key = `${folder}/${f.name.replace(prefix, "")}`;
                latest.current = key;
                setOpen(f.name);
                setContent(null);
                actions
                  .loadMemoryFile(key)
                  .then((r) => {
                    if (latest.current === key) setContent(r.text);
                  })
                  .catch((e: unknown) => {
                    if (latest.current === key) setContent(`読み込めませんでした：${errText(e)}`);
                  });
              }}
            >
              <ChevronRight className={isOpen ? "rot" : undefined} aria-hidden="true" />
              <span className="fname">{f.name.replace(prefix, "")}</span>
              <span className="fmeta">{f.lines} 行</span>
              <span className="fmeta mono">{t ? formatDateTime(t) : f.updated}</span>
            </button>
            {isOpen ? <pre className="code fbody">{content ?? "読み込んでいます…"}</pre> : null}
          </li>
        );
      })}
    </ul>
  );
}

const CDP_READY: ReadonlySet<DriverState> = new Set<DriverState>(["ready", "busy"]);

/** 「今すぐ同期」：職場アカウントとサイト URL の両方が保存済みのときだけ。専用 Edge が未接続なら開く導線も出す */
function SyncControls({
  account,
  site,
  cdpState,
  running,
  onError,
}: {
  account: string;
  site: string;
  cdpState: DriverState | null;
  running: boolean;
  onError: (m: string | null) => void;
}) {
  const actions = useActions();
  const missing = syncSetupMissing(account, site);
  const edgeReady = cdpState !== null && CDP_READY.has(cdpState);
  return (
    <div className="page-acts">
      <BusyGroup>
        {missing.length === 0 && !edgeReady ? (
          <AsyncButton
            className="btn sm"
            icon={<Plug aria-hidden="true" />}
            label="専用 Edge を開く"
            busyLabel="起動中"
            onRun={async () => {
              onError(null);
              try {
                await actions.connectCdp();
              } catch (e) {
                onError(errText(e));
              }
            }}
          />
        ) : null}
        <AsyncButton
          className="btn sm"
          icon={<RefreshCw aria-hidden="true" />}
          label="今すぐ同期"
          busyLabel="同期中"
          disabled={running || missing.length > 0}
          onRun={async () => {
            onError(null);
            try {
              await actions.syncNow();
            } catch (e) {
              onError(errText(e));
            }
          }}
        />
      </BusyGroup>
      {missing.length > 0 ? (
        <p className="page-hint">
          {missing.join("と")}が未設定のため同期できません（<a href="#/settings">設定</a>で保存してください）。
        </p>
      ) : !edgeReady ? (
        <p className="page-hint">同期には、専用 Edge で SharePoint にサインインしておく必要があります。</p>
      ) : null}
    </div>
  );
}

export function MemoryView({
  overview,
  now,
  account,
  site,
  cdpState,
}: {
  overview: MemoryOverview | null;
  now: number;
  account: string;
  site: string;
  cdpState: DriverState | null;
}) {
  const actions = useActions();
  const [tab, setTab] = useState<Tab>(() => {
    try {
      const v = sessionStorage.getItem("hub.memoryTab");
      if (v && ([...CANONICAL_FILES, "inbox", "archive"] as string[]).includes(v)) return v as Tab;
    } catch {
      /* noop */
    }
    return "CONTEXT.md";
  });
  const [pending, setPending] = useState<MemoryProposal[] | null>(null);
  const [rebased, setRebased] = useState<Set<string>>(new Set());
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [changedConflicts, setChangedConflicts] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const pendingCount = overview?.pending ?? 0;
  const conflictCount = overview?.sync.conflicts ?? 0;

  const reloadPending = useCallback(() => {
    actions
      .loadPendingProposals()
      .then(setPending)
      .catch((e: unknown) => setError(errText(e)));
  }, [actions]);

  useEffect(() => {
    reloadPending();
  }, [reloadPending, pendingCount]);

  const reloadConflicts = useCallback(() => {
    actions
      .loadSyncStatus()
      .then((s) => setConflicts(s.conflicts))
      .catch(() => setConflicts([]));
  }, [actions]);

  useEffect(() => {
    if (conflictCount === 0) {
      setConflicts([]);
      return;
    }
    reloadConflicts();
  }, [reloadConflicts, conflictCount]);

  const choose = (t: Tab) => {
    setTab(t);
    try {
      sessionStorage.setItem("hub.memoryTab", t);
    } catch {
      /* noop */
    }
  };

  const sync = overview?.sync ?? null;
  const tabs: Tab[] = [...CANONICAL_FILES];
  return (
    <div className="scroll" data-shot-scroll="">
      <div className="col page">
        <div className="page-head">
          <h2 className="page-title">長期記憶</h2>
          <p className="page-sub">
            {sync ? (
              sync.mode === "local" ? (
                <span>この端末にだけ保存（SharePoint 同期は未設定）</span>
              ) : (
                <>
                  <span>
                    {SYNC_LINE[sync.status]}
                    {sync.last > 0 ? `・${formatRelative(sync.last, now)}` : ""}
                  </span>
                  {sync.conflicts > 0 ? (
                    <span className="st warn sm">
                      <TriangleAlert aria-hidden="true" />
                      <span>競合 {sync.conflicts}</span>
                    </span>
                  ) : null}
                </>
              )
            ) : null}
          </p>
          {sync?.mode === "sharepoint" ? (
            <SyncControls account={account} site={site} cdpState={cdpState} running={sync.status === "running"} onError={setError} />
          ) : null}
        </div>
        <InlineError message={error} />

        {conflicts.length > 0 ? (
          <section className="msec" aria-labelledby="conflict-h">
            <h3 className="sec-label" id="conflict-h">
              同期の競合 <b>{conflicts.length}</b>
            </h3>
            {conflicts.map((c) => (
              <ConflictRow
                key={c.id}
                conflict={c}
                notice={changedConflicts.has(c.id)}
                onDone={() => setConflicts((prev) => prev.filter((x) => x.id !== c.id))}
                onChanged={(next) => {
                  if (next) {
                    setConflicts((prev) => prev.map((x) => (x.id === c.id ? next : x)));
                    setChangedConflicts((prev) => new Set(prev).add(next.id));
                  } else {
                    // 最新を返さなかった（解消済み・取り下げ）：一覧を取り直す
                    setChangedConflicts((prev) => new Set(prev).add(c.id));
                    reloadConflicts();
                  }
                }}
              />
            ))}
          </section>
        ) : null}

        {pending && pending.length > 0 ? (
          <section className="msec" aria-labelledby="pending-h">
            <h3 className="sec-label" id="pending-h">
              承認待ち <b>{pending.length}</b>
            </h3>
            <div className="cards">
              {pending.map((p) => (
                <ProposalCard
                  key={p.id}
                  proposal={p}
                  notice={rebased.has(p.id)}
                  onChanged={(np) => {
                    setPending((prev) => (prev ? prev.map((x) => (x.id === np.id ? np : x)) : prev));
                    setRebased((prev) => new Set(prev).add(np.id));
                  }}
                />
              ))}
            </div>
          </section>
        ) : null}

        <div className="mtabs" role="tablist" aria-label="正本">
          {tabs.map((t) => {
            const f = t as CanonicalFile;
            const s = fileSummary(overview, f);
            return (
              <button
                type="button"
                role="tab"
                key={t}
                id={`tab-${t}`}
                aria-selected={tab === t}
                aria-controls="mpanel"
                className="mtab"
                onClick={() => choose(t)}
              >
                <span className="mtab-name">
                  {f.replace(/\.md$/, "")}
                  {s?.dirty ? <span className="mtab-dirty" title="未同期の変更あり">・未同期</span> : null}
                </span>
                <span className="mtab-sub">
                  {CANONICAL_PURPOSE[f]}
                  {s ? `・${s.lines} 行` : ""}
                </span>
              </button>
            );
          })}
        </div>
        <div className="msubtabs" role="tablist" aria-label="受け皿と履歴">
          <button type="button" role="tab" id="tab-inbox" aria-selected={tab === "inbox"} aria-controls="mpanel" className="msubtab" onClick={() => choose("inbox")}>
            <Inbox aria-hidden="true" />
            受け皿（inbox）<span className="fcount">{overview?.inbox ?? 0}</span>
          </button>
          <button type="button" role="tab" id="tab-archive" aria-selected={tab === "archive"} aria-controls="mpanel" className="msubtab" onClick={() => choose("archive")}>
            <Archive aria-hidden="true" />
            履歴（archive）<span className="fcount">{overview?.archive ?? 0}</span>
          </button>
        </div>
        <div className="mpanel" id="mpanel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
          {tab === "inbox" || tab === "archive" ? (
            <FolderPanel folder={tab} />
          ) : (
            <CanonicalPanel
              file={tab}
              hash={fileSummary(overview, tab)?.hash ?? null}
              onProposal={(p) => {
                setPending((prev) => [p, ...(prev ?? []).filter((x) => x.id !== p.id)]);
                document.getElementById("pending-h")?.scrollIntoView({ block: "start" });
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
