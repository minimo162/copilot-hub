/** 開発用デモ（`?demo=<状態名>`）。main.tsx から import.meta.env.DEV のときだけ読み込む */

import { useMemo, useState } from "react";
import type { DriverState, MemoryOverview, RunView, Settings } from "@hub/contracts";
import { screenAttachments } from "../lib/attach";
import type { Route } from "../lib/route";
import { ActionsContext } from "../ui/common/parts";
import { AppView, BootScreen, FatalScreen, SessionExpiredScreen } from "../ui/AppView";
import type { ChatData, DraftItem, DraftState, HubActions, ShellData, ThreadData } from "../ui/types";
import {
  ANSWER,
  ARCHIVE,
  CONFLICT,
  DEMO_NOW,
  INBOX,
  PAST_ANSWER,
  SETTINGS,
  THREADS,
  doneTasks,
  health,
  memoryFile,
  msg,
  overview,
  proposal,
  rulesProposal,
  run,
  runningTasks,
  task,
} from "./fixtures";

interface Scenario {
  route: Route;
  data?: ThreadData | null;
  loading?: boolean;
  draft?: Partial<DraftState>;
  cdp?: DriverState;
  automation?: boolean;
  overview?: MemoryOverview;
  screen?: "expired" | "fatal" | "boot";
  memoryTab?: string;
  stream?: "open" | "reconnecting";
  /** 保存済み設定の上書き（設定画面・SharePoint の導線） */
  settings?: Partial<Settings>;
}

const chat = (data: ThreadData | null, extra: Partial<Scenario> = {}): Scenario => ({
  route: { view: "chat", threadId: data?.thread.id ?? null },
  data,
  ...extra,
});

const weekly = THREADS[0];

function past(): RunView {
  return run("r-past", {
    text: "先週の定例の文字起こしから、決定事項だけ抜き出して。",
    attachments: [{ name: "定例MTG_文字起こし_2026-11-28.txt", size: 39_812 }],
    createdAt: new Date(2026, 11, 6, 9, 30).getTime(),
    startedAt: new Date(2026, 11, 6, 9, 30, 5).getTime(),
    finishedAt: new Date(2026, 11, 6, 9, 31, 52).getTime(),
    tasks: doneTasks().slice(0, 2).map((t) => ({ ...t, notes: [] })),
    memory: [],
  });
}

function thread(runs: RunView[], messages = [msg("r-past", PAST_ANSWER)], proposals = [proposal("p-ctx")], extra: Partial<ThreadData> = {}): ThreadData {
  return { thread: weekly, runs, messages, proposals, ...extra };
}

