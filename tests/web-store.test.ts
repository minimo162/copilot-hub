import { test } from "node:test";
import assert from "node:assert/strict";
import type { DriverState, HealthAuthenticated, MemoryOverview, Msg, RunView, Settings } from "@hub/contracts";
import type { HubEvent } from "../apps/web/src/runtime/events.ts";
import { mergeThreadParts, singleFlight, threadStatusOf, upsertRun } from "../apps/web/src/lib/merge.ts";
import { syncSetupMissing } from "../apps/web/src/lib/memory.ts";
import { rebaseForm, sameSettings } from "../apps/web/src/lib/settings.ts";

const r = (id: string, version: number, status: RunView["status"] = "running") => ({ id, version, status }) as RunView;
const m = (id: string, revision: number, text = "") => ({ id, revision, text }) as Msg;

test("mergeThreadParts：遅れて届いたスナップショットは SSE の新しい run・メッセージを巻き戻さない", () => {
  const prev = { runs: [r("a", 5, "needs_attention"), r("b", 1, "queued")], messages: [m("x", 3, "新")], proposals: [] };
  const snap = { runs: [r("a", 4, "running")], messages: [m("x", 2, "古"), m("y", 1)], proposals: [] };
  const out = mergeThreadParts(prev, snap);
  assert.equal(out.runs.find((x) => x.id === "a")?.version, 5);
  assert.equal(out.runs.find((x) => x.id === "a")?.status, "needs_attention");
  // スナップショット取得後に SSE で届いた run も残す
  assert.ok(out.runs.some((x) => x.id === "b"));
  assert.equal(out.messages.find((x) => x.id === "x")?.text, "新");
  assert.ok(out.messages.some((x) => x.id === "y"));
  // スナップショットの方が新しければ置き換える
  const newer = mergeThreadParts(prev, { runs: [r("a", 9, "done")], messages: [m("x", 7, "最新")], proposals: [] });
  assert.equal(newer.runs.find((x) => x.id === "a")?.status, "done");
  assert.equal(newer.messages.find((x) => x.id === "x")?.text, "最新");
});

test("upsertRun：古い version では置き換えない", () => {
  assert.equal(upsertRun([r("a", 3)], r("a", 2))[0].version, 3);
  assert.equal(upsertRun([r("a", 3)], r("a", 4))[0].version, 4);
});

test("threadStatusOf：要対応→再開で印が変わる（一覧の古い activeStatus は store が捨てる）", () => {
  assert.equal(threadStatusOf({ a: "needs_attention" }), "needs_attention");
  // 再開して running になった：古い一覧値を捨てた（null）状態では running
  assert.equal(threadStatusOf({ a: "running" }, null), "running");
  assert.equal(threadStatusOf({ a: "done" }, null), undefined);
});

test("singleFlight：作成中の 2 回目以降は同じ Promise を共有する（POST /threads を二重に出さない）", async () => {
  let calls = 0;
  let release: (v: string) => void = () => undefined;
  const once = singleFlight(() => {
    calls++;
    return new Promise<string>((ok) => {
      release = ok;
    });
  });
  const p1 = once();
  const p2 = once();
  assert.equal(p1, p2);
  release("t1");
  assert.deepEqual(await Promise.all([p1, p2]), ["t1", "t1"]);
  assert.equal(calls, 1);
  // 完了後は新しく作れる
  const p3 = once();
  release("t2");
  assert.equal(await p3, "t2");
  assert.equal(calls, 2);
});

test("syncSetupMissing：SharePoint は職場アカウントとサイト URL の両方が要る", () => {
  assert.deepEqual(syncSetupMissing("", "https://x"), ["職場アカウント"]);
  assert.deepEqual(syncSetupMissing("a", ""), ["サイト URL"]);
  assert.deepEqual(syncSetupMissing(" ", " "), ["職場アカウント", "サイト URL"]);
  assert.deepEqual(syncSetupMissing("a", "https://x"), []);
});

// ---------- v1.0.1：設定の即時反映（settings.changed） ----------

