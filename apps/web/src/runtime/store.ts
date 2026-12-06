/** 実サーバーにつなぐ状態ストア（React 外。useSyncExternalStore で購読する） */

import {
  CONCURRENCY,
  runViewSchema,
  type Attachment,
  type Conflict,
  type DriverState,
  type HealthAuthenticated,
  type MemoryOverview,
  type MemoryProposal,
  type Msg,
  type RunStatus,
  type Settings,
  type ThreadSummary,
} from "@hub/contracts";
import { screenAttachments } from "../lib/attach";
import { mergeThreadParts, singleFlight, threadStatusOf, upsertRun, upsertMessage } from "../lib/merge";
import { clearDraft, loadDraft, saveDraft } from "../lib/draft";
import { apiErrorText, driverLabel } from "../lib/labels";
import { formatRoute, parseRoute, tokenFromHash, type Route } from "../lib/route";
import type { ChatData, ConflictOutcome, DraftItem, DraftState, HubActions, PickedFile, ProposalOutcome, ShellData, ThreadData } from "../ui/types";
import { HubApiError, api, newClientRequestId, setSessionExpiredHandler } from "./api";
import { subscribe, type HubEvent, type StreamState, type Subscription } from "./events";

export interface StoreState {
  phase: "boot" | "ready" | "expired" | "fatal";
  fatal: string;
  route: Route;
  threads: ThreadSummary[];
  threadRuns: Record<string, Record<string, RunStatus>>;
  health: HealthAuthenticated | null;
  cdpState: DriverState | null;
  overview: MemoryOverview | null;
  settings: Settings | null;
  stream: StreamState;
  threadId: string | null;
  data: ThreadData | null;
  loading: boolean;
  loadError: string | null;
  draft: DraftState;
  sending: boolean;
  sendError: string | null;
}

export { threadStatusOf };

function errText(e: unknown): string {
  if (e instanceof HubApiError) return apiErrorText(e.code);
  return e instanceof Error ? e.message : String(e);
}

/** 409 DIFF_CHANGED の current が同期競合の形か（contracts に検証スキーマが無いため形だけ確かめる） */
function asConflict(v: unknown): Conflict | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  return typeof o.id === "string" && typeof o.expectedHash === "string" && typeof o.etag === "string" && Array.isArray(o.diff)
    ? (v as Conflict)
    : null;
}

let keySeq = 0;
const itemKey = () => `a${++keySeq}`;

export class HubStore {
  private state: StoreState;
  private listeners = new Set<() => void>();
  private sse: Subscription | null = null;
  private snapshotAbort: AbortController | null = null;
  private uploads = new Map<string, AbortController>();
  private sendingNow = false;
  /** スレッド移動のたびに増やす（非同期処理の完了時に、利用者がまだ同じ場所にいるかを照合する） */
  private navEpoch = 0;
  private disposed = false;
  /** 起動 URL の一度きりトークン（読んだら即座に URL から消す） */
  private token: string | null;
  readonly actions: HubActions;

  constructor() {
    this.token = tokenFromHash(location.hash);
    if (this.token) history.replaceState(null, "", `${location.pathname}${location.search}#/`);
    const route = parseRoute(location.hash);
    const threadId = route.view === "chat" ? route.threadId : null;
    const stored = loadDraft(threadId);
    this.state = {
      phase: "boot",
      fatal: "",
      route,
      threads: [],
      threadRuns: {},
      health: null,
      cdpState: null,
      overview: null,
      settings: null,
      stream: "open",
      threadId,
      data: null,
      loading: threadId !== null,
      loadError: null,
      draft: {
        text: stored.text,
        items: [],
        concurrency: stored.concurrency ?? CONCURRENCY.default,
        modelPreference: stored.modelPreference,
      },
      sending: false,
      sendError: null,
    };
    this.actions = this.makeActions();
  }

