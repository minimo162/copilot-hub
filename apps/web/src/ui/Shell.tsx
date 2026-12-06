import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  CalendarClock,
  Database,
  Hand,
  LoaderCircle,
  Menu,
  Plug,
  Plus,
  Search,
  Settings as SettingsIcon,
  Trash2,
  TriangleAlert,
  UserRoundCheck,
  UserRound,
  X,
  Unplug,
} from "lucide-react";
import type { RunStatus, ThreadSummary } from "@hub/contracts";
import { formatRelative } from "../lib/format";
import { DRIVER_LABELS, SYNC_STATUS_LABELS } from "../lib/labels";
import { formatRoute } from "../lib/route";
import { AsyncButton, Mark, useActions } from "./common/parts";
import type { ShellData } from "./types";

function ThreadMark({ status, automation }: { status: RunStatus | undefined; automation: boolean }) {
  // 自動操作 OFF の操作待ちは手動の手順待ち（異常ではない）
  if (status === "waiting_user" && !automation) {
    return (
      <span className="tmark" title="手動待ち">
        <Hand aria-hidden="true" />
        <span className="sr">手動待ち</span>
      </span>
    );
  }
  switch (status) {
    case "running":
      return (
        <span className="tmark run" title="実行中">
          <LoaderCircle className="spin" aria-hidden="true" />
          <span className="sr">実行中</span>
        </span>
      );
    case "queued":
      return (
        <span className="tmark" title="予約中">
          <CalendarClock aria-hidden="true" />
          <span className="sr">予約中</span>
        </span>
      );
    case "waiting_user":
    case "needs_attention":
      return (
        <span className="tmark warn" title="要対応">
          <TriangleAlert aria-hidden="true" />
          <span className="sr">要対応</span>
        </span>
      );
    case "done":
    case "cancelled":
    case "failed":
    case undefined:
      return null;
  }
}

/** サイドバーの 1 項目：リンク＋削除（ホバー/フォーカスで出る小ボタン → その場で確認） */
function ThreadItem({
  thread,
  status,
  automation,
  current,
  onNavigate,
}: {
  thread: ThreadSummary;
  status: RunStatus | undefined;
  automation: boolean;
  current: boolean;
  onNavigate: () => void;
}) {
  const actions = useActions();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = thread.title || "無題のスレッド";
  const askRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirming) keepRef.current?.focus();
  }, [confirming]);
  if (confirming) {
    return (
      <li className="titem confirming">
        <p className="tconfirm" role="alert">
          <span className="tconfirm-q">「{title}」を削除しますか？ 会話と添付は元に戻せません（長期記憶は残ります）。</span>
          <span className="tconfirm-a">
            <AsyncButton
              className="btn sm danger"
              icon={<Trash2 aria-hidden="true" />}
              label="削除"
              busyLabel="削除中"
              onRun={async () => {
                setError(null);
                try {
                  await actions.deleteThread(thread.id);
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                }
              }}
            />
            <button
              ref={keepRef}
              type="button"
              className="btn sm ghost"
              onClick={() => {
                setConfirming(false);
                setError(null);
                requestAnimationFrame(() => askRef.current?.focus());
              }}
            >
              やめる
            </button>
          </span>
          {error ? <span className="tconfirm-err">{error}</span> : null}
        </p>
      </li>
    );
  }
  return (
    <li className="titem">
      <a href={formatRoute({ view: "chat", threadId: thread.id })} aria-current={current ? "page" : undefined} onClick={onNavigate}>
        <span className="ttitle">{title}</span>
        <ThreadMark status={status} automation={automation} />
      </a>
      <button ref={askRef} type="button" className="tdel" aria-label={`「${title}」を削除`} title="スレッドを削除" onClick={() => setConfirming(true)}>
        <Trash2 aria-hidden="true" />
      </button>
    </li>
  );
}