const SETTINGS_BASE: Settings = {
  automation: false,
  accountKind: "work",
  account: "",
  copilotUrl: "https://m365.cloud.microsoft/chat",
  cdpPort: 9222,
  defaultConcurrency: 3,
  site: "",
  library: "Shared Documents",
  baseFolder: "",
};

test("rebaseForm：外部変更は未保存の編集を上書きせず、触っていない項目だけ新しい基準値にする", () => {
  const oldBase = SETTINGS_BASE;
  const form: Settings = { ...oldBase, account: "編集中@example.invalid" };
  const next: Settings = { ...oldBase, automation: true, account: "外部@example.invalid", accountKind: "personal" };
  const out = rebaseForm(oldBase, form, next);
  assert.equal(out.automation, true);
  assert.equal(out.accountKind, "personal");
  assert.equal(out.account, "編集中@example.invalid");
  // 編集がない場合は新しい基準値そのもの
  assert.ok(sameSettings(rebaseForm(oldBase, oldBase, next), next));
  assert.ok(!sameSettings(oldBase, next));
});

test("保存中の編集：応答で消さず新しい基準値の上へ載せ直し、差分が残れば「保存しました」にしない", async () => {
  const { changedKeys } = await import("../apps/web/src/ui/settings/SettingsView.tsx");
  const before: Settings = SETTINGS_BASE;
  // 送った値（automation を ON）
  const sent: Settings = { ...before, automation: true };
  // 保存中に利用者がアカウントを入力した
  const cur: Settings = { ...sent, account: "入力中@example.invalid" };
  const next: Settings = { ...sent };
  const form = rebaseForm(sent, cur, next);
  assert.equal(form.account, "入力中@example.invalid", "保存完了で setForm(応答) すると編集が消える");
  assert.equal(form.automation, true);
  assert.deepEqual(changedKeys(next, form), { account: "入力中@example.invalid" });
  // 保存中に何も触っていなければ応答そのもの（差分なし＝「保存しました」）
  assert.deepEqual(changedKeys(next, rebaseForm(sent, sent, next)), {});
});