const SCENARIOS: Record<string, () => Scenario> = {
  empty: () => chat(null, { overview: overview({ pending: 0 }) }),
  loading: () => ({ route: { view: "chat", threadId: weekly.id }, data: null, loading: true }),
  done: () =>
    chat(thread([past(), run("r-now")], [msg("r-past", PAST_ANSWER), msg("r-now", ANSWER)]), {
      draft: { text: "" },
    }),
  running: () =>
    chat(
      thread(
        [
          past(),
          run("r-now", {
            status: "running",
            phase: "workers",
            finishedAt: null,
            turns: [run("x").turns[0]],
            tasks: runningTasks(),
          }),
        ],
        [msg("r-past", PAST_ANSWER)],
        [],
      ),
      { cdp: "busy" },
    ),
  planning: () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "running",
            phase: "plan",
            mode: null,
            finishedAt: null,
            tasks: [],
            memory: [],
            turns: [{ ...run("x").turns[0], status: "running", step: "generate", progress: "推論 18 秒", finishedAt: null }],
          }),
        ],
        [],
        [],
      ),
      { cdp: "busy" },
    ),
  direct: () =>
    chat(
      {
        thread: THREADS[1],
        runs: [
          run("r-direct", {
            threadId: THREADS[1].id,
            text: "経費精算の締め日はいつだっけ？",
            mode: "direct",
            attachments: [],
            tasks: [],
            turns: [run("x").turns[0]],
            memory: [{ name: "canonical/CONTEXT.md", hash: "0".repeat(64), lines: 1, total: 24, truncated: false }],
            createdAt: new Date(2026, 11, 6, 9, 58).getTime(),
            startedAt: new Date(2026, 11, 6, 9, 58, 2).getTime(),
            finishedAt: new Date(2026, 11, 6, 9, 58, 40).getTime(),
          }),
        ],
        messages: [
          { ...msg("r-direct", "経費精算の締めは **毎月 25 日** です（11/21 の決定）。25 日が休日の場合は、直前の営業日が締めになります。", "plan"), threadId: THREADS[1].id },
        ],
        proposals: [],
      },
      { draft: { text: "" } },
    ),
  degraded: () =>
    chat(
      thread(
        [
          run("r-now", {
            planRepaired: true,
            degraded: "single_worker",
            turns: [run("x").turns[0]],
            tasks: [task("T1", "依頼全体への回答（単一ワーカー）", "auto", "done", { attachments: run("x").attachments.map((a) => a.name), startedAt: new Date(2026, 11, 6, 10, 43).getTime() })],
            notes: [],
          }),
        ],
        [msg("r-now", ANSWER.replace(/\[W[2-4]\]/g, "[W1]"), "T1")],
        [],
      ),
    ),
  "worker-failed": () =>
    chat(
      thread(
        [
          run("r-now", {
            tasks: doneTasks().map((t) =>
              t.id === "T3"
                ? {
                    ...t,
                    status: "failed",
                    step: "generate",
                    modelUsed: "gpt",
                    notes: [{ code: "RESENT_NO_RESPONSE", text: "", at: DEMO_NOW }],
                    reason: "NO_RESPONSE",
                  }
                : t,
            ),
          }),
        ],
        [msg("r-now", ANSWER.replace("[W1][W3]", "[W1]").replace("[W2][W3]", "[W2]"))],
        [proposal("p-ctx")],
      ),
    ),
  "attach-excluded": () =>
    chat(null, {
      draft: {
        text: "",
        items: (() => {
          const existing: DraftItem[] = [
            { key: "k1", name: "見積比較.xlsx", size: 114_688, state: "ready", id: "att-1" },
            { key: "k2", name: "提案書_ドラフト_v3.pdf", size: 1_258_291, state: "uploading" },
          ];
          const { rejected } = screenAttachments(existing, [
            { name: "参考資料", size: 0, isDirectory: true },
            { name: "会議の録音.m4a", size: 18_000_000 },
            { name: "全社スキャン_2026年度上期_取引先別の請求書一式.pdf", size: 82 * 1024 * 1024 },
            { name: "見積比較.xlsx", size: 114_688 },
            { name: "メモ.txt", size: 0 },
          ]);
          return [...existing, ...rejected.map((r, i) => ({ key: `r${i}`, name: r.file.name, size: r.file.size, state: "rejected" as const, reason: r.reason }))];
        })(),
      },
    }),
  manual: () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "waiting_user",
            phase: "plan",
            mode: null,
            finishedAt: null,
            tasks: [],
            memory: [],
            turns: [{ ...run("x").turns[0], status: "waiting_user", step: "send", reason: "MANUAL", finishedAt: null }],
          }),
        ],
        [],
        [],
      ),
      { automation: false, cdp: "offline" },
    ),
  "manual-repair": () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "waiting_user",
            phase: "plan",
            mode: null,
            planRepaired: true,
            finishedAt: null,
            tasks: [],
            memory: [],
            turns: [{ ...run("x").turns[0], status: "waiting_user", step: "send", reason: "PLAN_REPAIR", attempt: 2, finishedAt: null }],
          }),
        ],
        [],
        [],
      ),
      { automation: false, cdp: "offline" },
    ),
  "manual-workers": () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "waiting_user",
            phase: "workers",
            finishedAt: null,
            turns: [run("x").turns[0]],
            // 自動操作 OFF の run：T1 は手動で貼り戻し済み（開始＝終了）、T2・T3 は手動待ち（実サーバーと同じく未開始）。窓は 1 つも開いていない
            tasks: runningTasks().map((t) =>
              t.id === "T1"
                ? { ...t, startedAt: t.finishedAt, windowOpened: undefined }
                : t.id === "T2" || t.id === "T3"
                  ? { ...t, status: "waiting_user", step: "send", progress: "", modelUsed: null, notes: [], reason: "MANUAL", startedAt: null, windowOpened: undefined }
                  : t,
            ),
          }),
        ],
        [],
        [],
      ),
      { automation: false, cdp: "offline" },
    ),
  // 手動で全ワーカーを貼り戻し、統合も手動待ち（窓は 1 つも開いていない：「閉じました」を出さない）
  "manual-integrate": () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "waiting_user",
            phase: "integrate",
            finishedAt: null,
            turns: [
              run("x").turns[0],
              { ...run("x").turns[1], status: "waiting_user", step: "send", reason: "MANUAL", startedAt: null, finishedAt: null },
            ],
            tasks: run("x").tasks.map((t) => ({ ...t, notes: [], modelUsed: t.model, startedAt: t.finishedAt, windowOpened: undefined })),
          }),
        ],
        [],
        [],
      ),
      { automation: false, cdp: "offline" },
    ),
  "attention-plan-failed": () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "needs_attention",
            phase: "plan",
            mode: null,
            reason: "UNKNOWN_DOM",
            finishedAt: null,
            tasks: [],
            memory: [],
            turns: [{ ...run("x").turns[0], status: "failed", step: "send", reason: "UNKNOWN_DOM", finishedAt: DEMO_NOW - 20_000 }],
          }),
        ],
        [],
        [],
      ),
      { cdp: "ready" },
    ),
  "attention-integrate-failed": () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "needs_attention",
            phase: "integrate",
            reason: "NO_RESPONSE",
            finishedAt: null,
            turns: [
              run("x").turns[0],
              { ...run("x").turns[1], status: "failed", step: "generate", reason: "NO_RESPONSE", finishedAt: DEMO_NOW - 15_000 },
            ],
          }),
        ],
        [],
        [],
      ),
      { cdp: "ready" },
    ),
  "attention-workers-failed": () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "needs_attention",
            phase: "workers",
            reason: "ALL_WORKERS_FAILED",
            finishedAt: null,
            turns: [run("x").turns[0]],
            tasks: runningTasks()
              .slice(0, 2)
              .map((t, i) => ({
                ...t,
                status: "failed" as const,
                step: i === 0 ? ("send" as const) : ("generate" as const),
                progress: "",
                finishedAt: DEMO_NOW - 30_000,
                reason: i === 0 ? "INPUT_MISMATCH" : "COPILOT_BUSY",
                notes: [],
              })),
          }),
        ],
        [],
        [],
      ),
      { cdp: "ready" },
    ),
  "attention-attach": () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "waiting_user",
            phase: "workers",
            finishedAt: null,
            turns: [run("x").turns[0]],
            tasks: runningTasks().map((t) =>
              t.id === "T2"
                ? { ...t, status: "waiting_user", step: "attach", progress: "", reason: "ATTACH_FAILED", notes: [{ code: "ATTACH_RETRIED", text: "ファイル選択方式に切り替え、開き直し 2 回まで試しました", at: DEMO_NOW }] }
                : t.id === "T3"
                  ? { ...t, status: "running", step: "generate", progress: "推論 12 秒" }
                  : t,
            ),
          }),
        ],
        [],
        [],
      ),
      { cdp: "busy" },
    ),
  "attention-signin": () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "waiting_user",
            phase: "plan",
            mode: null,
            finishedAt: null,
            tasks: [],
            memory: [],
            turns: [{ ...run("x").turns[0], status: "waiting_user", step: "launch", reason: "SIGNIN_REQUIRED", finishedAt: null }],
          }),
        ],
        [],
        [],
      ),
      { cdp: "signin_required" },
    ),
  "attention-cdp": () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "waiting_user",
            phase: "workers",
            finishedAt: null,
            turns: [run("x").turns[0]],
            tasks: runningTasks().map((t) =>
              t.status === "running" || t.status === "retrying" ? { ...t, status: "waiting_user", progress: "", reason: "CDP_OFFLINE" } : t,
            ),
          }),
        ],
        [],
        [],
      ),
      { cdp: "offline" },
    ),
  "attention-limit": () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "needs_attention",
            phase: "workers",
            finishedAt: null,
            reason: "COPILOT_LIMIT_AUTO",
            turns: [run("x").turns[0]],
            tasks: runningTasks().map((t) =>
              t.id === "T2" || t.id === "T3"
                ? {
                    ...t,
                    status: "failed",
                    step: "generate",
                    modelUsed: "auto",
                    progress: "",
                    finishedAt: DEMO_NOW - 30_000,
                    reason: "COPILOT_LIMIT_AUTO",
                    notes: [{ code: "MODEL_FALLBACK", text: "", at: DEMO_NOW }],
                  }
                : t,
            ),
          }),
        ],
        [],
        [],
      ),
    ),
  cancelled: () =>
    chat(
      thread(
        [
          run("r-now", {
            status: "cancelled",
            phase: "workers",
            finishedAt: DEMO_NOW - 60_000,
            turns: [run("x").turns[0]],
            tasks: runningTasks().map((t) =>
              t.status === "done" ? t : { ...t, status: "cancelled", progress: "", finishedAt: DEMO_NOW - 60_000 },
            ),
          }),
        ],
        [],
        [],
      ),
    ),
  queued: () =>
    chat(
      thread(
        [
          run("r-now", { status: "running", phase: "workers", finishedAt: null, turns: [run("x").turns[0]], tasks: runningTasks() }),
          run("r-next", {
            status: "queued",
            phase: "plan",
            mode: null,
            text: "まとめた ToDo を、担当ごとに送れる短い依頼文にして。",
            attachments: [],
            tasks: [],
            turns: [],
            memory: [],
            createdAt: new Date(2026, 11, 6, 10, 47, 30).getTime(),
            startedAt: null,
            finishedAt: null,
          }),
        ],
        [],
        [],
      ),
      { cdp: "busy", draft: { text: "もう 1 件追加で頼みたいこと" } },
    ),
  "memory-conflict": () =>
    chat(
      thread(
        [run("r-now")],
        [msg("r-now", ANSWER)],
        [proposal("p-ctx", { createdAt: DEMO_NOW }), rulesProposal()].map((p) => ({ ...p, runId: "r-now" })),
        { noticeIds: ["p-ctx"] },
      ),
    ),
  "memory-applied": () =>
    chat(
      thread(
        [run("r-now")],
        [msg("r-now", ANSWER)],
        [
          proposal("p-ctx", { status: "approved", decidedAt: new Date(2026, 11, 6, 10, 46).getTime() }),
          { ...rulesProposal(), runId: "r-now", status: "rejected", decidedAt: new Date(2026, 11, 6, 10, 46, 20).getTime() },
        ],
      ),
    ),
  memory: () => ({ route: { view: "memory" }, overview: overview({ pending: 1 }), memoryTab: "CONTEXT.md" }),
  "memory-local": () => ({ route: { view: "memory" }, overview: overview({ mode: "local", pending: 0 }), memoryTab: "INDEX.md" }),
  "memory-sync-conflict": () => ({
    route: { view: "memory" },
    overview: overview({ pending: 0, conflicts: 1, status: "needs_attention" }),
    memoryTab: "CONTEXT.md",
  }),
  "memory-inbox": () => ({ route: { view: "memory" }, overview: overview({ pending: 0 }), memoryTab: "inbox" }),
  settings: () => ({ route: { view: "settings" } }),
  "settings-personal": () => ({
    route: { view: "settings" },
    cdp: "ready",
    settings: { accountKind: "personal", account: "", copilotUrl: "https://m365.cloud.microsoft/chat" },
  }),
  // 個人＋SharePoint 未使用でサインインが要る：「職場アカウントにサインイン」と出さない
  "settings-personal-signin": () => ({
    route: { view: "settings" },
    cdp: "signin_required",
    settings: { accountKind: "personal", account: "", copilotUrl: "https://copilot.cloud.microsoft/chat", site: "" },
  }),
  "settings-personal-sp": () => ({
    route: { view: "settings" },
    automation: false,
    cdp: "offline",
    settings: { automation: false, accountKind: "personal", account: "", copilotUrl: "https://copilot.cloud.microsoft/chat", site: "https://（会社のSharePoint）/sites/（チーム名）" },
  }),
  "settings-sp-missing": () => ({ route: { view: "settings" }, automation: false, cdp: "offline", settings: { automation: false, account: "", site: "https://（会社のSharePoint）/sites/（チーム名）" } }),
  "settings-sp-ready": () => ({ route: { view: "settings" }, automation: false, cdp: "offline", settings: { automation: false, site: "https://（会社のSharePoint）/sites/（チーム名）", baseFolder: "General/copilot-hub-memory" } }),
  "settings-sp-signin": () => ({ route: { view: "settings" }, automation: false, cdp: "signin_required", settings: { automation: false, site: "https://（会社のSharePoint）/sites/（チーム名）" } }),
  "memory-sync-noaccount": () => ({
    route: { view: "memory" },
    overview: overview({ pending: 0 }),
    memoryTab: "CONTEXT.md",
    cdp: "offline",
    settings: { account: "", site: "https://（会社のSharePoint）/sites/（チーム名）" },
  }),
  "memory-sync-offline": () => ({
    route: { view: "memory" },
    overview: overview({ pending: 0 }),
    memoryTab: "CONTEXT.md",
    automation: false,
    cdp: "offline",
    settings: { automation: false, site: "https://（会社のSharePoint）/sites/（チーム名）" },
  }),
  "session-expired": () => ({ route: { view: "chat", threadId: null }, screen: "expired" }),
  fatal: () => ({ route: { view: "chat", threadId: null }, screen: "fatal" }),
  boot: () => ({ route: { view: "chat", threadId: null }, screen: "boot" }),
  reconnecting: () => chat(thread([past(), run("r-now")], [msg("r-past", PAST_ANSWER), msg("r-now", ANSWER)]), { stream: "reconnecting" }),
};