function Sidebar({ shell, onNavigate }: { shell: ShellData; onNavigate: () => void }) {
  const actions = useActions();
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const list = shell.threads
    .slice()
    .sort((a, b) => b.created - a.created)
    .filter((t) => (q ? t.title.toLowerCase().includes(q) : true));
  const route = shell.route;
  const current = route.view === "chat" ? route.threadId : null;
  const state = shell.cdpState ? DRIVER_LABELS[shell.cdpState] : null;
  const pending = shell.overview?.pending ?? 0;
  return (
    <>
      <div className="brand">
        <Mark className="brand-mark" />
        <span className="brand-name">Copilot Hub</span>
      </div>
      <button
        type="button"
        className="btn new-thread"
        onClick={() => {
          actions.navigate({ view: "chat", threadId: null });
          onNavigate();
        }}
      >
        <Plus aria-hidden="true" />
        新しいスレッド
      </button>
      <label className="search">
        <Search aria-hidden="true" />
        <span className="sr">スレッドを検索</span>
        <input type="search" value={query} placeholder="スレッドを検索" onChange={(e) => setQuery(e.target.value)} />
      </label>
      <nav className="tnav" aria-label="スレッド">
        {list.length === 0 ? (
          <p className="tnone">{q ? "一致するスレッドはありません" : "まだスレッドはありません"}</p>
        ) : (
          <ul className="tlist">
            {list.map((t) => (
              <ThreadItem key={t.id} thread={t} status={shell.threadStatus[t.id]} automation={shell.automation} current={current === t.id} onNavigate={onNavigate} />
            ))}
          </ul>
        )}
      </nav>
      <div className="side-foot">
        <a href="#/memory" aria-current={route.view === "memory" ? "page" : undefined} onClick={onNavigate}>
          <Database aria-hidden="true" />
          <span>長期記憶</span>
          {pending > 0 ? (
            <span className="count" aria-label={`承認待ち ${pending} 件`}>
              {pending}
            </span>
          ) : null}
        </a>
        <a href="#/settings" aria-current={route.view === "settings" ? "page" : undefined} onClick={onNavigate}>
          <SettingsIcon aria-hidden="true" />
          <span>設定</span>
        </a>
        {!shell.automation ? (
          <p className="conn idle">
            <Hand aria-hidden="true" />
            <span>手動モード（自動操作 OFF）</span>
          </p>
        ) : state ? (
          <p className={`conn ${state.tone}`}>
            {state.tone === "ok" || state.tone === "run" ? <Plug aria-hidden="true" /> : <Unplug aria-hidden="true" />}
            <span>{state.text}</span>
          </p>
        ) : null}
      </div>
    </>
  );
}

