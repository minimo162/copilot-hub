import { createRoot } from "react-dom/client";
import { useEffect, useState, useRef } from "react";
import {
  Layers,
  PanelRight,
  Plus,
  Search,
  MessagesSquare,
  Folder,
  FileText,
  RefreshCw,
  SlidersHorizontal,
  Activity,
  Database,
  ChevronRight,
  X,
} from "lucide-react";
import { api, login, subscribe, trackActivity } from "./runtime/api";
import { Conversation, roles } from "./chat/Conversation";
import { ApprovalCard, Manual } from "./panes/Cards";
import type { Approval, Run, Thread, Msg } from "@hub/contracts";
import type { FileEntry, Conflict, Proposal } from "@hub/contracts";
import type { Settings } from "@hub/contracts";
import { Inspector, type Health } from "./inspector/Inspector";
import { label } from "./runtime/labels";
import "./style.css";
type Snap = {
  cursor: number;
  messages: Msg[];
  runs: Omit<Run, "prompt">[];
  approvals: Approval[];
};
type FolderResult = { root: string; created: string[]; existing: string[] };
type Tree = { files: Omit<FileEntry, "text">[]; proposals: Proposal[] };
type Sync = {
  status: string;
  last: number;
  pending: number;
  reason: string;
  conflicts: Conflict[];
  issues?: { name: string; reason: string }[];
};
const empty: Snap = { cursor: 0, messages: [], runs: [], approvals: [] };
function mergeMessage(messages: Msg[], next: Msg) {
  const i = messages.findIndex((m) => m.id === next.id);
  if (i < 0) messages.push(next);
  else if (messages[i].revision < next.revision) messages[i] = next;
}
function App() {
  const [threads, threadsTo] = useState<Thread[]>([]),
    [id, select] = useState(sessionStorage.getItem("selected") ?? ""),
    [snap, snapshot] = useState<Snap>(empty),
    [tree, treeTo] = useState<Tree>({ files: [], proposals: [] }),
    [sync, syncTo] = useState<Sync>(),
    [health, healthTo] = useState<Health>();
  const [query, search] = useState(""),
    [right, inspect] = useState(() => window.innerWidth > 820),
    [tab, section] = useState("threads"),
    [err, error] = useState(""),
    [ready, init] = useState(false),
    [seq, refresh] = useState(0),
    [settings, configure] = useState<Settings>(),
    [file, openFile] = useState<FileEntry & { hash: string }>(),
    [edit, editText] = useState(""),
    [folders, setFolders] = useState<FolderResult>(),
    [loading, load] = useState(false);
  useEffect(() => (ready ? trackActivity(error) : undefined), [ready]);
  const current = useRef(id);
  current.current = id;
  const approvalEvents = useRef(new Map<string, number>());
  const requests = useRef(new Map<string, number>());
  async function fetchPart<T>(path: string, apply: (value: T) => void) {
    const seq = (requests.current.get(path) ?? 0) + 1;
    requests.current.set(path, seq);
    try {
      const value = await api<T>(path);
      if (requests.current.get(path) === seq) apply(value);
    } catch (e) {
      if (requests.current.get(path) === seq) error((e as Error).message);
    }
  }
  function listThreads() {
    return fetchPart<{ threads: Thread[] }>("/threads", ({ threads }) => {
      threadsTo(threads);
      if (!threads.some((t) => t.id === current.current))
        switchTo(threads[0]?.id ?? "");
    });
  }
  const treeUpdate = () => fetchPart<Tree>("/memory/tree", treeTo);
  const syncUpdate = () => fetchPart<Sync>("/sync/status", syncTo);
  const healthUpdate = () => fetchPart<Health>("/health", healthTo);
  function threadUpdate(threadId: string) {
    if (!threadId) return;
    void fetchPart<Snap>("/threads/" + threadId, (value) => {
      if (current.current !== threadId) return;
      snapshot((old) => {
        const messages = [...value.messages];
        for (const m of old.messages.filter((m) => m.threadId === threadId))
          mergeMessage(messages, m);
        const approvals = [...value.approvals];
        for (const a of old.approvals.filter(
          (a) =>
            a.threadId === threadId &&
            (approvalEvents.current.get(a.id) ?? 0) > value.cursor,
        )) {
          const i = approvals.findIndex((item) => item.id === a.id);
          if (i < 0) approvals.push(a);
          else approvals[i] = a;
        }
        return { ...value, messages, approvals };
      });
    });
  }
  useEffect(() => {
    let off = () => {},
      alive = true;
    void (async () => {
      await login();
      const list = await api<{ cursor: number; threads: Thread[] }>("/threads");
      if (!alive) return;
      threadsTo(list.threads);
      if (!list.threads.some((t) => t.id === current.current))
        switchTo(list.threads[0]?.id ?? "");
      off = subscribe(list.cursor, (type, data, eventId = 0) => {
        if (!type) {
          refresh((n) => n + 1);
          return;
        }
        if (type === "message.snapshot") {
          if (data.threadId === current.current)
            snapshot((old) => {
              const messages = [...old.messages];
              mergeMessage(messages, data);
              return { ...old, messages };
            });
          if (data.role === "user") void listThreads();
        } else if (
          (type === "tool.status" || type === "approval.required") &&
          data.tool &&
          data.executor !== undefined
        ) {
          if (data.threadId === current.current) {
            // An older in-flight thread response must not replace this approval.
            approvalEvents.current.set(data.id, eventId);
            snapshot((old) => {
              if (eventId <= old.cursor) return old;
              const approvals = old.approvals.filter((a) => a.id !== data.id);
              const existing = old.approvals.findIndex((a) => a.id === data.id);
              approvals.splice(
                existing < 0 ? approvals.length : existing,
                0,
                data,
              );
              return { ...old, approvals };
            });
          }
          if (data.status === "done") void healthUpdate();
        } else if (type === "cdp.status") {
          healthTo((h) => h && { ...h, cdp: data.state });
        } else if (type === "sync.status") {
          void syncUpdate();
          if (data.status !== "running" && data.status !== "queued")
            void treeUpdate();
        } else if (type === "memory.diff") {
          void treeUpdate();
        } else {
          if (!data.runId && type === "run.stage") void listThreads();
          if (data.threadId === current.current && !data.deleted)
            threadUpdate(data.threadId);
          if (
            type.startsWith("run.") ||
            (type === "tool.status" && data.status === "done")
          )
            void healthUpdate();
        }
      });
      init(true);
    })().catch((e) => error(e.message));
    return () => {
      alive = false;
      off();
    };
  }, []);
  useEffect(() => {
    if (ready) {
      void listThreads();
      void treeUpdate();
      void syncUpdate();
      void healthUpdate();
    }
  }, [ready, seq]);
  useEffect(() => {
    if (ready) {
      threadUpdate(id);
      sessionStorage.setItem("selected", id);
    }
  }, [ready, id, seq]);
  async function perform<T>(f: () => Promise<T>) {
    try {
      const result = await f();
      refresh((n) => n + 1);
      error("");
      return result;
    } catch (e) {
      refresh((n) => n + 1);
      error((e as Error).message);
      throw e;
    }
  }
  const act = async (p: string, b?: unknown) => {
    await perform(() => api(p, b)).catch(() => undefined);
  };
  function switchTo(next: string) {
    if (current.current === next) return;
    approvalEvents.current.clear();
    current.current = next;
    snapshot(empty);
    select(next);
  }
  async function newThread() {
    const t = await api<Thread>("/threads", {});
    switchTo(t.id);
    return t.id;
  }
  async function send(text: string, mode: string) {
    await perform(async () => {
      const thread = id || (await newThread()),
        key = "pending-send/" + thread;
      const old = JSON.parse(sessionStorage.getItem(key) ?? "null") as {
        text: string;
        mode: string;
        clientRequestId: string;
      } | null;
      const request =
        old?.text === text && old.mode === mode
          ? old
          : { clientRequestId: crypto.randomUUID(), text, mode };
      sessionStorage.setItem(key, JSON.stringify(request));
      await api("/threads/" + thread + "/runs", request);
      sessionStorage.removeItem(key);
    });
  }
  const r = snap.runs.at(-1),
    active = snap.runs.find(
      (x) => !["done", "failed", "cancelled"].includes(x.status),
    ),
    title = threads.find((x) => x.id === id)?.title ?? "新しいスレッド";
  async function showFile(fid: string) {
    await perform(async () => {
      const f = await api<NonNullable<typeof file>>(
        "/memory/file?id=" + encodeURIComponent(fid),
      );
      openFile(f);
      editText(f.text);
    }).catch(() => {});
  }
  const diffs = [...tree.proposals, ...(sync?.conflicts ?? [])];
  return (
    <div className={"shell " + (!right ? "closed" : "")}>
      <aside className="sidebar">
        <div className="brand">
          <span>
            <Layers />
          </span>
          Copilot Hub
        </div>
        <button
          className="new"
          disabled={!ready}
          onClick={() => void perform(newThread).catch(() => {})}
        >
          <Plus /> 新しいスレッド
        </button>
        <nav>
          <button
            aria-pressed={tab === "threads"}
            onClick={() => section("threads")}
          >
            <MessagesSquare />
            スレッド
          </button>
          <button
            aria-pressed={tab === "memory"}
            onClick={() => section("memory")}
          >
            <Database />
            記憶
          </button>
        </nav>
        <div className="sidebody">
          {tab === "threads" ? (
            <>
              <label className="search">
                <Search size={15} />
                <input
                  placeholder="スレッドを検索"
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
              </label>
              {threads
                .filter((t) =>
                  t.title.toLowerCase().includes(query.toLowerCase()),
                )
                .map((t) => (
                  <button
                    className={"row " + (id === t.id ? "selected" : "")}
                    key={t.id}
                    onClick={() => switchTo(t.id)}
                  >
                    <MessagesSquare />
                    {t.title}
                  </button>
                ))}
              {!threads.length && <small>スレッドはまだありません</small>}
            </>
          ) : (
            Array.from(
              new Set(tree.files.map((f) => f.name.split("/")[0])),
            ).map((dir) => (
              <details open={dir === "canonical"} key={dir}>
                <summary>
                  <Folder size={15} /> {dir}
                </summary>
                {tree.files
                  .filter((f) => f.name.startsWith(dir + "/"))
                  .map((f) => (
                    <button
                      className="row"
                      key={f.id}
                      onClick={() => void showFile(f.id)}
                    >
                      <FileText />
                      {f.name.slice(dir.length + 1)}{" "}
                      <small>
                        {sync?.conflicts.some((c) => c.fileId === f.id)
                          ? "競合"
                          : f.dirty || !f.etag
                            ? "未送信"
                            : "反映済み"}
                      </small>
                    </button>
                  ))}
              </details>
            ))
          )}
        </div>
        <div className="sync">
          <div>
            <span className="dot" />{" "}
            {sync?.conflicts.length
              ? "競合あり"
              : sync?.pending
                ? "未送信あり"
                : sync?.last
                  ? "SharePoint 反映済み"
                  : "端末に保存済み"}
            <button
              title="同期"
              disabled={!ready || sync?.status === "running"}
              onClick={() => void act("/sync", {})}
            >
              <RefreshCw />
            </button>
          </div>
          <small>
            {sync?.last ? new Date(sync.last).toLocaleString() : "未同期"} ·
            未送信 {sync?.pending ?? 0}
          </small>
          {sync?.issues?.map((x, i) => (
            <small key={i}>
              {x.name} · {label(x.reason)}
            </small>
          ))}
          {sync?.reason && (
            <small>
              {sync.reason === "AUTH_REQUIRED"
                ? "専用 Edge で再ログインして同期してください"
                : label(sync.reason)}
            </small>
          )}
          {!!sync?.conflicts.length && (
            <button
              onClick={() => {
                inspect(true);
                document.querySelector(".diff")?.scrollIntoView();
              }}
            >
              競合を解決
            </button>
          )}
        </div>
        <button
          className="settings"
          disabled={!ready}
          onClick={() =>
            void api<Settings>("/settings")
              .then((value) => { setFolders(undefined); configure(value); })
              .catch((e) => error(e.message))
          }
        >
          <SlidersHorizontal />
          設定
        </button>
      </aside>
      <main>
        <header className="top">
          <span>
            <MessagesSquare /> <ChevronRight /> {title}
          </span>
          {id && (
            <button
              onClick={() => {
                if (window.confirm("このスレッドと会話履歴を削除しますか？"))
                  void perform(() =>
                    api("/threads/" + id, undefined, "DELETE").then(() =>
                      switchTo(""),
                    ),
                  ).catch(() => {});
              }}
            >
              スレッドを削除
            </button>
          )}
          <button
            title="インスペクターの開閉"
            aria-expanded={right}
            onClick={() => inspect(!right)}
          >
            <PanelRight />
          </button>
        </header>
        {err && (
          <div role="alert" className="error">
            {err === "SESSION_REQUIRED" || err === "TOKEN_EXPIRED"
              ? "セッションの有効期限が切れました。アプリを再起動してください。"
              : label(err)}
            <button aria-label="閉じる" onClick={() => error("")}>
              <X />
            </button>
          </div>
        )}
        <Conversation
          key={id}
          id={id}
          messages={snap.messages}
          generating={active?.status === "running"}
          cardState={[
            active?.id,
            active?.version,
            ...snap.approvals.map((a) => a.id + a.version + a.status),
          ].join("/")}
          demoReady={!!health?.demoReady}
          busy={!!active || !ready}
          send={send}
          cancel={() => {
            if (active)
              void act("/runs/" + active.id + "/cancel", {
                version: active.version,
                stage: active.stage,
              });
          }}
        >
          {active && (
            <p className="status">
              <Activity /> {roles[active.stage]} · {label(active.status)}{" "}
              {active.status === "queued"
                ? "（待機 " + health?.queue + " 件）"
                : ""}
            </p>
          )}
          {active &&
            ["waiting_user", "needs_attention"].includes(active.status) && (
              <Manual key={active.id + active.version} r={active} act={act} />
            )}
          {snap.approvals.map((a) => (
            <ApprovalCard key={a.id + "/" + a.version} a={a} act={act} />
          ))}
        </Conversation>
      </main>
      {right && (
        <Inspector r={r} health={health} diffs={diffs} tree={tree} act={act} />
      )}
      {(settings || file) && (
        <dialog
          ref={(el) => {
            if (el && !el.open) el.showModal();
          }}
          onCancel={(e) => {
            e.preventDefault();
            configure(undefined);
            openFile(undefined);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              configure(undefined);
              openFile(undefined);
            }
          }}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              load(true);
              try {
                if (settings) {
                  await perform(() => api("/settings", settings, "PATCH"));
                  configure(undefined);
                } else if (file) {
                  await perform(() =>
                    api("/memory/proposals", {
                      fileId: file.id,
                      baseHash: file.hash,
                      proposedText: edit,
                    }),
                  );
                  openFile(undefined);
                  inspect(true);
                }
              } catch {
              } finally {
                load(false);
              }
            }}
          >
            <header>
              <h2>{settings ? "接続設定" : file?.name}</h2>
              <button
                type="button"
                aria-label="閉じる"
                onClick={() => {
                  configure(undefined);
                  openFile(undefined);
                }}
              >
                <X />
              </button>
            </header>
            {settings ? (
              <>
                {(
                  [
                    "account",
                    "site",
                    "library",
                    "baseFolder",
                    "copilotUrl",
                    "cdpPort",
                  ] as const
                ).map((k, i) => (
                  <label key={k}>
                    {
                      [
                        "職場アカウント",
                        "SharePoint サイト URL",
                        "記憶ライブラリ",
                        "基点フォルダー（例 General/copilot-hub-memory、空欄は直下）",
                        "Copilot URL",
                        "CDP ポート",
                      ][i]
                    }
                    <input
                      placeholder={k === "baseFolder" ? "General/copilot-hub-memory" : undefined}
                      value={settings[k]}
                      onChange={(e) => {
                        setFolders(undefined);
                        configure({
                          ...settings,
                          [k]:
                            k === "cdpPort"
                              ? Number(e.target.value)
                              : e.target.value,
                        });
                      }}
                    />
                  </label>
                ))}
                <button type="button" disabled={loading || !settings.site || !settings.account}
                  onClick={async () => {
                    load(true);
                    setFolders(undefined);
                    try {
                      const result = await perform(async () => {
                        configure(await api<Settings>("/settings", settings, "PATCH"));
                        return api<FolderResult>("/sync/init-folders", {});
                      });
                      setFolders(result);
                    } catch {
                      // perform displays the API error in this dialog.
                    } finally {
                      load(false);
                    }
                  }}>設定を保存して記憶フォルダーを初期化</button>
                {folders && <div role="status">
                  <p>初期化済み {folders.root}</p>
                  <p>今回作成（{folders.created.length} 件） {folders.created.join("、")}</p>
                  <p>既存（{folders.existing.length} 件） {folders.existing.join("、")}</p>
                </div>}
                <label>
                  <input
                    type="checkbox"
                    checked={settings.automation}
                    onChange={(e) =>
                      configure({ ...settings, automation: e.target.checked })
                    }
                  />{" "}
                  Copilot の Edge 自動操作を有効化（保存後に再起動）
                </label>
              </>
            ) : (
              <textarea
                aria-label="記憶本文"
                value={edit}
                readOnly={!file?.name.startsWith("canonical/")}
                onChange={(e) => editText(e.target.value)}
              />
            )}
            {err && <p role="alert">{label(err)}</p>}
            {(settings || file?.name.startsWith("canonical/")) && (
              <button disabled={loading} className="primary">
                {settings ? "設定を保存" : "差分を作成"}
              </button>
            )}
          </form>
        </dialog>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