  getState = (): StoreState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private set(patch: Partial<StoreState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  // ---------- 起動 ----------

  async boot(): Promise<void> {
    this.disposed = false;
    setSessionExpiredHandler(() => this.expire());
    this.set({ phase: "boot", fatal: "" });
    try {
      const token = this.token;
      this.token = null;
      await api.session(token);
      const seq = ++this.fetchSeq;
      const [threads, health, overview, settings] = await Promise.all([
        api.threads(),
        api.health(),
        api.memoryOverview().catch(() => null),
        api.settings().catch(() => null),
      ]);
      const auth = "version" in health ? health : null;
      for (const k of ["settings", "health", "overview"] as const) this.accept(k, seq);
      this.set({
        phase: "ready",
        threads: threads.threads,
        health: auth,
        cdpState: auth?.cdp.state ?? null,
        overview,
        settings,
      });
      if (settings && loadDraft(this.state.threadId).concurrency === null) {
        this.set({ draft: { ...this.state.draft, concurrency: settings.defaultConcurrency } });
      }
      window.removeEventListener("hashchange", this.onHash);
      window.addEventListener("hashchange", this.onHash);
      this.sse?.close();
      this.sse = subscribe({
        cursor: threads.cursor,
        onEvent: (e) => this.onEvent(e),
        resync: () => this.resync(),
        onState: (s) => this.set({ stream: s }),
      });
      if (this.state.threadId) await this.loadThread(this.state.threadId);
    } catch (e) {
      if (this.state.phase === "expired") return;
      this.set({ phase: "fatal", fatal: errText(e) });
    }
  }

  /** タイマー・SSE・進行中の取得とアップロードを解放する（以後の非同期完了は状態を変えない） */
  dispose(): void {
    this.disposed = true;
    this.sse?.close();
    this.sse = null;
    window.removeEventListener("hashchange", this.onHash);
    setSessionExpiredHandler(null);
    if (this.threadsTimer) clearTimeout(this.threadsTimer);
    this.threadsTimer = null;
    this.snapshotAbort?.abort();
    this.snapshotAbort = null;
    for (const c of this.uploads.values()) c.abort();
    this.uploads.clear();
  }

  private expire() {
    this.sse?.close();
    this.sse = null;
    this.set({ phase: "expired" });
  }

  private onHash = () => {
    const route = parseRoute(location.hash);
    const threadId = route.view === "chat" ? route.threadId : this.state.threadId;
    if (route.view !== this.state.route.view) this.navEpoch++;
    this.set({ route });
    if (route.view === "chat" && threadId !== this.state.threadId) this.switchThread(threadId);
    if (route.view === "chat" && threadId === null && this.state.threadId !== null) this.switchThread(null);
  };

  private switchThread(threadId: string | null) {
    this.navEpoch++;
    this.persistDraft();
    for (const c of this.uploads.values()) c.abort();
    this.uploads.clear();
    const stored = loadDraft(threadId);
    this.set({
      threadId,
      data: null,
      loadError: null,
      loading: threadId !== null,
      sendError: null,
      draft: {
        text: stored.text,
        items: [],
        concurrency: stored.concurrency ?? this.state.settings?.defaultConcurrency ?? CONCURRENCY.default,
        modelPreference: stored.modelPreference,
      },
    });
    if (threadId) void this.loadThread(threadId);
  }

  private async loadThread(threadId: string): Promise<void> {
    this.snapshotAbort?.abort();
    const ctrl = new AbortController();
    this.snapshotAbort = ctrl;
    try {
      const snap = await api.thread(threadId, ctrl.signal);
      if (this.state.threadId !== threadId) return;
      const same = this.state.data?.thread.id === threadId ? this.state.data : null;
      // 同じスレッドの再読込は、取得中に SSE で届いた新しい run・メッセージを巻き戻さない
      const parts = same ? mergeThreadParts(same, snap) : { runs: snap.runs, messages: snap.messages, proposals: snap.proposals };
      const data: ThreadData = { thread: snap.thread, ...parts, noticeIds: same?.noticeIds };
      const runs: Record<string, RunStatus> = {};
      for (const r of parts.runs) runs[r.id] = r.status;
      this.set({
        data,
        loading: false,
        loadError: null,
        threadRuns: { ...this.state.threadRuns, [threadId]: runs },
        draft: this.mergeDrafts(snap.drafts),
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      if (this.state.threadId !== threadId) return;
      this.set({
        loading: false,
        loadError: e instanceof HubApiError && e.status === 404 ? "このスレッドは見つかりません（削除された可能性があります）。" : errText(e),
      });
    }
  }

  /** サーバーの下書き添付（run 未所属）を正として、ローカルのアップロード中・除外チップを残す */
  private mergeDrafts(drafts: Attachment[]): DraftState {
    const d = this.state.draft;
    const stored = loadDraft(this.state.threadId).attachmentIds;
    const local = d.items.filter((i) => i.state !== "ready");
    const order = (a: Attachment) => {
      const i = stored.indexOf(a.id);
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    const ready: DraftItem[] = drafts
      .slice()
      .sort((a, b) => order(a) - order(b) || a.createdAt - b.createdAt)
      .map((a) => ({ key: `s-${a.id}`, id: a.id, name: a.name, size: a.size, state: "ready" }));
    return { ...d, items: [...ready, ...local.filter((l) => !ready.some((r) => r.id && r.id === l.id))] };
  }

  private async resync(): Promise<number> {
    const seq = ++this.fetchSeq;
    const [threads, health, overview] = await Promise.all([api.threads(), api.health(), api.memoryOverview().catch(() => null)]);
    const auth = "version" in health ? health : null;
    const patch: Partial<StoreState> = { threads: threads.threads };
    if (this.accept("health", seq)) Object.assign(patch, { health: auth, cdpState: auth?.cdp.state ?? this.state.cdpState });
    if (overview && this.accept("overview", seq)) patch.overview = overview;
    this.set(patch);
    // 切断中に流れた settings.changed を取りこぼしていても、設定の表示を最新にする
    void this.refreshSettings();
    if (this.state.threadId) await this.loadThread(this.state.threadId);
    return threads.cursor;
  }

  /**
   * 設定・ヘルス・長期記憶の概要の取得番号。取得は並行しうるので、項目ごとに
   * 後から始めた取得の結果だけを残す（古い応答で新しい表示を巻き戻さない）。
   */
  private fetchSeq = 0;
  private applied: Record<"settings" | "health" | "overview", number> = { settings: 0, health: 0, overview: 0 };

  /** 取得番号 seq の結果を反映してよいか（同じ項目でより新しい取得を既に反映していれば捨てる） */
  private accept(kind: "settings" | "health" | "overview", seq: number): boolean {
    if (seq < this.applied[kind]) return false;
    this.applied[kind] = seq;
    return true;
  }

  /**
   * 設定が変わったときの取り直し（`settings.changed`・UI の保存直後・再接続）。
   * サイト URL の保存・空欄化で同期の状態（ローカルのみ／SharePoint）も変わるので、概要も取り直す。
   * 取得は個別に失敗を許す（ヘルスだけ落ちても設定の更新は落とさない）。
   */
  private async refreshSettings(): Promise<void> {
    const seq = ++this.fetchSeq;
    const [settings, health, overview] = await Promise.allSettled([api.settings(), api.health(), api.memoryOverview()]);
    const patch: Partial<StoreState> = {};
    if (settings.status === "fulfilled" && this.accept("settings", seq)) patch.settings = settings.value;
    if (health.status === "fulfilled" && "version" in health.value && this.accept("health", seq)) {
      patch.health = health.value;
      patch.cdpState = health.value.cdp.state;
    }
    if (overview.status === "fulfilled" && this.accept("overview", seq)) patch.overview = overview.value;
    if (Object.keys(patch).length > 0) this.set(patch);
  }

  private refreshOverview() {
    const seq = ++this.fetchSeq;
    api
      .memoryOverview()
      .then((overview) => {
        if (this.accept("overview", seq)) this.set({ overview });
      })
      .catch(() => undefined);
  }

  private refreshThreads() {
    api
      .threads()
      .then((r) => this.set({ threads: r.threads }))
      .catch(() => undefined);
  }

  private threadsTimer: ReturnType<typeof setTimeout> | null = null;

  /** run の終了などで GET /threads の activeStatus が変わるとき、まとめて 1 回読み直す */
  private refreshThreadsSoon() {
    if (this.threadsTimer) return;
    this.threadsTimer = setTimeout(() => {
      this.threadsTimer = null;
      this.refreshThreads();
    }, 400);
  }

  private onEvent(e: HubEvent) {
    switch (e.type) {
      case "run.snapshot": {
        const { threadId, run } = e.data;
        const before = this.state.threadRuns[threadId]?.[run.id];
        const runs = { ...(this.state.threadRuns[threadId] ?? {}), [run.id]: run.status };
        const patch: Partial<StoreState> = { threadRuns: { ...this.state.threadRuns, [threadId]: runs } };
        if (before !== run.status) {
          // 状態が変わったら（終了／非終了の境界に限らず）一覧の activeStatus は古い：捨てて読み直す
          patch.threads = this.state.threads.map((t) => (t.id === threadId ? { ...t, activeStatus: null } : t));
          this.refreshThreadsSoon();
        }
        if (threadId === this.state.threadId && this.state.data) {
          patch.data = { ...this.state.data, runs: upsertRun(this.state.data.runs, run) };
        }
        this.set(patch);
        return;
      }
      case "message.snapshot": {
        const d = e.data;
        if (d.threadId !== this.state.threadId || !this.state.data) return;
        const msg: Msg = { id: d.messageId, threadId: d.threadId, runId: d.runId, role: d.role, label: d.label, text: d.text, revision: d.revision };
        this.set({ data: { ...this.state.data, messages: upsertMessage(this.state.data.messages, msg) } });
        return;
      }
      case "thread.updated": {
        if (e.data.deleted && e.data.threadId === this.state.threadId) {
          clearDraft(e.data.threadId);
          location.hash = formatRoute({ view: "chat", threadId: null });
        }
        this.refreshThreads();
        return;
      }
      case "attachment.updated": {
        if (e.data.threadId !== this.state.threadId) return;
        if (e.data.removed) {
          const items = this.state.draft.items.filter((i) => i.id !== e.data.id);
          if (items.length !== this.state.draft.items.length) this.set({ draft: { ...this.state.draft, items } });
        }
        return;
      }
      case "memory.proposal": {
        this.refreshOverview();
        if (this.state.threadId) void this.loadThread(this.state.threadId);
        return;
      }
      case "memory.changed":
        this.refreshOverview();
        return;
      case "sync.status": {
        const o = this.state.overview;
        if (!o) return;
        const d = e.data;
        this.set({
          overview: {
            ...o,
            sync: {
              mode: d.mode ?? o.sync.mode,
              status: d.status ?? o.sync.status,
              last: d.last ?? o.sync.last,
              conflicts: d.conflicts ?? o.sync.conflicts,
            },
          },
        });
        return;
      }
      case "cdp.status":
        this.set({ cdpState: e.data.state });
        return;
      case "settings.changed":
        // UI からの保存でも API からの変更でも、上部の状態と設定画面の基準値を読み込みなしで更新する
        void this.refreshSettings();
        return;
    }
  }

  // ---------- 下書き ----------

  private persistDraft() {
    const d = this.state.draft;
    saveDraft(this.state.threadId, {
      text: d.text,
      attachmentIds: d.items.filter((i) => i.state === "ready" && i.id).map((i) => i.id as string),
      concurrency: d.concurrency === (this.state.settings?.defaultConcurrency ?? CONCURRENCY.default) ? null : d.concurrency,
      modelPreference: d.modelPreference,
    });
  }

  private setDraft(update: (d: DraftState) => DraftState) {
    this.set({ draft: update(this.state.draft) });
    this.persistDraft();
  }

  private patchItem(key: string, patch: Partial<DraftItem>) {
    this.setDraft((d) => ({ ...d, items: d.items.map((i) => (i.key === key ? { ...i, ...patch } : i)) }));
  }

  /**
   * スレッドが無ければ作って移動する（添付のアップロード先・run の作成先）。
   * 作成中の連続ドロップ・送信は同じ作成を共有し（POST /threads を二重に出さない）、
   * 作成中に利用者が別の場所へ移っていたら、完了しても画面を乗っ取らない（作ったスレッドは一覧に加える）。
   */
  private async ensureThread(titleHint: string): Promise<{ threadId: string; stayed: boolean }> {
    if (this.state.threadId) return { threadId: this.state.threadId, stayed: true };
    this.pendingTitle = titleHint;
    const epoch = this.navEpoch;
    const t = await this.createThreadOnce();
    const stayed = this.navEpoch === epoch && this.state.threadId === null && this.state.route.view === "chat";
    if (!this.state.threads.some((x) => x.id === t.id)) {
      this.set({ threads: [{ ...t, activeStatus: null }, ...this.state.threads] });
    }
    if (!stayed) return { threadId: t.id, stayed: false };
    const draft = this.state.draft;
    clearDraft(null);
    this.set({
      threadId: t.id,
      route: { view: "chat", threadId: t.id },
      data: { thread: t, runs: [], messages: [], proposals: [] },
      loading: false,
      draft,
    });
    history.replaceState(null, "", formatRoute({ view: "chat", threadId: t.id }));
    this.persistDraft();
    return { threadId: t.id, stayed: true };
  }

  private pendingTitle = "";
  private createThreadOnce = singleFlight(() => {
    const title = this.pendingTitle.trim().replace(/\s+/g, " ").slice(0, 60) || "新しいスレッド";
    return api.createThread(title);
  });

  private async upload(threadId: string, item: DraftItem, file: File) {
    const ctrl = new AbortController();
    this.uploads.set(item.key, ctrl);
    try {
      const r = await api.upload(threadId, file, item.name, ctrl.signal);
      if (this.state.threadId !== threadId) return;
      this.patchItem(item.key, { state: "ready", id: r.id, name: r.name, size: r.size });
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      if (this.state.threadId !== threadId) return;
      this.patchItem(item.key, { state: "failed", reason: errText(e) });
    } finally {
      this.uploads.delete(item.key);
    }
  }

  // ---------- 409 の取り込み ----------

  private absorbConflict(e: unknown) {
    if (!(e instanceof HubApiError) || e.status !== 409) return;
    const parsed = runViewSchema.safeParse(e.current);
    if (parsed.success && this.state.data) {
      this.set({ data: { ...this.state.data, runs: upsertRun(this.state.data.runs, parsed.data) } });
    } else if (this.state.threadId) void this.loadThread(this.state.threadId);
  }

  private async runOp(fn: () => Promise<{ status: RunStatus; version: number; runId: string }>): Promise<void> {
    try {
      const r = await fn();
      const d = this.state.data;
      if (d) {
        this.set({
          data: {
            ...d,
            runs: d.runs.map((x) => (x.id === r.runId && x.version <= r.version ? { ...x, status: r.status, version: r.version } : x)),
          },
        });
      }
    } catch (e) {
      this.absorbConflict(e);
      if (e instanceof HubApiError && e.status === 409) {
        throw new Error("状態が変わっていたため、最新の状態を表示しました。必要ならもう一度操作してください。", { cause: e });
      }
      throw new Error(errText(e), { cause: e });
    }
  }

  // ---------- 操作 ----------

  private makeActions(): HubActions {
    return {
      navigate: (route) => {
        const hash = formatRoute(route);
        if (location.hash === hash || (hash === "#/" && location.hash === "")) this.onHash();
        else location.hash = hash;
      },
      setDraft: (update) => this.setDraft(update),
      addFiles: (files: PickedFile[]) => {
        if (files.length === 0) return;
        const live = this.state.draft.items.filter((i) => i.state === "ready" || i.state === "uploading");
        const { accepted, rejected } = screenAttachments(live, files);
        const rejectedItems: DraftItem[] = rejected.map((r) => ({ key: itemKey(), name: r.file.name, size: r.file.size, state: "rejected", reason: r.reason }));
        const acceptedItems = accepted.map((f) => {
          const item: DraftItem = { key: itemKey(), name: f.name, size: f.size, state: "uploading" };
          return { item, file: f.file };
        });
        this.setDraft((d) => ({ ...d, items: [...d.items, ...acceptedItems.map((a) => a.item), ...rejectedItems] }));
        if (acceptedItems.length === 0) return;
        void this.ensureThread(this.state.draft.text || accepted[0].name)
          .then(({ threadId, stayed }) => {
            // 作成中に別の場所へ移った：このチップは移動時に下書きから外れているので送らない
            if (!stayed) return;
            for (const a of acceptedItems) {
              if (a.file) void this.upload(threadId, a.item, a.file);
              else this.patchItem(a.item.key, { state: "failed", reason: "ファイルを読み取れませんでした" });
            }
          })
          .catch((e: unknown) => {
            for (const a of acceptedItems) this.patchItem(a.item.key, { state: "failed", reason: errText(e) });
          });
      },
      removeDraftItem: (key) => {
        const index = this.state.draft.items.findIndex((i) => i.key === key);
        if (index < 0) return;
        const item = this.state.draft.items[index];
        const threadId = this.state.threadId;
        this.uploads.get(key)?.abort();
        this.setDraft((d) => ({ ...d, items: d.items.filter((i) => i.key !== key) }));
        if (item.state === "ready" && item.id) {
          api.deleteAttachment(item.id).catch((e: unknown) => {
            // 既に無い（404）なら外れたのと同じ
            if (e instanceof HubApiError && e.status === 404) return;
            if (this.state.threadId !== threadId) return;
            // 外せなかった：チップを元の位置に戻し、サーバーの下書きと突き合わせ直す
            this.setDraft((d) => {
              if (d.items.some((i) => i.key === key || (i.id && i.id === item.id))) return d;
              const items = d.items.slice();
              items.splice(Math.min(index, items.length), 0, item);
              return { ...d, items };
            });
            this.set({ sendError: `添付を外せませんでした：${errText(e)}` });
            if (threadId) void this.loadThread(threadId);
          });
        }
      },
      send: async () => {
        if (this.sendingNow) return;
        const d = this.state.draft;
        const text = d.text.trim();
        if (!text || d.items.some((i) => i.state === "uploading")) return;
        this.sendingNow = true;
        this.set({ sending: true, sendError: null });
        const origin = this.state.threadId;
        const epoch = this.navEpoch;
        let threadIdRef: string | null = origin;
        // 送信中に利用者が別のスレッドへ移ったら、移った先の下書き・エラー表示には触らない
        const here = () => this.navEpoch === epoch || this.state.threadId === threadIdRef;
        try {
          const { threadId } = await this.ensureThread(text);
          threadIdRef = threadId;
          const attachmentIds = d.items.filter((i) => i.state === "ready" && i.id).map((i) => i.id as string);
          await api.createRun(threadId, {
            clientRequestId: newClientRequestId(),
            text: d.text,
            concurrency: d.concurrency,
            modelPreference: d.modelPreference,
            attachmentIds,
          });
          if (here()) {
            this.setDraft((cur) => ({ ...cur, text: "", items: cur.items.filter((i) => i.state === "uploading") }));
          } else {
            clearDraft(origin);
            this.refreshThreads();
          }
          if (this.state.threadId === threadId) await this.loadThread(threadId);
        } catch (e) {
          if (here()) {
            this.set({ sendError: errText(e) });
            if (e instanceof HubApiError && e.status === 409 && this.state.threadId) void this.loadThread(this.state.threadId);
          }
        } finally {
          this.sendingNow = false;
          this.set({ sending: false });
        }
      },
      cancelRun: (run) => this.runOp(() => api.cancelRun(run.id, run.version)),
      decide: (run, turnId, decision) => this.runOp(() => api.decide(run.id, turnId, run.version, decision)),
      reconnect: async (run, turnId) => {
        const r = await api.connectCdp().catch((e: unknown) => {
          throw new Error(errText(e), { cause: e });
        });
        this.set({ cdpState: r.state });
        if (r.state !== "ready" && r.state !== "busy") {
          const label = driverLabel(r.state, this.state.settings?.accountKind ?? "work").text;
          throw new Error(`専用 Edge に接続できませんでした（${label}${r.detail ? `：${r.detail}` : ""}）。`);
        }
        await this.runOp(() => api.decide(run.id, turnId, run.version, "retry"));
      },
      loadPrompt: (runId, turnId) => api.prompt(runId, turnId),
      submitManual: (run, turnId, text) => this.runOp(() => api.manualResponse(run.id, turnId, run.version, text)),
      connectCdp: async () => {
        // 409 SETUP_REQUIRED・DUPLICATE_TABS などはコードではなく説明文で返す（画面はそのまま表示する）
        const r = await api.connectCdp().catch((e: unknown) => {
          throw new Error(errText(e), { cause: e });
        });
        this.set({ cdpState: r.state });
      },
      deleteThread: async (threadId) => {
        try {
          await api.deleteThread(threadId);
        } catch (e) {
          if (e instanceof HubApiError && e.code === "THREAD_BUSY") this.refreshThreads();
          throw new Error(errText(e), { cause: e });
        }
        clearDraft(threadId);
        this.set({ threads: this.state.threads.filter((t) => t.id !== threadId) });
        if (this.state.threadId === threadId) this.actions.navigate({ view: "chat", threadId: null });
      },
      decideProposal: async (p, decision, items): Promise<ProposalOutcome> => {
        try {
          const r = await api.decideProposal(p.id, { decision, expectedHash: p.expectedHash, items });
          const d = this.state.data;
          if (d) {
            this.set({
              data: { ...d, proposals: d.proposals.map((x) => (x.id === p.id ? { ...x, status: r.status, decidedAt: Date.now() } : x)) },
            });
          }
          this.refreshOverview();
          return { kind: "ok" };
        } catch (e) {
          if (e instanceof HubApiError && e.code === "DIFF_CHANGED" && e.current && typeof e.current === "object") {
            const next = e.current as MemoryProposal;
            const d = this.state.data;
            if (d)
              this.set({
                data: {
                  ...d,
                  proposals: d.proposals.map((x) => (x.id === next.id ? next : x)),
                  noticeIds: [...(d.noticeIds ?? []), next.id],
                },
              });
            return { kind: "changed", proposal: next };
          }
          if (e instanceof HubApiError && e.code === "PROPOSAL_CLOSED") {
            if (this.state.threadId) void this.loadThread(this.state.threadId);
            this.refreshOverview();
            return { kind: "closed" };
          }
          return { kind: "error", message: errText(e) };
        }
      },
      loadMemoryFile: (name) => api.memoryFile(name),
      loadMemoryList: (folder) => api.memoryList(folder),
      loadPendingProposals: () => api.proposals("pending"),
      createProposal: async (input) => {
        const p = await api.createProposal(input);
        this.refreshOverview();
        return p;
      },
      loadSyncStatus: () => api.syncStatus(),
      syncNow: async () => {
        await api.syncNow();
        this.refreshOverview();
      },
      resolveConflict: async (c, choice): Promise<ConflictOutcome> => {
        try {
          await api.resolveConflict(c.id, { choice, expectedHash: c.expectedHash, etag: c.etag });
          this.refreshOverview();
          return { kind: "ok" };
        } catch (e) {
          if (e instanceof HubApiError && e.code === "DIFF_CHANGED") {
            this.refreshOverview();
            return { kind: "changed", conflict: asConflict(e.current) };
          }
          throw e;
        }
      },
      // 古い応答（より新しい取得を既に反映済み）を捨てたときは、呼び出し元にもストアの最新値を返す（画面を巻き戻さない）
      loadSettings: async () => {
        const seq = ++this.fetchSeq;
        const s = await api.settings();
        if (this.accept("settings", seq)) this.set({ settings: s });
        return this.state.settings ?? s;
      },
      saveSettings: async (patch) => {
        const seq = ++this.fetchSeq;
        const s = await api.patchSettings(patch);
        if (this.accept("settings", seq)) this.set({ settings: s });
        void this.refreshSettings();
        return this.state.settings ?? s;
      },
      initFolders: () => api.initFolders(),
    };
  }

  // ---------- 表示用の派生 ----------

  shellData(now: number): ShellData {
    const s = this.state;
    const threadStatus: Record<string, RunStatus> = {};
    for (const t of s.threads) {
      const st = threadStatusOf(s.threadRuns[t.id], t.activeStatus);
      if (st) threadStatus[t.id] = st;
    }
    return {
      route: s.route,
      threads: s.threads,
      threadStatus,
      automation: s.settings?.automation ?? s.health?.automation ?? false,
      health: s.health,
      cdpState: s.cdpState,
      overview: s.overview,
      accountKind: s.settings?.accountKind ?? "work",
      account: s.settings?.account ?? "",
      settings: s.settings,
      site: s.settings?.site ?? "",
      stream: s.stream,
      now,
    };
  }

  chatData(): ChatData {
    const s = this.state;
    return {
      threadId: s.threadId,
      data: s.data,
      loading: s.loading,
      loadError: s.loadError,
      draft: s.draft,
      sending: s.sending,
      sendError: s.sendError,
      automation: s.settings?.automation ?? s.health?.automation ?? false,
    };
  }
}