function ContextBar({
  shell,
  title,
  onMenu,
  menuRef,
  extra,
}: {
  shell: ShellData;
  title: string;
  onMenu: () => void;
  menuRef: RefObject<HTMLButtonElement | null>;
  extra?: ReactNode;
}) {
  const actions = useActions();
  const [error, setError] = useState<string | null>(null);
  // 自動操作 OFF は異常ではない：接続状態の代わりに「手動モード」を出し、接続ボタンは強調しない
  const state = shell.automation && shell.cdpState ? DRIVER_LABELS[shell.cdpState] : null;
  const sync = shell.overview?.sync ?? null;
  const accountTone = shell.cdpState === "account_mismatch" ? "warn" : shell.account ? "ok" : "idle";
  const accountText =
    shell.cdpState === "account_mismatch"
      ? "職場アカウントが不一致"
      : shell.account
        ? shell.cdpState === "ready" || shell.cdpState === "busy"
          ? "職場アカウント確認済み"
          : "職場アカウント設定済み"
        : "職場アカウント未設定";
  let syncText = "記憶";
  let syncTone = "ok";
  if (sync) {
    if (sync.mode === "local") syncText = "記憶 ローカルのみ";
    else if (sync.conflicts > 0) {
      syncText = `記憶 同期の競合 ${sync.conflicts}`;
      syncTone = "warn";
    } else if (sync.status === "running" || sync.status === "queued") {
      syncText = `記憶 ${SYNC_STATUS_LABELS[sync.status]}`;
      syncTone = "run";
    } else if (sync.status === "needs_attention") {
      syncText = "記憶 同期要確認";
      syncTone = "warn";
    } else syncText = sync.last > 0 ? `記憶 同期 ${formatRelative(sync.last, shell.now)}` : "記憶 未同期";
  }
  return (
    <header className="ctx">
      <button ref={menuRef} type="button" className="btn icon quiet menu" aria-label="メニューを開く" aria-controls="side" onClick={onMenu}>
        <Menu aria-hidden="true" />
      </button>
      <h1 className="ctx-title">{title}</h1>
      <span className="ctx-stats" aria-live="polite">
        {shell.stream === "reconnecting" ? (
          <span className="ctx-stat run">
            <LoaderCircle className="spin" aria-hidden="true" />
            再接続中
          </span>
        ) : null}
        {!shell.automation ? (
          <span className="ctx-stat idle">
            <Hand aria-hidden="true" />
            手動モード
          </span>
        ) : state ? (
          <span className={`ctx-stat ${state.tone}`}>
            {state.tone === "ok" || state.tone === "run" ? <Plug aria-hidden="true" /> : <Unplug aria-hidden="true" />}
            {state.text}
          </span>
        ) : null}
        <span className={`ctx-stat ${accountTone}`}>
          {accountTone === "ok" ? <UserRoundCheck aria-hidden="true" /> : <UserRound aria-hidden="true" />}
          {accountText}
        </span>
        <span className={`ctx-stat ${syncTone}`}>
          <Database aria-hidden="true" />
          {syncText}
        </span>
      </span>
      {state?.connectable ? (
        <AsyncButton
          className="btn sm strong"
          icon={<Plug aria-hidden="true" />}
          label="Edge に接続"
          busyLabel="接続中"
          onRun={async () => {
            setError(null);
            try {
              await actions.connectCdp();
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            }
          }}
        />
      ) : null}
      {extra}
      {error ? (
        <p className="ctx-err" role="alert">
          <TriangleAlert aria-hidden="true" />
          {error}
        </p>
      ) : null}
    </header>
  );
}

/** シェル：左サイドバー＋メイン（≤860px でサイドバーはドロワー） */
export function Shell({ shell, title, ctxExtra, children }: { shell: ShellData; title: string; ctxExtra?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const sideRef = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (!open) {
      // 閉じたら開いたボタンへフォーカスを戻す
      if (wasOpen.current) menuRef.current?.focus();
      wasOpen.current = false;
      return;
    }
    wasOpen.current = true;
    // 開いたらドロワーの先頭の操作要素へ
    sideRef.current?.querySelector<HTMLElement>("button, a[href], input")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const wide = window.matchMedia("(min-width: 861px)");
    const onWide = () => {
      if (wide.matches) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    wide.addEventListener("change", onWide);
    return () => {
      window.removeEventListener("keydown", onKey);
      wide.removeEventListener("change", onWide);
    };
  }, [open]);
  return (
    <div className={open ? "app drawer-open" : "app"}>
      <aside ref={sideRef} className="side" id="side" aria-label="ナビゲーション" aria-modal={open ? true : undefined} role={open ? "dialog" : undefined}>
        <button type="button" className="btn icon quiet side-close" aria-label="メニューを閉じる" onClick={() => setOpen(false)}>
          <X aria-hidden="true" />
        </button>
        <Sidebar shell={shell} onNavigate={() => setOpen(false)} />
      </aside>
      {open ? <div className="scrim" aria-hidden="true" onClick={() => setOpen(false)} /> : null}
      {/* ドロワー表示中は背面を inert（フォーカス・操作・読み上げの対象外） */}
      <main className="main" inert={open}>
        <ContextBar shell={shell} title={title} onMenu={() => setOpen(true)} menuRef={menuRef} extra={ctxExtra} />
        {children}
      </main>
    </div>
  );
}