/** HubStore をブラウザ無しで動かす最小のスタブ（location・history・fetch） */
function stubBrowser(handler: (path: string, method: string) => Promise<unknown>) {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { location: g.location, history: g.history, fetch: g.fetch, window: g.window };
  g.location = { hash: "#/settings", pathname: "/", search: "" };
  g.window = { addEventListener: () => undefined, removeEventListener: () => undefined };
  g.history = { replaceState: () => undefined };
  g.fetch = async (url: string, init?: { method?: string }) => {
    const body = await handler(String(url).replace("/api/v1", ""), init?.method ?? "GET");
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return () => Object.assign(g, saved);
}

const HEALTH = (state: DriverState, automation: boolean): HealthAuthenticated => ({
  ok: true,
  version: "1.0.1",
  device: "d",
  dataDir: "",
  automation,
  cdp: { state, target: "" },
  queue: 0,
  workers: { open: 0 },
});

type StorePrivate = { onEvent(e: HubEvent): void };
const flush = () => new Promise((r) => setTimeout(r, 0));

test("settings.changed：API で外から変わった設定とヘルスを取り直し、上部の表示（手動モード・アカウント）を即時に更新する", async (t) => {
  let current: Settings = SETTINGS_BASE;
  let cdp: DriverState = "offline";
  const restore = stubBrowser(async (path) => {
    if (path === "/settings") return current;
    if (path === "/health") return HEALTH(cdp, current.automation);
    throw new Error(path);
  });
  t.after(restore);
  const { HubStore } = await import("../apps/web/src/runtime/store.ts");
  const store = new HubStore();
  await store.actions.loadSettings();
  assert.equal(store.shellData(0).automation, false);
  assert.equal(store.shellData(0).accountKind, "work");

  // 画面の外（API）で変更 → SSE settings.changed だけが届く
  current = { ...SETTINGS_BASE, automation: true, accountKind: "personal" };
  cdp = "ready";
  (store as unknown as StorePrivate).onEvent({ type: "settings.changed", id: 7, data: { v: 1 } });
  await flush();
  await flush();
  const shell = store.shellData(0);
  assert.equal(shell.automation, true);
  assert.equal(shell.accountKind, "personal");
  assert.equal(shell.cdpState, "ready");
  assert.equal(shell.settings?.accountKind, "personal");
  store.dispose();
});

test("settings.changed：取り直しの応答が前後しても、後から始めた取得の結果を残す", async (t) => {
  const pending: { resolve: (v: unknown) => void; path: string }[] = [];
  const restore = stubBrowser((path) => new Promise((resolve) => pending.push({ resolve, path })));
  t.after(restore);
  const { HubStore } = await import("../apps/web/src/runtime/store.ts");
  const store = new HubStore();
  const ev = (id: number): HubEvent => ({ type: "settings.changed", id, data: { v: 1 } });
  (store as unknown as StorePrivate).onEvent(ev(1));
  (store as unknown as StorePrivate).onEvent(ev(2));
  assert.equal(pending.length, 6);
  const [s1, h1, o1, s2, h2, o2] = pending;
  // 2 回目（新しい）を先に返し、1 回目（古い）を後から返す
  s2.resolve({ ...SETTINGS_BASE, automation: true });
  h2.resolve(HEALTH("ready", true));
  o2.resolve(OVERVIEW("sharepoint"));
  await flush();
  s1.resolve({ ...SETTINGS_BASE, automation: false });
  h1.resolve(HEALTH("offline", false));
  o1.resolve(OVERVIEW("local"));
  await flush();
  await flush();
  assert.equal(store.shellData(0).automation, true);
  assert.equal(store.shellData(0).cdpState, "ready");
  assert.equal(store.shellData(0).overview?.sync.mode, "sharepoint");
  assert.ok(s1.path === "/settings" && h1.path === "/health" && o1.path === "/memory/overview");
  store.dispose();
});

const OVERVIEW = (mode: MemoryOverview["sync"]["mode"]): MemoryOverview => ({
  files: [],
  inbox: 0,
  archive: 0,
  pending: 0,
  sync: { mode, status: "idle", last: 0, conflicts: 0 },
});

/** 応答を手で返す stub（path・method ごとに待ち行列へ積む） */
function manualServer() {
  const pending: { resolve: (v: unknown) => void; reject: (e: unknown) => void; path: string; method: string }[] = [];
  const restore = stubBrowser((path, method) => new Promise((resolve, reject) => pending.push({ resolve, reject, path, method })));
  const take = (path: string, method = "GET") => {
    const i = pending.findIndex((p) => p.path === path && p.method === method);
    assert.ok(i >= 0, `${method} ${path} が出ていない`);
    return pending.splice(i, 1)[0];
  };
  return { pending, restore, take };
}

test("saveSettings × settings.changed：保存の応答より後に始めた取り直しが先に届いたら、古い保存応答を返さない（画面を巻き戻さない）", async (t) => {
  const srv = manualServer();
  t.after(srv.restore);
  const { HubStore } = await import("../apps/web/src/runtime/store.ts");
  const store = new HubStore();
  const saving = store.actions.saveSettings({ automation: true });
  // 保存の確定後、別の経路（API）でアカウントも変わり、settings.changed の取り直しが先に終わる
  (store as unknown as StorePrivate).onEvent({ type: "settings.changed", id: 9, data: { v: 1 } });
  const newer: Settings = { ...SETTINGS_BASE, automation: true, account: "外部@example.invalid" };
  srv.take("/settings").resolve(newer);
  srv.take("/health").resolve(HEALTH("ready", true));
  srv.take("/memory/overview").resolve(OVERVIEW("local"));
  await flush();
  assert.equal(store.getState().settings?.account, "外部@example.invalid");
  // 遅れて届いた保存の応答（取り直しより古い内容）
  srv.take("/settings", "PATCH").resolve({ ...SETTINGS_BASE, automation: true });
  const returned = await saving;
  assert.equal(returned.account, "外部@example.invalid", "古い保存応答をそのまま返すと、設定画面のフォームが古い値へ戻る");
  assert.equal(store.getState().settings?.account, "外部@example.invalid");
  store.dispose();
});

test("loadSettings × settings.changed：古い読み込み応答を捨てたときはストアの最新値を返す", async (t) => {
  const srv = manualServer();
  t.after(srv.restore);
  const { HubStore } = await import("../apps/web/src/runtime/store.ts");
  const store = new HubStore();
  const loading = store.actions.loadSettings();
  const old = srv.take("/settings");
  (store as unknown as StorePrivate).onEvent({ type: "settings.changed", id: 3, data: { v: 1 } });
  srv.take("/settings").resolve({ ...SETTINGS_BASE, accountKind: "personal" });
  srv.take("/health").resolve(HEALTH("ready", true));
  srv.take("/memory/overview").resolve(OVERVIEW("local"));
  await flush();
  old.resolve(SETTINGS_BASE);
  assert.equal((await loading).accountKind, "personal");
  assert.equal(store.getState().settings?.accountKind, "personal");
  store.dispose();
});

test("settings.changed・保存のあと：長期記憶の概要も取り直し、ヘルスだけ失敗しても設定は更新する", async (t) => {
  let current: Settings = SETTINGS_BASE;
  let healthFails = false;
  const restore = stubBrowser(async (path, method) => {
    if (path === "/settings" && method === "PATCH") {
      current = { ...current, site: "https://（会社のSharePoint）/sites/（チーム名）" };
      return current;
    }
    if (path === "/settings") return current;
    if (path === "/health") {
      if (healthFails) throw new Error("health down");
      return HEALTH("offline", current.automation);
    }
    if (path === "/memory/overview") return OVERVIEW(current.site ? "sharepoint" : "local");
    throw new Error(path);
  });
  t.after(restore);
  const { HubStore } = await import("../apps/web/src/runtime/store.ts");
  const store = new HubStore();
  // UI からサイト URL を保存 → F5 なしでヘッダの「記憶 ローカルのみ」が切り替わる
  await store.actions.saveSettings({ site: "https://（会社のSharePoint）/sites/（チーム名）" });
  await flush();
  await flush();
  assert.equal(store.shellData(0).overview?.sync.mode, "sharepoint");
  // API でサイト URL を空欄化 → settings.changed。ヘルスの取得は失敗する
  current = { ...current, site: "", automation: true };
  healthFails = true;
  (store as unknown as StorePrivate).onEvent({ type: "settings.changed", id: 11, data: { v: 1 } });
  await flush();
  await flush();
  assert.equal(store.shellData(0).site, "");
  assert.equal(store.shellData(0).automation, true);
  assert.equal(store.shellData(0).overview?.sync.mode, "local");
  store.dispose();
});

test("connectCdp：409 SETUP_REQUIRED などはコードではなく説明文で返す（ヘッダの「Edge に接続」）", async (t) => {
  const g = globalThis as unknown as Record<string, unknown>;
  const restore = stubBrowser(async () => ({}));
  t.after(restore);
  g.fetch = async (url: string) => {
    if (String(url).endsWith("/cdp/connect"))
      return { ok: false, status: 409, text: async () => JSON.stringify({ code: "SETUP_REQUIRED", message: "SETUP_REQUIRED", retryable: false, requestId: "x" }) };
    return { ok: true, status: 200, text: async () => "{}" };
  };
  const { HubStore } = await import("../apps/web/src/runtime/store.ts");
  const { API_ERROR_TEXT } = await import("../apps/web/src/lib/labels.ts");
  const store = new HubStore();
  await assert.rejects(store.actions.connectCdp(), (e: Error) => {
    assert.equal(e.message, API_ERROR_TEXT.SETUP_REQUIRED);
    return true;
  });
  store.dispose();
});