export const DEMO_STATES = Object.keys(SCENARIOS);

const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms));

export function DemoApp({ state }: { state: string }) {
  const make = SCENARIOS[state] ?? SCENARIOS.empty;
  const [sc] = useState(() => {
    const s = make();
    if (s.memoryTab) {
      try {
        sessionStorage.setItem("hub.memoryTab", s.memoryTab);
      } catch {
        /* noop */
      }
    }
    return s;
  });
  const [draft, setDraftState] = useState<DraftState>(() => ({
    text: "",
    items: [],
    concurrency: 3,
    modelPreference: "assign",
    ...sc.draft,
  }));
  const [data, setData] = useState<ThreadData | null>(sc.data ?? null);

  const actions = useMemo<HubActions>(
    () => ({
      navigate: (route) => {
        location.hash = route.view === "chat" ? (route.threadId ? `#/t/${route.threadId}` : "#/") : `#/${route.view}`;
      },
      setDraft: (update) => setDraftState((d) => update(d)),
      addFiles: (files) =>
        setDraftState((d) => {
          const live = d.items.filter((i) => i.state === "ready" || i.state === "uploading");
          const { accepted, rejected } = screenAttachments(live, files);
          return {
            ...d,
            items: [
              ...d.items,
              ...accepted.map((f, i) => ({ key: `n${Date.now()}${i}`, name: f.name, size: f.size, state: "ready" as const, id: `x${i}` })),
              ...rejected.map((r, i) => ({ key: `j${Date.now()}${i}`, name: r.file.name, size: r.file.size, state: "rejected" as const, reason: r.reason })),
            ],
          };
        }),
      removeDraftItem: (key) => setDraftState((d) => ({ ...d, items: d.items.filter((i) => i.key !== key) })),
      send: async () => {
        await wait();
        setDraftState((d) => ({ ...d, text: "", items: [] }));
      },
      cancelRun: async () => {
        await wait();
      },
      decide: async () => {
        await wait();
      },
      reconnect: async () => {
        await wait();
      },
      loadPrompt: async (_runId, turnId) => {
        await wait(80);
        const r = sc.data?.runs.find((x) => x.status !== "done") ?? null;
        const t = r?.turns.find((x) => x.turnId === turnId);
        if (t?.reason === "PLAN_REPAIR") {
          return { prompt: "（デモ）計画 JSON の修復依頼：直前の計画をこの契約に合わせて直してください。", attachments: [] };
        }
        const task = r?.tasks.find((x) => x.id === turnId);
        return {
          prompt: "（デモ）Copilot へ送るプロンプト全文がここに入ります。",
          attachments: task ? task.attachments : (r?.attachments.map((a) => a.name) ?? []),
        };
      },
      submitManual: async () => {
        await wait();
      },
      connectCdp: async () => {
        await wait();
      },
      deleteThread: async () => {
        await wait();
        throw new Error("実行中は削除できません。");
      },
      decideProposal: async (p, decision) => {
        await wait();
        setData((d) => (d ? { ...d, proposals: d.proposals.map((x) => (x.id === p.id ? { ...x, status: decision === "approve" ? "approved" : "rejected", decidedAt: Date.now() } : x)) } : d));
        return { kind: "ok" };
      },
      loadMemoryFile: async (name) => {
        await wait(50);
        return memoryFile(name);
      },
      loadMemoryList: async (folder) => {
        await wait(50);
        return folder === "inbox" ? INBOX : ARCHIVE;
      },
      loadPendingProposals: async () => {
        await wait(50);
        return (sc.overview?.pending ?? 0) > 0 ? [proposal("p-ctx")] : [];
      },
      createProposal: async (input) => {
        await wait();
        return proposal("p-manual", { source: "manual", runId: null, threadId: null, target: input.target, items: [] });
      },
      loadSyncStatus: async () => {
        await wait(50);
        return { id: "sync", status: "needs_attention", last: DEMO_NOW - 120_000, reason: "", next: 0, mode: "sharepoint", conflicts: [CONFLICT], pending: 0 };
      },
      syncNow: async () => {
        await wait();
      },
      resolveConflict: async () => {
        await wait();
        return { kind: "ok" };
      },
      loadSettings: async () => {
        await wait(50);
        return { ...SETTINGS, ...sc.settings };
      },
      saveSettings: async (patch) => {
        await wait();
        return { ...SETTINGS, ...sc.settings, ...patch };
      },
      initFolders: async () => {
        await wait();
        return { root: "（チーム名）/copilot-hub", created: ["canonical", "inbox"], existing: ["archive", "archive/versions"] };
      },
    }),
    [sc],
  );

  if (sc.screen === "expired") return <SessionExpiredScreen />;
  if (sc.screen === "fatal") return <FatalScreen message="サーバーに接続できません" onRetry={() => undefined} />;
  if (sc.screen === "boot") return <BootScreen />;

  const route = sc.route;
  const threadStatus: ShellData["threadStatus"] = { "th-research": "queued", "th-minutes": "done" };
  const live = data?.runs.find((r) => r.status === "running" || r.status === "waiting_user" || r.status === "needs_attention");
  if (live) threadStatus[live.threadId] = live.status;
  const cdp = sc.cdp ?? "ready";
  const shell: ShellData = {
    route,
    threads: THREADS,
    threadStatus,
    automation: sc.automation ?? true,
    health: health(cdp, sc.automation ?? true),
    cdpState: cdp,
    overview: sc.overview ?? overview(),
    accountKind: sc.settings?.accountKind ?? SETTINGS.accountKind,
    account: sc.settings?.account ?? SETTINGS.account,
    settings: { ...SETTINGS, ...sc.settings },
    site: sc.settings?.site ?? SETTINGS.site,
    stream: sc.stream ?? "open",
    now: DEMO_NOW,
  };
  const chatData: ChatData = {
    threadId: route.view === "chat" ? route.threadId : null,
    data,
    loading: sc.loading ?? false,
    loadError: null,
    draft,
    sending: false,
    sendError: null,
    automation: sc.automation ?? true,
  };
  return (
    <ActionsContext.Provider value={actions}>
      <AppView shell={shell} chat={chatData} />
    </ActionsContext.Provider>
  );
}
